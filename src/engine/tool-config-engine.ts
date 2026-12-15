import { readFileSync, readdirSync, writeFileSync, appendFileSync, rmSync, statSync } from 'node:fs'
import { type ChildProcess, execFile, execFileSync } from 'node:child_process'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse as parseYaml } from 'yaml'
import type { Context } from '@deepseek-ai/cordis'
import type { JsonSchemaNode, ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ApprovalService } from '@deepseek-ai/dsh-user-approval'
import { importHostPackage } from './host-package.ts'
import { resolveRealWithin } from './path-safety.ts'
import { record } from './registry/definitions.ts'
import { type CustomToolDefinition, type DelegatingTool, type VisibilityObserver, validateDefinition, DELEGATE_TARGET, rememberDelegateTool } from './tool-definition.ts'
import { executableToolDefinition, toolScopeReady } from './tool-scope.ts'
import { defineConfig, passthrough } from './fields.ts'
import { keepDisposer } from './shared.ts'

const { ToolArgsError } = await importHostPackage('@deepseek-ai/dsh-tools')
const { ToolExecutionPipeline } = await importHostPackage('@deepseek-ai/dsh-tools/pipeline')

export const name = 'tool-config-engine'

export const inject = ['tools']

const ENV_ALLOWLIST = [
  'PATH', 'PATHEXT', 'SystemRoot', 'COMSPEC', 'TEMP', 'TMP',
  'USERPROFILE', 'HOME', 'DSH_HOME', 'DSH_WORKSPACE', 'DSH_SESSION_ID',
]

const SHELL_MAX_OUTPUT_BYTES = 1024 * 1024

function killShellTree(child: ChildProcess | undefined) {
  if (child === undefined || child.pid === undefined) return
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      return
    } catch {}
  }
  try { child.kill() } catch {}
}

function argumentAt(value: unknown, path: string) {
  for (const part of path.split('.')) {
    if (value === null || typeof value !== 'object') return undefined
    value = (value as Record<string, unknown>)[part]
  }
  return value
}

function interpolateArgs(text: string, args: unknown) {
  return String(text ?? '').replace(/\{\{args\.([A-Za-z0-9_.]+)\}\}/g, (_whole, path: string) => {
    const value = argumentAt(args, path)
    return value === undefined || value === null ? _whole : String(value)
  })
}

function validateJsonSchemaValue(schema: JsonSchemaNode, value: unknown) {
  const violations: string[] = []
  const walk = (node: JsonSchemaNode, value: unknown, path: string) => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) {
      violations.push(path + ': invalid schema node')
      return
    }
    if (Array.isArray(node.oneOf)) {
      for (const branch of node.oneOf) {
        const before = violations.length
        walk(branch, value, path)
        if (violations.length === before) return
        violations.length = before
      }
      violations.push(path + ': does not match any oneOf branch')
      return
    }
    const type = node.type
    if (type === undefined) return
    const actualType = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value
    const matchesType = actualType === type
      || (type === 'integer' && actualType === 'number' && Number.isInteger(value))
    if (!matchesType) {
      violations.push(path + ': expected ' + type + ', got ' + actualType)
      return
    }
    if (node.enum !== undefined && !node.enum.some((item) => Object.is(item, value))) {
      violations.push(path + ': value not in enum')
    }
    if (node.const !== undefined && !Object.is(node.const, value)) {
      violations.push(path + ': value not equal to const')
    }
    if (type === 'array' && node.items !== undefined && Array.isArray(value)) {
      const items = node.items
      value.forEach((item, index) => walk(items, item, path + '[' + index + ']'))
    }
    if (type === 'object' && record(value)) {
      if (Array.isArray(node.required)) {
        for (const key of node.required) {
          if (!(key in value)) violations.push(path + ': missing required property "' + key + '"')
        }
      }
      if (node.properties !== undefined && typeof node.properties === 'object' && !Array.isArray(node.properties)) {
        for (const [key, child] of Object.entries(node.properties)) {
          if (key in value) walk(child, value[key], path + '.' + key)
        }
      }
      if (node.additionalProperties === false && node.properties !== undefined) {
        for (const key of Object.keys(value)) {
          if (!(key in node.properties)) violations.push(path + ': unexpected property "' + key + '"')
        }
      }
    }
  }
  walk(schema, value, 'arguments')
  return violations
}

async function approvalGate(ctx: Context, exec: ToolRunContext, kind: CustomToolDefinition['execute']['kind'], reason: string) {
  const approval: ApprovalService | undefined = ctx.get('approval')
  if (approval === undefined || typeof approval.request !== 'function') {
    return { ok: false, message: `tool ${exec.name} (${kind}) requires approval, but no approval channel is available` }
  }
  if (exec.agent === undefined) {
    return { ok: false, message: `tool ${exec.name} (${kind}) requires approval, but the call has no agent` }
  }
  const outcome = await approval.request({
    agent: exec.agent,
    toolName: exec.name,
    callId: exec.callId,
    reason,
    signal: exec.signal,
  })
  if (outcome === 'allowed-once') return { ok: true }
  return { ok: false, message: `approval for tool ${exec.name} was ${outcome}` }
}

