import { basename } from 'node:path'
import type { BridgeEndpointKey } from '../shared/bridge-contract.ts'
import {
  BRIDGE_SUBJECT_POLICY,
  MODULE_IDENTITY_INVALID,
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
  moduleCapability: ['modules', 'capabilities'],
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

function guardModuleIdentity(tx: BridgeTransaction, dir: string, declared: string | undefined): boolean {
  const expected = tx.record.expectedModuleId
  if (expected !== undefined && (typeof expected !== 'string' || expected.length === 0 || expected.length > 256)) {
    tx.write(400, { ok: false, code: MODULE_IDENTITY_INVALID, message: 'expectedModuleId 必须是非空模块 ID' })
    return false
  }
  if (declared !== undefined && typeof expected === 'string' && expected !== declared) {
    tx.write(400, {
      ok: false,
      code: MODULE_SUBJECT_CONFLICT,
      message: `载荷主语与请求头声明不一致：请求头声明「${declared}」，载荷声明「${expected}」`,
    })
    return false
  }
  if (typeof expected === 'string' && expected !== basename(dir)) {
    tx.write(409, { ok: false, code: 'module-changed', message: '目标模块已切换；旧草稿未写入，请重新读取后保存' })
    return false
  }
  return true
}

export interface GateHandle {
  inspect(): string | undefined
  authorize(): string | undefined
}

export function gateFor(tx: BridgeTransaction, key: BridgeEndpointKey, declared?: string): GateHandle {
  function resolve(write: boolean): string | undefined {
    const dir = tx.editDir()
    if (!dir && (BRIDGE_SUBJECT_POLICY[key] === 'required' || (key === 'paramOverrides' && declared !== undefined))) {
      tx.write(400, { ok: false, code: 'module-dir-unavailable', message: '该模块目录不可用' })
      return undefined
    }
    if (write && !guardEditableModuleDir(dir, tx.write)) return undefined
    const checkDeclaration = key === 'paramOverrides' ? tx.record.overrides === undefined
      : !write && !(key === 'moduleVariables' && tx.record.scope === 'global')
    if (dir && key !== 'moduleDelete' && !guardModuleDefinition(dir, checkDeclaration ? key : undefined, tx.write)) return undefined
    if (!guardModuleIdentity(tx, dir, declared)) return undefined
    return dir
  }

  return { inspect: () => resolve(false), authorize: () => resolve(true) }
}
