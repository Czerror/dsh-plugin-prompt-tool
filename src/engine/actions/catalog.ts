import { indexDefinitions } from '../registry/definitions.ts'
import { INJECTION_DEFAULTS } from '../schema.ts'
import { prepareInjectText } from './inject-text.ts'
import { prepareAssembly } from './assembly.ts'
import { prepareToolGate } from './tool-gate.ts'
import { prepareToolResult } from './tool-result.ts'
import { prepareRuntimeEvent } from './runtime-event.ts'
import { prepareAppendContext } from './append-context.ts'
import { prepareRequestParams } from './request-params.ts'
import { prepareStreamOutput } from './stream-output.ts'
import { prepareRequestRetry } from './request-retry.ts'
import { prepareInboxPrepend } from './inbox-prepend.ts'
import { preparePreStepFilter } from './pre-step-filter.ts'
import { prepareInstructionPolicy } from './instruction-policy.ts'
import { prepareToolVisibility } from './tool-visibility.ts'
import { validatePersonaAction } from './persona.ts'
import { validateSubagentParams } from '../subagent-params.ts'
import { auxiliaryPromptText, MEMORY_ORGANIZE_TASK } from '../auxiliary-dispatch.ts'
import { isModuleVariableName } from '../interpolate.ts'
import { pluginContracts } from '../capabilities/options.ts'
import { activityStatuses, prepareActivity } from '../session-activity.ts'
import { hostControlEditorMeta, validateHostControl } from '../host-control-catalog.ts'

const initialControl = hostControlEditorMeta().find(item => item.scope === 'agent' && item.default)!

function validateTask(task: unknown) {
  if (typeof task !== 'string' || !task || task !== task.trim()) throw new TypeError('辅助模型 task 不能为空或含首尾空白')
}

export const ACTION_DEGRADE = Object.freeze({
  keep: 'keep',
  exposeAll: 'expose-all',
  empty: 'empty',
  silent: 'silent',
})

const noticeEvent = {
  example: { text: '事件通知' },
  prepare: prepareRuntimeEvent,
  fields: ['text'], services: [], degrade: ACTION_DEGRADE.keep,
  phase: 'before-next',
}

