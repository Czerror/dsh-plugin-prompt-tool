import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { Document, parseDocument, YAMLMap } from 'yaml'
import { compileRulePlan } from '../engine/rule-spec.ts'
import { assertCanonicalRuleSource } from './module-slices.ts'
import { ruleInjections } from './rule-content.ts'
import { MODULE_DEFINITION_FILE } from './paths.ts'
import type { AssetFile, ImportChoices, ImportKind } from '../shared/asset-transfer.ts'
import { MAX_ASSET_BYTES, MAX_ASSET_FILES } from '../shared/asset-transfer.ts'
import { assertSafeRelativePath } from './asset-path.ts'
import { failureReason, record as isRecord } from './module-write.ts'
import type { StConversionReport } from '../shared/bridge-contract.ts'
import type { ModuleSpec } from './module-spec.ts'
import { readModuleLayerSettings } from './module-layer-settings.ts'
import { assertModuleId } from './module-install.ts'
import { assertSafeConfigId } from './prompt-configs.ts'
import { decodePngCharacterCard, isPngBuffer } from './character-png.ts'
import { convertStToModuleWithReport, mergeStConversionReports, mergeStModulesWithReport, stOrderSelectionState, stModuleId } from './sillytavern.ts'
import type { StOrderGroupSummary } from './sillytavern.ts'

export interface PackageFile {
  path: string
  bytes: Buffer
}

export function decodeAssetFile(file: AssetFile): Buffer {
  if (typeof file.content !== 'string') throw new Error(`${file.path}: 文件内容必须是字符串`)
  if (file.encoding === undefined && /\.(png|jpe?g|gif|webp|zip|ico|pdf|woff2?|bin)$/i.test(file.path)) throw new Error(`${file.path}: 二进制文件缺少编码标记，请刷新页面后重新选择文件`)
  if (file.encoding !== undefined && file.encoding !== 'utf8' && file.encoding !== 'base64') throw new Error(`${file.path}: 未知文件编码`)
  if (file.content.length > MAX_ASSET_BYTES * 4 / 3 + 4) throw new Error(`${file.path}: 文件大小超限`)
  if (file.encoding === 'base64' && (file.content.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.content))) throw new Error(`${file.path}: 非法 base64`)
  const bytes = Buffer.from(file.content, file.encoding === 'base64' ? 'base64' : 'utf8')
  if (bytes.length > MAX_ASSET_BYTES) throw new Error(`${file.path}: 文件大小超限`)
  return bytes
}

export function assertAssetFiles<T extends { path: string }>(files: T[], byteLength: (file: T) => number): void {
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_ASSET_FILES) throw new Error('导入文件数量为空或超限')
  const seen = new Set<string>()
  let total = 0
  for (const file of files) {
    if (!isRecord(file) || typeof file.path !== 'string') throw new Error('文件路径必须是字符串')
    const path = file.path
    assertSafeRelativePath(path)
    const key = path.normalize('NFC').toLowerCase()
    if (seen.has(key)) throw new Error(`文件路径重复或大小写冲突：${file.path}`)
    seen.add(key)
    total += byteLength(file)
    if (total > MAX_ASSET_BYTES) throw new Error('导入总大小超限')
  }
  for (const path of seen) {
    const segments = path.split('/')
    while (segments.length > 1) { segments.pop(); if (seen.has(segments.join('/'))) throw new Error(`文件与目录路径冲突：${path}`) }
  }
}

export function decodeAssetFiles(files: AssetFile[]): PackageFile[] {
  const decoded: PackageFile[] = []
  assertAssetFiles(files, file => {
    const bytes = decodeAssetFile(file)
    decoded.push({ path: file.path, bytes })
    return bytes.length
  })
  return decoded
}

function textFile(path: string, content: string): PackageFile {
  return { path, bytes: decodeAssetFile({ path, content, encoding: 'utf8' }) }
}

export function assetSourceDigest(files: readonly PackageFile[]): string {
  const hash = createHash('sha256')
  for (const { path, bytes } of files) {
    hash.update(JSON.stringify([path, bytes.length])).update(bytes)
  }
  return hash.digest('hex')
}

function validateCharacterRules(spec: ModuleSpec): void {
  assertCanonicalRuleSource(spec)
  readModuleLayerSettings(spec)
  for (const rule of spec.rules ?? []) assertSafeConfigId(rule.id)
  for (const { config } of ruleInjections(spec.rules)) {
    if (config.templateFile !== undefined) throw new Error(`角色配置 ${String(config.id)} 的 templateFile 外部文件不受支持`)
    if (isRecord(config.params) && config.params.file !== undefined) throw new Error(`角色配置 ${String(config.id)} 的 params.file 外部文件不受支持`)
    if (config.text !== undefined && typeof config.text !== 'string') throw new Error(`角色配置 ${String(config.id)} 的 text 必须是字符串`)
  }
  compileRulePlan(spec.rules ?? [])
}

