/**
 * tool-config-engine — 自定义工具引擎（配置驱动 → ctx.tools.register）。
 *
 * 工具定义优先从 tools 内联读取，缺字段时兼容 configsDir 目录。
 * 源 = module.yml 顶层 customTools 段，每份一个工具定义：
 *   id / name / description / timeoutMs / parameters（标准 JSON Schema
 *   object，装配方已用官方 @deepseek-ai/dsh-tools 的
 *   parameterSchemaSpecToJsonSchema / valueSchemaSpecToJsonSchema 把
 *   module.yml 的 dsh-tools DSL 转换）/ output.schema / execute.{kind, ...}
 *
 * 执行器（kind）：
 *   shell    — 命令执行（execFile 无 shell 解析，env 白名单，cwd=会话工作区）
 *   http     — fetch 请求（method/url/headers/body，{{args.x}} 插值）
 *   delegate — 委托已注册工具（经官方 ToolExecutionPipeline 走
 *              完整官方管线：参数/输出校验、allow/deny/ask、pre/execute/post
 *              waterfall、timeout、nested token 与 durable result）
 *   fs       — 文件操作（read/write/append/list/delete，真实路径限定 cwd 内）
 *   ask-user — approval 通道询问用户（结果文本化）
 *
 * 安全：行 config.requireApproval = [kind...] 时该执行器先过 approval 门
 * （无 approval 服务则拒绝）；内联定义整批校验，旧路径模式保留逐条告警跳过。
 * 工具注册经 disposer 契约（keepDisposer），插件卸载自动撤销。
 *
 * ── 能力提供者边界（T4）────────────────────────────────────────────────────
 * 本模块是**能力提供者**，不是触发器。分类判据（与组合源 tool-config-engine.yml
 * 同一份措辞）：
 *   - 会给模型提供可调用能力（注册工具 / 域 / 服务）的 → 能力提供者；
 *   - 干预流程（改提示词、改装配、裁决、追加）的 → 声明式触发器。
 * 因此本模块**不接入** engine/trigger.mjs：它不订阅装配 waterfall，也没有
 * 声明式触发器（`if`/`then` 声明），只在装配期把 module.yml 的 customTools 段编译出的工具注册进官方
 * registry。强行并进触发器会让引擎同时承担「提供能力」与「干预流程」两种职责。
 *
 * 样板收敛：
 *   - 配置声明走 fields.mjs 的 `defineConfig`（未知键在挂载期 fail loud）；
 *   - 注册走 disposer 契约：单次注册用 shared.keepDisposer（register() 返回的正是
 *     它自己的 effect disposer）；需要整组原子回滚或定向撤销句柄时才用 ctx.effect；
 *   - 降级告警统一 `${name}: <what>; <fallback>` 一个前缀格式。
 *
 * 能力提供：把 module.yml 的 customTools 段注册进官方 tools registry；模型可见工具名
 * 在装配期决定，引擎侧无法静态枚举（本模块不导出 provider 登记）。
 *
 * 文件归属校正（PLAN T4）：第三个指定提供者 str-replace-editor 由
 * engine/compositions/source/local/filesystem-editor.yml:20 引用**官方**包
 * `@deepseek-ai/dsh-tool-str-replace-editor`，本仓库没有对应 `.mjs`；
 * engine/tool-git-bash.mjs 提供的是 `bash` 工具，**不是**第三个指定提供者。
 */

import { readFileSync, readdirSync, writeFileSync, appendFileSync, rmSync, statSync } from 'node:fs'
import { execFile, execFileSync } from 'node:child_process'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse as parseYaml } from './vendor/yaml/index.js'
import { importHostPackage } from './host-package.mjs'
import { resolveRealWithin } from './path-safety.mjs'
import { validateDefinition, DELEGATE_TARGET, rememberDelegateTool } from './tool-definition.mjs'
import { executableToolDefinition } from './tool-scope.mjs'
import { defineConfig, passthrough } from './fields.mjs'
import { keepDisposer } from './shared.mjs'

const { ToolArgsError } = await importHostPackage('@deepseek-ai/dsh-tools')
const { ToolExecutionPipeline } = await importHostPackage('@deepseek-ai/dsh-tools/pipeline')

