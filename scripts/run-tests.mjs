import { spawn } from 'node:child_process'
import { existsSync, globSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { run } from 'node:test'
import { spec } from 'node:test/reporters'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pnpmInvocation } from './pnpm.mjs'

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

function invoke({ command, args, shell = false }, cwd) {
  return new Promise(resolve => {
    const child = spawn(command, args, { cwd, stdio: 'inherit', shell })
    child.on('error', error => console.error(`[run-tests] 无法启动 ${command}: ${error.message}`))
    child.once('close', code => resolve(code ?? 1))
  })
}

function buildInvocation() {
  const execPath = process.env.npm_execpath
  const args = ['--dir', root, 'build']
  if (execPath && existsSync(execPath)) return pnpmInvocation(execPath, args)
  return { command: 'pnpm', args, shell: true }
}

async function tests() {
  const concurrency = Math.min(6, availableParallelism())
  const pattern = join(root, 'test', '**', '*.test.mjs').replaceAll('\\', '/')
  if (forward.length) {
    const runPatterns = patterns.length > 0
      ? patterns
      : [pattern]
    const flags = nodeFlags.some((flag) => flag.startsWith('--test-concurrency'))
      ? nodeFlags
      : [...nodeFlags, `--test-concurrency=${concurrency}`]
    const withTimeout = flags.some((flag) => flag.startsWith('--test-timeout'))
      ? flags
      : [...flags, '--test-timeout=10000']
    return invoke({ command: process.execPath, args: ['--test', ...withTimeout, ...runPatterns] }, runDir)
  }
  const files = globSync(pattern).map(file => ({ file, size: statSync(file).size }))
    .sort((a, b) => b.size - a.size).map(({ file }) => file)
  if (!files.length) throw new Error('未找到测试文件')
  const stream = run({ cwd: runDir, files, concurrency, timeout: 10000 })
  let passed = false
  stream.on('test:summary', summary => { if (!summary.file) passed = summary.success && summary.counts.tests > 0 })
  for await (const output of stream.compose(spec)) process.stdout.write(output)
  return passed ? 0 : 1
}

try {
  process.env.TEMP = process.env.TMP = runDir
  process.env.DSH_HOME = join(runDir, 'dsh-home')
  const build = invoke(buildInvocation(), root)
  if (forward.length) {
    process.exitCode = (await build) || await tests()
  } else {
    // 仓库用例直接加载源码。外部指定的测试或加载器仍等待构建完成。
    try {
      process.exitCode = await tests()
    } finally {
      const code = await build
      if (code) process.exitCode = code
    }
  }
} finally {
  rmSync(runDir, { recursive: true, force: true })
}
