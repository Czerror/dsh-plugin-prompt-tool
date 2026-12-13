import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { sep } from 'node:path'
import { parse as parseYaml } from './vendor/yaml/index.js'
import { bindResolver } from './strategies.mjs'
import { compareConfigSequence } from './order.mjs'
import { SUBJECT_FIELDS } from './condition-facts.mjs'
import { pluginKind, pluginOwner } from './source-kind.mjs'
import { CONTEXT_ACTIVATION_STRATEGY } from './strategy-ids.mjs'

const name = 'rule-engine'

function readTextFile(url) {
  return readFileSync(url, 'utf8')
}

export function loadTemplate(file, baseUrl = import.meta.url, presetRootUrl) {
  if (typeof file !== 'string' || file.length === 0) return undefined
  const rootUrl = presetRootUrl === undefined
    ? new URL('../..', baseUrl)
    : new URL(String(presetRootUrl).replace(/\/?$/, '/'))
  const presetRoot = fileURLToPath(rootUrl).replace(/[\\\\/]$/, '')
  let resolved
  try {
    resolved = fileURLToPath(new URL(file, baseUrl))
  } catch {
    throw new TypeError(`${name}: templateFile ${JSON.stringify(file)} escapes preset root`)
  }
  if (resolved !== presetRoot && !resolved.startsWith(presetRoot + sep)) {
    throw new TypeError(`${name}: templateFile ${JSON.stringify(file)} escapes preset root`)
  }
  let raw
  try {
    raw = readTextFile(new URL(file, baseUrl))
  } catch {
    throw new TypeError(`${name}: templateFile ${JSON.stringify(file)} is not readable`)
  }
  if (/\.json$/i.test(file)) {
    try {
      const parsed = JSON.parse(raw)
      return typeof parsed === 'string' ? { text: parsed } : parsed
    } catch (error) {
      throw new TypeError(`${name}: templateFile ${JSON.stringify(file)} is not valid JSON: ${String(error?.message ?? error)}`)
    }
  }
  if (/\.ya?ml$/i.test(file)) {
    try {
      const parsed = parseYaml(raw)
      return typeof parsed === 'string' ? { text: parsed } : parsed
    } catch (error) {
      throw new TypeError(`${name}: templateFile ${JSON.stringify(file)} is not valid YAML: ${String(error?.message ?? error)}`)
    }
  }
  return { text: raw }
}

export const KNOWN_STRATEGIES = new Set(['static', 'placeholder', CONTEXT_ACTIVATION_STRATEGY])
export const STRATEGY_LAYER_SUPPORT = {
  static: null,
  placeholder: ['pre-step', 'runtime-context'],
  [CONTEXT_ACTIVATION_STRATEGY]: ['pre-step'],
}
const TEMPLATE_STRATEGY_LAYERS = ['pre-step', 'runtime-context']
export const KNOWN_SLOT_KINDS = new Set(['ordered', 'anchor'])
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
      params: { action: { type: 'enum', values: ['observe', 'inject-main'] } } },
    label: { title: '子代理结束层', detail: 'subagent/end 层：默认记录；action=inject-main 时向所属主会话注入配置文本，不改写子代理返回结果。' },
  },
]

export const LAYER_ORDER = LAYER_DEFINITIONS.map((definition) => definition.layer)
export const KNOWN_LAYERS = new Set(LAYER_ORDER)
const INJECTION_DEFINITIONS = LAYER_DEFINITIONS.filter((definition) => definition.channel !== undefined)
export const INJECTION_LAYERS = INJECTION_DEFINITIONS.map((definition) => definition.layer)
export const INJECTION_CHANNELS = Object.fromEntries(
  INJECTION_DEFINITIONS.map((definition) => [definition.layer, { channel: definition.channel, phase: definition.phase }]),
)
export const KNOWN_SUBJECTS = new Set(Object.keys(SUBJECT_FIELDS))
export const KNOWN_POSITIONS = new Set(['after-user', 'before-all', 'after-all'])
export const KNOWN_DEDUPES = new Set(['session', 'batch', 'none'])
export const KNOWN_PROMOTIONS = new Set(['none', 'main', 'include-subagents'])
export const KNOWN_AUDIENCES = new Set(['main', 'subagent'])
export const KNOWN_MERGE_MODES = new Set(['separate', 'merged'])
export const KNOWN_MODEL_SCOPES = new Set(['all', 'pro', 'flash'])
export const KNOWN_ROLES = new Set(['user'])
export const KNOWN_FILLS = new Set(['instruction-hint', 'env-facts', 'skill-catalog', 'tool-catalog', 'soul-self', 'soul-self-changes'])

