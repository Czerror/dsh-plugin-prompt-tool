import type { BridgeHandlers } from '../bridge-routes.ts'
import { failureReason, record as isRecord } from '../../host/module-write.ts'
import type { IncomingMessage } from 'node:http'
import { userModulesDir } from '../../host/module-dirs.ts'
import { assertModuleId } from '../../host/module-install.ts'
import { exportModulePackage, installModulePackage, previewModuleSource } from '../../host/module-package.ts'
import { SHA256_HEX_RE } from '../bridge-request-shape.ts'
import type { BridgeRuntime } from '../bridge-runtime.ts'
import type { AssetFile, AssetImportRequest, ImportKind, ModuleExportRequest } from '../../shared/asset-transfer.ts'
import { isWorkbenchModuleId, MAX_MODULE_ID_LENGTH } from '../../shared/module-ids.ts'

const MAX_ORDER_CHARACTER_ID_LENGTH = 128

interface ImportRequestParams extends AssetImportRequest {
  preview: boolean
  expectedSourceDigest?: string
  expectedPreviewRevision?: string
  promptOrderCharacterId?: string
}

function readImportRequestParams(record: Record<string, unknown>):
  | { ok: true; params: ImportRequestParams }
  | { ok: false; message: string } {
  if ((record.files === undefined) === (record.sourceId === undefined)) return { ok: false, message: 'files 与 sourceId 必须且只能提供一个' }
  if (record.sourceId !== undefined && (typeof record.sourceId !== 'string' || !/^[0-9a-f-]{36}$/i.test(record.sourceId))) return { ok: false, message: 'sourceId 必须是有效上传来源标识' }
  if (record.overwrite !== undefined && typeof record.overwrite !== 'boolean') return { ok: false, message: 'overwrite 必须是布尔值' }
  if (record.targetId !== undefined && !isWorkbenchModuleId(record.targetId)) return { ok: false, message: `targetId 必须是合法小写模块 ID（最多 ${MAX_MODULE_ID_LENGTH} 字符）` }
  if (record.targetName !== undefined && (typeof record.targetName !== 'string' || record.targetName.trim().length === 0 || record.targetName.length > 256)) return { ok: false, message: 'targetName 必须是 1–256 字符的非空字符串' }
  const kinds: ImportKind[] = ['native-preset', 'native-character', 'st-preset', 'st-character', 'world-book']
  if (record.sourceKind !== undefined && !kinds.includes(record.sourceKind as ImportKind)) return { ok: false, message: 'sourceKind 不是支持的内容类型' }
  const preview = record.preview
  if (preview !== undefined && typeof preview !== 'boolean') {
    return { ok: false, message: 'preview 必须是布尔值（省略或 false = 提交，true = 只读预览）' }
  }
  const digest = record.expectedSourceDigest
  if (digest !== undefined && (typeof digest !== 'string' || !SHA256_HEX_RE.test(digest))) {
    return { ok: false, message: 'expectedSourceDigest 必须是 SHA-256 十六进制摘要' }
  }
  const characterId = record.promptOrderCharacterId
  if (characterId !== undefined
    && (typeof characterId !== 'string' || characterId.length === 0 || characterId.length > MAX_ORDER_CHARACTER_ID_LENGTH)) {
    return { ok: false, message: `promptOrderCharacterId 必须是 1–${MAX_ORDER_CHARACTER_ID_LENGTH} 字符的非空字符串` }
  }
  const revision = record.expectedPreviewRevision
  if (revision !== undefined && (typeof revision !== 'string' || !SHA256_HEX_RE.test(revision))) {
    return { ok: false, message: 'expectedPreviewRevision 必须是 SHA-256 十六进制摘要' }
  }
  return {
    ok: true,
    params: {
      preview: preview === true,
      ...(record.sourceId === undefined ? {} : { sourceId: record.sourceId as string }),
      ...(record.targetId === undefined ? {} : { targetId: record.targetId as string }),
      ...(record.targetName === undefined ? {} : { targetName: record.targetName as string }),
      ...(record.overwrite === undefined ? {} : { overwrite: record.overwrite as boolean }),
      ...(record.sourceKind === undefined ? {} : { sourceKind: record.sourceKind as ImportKind }),
      ...(digest === undefined ? {} : { expectedSourceDigest: digest as string }),
      ...(revision === undefined ? {} : { expectedPreviewRevision: revision as string }),
      ...(characterId === undefined ? {} : { promptOrderCharacterId: characterId as string }),
    },
  }
}

function readBridgeFiles(files: unknown): AssetFile[] {
  if (!Array.isArray(files) || files.length === 0) throw new Error('files 必须是非空数组')
  const entries: AssetFile[] = []
  for (const entry of files) {
    if (!isRecord(entry) || typeof entry.path !== 'string' || typeof entry.content !== 'string'
      || (entry.encoding !== undefined && entry.encoding !== 'utf8' && entry.encoding !== 'base64')
      || Object.keys(entry).some((key) => !['path', 'content', 'encoding'].includes(key))) throw new Error('files 条目必须包含字符串 path/content 及合法 encoding')
    entries.push({ path: entry.path, content: entry.content, ...(entry.encoding === undefined ? {} : { encoding: entry.encoding }) })
  }
  return entries
}