/** Cordis 插件名，供 loader 诊断使用。 */
export const name = 'tool-config-engine'

export const inject = ['tools']

/** shell 执行器只继承工作目录和程序启动所需的非凭据环境变量。 */
const ENV_ALLOWLIST = [
  'PATH', 'PATHEXT', 'SystemRoot', 'COMSPEC', 'TEMP', 'TMP',
  'USERPROFILE', 'HOME', 'DSH_HOME', 'DSH_WORKSPACE', 'DSH_SESSION_ID',
]

/**
 * shell 输出上限（stdout/stderr 各自）：超限时 execFile 以
 * ERR_CHILD_PROCESS_STDIO_MAXBUFFER 失败并保留截断输出，错误文本说明原因。
 */
const SHELL_MAX_OUTPUT_BYTES = 1024 * 1024

/** 超时尽量结束整棵子进程树；Windows 用 taskkill /T，失败再退回 child.kill。 */
function killShellTree(child) {
  if (child === undefined || child.pid === undefined) return
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      return
    } catch { /* taskkill 不可用时退回单进程 kill */ }
  }
  try { child.kill() } catch { /* 已退出 */ }
}

/** 插值 {{args.x.y}} → 参数深取值（缺失保留字面）。 */
function interpolateArgs(text, args) {
  return String(text ?? '').replace(/\{\{args\.([A-Za-z0-9_.]+)\}\}/g, (_whole, path) => {
    let value = args
    for (const part of String(path).split('.')) {
      if (value === null || typeof value !== 'object') return _whole
      value = value[part]
    }
    return value === undefined || value === null ? _whole : String(value)
  })
}

/**
 * 按 JSON Schema 子集校验参数值（引擎侧输入校验；官方 defineTool 的 validateArgs
 * 同样校验——registry 对裸 register 工具不校验参数，引擎自持保证"非法参数在执行前
 * 失败且实现不运行"）。object required/additionalProperties:false、array items、
 * scalar type/enum/const、oneOf 覆盖；annotation-only（无 type）视为任意 JSON。
 */