export const LAYER_FIELD_POLICIES = Object.fromEntries(
  LAYER_DEFINITIONS.map((definition) => [definition.layer, definition.fields]),
)

const LAYER_EDITING = Object.fromEntries(
  LAYER_DEFINITIONS.map((definition) => [definition.layer, definition.editing]),
)

export const LAYER_CONTRACTS = Object.fromEntries(LAYER_ORDER.map(layer => [layer, {
  strategies: [...KNOWN_STRATEGIES].filter(strategy => STRATEGY_LAYER_SUPPORT[strategy] === null || STRATEGY_LAYER_SUPPORT[strategy].includes(layer)),
  ...LAYER_EDITING[layer],
}]))

export const LAYER_LABELS = Object.fromEntries(
  LAYER_DEFINITIONS.map((definition) => [definition.layer, definition.label]),
)

export function getEngineMeta() {
  return {
    layerOrder: [...LAYER_ORDER],
    layers: [...KNOWN_LAYERS].sort(),
    injectionLayers: [...INJECTION_LAYERS],
    strategies: [...KNOWN_STRATEGIES].sort(),
    slotKinds: [...KNOWN_SLOT_KINDS].sort(),
    positions: [...KNOWN_POSITIONS].sort(),
    dedupes: [...KNOWN_DEDUPES].sort(),
    promotions: [...KNOWN_PROMOTIONS].sort(),
  audienceModes: [...KNOWN_AUDIENCES].sort(),
    modelScopes: [...KNOWN_MODEL_SCOPES].sort(),
    roles: [...KNOWN_ROLES].sort(),
    mergeModes: [...KNOWN_MERGE_MODES].sort(),
    fills: [...KNOWN_FILLS].sort(),
    subjects: [...KNOWN_SUBJECTS].sort(),
    layerFieldPolicies: LAYER_FIELD_POLICIES,
    layerLabels: LAYER_LABELS,
    layerContracts: structuredClone(LAYER_CONTRACTS),
  }
}

const LLM_CALL_FIELDS = new Set(['provider', 'model', 'reasoningEffort', 'temperature', 'maxTokens', 'stop'])

export function assertLlmCallPatch(patch, label) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) throw new TypeError(`${label} must be an object`)
  for (const [key, value] of Object.entries(patch)) {
    if (!LLM_CALL_FIELDS.has(key)) throw new TypeError(`${label}.${key} is not a LlmCallConfig field`)
    const valid = key === 'temperature' ? typeof value === 'number' && Number.isFinite(value)
      : key === 'maxTokens' ? Number.isSafeInteger(value) && value > 0
        : key === 'stop' ? Array.isArray(value) && value.every(item => typeof item === 'string')
          : typeof value === 'string' && value.trim().length > 0
    if (!valid) throw new TypeError(`${label}.${key} has an invalid value`)
  }
}

export function assertReplacePatch(patch, replace, label) {
  if (replace === true && (!patch?.provider || !patch?.model)) {
    throw new TypeError(`${label} requires provider and model when replace=true`)
  }
}

function normalizeLayerParams(raw, layer, label) {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError(`${label}.params must be an object`)
  const params = raw
  for (const [key, rule] of Object.entries(LAYER_CONTRACTS[layer].params)) {
    const value = params[key]
    if (value === undefined) continue
    const valid = rule.type === 'enum' ? rule.values.includes(value)
      : rule.type === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value)
        : typeof value === rule.type
    if (!valid) throw new TypeError(`${label}.params.${key} must be ${rule.type === 'enum' ? rule.values.join(' | ') : rule.type}`)
  }
  return params
}

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value)
const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0