function mapDelegateArgs(execArgs: Record<string, unknown> | undefined, args: unknown) {
  const FULL_REF_RE = /^\{\{args\.([A-Za-z0-9_.]+)\}\}$/
  const mapValue = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(mapValue)
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, mapValue(child)]))
    }
    if (typeof value === 'string') {
      const ref = FULL_REF_RE.exec(value)
      if (ref !== null) {
        const resolved = argumentAt(args, ref[1]!)
        return resolved === undefined ? value : resolved
      }
      return interpolateArgs(value, args)
    }
    return value
  }
  return execArgs !== undefined && execArgs !== null && typeof execArgs === 'object'
    ? Object.fromEntries(Object.entries(execArgs).map(([key, value]) => [key, mapValue(value)]))
    : args
}

function sessionCwdOf(run: ToolRunContext) {
  const cwd = run?.agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
}

function createExecute(ctx: Context, def: CustomToolDefinition, requireApproval: readonly string[]): ToolDefinition['execute'] {
  const exec = def.execute
  const pipeline = exec.kind === 'delegate' ? new ToolExecutionPipeline(ctx, {
    get: (name, agent, toolStep) => executableToolDefinition(ctx.tools, name, agent, toolStep),
  }) : undefined
  let delegateSeq = 0
  return async (args, run) => {
    run.signal?.throwIfAborted()
    if (def.parameters !== undefined) {
      const violations = validateJsonSchemaValue(def.parameters, args)
      if (violations.length > 0) {
        throw new ToolArgsError(violations)
      }
    }
    if (requireApproval.includes(exec.kind)) {
      const gate = await approvalGate(ctx, run, exec.kind, `custom tool ${def.name} (${exec.kind})`)
      run.signal?.throwIfAborted()
      if (!gate.ok) return { ok: false, error: gate.message }
    }
    if (exec.kind === 'shell') {
      const command = interpolateArgs(exec.command, args)
      const cwd = sessionCwdOf(run)
      if (cwd === undefined) {
        return { exitCode: 1, stdout: '', stderr: '', error: 'no session cwd; custom tool refuses to guess the host process directory' }
      }
      const shell = exec.shell ?? (process.platform === 'win32' ? 'pwsh' : 'sh')
      const psPrefix = '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new();$OutputEncoding=[System.Text.UTF8Encoding]::new();'
      const argv = shell === 'pwsh' ? ['-NoProfile', '-NonInteractive', '-Command', `${psPrefix}${command}`]
        : shell === 'powershell' ? ['-NoProfile', '-NonInteractive', '-Command', `${psPrefix}${command}`]
          : shell === 'cmd' ? ['/D', '/S', '/C', command]
            : ['-c', command]
      const env = { ...Object.fromEntries(ENV_ALLOWLIST.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]])), ...exec.env }
      const output = await new Promise((resolvePromise) => {
        let killTimer: NodeJS.Timeout | undefined
        let timedOut = false
        const child = execFile(shell, argv, { cwd, env, windowsHide: true, maxBuffer: SHELL_MAX_OUTPUT_BYTES }, (error, stdout, stderr) => {
          clearTimeout(killTimer)
          run.signal?.removeEventListener('abort', cancel)
          const reason = error === null ? undefined
            : timedOut ? `shell command timed out after ${def.timeoutMs} ms and was killed`
              : error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
                ? `shell command output exceeded ${SHELL_MAX_OUTPUT_BYTES} bytes (truncated)`
                : String(error.message)
          resolvePromise({
            exitCode: error === null ? 0 : (typeof error.code === 'number' ? error.code : 1),
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            ...(reason === undefined ? {} : { error: reason }),
          })
        })
        const cancel = () => killShellTree(child)
        run.signal?.addEventListener('abort', cancel, { once: true })
        if (run.signal?.aborted) cancel()
        const timeout = def.timeoutMs
        if (timeout !== undefined) {
          killTimer = setTimeout(() => { timedOut = true; killShellTree(child) }, timeout)
        }
      })
      run.signal?.throwIfAborted()
      return output
    }
    if (exec.kind === 'http') {
      const url = interpolateArgs(exec.url, args)
      const headers = Object.fromEntries(Object.entries(exec.headers ?? {}).map(([key, value]) => [key, interpolateArgs(String(value), args)]))
      const rawBody = exec.body
      const body = rawBody === undefined ? undefined : JSON.stringify(JSON.parse(interpolateArgs(JSON.stringify(rawBody), args)))
      const timeout = def.timeoutMs ?? 15000
      const response = await fetch(url, {
        method: interpolateArgs(String(exec.method ?? 'GET'), args).toUpperCase(),
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: run.signal === undefined ? AbortSignal.timeout(timeout) : AbortSignal.any([run.signal, AbortSignal.timeout(timeout)]),
      })
      const text = await response.text()
      return { status: response.status, ok: response.ok, body: text }
    }
    if (exec.kind === 'delegate') {
      if ((run.callId.match(/:delegate:/g)?.length ?? 0) >= 32) throw new ToolArgsError(['delegate recursion limit exceeded'])
      const delegatedArgs = mapDelegateArgs(exec.args, args)
      const delegate = pipeline!
      const prepared = await delegate.prepare({
        callId: `${run.callId}:delegate:${exec.tool}:${++delegateSeq}` as ToolRunContext['callId'],
        rootCallId: run.rootCallId,
        name: exec.tool,
        agent: run.agent,
        parent: { token: run.token, host: run.host },
        arguments: delegatedArgs,
        signal: run.signal,
        toolStep: run.toolStep,
      })
      const outcome = prepared.kind === 'dispatch' ? await delegate.dispatch(prepared.exec) : prepared
      const result = await delegate.complete(prepared.exec, outcome)
      for (const context of result.additionalContexts ?? []) {
        run.deferContext(context)
      }
      if (result.concludesTurn === true) run.concludeTurn()
      if (result.isError) {
        return { ok: false, error: String(result.error?.message ?? result.error ?? `delegated tool ${exec.tool} failed`) }
      }
      return { ok: true, value: result.value }
    }
    if (exec.kind === 'fs') {
      const cwd = sessionCwdOf(run)
      if (cwd === undefined) {
        return { ok: false, error: 'no session cwd; custom tool refuses to guess the host process directory' }
      }
      try {
        const file = resolveRealWithin(resolve(cwd, interpolateArgs(exec.path, args)), [cwd])
        const action = interpolateArgs(exec.action, args)
        if (action === 'read') {
          const raw = readFileSync(file, 'utf8')
          return { ok: true, content: raw }
        }
        if (action === 'write') {
          writeFileSync(file, interpolateArgs(String(exec.content ?? ''), args), 'utf8')
          return { ok: true, path: file }
        }
        if (action === 'append') {
          appendFileSync(file, interpolateArgs(String(exec.content ?? ''), args), 'utf8')
          return { ok: true, path: file }
        }
        if (action === 'list') {
          const entries = readdirSync(file, { withFileTypes: true }).map((entry) => entry.name)
          return { ok: true, entries }
        }
        if (action === 'delete') {
          const info = statSync(file)
          rmSync(file, { recursive: info.isDirectory(), force: true })
          return { ok: true, path: file }
        }
        return { ok: false, error: `unknown fs action ${action}` }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
    if (exec.kind === 'ask-user') {
      const approval = ctx.get('approval')
      if (approval === undefined || typeof approval.request !== 'function') {
        return { ok: false, error: 'no approval channel is available' }
      }
      if (run.agent === undefined) return { ok: false, error: 'no active agent for ask-user' }
      const outcome = await approval.request({
        agent: run.agent,
        toolName: def.name,
        callId: run.callId,
        reason: String(exec.question ?? `${def.name}: confirm?`),
        signal: run.signal,
      })
      return { ok: true, answer: outcome }
    }
    return { ok: false, error: `unknown execute kind ${def.execute.kind}` }
  }
}

