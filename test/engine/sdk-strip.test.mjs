import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToolsSdk } from '@deepseek-ai/dsh-tool-registry-ptc'
import * as sdk from '../../src/engine/sdk-strip.ts'

const keep = { name: 'keep', description: 'Keep', parameters: { type: 'object' }, output: { type: 'string' } }
const bash = {
  ...keep, name: 'bash', description: 'Run',
  parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
}

test('按实际工具名拆出两份声明和条件示例，保留常驻 SDK 原文', () => {
  const extra = {
    name: 'a-"转义', description: 'Extra */',
    parameters: { type: 'object', properties: { items: {
      type: 'array', items: { type: 'object', properties: { id: { type: 'string', description: 'Literal }' } } },
    } } },
    output: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'] },
  }
  const source = renderToolsSdk([keep, bash, extra])
  const result = sdk.partitionSdkDeclarations(source, new Set(['missing', bash.name, extra.name]))
  assert.ok(result)
  assert.equal(result.base, renderToolsSdk([keep]))
  assert.deepEqual([...result.extensions.keys()], [extra.name, bash.name])
  for (const tool of [extra, bash]) {
    const extension = result.extensions.get(tool.name)
    assert.deepEqual(sdk.sdkToolNames(extension), [tool.name])
    const maps = renderToolsSdk([tool]).match(/interface ToolArgsMap \{[\s\S]*?\n\}\n\ninterface ToolOutputMap \{[\s\S]*?\n\}/)[0]
    assert.ok(extension.includes('```ts\n' + maps + '\n```'))
  }
  assert.match(result.extensions.get('bash'), /tools\.bash\(/)
})

test('解锁与回收使用相同的基础 SDK，未解锁时不保留 bash 条件示例', () => {
  for (const [resident, tool] of [[[keep], bash], [[], bash], [[], keep]]) {
    const source = renderToolsSdk([...resident, tool])
    const names = new Set([tool.name])
    const hidden = sdk.stripSdkDeclarations(source, names)
    assert.doesNotMatch(hidden, /tools\.bash\(/)
    assert.equal(hidden, renderToolsSdk(resident))
    assert.equal(sdk.partitionSdkDeclarations(source, names).base, hidden)
  }
})

test('保留已裁剪的常驻声明，全部拆出时保留宿主空映射', () => {
  const full = renderToolsSdk([keep, bash, { ...keep, name: 'alias' }], 'script')
  const source = sdk.stripSdkDeclarations(full, ['alias'])
  const result = sdk.partitionSdkDeclarations(source, new Set(['alias', 'keep']))
  assert.equal(result.base, renderToolsSdk([bash], 'script'))
  assert.deepEqual([...result.extensions.keys()], ['keep'])
  const empty = sdk.partitionSdkDeclarations(result.base, new Set(['bash']))
  assert.equal(empty.base, renderToolsSdk([], 'script'))
})

test('未命中、非官方格式或无法确认两份映射完整时不拆分', () => {
  const source = renderToolsSdk([keep, bash])
  assert.equal(sdk.partitionSdkDeclarations(source, new Set(['missing'])), undefined)
  for (const text of [
    'class Tools(Protocol):\n    async def keep(self, args: dict): ...\n\ntools: Tools',
    source.slice(0, -3),
    source.replace('    command: string;', '  other: string;'),
    source.replace('  keep: string;', '  keep: ;'),
    source.replace('  keep: string;', '  keep: "unterminated;'),
    source.replace('  keep: string;', '  keep: string; extra: string;'),
    source.replace('  keep: string;', '  other: string;'),
    renderToolsSdk([keep, keep]),
  ]) assert.equal(sdk.partitionSdkDeclarations(text, new Set(['keep'])), undefined)
})
