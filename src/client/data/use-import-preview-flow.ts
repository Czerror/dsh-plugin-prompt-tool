import { useCallback, useEffect, useRef, useState } from 'react'
import type { StConversionReport, StOrderGroupCandidate } from '../../shared/bridge-contract.ts'
import { MAX_BRIDGE_BODY_BYTES } from '../../shared/bridge-contract.ts'
import { isWorkbenchModuleId } from '../../shared/module-ids.ts'
import type { AssetFile, AssetImportRequest, AssetSummary, ImportChoices, ImportKind } from '../../shared/asset-transfer.ts'
import type { ImportOrderCandidates, ImportPreviewState } from '../prompt-tool-types.ts'
import type { PromptToolTranslate } from '../locales.ts'
import { bridgeCall, bridgeUpload, errorMessage } from './bridge-client.ts'
import { readPublication } from '../../shared/publication.ts'
import { importPublicationRequest } from './asset-import.ts'

function readBase64(file: File, t: PromptToolTranslate): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result
      if (typeof result !== 'string') {
        reject(new Error(t('assetImport.readFailed', { name: file.name })))
        return
      }
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : '')
    }
    reader.onerror = () => reject(reader.error ?? new Error(t('assetImport.readFailed', { name: file.name })))
    reader.readAsDataURL(file)
  })
}

async function readImportFiles(files: readonly File[], t: PromptToolTranslate): Promise<AssetFile[]> {
  return Promise.all(files.map(async (file) => ({
    path: file.webkitRelativePath || file.name,
    content: await readBase64(file, t),
    encoding: 'base64',
  })))
}

function targetErrors({ targetId, targetName }: ImportChoices) {
  const id = targetId !== undefined && !isWorkbenchModuleId(targetId)
  const name = targetName?.trim() === ''
  return id || name ? { id, name } : undefined
}

type ImportFlowPhase = 'idle' | 'reading' | 'confirming' | 'submitting' | 'stale' | 'error' | 'complete'
export type ImportPreviewOutcome =
  | { kind: 'ready'; sourceDigest?: string; previewRevision?: string; report?: StConversionReport; summary?: AssetSummary }
  | { kind: 'candidates'; candidates: StOrderGroupCandidate[]; sourceName?: string }
  | { kind: 'kinds'; kinds: ImportKind[] }
  | { kind: 'error'; message: string }
export interface ImportCommitResult {
  ok: boolean
  stale?: boolean
  message?: string
  label?: string
  backupPath?: string
  publication?: { pending: boolean; error?: string }
}
export interface ImportFlowHandlers {
  preview: (request: AssetImportRequest) => Promise<ImportPreviewOutcome>
  commit: (preview: ImportPreviewState) => Promise<ImportCommitResult>
  refresh: () => Promise<boolean>
  t: PromptToolTranslate
}