function validateCharacterSpec(spec: ModuleSpec): void {
  for (const field of ['composition', 'customTools', 'content', 'moduleConfigs', 'capabilities', 'resourceRefs'] as const) {
    const value = spec[field]
    if (value !== undefined && !(Array.isArray(value) && value.length === 0) && !(isRecord(value) && Object.keys(value).length === 0)) {
      throw new Error(`角色片段不支持 ${field}；请从预设页导入完整预设`)
    }
  }
  validateCharacterRules(spec)
}

type PreparedImport = {
  state: 'ready'; kind: ImportKind; spec: ModuleSpec; doc: ReturnType<typeof parseDocument>; yaml: string; files: PackageFile[]
  sourceName: string; report?: StConversionReport
} | { state: 'needs-order-selection'; candidates: StOrderGroupSummary[]; sourceName: string }
  | { state: 'needs-kind-selection'; kinds: ImportKind[]; sourceName: string }

function classify(raw: unknown): ImportKind {
  if (!isRecord(raw)) throw new Error('内容必须是已知格式的对象，不能是 null 或数组')
  const native = ['modules', 'capabilities', 'resourceRefs', 'rules', 'promptConfigs', 'layerSettings', 'params', 'engineCompat', 'composition', 'content'].some(key => key in raw)
    || (typeof raw.id === 'string' && typeof raw.name === 'string')
  const prompts = 'prompts' in raw
  const data = isRecord(raw.data) ? raw.data : raw
  const character = /^chara_card_v[23]$/.test(String(raw.spec)) || (isRecord(raw.data) && typeof data.name === 'string')
    || ['personality', 'first_mes', 'mes_example', 'character_book', 'alternate_greetings'].some(key => key in data)
    || (typeof data.name === 'string' && typeof data.description === 'string' && !native)
  const worldBook = 'entries' in raw
  if ([native, prompts, character, worldBook].filter(Boolean).length !== 1) throw new Error('无法识别内容，或包含互相矛盾的原生／SillyTavern 结构')
  if (/^chara_card_v[23]$/.test(String(raw.spec)) && !isRecord(raw.data)) throw new Error('chara_card_v2/v3 的 data 必须是对象')
  if (native) {
    assertCanonicalRuleSource(raw)
    for (const field of ['rules', 'modules', 'customTools']) if (raw[field] !== undefined && !Array.isArray(raw[field])) throw new Error(`${field} 必须是数组`)
    for (const field of ['layerSettings', 'params', 'meta', 'variables', 'moduleConfigs', 'content']) if (raw[field] !== undefined && !isRecord(raw[field])) throw new Error(`${field} 必须是对象`)
    readModuleLayerSettings(raw)
    if (raw.modules !== undefined && (raw.modules as unknown[]).some(value => typeof value !== 'string')) throw new Error('modules 必须是字符串数组')
    return 'native-preset'
  }
  if (prompts) { if (!Array.isArray(raw.prompts) || raw.prompts.some(prompt => !isRecord(prompt))) throw new Error('prompts 必须是对象数组'); return 'st-preset' }
  if (worldBook) { if (!isRecord(raw.entries) && !Array.isArray(raw.entries)) throw new Error('entries 必须是对象或数组'); return 'world-book' }
  return 'st-character'
}