export const CONFIG_FIELDS = [
  { field: 'position', known: KNOWN_POSITIONS, default: 'after-user' },
  { field: 'dedupe', known: KNOWN_DEDUPES, default: 'none' },
  { field: 'promotion', known: KNOWN_PROMOTIONS, default: 'none' },
  { field: 'audience', known: KNOWN_AUDIENCES, keepNull: true, keepMissing: true },
  { field: 'modelScope', known: KNOWN_MODEL_SCOPES, default: 'all' },
  { field: 'role', known: KNOWN_ROLES, default: 'user' },
  {
    field: 'identity',
    resolve: (spec, { label }) => {
      const identity = spec.identity ?? { field: 'plugin', value: spec.id }
      if (identity === null || typeof identity !== 'object' || Array.isArray(identity)
        || identity.field !== 'plugin' || typeof identity.value !== 'string' || identity.value.length === 0) {
        throw new TypeError(`${name}: ${label}.identity must be { field: 'plugin', value: string }`)
      }
      return identity
    },
  },
  { field: 'order', default: 0, validate: isFiniteNumber, problem: 'must be a finite number' },
  { field: 'group', optional: true, validate: isNonEmptyString, problem: 'must be a non-empty string when present' },
  { field: 'exclusive', optional: true, validate: (value) => typeof value === 'boolean', problem: 'must be a boolean when present' },
  { field: 'name', optional: true, validate: isNonEmptyString, problem: 'must be a non-empty string when present' },
  {
    field: 'variables',
    resolve: (spec, { label }) => {
      if (spec.variables !== undefined && (spec.variables === null || typeof spec.variables !== 'object' || Array.isArray(spec.variables))) {
        throw new TypeError(`${name}: ${label}.variables must be an object when present`)
      }
      return spec.variables
    },
  },
  {
    field: 'texts',
    resolve: (spec, { label }) => {
      if (spec.texts !== undefined && (!Array.isArray(spec.texts) || spec.texts.some((item) => typeof item !== 'string'))) {
        throw new TypeError(`${name}: ${label}.texts must be an array of strings when present`)
      }
      return spec.texts
    },
  },
  { field: 'mergeMode', known: KNOWN_MERGE_MODES, default: 'separate' },
]

export const INJECTION_DEFAULTS = Object.freeze({
  strategy: 'static',
  configKind: 'ordered',
  ...Object.fromEntries(CONFIG_FIELDS.filter(rule => rule.field === 'mergeMode' || rule.field === 'position')
    .map(rule => [rule.field, rule.default])),
})

export const SESSION_VARIABLES_DISABLED = 'variablesDisabled'

export const INJECT_CONFIG_FIELDS = new Set([
  ...CONFIG_FIELDS.map((rule) => rule.field),
  'id', 'layer', 'strategy', 'configKind', 'text', 'templateFile', 'fill',
  'sourceKind', 'form', 'summary', 'params',
])

function resolveConfigFields(spec, label, layer) {
  const resolved = {}
  for (const rule of CONFIG_FIELDS) {
    if (typeof rule.resolve === 'function') {
      resolved[rule.field] = rule.resolve(spec, { label, layer })
      continue
    }
    const raw = spec[rule.field]
    if (raw === undefined && (rule.optional === true || rule.keepMissing === true)) {
      if (rule.keepMissing === true) resolved[rule.field] = undefined
      continue
    }
    if (raw === null && rule.keepNull === true) {
      resolved[rule.field] = null
      continue
    }
    if (raw == null && rule.default !== undefined) {
      resolved[rule.field] = rule.default
      continue
    }
    if (rule.known !== undefined && !rule.known.has(raw)) {
      throw new TypeError(`${name}: ${label} unknown ${rule.field} ${JSON.stringify(raw)}`)
    }
    if (rule.validate !== undefined && rule.validate(raw) !== true) {
      throw new TypeError(`${name}: ${label}.${rule.field} ${rule.problem}`)
    }
    resolved[rule.field] = raw
  }
  return resolved
}