function validateJsonSchemaValue(schema, value) {
  const violations = []
  const walk = (node, value, path) => {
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
    if (type === undefined) return // annotation-only = unconstrained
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
      value.forEach((item, index) => walk(node.items, item, path + '[' + index + ']'))
    }
    if (type === 'object' && typeof value === 'object' && value !== null && !Array.isArray(value)) {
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

/** approval 门：requireApproval 含该 kind 时先请求批准；无 approval 服务拒绝。 */
async function approvalGate(ctx, exec, kind, reason) {
  const approval = ctx.get('approval')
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

/** delegate args 映射：完整引用（{{args.x}}）透传原始类型（数组/数字/布尔不字符串化）；
 *  部分引用（前缀-{{args.x}}）插值为字符串；非插值值原样。 */
function mapDelegateArgs(execArgs, args) {
  const FULL_REF_RE = /^\{\{args\.([A-Za-z0-9_.]+)\}\}$/
  const mapValue = (value) => {
    if (Array.isArray(value)) return value.map(mapValue)
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, mapValue(child)]))
    }
    if (typeof value === 'string') {
      const ref = FULL_REF_RE.exec(value)
      if (ref !== null) {
        let resolved = args
        for (const part of ref[1].split('.')) {
          if (resolved === null || typeof resolved !== 'object') {
            resolved = undefined
            break
          }
          resolved = resolved[part]
        }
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

/** 工具只能在调用者会话的 cwd 里工作；无会话时拒绝猜宿主进程目录。 */
function sessionCwdOf(run) {
  const cwd = run?.agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
}

/** 执行器分发：返回成功值（registry 按 output.schema 校验）。 */
function createExecute(ctx, def, requireApproval) {
  const exec = def.execute
  const pipeline = exec.kind === 'delegate' ? new ToolExecutionPipeline(ctx, {
    get: (name, agent, toolStep) => executableToolDefinition(ctx.tools, name, agent, toolStep),
  }) : undefined
  // 同一外层调用里重复 delegate 同名工具时，序号保证调用身份不塌缩。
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
      // pwsh/powershell：重定向输出时强制 UTF-8（默认随控制台代码页，中文会乱码）。
      const psPrefix = '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new();$OutputEncoding=[System.Text.UTF8Encoding]::new();'
      const argv = shell === 'pwsh' ? ['-NoProfile', '-NonInteractive', '-Command', `${psPrefix}${command}`]
        : shell === 'powershell' ? ['-NoProfile', '-NonInteractive', '-Command', `${psPrefix}${command}`]
          : shell === 'cmd' ? ['/D', '/S', '/C', command]
            : ['-c', command]
      const env = { ...Object.fromEntries(ENV_ALLOWLIST.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]])), ...exec.env }
      const output = await new Promise((resolvePromise) => {
        let killTimer
        let timedOut = false
        const child = execFile(shell, argv, { cwd, env, windowsHide: true, maxBuffer: SHELL_MAX_OUTPUT_BYTES }, (error, stdout, stderr) => {
          clearTimeout(killTimer)
          run.signal?.removeEventListener('abort', cancel)
          // 超时被杀与输出超限都不是普通退出码：error 文本必须能区分二者（不新增输出字段）。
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
        // execFile can finish spawning before the abort listener is attached.
        if (run.signal?.aborted) cancel()
        const timeout = def.timeoutMs
        if (timeout !== undefined && Number.isSafeInteger(timeout) && timeout > 0) {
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
      // nested dispatch：走完整官方管线（校验/allow-deny-ask/pre-execute/post/
      // timeout/nested token/durable result），调用身份由外层 callId 稳定派生，
      // 禁止 Date.now() 生成调用身份。
      const prepared = await pipeline.prepare({
        callId: `${run.callId}:delegate:${exec.tool}:${++delegateSeq}`,
        rootCallId: run.rootCallId,
        name: exec.tool,
        agent: run.agent,
        parent: { token: run.token, environment: run.environment },
        arguments: delegatedArgs,
        signal: run.signal,
        toolStep: run.toolStep,
      })
      const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
      const result = await pipeline.complete(prepared.exec, outcome)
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
        // 词法 resolve 挡不住 symlink/junction：统一用真实路径判定，不存在的目标按父目录解析。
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
    return { ok: false, error: `unknown execute kind ${exec.kind}` }
  }
}

/** 宿主 system-prompt 对 section 文本做 {{var}} 变量校验（变量名须匹配 [a-z][a-z0-9_]* 且已注册），
 *  工具 description 进入 tools:sdk 段；description 中的双花括号字面量会炸掉整轮提示词组装
 *  （malformed / unknown prompt variable reference）。把配对的 {{...}} 统一降级为单花括号
 *  示意（{...}），其余字面保留；不配对的 {{ 宿主按字面处理，无需处理。 */
function sanitizeDescription(text) {
  return text.replace(/\{\{([^{}]*)\}\}/g, '{$1}')
}

/** 单份工具定义 → 编译为完整官方 ToolDefinition（不含 id）。
 *  parameters/output.schema 已是装配方编译的标准 JSON Schema；无参数
 *  工具补空 object Schema（官方模型 schema 需要 parameters 存在）。 */
function compileTool(ctx, def, requireApproval) {
  return {
    ...(def.execute.kind === 'delegate' ? { [DELEGATE_TARGET]: def.execute.tool } : {}),
    name: def.name,
    description: sanitizeDescription(def.description),
    parameters: def.parameters ?? { type: 'object', properties: {} },
    output: {
      schema: def.output.schema,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    ...(Number.isSafeInteger(def.timeoutMs) && def.timeoutMs > 0 ? { timeoutMs: def.timeoutMs } : {}),
    execute: createExecute(ctx, def, requireApproval),
  }
}

/** 兼容独立入口的工具定义文件加载（*.yml / *.json）。 */
function loadToolFiles(dirUrl, resourceRootUrl) {
  const resolved = isAbsolute(dirUrl)
    ? pathToFileURL(dirUrl).href
    : dirUrl
  const dir = new URL(resolved.endsWith('/') ? resolved : `${resolved}/`, import.meta.url)
  const localDir = fileURLToPath(dir)
  // 相对 configsDir 只允许解析到资源允许根内；绝对路径（显式配置/测试桩）保持允许。
  // 允许根显式注入优先（引擎由插件包提供时必需），缺省沿用
  // 「引擎上一级目录」这一历史布局推导。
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
    const parsed = /\.json$/i.test(entry.name) ? JSON.parse(raw) : parseYaml(raw, { logLevel: 'silent' })
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) out.push(parsed)
  }
  return out
}

/**
 * 配置契约：白名单由字段声明派生（此前没有白名单，未知键被静默忽略）。
 * requireApproval 迁移前对**非数组取 `[]`**、对数组**过滤掉非字符串项**（宽容而非报错），
 * configsDir 对非字符串/空串取默认值——两者都用 passthrough 保住该语义。
 * tools 是显式内联输入，缺字段与空数组分开处理；旧字段保留原来的宽容语义。
 */
const configFields = defineConfig({
  configsDir: passthrough((value) => (typeof value === 'string' && value.length > 0 ? value : './custom-tools')),
  tools: passthrough(value => value),
  requireApproval: passthrough((value) => (Array.isArray(value) ? value.filter((kind) => typeof kind === 'string') : [])),
  // 资源允许根（绝对 file URL），保留旧名输入；两者都不改变历史路径授权边界。
  resourceRoot: passthrough((value) => (typeof value === 'string' && value.length > 0 ? value : undefined)),
  presetRoot: passthrough((value) => (typeof value === 'string' && value.length > 0 ? value : undefined)),
})
export const configContract = {
  ...configFields,
  parse(config, plugin) {
    const source = configFields.parse(config, plugin)
    if (source.resourceRoot !== undefined && source.presetRoot !== undefined && source.resourceRoot !== source.presetRoot) {
      throw new TypeError(`${plugin}: resourceRoot and presetRoot conflict`)
    }
    source.resourceRoot ??= source.presetRoot
    if (Object.hasOwn(config ?? {}, 'tools')) {
      if (!Array.isArray(source.tools)) throw new TypeError(`${plugin}: tools must be an array of tool definitions`)
      // 在任何注册前完整校验，坏内联不得回落旧目录或留下半份工具。
      for (const definition of source.tools) validateDefinition(definition)
    } else delete source.tools
    return source
  },
}

/** 插件入口：优先注册内联 tools，缺字段时兼容 configsDir。 */
export function apply(ctx, config) {
  const source = configContract.parse(config, name)
  const { configsDir: dirName, requireApproval, resourceRoot: rawResourceRoot } = source
  let definitions = source.tools
  if (!Object.hasOwn(source, 'tools')) {
    const resourceRootUrl = rawResourceRoot === undefined
      ? undefined
      : new URL(rawResourceRoot.endsWith('/') ? rawResourceRoot : `${rawResourceRoot}/`)
    try {
      definitions = loadToolFiles(dirName, resourceRootUrl)
    } catch (error) {
      ctx.logger?.warn(`${name}: cannot load ${dirName}: ${error?.message ?? error}`)
      return
    }
  }
  const registered = []
  for (const def of definitions) {
    try {
      validateDefinition(def)
      if (def.enabled === false) {
        ctx.logger?.info(`${name}: skipping disabled tool ${JSON.stringify(def.name)}`)
        continue
      }
      const tool = compileTool(ctx, def, requireApproval)
      // 注册走 disposer 契约：register() 返回的正是它自己的 effect disposer，
      // keepDisposer 把该 disposer 纳入本插件的资源所有权（卸载即撤销）。fiber 已卸载时
      // register() 内部先抛 INACTIVE_EFFECT（与改写前 ctx.effect 的前置断言同一错误），
      // 因此注册不会发生——降级语义与错误消息逐字不变。
      const unregister = ctx.tools.register(tool)
      const forget = tool[DELEGATE_TARGET] === undefined ? undefined : rememberDelegateTool(ctx, tool)
      const off = () => { forget?.(); unregister() }
      registered.push(off)
      keepDisposer(ctx, off, `${name}: ${def.name}`)
      ctx.logger?.info(`${name}: registered custom tool ${def.name} (${def.execute.kind})`)
    } catch (error) {
      if (Object.hasOwn(source, 'tools')) {
        for (const off of registered.reverse()) off()
        throw error
      }
      ctx.logger?.warn(`${name}: skipping tool ${JSON.stringify(def?.id ?? def?.name)}: ${error?.message ?? error}`)
    }
  }
}
