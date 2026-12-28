import { memo, useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import type { RuleCanvasBrowse, RuleCanvasView } from '../../data/rule-canvas-browse.ts'
import type { PromptToolTranslate } from '../../locales.ts'
import { IconLegendOutlineRegular, IconUndoOutlineRegular } from '../../ui/icons.tsx'
import { EdgeFlow } from './EdgeFlow.tsx'
import { createRouteFinder, layoutRoutePorts, roundedRoute, type RoutePoint, type RouteSegment } from './rule-canvas-routing.ts'
import css from './rule-canvas.module.css'

export interface CanvasInstructionFile {
  id: string
  name: string
  path: string
  summary: string
  enabled: boolean
}

export interface RuleCanvasNode {
  id: string
  title: string
  noticeIdentity?: string
  value?: string
  x: number
  y: number
  width?: number
  height?: number
  kind?: 'condition' | 'group' | 'action'
  ruleEntry?: boolean
  selected?: boolean
  dropTarget?: string
  region?: boolean
  members?: readonly string[]
  instruction?: CanvasInstructionFile
}
export interface RuleCanvasEdge { from: string; to: string; label?: string; kind?: 'condition' | 'then' | 'else' | 'order' }
interface RuleCanvasProps {
  t: PromptToolTranslate
  nodes: readonly RuleCanvasNode[]
  fileNodes?: readonly RuleCanvasNode[]
  instructionFiles?: readonly CanvasInstructionFile[]
  activeInstructionId?: string
  selectedNodeId?: string
  revealToken?: object
  hasStoredView?: boolean
  edges?: readonly RuleCanvasEdge[]
  previewEdge?: RuleCanvasEdge
  view: RuleCanvasView
  onViewChange: (view: RuleCanvasView) => void
  onSelect: (id: string) => void
  onSelectInstruction?: (id: string) => void
  onPaneClick: () => void
  onMove?: (id: string, x: number, y: number) => void
  canDropNode?: (targetId: string, data: string) => boolean
  onDropNode?: (targetId: string, data: string) => void
  children?: ReactNode
}

const FILE_WIDTH = 236
const FILE_HEIGHT = 96
const FILE_GAP = 24
const fileStride = FILE_HEIGHT + FILE_GAP
const READABLE_SCALE = .75
const CANVAS_GAP = 12
const MAX_FLOW_EDGES = 8
const ARROW_REACH = 15
const LABEL_ABOVE = -4
const OBSTACLE = '[data-canvas-obstacle], [data-instruction-inspector]'

interface CanvasRect { left: number; right: number; top: number; bottom: number }
interface CanvasArea { stageWidth: number; base: CanvasRect; visible: CanvasRect; spaces: CanvasRect[] }

const areaSize = (rect: CanvasRect) => (rect.right - rect.left) * (rect.bottom - rect.top)
const containsRect = (rect: CanvasRect, other: CanvasRect) =>
  rect.left <= other.left && rect.right >= other.right && rect.top <= other.top && rect.bottom >= other.bottom
const sameRect = (rect: CanvasRect, other: CanvasRect) => containsRect(rect, other) && containsRect(other, rect)

function readCanvasArea(stage: HTMLElement, obstacles: ReadonlySet<HTMLElement>): CanvasArea | undefined {
  const { left, top, width, height } = stage.getBoundingClientRect()
  if (width <= CANVAS_GAP * 2 || height <= CANVAS_GAP * 2 || getComputedStyle(stage).visibility === 'hidden') return
  const base: CanvasRect = { left: CANVAS_GAP, right: width - CANVAS_GAP, top: CANVAS_GAP, bottom: height - CANVAS_GAP }
  const panels: CanvasRect[] = []
  for (const obstacle of obstacles) {
    const rect = obstacle.getBoundingClientRect()
    if (!rect.width || !rect.height || rect.right <= left || rect.left >= left + width
      || rect.bottom <= top || rect.top >= top + height || getComputedStyle(obstacle).visibility === 'hidden') continue
    const edge = obstacle.dataset.canvasObstacle
    if (edge === 'top') base.top = Math.max(base.top, rect.bottom - top + CANVAS_GAP)
    else if (edge === 'bottom') base.bottom = Math.min(base.bottom, rect.top - top - CANVAS_GAP)
    else panels.push({ left: rect.left - left - CANVAS_GAP, right: rect.right - left + CANVAS_GAP,
      top: rect.top - top - CANVAS_GAP, bottom: rect.bottom - top + CANVAS_GAP })
  }
  if (base.bottom <= base.top) return
  let spaces = [base]
  for (const panel of panels) {
    const next = spaces.flatMap(rect => {
      if (panel.left >= rect.right || panel.right <= rect.left || panel.top >= rect.bottom || panel.bottom <= rect.top) return [rect]
      const parts = [
        { ...rect, right: panel.left }, { ...rect, left: panel.right },
        { ...rect, bottom: panel.top }, { ...rect, top: panel.bottom },
      ]
      return parts.filter(part => part.right > part.left && part.bottom > part.top)
    })
    spaces = next.filter((rect, index) => !next.some((other, i) =>
      i !== index && containsRect(other, rect) && (i < index || areaSize(other) > areaSize(rect))))
  }
  const visible = spaces.reduce<CanvasRect | undefined>((best, rect) => !best || areaSize(rect) > areaSize(best) ? rect : best, undefined)
  return visible && { stageWidth: width, base, visible, spaces }
}

function revealCanvasNode(node: RuleCanvasNode, view: RuleCanvasView, spaces: readonly CanvasRect[], keepScale: boolean): RuleCanvasView {
  const point = view.positions[node.id] ?? node
  const width = node.width ?? 216, height = node.height ?? 112
  const left = point.x * view.scale + view.x, top = point.y * view.scale + view.y
  let nearest: RuleCanvasView | undefined, distance = Infinity, bestFit = 0
  for (const rect of spaces) {
    const fit = Math.min(view.scale, (rect.right - rect.left) / width, (rect.bottom - rect.top) / height)
    if (fit < bestFit || (!keepScale && fit < Math.min(view.scale, READABLE_SCALE))) continue
    const scale = keepScale ? view.scale : fit
    const xRoom = rect.right - rect.left - width * scale, yRoom = rect.bottom - rect.top - height * scale
    const dx = (xRoom < 0 ? rect.left + xRoom / 2 : clamp(left, rect.left, rect.left + xRoom)) - left
    const dy = (yRoom < 0 ? rect.top + yRoom / 2 : clamp(top, rect.top, rect.top + yRoom)) - top
    const offset = Math.hypot(dx, dy)
    if (fit === view.scale && offset === 0) return view
    if (fit === bestFit && offset >= distance) continue
    nearest = { ...view, scale, x: left + dx - point.x * scale, y: top + dy - point.y * scale }
    distance = offset
    bestFit = fit
  }
  return nearest ?? view
}

function nodeVisible(node: RuleCanvasNode, view: RuleCanvasView, spaces: readonly CanvasRect[]): boolean {
  if (node.region) return false
  const point = view.positions[node.id] ?? node
  const centerX = view.x + (point.x + (node.width ?? 216) / 2) * view.scale
  const centerY = view.y + (point.y + (node.height ?? 112) / 2) * view.scale
  return spaces.some(rect => centerX >= rect.left && centerX <= rect.right && centerY >= rect.top && centerY <= rect.bottom)
}

export function instructionNodes(files: readonly CanvasInstructionFile[], activeId: string | undefined, columns: number, beforeY?: number): RuleCanvasNode[] {
  const top = beforeY === undefined ? 0 : beforeY - Math.ceil(files.length / columns) * fileStride - FILE_GAP
  return files.map((instruction, index) => ({
    id: `instruction:${instruction.id}`, title: instruction.name, instruction,
    selected: instruction.id === activeId,
    x: index % columns * (FILE_WIDTH + FILE_GAP), y: top + Math.floor(index / columns) * fileStride,
    width: FILE_WIDTH, height: FILE_HEIGHT,
  }))
}

function fitCanvasView(nodes: readonly RuleCanvasNode[], view: RuleCanvasView, width: number, height: number,
  padding: { left: number; right: number; top: number; bottom: number }): RuleCanvasView {
  let left = 0, top = 0, right = 216, bottom = 112
  for (const node of nodes) {
    const point = view.positions[node.id] ?? node
    left = Math.min(left, point.x)
    top = Math.min(top, point.y)
    right = Math.max(right, point.x + (node.width ?? 216))
    bottom = Math.max(bottom, point.y + (node.height ?? 112))
  }
  const horizontal = Math.max(1, width - padding.left - padding.right), vertical = Math.max(1, height - padding.top - padding.bottom)
  const scale = Math.min(1, horizontal / (right - left), vertical / (bottom - top))
  return { ...view, scale, x: padding.left + (horizontal - (right - left) * scale) / 2 - left * scale,
    y: padding.top + (vertical - (bottom - top) * scale) / 2 - top * scale }
}

const defaultView = (): RuleCanvasView => ({ x: 260, y: 110, scale: 0.8, positions: {} })

export function RuleEditorCanvas({ viewport, ...props }: Omit<RuleCanvasProps, 'view' | 'onViewChange' | 'onMove' | 'hasStoredView'> & {
  viewport: RuleCanvasBrowse['view']
}): ReactNode {
  const stored = useSyncExternalStore(viewport.subscribe, viewport.get, viewport.get)
  const view = stored ?? defaultView()
  return <RuleCanvas {...props} view={view} hasStoredView={stored !== undefined} onViewChange={viewport.set}
    onMove={(id, x, y) => viewport.set({ ...view, positions: { ...view.positions, [id]: { x, y } } })} />
}

export function InstructionCanvas({ t, files, activeId, onSelect, onPaneClick }: {
  t: PromptToolTranslate
  files: readonly CanvasInstructionFile[]
  activeId?: string
  onSelect: (id: string) => void
  onPaneClick: () => void
}): ReactNode {
  const [view, setView] = useState<RuleCanvasView>({ scale: 1, x: 12, y: 72, positions: {} })
  return <div className={css.instructionsOnly}>
    <RuleCanvas t={t} nodes={EMPTY_NODES} instructionFiles={files} activeInstructionId={activeId} view={view} onViewChange={setView}
      onSelect={onSelect} onSelectInstruction={onSelect} onPaneClick={onPaneClick} />
  </div>
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))
const EMPTY_NODES: readonly RuleCanvasNode[] = []
interface EdgeGeometry {
  edge: RuleCanvasEdge
  key: string
  fromId: string
  toId: string
  path?: string
  x1: number
  y1: number
  x2: number
  y2: number
  shortDirection?: RouteSegment
  labelWidth: number
  labelPoint?: RoutePoint
  labelAnchor?: RoutePoint
}

