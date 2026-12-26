import { useLayoutEffect, useMemo, useState, type ReactNode, type RefObject } from 'react'
import type { RuleRow } from '../../data/rule-list.ts'
import css from './rules.module.css'

interface Viewport {
  top: number
  height: number
  width: number
  estimate: number
  entries: readonly RuleRow[]
  measured: ReadonlyMap<number, number>
}

function estimatedHeight(entries: readonly RuleRow[], index: number, estimate: number): number {
  const id = entries[index]!.moduleId
  const starts = entries[index - 1]?.moduleId !== id
  const ends = entries[index + 1]?.moduleId !== id
  const groupGap = starts && index > 0 ? 4 : 0
  return estimate + groupGap + (starts ? 3 : 0) + (ends ? 3 : 0)
}

function rowOffsets(entries: readonly RuleRow[], estimate: number, measured?: ReadonlyMap<number, number>) {
  const offsets = new Float64Array(entries.length + 1)
  for (let index = 0; index < entries.length; index++) {
    const height = measured?.get(index) ?? estimatedHeight(entries, index, estimate)
    offsets[index + 1] = offsets[index]! + height
  }
  return offsets
}

function rowAt(offsets: Float64Array, y: number): number {
  let low = 0, high = offsets.length - 2
  while (low < high) {
    const mid = (low + high) >>> 1
    if (offsets[mid + 1]! <= y) low = mid + 1
    else high = mid
  }
  return low
}

function visibleIndexes(offsets: Float64Array, top: number, height: number, selected?: number, focused?: number) {
  const last = offsets.length - 2
  const start = rowAt(offsets, top - height)
  const end = rowAt(offsets, top + 2 * height)
  const indexes = new Set([0, last])
  for (let index = start; index <= end; index++) indexes.add(index)
  if (selected !== undefined) indexes.add(selected)
  if (focused !== undefined) {
    if (focused > 0) indexes.add(focused - 1)
    indexes.add(focused)
    if (focused < last) indexes.add(focused + 1)
  }
  return [...indexes].sort((a, b) => a - b)
}

export function RuleList({ entries, selected, list, scrollTop, onScroll, renderRow }: {
  entries: readonly RuleRow[]
  selected?: string
  list: RefObject<HTMLUListElement | null>
  scrollTop: number
  onScroll: (top: number) => void
  renderRow: (row: RuleRow, index: number) => ReactNode
}): ReactNode {
  const windowed = entries.length > 96
  const [focused, setFocused] = useState<string>()
  const [viewport, setViewport] = useState<Viewport>(() => ({
    top: scrollTop, height: 512, width: 0, estimate: 32, entries: [], measured: new Map(),
  }))
  const byKey = useMemo(() => windowed ? new Map(entries.map((row, index) => [row.key, index])) : undefined, [windowed, entries])
  const measured = viewport.entries === entries ? viewport.measured : undefined
  const offsets = useMemo(() => windowed ? rowOffsets(entries, viewport.estimate, measured) : undefined,
    [windowed, entries, viewport.estimate, measured])
  const indexes = useMemo(() => offsets && visibleIndexes(offsets, viewport.top, viewport.height,
    selected === undefined ? undefined : byKey?.get(selected), focused === undefined ? undefined : byKey?.get(focused)),
  [offsets, viewport.top, viewport.height, selected, focused, byKey])

  useLayoutEffect(() => {
    const element = list.current
    if (!element) return
    if (!indexes) {
      setViewport(previous => previous.entries.length ? { ...previous, entries: [], measured: new Map() } : previous)
      return
    }
    const children = element.querySelectorAll<HTMLLIElement>('li[aria-posinset]')
    const measure = () => {
      const width = element.clientWidth, height = element.clientHeight, top = element.scrollTop
      if (!width || !height) return
      const first = children[0]!
      const estimate = parseFloat(getComputedStyle(first.querySelector('button')!).minBlockSize) + 2
      const sizes = new Map<number, number>()
      for (const row of children) {
        const index = Number(row.getAttribute('aria-posinset')) - 1
        const margin = row.hasAttribute('data-group-start') ? parseFloat(getComputedStyle(row).marginBlockStart) : 0
        sizes.set(index, row.offsetHeight + margin)
      }
      setViewport(previous => {
        const valid = previous.entries === entries && previous.width === width && previous.estimate === estimate
        let next = valid ? undefined : new Map<number, number>()
        for (const [index, size] of sizes) {
          const expected = estimatedHeight(entries, index, estimate)
          const prior = valid ? previous.measured.get(index) : undefined
          if ((prior ?? expected) === size) continue
          next ??= new Map(previous.measured)
          if (size === expected) next.delete(index)
          else next.set(index, size)
        }
        if (!next && height === previous.height && Math.abs(previous.top - top) < height / 2) return previous
        return { top, height, width, estimate, entries, measured: next ?? previous.measured }
      })
    }
    const resize = new ResizeObserver(measure)
    resize.observe(element)
    for (const row of children) resize.observe(row, { box: 'border-box' })
    measure()
    return () => resize.disconnect()
  }, [entries, list, indexes])

  const content: ReactNode[] = []
  if (indexes && offsets) {
    let start = 0
    for (const index of indexes) {
      if (start < index) content.push(<li key={start} role="presentation" aria-hidden="true"
        style={{ blockSize: offsets[index]! - offsets[start]! }} />)
      content.push(renderRow(entries[index]!, index))
      start = index + 1
    }
  }
  return <ul className={css.ruleList} ref={list}
    onScroll={event => {
      const top = event.currentTarget.scrollTop
      onScroll(top)
      if (windowed && Math.abs(viewport.top - top) >= viewport.height / 2) setViewport(previous => ({ ...previous, top }))
    }}
    onFocusCapture={event => {
      if (!windowed) return
      const row = event.target.closest('li[aria-posinset]')
      if (row) setFocused(entries[Number(row.getAttribute('aria-posinset')) - 1]?.key)
    }}>
    {indexes ? content : entries.map(renderRow)}
  </ul>
}
