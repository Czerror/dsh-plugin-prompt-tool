import { capabilityDefinition, capabilityOptionKind, parseCapabilityDeclarations, type CapabilityDeclaration } from '../../shared/capabilities/catalog.ts'
import type { ModuleCapabilitySnapshot } from '../../shared/bridge-contract.ts'
import type { PromptToolTranslate } from '../locales.ts'
import { pendingPublication, beginLatest, isLatest, type Publication } from './resource-track.ts'
import { deepEqual } from './dirty-state.ts'

export type CapabilityRow = Omit<CapabilityDeclaration, 'with'> & { options: Record<string, string> }
interface Draft {
  revision: string
  entries: CapabilityRow[]
  lineage: object
}
interface Write {
  revision: string
  owner?: Draft
  capabilities?: CapabilityDeclaration[]
}

function rowOf({ with: values, ...entry }: CapabilityDeclaration): CapabilityRow {
  const definition = capabilityDefinition(entry.use)
  const options = Object.fromEntries(Object.entries(values ?? {}).map(([key, value]) => {
    const kind = capabilityOptionKind(definition, key)
    return [key, kind === 'presentation' || kind === 'string' ? String(value) : JSON.stringify(value)]
  }))
  return { ...entry, options }
}

function declarationOf({ options, ...entry }: CapabilityRow, t: PromptToolTranslate): CapabilityDeclaration {
  if (entry.mode === 'inherit' || entry.mode === 'disable') return entry
  const definition = capabilityDefinition(entry.use)
  const values: Record<string, unknown> = {}
  for (const [key, text] of Object.entries(options)) {
    const kind = capabilityOptionKind(definition, key)
    try { values[key] = kind === 'presentation' || kind === 'string' ? text : JSON.parse(text) }
    catch { throw new TypeError(t('capability.invalidJson', { option: `${entry.use}.${key}` })) }
  }
  return Object.keys(values).length ? { ...entry, with: values } : entry
}

export class CapabilityEditor {
  snapshot?: ModuleCapabilitySnapshot
  draft?: Draft
  writing?: Write
  publication?: Publication
  error = ''
  saved = false
  reading = false
  private readonly reads = { latest: 0 }

  get baseline() { return this.snapshot?.capabilities.map(rowOf) ?? [] }
  get conflict() { return this.draft !== undefined && this.snapshot?.revision !== this.draft.revision }

  beginRead(discard = false) {
    const version = beginLatest(this.reads)
    const owner = this.draft
    this.reading = true
    this.saved = false
    this.error = ''
    return (snapshot?: ModuleCapabilitySnapshot, error = '') => {
      if (!isLatest(this.reads, version)) return
      this.reading = false
      this.error = error
      if (!snapshot) return
      if (this.snapshot && this.snapshot.revision !== snapshot.revision) this.publication = undefined
      this.snapshot = snapshot
      if (discard && this.draft === owner) this.draft = undefined
    }
  }

  edit(entries: CapabilityRow[], rebase = false) {
    if (!this.snapshot) return
    const previous = rebase ? undefined : this.draft
    this.draft = !this.writing?.capabilities && deepEqual(entries, this.baseline) ? undefined
      : { entries, revision: previous?.revision ?? this.snapshot.revision, lineage: previous?.lineage ?? {} }
    this.saved = false
    this.error = ''
  }

  beginWrite(retry: boolean, t: PromptToolTranslate): Write | undefined {
    if (!this.snapshot || this.reading || this.writing) return
    const { revision, modules } = this.snapshot
    const owner = this.draft
    if (retry && !this.publication?.pending) return
    if (!retry && (!owner || this.conflict)) return
    this.saved = false
    this.error = ''
    const capabilities = owner && !retry ? parseCapabilityDeclarations(owner.entries.map(row => declarationOf(row, t)), modules, t) : undefined
    this.writing = { revision, owner, capabilities }
    return this.writing
  }

  reject(write: Write, error: string) {
    if (this.writing !== write) return
    this.writing = undefined
    if (this.draft === write.owner && this.snapshot?.revision === write.revision) this.error = error
  }

  commit(write: Write, snapshot?: ModuleCapabilitySnapshot, publication?: Publication, error = '') {
    if (this.writing !== write) return
    this.writing = undefined
    const current = this.snapshot?.revision
    if (current !== write.revision && current !== snapshot?.revision) return
    beginLatest(this.reads)
    this.reading = false
    this.snapshot = snapshot
    this.publication = pendingPublication(publication)
    const same = this.draft === write.owner
    if (write.capabilities && same) this.draft = undefined
    else if (write.capabilities && snapshot && this.draft && this.draft.lineage === write.owner?.lineage) {
      this.draft = { ...this.draft, revision: snapshot.revision }
    }
    if (same) {
      this.error = error
      this.saved = !this.draft && !error && !this.publication
    }
  }
}
