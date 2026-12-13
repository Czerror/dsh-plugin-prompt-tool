import { basename } from 'node:path'
import type { BridgeEndpointKey } from '../shared/bridge-contract.ts'
import {
  BRIDGE_SUBJECT_POLICY,
  EDIT_TARGET_HEADER,
  MODULE_IDENTITY_INVALID,
  MODULE_NOT_DECLARED,
  MODULE_SUBJECT_CONFLICT,
  readSubjectHeader,
} from '../shared/bridge-contract.ts'
import type { BridgeTransaction } from './bridge-transaction.ts'
import { ModuleLayerSettingsError } from '../host/module-layer-settings.ts'
import { isEditableModuleDir } from '../host/module-dirs.ts'
import { assertModuleDefinitionFormat, readModuleDeclaredKeys } from '../host/module-slices.ts'
import { ModuleWriteError } from '../host/module-write.ts'

type GateWrite = (status: number, body: unknown) => void

const DECLARED_SECTIONS: Partial<Record<BridgeEndpointKey, readonly string[]>> = {
  customTools: ['customTools'],
  moduleVariables: ['variables', 'variablesEnabled'],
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

function guardModuleFormat(dir: string, write: GateWrite): boolean {
  if (dir.length === 0) return true
  try { assertModuleDefinitionFormat(dir) } catch (error) {
    if (writeLayerSettingsError(write, error)) return false
  }
  return true
}

function guardModuleDeclaration(dir: string, sections: readonly string[] | undefined, write: GateWrite): boolean {
  if (sections === undefined || sections.length === 0) return true
  const declared = readModuleDeclaredKeys(dir)
  if (sections.some(section => declared.has(section))) return true
  write(400, { ok: false, code: MODULE_NOT_DECLARED, message: `该模块未声明 ${sections.join(' 或 ')}，请先在模块定义里声明` })
  return false
}

function guardModuleIdentity(tx: BridgeTransaction, dir: string): boolean {
  const expected = tx.record.expectedModuleId
  if (expected !== undefined && (typeof expected !== 'string' || expected.length === 0 || expected.length > 256)) {
    tx.write(400, { ok: false, code: MODULE_IDENTITY_INVALID, message: 'expectedModuleId 必须是非空模块 ID' })
    return false
  }
  const declared = readSubjectHeader(tx.req.headers[EDIT_TARGET_HEADER])
  if (declared.state === 'ok' && typeof expected === 'string' && expected !== declared.id) {
    tx.write(400, {
      ok: false,
      code: MODULE_SUBJECT_CONFLICT,
      message: `载荷主语与请求头声明不一致：请求头声明「${declared.id}」，载荷声明「${expected}」`,
    })
    return false
  }
  if (tx.editDir() !== dir || (typeof expected === 'string' && expected !== basename(dir))) {
    tx.write(409, { ok: false, code: 'module-changed', message: '目标模块已切换；旧草稿未写入，请重新读取后保存' })
    return false
  }
  return true
}

const GATE_POLICY: Partial<Record<BridgeEndpointKey, { format?: false }>> = {
  mutate: { format: false },
  moduleDelete: { format: false },
}

export interface GateHandle {
  inspect(write?: boolean, extra?: { declaration?: string | false }): string | undefined
  authorize(): string | undefined
}

export function gateFor(tx: BridgeTransaction, key: BridgeEndpointKey): GateHandle {
  return {
    inspect: (write, extra) => subjectGate(tx, key, {
      ...(write === undefined ? {} : { write }),
      ...GATE_POLICY[key],
      ...(extra?.declaration === undefined ? {} : { declaration: extra.declaration }),
    }),
    authorize: () => subjectGate(tx, key, { write: true }),
  }
}

function subjectGate(
  tx: BridgeTransaction,
  key: BridgeEndpointKey,
  needs: { write?: boolean; format?: boolean; declaration?: string | false } = {},
): string | undefined {
  const dir = tx.editDir()
  if (BRIDGE_SUBJECT_POLICY[key] === 'required' && dir.length === 0) {
    tx.write(400, { ok: false, code: 'module-dir-unavailable', message: '该模块目录不可用' })
    return undefined
  }
  if (needs.write === true && !guardEditableModuleDir(dir, tx.write)) return undefined
  if ((needs.format ?? true) && !guardModuleFormat(dir, tx.write)) return undefined
  const sections = needs.declaration === false ? undefined
    : needs.declaration === undefined ? DECLARED_SECTIONS[key] : [needs.declaration]
  if (needs.write !== true && dir.length !== 0 && !guardModuleDeclaration(dir, sections, tx.write)) return undefined
  if (!guardModuleIdentity(tx, dir)) return undefined
  return dir
}
