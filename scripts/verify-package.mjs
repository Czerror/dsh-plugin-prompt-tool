import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { pnpmInvocation } from './pnpm.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const REQUIRED_DIRS = ['lib', 'engine', ...['modules', 'skills', 'templates'].filter(name => statSync(join(root, name), { throwIfNoEntry: false })?.isDirectory())]
const REQUIRED_FILES = ['cordis.patch.yml', 'package.json', 'README.md', 'LICENSE']

const SMOKE = `import assert from 'node:assert/strict'
import { statSync, writeFileSync } from 'node:fs'

const retiredPaths = [
  './early',
  './engine/approval-decisions-early.mjs',
  './engine/delegation-limits-early.mjs',
  './engine/escalation-decisions-early.mjs',
  './engine/filesystem-policy-early.mjs',
  './engine/fs-tool-early.mjs',
  './engine/instructions-budget-bridge.d.mts',
  './engine/instructions-budget-bridge.mjs',
  './engine/instructions-budget-early.d.mts',
  './engine/instructions-budget-early.mjs',
  './engine/message-shape-guards-early.mjs',
  './engine/messages-current-system-early.mjs',
  './engine/process-defaults-early.mjs',
  './engine/provider-hook-decisions-early.mjs',
  './engine/provider-system-roles-early.mjs',
  './engine/read-limits-early.mjs',
  './engine/request-budget-bridge.mjs',
  './engine/request-budget-early.mjs',
  './engine/result-text-early.mjs',
]
for (const path of retiredPaths) {
  const code = path === './early' ? 'ERR_PACKAGE_PATH_NOT_EXPORTED' : 'ERR_MODULE_NOT_FOUND'
  await assert.rejects(import('dsh-plugin-prompt-tool' + path.slice(1)), { code })
}
const plugin = await import('dsh-plugin-prompt-tool')
const delivery = plugin.CAPABILITY_CATALOG.find(item => item.use === 'plugin.presentation')
assert.ok(delivery.options.includes('mainMode'))
assert.equal(plugin.SETTING_DEFINITIONS.mainToolMode.storageLayer, 'tool-pipeline')
assert.throws(() => plugin.parseCapabilities([{use: './unregistered'}]))
assert.equal(plugin.parseCapabilities([{use: delivery.use}])[0].use, delivery.use)
if (plugin.name !== 'prompt-tool' || typeof plugin.apply !== 'function') throw new Error('主入口导出不完整')
if (typeof plugin.Config !== 'function') throw new Error('主入口缺少 Config（Cordis 配置 schema）')
// 数组 inject 声明的是**必需**服务；webServer 这类可选服务只能动态等待，不能写进静态表。
const REQUIRED_INJECT = ['commands', 'llm']
const inject = Array.isArray(plugin.inject) ? [...plugin.inject].sort() : []
if (inject.join(',') !== [...REQUIRED_INJECT].sort().join(',')) {
  throw new Error('主入口 inject 必须恰好是 ' + REQUIRED_INJECT.join('/') + '（可选服务不得写进静态表）')
}
for (const symbol of ['loadPromptTemplates', 'writeModule', 'userModulesDir']) {
  if (typeof plugin[symbol] !== 'function') throw new Error('主入口缺少 ' + symbol)
}
const { compileRules, compileRulePlan, getRuleEditorMeta } = await import('dsh-plugin-prompt-tool/engine/rule-spec.mjs')
const root = import.meta.resolve('dsh-plugin-prompt-tool/package.json')
for (const id of ['rule-spec', 'schema', 'context-activation', 'actions/catalog', 'conditions/index', 'conditions/subject', 'host-control-catalog']) {
  const path = 'engine/' + id + '.mjs'
  const entry = await import('dsh-plugin-prompt-tool/' + path)
  const legacy = await import(new URL(path, root))
  assert.deepEqual(Object.keys(legacy), Object.keys(entry), path)
  for (const key of Object.keys(entry)) assert.equal(legacy[key], entry[key], path + ':' + key)
}
const declarations = import.meta.resolve('dsh-plugin-prompt-tool/engine/rule-spec.d.mts')
assert.ok(statSync(new URL(declarations)).isFile())
const recovery = await import('dsh-plugin-prompt-tool/engine/generation-recovery.mjs')
const maintenance = await import('dsh-plugin-prompt-tool/engine/generation-recovery-maintenance.mjs')
assert.equal(typeof recovery.recoveryCompactionOf, 'function')
assert.equal(maintenance.recoveryCompactionOf, recovery.recoveryCompactionOf)
assert.ok(getRuleEditorMeta().predicates.length && getRuleEditorMeta().actions.length)
const { TOOL_PRESENTATION_MODES } = await import('dsh-plugin-prompt-tool/engine/capabilities/options.mjs')
assert.equal(plugin.SETTING_DEFINITIONS.mainToolMode.options, TOOL_PRESENTATION_MODES)
const rules = [{ id: 'smoke', then: [{ id: 's', kind: 'inject-text', config: { layer: 'pre-step', strategy: 'context-activation', text: '{{module.get::greeting}}', params: { activation: { scan: 'batch' }, keys: ['hello'], templateEvaluation: true } } }] }]
const compiled = compileRules(rules)
assert.equal(structuredClone(compileRulePlan(rules))[0].id, 'smoke')
if (compiled.length !== 1 || compiled[0].actions.length !== 1) throw new Error('包内引擎编译规则失败')
writeFileSync(new URL('./notice.yml', import.meta.url), 'text: "pack smoke"')
const [notice] = compileRules([{ id: 'notice', then: [
  { id: 'body', kind: 'inject-text', config: { layer: 'pre-step', templateFile: './notice.yml' } },
] }], { promptConfigOptions: { templateBaseUrl: import.meta.url, templateModuleRoot: new URL('./', import.meta.url) } })
assert.deepEqual(notice.actions[0].compiledConfig.texts, ['pack smoke'])
console.log('smoke: 主入口、退役路径与原生规则编译均通过')
`