export function prepareImport(files: PackageFile[], choices: Pick<ImportChoices, 'sourceKind' | 'promptOrderCharacterId'>, definition?: PackageFile): PreparedImport {
  if (files.length === 0) throw new Error('导入文件数量为空或超限')
  const named = definition ? [definition] : files.filter(file => /^(?:module|preset|converted)\.ya?ml$/i.test(file.path))
  if (named.length > 1) throw new Error(`存在多个定义候选：${named.map(file => file.path).join('、')}`)
  const topFiles = files.filter(file => !file.path.includes('/'))
  const structured = topFiles.filter(file => /\.(json|ya?ml)$/i.test(file.path))
  const native = named.length === 0 ? structured.filter(file => {
    try {
      const raw = file.bytes.toString('utf8')
      const value: unknown = /\.json$/i.test(file.path) ? JSON.parse(raw) : parseDocument(raw).toJS({ maxAliasCount: 100 })
      return classify(value) === 'native-preset'
    } catch { return false }
  }) : []
  if (native.length > 1) throw new Error(`存在多个原生定义候选：${native.map(file => file.path).join('、')}`)
  const candidates = named.length === 1 ? named : native.length === 1 ? native : topFiles.filter(file => structured.includes(file)
    || (isPngBuffer(file.bytes) && !(structured.length === 1 && /^avatar\.png$/i.test(file.path))))
  if (candidates.length === 0) throw new Error(`${files[0]!.path}: 未发现可识别的预设或角色内容`)
  const parts: Array<{ spec: ModuleSpec; report?: StConversionReport; kind: ImportKind; doc: ReturnType<typeof parseDocument>; file: PackageFile; sourceText: string; avatar?: Buffer }> = []
  for (const file of candidates) {
    try {
      const { bytes } = file
      const png = isPngBuffer(bytes) ? decodePngCharacterCard(bytes) : undefined
      const sourceText = png?.jsonText ?? new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (png !== undefined || /\.json$/i.test(file.path)) JSON.parse(sourceText)
      let doc: ReturnType<typeof parseDocument> = parseDocument(sourceText, { logLevel: 'silent' })
      if (doc.errors.length > 0 || !(doc.contents instanceof YAMLMap)) throw new Error(doc.errors[0]?.message ?? '内容必须是已知格式的对象')
      const raw: unknown = doc.toJS({ maxAliasCount: 100 })
      let kind = classify(raw)
      if (kind === 'native-preset' && isRecord(raw)) {
        const fragment = Array.isArray(raw.rules) && !['version', 'engineCompat', 'modules', 'capabilities', 'resourceRefs', 'composition', 'customTools', 'content'].some(key => key in raw)
        if (fragment && named.length === 0 && choices.sourceKind === undefined) {
          let selfContained = false
          try { validateCharacterSpec(raw as unknown as ModuleSpec); selfContained = true } catch {}
          if (selfContained) return { state: 'needs-kind-selection', kinds: ['native-preset', 'native-character'], sourceName: file.path }
        }
        if (choices.sourceKind === 'native-character' || /^converted\.ya?ml$/i.test(file.path)) {
          validateCharacterSpec(raw as unknown as ModuleSpec)
          kind = 'native-character'
        }
      }
      if (choices.sourceKind !== undefined && choices.sourceKind !== kind) throw new Error(`所选类型 ${choices.sourceKind} 与实际 ${kind} 不一致`)
      const options = { characterId: choices.promptOrderCharacterId }
      if (kind === 'st-preset') {
        const state = stOrderSelectionState(raw, options)
        if (state.needsSelection) return { state: 'needs-order-selection', candidates: state.candidates, sourceName: file.path }
        if (state.error !== undefined) throw new Error(state.error)
      }
      let spec: ModuleSpec
      let report: StConversionReport | undefined
      if (kind.startsWith('native-')) {
        spec = raw as ModuleSpec
        if (spec.id === undefined) doc.set('id', stModuleId(posix.basename(file.path).replace(/\.[^.]+$/, '')))
        if (spec.name === undefined) doc.set('name', String(doc.get('id')))
        if (kind === 'native-character' && spec.modules === undefined && spec.capabilities === undefined && spec.composition === undefined) {
          const hasActivation = ruleInjections(spec.rules).some(({ config }) => config.strategy === 'context-activation')
          doc.set('modules', hasActivation ? ['module-rule-tools', 'module-file-tools'] : [])
        }
        if (['characterMemories', 'importedCharacters', 'characterModules'].some(key => doc.hasIn(['meta', key]))) throw new Error('旧私有记忆或角色来源标记需要先显式转换；拒绝丢弃标记后继续导入')
        spec = doc.toJS() as ModuleSpec
      } else {
        const converted = convertStToModuleWithReport(raw, posix.basename(file.path).replace(/\.[^.]+$/, ''), options)
        spec = converted.spec
        report = converted.report
        doc = new Document<YAMLMap>(spec)
      }
      parts.push({ spec, report, kind, doc, file, sourceText, ...(png === undefined ? {} : { avatar: png.avatar }) })
    } catch (error) { throw new Error(`${file.path}: ${failureReason(error)}`) }
  }
  if (parts.length > 1 && parts.some(part => part.kind.startsWith('native-'))) throw new Error(`多个定义候选不能自动合并：${candidates.map(file => file.path).join('、')}`)
  const first = parts[0]!
  let doc = first.doc
  let report = first.report
  if (parts.length > 1) {
    const merged = mergeStModulesWithReport(parts.map(part => part.spec))
    doc = new Document<YAMLMap>(merged.spec)
    report = mergeStConversionReports(parts.map(part => part.report!),
      parts.map((part, index) => ({ sourceName: part.file.path, idMap: merged.idMap.get(index) })), merged.diagnostics)
  }
  const spec = doc.toJS() as ModuleSpec
  try { assertModuleId(spec.id) } catch (error) { throw new Error(`${first.file.path}: ${String(error)}`) }
  if (typeof spec.name !== 'string' || spec.name.trim().length === 0) throw new Error(`${first.file.path}: 名称必须为非空字符串`)
  const yaml = doc.toString()
  const resources = files.filter(file => !candidates.includes(file))
  const avatarFile = resources.find(file => /^avatar\.png$/i.test(file.path))
  const avatar = first.avatar ?? avatarFile?.bytes
  if (avatar !== undefined && !isPngBuffer(avatar)) throw new Error('avatar.png 必须提供显式编码的 PNG 原始字节')
  const preparedFiles = [textFile(MODULE_DEFINITION_FILE, yaml), ...resources]
  if ((first.kind === 'st-character' || first.kind === 'native-character') && !resources.some(file => file.path === 'card.json')) {
    preparedFiles.push(textFile('card.json', first.sourceText))
  }
  if (first.avatar !== undefined && !avatarFile) preparedFiles.push({ path: 'avatar.png', bytes: first.avatar })
  return { state: 'ready', kind: first.kind, spec, doc, yaml, files: preparedFiles, sourceName: candidates.map(file => file.path).join('、'),
    ...(report === undefined ? {} : { report }) }
}
