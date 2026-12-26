import type { ModuleFacts } from '../../shared/capabilities/module-configuration.ts'
import type { ModuleSummary } from '../../shared/bridge-contract.ts'
import { isWorkbenchModuleId } from '../../shared/module-ids.ts'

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
  modules: readonly ModuleSummary[] | undefined,
  moduleId: string,
): boolean => moduleFactsOf(modules, moduleId)?.editable === true

const isWritableTargetModule = (module: ModuleSummary): boolean =>
  isWorkbenchModuleId(module.id) && module.user === true && module.renderable !== false && module.broken === undefined
  && module.facts?.editable === true

export const writableModuleTargets = (modules: readonly ModuleSummary[] | undefined): ModuleSummary[] =>
  (modules ?? []).filter(isWritableTargetModule)

export const isWritableTarget = (modules: readonly ModuleSummary[] | undefined, moduleId: string): boolean =>
  (modules ?? []).some((module) => module.id === moduleId && isWritableTargetModule(module))

export const BLANK_MODULE_TEMPLATE = 'blank'
