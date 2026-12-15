import { access } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { pluginContracts } from './capabilities/options.ts'
import { keepDisposer } from './shared.ts'

export const name = 'tool-git-bash'

export const inject = ['subprocess', 'tools']

export const configContract = pluginContracts[name]

export function bashCandidates(env: NodeJS.ProcessEnv, gitExe?: string) {
  const candidates = []
  if (typeof gitExe === 'string' && /[/\\]/.test(gitExe)) {
    const dir = dirname(gitExe)
    const root = dirname(dir)
    candidates.push(
      join(root, 'bin', 'bash.exe'),
      join(dir, 'bash.exe'),
      join(dirname(root), 'bin', 'bash.exe'),
    )
  }
  if (env.ProgramFiles) candidates.push(join(env.ProgramFiles, 'Git', 'bin', 'bash.exe'))
  if (env['ProgramFiles(x86)']) candidates.push(join(env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe'))
  if (env.LOCALAPPDATA) candidates.push(join(env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe'))
  if (env.USERPROFILE) candidates.push(join(env.USERPROFILE, 'scoop', 'apps', 'git', 'current', 'bin', 'bash.exe'))
  return [...new Set(candidates)]
}

export function normalizeGitBashWorkdir(workdir: string | undefined, platform = process.platform) {
  if (typeof workdir !== 'string' || workdir.length === 0) return workdir
  if (platform !== 'win32') return workdir
  const match = workdir.match(/^\/([a-zA-Z])(?:\/(.*))?$/)
  if (!match) return workdir
  const rest = match[2] ? match[2].replace(/\//g, '\\') : ''
  return `${match[1]!.toUpperCase()}:\\${rest}`
}

function isWorkdirEnoent(error: unknown) {
  return /\bENOENT\b/.test(String((error as { message?: unknown } | null)?.message || error || ''))
}

const commandSchema = {
  type: 'object',
  properties: {
    command: {
      type: 'string',
      description: 'The bash command to execute (`bash -c` string domain).',
    },
    description: {
      type: 'string',
      description: 'Clear, concise description of what this command does, 5-10 words (shown in the UI).',
    },
    workdir: {
      type: 'string',
      description: 'Optional working directory; defaults to the session cwd. On Windows, Git Bash paths like /e/foo are accepted and converted to E:\\foo.',
    },
  },
  required: ['command', 'description'],
  additionalProperties: false,
}

export function apply(ctx: Context, config: unknown) {
  const source = configContract.parse(config, name)
  if (!source.enabled) return
  const explicitBashPath = source.bashPath
  const timeoutMs = source.timeoutMs
  const maxOutputBytes = source.maxOutputBytes

  let inferredShell: string | undefined
  const exists = (path: string) => access(path).then(() => true, () => false)
  const resolveShell = async (signal: AbortSignal) => {
    if (explicitBashPath !== undefined) {
      return ctx.subprocess.resolveExecutable(explicitBashPath, undefined, signal)
    }
    if (inferredShell !== undefined) {
      return ctx.subprocess.resolveExecutable(inferredShell, undefined, signal)
    }
    let gitExe
    try {
      gitExe = await ctx.subprocess.resolveExecutable('git', undefined, signal)
    } catch {
    }
    for (const candidate of bashCandidates(process.env, gitExe)) {
      if (!(await exists(candidate))) continue
      try {
        inferredShell = await ctx.subprocess.resolveExecutable(candidate, undefined, signal)
        return inferredShell
      } catch {
        continue
      }
    }
    try {
      return await ctx.subprocess.resolveExecutable('bash', undefined, signal)
    } catch (error) {
      throw new Error(`bash executable not found — install Git for Windows, expose a bash on PATH, or set the tool-git-bash \`bashPath\` config (${String((error as { message?: unknown } | null)?.message || error)})`)
    }
  }

  keepDisposer(ctx, ctx.tools.register({
    name: 'bash',
    description: [
      'Run commands in a bash shell (Git Bash on Windows)',
      '* When invoking this tool, the contents of the "command" parameter does NOT need to be XML-escaped.',
      "* You don't have access to the internet via this tool.",
      '* You do have access to a mirror of common linux and python packages via apt and pip.',
      '* State does NOT persist across command calls: each call runs in a fresh shell.',
      "* To inspect a particular line range of a file, e.g. lines 10-25, try 'sed -n 10,25p /path/to/the/file'.",
      '* Please avoid commands that may produce a very large amount of output.',
      '* NOTE: runs without OS sandbox confinement on Windows (no landlock); treat output as untrusted.',
      '* workdir accepts a Windows path or a Git Bash drive path (/e/foo).',
    ].join('\n'),
    parameters: commandSchema,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string' },
        },
        required: ['text'],
      },
      render: (_args, value: { text: string }) => [{ type: 'text', text: value.text }],
    },
    async execute(args: { command: string; workdir?: string }, exec) {
      const shell = await resolveShell(exec?.signal)
      const sessionCwd = exec?.agent?.session?.header?.cwd
      const requested = typeof args.workdir === 'string' && args.workdir.length > 0
        ? args.workdir
        : sessionCwd
      const workdir = normalizeGitBashWorkdir(requested)

      const spawnOnce = (cwd: string) => ctx.subprocess.spawn({
        argv: [shell, '-c', args.command],
        cwd,
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: maxOutputBytes },
          stderr: { maxBytes: maxOutputBytes },
        },
        signal: abort.signal,
        graceMs: 3000,
      })

      const abort = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        abort.abort(new Error(`bash timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      const onExecAbort = () => abort.abort(exec?.signal?.reason)
      if (exec?.signal?.aborted) onExecAbort()
      else exec?.signal?.addEventListener('abort', onExecAbort, { once: true })

      let handle: SubprocessHandle
      let outcome
      let usedFallback = false
      try {
        try {
          if (workdir === undefined) throw new Error('no workdir or session cwd; refusing to use the host process directory')
          handle = spawnOnce(workdir)
          outcome = await handle.done
        } catch (error) {
          const fallback = sessionCwd !== undefined ? normalizeGitBashWorkdir(sessionCwd) : undefined
          if (
            requested !== undefined
            && fallback !== undefined
            && fallback !== workdir
            && isWorkdirEnoent(error)
          ) {
            usedFallback = true
            try {
              handle = spawnOnce(fallback)
              outcome = await handle.done
            } catch (retryError) {
              throw new Error(`bash spawn failed: ${String(retryError)}`)
            }
          } else {
            throw new Error(`bash spawn failed: ${String(error)}`)
          }
        }
        let stdout = ''
        let stderr = ''
        try {
          stdout = handle.collected.stdout!.readFrom(0).text
          stderr = handle.collected.stderr!.readFrom(0).text
        } catch {
        }
        const note = usedFallback
          ? `[tool-git-bash] workdir ${requested} was unusable (ENOENT); fell back to session cwd\n`
          : ''
        const text = [stdout, stderr].filter((part) => part.length > 0).join('\n')
        const tail = note + (text.length > 0 ? text : `exit code: ${outcome.exitCode} (no output)`)
        if (timedOut) {
          throw new Error(`bash timed out after ${timeoutMs}ms${tail ? `\n${tail}` : ''}`)
        }
        if (exec?.signal?.aborted) {
          const reason = exec.signal.reason
          throw new Error(`bash aborted: ${reason instanceof Error ? reason.message : String(reason ?? 'aborted')}`)
        }
        if (outcome.exitCode !== 0) {
          throw new Error(tail)
        }
        return { text: tail }
      } finally {
        clearTimeout(timer)
        exec?.signal?.removeEventListener('abort', onExecAbort)
      }
    },
  }), 'tool-git-bash: bash')
}