export function useImportPreviewFlow(handlers: ImportFlowHandlers) {
  const [phase, setPhase] = useState<ImportFlowPhase>('idle')
  const [preview, setPreview] = useState<ImportPreviewState>()
  const [candidates, setCandidates] = useState<ImportOrderCandidates>()
  const [kinds, setKinds] = useState<ImportKind[]>()
  const [choices, setChoices] = useState<ImportChoices>({})
  const [error, setError] = useState('')
  const [sourceName, setSourceName] = useState('')
  const [sourceImage, setSourceImage] = useState<string>()
  const [result, setResult] = useState<ImportCommitResult>()
  const resultLabel = result?.label
  const [refreshError, setRefreshError] = useState('')
  const [publication, setPublication] = useState<{ pending: boolean; error?: string }>()
  const api = useRef(handlers)
  api.current = handlers
  const alive = useRef(true)
  const sequence = useRef(0)
  const input = useRef<File[]>(undefined)
  const submitting = useRef(false)
  const source = useRef<AssetImportRequest>(undefined)
  const selected = useRef<ImportChoices>({})
  const ready = useRef<ImportPreviewState>(undefined)
  const imageUrl = useRef<string>(undefined)

  const release = useCallback(() => {
    input.current = undefined
    const id = source.current?.sourceId
    source.current = undefined
    if (imageUrl.current !== undefined) URL.revokeObjectURL(imageUrl.current)
    imageUrl.current = undefined
    if (id !== undefined) void bridgeCall(api.current.t, 'assetRelease', { sourceId: id })
  }, [])
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false; sequence.current += 1; release() }
  }, [release])

  const inspect = useCallback(async (): Promise<void> => {
    const files = input.current
    if (!alive.current || submitting.current || !files) return
    const seq = ++sequence.current
    ready.current = undefined
    setError('')
    if (targetErrors(selected.current)) {
      setPhase('confirming')
      return
    }
    setPhase('reading')
    try {
      if (source.current === undefined) {
        const first = files[0]!
        if (files.length === 1 && !first.webkitRelativePath) {
          const uploaded = await bridgeUpload(api.current.t, first, first.name)
          if (!uploaded.ok) throw new Error(uploaded.message ?? api.current.t('store.bridgeUnavailable'))
          if (!alive.current || seq !== sequence.current) {
            void bridgeCall(api.current.t, 'assetRelease', { sourceId: uploaded.value.sourceId })
            return
          }
          source.current = { sourceId: uploaded.value.sourceId }
        } else {
          if (files.reduce((total, file) => total + Math.ceil(file.size / 3) * 4 + file.webkitRelativePath.length * 6 + 128, 4096) >= MAX_BRIDGE_BODY_BYTES) throw new Error(api.current.t('assetImport.directoryTooLarge'))
          const entries = await readImportFiles(files, api.current.t)
          if (!alive.current || seq !== sequence.current) return
          source.current = { files: entries }
        }
      }
      const request = { ...source.current, ...selected.current }
      const response = await api.current.preview(request)
      if (!alive.current || seq !== sequence.current) return
      if (response.kind === 'error') {
        setPhase('error')
        setError(response.message)
        return
      }
      setCandidates(response.kind === 'candidates' ? response : undefined)
      setKinds(response.kind === 'kinds' ? response.kinds : undefined)
      if (response.kind === 'ready') {
        const state: ImportPreviewState = { ...request, sourceDigest: response.sourceDigest ?? '', previewRevision: response.previewRevision, report: response.report, summary: response.summary, groupCharacterId: selected.current.promptOrderCharacterId }
        selected.current = { ...selected.current, targetId: response.summary?.targetId ?? selected.current.targetId, targetName: response.summary?.targetName ?? selected.current.targetName }
        setChoices(selected.current)
        ready.current = state
        setPreview(state)
      } else setPreview(undefined)
      setPhase('confirming')
    } catch (reason) {
      if (!alive.current || seq !== sequence.current) return
      setError(errorMessage(reason))
      setPhase('error')
    }
  }, [])

  const run = useCallback(async (files: File[]): Promise<void> => {
    const first = files[0]
    if (!first || input.current) return
    input.current = files
    setSourceName(first.name)
    imageUrl.current = first.type === 'image/png' || /\.png$/i.test(first.name) ? URL.createObjectURL(first) : undefined
    setSourceImage(imageUrl.current)
    setResult(undefined)
    setRefreshError('')
    await inspect()
  }, [inspect])

  const updateChoices = useCallback((patch: ImportChoices): void => {
    if (submitting.current) return
    selected.current = { ...selected.current, ...patch }
    setChoices(selected.current)
    void inspect()
  }, [inspect])

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const ok = await api.current.refresh()
      if (alive.current) setRefreshError(ok ? '' : api.current.t('rules.moduleListRefreshFailed'))
    } catch (reason) {
      if (alive.current) setRefreshError(errorMessage(reason))
    }
  }, [])

  const confirm = useCallback(async (): Promise<void> => {
    const state = ready.current
    if (state === undefined || submitting.current) return
    ready.current = undefined
    submitting.current = true
    setPhase('submitting')
    setError('')
    try {
      const committed = await api.current.commit(state)
      if (!alive.current) return
      if (!committed.ok) {
        setError(committed.message || api.current.t('store.bridgeUnavailable'))
        setPhase(committed.stale ? 'stale' : 'error')
        return
      }
      setResult(committed)
      setPublication(committed.publication)
      await refresh()
      if (!alive.current) return
      release()
      setPreview(undefined)
      setPhase('complete')
    } catch (reason) {
      if (!alive.current) return
      setError(errorMessage(reason))
      setPhase('error')
    } finally { submitting.current = false }
  }, [refresh, release])
  const cancel = useCallback((): void => {
    if (submitting.current) return
    sequence.current += 1
    ready.current = undefined
    release()
    setPreview(undefined)
    setCandidates(undefined)
    setKinds(undefined)
    setError('')
    selected.current = {}
    setChoices(selected.current)
    setPhase('idle')
  }, [release])
  const retryPublication = useCallback(async (): Promise<void> => {
    if (submitting.current || resultLabel === undefined) return
    submitting.current = true
    try {
      const response = await bridgeCall(api.current.t, 'importModulePackage', importPublicationRequest(resultLabel))
      if (!alive.current) return
      setPublication(response.ok ? readPublication(response.value) : { pending: true, error: response.message })
    } catch (reason) {
      if (alive.current) setPublication({ pending: true, error: errorMessage(reason) })
    } finally { submitting.current = false }
  }, [resultLabel])
  const retryRefresh = useCallback(async (): Promise<void> => {
    if (submitting.current) return
    submitting.current = true
    try { await refresh() }
    finally { submitting.current = false }
  }, [refresh])
  return {
    phase, preview, candidates, kinds, choices, targetErrors: targetErrors(choices), error,
    sourceName, sourceImage, resultLabel, backupPath: result?.backupPath, refreshError, publication, run, updateChoices,
    chooseGroup: (characterId: string) => updateChoices({ promptOrderCharacterId: characterId }),
    confirm, cancel, repreview: inspect, retryRefresh, retryPublication,
  }
}
