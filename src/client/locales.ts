import type { Translate } from '@deepseek-ai/dsh-client-ui-slots/client'
import { PARAMS_EN, PARAMS_ZH } from './locales-params.ts'
import { PROMPTS_EN, PROMPTS_ZH } from './locales-prompts.ts'
import { CARDS_EN, CARDS_ZH } from './locales-cards.ts'
import { TRIGGERS_EN, TRIGGERS_ZH } from './locales-triggers.ts'
import { RULES_EN, RULES_ZH } from './locales-rules.ts'
import { DIAGNOSTIC_EN, DIAGNOSTIC_ZH } from './locales-diagnostics.ts'
import { PROMPT_TOOL_NS } from '../shared/namespace.ts'

export { PROMPT_TOOL_NS }

const ZH_CORE = {
  'app.title': '提示词工具',
  'app.loading': '读取中',
  'sessionPanel.title': '提示词工具',
  'sessionPanel.source': '来源：{label}',
  'sessionPanel.openMain': '在主面板打开来源模块 {moduleId}',
  'choice.close': '关闭选项',
  'choice.search': '搜索选项',
  'choice.noMatch': '没有匹配的选项',
  'choice.empty': '未选择',

  'settings.saveRejected': '设置未保存，请检查当前权限或重新读取后重试。',

  'page.features.label': '主会话',
  'page.subagent.label': '子代理',

  'main.addToolTemplate': '添加工具模板…',
  'main.newBlankTool': '新建空白工具',
  'main.addToolTemplateButton': '模板',
  'main.newBlankToolButton': '新建',
  'configList.create': '新建',

  'modules.globalSwitch': '全局开关',
  'moduleOrder.unavailable': '排序服务不可用',
  'moduleOrder.readFailed': '读取排序失败：{reason}',
  'moduleOrder.saveFailed': '排序保存失败，调整已保留：{reason}',
  'moduleOrder.refreshFailed': '排序已保存，但配置刷新失败，请刷新后再编辑。',

  'moduleSwitcher.new': '新建模块',
  'capability.edit': '配置能力',
  'capability.catalog': '能力目录',
  'capability.preview.add': '新增',
  'capability.preview.update': '调整',
  'capability.preview.remove': '移除',
  'capability.total': '{count} 项变更',
  'capability.changes': '查看草稿变更',
  'capability.unsaved': '未保存',
  'capability.legacy': '已有模块声明',
  'capability.policy': '装配策略',
  'capability.ensure': '复用或补齐',
  'capability.inherit': '仅继承',
  'capability.override': '覆盖配置',
  'capability.disable': '禁用',
  'capability.remove': '移除 {name}',
  'capability.options': '能力参数',
  'capability.omitOptions': '此策略不接受参数。保存将移除该能力的参数。',
  'capability.tools': '目标工具',
  'capability.default': '使用默认值',
  'capability.status': '实际装配状态',
  'capability.noStatus': '尚无 Agent 的装配记录。',
  'capability.inactive': '模块当前已停用，保存配置不会启用模块。',
  'capability.saved': '已保存',
  'capability.conflict': '版本冲突',
  'capability.conflictHint': '草稿已保留。查看变更和磁盘版本。',
  'capability.disk': '磁盘版本',
  'capability.discard': '放弃',
  'capability.discardHint': '放弃草稿，使用磁盘版本。',
  'capability.rebase': '保存',
  'capability.rebaseHint': '保留草稿，点「保存配置」后写入磁盘。',
  'capability.mounted': '已挂载',
  'capability.inherited': '已继承',
  'capability.waiting': '等待依赖',
  'capability.conflicted': '配置冲突',
  'capability.unavailable': '不可用',
  'capability.disabled': '已禁用',
  'moduleSwitcher.export': '导出模块',
  'moduleSwitcher.export.aria': '导出模块：{name}',
  'moduleSwitcher.empty': '暂无模块；点击上方「新建模块」创建，或「导入模块」添加。',
  'moduleSwitcher.dialog.title': '新建模块',
  'moduleSwitcher.dialog.close': '关闭新建模块',
  'moduleSwitcher.dialog.noTemplates': '插件目录无内置模板。',
  'moduleSwitcher.custom.title': '新建空白模块',
  'moduleSwitcher.custom.detail': '默认模块 · 创建后保持关闭',
  'moduleSwitcher.name.title': '编辑模块名称',
  'moduleSwitcher.modelRuleConflict': '规则 {id} 占用了模型参数的规则 ID。即使停用该规则，对应的模型参数也不会生效。请修改规则 ID。',
  'moduleSwitcher.capabilities': '模块能力包括 {ids}。停用模块可一并关闭。',
  'moduleSwitcher.moreAria': '{name} 的更多操作',
  'moduleSwitcher.name.edit': '改名',
  'moduleSwitcher.name.saved': '模块名称已保存',
  'moduleSwitcher.name.close': '关闭名称编辑',
  'moduleSwitcher.name.label': '模块名称',
  'moduleSwitcher.name.required': '请输入模块名称。',
  'moduleSwitcher.name.cancel': '取消',
  'moduleSwitcher.name.readFailed': '读取模块名称失败',
  'moduleSwitcher.name.saveFailed': '保存模块名称失败',
  'moduleSwitcher.name.reload': '重新读取',
  'moduleSwitcher.template.hint': '新建到用户目录：{id}',
  'moduleSwitcher.card.blocked.hint': '模块缺少可用的本地清单或组合定义。请查看模块诊断，或重新导入完整定义。',
  'moduleSwitcher.enabled': '启用',
  'moduleSwitcher.duplicate.label': '复制模块',
  'moduleSwitcher.duplicate.aria': '复制模块：{name}',
  'moduleSwitcher.open.label': '打开模块文件夹',
  'moduleSwitcher.open.aria': '打开模块文件夹：{name}',
  'moduleSwitcher.delete.confirm': '确认删除',
  'moduleSwitcher.delete.cancel': '取消',
  'moduleSwitcher.delete.hint': '删除用户目录副本；内置模板仍可重新创建',
  'moduleSwitcher.delete.aria': '删除模块：{name}',
  'moduleSwitcher.notice.imported': '模块 {id} 已导入，打开卡片上的开关即可启用',
  'moduleSwitcher.notice.importFailed': '导入模块失败：{reason}',
  'moduleSwitcher.notice.deleted': '模块 {id} 已删除（可经「新建模块」从内置模板还原）',
  'moduleSwitcher.notice.deletedWithBackup': '模块 {id} 已删除；旧副本清理未完成，保留在 {path}（可能不完整，确认后可手动删除）',
  'moduleSwitcher.notice.deleteFailed': '删除模块失败：{reason}',
  'moduleSwitcher.notice.duplicated': '已复制为模块 {id}',
  'moduleSwitcher.notice.duplicateFailed': '复制模块失败：{reason}',
  'moduleSwitcher.notice.opened': '已打开模块文件夹：{path}',
  'moduleSwitcher.notice.openFailed': '打开模块文件夹失败：{reason}',
  'moduleSwitcher.notice.cloned': '已从内置模板新建模块 {id}',
  'moduleSwitcher.notice.refreshFailed': '模块操作已保存，但列表刷新失败；请重新打开工作台，不要重复操作。',
  'moduleSwitcher.notice.cloneFailed': '新建模块失败：{reason}',
  'moduleSwitcher.notice.enabled': '模块 {id} 已启用（参与运行时装配）',
  'moduleSwitcher.notice.disabled': '模块 {id} 已停用（退出运行时装配）',
  'moduleSwitcher.notice.enableFailed': '切换模块启用状态失败：{reason}',
} as const

