import { ZipReader, ZipWriter, Uint8ArrayReader, Uint8ArrayWriter } from '@zip.js/zip.js'
import type { PackageFile } from './import-source.ts'
import { MAX_ASSET_BYTES, MAX_ASSET_FILES } from '../shared/asset-transfer.ts'
import { assertSafeRelativePath } from './asset-path.ts'
export { MAX_ASSET_BYTES, MAX_ASSET_FILES } from '../shared/asset-transfer.ts'

export async function unpackZip(bytes: Uint8Array): Promise<PackageFile[]> {
  if (bytes.length > MAX_ASSET_BYTES) throw new Error('ZIP 超过 64 MiB 上限')
  const reader = new ZipReader(new Uint8ArrayReader(bytes), { useWebWorkers: false })
  const files: PackageFile[] = []
  const seen = new Set<string>()
  let total = 0
  let entries = 0
  try {
    for await (const entry of reader.getEntriesGenerator()) {
      if (++entries > MAX_ASSET_FILES) throw new Error('ZIP 文件数超过上限')
      const path = assertSafeRelativePath(entry.filename.replace(/\/$/, ''))
      const key = path.normalize('NFC').toLowerCase()
      if (seen.has(key)) throw new Error(`ZIP 路径重复：${path}`)
      seen.add(key)
      const fileType = (entry.externalFileAttributes >>> 16) & 0xf000
      if (entry.encrypted || entry.symlink || ![0, 0x8000, 0x4000].includes(fileType)) throw new Error(`ZIP 不允许加密项、链接或特殊文件：${path}`)
      if (entry.directory) continue
      if (entry.uncompressedSize > MAX_ASSET_BYTES || total + entry.uncompressedSize > MAX_ASSET_BYTES) throw new Error('ZIP 解压大小超过 64 MiB')
      const content = Buffer.alloc(entry.uncompressedSize)
      let size = 0
      await entry.getData(new WritableStream<Uint8Array>({
        write(chunk) {
          total += chunk.length
          if (total > MAX_ASSET_BYTES) throw new Error('ZIP 实际解压大小超过 64 MiB')
          if (size + chunk.length > content.length) throw new Error(`ZIP 长度不符：${path}`)
          content.set(chunk, size)
          size += chunk.length
        },
      }), { checkSignature: true })
      if (size !== entry.uncompressedSize) throw new Error(`ZIP 长度不符：${path}`)
      files.push({ path, bytes: content })
    }
  } finally { await reader.close() }
  if (files.length === 0) throw new Error('ZIP 没有可导入文件')
  return files
}

export async function packZip(files: Array<{ path: string; bytes: Uint8Array }>): Promise<Uint8Array> {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false })
  for (const file of files) await writer.add(assertSafeRelativePath(file.path), new Uint8ArrayReader(file.bytes))
  return writer.close()
}
