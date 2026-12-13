import type { ModuleFacts } from '../../shared/capabilities/module-configuration.ts'
import type { ModuleSummary } from '../../shared/bridge-contract.ts'
import type { ModuleVariableScope } from '../../shared/module-variables.ts'
import { isModuleId } from '../../shared/module-ids.ts'
import type { Fields } from './prompt-tool-fields.ts'

export const MODULE_PENDING_MESSAGE = '模块数据尚未加载完成，本次修改未保存；请稍后重试或重新打开工作台'
export const NO_SUBJECT_MESSAGE = '当前没有可编辑的模块主语，本次修改未保存'

type SubjectFields = Pick<Fields, 'modulesEnabled'> & { moduleFacts?: ModuleFacts }

export const canEditSubject = (fields: SubjectFields): boolean =>
  fields.modulesEnabled === true && fields.moduleFacts?.editable === true

export const subjectDraftKey = (moduleId: string | undefined, scope: ModuleVariableScope): string | undefined =>
  moduleId === undefined ? undefined : `${moduleId}:${scope}`

export const paramDraftKey = (owner: string, param: string): string => `${owner}:param:${param}`

export const ownsParamDraftKey = (key: string, owner: string): boolean => key.startsWith(paramDraftKey(owner, ''))

export const moduleFactsOf = (modules: readonly ModuleSummary[] | undefined, moduleId: string): ModuleFacts | undefined =>
  modules?.find((module) => module.id === moduleId)?.facts

export const moduleDeclares = (
  modules: readonly ModuleSummary[] | undefined,
  moduleId: string,
  ...sections: readonly string[]
): boolean | undefined => {
  const declares = modules?.find((module) => module.id === moduleId)?.declares
  return declares === undefined ? undefined : sections.some((section) => declares.includes(section))
}

export const canEditModule = (
  fields: Pick<Fields, 'modulesEnabled'>,
  modules: readonly ModuleSummary[] | undefined,
  moduleId: string,
): boolean => canEditSubject({ modulesEnabled: fields.modulesEnabled, moduleFacts: moduleFactsOf(modules, moduleId) })

const isWritableTargetModule = (module: ModuleSummary): boolean =>
  isModuleId(module.id) && module.user === true && module.renderable !== false && module.broken === undefined
  && module.facts?.editable === true

export const writableModuleTargets = (modules: readonly ModuleSummary[] | undefined): ModuleSummary[] =>
  (modules ?? []).filter(isWritableTargetModule)

export const isWritableTarget = (modules: readonly ModuleSummary[] | undefined, moduleId: string): boolean =>
  (modules ?? []).some((module) => module.id === moduleId && isWritableTargetModule(module))

export const BLANK_MODULE_TEMPLATE = 'blank'