export type PromptToolLocaleKey =
  | keyof typeof ZH_CORE
  | keyof typeof PARAMS_ZH
  | keyof typeof PROMPTS_ZH
  | keyof typeof CARDS_ZH
  | keyof typeof TRIGGERS_ZH
  | keyof typeof RULES_ZH
  | keyof typeof DIAGNOSTIC_ZH

const EN_CORE: Record<keyof typeof ZH_CORE, string> = {
  'app.title': 'Prompt Tool',
  'app.loading': 'Loading',
  'sessionPanel.title': 'Prompt Tool',
  'sessionPanel.source': 'Source: {label}',
  'sessionPanel.openMain': 'Open source module {moduleId} in the main panel',
  'choice.close': 'Close options',
  'choice.search': 'Search options',
  'choice.noMatch': 'No matching options',
  'choice.empty': 'No selection',

  'settings.saveRejected': 'Settings were not saved. Check your permissions or reload and retry.',

  'page.features.label': 'Main session',
  'page.subagent.label': 'Subagent',

  'main.addToolTemplate': 'Add tool template…',
  'main.newBlankTool': 'New blank tool',
  'main.addToolTemplateButton': 'Template',
  'main.newBlankToolButton': 'New',
  'configList.create': 'New',

  'modules.globalSwitch': 'Global switch',
  'moduleOrder.unavailable': 'The ordering service is unavailable',
  'moduleOrder.readFailed': 'Unable to read order: {reason}',
  'moduleOrder.saveFailed': 'Unable to save order. Your changes are retained: {reason}',
  'moduleOrder.refreshFailed': 'Order saved, but reloading the configurations failed. Refresh before editing.',

  'moduleSwitcher.new': 'New module',
  'capability.edit': 'Configure capabilities',
  'capability.catalog': 'Capability catalog',
  'capability.preview.add': 'Added',
  'capability.preview.update': 'Changed',
  'capability.preview.remove': 'Removed',
  'capability.total': 'Changes ({count})',
  'capability.changes': 'View draft changes',
  'capability.unsaved': 'Unsaved',
  'capability.legacy': 'Existing module declarations',
  'capability.policy': 'Assembly policy',
  'capability.ensure': 'Reuse or add',
  'capability.inherit': 'Inherit only',
  'capability.override': 'Override settings',
  'capability.disable': 'Disable',
  'capability.remove': 'Remove {name}',
  'capability.options': 'Capability settings',
  'capability.omitOptions': 'This policy takes no settings. Saving will remove the settings for this capability.',
  'capability.tools': 'Target tools',
  'capability.default': 'Use default',
  'capability.status': 'Actual assembly status',
  'capability.noStatus': 'No agent has reported its status.',
  'capability.inactive': 'This module is disabled. Saving settings will leave it disabled.',
  'capability.saved': 'Saved',
  'capability.conflict': 'Version conflict',
  'capability.conflictHint': 'Your draft is safe. Review changes and the version on disk.',
  'capability.disk': 'Disk version',
  'capability.discard': 'Discard',
  'capability.discardHint': 'Discard the draft and reload from disk.',
  'capability.rebase': 'Save',
  'capability.rebaseHint': 'Keep the draft. Choose “Save configurations” to write it to disk.',
  'capability.mounted': 'Mounted',
  'capability.inherited': 'Inherited',
  'capability.waiting': 'Waiting',
  'capability.conflicted': 'Conflict',
  'capability.unavailable': 'Unavailable',
  'capability.disabled': 'Disabled',
  'moduleSwitcher.export': 'Export module',
  'moduleSwitcher.export.aria': 'Export module: {name}',
  'moduleSwitcher.empty': 'No modules yet; create one with "New module" above, or add one with "Import module".',
  'moduleSwitcher.dialog.title': 'New module',
  'moduleSwitcher.dialog.close': 'Close new module dialog',
  'moduleSwitcher.dialog.noTemplates': 'The plugin directory has no built-in templates.',
  'moduleSwitcher.custom.title': 'New blank module',
  'moduleSwitcher.custom.detail': 'Default module · stays disabled after creation',
  'moduleSwitcher.name.title': 'Edit module name',
  'moduleSwitcher.modelRuleConflict': 'Rule {id} overrides the corresponding model settings even when disabled. Rename the rule ID to apply those settings.',
  'moduleSwitcher.capabilities': 'Module capabilities include {ids}. Disable the module to turn them off together.',
  'moduleSwitcher.moreAria': 'More actions for {name}',
  'moduleSwitcher.name.edit': 'Rename',
  'moduleSwitcher.name.saved': 'Module name saved',
  'moduleSwitcher.name.close': 'Close name editor',
  'moduleSwitcher.name.label': 'Module name',
  'moduleSwitcher.name.required': 'Enter a module name.',
  'moduleSwitcher.name.cancel': 'Cancel',
  'moduleSwitcher.name.readFailed': 'Failed to read module name',
  'moduleSwitcher.name.saveFailed': 'Failed to save module name',
  'moduleSwitcher.name.reload': 'Reload',
  'moduleSwitcher.template.hint': 'Create in the user directory: {id}',
  'moduleSwitcher.card.blocked.hint': 'The module has no usable local manifest or composition. Check the module diagnostics or import a complete definition.',
  'moduleSwitcher.enabled': 'Enabled',
  'moduleSwitcher.duplicate.label': 'Duplicate module',
  'moduleSwitcher.duplicate.aria': 'Duplicate module: {name}',
  'moduleSwitcher.open.label': 'Open module folder',
  'moduleSwitcher.open.aria': 'Open module folder: {name}',
  'moduleSwitcher.delete.confirm': 'Confirm delete',
  'moduleSwitcher.delete.cancel': 'Cancel',
  'moduleSwitcher.delete.hint': 'Delete the user-directory copy; the built-in template can still recreate it',
  'moduleSwitcher.delete.aria': 'Delete module: {name}',
  'moduleSwitcher.notice.imported': 'Module {id} imported; turn on its card switch to enable it',
  'moduleSwitcher.notice.importFailed': 'Failed to import the module: {reason}',
  'moduleSwitcher.notice.deleted': 'Module {id} deleted (restore it from a built-in template with "New module")',
  'moduleSwitcher.notice.deletedWithBackup': 'Module {id} deleted; the old copy at {path} was not fully cleaned up (it may be incomplete; remove it manually once verified)',
  'moduleSwitcher.notice.deleteFailed': 'Failed to delete the module: {reason}',
  'moduleSwitcher.notice.duplicated': 'Duplicated as module {id}',
  'moduleSwitcher.notice.duplicateFailed': 'Failed to duplicate the module: {reason}',
  'moduleSwitcher.notice.opened': 'Opened module folder: {path}',
  'moduleSwitcher.notice.openFailed': 'Failed to open the module folder: {reason}',
  'moduleSwitcher.notice.cloned': 'Created module {id} from a built-in template',
  'moduleSwitcher.notice.refreshFailed': 'The module change is saved, but the list could not refresh. Reopen the workspace; do not repeat the operation.',
  'moduleSwitcher.notice.cloneFailed': 'Failed to create the module: {reason}',
  'moduleSwitcher.notice.enabled': 'Module {id} enabled (takes part in runtime assembly)',
  'moduleSwitcher.notice.disabled': 'Module {id} disabled (leaves runtime assembly)',
  'moduleSwitcher.notice.enableFailed': 'Failed to toggle the module enable state: {reason}',
}

