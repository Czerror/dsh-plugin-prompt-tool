import { useCallback, useEffect, useRef, useState } from 'react'
import type { SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { EngineMeta } from '../prompt-tool-types.ts'
import type { PromptToolHostApi } from './host-api.ts'
import { bridgeCall, errorMessage } from './bridge-client.ts'
import { readPublication } from '../../shared/publication.ts'
import {
  EMPTY_FIELDS,
  EMPTY_META,
  type Fields,
  type HostDefaultModel,
} from './prompt-tool-fields.ts'
import { bridgeViewFromBoot, fieldsFromView } from './prompt-tool-view.ts'
import {
  EMPTY_SWITCHES,
  deepEqual,
  shouldReloadAfterModuleSave,
  snapshotSwitches,
  switchesEqual,
  type SwitchSnapshot,
} from './dirty-state.ts'
import { createWorkspaceInstructions } from './workspace-instructions.ts'
import { createInstructionPolicyState } from './instruction-editor.ts'
import { createParamEditor, type ParamEditor, type ParamEditorDependencies } from './param-editor.ts'
import { createSerialTaskQueue } from './save-queue.ts'
import { createWorkspaceDrafts } from './workspace-drafts.ts'
import { rulesDirty } from './rule-drafts.ts'
import { createTemplateRuleWriter } from './template-rule-writer.ts'
import { capabilityRefreshBody, createModuleActions } from './module-actions.ts'
import type { ModuleVariableRevisions, ModuleVariableScope } from '../../shared/module-variables.ts'
import { createVariablesDraft, readVariablesDraft, retryModuleVariablesPublication as retryModuleVariablesPublicationRequest, saveModuleVariables as saveModuleVariablesRequest, variablesDirty, type VariablesDraft } from './module-variables.ts'
import { canEditModule, moduleDeclares, ownsParamDraftKey, subjectDraftKey, MODULE_PENDING_MESSAGE, NO_SUBJECT_MESSAGE } from './module-subject.ts'
import { modulesEnabledOps } from '../../shared/module-settings.ts'
import { modelChoiceValue } from './model-choice.ts'
import type { BridgeResponse, ModelReasoningView } from '../../shared/bridge-contract.ts'
import type {
  DraftsPort,
  HostApiPort,
  InstructionFilesPort,
  ModelsPort,
  ModuleActionsPort,
  ModuleFactsPort,
  NoticePort,
  ParamsPort,
  RuleEditingPort,
  VariablesPort,
} from './store-ports.ts'

/** 官方 ConfigForms 共享镜像传输面：标准字段共用宿主读写队列。 */
export interface PromptToolSettingsTransport {
  /** 宿主注册的 prompt-tool settings namespace 绑定。 */
  scope: ConfigForm<Record<string, unknown>>
  /** 触发一次共享 describe mirror 读取（idle 时才真正发 RPC）。 */
  ensure: () => Promise<void>
  /** 批量 path-op 写入；成功后 scope 快照已 fold 最新 revision。 */
  mutate: (ops: SettingsPathOpView[], expectedRevision?: number) => Promise<void>
}

export type SwitchKey = 'modulesEnabled'

/** 某模块的模板变量读数（类型归域模块 `module-variables.ts`，store 只是它的返回方）。 */
import type { ModuleVariablesView } from './module-variables.ts'
export type { ModuleVariablesView }

/**
 * 工作台 store 的完整类型：各**端口**的交叉（端口定义与用途见 `store-ports.ts`）。
 *
 * 这个别名只服务两类位置：编排层把整个 store 传下去，以及 `usePromptToolStore` 的返回值。
 * **新代码不要对它做 `Pick`**——需要哪几个面，就在 props 上写哪几个端口。
 */
export type PromptToolStore =
  ModuleFactsPort
  & DraftsPort
  & ParamsPort
  & VariablesPort
  & InstructionFilesPort
  & RuleEditingPort
  & ModuleActionsPort
  & NoticePort
  & ModelsPort
  & HostApiPort


export type GlobalWorkspaceStore = Omit<PromptToolStore, keyof InstructionFilesPort | 'load'> & {
  load(options?: { silent?: boolean; sessionId?: string }): Promise<Fields>
  instructionsFor(sessionId?: string): ReturnType<typeof createWorkspaceInstructions>
  openWorkspace(sessionId?: string): Promise<void>
  releaseInstructions(sessionId?: string): void
}

/** 等待共享 mirror 的首次应答离开 loading（ready/idle/unavailable 都会返回）。 */
function waitForScope(scope: ConfigForm<Record<string, unknown>>): Promise<ConfigFormSnapshot<Record<string, unknown>>> {
  const current = scope.getSnapshot()
  if (current.status !== 'loading') return Promise.resolve(current)
  return new Promise((resolve) => {
    let settled = false
    const dispose = scope.subscribe(() => {
      const next = scope.getSnapshot()
      if (next.status === 'loading') return
      if (settled) return
      settled = true
      dispose()
      resolve(next)
    })
    // 宿主 mirror 卡 loading 时兜底超时，避免 UI 永久 loading。
    setTimeout(() => {
      if (settled) return
      settled = true
      dispose()
      resolve(scope.getSnapshot())
    }, 5000)
  })
}

export function usePromptToolStore(api: PromptToolHostApi, settings: PromptToolSettingsTransport, active = true): GlobalWorkspaceStore {
  const activeRef = useRef(active)
  activeRef.current = active
  const editorDrafts = useRef(createWorkspaceDrafts()).current
  const [modelCatalog, setModelCatalog] = useState<Record<string, string[]>>({})
  const [modelReasoning, setModelReasoning] = useState<Record<string, ModelReasoningView>>({})
  const [hostDefaultModel, setHostDefaultModel] = useState<HostDefaultModel | undefined>(undefined)
  const [fields, setFields] = useState<Fields>(EMPTY_FIELDS)
  const [meta, setMeta] = useState<EngineMeta>(EMPTY_META)
  /** meta 的 ref 镜像：写盘守卫与按主语读取在回调里执行，等下一次渲染的快照会过期。 */
  const metaRef = useRef<EngineMeta>(EMPTY_META)
  const publishMeta = useCallback((next: EngineMeta) => { metaRef.current = next; setMeta(next) }, [])
  const markModuleDeclared = useCallback((moduleId: string, section: string): void => {
    const current = metaRef.current
    const modules = current.modules
    const module = modules?.find(candidate => candidate.id === moduleId)
    if (module === undefined || modules === undefined) return
    if (module.declares?.includes(section) === true) return
    publishMeta({ ...current, modules: modules.map(candidate => candidate.id === moduleId
      ? { ...candidate, declares: [...(candidate.declares ?? []), section] }
      : candidate) })
  }, [publishMeta])
  const [savedSwitches, setSavedSwitches] = useState<SwitchSnapshot>(EMPTY_SWITCHES)
  /** 变量范围按模块各存一份（同一模块的层卡共享）；范围变化只影响该模块的读数与草稿键。 */
  const variablesScopesRef = useRef(new Map<string, ModuleVariableScope>())
  const [, publishSubject] = useState(0)
  /** 该模块此刻是否可写（总闸 + 该模块事实）：写路径与卡片的禁用判据同源。 */
  const editableSubject = useCallback((moduleId: string): boolean =>
    canEditModule({ modulesEnabled: fieldsRef.current.modulesEnabled }, metaRef.current.modules, moduleId), [])
  /** 该模块是否在装配集合里（`/meta` 的 modules）：按主语读/写的状态只对集合内的模块落地。 */
  const assembledModule = useCallback((moduleId: string): boolean =>
    (metaRef.current.modules ?? []).some((module) => module.id === moduleId), [])
  /**
   * 声明面准入：`/meta` 明确下发该模块且不含这些节时为假——**没声明就不发这次读**
   * （发过去也是 400 `module-not-declared`）。未下发/未知一律为真：不把「读不到」当「没声明」。
   */
  const sectionDeclared = useCallback((moduleId: string, ...sections: readonly string[]): boolean =>
    moduleDeclares(metaRef.current.modules, moduleId, ...sections,
      ...(sections.includes('params') || sections.includes('layerSettings') ? ['modules', 'moduleConfigs'] : [])) !== false, [])
  /** 变量草稿只在有主语时建键：无主语返回 undefined（不建 `undefined:module` 之类的串模块键）。 */
  const variablesDraftFor = useCallback((moduleId: string | undefined, scope: ModuleVariableScope): VariablesDraft | undefined => {
    const key = subjectDraftKey(moduleId, scope)
    if (key === undefined) return undefined
    const retained = editorDrafts.variables.get(key)
    if (retained !== undefined) return retained
    const created = createVariablesDraft(scope)
    editorDrafts.variables.set(key, created)
    return created
  }, [editorDrafts])
  const [loading, setLoading] = useState(false)
  const [notice, setNotice] = useState('')
  const [noticeKind, setNoticeKind] = useState<'ok' | 'error'>('ok')
  /** 通知前导胶囊（会话名）：与 notice 同批更新，清空时一并清掉。 */
  const fieldsRef = useRef<Fields>(EMPTY_FIELDS)
  /** fields 订阅者集合：patch/load 每次产生新 fields 引用时广播。
   *  shortcut: 单订阅通道（无 selector 缓存层），selector 在消费侧 useRef 缓存。 */
  const fieldsListenersRef = useRef(new Set<() => void>())
  const publishFields = useCallback((next: Fields) => {
    fieldsRef.current = next
    setFields(next)
    for (const listener of fieldsListenersRef.current) listener()
  }, [])
  const getFields = useCallback(() => fieldsRef.current, [])
  const subscribeFields = useCallback((listener: () => void) => {
    fieldsListenersRef.current.add(listener)
    return () => { fieldsListenersRef.current.delete(listener) }
  }, [])
  /** 参数草稿广播：未完成的数字输入与错误态按同一草稿键在镜像控件之间同步。
   *  草稿池是可变 Map（不触发 React 重渲染），因此写入方显式发布修订号；
   *  这是既有 subscribeFields 的同一模式，不是第二份状态或事件总线。 */
  const draftListenersRef = useRef(new Map<() => void, string | undefined>())
  const draftRevisionRef = useRef(0)
  const moduleDraftRevisions = useRef(new Map<string, number>()).current
  const draftInvalidationRef = useRef(0)
  const getDraftRevision = useCallback((moduleId?: string) => moduleId === undefined
    ? draftRevisionRef.current : draftInvalidationRef.current + (moduleDraftRevisions.get(moduleId) ?? 0), [moduleDraftRevisions])
  const publishDrafts = useCallback((moduleId?: string) => {
    draftRevisionRef.current += 1
    if (moduleId === undefined) draftInvalidationRef.current += 1
    else moduleDraftRevisions.set(moduleId, (moduleDraftRevisions.get(moduleId) ?? 0) + 1)
    for (const [listener, target] of draftListenersRef.current) {
      if (moduleId === undefined || target === undefined || target === moduleId) listener()
    }
  }, [moduleDraftRevisions])
  const subscribeDrafts = useCallback((listener: () => void, moduleId?: string) => {
    draftListenersRef.current.set(listener, moduleId)
    return () => { draftListenersRef.current.delete(listener) }
  }, [])

  const revisionRef = useRef<number | undefined>(undefined)
  const saveQueueRef = useRef(createSerialTaskQueue())
  const moduleSaveQueueRef = useRef(createSerialTaskQueue())
  const loadSeqRef = useRef(0)
  const metaSeqRef = useRef(0)
  const loadInFlightRef = useRef<Promise<Fields>>(undefined)
  const hasLoadedRef = useRef(false)
  /** 用户草稿版本：patch 时递增。load 应答返回时若版本变化，跳过覆盖，避免
   *  保存后的静默刷新吞掉用户在读取期间的编辑。 */
  const draftVersionRef = useRef(0)
  const paramEditorRef = useRef<{ editor: ParamEditor; deps: ParamEditorDependencies }>(undefined)
  const setModuleVariables = useCallback((moduleId: string, next: Record<string, string>) => {
    const draft = variablesDraftFor(moduleId, variablesScopesRef.current.get(moduleId) ?? 'module')
    if (draft === undefined) return
    draftVersionRef.current += 1
    draft.variables = next
    publishSubject(version => version + 1)
    publishDrafts()
  }, [publishDrafts, variablesDraftFor])
  const setModuleVariablesEnabled = useCallback((moduleId: string, next: boolean) => {
    if ((variablesScopesRef.current.get(moduleId) ?? 'module') !== 'module') return
    const draft = variablesDraftFor(moduleId, 'module')
    if (draft === undefined) return
    draftVersionRef.current += 1
    draft.enabled = next
    publishSubject(version => version + 1)
    publishDrafts()
  }, [publishDrafts, variablesDraftFor])
  const enqueueModuleTask = useCallback(<T,>(moduleId: string | undefined, task: () => Promise<T>): Promise<T> => moduleSaveQueueRef.current.enqueue(async () => {
    if (moduleId === undefined) throw new Error(NO_SUBJECT_MESSAGE)
    return task()
  }), [])
  const enqueueRuleTask = useCallback(<T,>(task: () => Promise<T>): Promise<T> => moduleSaveQueueRef.current.enqueue(task), [])
  const reconcileRules = useCallback(() => {
    if (!activeRef.current || !api.isConnected() || document.visibilityState !== 'visible') return
    for (const draft of editorDrafts.rules.values()) if (draft.pending) void draft.pending.read()
  }, [api, editorDrafts])

  const showNotice = useCallback((kind: 'ok' | 'error', message: string) => {
    setNotice(message)
    setNoticeKind(kind)
  }, [])

  /** 清空通知（含胶囊）：快照应用完成后调用，旧提示不跨加载常驻。 */
  const clearNotice = useCallback(() => {
    setNotice('')
  }, [])

  const contexts = useRef(new Map<string | undefined, ReturnType<typeof createWorkspaceInstructions>>()).current
  const [policyState] = useState(() => createInstructionPolicyState(() => contexts.forEach(context => context.changed())))
  const consumers = useRef(new Map<string | undefined, number>()).current
  const instructionsFor = useCallback((sessionId?: string) => {
    let context = contexts.get(sessionId)
    if (!context) { context = createWorkspaceInstructions(sessionId, showNotice, policyState); contexts.set(sessionId, context) }
    return context
  }, [contexts, policyState, showNotice])

  const refreshVariables = useCallback(async (moduleId: string, scope: ModuleVariableScope): Promise<void> => {
    const draft = variablesDraftFor(moduleId, scope)
    if (draft === undefined) return
    if (!sectionDeclared(moduleId, 'variables', 'variablesEnabled') && scope === 'module') {
      // 声明面明确未声明：磁盘上（这个模块的作用域）没有该节，空基线就是真值，不发读。
      // 合成基线不带任何版本 → 首次保存整键不带 `expectedRevisions`（没有前状态就没有可冲突的对象），
      // 服务端写路径建立该节，真版本由写应答回填。
      // 全局作用域不受这个模块的声明面约束（读它不会 400），仍走真实读取，版本期望照旧。
      draft.baseline ??= { scope, variables: {}, enabled: true, revisions: {} as unknown as ModuleVariableRevisions }
      publishSubject(version => version + 1)
      return
    }
    const pending = readVariablesDraft(moduleId, draft, body => bridgeCall('moduleVariables', body, moduleId))
    publishSubject(version => version + 1)
    await pending
    publishSubject(version => version + 1)
    if (variablesScopesRef.current.get(moduleId) === scope && draft.error) showNotice('error', draft.error)
  }, [variablesDraftFor, sectionDeclared, showNotice])
  const ensureModuleVariables = useCallback((moduleId: string): void => {
    const scope = variablesScopesRef.current.get(moduleId) ?? 'module'
    const draft = variablesDraftFor(moduleId, scope)
    if (draft === undefined || draft.baseline !== undefined || draft.loading) return
    void refreshVariables(moduleId, scope)
  }, [refreshVariables, variablesDraftFor])
  const ruleYaml = useCallback<ModuleActionsPort['ruleYaml']>(async body => {
    const moduleId = body.expectedModuleId
    const request = () => bridgeCall('ruleYaml', body, moduleId)
    if (body.action === 'refresh') return request()
    return enqueueRuleTask(async () => {
      const result = await request()
      if (!result.ok || body.action !== 'apply' || result.value.changed !== true) return result
      const current = metaRef.current
      const declared = result.value.declaredKeys
      if (declared !== undefined && current.modules?.some(module => module.id === moduleId && !deepEqual(module.declares, declared))) {
        publishMeta({ ...current, modules: current.modules.map(module => module.id === moduleId ? { ...module, declares: declared } : module) })
      }
      const files = body.files ?? []
      let workbenchDraftRetained = false
      const rules = editorDrafts.rules.get(moduleId)
      if (rules && files.some(file => file !== 'variables.yml')) {
        if (rules.busy !== undefined || rules.pending || rules.remote || rules.composing?.size || rulesDirty(rules)) workbenchDraftRetained = true
        else if (rules.loaded) {
          rules.loaded = false
          publishDrafts(moduleId)
        }
      }
      if (files.includes('variables.yml') || files.includes('_settings.yml')) {
        for (const scope of ['module', 'global'] as const) {
          const variables = editorDrafts.variables.get(subjectDraftKey(moduleId, scope)!)
          if (variables === undefined) continue
          if (variablesDirty(variables)) workbenchDraftRetained = true
          else void refreshVariables(moduleId, scope)
        }
      }
      return { ...result, workbenchDraftRetained }
    })
  }, [editorDrafts, enqueueRuleTask, publishDrafts, publishMeta, refreshVariables])
  const setModuleVariablesScope = useCallback((moduleId: string, scope: ModuleVariableScope): void => {
    if ((variablesScopesRef.current.get(moduleId) ?? 'module') === scope) return
    variablesScopesRef.current.set(moduleId, scope)
    publishSubject(version => version + 1)
    void refreshVariables(moduleId, scope)
  }, [refreshVariables])

  /** 模型目录惰性加载：独立于主 load（/describe 不再阻塞等模型查询）。 */
  /** 模型目录：默认走 10 分钟缓存；refresh=true 时请求宿主越过 TTL 重新查询。 */
  const loadModels = useCallback(async (refresh = false): Promise<void> => {
    const res = refresh ? await bridgeCall('models', { refresh: true }) : await bridgeCall('models')
    if (res.ok) setModelCatalog(res.value.modelCatalog ?? {})
  }, [])

  /** 已发起过查询的路由键：避免同一路由随每次渲染重复请求（结果无论成败都不重发）。 */
  const reasoningRequestedRef = useRef(new Set<string>())
  const ensureModelReasoning = useCallback((provider: string, model: string): void => {
    if (provider.length === 0 || model.length === 0) return
    const key = modelChoiceValue(provider, model)
    if (reasoningRequestedRef.current.has(key)) return
    reasoningRequestedRef.current.add(key)
    void (async () => {
      const res = await bridgeCall('modelReasoning', { provider, model })
      // 未查到（失败/超时/未注册）：保持「未查到」，不写入空档位，UI 不虚构选项。
      if (!res.ok) return
      setModelReasoning((previous) => ({ ...previous, [key]: res.value.reasoning }))
    })()
  }, [])

  const applyView = useCallback((res: BridgeResponse<'bootstrap'>): Fields => {
    setModelCatalog(res.ok ? res.modelCatalog ?? {} : {})
    setHostDefaultModel(res.ok ? res.hostDefaultModel : undefined)
    const next = fieldsFromView(res)
    publishFields(next)
    setSavedSwitches(snapshotSwitches(next))
    // revision 只在首次建立，后续由 enqueueSave 的 mutate 应答维护——/bootstrap 的
    // descriptor 有 30s 服务端缓存，用其 revision 倒退会导致下一次保存 409。
    if (res.ok && revisionRef.current === undefined) revisionRef.current = res.value.revision
    return next
  }, [])

  const load = useCallback(async (options?: { silent?: boolean; sessionId?: string }) => {
    if (!activeRef.current) return fieldsRef.current
    if (loadInFlightRef.current) return loadInFlightRef.current
    const operation = (async (): Promise<Fields> => {
    // 并发保护：慢的旧请求不得覆盖新请求（last-good 语义保留旧数据）。
    const seq = ++loadSeqRef.current
    const metaSeq = ++metaSeqRef.current
    const draftVersion = draftVersionRef.current
    const sessionId = options?.sessionId
    const instructionEditor = contexts.get(sessionId)?.editor
    // silent：保存后静默刷新（不闪 loading、避免重渲染风暴与滚动跳动）；失败仍报错。
    if (!options?.silent) setLoading(true)
    try {
      // /bootstrap 聚合读取：meta + describe runtime facts + 实际生效配置一次取回（此前 5 端点
      // 串行，module.yml 每端点读盘解析）。**不带主语**：空主语只回全局段，模块数据由各卡按
      // 自己归属（`moduleId`）读——工作台按装配集合呈现，没有「当前模块」。
      const instructionSnapshot = instructionEditor?.getPool()
      const policySnapshot = instructionEditor?.getPolicy()
      const boot = await bridgeCall('bootstrap', sessionId === undefined ? {} : { sessionId })
      if (seq !== loadSeqRef.current) return EMPTY_FIELDS
      if (!boot.ok) {
        showNotice('error', '读取配置失败：' + (boot.message ?? 'bootstrap unavailable'))
        return EMPTY_FIELDS
      }
      // 模块目录事实不属于字段草稿：创建/启用后的刷新不能被无关输入拦住。
      // 契约的 meta 段只声明四项共性（层序／编辑组／层契约／官方刻度）；引擎实际下发的完整形状是
      // 客户端视图 `EngineMeta`（另含 layers／strategies／slotKinds…），按既有事实收窄一次。
      if (boot.meta !== undefined && metaSeq === metaSeqRef.current) publishMeta(boot.meta.meta as unknown as EngineMeta)
      // 两次读取都完成后才应用快照；任何 await 期间的新上下文/草稿/文件结果优先。
      if (instructionEditor && policySnapshot && consumers.has(sessionId) && contexts.get(sessionId)?.editor === instructionEditor) {
        const policyRes = await bridgeCall('instructionsPolicy')
        if (seq !== loadSeqRef.current) return EMPTY_FIELDS
        if (instructionEditor.getPool() === instructionSnapshot && contexts.get(sessionId)?.editor === instructionEditor) {
          contexts.get(sessionId)!.ingest({ instructions: boot.instructions, promptConfigs: boot.promptConfigs, policyResult: policyRes, expectPolicy: policySnapshot })
        }
      }
      const fieldsChanged = draftVersionRef.current !== draftVersion
      // /bootstrap 已携带 settings descriptor（value/base/revision）：直接作为 fields
      // 主源，不再 await settings.ensure()——宿主全量 describe mirror 是切换模块后
      // 配置卡十几秒才出现的瓶颈。
      if (!fieldsChanged) {
        applyView(bridgeViewFromBoot(boot))
        // 全局参数仍保护读取期间的新输入；指令文件上下文独立回填。
        if (boot.globalParams !== undefined) paramEditorRef.current!.editor.applyGlobal(boot.globalParams)
      }
      if (fieldsChanged) return fieldsRef.current
      paramEditorRef.current!.editor.reloadModules()
      for (const moduleId of variablesScopesRef.current.keys()) {
        if (!assembledModule(moduleId)) variablesScopesRef.current.delete(moduleId)
      }
      // 共享的模块文件同时承载参数与规则：全局重载后已加载的规则草稿重新取版本；
      // 原始字段与未保存编辑由各规则 owner 保留（owner 侧只在 loaded=false 时重读）。
      for (const rulesDraft of editorDrafts.rules.values()) {
        if (rulesDraft.loaded && rulesDraft.busy === undefined && !rulesDraft.pending) rulesDraft.loaded = false
      }
      publishDrafts()
      const pendingPublication = [...variablesScopesRef.current].flatMap(([moduleId, scope]) => {
        const draft = variablesDraftFor(moduleId, scope)
        return draft?.error ?? draft?.baseline?.publicationError ?? []
      })[0]
      if (pendingPublication) showNotice('error', pendingPublication)
      else clearNotice()
      hasLoadedRef.current = true
      return fieldsRef.current
    } catch (error) {
      if (seq === loadSeqRef.current && draftVersionRef.current === draftVersion) showNotice('error', '读取失败：' + errorMessage(error))
      return EMPTY_FIELDS
    } finally {
      if (seq === loadSeqRef.current && !options?.silent) setLoading(false)
    }
    })()
    loadInFlightRef.current = operation
    try { return await operation } finally { loadInFlightRef.current = undefined }
  }, [applyView, assembledModule, clearNotice, consumers, contexts, editorDrafts, publishDrafts, showNotice, variablesDraftFor])

  const openWorkspace = useCallback(async (sessionId?: string) => {
    const context = instructionsFor(sessionId)
    consumers.set(sessionId, (consumers.get(sessionId) ?? 0) + 1)
    if (!hasLoadedRef.current) await load({ sessionId })
    if (activeRef.current && consumers.has(sessionId)) await context.ensure()
  }, [consumers, instructionsFor, load])

  const releaseInstructions = useCallback((sessionId?: string) => {
    const count = consumers.get(sessionId) ?? 0
    if (count > 1) { consumers.set(sessionId, count - 1); return }
    consumers.delete(sessionId)
    const context = contexts.get(sessionId)
    if (context?.hasDraft()) context.invalidate()
    else contexts.delete(sessionId)
  }, [consumers, contexts])

  // 挂载即后台拉取模型目录（不阻塞工作台首屏；10min 缓存兜底重复打开）。
  useEffect(() => {
    if (!active) return
    reconcileRules()
    void loadModels()
  }, [active, loadModels, reconcileRules])


  useEffect(() => { reasoningRequestedRef.current.clear() }, [modelCatalog])

  const refreshRevision = useCallback(async () => {
    try {
      await settings.ensure()
      const snapshot = await waitForScope(settings.scope)
      if (snapshot.revision !== undefined) revisionRef.current = snapshot.revision
    } catch {
      // 刷新失败保持原 revision，用户可重试。
    }
  }, [settings])

  const patch = useCallback((partial: Partial<Omit<Fields, 'instructionCards'>>) => {
    draftVersionRef.current += 1
    const next: Fields = { ...fieldsRef.current, ...partial }
    publishFields(next)
  }, [publishFields])


  const enqueueSave = useCallback((ops: SettingsPathOpView[], okMessage: string | undefined, onSaved: () => void, setBusy?: (busy: boolean) => void): Promise<boolean> => {
    setBusy?.(true)
    return saveQueueRef.current.enqueue(async () => {
      try {
        await settings.mutate(ops, revisionRef.current)
        revisionRef.current = settings.scope.getSnapshot().revision
        onSaved()
        if (okMessage) showNotice('ok', okMessage)
        return true
      } catch (error) {
        // settings 注册重建（fiber reload）会把 namespace revision 归零，客户端
        // 持有的版本号随即过期：冲突时重试一次不带 expectedRevision（官方语义 =
        // 不检查并发，last-write-wins），全局开关不会再被过期版本号卡死。
        const message = errorMessage(error)
        if (/expected revision|changed since it was read/i.test(message)) {
          try {
            await settings.mutate(ops)
            revisionRef.current = settings.scope.getSnapshot().revision
            onSaved()
            if (okMessage) showNotice('ok', okMessage)
            return true
          } catch (retryError) {
            await refreshRevision()
            showNotice('error', '保存失败：' + errorMessage(retryError) + '（已刷新配置版本，可重试）')
          }
        } else {
          await refreshRevision()
          showNotice('error', '保存失败：' + message + '（已刷新配置版本，可重试）')
        }
        return false
      } finally {
        setBusy?.(false)
      }
    })
  }, [refreshRevision, settings, showNotice])

  /** 已保存开关快照的 ref 镜像：离开前保存要判断「真的脏吗」，而渲染期的 state 在闭包里会过期。 */
  const savedSwitchesRef = useRef(savedSwitches)
  savedSwitchesRef.current = savedSwitches

  /** 全局开关保存：技能状态已不进 settings（调用策略直接写技能文件，走自己的端点）。 */
  const persistSwitches = useCallback((onSaved?: () => void): Promise<boolean> => {
    const savedSnapshot = snapshotSwitches(fieldsRef.current)
    return enqueueSave(
      modulesEnabledOps(fieldsRef.current.modulesEnabled),
      undefined,
      () => {
        setSavedSwitches(savedSnapshot)
        onSaved?.()
      },
    )
  }, [enqueueSave])

  const paramDeps: ParamEditorDependencies = {
    isPresent: assembledModule,
    declares: moduleId => sectionDeclared(moduleId, 'params', 'layerSettings'),
    canEdit: editableSubject,
    globalEnabled: () => fieldsRef.current.modulesEnabled,
    hasRawDraft: moduleId => [...editorDrafts.fields].some(([key, field]) => ownsParamDraftKey(key, moduleId) && (field.text !== field.source || field.error !== '')),
    enqueue: task => moduleSaveQueueRef.current.enqueue(task),
    changed: () => publishSubject(version => version + 1),
    edited: () => {
      draftVersionRef.current += 1
      publishSubject(version => version + 1)
      publishDrafts()
    },
    showNotice,
    prepareRefresh: scope => {
      if (scope === 'global') return async () => { await load({ silent: true }) }
      const draftVersion = draftVersionRef.current
      const noUnsavedDrafts = ![...contexts.values()].some(context => context.hasDraft())
      return async () => {
        if (shouldReloadAfterModuleSave(draftVersion, draftVersionRef.current, noUnsavedDrafts)) await load({ silent: true })
      }
    },
  }
  // 实例跨渲染保留参数状态；接线更新以捕获本次渲染的 load 与保存基线。
  if (paramEditorRef.current === undefined) paramEditorRef.current = { editor: createParamEditor(paramDeps), deps: paramDeps }
  else Object.assign(paramEditorRef.current.deps, paramDeps)
  const paramEditor = paramEditorRef.current.editor

  /** 每个模块/范围保留独立草稿（主语＝调用方给的模块 id）；响应只确认请求时捕获的值。 */
  const saveModuleVariables = useCallback(async (moduleId: string, next?: Record<string, string>, enabledOverride?: boolean): Promise<boolean> => {
    if (!editableSubject(moduleId)) {
      showNotice('error', NO_SUBJECT_MESSAGE)
      return false
    }
    const scope = variablesScopesRef.current.get(moduleId) ?? 'module'
    const draft = variablesDraftFor(moduleId, scope)
    if (draft === undefined) {
      showNotice('error', NO_SUBJECT_MESSAGE)
      return false
    }
    if (draft.baseline === undefined) {
      showNotice('error', MODULE_PENDING_MESSAGE)
      return false
    }
    const previousValues = draft.variables
    const desired = { variables: { ...(next ?? draft.variables) }, enabled: enabledOverride ?? draft.enabled }
    return enqueueModuleTask(moduleId, async () => {
      const baseline = draft.baseline
      if (!baseline) throw new Error(MODULE_PENDING_MESSAGE)
      draft.saving = true
      publishSubject(version => version + 1)
      try {
        const res = await saveModuleVariablesRequest(moduleId, baseline, desired, body => bridgeCall('moduleVariables', body, moduleId))
        draft.baseline = res.baseline
        if (next !== undefined && draft.variables === previousValues) draft.variables = { ...next }
        draft.error = res.publicationError ?? ''
        if ((variablesScopesRef.current.get(moduleId) ?? 'module') === scope) showNotice(res.publicationError ? 'error' : 'ok', res.publicationError ?? '变量已保存')
        return !res.publicationError
      } finally { draft.saving = false; publishSubject(version => version + 1); publishDrafts() }
    }).catch(error => {
      draft.error = errorMessage(error)
      if ((variablesScopesRef.current.get(moduleId) ?? 'module') === scope) showNotice('error', draft.error)
      return false
    })
  }, [editableSubject, enqueueModuleTask, publishDrafts, showNotice, variablesDraftFor])

  const retryModuleVariablesPublication = useCallback(async (moduleId: string): Promise<boolean> => {
    if (!editableSubject(moduleId)) {
      showNotice('error', NO_SUBJECT_MESSAGE)
      return false
    }
    const scope = variablesScopesRef.current.get(moduleId) ?? 'module'
    const draft = variablesDraftFor(moduleId, scope)
    if (draft === undefined) return false
    return enqueueModuleTask(moduleId, async () => {
      if (!draft.baseline?.publicationPending) {
        await refreshVariables(moduleId, scope)
        return !draft.error
      }
      const result = await retryModuleVariablesPublicationRequest(moduleId, draft.baseline, body => bridgeCall('moduleVariables', body, moduleId))
      draft.baseline = result.baseline
      draft.error = result.publicationError ?? ''
      publishSubject(version => version + 1)
      if ((variablesScopesRef.current.get(moduleId) ?? 'module') === scope) showNotice(result.publicationError ? 'error' : 'ok', result.publicationError ?? '变量发布已完成')
      return !result.publicationError
    }).catch(error => { showNotice('error', errorMessage(error)); return false })
  }, [editableSubject, enqueueModuleTask, refreshVariables, showNotice, variablesDraftFor])

  /** 某模块的模板变量读数：层卡按归属取它（值、开关、范围与状态都随主语）。 */
  const moduleVariables = useCallback((moduleId: string): ModuleVariablesView => {
    const scope = variablesScopesRef.current.get(moduleId) ?? 'module'
    const draft = variablesDraftFor(moduleId, scope)
    return {
      scope,
      values: draft?.variables ?? {},
      inherited: draft?.snapshot?.global ?? {},
      enabled: draft?.enabled ?? true,
      loading: draft === undefined ? false : draft.loading || draft.baseline === undefined,
      error: draft?.error ?? '',
      publicationPending: draft?.baseline?.publicationPending === true,
    }
  }, [variablesDraftFor])

  /** 总闸只有一个方向：关闭/开启会重建或移除生成目录，保存后必须重新加载，否则模块卡片仍显示旧配置。 */
  const toggle = useCallback(() => {
    patch({ modulesEnabled: !fieldsRef.current.modulesEnabled })
    void persistSwitches(() => { void load({ silent: true }) })
  }, [patch, persistSwitches, load])

  /** 能力变更的主语＝调用方给的模块 id；与参数保存共用模块队列。 */
  const changeModuleCapability = useCallback((moduleId: string, action: 'create' | 'create-recipe' | 'remove', id: string): Promise<{ ok: boolean; publication?: { pending: boolean; error?: string } }> => {
    if (!editableSubject(moduleId)) {
      showNotice('error', NO_SUBJECT_MESSAGE)
      return Promise.resolve({ ok: false })
    }
    return moduleSaveQueueRef.current.enqueue(async () => {
      const request = action === 'create-recipe' ? { action, recipeId: id } : { action, capabilityId: id }
      const result = await bridgeCall('moduleCapability', { ...request, expectedModuleId: moduleId }, moduleId)
      if (!result.ok) {
        showNotice('error', '引擎能力变更失败：' + (result.message ?? 'settings bridge unavailable'))
        return { ok: false }
      }
      const publication = readPublication(result.value)
      await load({ silent: true })
      showNotice(publication.pending ? 'error' : 'ok', publication.error ?? (action === 'remove' ? '已移除引擎能力：' + id : '已装配引擎能力：' + id))
      return { ok: true, publication }
    })
  }, [editableSubject, load, showNotice])
  /** 只重试能力变更后的运行发布，不重复 create/remove。 */
  const retryModuleCapability = useCallback((moduleId: string): Promise<{ ok: boolean; publication?: { pending: boolean; error?: string } }> => {
    if (!editableSubject(moduleId)) {
      showNotice('error', NO_SUBJECT_MESSAGE)
      return Promise.resolve({ ok: false })
    }
    return moduleSaveQueueRef.current.enqueue(async () => {
      const result = await bridgeCall('moduleCapability', capabilityRefreshBody(moduleId), moduleId)
      if (!result.ok) {
        showNotice('error', '能力发布重试失败：' + (result.message ?? 'settings bridge unavailable'))
        return { ok: false }
      }
      const publication = readPublication(result.value)
      showNotice(publication.pending ? 'error' : 'ok', publication.error ?? '能力发布已完成')
      await load({ silent: true })
      return { ok: true, publication }
    })
  }, [editableSubject, load, showNotice])
  const createModuleCapability = useCallback((moduleId: string, action: 'create' | 'create-recipe', id: string) => changeModuleCapability(moduleId, action, id), [changeModuleCapability])
  const removeModuleCapability = useCallback((moduleId: string, id: string) => changeModuleCapability(moduleId, 'remove', id), [changeModuleCapability])

  /** 模块操作只刷新目录事实和规则版本，不覆盖总闸、指令或参数的未保存输入。 */
  const refreshModules = useCallback(async (): Promise<boolean> => {
    const seq = ++metaSeqRef.current
    const result = await bridgeCall('meta')
    if (seq !== metaSeqRef.current || !result.ok) return false
    publishMeta({ ...metaRef.current, ...result.value.meta })
    paramEditor.refreshModules()
    for (const draft of editorDrafts.rules.values()) if (draft.loaded && draft.busy === undefined) draft.loaded = false
    publishDrafts()
    return true
  }, [editorDrafts, paramEditor, publishMeta, publishDrafts])
  const [moduleActions] = useState(() => createModuleActions({ enqueue: enqueueRuleTask, refresh: refreshModules }))
  /** 新建只复制定义、保持关闭；id 与刷新结果由模块操作返回。 */
  const createModule = useCallback((): Promise<string | undefined> => {
    return moduleActions.create().then(result => {
      if (!result.ok) { showNotice('error', result.message ?? '新建模块失败'); return undefined }
      if (result.refreshError !== undefined) showNotice('error', '模块已创建，但列表刷新失败；请重新打开工作台，不要重复创建。')
      return result.value.id
    })
  }, [moduleActions, showNotice])
  const templateWriter = useRef<ReturnType<typeof createTemplateRuleWriter>>(undefined)
  templateWriter.current ??= createTemplateRuleWriter({
    drafts: editorDrafts, modules: () => metaRef.current.modules, changed: publishDrafts, markDeclared: markModuleDeclared,
    enqueue: enqueueRuleTask, actions: moduleActions,
    reconcileRules,
  })

  const currentSwitches = snapshotSwitches(fields)
  const dirtySwitches = !switchesEqual(currentSwitches, savedSwitches)



  // 返回引用稳定化：memo 子组件以 props.store 同一性跳过父级重渲染（订阅式 selector
  // 化依赖稳定 store 引用）；每次渲染重建内容对象但复用 ref 外壳。
  const storeRef = useRef<GlobalWorkspaceStore>(undefined)
  storeRef.current = {
    editorDrafts,
    api,
    fields,
    getFields,
    subscribeFields,
    getDraftRevision,
    subscribeDrafts,
    publishDrafts,
    meta,
    loading,
    modelCatalog,
    modelReasoning,
    ensureModelReasoning,
    hostDefaultModel,
    instructionsFor,
    openWorkspace,
    releaseInstructions,
    notice,
    noticeKind,
    load,
    showNotice,
    patch,
    persistSwitches,
    persistParamOverrides: paramEditor.persistParamOverrides,
    moduleParamsOf: paramEditor.moduleParamsOf,
    ensureModuleParams: paramEditor.ensureModuleParams,
    setModuleParam: paramEditor.setModuleParam,
    // 全局层读数读 ref（与 `moduleParamsOf` 同形）：SSR 下没有二次渲染，state 快照会停在旧值。
    get globalParams() { return paramEditor.globalParams },
    get globalParamsLoaded() { return paramEditor.globalParamsLoaded },
    setGlobalParam: paramEditor.setGlobalParam,
    persistGlobalParams: paramEditor.persistGlobalParams,
    publicationOf: paramEditor.publicationOf,
    retryParamPublication: paramEditor.retryParamPublication,
    enqueueRuleTask,
    reconcileRules,
    moduleVariables,
    ensureModuleVariables,
    setModuleVariablesScope,
    setModuleVariables,
    setModuleVariablesEnabled,
    saveModuleVariables,
    retryModuleVariablesPublication,
    ruleYaml,
    toggle,
    createModuleCapability,
    removeModuleCapability,
    retryModuleCapability,
    createModule,
    moduleActions,
    createTemplateRule: templateWriter.current,
    dirtySwitches,
  }
  return storeRef.current
}