const LABEL_CELL = 64
type LabelBox = CanvasRect & { owner?: string }
type LabelSpace = Map<string, LabelBox[]>

function labelCells(box: CanvasRect): string[] {
  const cells: string[] = []
  for (let x = Math.floor(box.left / LABEL_CELL); x <= Math.floor(box.right / LABEL_CELL); x++) {
    for (let y = Math.floor(box.top / LABEL_CELL); y <= Math.floor(box.bottom / LABEL_CELL); y++) cells.push(`${x},${y}`)
  }
  return cells
}

function occupyLabelSpace(box: LabelBox, occupied: LabelSpace) {
  for (const cell of labelCells(box)) {
    const entries = occupied.get(cell)
    if (entries) entries.push(box)
    else occupied.set(cell, [box])
  }
}

function placeEdgeLabel(segments: RouteSegment[], width: number, occupied: LabelSpace, key: string, preferSource: boolean) {
  const ranked = segments.map(([from, to], index) => {
    const axis = from[1] === to[1] ? 0 : 1
    const low = Math.min(from[axis], to[axis]), high = Math.max(from[axis], to[axis])
    return { axis, low, high, cross: from[1 - axis]!, forward: from[axis] < to[axis],
      start: index === 0, end: index === segments.length - 1 }
  })
  if (!preferSource) ranked.reverse()
  const halfWidth = width / 2
  const halfHeight = 10
  for (const side of [LABEL_ABOVE, 0, 8, -8, 16, -16]) segment: for (const { axis, low, high, cross, forward, start, end } of ranked) {
    if (side === LABEL_ABOVE && (axis !== 0 || high - low < width + 10)) continue
    const alongInset = (axis === 0 ? halfWidth : halfHeight) + 1
    const acrossInset = (axis === 0 ? halfHeight : halfWidth) + 1
    const badgeCross = cross + side + Math.sign(side) * (acrossInset - 1)
    const fromInset = side ? 2 : alongInset + (start ? 6 : 0)
    const toInset = side ? 2 : alongInset + (end ? ARROW_REACH : 0)
    const first = low + (forward ? fromInset : toInset), last = high - (forward ? toInset : fromInset)
    if (last < first) continue
    const blocked: [number, number][] = []
    const acrossMin = Math.min(cross, badgeCross - acrossInset), acrossMax = Math.max(cross, badgeCross + acrossInset)
    const bounds = axis === 0 ? { left: first - alongInset, right: last + alongInset, top: acrossMin, bottom: acrossMax }
      : { left: acrossMin, right: acrossMax, top: first - alongInset, bottom: last + alongInset }
    const nearby = new Set(labelCells(bounds).flatMap(cell => occupied.get(cell) ?? []))
    for (const box of nearby) {
      if (box.owner === key) continue
      const crossLow = axis === 0 ? box.top : box.left, crossHigh = axis === 0 ? box.bottom : box.right
      if (acrossMax <= crossLow || acrossMin >= crossHigh) continue
      const inset = badgeCross + acrossInset <= crossLow || badgeCross - acrossInset >= crossHigh ? 1 : alongInset
      const blockLow = (axis === 0 ? box.left : box.top) - inset
      const blockHigh = (axis === 0 ? box.right : box.bottom) + inset
      if (blockLow < first && blockHigh > last) continue segment
      if (blockLow < last && blockHigh > first) blocked.push([blockLow, blockHigh])
    }
    const center = !side && preferSource ? (forward ? first : last) : (low + high) / 2
    let along: number | undefined, firstFree = first
    const consider = (end: number) => {
      if (end < firstFree) return
      const offset = clamp(center, firstFree, end)
      if (along === undefined || Math.abs(center - offset) < Math.abs(center - along)) along = offset
    }
    blocked.sort(([a], [b]) => a - b)
    for (const [start, end] of blocked) {
      consider(start)
      firstFree = Math.max(firstFree, end)
    }
    consider(last)
    if (along !== undefined) {
      const point: RoutePoint = axis === 0 ? [along, badgeCross] : [badgeCross, along]
      const anchor: RoutePoint | undefined = side ? axis === 0 ? [along, cross] : [cross, along] : undefined
      const [x, y] = point
      occupyLabelSpace({ left: x - halfWidth, right: x + halfWidth, top: y - halfHeight, bottom: y + halfHeight }, occupied)
      return { point, anchor }
    }
  }
}

