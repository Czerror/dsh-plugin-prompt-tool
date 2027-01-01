import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToolsSdk } from '@deepseek-ai/dsh-tool-registry-ptc'
import * as sdk from '../../src/engine/sdk-strip.ts'

const keep = { name: 'keep', description: 'Keep', parameters: { type: 'object' }, output: { type: 'string' } }
const bash = {
  ...keep, name: 'bash', description: 'Run',
  parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
}

test('按实际工具名拆出独立声明和条件示例，保留常驻 SDK 原文', () => {
  const entry = { title: 'Entry', oneOf: [{ type: 'integer' }, { type: 'null' }] }
  const extra = {
    name: 'a-"`转义  \n\\', description: 'Extra */\n说明',
    parameters: { type: 'object', properties: { items: {
      type: 'array', items: { type: 'object', properties: { id: { type: 'string', description: 'Literal }' } } },
    } } },
    output: { title: 'Result', oneOf: [
      { type: 'object', properties: { value: entry }, required: ['value'] }, { type: 'null' },
    ] },
  }
  const source = renderToolsSdk([keep, bash, extra])
  const result = sdk.partitionSdkDeclarations(source, new Set(['missing', bash.name, extra.name]))
  assert.ok(result)
  assert.equal(result.base, renderToolsSdk([keep]))
  assert.deepEqual([...result.extensions.keys()], [extra.name, bash.name])
  for (const tool of [extra, bash]) {
    const extension = result.extensions.get(tool.name)
    assert.deepEqual(sdk.sdkToolNames(extension), [tool.name])
    const block = renderToolsSdk([tool]).split('\n\nAvailable ').at(-1)
    assert.ok(extension.endsWith('Available ' + block))
  }
  assert.match(result.extensions.get('bash'), /tools\.bash\(/)
  const extension = result.extensions.get(extra.name)
  assert.match(extension, /type SdkEntry = /)
  assert.match(extension, /type SdkResult = /)
  const shared = { ...keep, output: entry, parameters: {
    type: 'object', properties: { query: { type: 'string', description: 'Example: () => Promise<SdkResult>' } },
  } }
  const split = sdk.partitionSdkDeclarations(renderToolsSdk([shared, extra]), new Set([extra.name]))
  assert.equal(split.base, renderToolsSdk([shared]))
  assert.doesNotMatch(split.extensions.get(extra.name), /type SdkEntry = /)
})

test('解锁与回收使用相同的基础 SDK，未解锁时不保留 bash 条件示例', () => {
  const detailed = { ...bash, parameters: {
    ...bash.parameters, properties: { ...bash.parameters.properties, description: { type: 'string' } },
    required: ['command', 'description'],
  } }
  for (const tool of [bash, detailed, { ...keep, name: 'bash' }, keep]) {
    const resident = tool === bash ? [keep] : []
    const source = renderToolsSdk([...resident, tool])
    const names = new Set([tool.name])
    const hidden = sdk.stripSdkDeclarations(source, names)
    assert.doesNotMatch(hidden, /tools\.bash\(/)
    assert.equal(hidden, renderToolsSdk(resident))
    const result = sdk.partitionSdkDeclarations(source, names)
    assert.equal(result.base, hidden)
    assert.equal(result.extensions.get(tool.name).includes('tools.bash('), source.includes('tools.bash('))
  }
})

test('保留已裁剪的常驻声明，全部拆出时保留宿主原始前言和行尾', () => {
  for (const format of ['function-body', 'repl', 'script', 'scoped-repl']) {
    const render = tools => renderToolsSdk(tools, format).replaceAll('\n', '\r\n')
    const full = render([keep, bash, { ...keep, name: 'alias', description: '' }])
    assert.deepEqual(sdk.sdkToolNames(full), ['alias', 'bash', 'keep'])
    const source = sdk.stripSdkDeclarations(full, ['alias'])
    const result = sdk.partitionSdkDeclarations(source, new Set(['alias', 'keep']))
    assert.equal(result.base, render([bash]))
    assert.deepEqual([...result.extensions.keys()], ['keep'])
    const empty = sdk.partitionSdkDeclarations(result.base, new Set(['bash']))
    assert.equal(empty.base, render([]))
  }
})

test('未命中、非官方格式或声明不完整时保留原文', () => {
  const source = renderToolsSdk([keep, bash])
  assert.equal(sdk.partitionSdkDeclarations(source, new Set(['missing'])), undefined)
  for (const text of [
    'unrecognized\n' + source,
    source.slice(0, -3),
    source.replace('tools.keep:', 'tools.other:'),
    source.replace('Promise<string>', 'Promise<>'),
    source.replace('tools.keep:', 'tools["unterminated]:'),
    renderToolsSdk([keep, keep]),
  ]) {
    assert.equal(sdk.partitionSdkDeclarations(text, new Set(['keep'])), undefined)
    assert.equal(sdk.stripSdkDeclarations(text, ['keep']), text)
    assert.deepEqual(sdk.sdkToolNames(text), [])
  }
})