function uploadFileName(req: IncomingMessage): string {
  const value = req.headers['x-file-name']
  const raw = Array.isArray(value) ? value[0] : value
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 1024) throw new Error('缺少合法 X-File-Name 上传文件名')
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new Error('上传文件名编码无效')
  }
}

type TransferRuntime = Pick<BridgeRuntime,
  'deps' | 'assetSources' | 'finishModuleChange' | 'schedulePublication'>

export function transferRoutes(runtime: TransferRuntime) {
  return {
    assetUpload: async (tx) => {
      try {
        const value = await runtime.assetSources.upload(uploadFileName(tx.req), tx.req)
        tx.write(200, { ok: true, value })
      } catch (error) {
        const message = failureReason(error)
        tx.write(message.includes('64 MiB') ? 413 : 400, { ok: false, code: 'asset-upload-rejected', message })
      }
    },
    assetRelease: async (tx) => {
      const record = tx.record
      if (typeof record.sourceId !== 'string' || !/^[0-9a-f-]{36}$/i.test(record.sourceId)) {
        tx.write(400, { ok: false, code: 'asset-release-rejected', message: 'sourceId 必须是有效上传来源标识' })
        return
      }
      try { tx.write(200, { ok: true, value: { released: runtime.assetSources.release(record.sourceId) } }) }
      catch (error) { tx.write(400, { ok: false, code: 'asset-release-rejected', message: failureReason(error) }) }
    },
    importModulePackage: async (tx) => {
      const record = tx.record
      if (record.refreshOnly === true) {
        const targetId = typeof record.targetId === 'string' ? record.targetId : ''
        if (targetId.length === 0 || Object.keys(record).some(key => key !== 'targetId' && key !== 'refreshOnly')) {
          tx.write(400, { ok: false, code: 'module-package-invalid', message: 'refreshOnly 只接受已安装模块 id' })
          return
        }
        try { assertModuleId(targetId) } catch (error) {
          tx.write(400, { ok: false, code: 'module-package-invalid', message: failureReason(error) })
          return
        }
        const publication = await runtime.finishModuleChange(() => runtime.deps.moduleInstalled?.(targetId))
        tx.write(200, { ok: true, value: { id: targetId, ...publication } })
        return
      }
      const request = readImportRequestParams(record)
      if (!request.ok) {
        tx.write(400, { ok: false, code: 'module-package-invalid', message: request.message })
        return
      }
      try {
        const source = request.params.sourceId === undefined ? readBridgeFiles(record.files) : runtime.assetSources.read(request.params.sourceId)
        const preview = await previewModuleSource(userModulesDir(), source, request.params)
        if (!('prepared' in preview)) {
          if (!request.params.preview) throw new Error('请先选择内容类型或提示顺序组并重新预览')
          tx.write(200, { ok: true, value: { preview: true, ...preview } })
          return
        }
        const { prepared, summary, sourceDigest, previewRevision } = preview
        if (request.params.preview) {
          tx.write(200, { ok: true, value: { preview: true, state: 'ready', summary, sourceDigest, previewRevision, ...(prepared.report === undefined ? {} : { report: prepared.report }) } })
          return
        }
        const installed = await installModulePackage(userModulesDir(), preview, request.params)
        const publication = await runtime.schedulePublication(installed.id, 'installed')
        tx.write(200, { ok: true, value: { ...installed, sourceDigest, ...(prepared.report === undefined ? {} : { report: prepared.report }), ...publication } })
      } catch (error) {
        const code = typeof (error as { code?: unknown }).code === 'string' ? String((error as { code: string }).code) : 'module-package-invalid'
        tx.write(code === 'module-preview-stale' ? 409 : 400, { ok: false, code, message: failureReason(error) })
      }
    },
    exportModule: async (tx) => {
      const record = tx.record
      try {
        assertModuleId(record.id)
        if (record.id.length > MAX_MODULE_ID_LENGTH) throw new Error('模块 ID 过长')
        if (record.mode !== undefined && record.mode !== 'definition' && record.mode !== 'zip') throw new Error('mode 必须是 definition 或 zip')
        if (record.preview !== undefined && typeof record.preview !== 'boolean') throw new Error('preview 必须是布尔值')
        if (record.expectedRevision !== undefined && (typeof record.expectedRevision !== 'string' || !SHA256_HEX_RE.test(record.expectedRevision))) throw new Error('expectedRevision 必须是 SHA-256 摘要')
        if (record.memoryChoices !== undefined && (!isRecord(record.memoryChoices) || Object.keys(record.memoryChoices).length > 2048
          || Object.entries(record.memoryChoices).some(([key, value]) => key.length === 0 || key.length > 256 || (value !== 'include' && value !== 'exclude')))) throw new Error('memoryChoices 必须包含合法条目 ID 和 include/exclude 选择')
        const value = await exportModulePackage(userModulesDir(), record as unknown as ModuleExportRequest)
        tx.write(200, { ok: true, value })
      } catch (error) {
        const message = failureReason(error)
        const code = typeof (error as { code?: unknown }).code === 'string' ? String((error as { code: string }).code) : 'module-export-failed'
        tx.write(code.includes('stale') ? 409 : 400, { ok: false, code, message })
      }
    },
  } satisfies BridgeHandlers
}
