import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdtempSync, openSync, readSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const runDir = mkdtempSync(join(tmpdir(), 'pt-test-run-'))
const forward = process.argv.slice(2)
  .filter((arg) => arg !== '--')
  .flatMap((arg) => arg.split(/[,\s]+/))
  .filter((arg) => arg.length > 0)
const VALUE_FLAGS = new Set([
  '--test-name-pattern', '--test-skip-pattern', '--test-reporter', '--test-reporter-destination',
  '--test-concurrency', '--test-timeout', '--test-shard', '--import', '--loader', '--require',
])
const nodeFlags = []
const patterns = []
for (let index = 0; index < forward.length; index += 1) {
  const arg = forward[index]
  if (!arg.startsWith('-')) {
    patterns.push(/^[A-Za-z]:/.test(arg) || arg.startsWith('.') ? arg : join(root, arg))
    continue
  }
  nodeFlags.push(arg)
  const value = forward[index + 1]
  if (VALUE_FLAGS.has(arg) && value !== undefined && !value.startsWith('-')) {
    nodeFlags.push(value)
    index += 1
  }
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? runDir,
    stdio: 'inherit',
    shell: options.shell === true,
    env: {
      ...process.env,
      TEMP: runDir,
      TMP: runDir,
      ...options.env,
    },
  })
  if (result.error !== undefined) {
    process.stderr.write(`[run-tests] 无法启动 ${command}: ${String(result.error.message)}\n`)
    return 1
  }
  return result.status ?? 1
}

function isNativeBinary(path) {
  const fd = openSync(path, 'r')
  try {
    const head = Buffer.alloc(4)
    if (readSync(fd, head, 0, 4, 0) < 4) return false
    const magic = head.readUInt32BE(0)
    return magic === 0x7f454c46
      || magic === 0xfeedface || magic === 0xfeedfacf
      || magic === 0xcafebabe || magic === 0xcffaedfe
      || (head[0] === 0x4d && head[1] === 0x5a)
  } finally {
    closeSync(fd)
  }
}

function buildInvocation() {
  const execPath = process.env.npm_execpath
  if (typeof execPath === 'string' && execPath.length > 0 && existsSync(execPath)) {
    if (/\.exe$/i.test(execPath) || isNativeBinary(execPath)) {
      return { command: execPath, args: ['--dir', root, 'build'], shell: false }
    }
    return { command: process.execPath, args: [execPath, '--dir', root, 'build'], shell: false }
  }
  return { command: 'pnpm', args: ['--dir', root, 'build'], shell: true }
}

let code = 1
try {
  const build = buildInvocation()
  code = run(build.command, build.args, { cwd: root, shell: build.shell })
  if (code === 0) {
    const runPatterns = patterns.length > 0
      ? patterns
      : [join(root, 'test', '**', '*.test.mjs').replaceAll('\\', '/')]
    const flags = nodeFlags.some((flag) => flag.startsWith('--test-concurrency'))
      ? nodeFlags
      : [...nodeFlags, '--test-concurrency=4']
    const withTimeout = flags.some((flag) => flag.startsWith('--test-timeout'))
      ? flags
      : [...flags, '--test-timeout=10000']
    code = run(process.execPath, ['--test', ...withTimeout, ...runPatterns], { env: { DSH_HOME: join(runDir, 'dsh-home') } })
  }
} finally {
  rmSync(runDir, { recursive: true, force: true })
}
process.exit(code)