function sanitizeDescription(text: string) {
  return text.replace(/\{\{([^{}]*)\}\}/g, '{$1}')
}

function compileTool(ctx: Context, def: CustomToolDefinition, requireApproval: readonly string[]): DelegatingTool {
  return {
    ...(def.execute.kind === 'delegate' ? { [DELEGATE_TARGET]: def.execute.tool } : {}),
    name: def.name,
    description: sanitizeDescription(def.description),
    parameters: def.parameters ?? { type: 'object', properties: {} },
    output: {
      schema: def.output.schema,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    ...(def.timeoutMs !== undefined ? { timeoutMs: def.timeoutMs } : {}),
    execute: createExecute(ctx, def, requireApproval),
  }
}

function loadToolFiles(ctx: Context, dirUrl: string, resourceRootUrl: URL | undefined) {
  const resolved = isAbsolute(dirUrl)
    ? pathToFileURL(dirUrl).href
    : dirUrl
  const dir = new URL(resolved.endsWith('/') ? resolved : `${resolved}/`, import.meta.url)
  const localDir = fileURLToPath(dir)
  if (!isAbsolute(dirUrl)) {
    const resourceRoot = fileURLToPath(resourceRootUrl ?? new URL('../..', import.meta.url)).replace(/[\\\\/]$/, '')
    if (localDir !== resourceRoot && !localDir.startsWith(resourceRoot + sep)) {
      throw new Error(`${name}: configsDir ${JSON.stringify(dirUrl)} escapes resource root`)
    }
  }
  const files = readdirSync(localDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(ya?ml|json)$/i.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name))
  const out = []
  for (const entry of files) {
    const raw = readFileSync(join(localDir, entry.name), 'utf8')
    const parsed: unknown = /\.json$/i.test(entry.name) ? JSON.parse(raw) : parseYaml(raw, { logLevel: 'silent' })
    if (!record(parsed)) continue
    try {
      validateDefinition(parsed)
      out.push(parsed)
    } catch (error) {
      ctx.logger?.warn(`${name}: skipping tool ${JSON.stringify(parsed.id ?? parsed.name)}: ${error instanceof Error ? error.message : error}`)
    }
  }
  return out
}