const ZH: Record<PromptToolLocaleKey, string> = { ...ZH_CORE, ...PARAMS_ZH, ...PROMPTS_ZH, ...CARDS_ZH, ...TRIGGERS_ZH, ...RULES_ZH, ...DIAGNOSTIC_ZH }
const EN: Record<PromptToolLocaleKey, string> = { ...EN_CORE, ...PARAMS_EN, ...PROMPTS_EN, ...CARDS_EN, ...TRIGGERS_EN, ...RULES_EN, ...DIAGNOSTIC_EN }

interface PromptToolLocaleRegistry {
  register(
    ns: typeof PROMPT_TOOL_NS,
    dicts: { zh: Record<PromptToolLocaleKey, string>; en: Record<PromptToolLocaleKey, string> },
  ): () => void
}

export type PromptToolTranslate = Translate<PromptToolLocaleKey>

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'prompt-tool': PromptToolLocaleKey
  }
}

const PROMPT_TOOL_DICTS: { zh: Record<PromptToolLocaleKey, string>; en: Record<PromptToolLocaleKey, string> } = {
  zh: ZH,
  en: EN,
}

export function registerPromptToolLocale(locale: PromptToolLocaleRegistry): () => void {
  return locale.register(PROMPT_TOOL_NS, PROMPT_TOOL_DICTS)
}
