import type { RulesDraft } from './rule-drafts.ts'

export interface RuleCanvasView {
  x: number
  y: number
  scale: number
  positions: Record<string, { x: number; y: number }>
}

function browseValue<T>() {
  let value: T | undefined
  const listeners = new Set<() => void>()
  return {
    get: () => value,
    set(next: T | undefined) {
      if (value === next) return
      value = next
      for (const listener of listeners) listener()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

function createCanvas() {
  return {
    selection: browseValue<string>(),
    view: browseValue<RuleCanvasView>(),
    identity: {
      next: 0,
      objects: new WeakMap<object, string>(),
      paths: new Map<string, { value: unknown; id: string }>(),
    },
  }
}

export type RuleCanvasBrowse = ReturnType<typeof createCanvas>

export function createRuleCanvasRegistry() {
  const drafts = new WeakMap<RulesDraft, Map<string, RuleCanvasBrowse>>()
  return (draft: RulesDraft, key: string): RuleCanvasBrowse => {
    let canvases = drafts.get(draft)
    if (!canvases) {
      canvases = new Map()
      drafts.set(draft, canvases)
    }
    const existing = canvases.get(key)
    if (existing) return existing
    if (canvases.size) {
      const keys = new Set(draft.entries.map(entry => entry.key))
      for (const prior of canvases.keys()) if (!keys.has(prior)) canvases.delete(prior)
    }
    const canvas = createCanvas()
    canvases.set(key, canvas)
    return canvas
  }
}