const ACTIVATION_FIELDS = new Set(['scan', 'scanDepth', 'scanVariables', 'selective', 'probability', 'useProbability', 'selectionGroup', 'groupOverride', 'groupWeight', 'useGroupScoring', 'sticky', 'cooldown', 'delay', 'excludeRecursion', 'preventRecursion', 'delayUntilRecursion'])
const ACTIVATION_LOGIC = new Set(['AND_ANY', 'NOT_ALL', 'NOT_ANY', 'AND_ALL'])
function validateActivation(params, strategy, label) {
  for (const key of ['stWorldBook', 'stMacros', 'stSource', 'stWords']) {
    if (Object.hasOwn(params, key)) throw new TypeError(`${label}.params.${key} is retired; reimport or explicitly convert to native context/template fields`)
  }
  if (params.templateEvaluation !== undefined && typeof params.templateEvaluation !== 'boolean') throw new TypeError(`${label}.params.templateEvaluation must be boolean`)
  if (strategy !== CONTEXT_ACTIVATION_STRATEGY) {
    if (params.activation !== undefined) throw new TypeError(`${label}.params.activation requires strategy ${CONTEXT_ACTIVATION_STRATEGY}`)
    return
  }
  const activation = params.activation
  if (activation === null || typeof activation !== 'object' || Array.isArray(activation)) throw new TypeError(`${label}.params.activation must be an object`)
  const invalid = Object.keys(activation).filter(key => !ACTIVATION_FIELDS.has(key))
  if (invalid.length) throw new TypeError(`${label}.params.activation unknown fields: ${invalid.join(', ')}`)
  if (!['batch', 'history'].includes(activation.scan)) throw new TypeError(`${label}.params.activation.scan must be batch or history`)
  for (const key of ['scanDepth', 'sticky', 'cooldown', 'delay']) {
    if (activation[key] !== undefined && (!Number.isSafeInteger(activation[key]) || activation[key] < 0)) throw new TypeError(`${label}.params.activation.${key} must be a non-negative integer`)
  }
  if (activation.delayUntilRecursion !== undefined && typeof activation.delayUntilRecursion !== 'boolean'
    && (!Number.isSafeInteger(activation.delayUntilRecursion) || activation.delayUntilRecursion < 0)) throw new TypeError(`${label}.params.activation.delayUntilRecursion must be boolean or a non-negative integer`)
  for (const key of ['selective', 'useProbability', 'groupOverride', 'useGroupScoring', 'excludeRecursion', 'preventRecursion']) {
    if (activation[key] !== undefined && typeof activation[key] !== 'boolean') throw new TypeError(`${label}.params.activation.${key} must be boolean`)
  }
  for (const key of ['probability', 'groupWeight']) {
    if (activation[key] !== undefined && (!Number.isFinite(activation[key]) || activation[key] < 0 || (key === 'probability' && activation[key] > 100))) throw new TypeError(`${label}.params.activation.${key} is out of range`)
  }
  if (activation.selectionGroup !== undefined && typeof activation.selectionGroup !== 'string') throw new TypeError(`${label}.params.activation.selectionGroup must be string`)
  if (activation.scanVariables !== undefined && (!Array.isArray(activation.scanVariables) || activation.scanVariables.some(key => typeof key !== 'string' || key.length === 0))) throw new TypeError(`${label}.params.activation.scanVariables must contain variable names`)
  for (const key of ['keys', 'secondaryKeys']) {
    if (params[key] !== undefined && (!Array.isArray(params[key]) || params[key].some(value => typeof value !== 'string'))) throw new TypeError(`${label}.params.${key} must contain strings`)
  }
  for (const key of ['constant', 'caseSensitive', 'wholeWords', 'useRegex']) {
    if (params[key] !== undefined && typeof params[key] !== 'boolean') throw new TypeError(`${label}.params.${key} must be boolean`)
  }
  if (params.selectiveLogic !== undefined && !ACTIVATION_LOGIC.has(params.selectiveLogic)) throw new TypeError(`${label}.params.selectiveLogic must use a named logic`)
  if (params.wordBoundary !== undefined && !['ascii-token', 'unicode'].includes(params.wordBoundary)) throw new TypeError(`${label}.params.wordBoundary must be ascii-token or unicode`)
}