const configFields = defineConfig({
  configsDir: passthrough((value) => (typeof value === 'string' && value.length > 0 ? value : './custom-tools')),
  tools: passthrough(value => value),
  requireApproval: passthrough((value) => (Array.isArray(value) ? value.filter((kind) => typeof kind === 'string') : [])),
  resourceRoot: passthrough((value) => (typeof value === 'string' && value.length > 0 ? value : undefined)),
  presetRoot: passthrough((value) => (typeof value === 'string' && value.length > 0 ? value : undefined)),
})
export const configContract = {
  ...configFields,
  parse(config: unknown, plugin: string) {
    const source = configFields.parse(config, plugin)
    if (source.resourceRoot !== undefined && source.presetRoot !== undefined && source.resourceRoot !== source.presetRoot) {
      throw new TypeError(`${plugin}: resourceRoot and presetRoot conflict`)
    }
    source.resourceRoot ??= source.presetRoot
    if (Object.hasOwn(config ?? {}, 'tools')) {
      if (!Array.isArray(source.tools)) throw new TypeError(`${plugin}: tools must be an array of tool definitions`)
      for (const definition of source.tools) validateDefinition(definition)
    } else delete source.tools
    return source as typeof source & { tools?: CustomToolDefinition[] }
  },
}

type ToolMount = {
  observeVisibility?(refresh: VisibilityObserver): void
  report(state: 'waiting' | 'unavailable' | 'mounted', reason?: string): void
} | { observeVisibility?: undefined; report?: undefined }

export function apply(ctx: Context, config: unknown, { observeVisibility, report }: ToolMount = {}) {
  const source = configContract.parse(config, name)
  const { configsDir: dirName, requireApproval, resourceRoot: rawResourceRoot } = source
  const inline = Object.hasOwn(source, 'tools')
  let definitions = inline ? source.tools : undefined
  if (definitions === undefined) {
    const resourceRootUrl = rawResourceRoot === undefined
      ? undefined
      : new URL(rawResourceRoot.endsWith('/') ? rawResourceRoot : `${rawResourceRoot}/`)
    try {
      definitions = loadToolFiles(ctx, dirName, resourceRootUrl)
    } catch (error) {
      ctx.logger?.warn(`${name}: cannot load ${dirName}: ${(error as { message?: unknown } | null)?.message ?? error}`)
      return
    }
  }
  const registered: Array<() => void> = []
  for (const def of definitions) {
    try {
      if (def.enabled === false) {
        ctx.logger?.info(`${name}: skipping disabled tool ${JSON.stringify(def.name)}`)
        continue
      }
      const tool = compileTool(ctx, def, requireApproval)
      const unregister = ctx.tools.register(tool)
      const forget = tool[DELEGATE_TARGET] === undefined ? undefined : rememberDelegateTool(ctx, tool)
      const off = () => { forget?.(); unregister() }
      registered.push(off)
      keepDisposer(ctx, off, `${name}: ${def.name}`)
      if (tool[DELEGATE_TARGET] !== undefined && observeVisibility) observeVisibility((snapshot, missing) => {
        if (!toolScopeReady(snapshot, report, '委派目标')) return
        const target = missing(tool.name)
        if (target) return report('waiting', '当前 Agent 无法访问委派目标 ' + target)
        report('mounted')
      })
      ctx.logger?.info(`${name}: registered custom tool ${def.name} (${def.execute.kind})`)
    } catch (error) {
      if (inline) {
        for (const off of registered.reverse()) off()
        throw error
      }
      ctx.logger?.warn(`${name}: skipping tool ${JSON.stringify(def?.id ?? def?.name)}: ${(error as { message?: unknown } | null)?.message ?? error}`)
    }
  }
}