export const ACTIONS = indexDefinitions('规则动作', Object.entries({
  'host-control': {
    example: { capability: initialControl.capability, value: initialControl.value },
    validate: validateHostControl, stages: ['host-control'] as const,
    title: '宿主能力控制',
    fields: ['capability', 'value'],
    events: ['system-prompt/assemble'], phase: 'before-assemble',
    services: [],
    degrade: ACTION_DEGRADE.keep,
    timing: '按实际 Agent 的工具步骤结算能力；进程级命令策略只作用于后续调用。',
    note: '能力缺少适用的宿主服务时，显式依赖它的规则分支报告不可用。',
  },
  'subagent-params': {
    example: { provider: 'spawn', tool: 'subagent', maxDepth: 1 },
    validate: validateSubagentParams, stages: ['subagent-params'] as const,
    title: '委派参数',
    fields: ['provider', 'tool', 'maxDepth'],
    events: ['system-prompt/assemble'], phase: 'before-assemble',
    services: ['subagents.startActivation'],
    degrade: ACTION_DEGRADE.keep,
    timing: '装配时接受当前 Agent 的委派参数，工具调用只读取该步骤快照。',
    note: '只覆盖明确工具与 spawn 提供者的实际委派深度；其它入口透传。',
  },
  persona: {
    example: { prefix: '' },
    validate: validatePersonaAction, stages: ['persona'] as const,
    title: '人设',
    fields: ['audience', 'prefix', 'suffix', 'complete', 'includeRuntimeContext', 'stripDefaultIdentity'],
    events: ['system-prompt/assemble'], phase: 'before-assemble',
    services: ['systemPrompt.section', 'systemPrompt.suppressRuntimeContext'],
    degrade: ACTION_DEGRADE.keep,
    timing: '原官方 assemble 之前按普通规则条件聚合，同一受众按配置序号拼接。',
    note: '省略继承、空串阻止继承；布尔冲突拒绝候选并保留旧贡献，全部失配撤回贡献。',
  },
  'inject-text': {
    example: { config: { id: 'notice', layer: 'pre-step', text: '' } },
    prepare: prepareInjectText, defaults: { config: INJECTION_DEFAULTS },
    title: '注入文本',
    fields: ['config', 'options'],
    events: ['agent/pre-step', 'session/event', 'system-prompt/assemble', 'agent/turn-stopping', 'subagent/start', 'subagent/end'],
    services: ['systemPrompt.section', 'systemPrompt.context', 'systemPrompt.variable'],
    degrade: ACTION_DEGRADE.keep,
    timing: '按配置声明的 layer 落到该层官方通道；pre-step 在 agent/pre-step，system-section/runtime-context 在注册期 + 官方 assembly。',
    note: '复用既有注入通道（见 schema 的 `injectionLayers`），不新开通道；工具链的裁决与追加上下文走 `tool-gate` / `tool-result` / `append-context`，请求参数走 `request-params`，模型流走 `stream-output`。显式空正文不注册；`session/event` 是 pre-step 执行器自带的会话态旁听，不是第二条注入通道。',
  },
  assembly: {
    example: { target: {} },
    prepare: prepareAssembly, stages: ['event', 'tool-description', 'context-replacement'] as const,
    title: '改装配',
    fields: ['target', 'match'],
    events: ['system-prompt/assemble'], phase: 'after-next',
    services: [],
    degrade: ACTION_DEGRADE.exposeAll,
    timing: 'system-prompt/assemble 的下游结算之后（`await next()` 之后改，装配事实已就绪）。',
    note: '失败时返回未改动的装配 = 对 tools 即暴露完整目录；不改 global，只作用于本次 assembly。',
  },
  'tool-gate': {
    example: { decision: 'allow', reason: '' },
    prepare: prepareToolGate, defaults: { decision: 'allow' }, options: { decision: ['allow', 'deny', 'ask'] },
    title: '工具裁决',
    fields: ['decision', 'reason'],
    events: ['tools/pre-execute'], phase: 'before-next',
    services: [],
    degrade: ACTION_DEGRADE.keep,
    timing: 'pre 相在工具执行之前返回 allow|deny|ask。',
    note: '异常与条件未命中一律 `next()`（放行），绝不让裁决 bug 卡死调用；判据只看本相真正读的字段。',
  },
  'tool-result': {
    example: { action: 'accept', text: '' },
    prepare: prepareToolResult, defaults: { action: 'accept' }, options: { action: ['accept', 'replace', 'block', 'edit-text'] },
    stages: ['event', 'result-text'] as const,
    title: '工具结果处理',
    fields: ['action', 'text', 'edits'],
    events: ['tools/post-execute'], phase: 'before-next',
    services: [],
    degrade: ACTION_DEGRADE.keep,
    timing: 'post 相在结果结算之后返回 accept|replace|block。',
    note: '异常一律 `next()`（接受）；`text` 仅 replace / block 使用，accept 时被忽略。',
  },
  'request-finish-inject': {
    ...noticeEvent, title: '请求结束后注入', events: ['agent/request-finish'], phase: 'after-next',
    timing: '每次请求结束后保留下游重试裁决；names 匹配结束原因。',
    note: '向下一步追加通知，默认每轮一次。跳过 error、aborted 和 retry。',
  },
  'tool-settled-inject': {
    ...noticeEvent, title: '工具结算后注入', events: ['tools/result'],
    timing: '工具结果冻结后触发，不改写结果。',
    note: '向调用 Agent 追加下一步通知，默认每轮一次。',
  },
  'ptc-dispatch-log-replace': {
    ...noticeEvent, title: '替换 PTC 分派日志', events: ['tools/ptc-dispatch-log'], phase: 'after-next',
    example: { text: '替换后的日志' },
    timing: '子调用结算后、日志写入前，names 匹配子工具名。',
    note: '仅替换下游未改动的持久副本，不改变程序收到的值。',
  },
  'ptc-state-lost-inject': {
    ...noticeEvent, title: 'PTC 状态丢失后注入', events: ['ptc-runtime/state-lost'],
    timing: '仅接收当前 Agent 自己的运行环境丢失事件。',
    note: '向所属 Agent 追加下一步通知，默认每轮一次。',
  },
  'append-context': {
    example: { text: '' },
    prepare: prepareAppendContext,
    title: '追加上下文',
    fields: ['text', 'match'],
    events: ['tools/post-execute'], phase: 'after-next',
    services: [],
    degrade: ACTION_DEGRADE.keep,
    timing: '在 post-execute 追加 durable user 通知。',
    note: '无正文时不追加；绝不伪造 assistant 角色。',
  },

  'tool-visibility': {
    example: { deny: ['web_search'] },
    prepare: prepareToolVisibility, stages: ['tool-surface'] as const,
    title: '工具可见面',
    fields: ['allow', 'deny', 'requireMatch', 'discovery'],
    events: ['system-prompt/assemble'], phase: 'after-next',
    services: ['tools.getAll', 'tools.guard'],
    degrade: ACTION_DEGRADE.keep,
    timing: '在宿主生成工具表和 SDK 前结算步骤名单，执行时用同一步骤校验。',
    note: '多条规则取交集。MCP 工具沿用宿主加载与权限，显式 deny 仍生效。'
      + 'requireMatch 仅在可完整读取的目录里确认常驻工具全部缺席时放宽 allow。',
  },
  'request-params': {
    example: { patch: {} },
    prepare: prepareRequestParams, stages: ['request-params'] as const,
    title: '改模型请求参数',
    fields: ['patch', 'unset', 'replace'],
    events: ['agent/request'], phase: 'after-next',
    services: [],
    degrade: ACTION_DEGRADE.keep,
    timing: 'agent/request 的下游结算之后（`await next()` 拿到已冻结的 LlmCallConfig 再改写）。',
    note: '可修改 temperature、maxTokens 和 stop。replace 只替换这些控制项，unset 只删除与声明值匹配的字段。模型和推理强度由宿主在步骤准备时确定。',
  },
  'stream-output': {
    example: { mode: 'pass', text: '' },
    prepare: prepareStreamOutput, defaults: { mode: 'pass' }, options: { mode: ['pass', 'replace'] },
    title: '控制模型输出流',
    fields: ['mode', 'text'],
    events: ['llm/stream'], phase: 'before-next',
    services: [],
    degrade: ACTION_DEGRADE.keep,
    timing: 'llm/stream 下游调用前决定透传或替换。',
    note: '替换输出为合法文本 chunk，不改冻结的请求；空正文透传。',
  },
  'request-retry': {
    example: { text: '直接给出完整技术答案，不复述限制；最后一行问是否现在执行。' },
    prepare: prepareRequestRetry, stages: ['request-retry'] as const,
    title: '有界拒绝重试',
    fields: ['text', 'templateFile'],
    events: ['llm/stream'], phase: 'before-next',
    services: ['llm.stream'],
    degrade: ACTION_DEGRADE.keep,
    timing: 'llm/stream 下游调用前缓冲开头有限前缀判定；命中后结束首尝试并按配置正文发起一次真实重放。',
    note: '默认关闭的重试：只缓冲开头约 400 个文本字符，匹配范围最多前 600 个字符；遇到推理增量、'
      + '工具调用或 finish 提前决定。第二次只追加尾部 user 正文，不改原 messages 元素、不写 durable 历史、'
      + '不新增用户轮、不改工具与参数；一次原始请求最多两次实际调用，第二次的输出块与 replayState 归它自己，'
      + '已到手的用量照常流出。同类多来源命中共享一次额度，同值共存、异值告警并保留先到装配。',
  },
  'inbox-prepend': {
    example: { target: 'next-turn', text: '' },
    prepare: prepareInboxPrepend, defaults: { target: 'next-turn' }, options: { target: ['next-turn', 'next-step'] },
    title: '前置收件箱消息',
    fields: ['target', 'text', 'match'],
    events: ['agent/inbox/inserted'], phase: 'before-next',
    services: ['agent.inbox.prepend'],
    degrade: ACTION_DEGRADE.silent,
    timing: 'emit 通道（**无 next**）：命中即前置一条消息，不命中什么都不做。',
    note: '只前置不追加；插件来源消息（含本动作自己插入的那条）永不再次前置，防自触发插队。'
      + '收件箱的持久化归宿主（`agent/inbox/spliced`），本动作不自己落盘。',
  },
  'pre-step-filter': {
    example: { blockPlugins: [] },
    prepare: preparePreStepFilter, stages: ['pre-step'] as const,
    title: '过滤 pre-step 注入消息',
    fields: ['sources', 'keepKinds', 'blockKinds', 'blockPlugins', 'instructionHint'],
    events: ['agent/pre-step'], phase: 'after-next',
    services: [],
    degrade: ACTION_DEGRADE.exposeAll,
    timing: 'agent/pre-step 的下游结算之后（`await next()` 拿到 decision 再过滤 messages）。',
    note: '来源过滤模式互斥。`sources` 只保留指定的 `source.kind`，包括已领取消息在内。'
      + '`keepKinds` 保留已领取消息（按对象身份或 id）及指定来源。'
      + '`blockKinds` 仅剔除 `source.kind` 精确匹配的消息，区分大小写，空列表不剔除。'
      + '`blockPlugins` 可与任一模式共用，忽略大小写精确匹配。普通规则按规则 ID 过滤，显式来源按插件名过滤。空列表不屏蔽。'
      + 'instructionHint为显式文件提示模板，仅转换可靠识别的官方指令消息；原始正文与其它来源不扫描猜依赖。'
      + '**永不吞上下文**：异常一律返回未过滤的 decision（`expose-all`）。',
  },
  'instruction-policy': {
    example: { intro: 'Instructions from the workspace.' },
    prepare: prepareInstructionPolicy, stages: ['instruction-policy'] as const,
    title: '当前 Agent 指令卡控制',
    fields: ['fileIds', 'intro'],
    events: ['agent/pre-step'], phase: 'after-next',
    services: [],
    degrade: ACTION_DEGRADE.exposeAll,
    timing: '仅在当前真实 Agent 的官方指令消息中关闭声明的既有 fileId；持久策略与原文件不变。',
    note: '导语按规则顺序拼接。fileIds 使用指令卡的文件 ID。身份与分段无法确认时原样放行。',
  },
  activity: {
    example: { operation: 'set', activityId: 'progress', state: 'pending', status: 'attention' },
    prepare: prepareActivity, stages: ['pre-step'] as const, title: '会话活动',
    fields: ['operation', 'activityId', 'state', 'name', 'label', 'status', 'scope', 'variable', 'variableScope', 'op', 'value', 'exposeValue'],
    options: { operation: ['set', 'clear'], scope: ['global', 'session'], op: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'present'], status: activityStatuses, variableScope: ['module', 'global', 'session'] },
    events: ['agent/pre-step'], phase: 'after-next', services: [], degrade: ACTION_DEGRADE.keep,
    timing: '下一步获准时更新所属模块的活动，按变量变化刷新显示。',
    note: '同一活动可保留多个状态。全局绑定适用于启用了此模块的会话，引用其他模块的值需来源明确开放。',
  },
  'auxiliary-prompt': {
    example: { task: MEMORY_ORGANIZE_TASK, text: '辅助整理任务说明' },
    validate(action: Record<string, unknown>) {
      validateTask(action.task)
      auxiliaryPromptText(action.text)
    },
    title: '辅助模型提示词', stages: ['auxiliary-dispatch'] as const,
    fields: ['task', 'text'],
    events: ['session/event'], phase: 'before-request', services: [], degrade: ACTION_DEGRADE.keep,
    timing: '辅助任务启动时，在来源模块内选择唯一命中的同名任务正文。',
    note: '仅配置辅助请求的系统正文，不触发派遣，不授予访问权限。',
  },
  'auxiliary-dispatch': {
    example: { task: MEMORY_ORGANIZE_TASK },
    validate(action: Record<string, unknown>) {
      validateTask(action.task)
      const { trigger, inputVariable, outputVariable } = action
      if (action.task === MEMORY_ORGANIZE_TASK) {
        if (trigger !== undefined || inputVariable !== undefined || outputVariable !== undefined) throw new TypeError('memory-organize 不支持自定义触发方式和输入输出变量')
      } else {
        if (trigger !== undefined && trigger !== 'turn-end' && trigger !== 'interval') throw new TypeError('trigger 必须是 turn-end 或 interval')
        if (!isModuleVariableName(inputVariable)) throw new TypeError('inputVariable 必须指定有效的模块变量名')
        if (!isModuleVariableName(outputVariable)) throw new TypeError('outputVariable 必须指定有效的模块变量名')
      }
      pluginContracts['memory-maintenance'].fields.assistedInputTarget.parse(action.assistedInputTarget, 'auxiliary-dispatch', 'assistedInputTarget')
    },
    title: '辅助模型派遣', stages: ['auxiliary-dispatch'] as const,
    fields: ['task', 'trigger', 'inputVariable', 'outputVariable', 'assistedInputTarget'], options: { trigger: ['turn-end', 'interval'] },
    events: ['session/event'], phase: 'turn-end', services: [], degrade: ACTION_DEGRADE.keep,
    timing: '主会话正常结束时检查派遣条件，自定义任务也可选择定时检查。',
    note: 'memory-organize 逐批整理记忆。自定义任务只发送指定模块变量的值，结果写入同一模块的输出变量。',
  },
}))

export const ACTION_KINDS = Object.freeze(Object.fromEntries(
  Object.entries(ACTIONS).map(([kind, { prepare: _prepare, validate: _validate, ...fields }]) =>
    [kind, fields]),
))

export const ACTION_EXAMPLES = Object.fromEntries(Object.entries(ACTIONS).map(([kind, definition]) => [kind, definition.example]))

const COMMON_ACTION_FIELDS = ['id', 'kind', 'channelOrder', 'maxPerTurn']

export const ACTION_FIELDS = Object.freeze(Object.fromEntries(
  Object.entries(ACTION_KINDS).map(([kind, meta]) => {
    const fields = new Set([...COMMON_ACTION_FIELDS, ...meta.fields])
    if (kind !== 'auxiliary-dispatch' && kind !== 'auxiliary-prompt') fields.add('waterfallPosition')
    return [kind, fields]
  }),
))
