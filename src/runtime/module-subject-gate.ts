import { basename } from 'node:path'
import type { BridgeEndpointKey } from '../shared/bridge-contract.ts'
import {
  BRIDGE_SUBJECT_POLICY,
  MODULE_NOT_DECLARED,
  MODULE_SUBJECT_CONFLICT,
} from '../shared/bridge-contract.ts'
import type { BridgeTransaction } from './bridge-transaction.ts'
import { ModuleLayerSettingsError } from '../host/module-layer-settings.ts'
import { isEditableModuleDir } from '../host/module-dirs.ts'
import { readNamedModuleMeta } from '../host/module-slices.ts'
import { ModuleWriteError } from '../host/module-write.ts'

type GateWrite = (status: number, body: unknown) => void

const DECLARED_SECTIONS: Partial<Record<BridgeEndpointKey, readonly string[]>> = {
  customTools: ['customTools'],
  moduleVariables: ['variables', 'variablesEnabled', 'variableGroup'],
  paramOverrides: ['params', 'layerSettings', 'modules', 'capabilities', 'moduleConfigs'],
  rules: ['rules'],
  moduleCapability: ['modules', 'capabilities', 'resourceRefs'],
}

export function writeLayerSettingsError(write: GateWrite, error: unknown): boolean {
  if (error instanceof ModuleWriteError) {
    write(error.status, { ok: false, code: error.code, message: error.message })
    return true
  }
  if (!(error instanceof ModuleLayerSettingsError)) return false
  write(400, { ok: false, code: error.code, message: error.message })
  return true
}

function guardEditableModuleDir(dir: string, write: GateWrite): boolean {
  if (dir.length === 0) return true
  if (isEditableModuleDir(dir)) return true
  write(403, { ok: false, code: 'module-readonly', message: 'system preset 只读，请先复制为用户模块' })
  return false
}

function guardModuleDefinition(dir: string, declaration: BridgeEndpointKey | undefined, write: GateWrite): boolean {
  try {
    const { declaredKeys, settings } = readNamedModuleMeta(dir)
    const sections = declaration && DECLARED_SECTIONS[declaration]
    if (!sections || sections.some(section => declaredKeys.includes(section))) return true
    write(400, {
      ok: false, code: MODULE_NOT_DECLARED, message: `该模块未声明 ${sections.join(' 或 ')}，请先在模块定义里声明`,
      settingsRevision: declaration === 'moduleVariables' ? settings?.revision : undefined,
    })
    return false
  } catch (error) {
    if (writeLayerSettingsError(write, error)) return false
    throw error
  }
}

export interface GateHandle {
  directory(): string
  inspect(): string | undefined
  authorize(): string | undefined
}

export function gateFor(tx: BridgeTransaction, key: BridgeEndpointKey, moduleId: string | undefined,
  moduleDirectory?: (moduleId?: string) => string): GateHandle {
  const directory = () => moduleDirectory?.(moduleId) ?? ''
  function resolve(write: boolean): string | undefined {
    const dir = directory()
    if ((BRIDGE_SUBJECT_POLICY[key] === 'required' && (!moduleId || !dir)) || (key === 'paramOverrides' && moduleId && !dir)) {
      tx.write(400, { ok: false, code: 'module-dir-unavailable', message: '该模块目录不可用' })
      return undefined
    }
    if (write && !guardEditableModuleDir(dir, tx.write)) return undefined
    const checkDeclaration = key === 'paramOverrides' ? tx.record.overrides === undefined
      : !write && !(key === 'moduleVariables' && tx.record.scope === 'global')
    if (dir && key !== 'moduleDelete' && !guardModuleDefinition(dir, checkDeclaration ? key : undefined, tx.write)) return undefined
    if (dir && moduleId && basename(dir) !== moduleId) {
      tx.write(400, { ok: false, code: MODULE_SUBJECT_CONFLICT, message: '模块 ID 与目标目录不一致' })
      return undefined
    }
    return dir
  }

  return { directory, inspect: () => resolve(false), authorize: () => resolve(true) }
}