type EdgeEmphasis = 'active' | 'preview' | undefined
const EdgeRoute = memo(function EdgeRoute({ geometry, markerEnd, emphasis, flowKey }: {
  geometry: EdgeGeometry; markerEnd: string; emphasis: EdgeEmphasis; flowKey?: string
}): ReactNode {
  const { edge, key, path, x1, y1, x2, y2, shortDirection } = geometry
  if (!path) return null
  return <g className={edge.kind ? css[edge.kind] : undefined} data-edge-route={key} data-emphasis={emphasis}>
    <path d={path} markerEnd={shortDirection ? undefined : markerEnd} />
    {flowKey !== undefined && <EdgeFlow key={flowKey} path={path} />}
    {(!shortDirection || Math.hypot(x2 - x1, y2 - y1) >= 12) && <>
      <circle className={css.outPort} cx={x1} cy={y1} r="3.5" /><circle className={css.inPort} cx={x2} cy={y2} r="3.5" />
    </>}
  </g>
})

const EdgeLabel = memo(function EdgeLabel({ geometry, emphasis }: { geometry: EdgeGeometry; emphasis: EdgeEmphasis }): ReactNode {
  if (!geometry.labelPoint) return null
  const [x, y] = geometry.labelPoint
  const { labelAnchor, edge } = geometry
  return <g className={edge.kind ? `${css.edgeLabel} ${css[edge.kind]}` : css.edgeLabel} data-edge-label={geometry.key} data-emphasis={emphasis}>
    {labelAnchor && <line x1={labelAnchor[0]} y1={labelAnchor[1]} x2={x - Math.sign(x - labelAnchor[0]) * geometry.labelWidth / 2}
      y2={y - Math.sign(y - labelAnchor[1]) * 10} />}
    <rect x={x - geometry.labelWidth / 2} y={y - 10} width={geometry.labelWidth} height="20" rx="5" />
    <text x={x} y={y}>{geometry.edge.label}</text>
  </g>
})