const failures = []
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const listFiles = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name)
  return entry.isDirectory() ? listFiles(path) : [path]
})
const quote = (value) => `"${value}"`
const run = (command, options = {}) => execFileSync(command, { stdio: 'pipe', windowsHide: true, shell: true, ...options })

const work = mkdtempSync(join(tmpdir(), 'dsh-verify-pack-'))
try {
  const packDir = join(work, 'pack')
  mkdirSync(packDir)
  const pack = process.argv.includes('--reuse-build') ? 'npm pack --ignore-scripts' : 'npm pack'
  run(`${pack} --pack-destination ${quote(packDir)}`, { cwd: root })
  const tarball = readdirSync(packDir).find((name) => name.endsWith('.tgz'))
  if (tarball === undefined) throw new Error('npm pack 没有产出 tarball')

  const project = join(work, 'project')
  mkdirSync(project)
  const { packageManager, devDependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'verify-pack', private: true, type: 'module', packageManager }))
  const workspace = parse(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8'))
  const overrides = { ...workspace.overrides, ...Object.fromEntries(Object.entries(devDependencies).filter(([name]) => name.startsWith('@deepseek-ai/'))) }
  writeFileSync(join(project, 'pnpm-workspace.yaml'), JSON.stringify({ overrides }))
  if (!process.env.npm_execpath) throw new Error('请通过 pnpm run verify:pack 使用仓库固定的 pnpm 版本')
  const { command, args } = pnpmInvocation(process.env.npm_execpath, ['add', '--allow-build=koffi', join(packDir, tarball)])
  execFileSync(command, args, { cwd: project, stdio: 'pipe', windowsHide: true })
  const pkg = join(project, 'node_modules/dsh-plugin-prompt-tool')

  for (const name of REQUIRED_DIRS) {
    const packed = join(pkg, name)
    if (!statSync(packed, { throwIfNoEntry: false })?.isDirectory()) {
      failures.push(`包内缺少目录 ${name}/`)
      continue
    }
    const repoFiles = listFiles(join(root, name))
    const packedCount = listFiles(packed).length
    if (repoFiles.length !== packedCount) failures.push(`${name}/: 文件数 ${packedCount} ≠ 仓库 ${repoFiles.length}`)
    for (const file of repoFiles) {
      const local = relative(root, file)
      const target = join(pkg, local)
      if (!statSync(target, { throwIfNoEntry: false })?.isFile()) {
        failures.push(`包内缺少 ${local}`)
        continue
      }
      if (digest(file) !== digest(target)) failures.push(`内容不一致 ${local}`)
    }
  }
  for (const name of REQUIRED_FILES) {
    if (!statSync(join(pkg, name), { throwIfNoEntry: false })?.isFile()) failures.push(`包内缺少 ${name}`)
  }

  writeFileSync(join(project, 'smoke.mjs'), SMOKE)
  process.stdout.write(run(`${quote(process.execPath)} smoke.mjs`, { cwd: project, encoding: 'utf8' }))
  writeFileSync(join(project, 'consumer.mts'), `
    import type { PluginField } from 'dsh-plugin-prompt-tool/engine/capabilities/options.mjs'
    import type { CommandConfine } from 'dsh-plugin-prompt-tool/engine/command-confine.mjs'
    import type { Outcome, Predicate, Reminder, Decision } from 'dsh-plugin-prompt-tool/engine/conditions/evaluation.mjs'
    import type { Session, SessionEvent } from 'dsh-plugin-prompt-tool/engine/history.mjs'
    import type { ConfigSequenceLike } from 'dsh-plugin-prompt-tool/engine/order.mjs'
    import type { TemplateConfig, TemplateVariableStore } from 'dsh-plugin-prompt-tool/engine/template-frame.mjs'
    import { compileRulePlan, getRuleEditorMeta, type RulePlan, type RuleEditorMeta } from 'dsh-plugin-prompt-tool/engine/rule-spec.mjs'
    const plan: RulePlan = compileRulePlan([])
    const meta: RuleEditorMeta = getRuleEditorMeta()
  `)
  execFileSync(process.execPath, [fileURLToPath(import.meta.resolve('typescript/bin/tsc')), '--noEmit', '--strict',
    '--skipLibCheck', '--module', 'nodenext', '--target', 'esnext', 'consumer.mts'], { cwd: project, windowsHide: true })
} catch (error) {
  failures.push(String(error?.message ?? error))
  const output = [error?.stdout, error?.stderr].filter(Boolean).map(value => String(value)).join('\n')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[redacted]@')
    .replace(/((?:authorization|_authToken|token)\s*[:=]\s*)\S+/gi, '$1[redacted]')
    .split(/\r?\n/).filter(line => line.trim())
  const firstError = output.findIndex(line => /ERR_|Error:/i.test(line))
  if (output.length) failures.push(output.slice(firstError < 0 ? -6 : firstError, firstError < 0 ? undefined : firstError + 6).join('\n'))
} finally {
  rmSync(work, { recursive: true, force: true })
}

console.log(`打包完整性：必需目录 ${REQUIRED_DIRS.length} 个、顶层文件 ${REQUIRED_FILES.length} 个；失败 ${failures.length} 项。`)
for (const failure of failures) console.error(`- ${failure}`)
if (failures.length > 0) process.exitCode = 1