function normalizePromptConfigs(specs, options, bind) {
  if (options.templateModuleRoot !== undefined && options.templatePresetRoot !== undefined
    && String(options.templateModuleRoot) !== String(options.templatePresetRoot)) throw new TypeError('templateModuleRoot and templatePresetRoot conflict')
  const templateModuleRoot = options.templateModuleRoot ?? options.templatePresetRoot
  if (specs === undefined) return []
  if (!Array.isArray(specs)) throw new TypeError(`${name}: config.configs must be an array`)
  const seenIds = new Set()
  for (const spec of specs) {
    if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) continue
    const id = spec.id
    if (typeof id === 'string' && id.length > 0 && seenIds.has(id)) {
      throw new TypeError(`${name}: duplicate prompt config id ${JSON.stringify(id)}`)
    }
    if (typeof id === 'string' && id.length > 0) seenIds.add(id)
  }
  const configs = specs.map((spec, index) => {
    const label = `configs[${index}]`
    if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new TypeError(`${name}: ${label} must be an object`)
    }
    if (typeof spec.id !== 'string' || spec.id.length === 0) {
      throw new TypeError(`${name}: ${label}.id must be a non-empty string`)
    }
    const strategy = spec.strategy ?? INJECTION_DEFAULTS.strategy
    if (strategy === 'world-book') throw new TypeError(`${name}: world-book is retired; reimport or explicitly convert to context-activation`)
    if (['custom-fallback', 'first-turn-anchor', 'anchor-notice', 'guide-auto'].includes(strategy)) throw new TypeError(`${name}: retired strategy ${strategy}; use rule conditions and static content`)
    if (!KNOWN_STRATEGIES.has(strategy)) {
      if (typeof options.strategyDir !== 'string' || options.strategyDir.length === 0) {
        throw new TypeError(`${name}: ${label} unknown strategy ${JSON.stringify(strategy)}`)
      }
    }
    const configKind = spec.configKind ?? INJECTION_DEFAULTS.configKind
    if (!KNOWN_SLOT_KINDS.has(configKind)) {
      throw new TypeError(`${name}: ${label} unknown configKind ${JSON.stringify(configKind)}`)
    }
    const layer = spec.layer ?? 'pre-step'
    if (layer === 'agent-request' || layer === 'llm-stream') throw new TypeError(`${name}: layer ${layer} is not an inject-text channel; use ${layer === 'agent-request' ? 'request-params' : 'stream-output'} action`)
    if (!KNOWN_LAYERS.has(layer)) {
      throw new TypeError(`${name}: ${label} unknown layer ${JSON.stringify(layer)} — known layers: ${[...KNOWN_LAYERS].sort().join(', ')}`)
    }
    const strategyLayers = KNOWN_STRATEGIES.has(strategy) ? STRATEGY_LAYER_SUPPORT[strategy] : TEMPLATE_STRATEGY_LAYERS
    if (strategyLayers !== null && !strategyLayers.includes(layer)) {
      throw new TypeError(`${name}: ${label} strategy ${JSON.stringify(strategy)} only takes effect on layer(s) ${strategyLayers.join(', ')} — got layer ${JSON.stringify(layer)}`)
    }
    const restricted = ['position', 'dedupe', 'promotion', 'audience', 'modelScope', 'merge', 'role']
      .filter((field) => LAYER_FIELD_POLICIES[layer][field] === false && spec[field === 'merge' ? 'mergeMode' : field] != null)
    if (restricted.length > 0) {
      throw new TypeError(`${name}: ${label} layer ${JSON.stringify(layer)} does not support field(s): ${restricted.join(', ')}`)
    }
    const fields = resolveConfigFields(spec, label, layer)
    let fill
    if (strategy === 'placeholder') {
      fill = typeof spec.fill === 'string' && spec.fill.length > 0 ? spec.fill : undefined
      if (fill === 'soul-self-changes' && layer !== 'pre-step') {
        throw new TypeError(`${name}: ${label} fill=soul-self-changes requires layer=pre-step`)
      }
      if (fill === undefined || !KNOWN_FILLS.has(fill)) {
        throw new TypeError(`${name}: ${label} strategy=placeholder requires fill in [${[...KNOWN_FILLS].sort().join(', ')}]`)
      }
    }
    const template = (options.loadTemplate ?? loadTemplate)(spec.templateFile, options.templateBaseUrl, templateModuleRoot)
    const templatePatch = template !== null && typeof template === 'object'
      ? structuredClone({ id: template.id, role: template.role, content: template.content, source: template.source })
      : undefined
    const params = normalizeLayerParams(spec.params, layer, `${name}: ${label}`)
    validateActivation(params, strategy, `${name}: ${label}`)
    const config = {
      id: spec.id,
      name: fields.name ?? spec.id,
      enabled: spec.enabled !== false,
      strategy,
      configKind,
      layer,
      group: fields.group,
      exclusive: fields.exclusive === true,
      order: fields.order,
      role: fields.role,
      fill,
      position: fields.position,
      dedupe: fields.dedupe,
      promotion: fields.promotion,
      audience: fields.audience,
      modelScope: fields.modelScope,
      sourceKind: (() => {
        const declared = typeof spec.sourceKind === 'string' && spec.sourceKind.length > 0 ? spec.sourceKind : spec.id
        return pluginOwner(declared) !== undefined ? declared : pluginKind(declared)
      })(),
      form: typeof spec.form === 'string' ? spec.form : 'notice',
      summary: typeof spec.summary === 'string' ? spec.summary : '',
      identity: fields.identity,
      texts: (() => {
        const specText = typeof spec.text === 'string' && spec.text.length > 0 ? spec.text : undefined
        const specTexts = Array.isArray(spec.texts) ? spec.texts.filter((item) => typeof item === 'string' && item.length > 0) : []
        const templateText = typeof template?.text === 'string' ? template.text : ''
        return specText !== undefined || specTexts.length > 0
          ? [...(specText !== undefined ? [specText] : []), ...specTexts]
          : (templateText.length > 0 ? [templateText] : [])
      })(),
      mergeMode: fields.mergeMode,
      variables: fields.variables ?? {},
      templatePatch,
      params,
    }
    const sequence = (Object.hasOwn(options.configOrder ?? {}, spec.id) ? options.configOrder[spec.id] : undefined)
      ?? (typeof options.sourceModuleId === 'string' ? index * 10 : undefined)
    if (sequence !== undefined) config.sequence = sequence
    if (typeof options.sourceModuleId === 'string') config.sourceModuleId = options.sourceModuleId
    if (bind) config.resolve = bindResolver(config, options.strategyDir)
    else if (strategy !== 'static' && strategy !== CONTEXT_ACTIVATION_STRATEGY) bindResolver(config, options.strategyDir)
    return config
  })
  return configs
}

export function planPromptConfigs(specs, options) {
  return normalizePromptConfigs(specs, options, false)
}

export function createPromptConfigs(specs, options = {}) {
  return normalizePromptConfigs(specs, options, true)
    .map((config, fileOrder) => ({ config, fileOrder }))
    .sort((a, b) => {
      if (a.config.sequence !== undefined || b.config.sequence !== undefined) {
        return compareConfigSequence(a.config, b.config) || a.fileOrder - b.fileOrder
      }
      const aAnchor = a.config.configKind === 'anchor' ? 0 : 1
      const bAnchor = b.config.configKind === 'anchor' ? 0 : 1
      if (aAnchor !== bAnchor) return aAnchor - bAnchor
      if (aAnchor === 1 && a.config.order !== b.config.order) return a.config.order - b.config.order
      return a.fileOrder - b.fileOrder
    })
    .map(({ config }) => config)
}
