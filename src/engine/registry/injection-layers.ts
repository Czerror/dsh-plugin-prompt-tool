import { indexDefinitions } from './definitions.ts'

const LAYER_DEFINITIONS = [
  {
    layer: 'pre-step',
    channel: 'agent/pre-step', phase: 'after-next',
    fields: { position: true, dedupe: true, promotion: true, audience: true, modelScope: true, merge: true, order: true, role: true, placeholder: true },
    editing: { content: 'text', variables: true, messageMetadata: true, params: {} },
    title: '消息批层',
  },
  {
    layer: 'system-section',
    channel: 'system-prompt/assemble', phase: 'before-next',
    fields: { position: false, dedupe: false, promotion: false, audience: true, modelScope: false, merge: true, order: true, role: false, placeholder: false },
    editing: { content: 'text', variables: true, messageMetadata: false,
      params: { sectionName: { type: 'string' }, complete: { type: 'boolean' }, suppressRuntimeContext: { type: 'boolean' } } },
    title: '系统段层',
  },
  {
    layer: 'runtime-context',
    channel: 'system-prompt/assemble', phase: 'before-next',
    fields: { position: false, dedupe: false, promotion: false, audience: false, modelScope: false, merge: true, order: true, role: false, placeholder: true },
    editing: { content: 'text', variables: true, messageMetadata: false, params: { contextName: { type: 'string' } } },
    title: '运行上下文',
  },
  {
    layer: 'agent-request',
    fields: { position: false, dedupe: false, promotion: false, audience: true, modelScope: true, merge: false, order: true, role: false, placeholder: false },
    editing: { content: 'request', variables: false, messageMetadata: false, params: {} },
    title: '调用配置层',
  },
  {
    layer: 'llm-stream',
    fields: { position: false, dedupe: false, promotion: false, audience: false, modelScope: true, merge: false, order: true, role: false, placeholder: false },
    editing: { content: 'stream', variables: false, messageMetadata: false, params: {} },
    title: '模型流层',
  },
  {
    layer: 'tool-pipeline',
    fields: { position: false, dedupe: false, promotion: false, audience: true, modelScope: true, merge: false, order: true, role: false, placeholder: false },
    editing: { content: 'tool-result', variables: false, messageMetadata: false,
      params: {} },
    title: '工具管线层',
  },
  {
    layer: 'turn-stop',
    channel: 'agent/turn-stopping', phase: 'before-next',
    fields: { position: false, dedupe: true, promotion: false, audience: false, modelScope: true, merge: false, order: true, role: false, placeholder: false },
    editing: { content: 'text', variables: true, messageMetadata: false, params: {} },
    title: '轮次停止层',
  },
  {
    layer: 'subagent-start',
    channel: 'subagent/start', phase: 'before-next',
    fields: { position: false, dedupe: false, promotion: false, audience: false, modelScope: true, merge: false, order: true, role: false, placeholder: false },
    editing: { content: 'text', variables: true, messageMetadata: false, params: {} },
    title: '子代理启动层',
  },
  {
    layer: 'subagent-end',
    channel: 'subagent/end', phase: 'before-next',
    fields: { position: false, dedupe: false, promotion: false, audience: false, modelScope: true, merge: false, order: true, role: false, placeholder: false },
    editing: { content: 'subagent-result', variables: true, messageMetadata: false,
      params: { action: { type: 'enum', values: ['observe', 'inject-main', 'inject-main-external'] } } },
    title: '子代理结束层',
  },
] as const

export type RuleLayer = typeof LAYER_DEFINITIONS[number]['layer']
export const RULE_LAYERS = indexDefinitions('规则层', LAYER_DEFINITIONS.map(entry => [entry.layer, entry] as const))
export const RULE_LAYER_ORDER: readonly RuleLayer[] = Object.freeze(LAYER_DEFINITIONS.map(definition => definition.layer))
