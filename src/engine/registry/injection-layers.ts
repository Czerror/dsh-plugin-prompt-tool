import { indexDefinitions } from './definitions.ts'

const LAYER_DEFINITIONS = [
  {
    layer: 'pre-step',
    channel: 'agent/pre-step', phase: 'after-next',
    fields: { position: true, dedupe: true, promotion: true, audience: true, modelScope: true, merge: true, order: true, role: true, placeholder: true },
    editing: { content: 'text', variables: true, messageMetadata: true, params: {} },
    label: { title: '消息批层', detail: '官方默认层：agent/pre-step 消息批。支持 position / dedupe / promotion / audience / mergeMode 与文本插值。' },
  },
  {
    layer: 'system-section',
    channel: 'system-prompt/assemble', phase: 'before-next',
    fields: { position: false, dedupe: false, promotion: false, audience: true, modelScope: false, merge: true, order: true, role: false, placeholder: false },
    editing: { content: 'text', variables: true, messageMetadata: false,
      params: { sectionName: { type: 'string' }, complete: { type: 'boolean' }, suppressRuntimeContext: { type: 'boolean' } } },
    label: { title: '系统段层', detail: 'system-section 静态层：注册即全局，由 order 与 params.complete / sectionName 控制。' },
  },
  {
    layer: 'runtime-context',
    channel: 'system-prompt/assemble', phase: 'before-next',
    fields: { position: false, dedupe: false, promotion: false, audience: false, modelScope: false, merge: true, order: true, role: false, placeholder: true },
    editing: { content: 'text', variables: true, messageMetadata: false, params: { contextName: { type: 'string' } } },
    label: { title: '运行上下文', detail: 'runtime-context 层：static 按 order 注册，placeholder 单条生效，由 params.contextName 控制。' },
  },
  {
    layer: 'agent-request',
    fields: { position: false, dedupe: false, promotion: false, audience: true, modelScope: true, merge: false, order: true, role: false, placeholder: false },
    editing: { content: 'request', variables: false, messageMetadata: false, params: {} },
    label: { title: '调用配置层', detail: 'agent/request 的请求参数由 request-params 动作修改。' },
  },
  {
    layer: 'llm-stream',
    fields: { position: false, dedupe: false, promotion: false, audience: false, modelScope: true, merge: false, order: true, role: false, placeholder: false },
    editing: { content: 'stream', variables: false, messageMetadata: false, params: {} },
    label: { title: '模型流层', detail: 'llm/stream 的透传与替换由 stream-output 动作处理。' },
  },
  {
    layer: 'tool-pipeline',
    fields: { position: false, dedupe: false, promotion: false, audience: true, modelScope: true, merge: false, order: true, role: false, placeholder: false },
    editing: { content: 'tool-result', variables: false, messageMetadata: false,
      params: {} },
    label: { title: '工具管线层', detail: '工具链层：只作规则级展示归属（无 inject-text 通道）——工具链的裁决与追加上下文由 tool-gate / tool-result / append-context 动作承担。' },
  },
  {
    layer: 'turn-stop',
    channel: 'agent/turn-stopping', phase: 'before-next',
    fields: { position: false, dedupe: true, promotion: false, audience: false, modelScope: true, merge: false, order: true, role: false, placeholder: false },
    editing: { content: 'text', variables: true, messageMetadata: false, params: {} },
    label: { title: '轮次停止层', detail: 'agent/turn-stopping 层：命中条件时强制续跑一步；引擎内置续跑上限，不可用配置关闭。' },
  },
  {
    layer: 'subagent-start',
    channel: 'subagent/start', phase: 'before-next',
    fields: { position: false, dedupe: false, promotion: false, audience: false, modelScope: true, merge: false, order: true, role: false, placeholder: false },
    editing: { content: 'text', variables: true, messageMetadata: false, params: {} },
    label: { title: '子代理启动层', detail: 'subagent/start 层：命中条件时向该子代理注入上下文。' },
  },
  {
    layer: 'subagent-end',
    channel: 'subagent/end', phase: 'before-next',
    fields: { position: false, dedupe: false, promotion: false, audience: false, modelScope: true, merge: false, order: true, role: false, placeholder: false },
    editing: { content: 'subagent-result', variables: true, messageMetadata: false,
      params: { action: { type: 'enum', values: ['observe', 'inject-main', 'inject-main-external'] } } },
    label: { title: '子代理结束层', detail: 'subagent/end 层：默认只记录。inject-main 仅用于本地委派，inject-main-external 仅用于外部委派；均向所属主会话注入配置文本，不改写返回结果。' },
  },
] as const

export type RuleLayer = typeof LAYER_DEFINITIONS[number]['layer']
export const RULE_LAYERS = indexDefinitions('规则层', LAYER_DEFINITIONS.map(entry => [entry.layer, entry] as const))
export const RULE_LAYER_ORDER: readonly RuleLayer[] = Object.freeze(LAYER_DEFINITIONS.map(definition => definition.layer))
