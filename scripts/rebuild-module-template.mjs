#!/usr/bin/env node
import { readFileSync, readdirSync, writeFileSync, renameSync, rmSync, openSync, closeSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Document, parseDocument } from 'yaml'
import { parseCapabilities } from '../src/shared/capabilities/catalog.ts'
import { ENGINE_PARAM_DEFINITIONS, ENGINE_PARAM_KEYS } from '../src/shared/capabilities/setting-definitions.ts'
import { ENGINE_PARAM_LAYERS } from '../src/host/module-layer-settings.ts'
import { PARAMS_ZH } from '../src/client/locales-params.ts'
import { LAYER_CONTRACTS, LAYER_LABELS, LAYER_ORDER } from '../engine/schema.mjs'
import { compileRules } from '../engine/rule-spec.mjs'

const root = new URL('../', import.meta.url)
const output = new URL('module.yml', root)
const doc = new Document({
  id: 'my-module', name: '我的模块', description: '能力、规则和共享参数示例。规则默认关闭。',
  version: '1.0.0', engineCompat: '>=0.7.2', capabilities: [{ use: 'plugin.rules' }], layerSettings: {},
  variables: {}, customTools: [], rules: [],
})
doc.commentBefore = ' dsh-plugin-prompt-tool · 由 pnpm rebuild:module-template 生成'
doc.get('capabilities', true).commentBefore = ` 在工作台「配置能力」中添加工具，例如
 - use: official.filesystem
   tools: [read]
   audience: main`
const specs = readdirSync(new URL('templates/', root)).filter(name => name.endsWith('.yml')).sort().map(file => {
  const template = parseDocument(readFileSync(new URL(`templates/${file}`, root), 'utf8'))
  if (template.errors.length) throw template.errors[0]
  const spec = template.toJS()
  spec.enabled = false
  const layer = spec.layer ?? spec.then.find(action => action.kind === 'inject-text')?.config?.layer
  const contract = LAYER_CONTRACTS[layer]
  for (const action of spec.then) {
    if (action.kind === 'inject-text') {
      action.config.params ??= {}
      for (const [key, rule] of Object.entries(contract.params)) {
        if (action.config.params[key] !== undefined) continue
        action.config.params[key] = rule.type === 'boolean' ? false : rule.type === 'object' ? {} : rule.values?.[0] ?? ''
      }
    }
    if (action.kind === 'request-params') action.patch = { temperature: 0.3, maxTokens: 4096, stop: ['END'] }
  }
  const node = doc.createNode(spec)
  node.commentBefore = layer ? ` ${file} · ${LAYER_LABELS[layer]?.title ?? layer}` : ` ${file}`
  return node
})
specs.push(doc.createNode({ id: 'example-context-activation', name: '上下文激活条目', enabled: false, layer: 'pre-step',
  then: [{ id: 'inject', kind: 'inject-text', config: { layer: 'pre-step', strategy: 'context-activation', text: '这里是触发后注入的背景知识。',
    params: { constant: false, keys: ['项目'], secondaryKeys: ['规范'], selectiveLogic: 'AND_ANY', caseSensitive: false, wholeWords: false, useRegex: false, wordBoundary: 'unicode',
      activation: { scan: 'batch', selective: true } } } }] }))
specs.push(doc.createNode({ id: 'example-persona', name: '示例：动态人设', enabled: false, layer: 'system-section',
  if: { scope: { audience: 'main' } },
  then: [{ id: 'identity', kind: 'persona', prefix: 'You are a helpful assistant.', suffix: 'Working directory: {{CWD}}.', complete: false }] }))
doc.set('rules', doc.createNode(specs))
const reference = new Document({ layerSettings: Object.fromEntries(LAYER_ORDER.map(layer => [layer, {}])) })
const notes = {
  modelTemperature: '有限数；空继承宿主，不写入请求 patch',
  modelMaxTokens: '正整数；空继承宿主',
  subagentTemperature: '子代理采样最终通过 agent-request 生效',
  subagentMaxTokens: '正整数；空继承宿主',
}
for (const layer of LAYER_ORDER) reference.getIn(['layerSettings', layer], true).commentBefore = ` ${LAYER_LABELS[layer].title}：共享参数，不属于该层某一条提示词规则。`
const sharedParamKeys = ENGINE_PARAM_KEYS
for (const key of sharedParamKeys) {
  const rule = ENGINE_PARAM_DEFINITIONS[key]
  const path = ['layerSettings', ENGINE_PARAM_LAYERS[key], key]
  reference.setIn(path, reference.createNode(rule.defaultValue ?? false))
  reference.getIn(path, true).comment = ` ${PARAMS_ZH[`param.${key}`]}；${rule.kind}${rule.options ? `；${rule.options.join(' | ')}` : ''}${notes[key] ? `；${notes[key]}` : ''}`
}
const assets = new Document({
  variablesEnabled: true,
  contextActivationRecursive: false,
  moduleConfigs: { 'instruction-hint': { messageTemplate: 'Instructions from: {{FILES}}' } },
})
const commented = value => value.toString().trimEnd().split('\n').map(line => `# ${line}`).join('\n')
const text = doc.toString() + `\n# BEGIN SHARED PARAMETER REFERENCE\n# 以下穷举全部登记键；值是编辑器示例，不承诺等于模块运行时默认值。\n# '' / [] 保存时删键；false / 0 保留。按需合并到上方 layerSettings，勿保留重复顶层键。\n${commented(reference)}\n# END SHARED PARAMETER REFERENCE\n\n# 其他领域资产参考（按需合并；moduleConfigs 低于已声明共享参数，不能绕过权限）\n# persona 动作字段全省略才继承；显式空串阻止继承，但不清除其他规则正文。\n# complete/includeRuntimeContext 显式布尔冲突拒绝候选并保留旧贡献。\n${commented(assets)}\n`
const definition = parseDocument(text).toJS()
parseCapabilities(definition.capabilities)
compileRules(definition.rules)
if (process.argv.includes('--check')) {
  if (readFileSync(output, 'utf8') !== text) throw new Error('根 module.yml 已偏离参数契约，请运行 pnpm rebuild:module-template')
} else {
  const temporary = fileURLToPath(output) + '.tmp'
  const fd = openSync(temporary, 'wx')
  try {
    try { writeFileSync(fd, text, 'utf8') } finally { closeSync(fd) }
    renameSync(temporary, output)
  }
  finally { rmSync(temporary, { force: true }) }
}
console.log(`module.yml: ${sharedParamKeys.length} 个共享参数，${LAYER_ORDER.length} 层，${specs.length} 条默认关闭的规则示例`)