export function RuleCanvas(props: RuleCanvasProps) {
  const stage = useRef<HTMLDivElement>(null)
  const world = useRef<HTMLDivElement>(null)
  const dock = useRef<HTMLDivElement>(null)
  const [area, setArea] = useState<CanvasArea>()
  const measureArea = useRef<() => CanvasArea | undefined>(undefined)
  const firstFit = useRef(!props.hasStoredView)
  const userAdjustedView = useRef(Boolean(props.hasStoredView))
  const fitIncludedFiles = useRef(false)
  const previousTarget = useRef<{ id?: string; ruleId?: string; area?: CanvasArea; positions?: RuleCanvasView['positions']; revealToken?: object }>({})
  const [instructionColumns, setInstructionColumns] = useState<number>()
  const columns = instructionColumns ?? clamp(Math.floor(((area?.stageWidth ?? 0) - 2 * CANVAS_GAP + FILE_GAP) / (FILE_WIDTH + FILE_GAP)), 1, 3)
  const fileNodes = useMemo(() => props.instructionFiles
    ? instructionNodes(props.instructionFiles, props.activeInstructionId, columns) : props.fileNodes ?? EMPTY_NODES,
  [props.instructionFiles, props.activeInstructionId, props.fileNodes, columns])
  const legacySelectedNodeId = useMemo(() => props.nodes.find(node => node.selected)?.id, [props.nodes])
  const selectedNodeId = props.selectedNodeId ?? legacySelectedNodeId
  const adjustView = (view: RuleCanvasView) => {
    userAdjustedView.current = true
    props.onViewChange(view)
  }
  useLayoutEffect(() => {
    const element = stage.current, controls = dock.current
    if (!element || !controls) return
    const root = element.closest('[data-canvas-workspace]') ?? element.parentElement
    if (!root) return
    let obstacles = new Set<HTMLElement>()
    const measure = () => {
      const next = readCanvasArea(element, obstacles)
      setArea(current => current && next && current.stageWidth === next.stageWidth && sameRect(current.base, next.base)
        && current.spaces.length === next.spaces.length
        && current.spaces.every((rect, index) => sameRect(rect, next.spaces[index]!)) ? current : next)
      return next
    }
    measureArea.current = measure
    const resize = new ResizeObserver(measure)
    const observeObstacles = () => {
      const next = new Set([controls, ...root.querySelectorAll<HTMLElement>(OBSTACLE)])
      for (const item of obstacles) if (!next.has(item)) resize.unobserve(item)
      for (const item of next) if (!obstacles.has(item)) resize.observe(item)
      obstacles = next
    }
    const mutation = new MutationObserver(records => {
      const changed = records.some(({ target, addedNodes, removedNodes, type }) => {
        if (!(target instanceof Element) || element.contains(target)) return false
        if (type === 'attributes') return target.matches(OBSTACLE)
        if (target.closest(OBSTACLE)) return false
        return [...addedNodes, ...removedNodes].some(node => node instanceof Element && (node.matches(OBSTACLE) || node.querySelector(OBSTACLE)))
      })
      if (!changed) return
      observeObstacles()
      measure()
    })
    observeObstacles()
    resize.observe(element)
    mutation.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] })
    measure()
    return () => { measureArea.current = undefined; resize.disconnect(); mutation.disconnect() }
  }, [])
  const drag = useRef<{ id?: string; pointerId: number; startX: number; startY: number; baseX: number; baseY: number; moved: boolean; dismissOnClick: boolean }>(undefined)
  const suppressClick = useRef(false)
  const paneClick = useRef(false)
  const [dropTarget, setDropTarget] = useState<string>()
  const [panel, setPanel] = useState<'keys' | 'legend' | 'notices'>()
  const keysOpen = panel === 'keys', legendOpen = panel === 'legend', edgeNoticeOpen = panel === 'notices'
  const keysId = useId(), legendId = useId(), edgeNoticeId = useId()
  const arrowId = useId()
  const keysButton = useRef<HTMLButtonElement>(null)
  const legendButton = useRef<HTMLButtonElement>(null)
  const edgeNoticeButton = useRef<HTMLButtonElement>(null)
  const toolbar = useRef<HTMLDivElement>(null)
  const activeControl = useRef<HTMLButtonElement>(undefined)
  const nativeFocusGroup = typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype
  const visibleControls = (bar: HTMLDivElement) => Array.from(bar.querySelectorAll('button'))
    .filter(button => button.getClientRects().length > 0)
  const setActiveControl = (bar: HTMLDivElement, target?: HTMLButtonElement) => {
    const buttons = visibleControls(bar)
    const next = target && buttons.includes(target) ? target : buttons[0]
    activeControl.current = next
    for (const button of bar.querySelectorAll('button')) button.tabIndex = button === next ? 0 : -1
  }
  useLayoutEffect(() => {
    const bar = toolbar.current
    if (nativeFocusGroup || !bar) return
    const sync = () => setActiveControl(bar, activeControl.current)
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(bar)
    return () => observer.disconnect()
  }, [nativeFocusGroup])
  const { t } = props
  const zoom = (delta: number) => {
    const viewport = stage.current
    if (!viewport) return
    const { x, y, scale } = props.view
    const next = clamp(scale + delta, Math.min(scale, 0.35), 2.5)
    const cx = viewport.clientWidth / 2, cy = viewport.clientHeight / 2
    adjustView({ ...props.view, scale: next, x: cx - (cx - x) * next / scale, y: cy - (cy - y) * next / scale })
  }
  const wheel = useEffectEvent((event: WheelEvent) => {
    const element = stage.current
    if (!element) return
    event.preventDefault()
    const { x, y, scale } = props.view
    const next = clamp(scale * Math.exp(-event.deltaY * 0.001), Math.min(scale, 0.35), 2.5)
    if (next === scale) return
    const rect = element.getBoundingClientRect()
    const localX = event.clientX - rect.left, localY = event.clientY - rect.top
    adjustView({ ...props.view, scale: next, x: localX - (localX - x) / scale * next, y: localY - (localY - y) / scale * next })
  })
  useEffect(() => {
    const element = stage.current
    if (!element) return
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [])
  const byId = useMemo(() => new Map(props.nodes.map(node => {
    const position = props.view.positions[node.id]
    return [node.id, position ? { ...node, ...position } : node]
  })), [props.nodes, props.view.positions])
  const noticeTitles = useMemo(() => {
    const seen = new Set<string>(), repeated = new Set<string>()
    for (const { title } of props.nodes) {
      if (seen.has(title)) repeated.add(title)
      else seen.add(title)
    }
    return new Map(props.nodes.map(({ id, title, noticeIdentity }) =>
      [id, repeated.has(title) ? `${title} (${noticeIdentity ?? id})` : title]))
  }, [props.nodes])
  const regions = useMemo(() => new Map(props.nodes.flatMap(node => {
    if (!node.region) return []
    const position = byId.get(node.id) ?? node
    const members = node.members?.flatMap(id => { const member = byId.get(id); return member ? [member] : [] })
    if (!members?.length) return [[node.id, { left: position.x, top: position.y, width: node.width, height: node.height }]] as const
    const left = Math.min(...members.map(item => item.x)), top = Math.min(...members.map(item => item.y))
    return [[node.id, {
      left: left - 16, top: top - 56,
      width: Math.max(...members.map(item => item.x + (item.width ?? 216))) - left + 32,
      height: Math.max(...members.map(item => item.y + (item.height ?? 112))) - top + 72,
    }]] as const
  })), [props.nodes, byId])
  const [measured, setMeasured] = useState<ReadonlyMap<string, CanvasRect>>(() => new Map())
  const hasEdges = !!props.edges?.length
  useLayoutEffect(() => {
    const element = world.current
    if (!element || !hasEdges) return
    const cards = [...element.querySelectorAll<HTMLElement>('[data-rule-node]')].map(card =>
      ({ card, title: card.querySelector<HTMLElement>('[data-route-title]') }))
    const measure = () => {
      const scale = element.getBoundingClientRect().width / element.offsetWidth
      if (!(scale > 0)) return
      const local = (value: number) => Math.round(value / scale * 64) / 64
      const next = new Map<string, CanvasRect>()
      for (const { card, title } of cards) {
        const origin = card.getBoundingClientRect(), rect = title?.getBoundingClientRect() ?? origin
        if (!rect.width || !rect.height) continue
        next.set(card.dataset.ruleNode!, { left: local(rect.left - origin.left), right: local(rect.right - origin.left),
          top: local(rect.top - origin.top), bottom: local(rect.bottom - origin.top) })
      }
      setMeasured(current => current.size === next.size && [...next].every(([id, rect]) => {
        const prior = current.get(id)
        return prior && sameRect(prior, rect)
      }) ? current : next)
    }
    const resize = new ResizeObserver(measure)
    for (const { card, title } of cards) resize.observe(title ?? card, { box: 'border-box' })
    measure()
    return () => resize.disconnect()
  }, [hasEdges, props.nodes, fileNodes])
  const fit = useCallback((area: CanvasArea, automatic: boolean) => {
    const { visible, base, stageWidth } = area
    const nodes = props.nodes.map(node => {
      const region = regions.get(node.id)
      return region ? { ...node, x: region.left, y: region.top, width: region.width, height: region.height } : node
    })
    const view = fitCanvasView([...nodes, ...fileNodes], props.view, visible.right, visible.bottom,
      { left: visible.left, right: 0, top: visible.top, bottom: 0 })
    if (!automatic || stageWidth > 480 || view.scale >= READABLE_SCALE) return view
    const anchor = fileNodes.find(node => node.selected) ?? nodes.find(node => node.id === selectedNodeId && !node.region)
      ?? nodes.find(node => !node.region) ?? fileNodes[0]
    if (!anchor) return view
    const point = props.view.positions[anchor.id] ?? anchor
    const rect = (visible.right - visible.left) >= READABLE_SCALE * (anchor.width ?? 216)
      && (visible.bottom - visible.top) >= READABLE_SCALE * (anchor.height ?? 112) ? visible : base
    return { ...view, scale: READABLE_SCALE,
      x: (rect.left + rect.right - (anchor.width ?? 216) * READABLE_SCALE) / 2 - point.x * READABLE_SCALE,
      y: (rect.top + rect.bottom - (anchor.height ?? 112) * READABLE_SCALE) / 2 - point.y * READABLE_SCALE }
  }, [props.nodes, props.view, regions, fileNodes, selectedNodeId])
  const fitManually = () => {
    if (!area) return
    if (area.stageWidth <= 480 && !sameRect(area.visible, area.base)) {
      props.onPaneClick()
      requestAnimationFrame(() => {
        const next = measureArea.current?.()
        if (next) adjustView(fit(next, false))
      })
      return
    }
    adjustView(fit(area, false))
  }
  const nodeAnchor = useCallback((id: string) => {
    const node = byId.get(id) ?? fileNodes.find(item => item.id === id)
    if (!node?.region) return node
    const region = regions.get(id)
    const title = region && measured.get(id)
    return region && title ? { ...node, x: region.left + title.left, y: region.top + title.top,
      width: title.right - title.left, height: title.bottom - title.top } : node
  }, [byId, fileNodes, regions, measured])
  const revealFocus = useCallback((target: Element | null) => {
    if (!area || !(target instanceof HTMLElement) || !world.current?.contains(target) || !target.matches(':focus-visible')) return false
    const anchor = target.dataset.ruleNode && nodeAnchor(target.dataset.ruleNode)
    if (!anchor) return false
    const next = revealCanvasNode(anchor, props.view, area.spaces, true)
    if (next !== props.view) props.onViewChange(next)
    return true
  }, [area, nodeAnchor, props.view, props.onViewChange])
  useLayoutEffect(() => {
    if (!area || drag.current) return
    if (!userAdjustedView.current && (firstFit.current || (!fitIncludedFiles.current && fileNodes.length))
      && (props.nodes.length || fileNodes.length)) {
      firstFit.current = false
      fitIncludedFiles.current = fileNodes.length > 0
      if (props.instructionFiles) setInstructionColumns(columns)
      props.onViewChange(fit(area, true))
      return
    }
    const id = props.activeInstructionId !== undefined ? `instruction:${props.activeInstructionId}` : selectedNodeId
    const previous = previousTarget.current
    const positions = props.view.positions
    const requested = props.revealToken !== undefined && props.revealToken !== previous.revealToken
    if (id === previous.id && selectedNodeId === previous.ruleId && area === previous.area && positions === previous.positions
      && props.revealToken === previous.revealToken) return
    if (stage.current?.closest('[inert]')) return
    previousTarget.current = { id, ruleId: selectedNodeId, area, positions, revealToken: props.revealToken }
    const restoring = !id || id === previous.id || (!previous.area && userAdjustedView.current)
      || (props.activeInstructionId === undefined && previous.id?.startsWith('instruction:') && previous.ruleId === id)
    let node = id ? nodeAnchor(id) : undefined
    if (restoring && !requested) {
      if (revealFocus(document.activeElement) || area === previous.area) return
      if (!node || (previous.area && !nodeVisible(node, props.view, previous.area.spaces))) {
        const visible = (item: RuleCanvasNode) => nodeVisible(item, props.view, area.spaces)
        if (props.nodes.some(visible) || fileNodes.some(visible)) return
      }
      node ??= props.nodes.find(item => item.ruleEntry) ?? fileNodes[0]
    }
    if (!node) return
    const switchingNodes = previous.id === previous.ruleId && previous.id !== undefined && previous.id !== id && id === selectedNodeId
    const next = revealCanvasNode(node, props.view, area.spaces, requested || restoring || switchingNodes)
    if (next !== props.view) props.onViewChange(next)
  }, [area, columns, fileNodes, fit, nodeAnchor, revealFocus, selectedNodeId, props.revealToken, props.activeInstructionId, props.instructionFiles, props.nodes, props.onViewChange, props.view])
  const focusedNodeId = props.activeInstructionId === undefined ? selectedNodeId : undefined
  const edgeGeometry = useMemo(() => {
    if (!props.edges?.length) return null
    const occupiedLabels: LabelSpace = new Map()
    const boxes = new Map<string, CanvasRect>()
    for (const node of [...byId.values(), ...fileNodes]) {
      const bounds = measured.get(node.id)
      if (!bounds) continue
      const region = regions.get(node.id), x = region?.left ?? node.x, y = region?.top ?? node.y
      const box = { left: x + bounds.left, top: y + bounds.top, right: x + bounds.right, bottom: y + bounds.bottom }
      boxes.set(node.id, box)
      occupyLabelSpace(box, occupiedLabels)
    }
    const endpoints = props.edges.flatMap(edge => {
      const from = boxes.get(edge.from), to = boxes.get(edge.to)
      return from && to ? [{ edge, from, to }] : []
    })
    const obstacles = [...boxes.values()]
    const ports = layoutRoutePorts(endpoints.map(({ from, to }) => [from, to]))
    const findRoute = createRouteFinder(obstacles, ports.flat())
    const routes: EdgeGeometry[] = []
    const labels: { geometry: EdgeGeometry; segments: RouteSegment[] }[] = []
    const byNode = new Map<string, EdgeGeometry[]>()
    const addEdge = (nodeId: string, geometry: EdgeGeometry): void => {
      const edges = byNode.get(nodeId)
      if (edges) edges.push(geometry)
      else byNode.set(nodeId, [geometry])
    }
    for (const [i, { edge, to }] of endpoints.entries()) {
      const [source, target] = ports[i]!
      const points = findRoute(source, target)
      const [x1, y1] = points?.[0] ?? source.point, [x2, y2] = points?.at(-1) ?? target.point
      const route = points && roundedRoute(points, obstacles)
      const tail = route?.segments.at(-1)
      let shortDirection: RouteSegment | undefined
      if (tail) {
        const [ax, ay] = tail[0]
        if (Math.abs(x2 - ax) + Math.abs(y2 - ay) < ARROW_REACH) {
          const dx = Math.sign(x2 - ax), dy = Math.sign(y2 - ay)
          const backX = x2 - dx * ARROW_REACH, backY = y2 - dy * ARROW_REACH
          if (obstacles.some(box => box !== to &&
            box.left < Math.max(x2, backX) + 5 * Math.abs(dy) && box.right > Math.min(x2, backX) - 5 * Math.abs(dy) &&
            box.top < Math.max(y2, backY) + 5 * Math.abs(dx) && box.bottom > Math.min(y2, backY) - 5 * Math.abs(dx))) shortDirection = tail
        }
      }
      const labelWidth = edge.label ? [...edge.label].reduce((width, char) => width + (char.charCodeAt(0) > 127 ? 11 : 7), 16) : 0
      const key = `${edge.from}-${edge.to}`
      const geometry = { edge, key, fromId: edge.from, toId: edge.to, path: route?.path, x1, y1, x2, y2, shortDirection, labelWidth }
      if (route) {
        if (labelWidth) labels.push({ geometry, segments: route.segments })
        for (const [[ax, ay], [bx, by]] of route.segments) occupyLabelSpace({ owner: key,
          left: Math.min(ax, bx) - 1, right: Math.max(ax, bx) + 1, top: Math.min(ay, by) - 1, bottom: Math.max(ay, by) + 1 }, occupiedLabels)
      }
      routes.push(geometry)
      addEdge(edge.from, geometry)
      if (edge.to !== edge.from) addEdge(edge.to, geometry)
    }
    for (const { geometry, segments } of labels) {
      const { key, edge, labelWidth } = geometry
      const label = placeEdgeLabel(segments, labelWidth, occupiedLabels, key, edge.kind === 'condition')
      geometry.labelPoint = label?.point
      geometry.labelAnchor = label?.anchor
    }
    return { routes, byNode, notices: routes.filter(route => !route.path || route.edge.label && !route.labelPoint) }
  }, [props.edges, byId, fileNodes, measured, regions])
  const focus = useMemo(() => {
    if (focusedNodeId === undefined) return
    const incident = edgeGeometry?.byNode.get(focusedNodeId)
    if (!incident?.length) return
    const neighbors = new Set(incident.map(({ fromId, toId }) => fromId === focusedNodeId ? toId : fromId))
    const preview = incident.find(route => route.edge === props.previewEdge)
    const routes = new Set(incident)
    return {
      neighbors, flows: new Set(incident.filter(route => route.path).slice(0, MAX_FLOW_EDGES)),
      previewNode: preview?.fromId === focusedNodeId ? preview.toId : preview?.fromId,
      emphasis: (route: EdgeGeometry): EdgeEmphasis => route === preview ? 'preview' : routes.has(route) ? 'active' : undefined,
    }
  }, [edgeGeometry, focusedNodeId, props.previewEdge])
  const edges = useMemo(() => {
    if (!edgeGeometry) return null
    const markerEnd = `url(#${arrowId})`
    const routes: ReactNode[] = [], labels: ReactNode[] = []
    for (const geometry of edgeGeometry.routes) {
      const emphasis = focus?.emphasis(geometry)
      routes.push(<EdgeRoute key={geometry.key} geometry={geometry} markerEnd={markerEnd} emphasis={emphasis}
        flowKey={focus?.flows.has(geometry) ? focusedNodeId : undefined} />)
      labels.push(<EdgeLabel key={geometry.key} geometry={geometry} emphasis={emphasis} />)
    }
    return <svg className={css.edges} aria-hidden="true">
      <defs><marker id={arrowId} orient="auto" markerUnits="userSpaceOnUse" markerWidth={ARROW_REACH} markerHeight="10" refX={ARROW_REACH} refY="5">
        <polygon className={css.arrow} points="0,0 11,5 0,10" />
      </marker></defs>
      <g>{routes}</g><g>{labels}</g>
    </svg>
  }, [edgeGeometry, focus, focusedNodeId, arrowId])
  const shortDirections = useMemo(() => {
    const hints = edgeGeometry?.routes.flatMap(geometry => {
      if (!geometry.shortDirection) return []
      const [[x, y], [tx, ty]] = geometry.shortDirection
      const angle = Math.atan2(ty - y, tx - x) * 180 / Math.PI
      return <polygon key={geometry.key} data-edge-direction={geometry.key} className={`${css.shortDirection} ${css[geometry.edge.kind ?? 'condition']}`}
        data-emphasis={focus?.emphasis(geometry)}
        transform={`translate(${(x + tx) / 2} ${(y + ty) / 2}) rotate(${angle}) scale(${1 / props.view.scale})`}
        points="6,0 -1,-5 -1,-2 -6,-2 -6,2 -1,2 -1,5" />
    })
    return !!hints?.length && <svg className={css.edges} aria-hidden="true">{hints}</svg>
  }, [edgeGeometry, focus, props.view.scale])
  const begin = (event: ReactPointerEvent<HTMLElement>, node?: RuleCanvasNode) => {
    if (event.button !== 0) return
    paneClick.current = false
    const point = node ? props.view.positions[node.id] ?? node : undefined
    const dismissOnClick = !node && !document.activeElement?.closest('[role="menu"], [popover]')
    drag.current = { id: node?.id, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, baseX: point?.x ?? props.view.x, baseY: point?.y ?? props.view.y, moved: false, dismissOnClick }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current
    if (!current || current.pointerId !== event.pointerId) return
    if (!current.moved && Math.hypot(event.clientX - current.startX, event.clientY - current.startY) < 4) return
    current.moved = true
    const dx = (event.clientX - current.startX) / props.view.scale
    const dy = (event.clientY - current.startY) / props.view.scale
    if (current.id) {
      userAdjustedView.current = true
      props.onMove?.(current.id, current.baseX + dx, current.baseY + dy)
    } else adjustView({ ...props.view, x: current.baseX + event.clientX - current.startX, y: current.baseY + event.clientY - current.startY })
  }
  const end = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current
    if (current?.pointerId !== event.pointerId) return
    suppressClick.current = current.moved
    paneClick.current = current.dismissOnClick && !current.moved
      && Math.hypot(event.clientX - current.startX, event.clientY - current.startY) < 4
    drag.current = undefined
  }
  const cancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return
    const current = drag.current
    if (current.id) props.onMove?.(current.id, current.baseX, current.baseY)
    else props.onViewChange({ ...props.view, x: current.baseX, y: current.baseY })
    drag.current = undefined
  }
  const zoomPercent = Math.round(props.view.scale * 100)
  const depth = zoomPercent < 50 ? 'overview' : zoomPercent < READABLE_SCALE * 100 ? 'compact' : undefined
  return <div className={css.canvas} data-rule-canvas onKeyDown={event => {
    if (event.nativeEvent.isComposing || event.key !== 'Escape' || !drag.current) return
    event.preventDefault()
    const current = drag.current
    if (current.id) props.onMove?.(current.id, current.baseX, current.baseY)
    else props.onViewChange({ ...props.view, x: current.baseX, y: current.baseY })
    drag.current = undefined
  }} onPointerDown={event => { if (!drag.current) begin(event) }} onPointerMove={move} onPointerUp={end} onPointerCancel={cancel} onLostPointerCapture={cancel}
    onClick={event => {
      if (!paneClick.current) return
      paneClick.current = false
      if (event.detail === 0) return
      // 捕获指针会把点击重定向到画布，检查松手处是否仍是背景。
      const hit = document.elementFromPoint(event.clientX, event.clientY)
      if (hit && stage.current?.contains(hit) && !hit.closest('[data-rule-node]')) props.onPaneClick()
    }}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget(undefined) }}
    onDragOver={event => { const id = (event.target as HTMLElement).closest<HTMLElement>('[data-canvas-target]')?.dataset.canvasTarget; const valid = id && event.dataTransfer.types.includes('application/x-prompt-tool-rule-node') && props.canDropNode?.(id, ''); setDropTarget(valid ? id : undefined); if (valid) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy' } }}
    onDrop={event => { setDropTarget(undefined); const target = (event.target as HTMLElement).closest<HTMLElement>('[data-canvas-target]')?.dataset.canvasTarget; const data = event.dataTransfer.getData('application/x-prompt-tool-rule-node'); if (target && props.canDropNode?.(target, data)) { event.preventDefault(); props.onDropNode?.(target, data) } }}>
    <div ref={stage} className={css.stage} data-rule-stage tabIndex={0} role="group" aria-label={t('canvas.pan')} onKeyDown={event => {
      if (event.target !== event.currentTarget || event.nativeEvent.isComposing) return
      const distance = event.shiftKey ? 120 : 40
      const offsets: Record<string, [number, number]> = { ArrowLeft: [-distance, 0], ArrowRight: [distance, 0], ArrowUp: [0, -distance], ArrowDown: [0, distance] }
      const offset = offsets[event.key]
      if (!offset) return
      event.preventDefault()
      adjustView({ ...props.view, x: props.view.x + offset[0], y: props.view.y + offset[1] })
    }}>
    <div ref={world} className={css.world} data-depth={depth} onFocus={event => revealFocus(event.target)}
      data-link-focus={focus ? focus.previewNode ? 'preview' : 'active' : undefined}
      style={{ transform: `translate(${props.view.x}px, ${props.view.y}px) scale(${props.view.scale})` }}>
      {edges}
      {fileNodes.map(node => {
          const file = node.instruction
          if (!file) return null
          return <button key={node.id} type="button" className={css.instructionCard} data-rule-node={node.id}
            data-instruction-file-id={file.id} data-enabled={file.enabled} aria-pressed={node.selected}
            style={{ left: node.x, top: node.y, width: node.width, height: node.height }}
            onPointerDown={event => event.stopPropagation()} onClick={() => props.onSelectInstruction?.(file.id)}>
            <span className={css.fileMark} aria-hidden="true">MD</span>
            <span className={css.fileCopy}><strong>{file.name}</strong><small>{file.path}</small>
              {file.summary && <span>{file.summary}</span>}</span>
          </button>
      })}
      {props.nodes.map(node => {
        const position = byId.get(node.id) ?? node
        const emphasis = node.id === focusedNodeId ? 'selected' : node.id === focus?.previewNode ? 'preview' : focus?.neighbors.has(node.id) ? 'related' : undefined
        const title = depth && node.kind === 'action' ? noticeTitles.get(node.id) : node.title
        const hint = depth && node.id !== focusedNodeId ? [title, node.value].filter(Boolean).join('\n') : undefined
        if (node.region) return <button key={node.id} type="button" className={css.region} data-rule-node={node.id} data-canvas-target={node.dropTarget}
          data-drop-ready={node.dropTarget !== undefined && node.dropTarget === dropTarget || undefined}
          data-emphasis={emphasis} data-action-hint={node.value} data-overflow-hint={hint} aria-description={node.value} aria-pressed={node.id === selectedNodeId} onClick={() => props.onSelect(node.id)}
          onPointerDown={event => event.stopPropagation()} style={regions.get(node.id)}><strong data-route-title data-hint-text>{node.title}</strong></button>
        return <button key={node.id} type="button" className={css.node} data-rule-node={node.id} data-node-kind={node.kind ?? 'condition'} data-overflow-hint={hint ?? ''}
          data-canvas-target={node.dropTarget} data-drop-ready={node.dropTarget !== undefined && node.dropTarget === dropTarget || undefined}
          data-emphasis={emphasis} data-action-hint={title !== node.title ? hint : undefined} aria-pressed={node.id === selectedNodeId} aria-description={t('canvas.nodeKeys')}
          style={{ left: position.x, top: position.y, width: node.width ?? 216 }} onClick={event => { if (event.detail === 0 || !suppressClick.current) props.onSelect(node.id); suppressClick.current = false }} onKeyDown={event => {
          if (event.nativeEvent.isComposing) return
          const delta = event.shiftKey ? 40 : 16
          const offsets: Record<string, [number, number]> = { ArrowLeft: [-delta, 0], ArrowRight: [delta, 0], ArrowUp: [0, -delta], ArrowDown: [0, delta] }
          const offset = offsets[event.key]
          if (offset && props.onMove) { event.preventDefault(); userAdjustedView.current = true; const point = props.view.positions[node.id] ?? node; props.onMove(node.id, point.x + offset[0], point.y + offset[1]) }
        }} onPointerDown={event => begin(event, node)}>
          <small>{t(node.kind === 'action' ? 'canvas.action' : node.kind === 'group' ? 'canvas.group' : 'canvas.condition')}
            {node.ruleEntry && <b className={css.ruleEntry}>{t('canvas.ruleEntry')}</b>}
          </small><strong data-hint-text>{node.title}</strong>{node.value && <span data-hint-text>{node.value}</span>}
        </button>
      })}
      {props.children}
      {shortDirections}
    </div>
    </div>
    <div ref={dock} className={css.dock} data-canvas-obstacle="bottom" onPointerDown={event => event.stopPropagation()}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setPanel(undefined) }}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || !panel) return
        event.stopPropagation()
        ;(keysOpen ? keysButton : legendOpen ? legendButton : edgeNoticeButton).current?.focus()
        setPanel(undefined)
      }}>
      <div ref={toolbar} className={css.dockToolbar} role="toolbar" aria-label={t('canvas.controls')}
        {...{ focusgroup: 'toolbar wrap' }} onFocus={event => {
          if (!nativeFocusGroup && event.target instanceof HTMLButtonElement) setActiveControl(event.currentTarget, event.target)
        }} onKeyDown={event => {
          if (nativeFocusGroup || event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
          const { key, currentTarget, target } = event
          if (key !== 'Home' && key !== 'End' && key !== 'ArrowLeft' && key !== 'ArrowRight') return
          const buttons = visibleControls(currentTarget)
          if (!(target instanceof HTMLButtonElement) || buttons.length === 0) return
          const direction = getComputedStyle(currentTarget).direction === 'rtl' ? -1 : 1
          const index = buttons.indexOf(target)
          const next = key === 'Home' ? 0 : key === 'End' ? buttons.length - 1
            : (index + (key === 'ArrowRight' ? direction : -direction) + buttons.length) % buttons.length
          event.preventDefault()
          buttons[next]?.focus()
        }}>
      <div className={css.dockGroup} role="group" aria-label={t('canvas.zoom')}>
      <button type="button" aria-label={t('canvas.zoomOut')} data-action-hint="" aria-disabled={props.view.scale <= .35} onClick={() => { if (props.view.scale > .35) zoom(-.1) }}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 10h12" /></svg>
      </button>
      <span className={css.percent}>{props.view.scale < .01 ? '<1' : zoomPercent}%</span>
      <button type="button" aria-label={t('canvas.zoomIn')} data-action-hint="" aria-disabled={props.view.scale >= 2.5} onClick={() => { if (props.view.scale < 2.5) zoom(.1) }}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 10h12M10 4v12" /></svg>
      </button>
      <button type="button" aria-label={t('canvas.fit')} data-action-hint="" onClick={event => { event.stopPropagation(); fitManually() }}><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 7V3h4m6 0h4v4m0 6v4h-4m-6 0H3v-4"/></svg></button>
      </div>
      <span className={css.dockSeparator} role="separator" aria-orientation="vertical" />
      <button type="button" ref={keysButton} aria-label={t('canvas.keys')} data-action-hint={keysOpen ? undefined : ''}
        aria-expanded={keysOpen} aria-controls={keysId} onClick={() => setPanel(keysOpen ? undefined : 'keys')}><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2 5.5h16v9H2zM5 8.5h1m2 0h1m2 0h1m2 0h1m-9 3h8"/></svg></button>
      {props.edges && <button type="button" ref={legendButton} className={css.legendToggle} aria-label={t('canvas.legend')} data-action-hint={legendOpen ? undefined : ''} aria-controls={legendId} aria-expanded={legendOpen} onClick={() => setPanel(legendOpen ? undefined : 'legend')}><IconLegendOutlineRegular /></button>}
      {!!edgeGeometry?.notices.length && <button type="button" ref={edgeNoticeButton} className={css.edgeNoticeButton}
        data-action-hint={edgeNoticeOpen ? undefined : t('canvas.edgeNotices', { count: edgeGeometry.notices.length })} aria-expanded={edgeNoticeOpen} aria-controls={edgeNoticeId}
        onClick={() => setPanel(edgeNoticeOpen ? undefined : 'notices')}>{t('canvas.edgeNoticesShort', { count: edgeGeometry.notices.length })}</button>}
      </div>
      {!!edgeGeometry?.notices.length && <ul className={css.edgeNotices} id={edgeNoticeId} hidden={!edgeNoticeOpen} tabIndex={0}>
        {edgeGeometry.notices.map(geometry => {
          const { edge, key, path } = geometry
          const active = edgeNoticeOpen && !!focus?.emphasis(geometry)
          return <li key={key} data-emphasis={active ? 'active' : undefined}>
            {t('canvas.edgeNotice', { from: noticeTitles.get(edge.from) ?? edge.from, to: noticeTitles.get(edge.to) ?? edge.to })}
            {' · '}{edge.kind === 'then' ? t('canvas.thenBranch') : edge.kind === 'else' ? t('canvas.elseBranch')
              : t(edge.kind === 'order' ? 'canvas.order' : 'canvas.condition')}
            {edge.label && ` · ${edge.label}`}{' · '}{t(path ? 'canvas.edgeLabelUnavailable' : 'canvas.edgeBlocked')}
            {active && ` · ${t('canvas.edgeNoticeFocused')}`}
          </li>
        })}
      </ul>}
      <div className={css.keysPanel} id={keysId} hidden={!keysOpen}>
        <p><kbd>↑ ↓ ← →</kbd> {t('canvas.pan')}</p><p><kbd>Shift</kbd> {t('canvas.panFast')}</p>
        {props.onMove && <p>{t('canvas.nodeKeys')}</p>}
        <button type="button" aria-label={t('canvas.reset')} data-action-hint="" onClick={() => {
          if (props.edges) adjustView(defaultView())
          else fitManually()
          setPanel(undefined); keysButton.current?.focus()
        }}><IconUndoOutlineRegular /></button>
      </div>
      {props.edges && <div className={css.legend} id={legendId} data-open={legendOpen || undefined} aria-label={t('canvas.legend')}>
        <span className={css.condition}><i />{t('canvas.condition')}</span><span className={css.then}><i />THEN</span><span className={css.else}><i />ELSE</span>
        <span className={css.order} data-action-hint={t('canvas.orderHint')}><i />{t('canvas.order')}</span>
        <span className={css.inKey}>{t('canvas.in')}</span><span className={css.outKey}>{t('canvas.out')}</span>
      </div>}
    </div>
  </div>
}
