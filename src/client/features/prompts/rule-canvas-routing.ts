export interface RouteBox { left: number; right: number; top: number; bottom: number }
export type RoutePoint = [number, number]
export type RouteSegment = [RoutePoint, RoutePoint]
interface RoutePort { point: RoutePoint; box: RouteBox; axis: 0 | 1; direction: 1 | -1 }
type PortPair = [RoutePort, RoutePort]

const CLEARANCE = 14
const LANE = CLEARANCE
const AXES = [0, 1] as const
const DIRECTIONS = [-1, 1] as const
const length = (a: RoutePoint, b: RoutePoint) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1])
const crosses = (a: RoutePoint, b: RoutePoint, box: RouteBox) =>
  Math.min(a[0], b[0]) < box.right && Math.max(a[0], b[0]) > box.left &&
  Math.min(a[1], b[1]) < box.bottom && Math.max(a[1], b[1]) > box.top
const touches = (a: RoutePoint, b: RoutePoint, box: RouteBox) =>
  Math.min(a[0], b[0]) <= box.right && Math.max(a[0], b[0]) >= box.left &&
  Math.min(a[1], b[1]) <= box.bottom && Math.max(a[1], b[1]) >= box.top
const sorted = (values: number[]) => [...new Set(values)].sort((a, b) => a - b)
const withCoord = (point: RoutePoint, axis: 0 | 1, value: number): RoutePoint => axis === 0 ? [value, point[1]] : [point[0], value]
const stub = (port: RoutePort, gap: number): RoutePoint => withCoord(port.point, port.axis, port.point[port.axis] + port.direction * gap)
const lower = (box: RouteBox, axis: number) => axis === 0 ? box.left : box.top
const upper = (box: RouteBox, axis: number) => axis === 0 ? box.right : box.bottom
const center = (box: RouteBox, axis: number) => (lower(box, axis) + upper(box, axis)) / 2
const portOnSide = (box: RouteBox, axis: 0 | 1, direction: 1 | -1, at: number): RoutePort => {
  const face = direction === 1 ? upper(box, axis) : lower(box, axis)
  return { box, axis, direction, point: axis === 0 ? [face, at] : [at, face] }
}

export function layoutRoutePorts(pairs: readonly [RouteBox, RouteBox][]): PortPair[] {
  const sides = new Map<RouteBox, { port: RoutePort; order: number }[][]>()
  const ports = pairs.map(([source, target]): PortPair => {
    const gap = (axis: number) => Math.max(lower(target, axis) - upper(source, axis), lower(source, axis) - upper(target, axis))
    const axis = gap(1) > gap(0) ? 1 : 0
    const cross = axis === 0 ? 1 : 0
    const sign = center(source, axis) <= center(target, axis) ? 1 : -1
    const lo = Math.max(lower(source, cross), lower(target, cross)), hi = Math.min(upper(source, cross), upper(target, cross))
    const place = (box: RouteBox, other: RouteBox, direction: 1 | -1) => {
      const port = portOnSide(box, axis, direction, lo <= hi ? (lo + hi) / 2 : center(box, cross))
      let groups = sides.get(box)
      if (!groups) sides.set(box, groups = [[], [], [], []])
      groups[axis * 2 + Number(direction === 1)]!.push({ port, order: center(other, cross) })
      return port
    }
    return [place(source, target, sign), place(target, source, sign === 1 ? -1 : 1)]
  })
  for (const [box, groups] of sides) for (const group of groups) {
    if (!group.length) continue
    const cross = group[0]!.port.axis === 0 ? 1 : 0
    const margin = Math.min(12, (upper(box, cross) - lower(box, cross)) / 4)
    const low = lower(box, cross) + margin, high = upper(box, cross) - margin
    const step = Math.min(LANE, (high - low) / Math.max(1, group.length - 1))
    group.sort((a, b) => a.port.point[cross] - b.port.point[cross] || a.order - b.order)
    let next = low
    for (const [i, { port }] of group.entries()) {
      const at = Math.max(next, Math.min(high - step * (group.length - 1 - i), port.point[cross]))
      port.point[cross] = at
      next = at + step
    }
  }
  return ports
}

function compact(points: RoutePoint[]): RoutePoint[] {
  const result: RoutePoint[] = []
  for (const point of points) {
    const prev = result.at(-1), before = result.at(-2)
    if (prev && !length(prev, point)) continue
    if (before && prev) {
      const axis = before[1] === prev[1] ? 0 : 1, cross = 1 - axis
      if (prev[cross] === point[cross] && (prev[axis] - before[axis]) * (point[axis] - prev[axis]) >= 0) result.pop()
    }
    result.push(point)
  }
  return result
}

function searchGrid(boxes: readonly RouteBox[], ports: readonly RoutePort[], gap: number) {
  const padded = boxes.map(box => ({ left: box.left - gap, right: box.right + gap, top: box.top - gap, bottom: box.bottom + gap }))
  const xs = sorted([...padded.flatMap(box => [box.left, box.right]), ...ports.map(port => stub(port, gap)[0])])
  const ys = sorted([...padded.flatMap(box => [box.top, box.bottom]), ...ports.map(port => stub(port, gap)[1])])
  const rows: RouteBox[][] = [], columns: RouteBox[][] = []
  const width = xs.length
  const point = (i: number): RoutePoint => [xs[i % width]!, ys[Math.floor(i / width)]!]

  return (start: RoutePoint, end: RoutePoint): RoutePoint[] | undefined => {
    const first = ys.indexOf(start[1]) * width + xs.indexOf(start[0])
    const last = ys.indexOf(end[1]) * width + xs.indexOf(end[0])
    const visited = new Map([[first, { cost: 0, parent: -1 }]])
    const heap: { id: number; cost: number; score: number }[] = []
    const push = (id: number, cost: number, h: number) => {
      const next = { id, cost, score: cost + h * 1.01 }
      let i = heap.length
      heap.push(next)
      while (i > 0) {
        const p = (i - 1) >> 1
        if (heap[p]!.score <= next.score) break
        heap[i] = heap[p]!
        i = p
      }
      heap[i] = next
    }
    const pop = () => {
      const head = heap[0]!, tail = heap.pop()!
      if (heap.length) {
        let i = 0
        while (i * 2 + 1 < heap.length) {
          let child = i * 2 + 1
          if (child + 1 < heap.length && heap[child + 1]!.score < heap[child]!.score) child++
          if (heap[child]!.score >= tail.score) break
          heap[i] = heap[child]!
          i = child
        }
        heap[i] = tail
      }
      return head
    }
    push(first, 0, length(start, end))
    while (heap.length) {
      const { id, cost } = pop()
      if (cost !== visited.get(id)!.cost) continue
      if (id === last) {
        const path: RoutePoint[] = []
        for (let i = id; i !== -1; i = visited.get(i)!.parent) path.push(point(i))
        return path.reverse()
      }
      const x = id % width, y = Math.floor(id / width), a = point(id)
      const row = rows[y] ??= padded.filter(box => box.top < a[1] && a[1] < box.bottom)
      const column = columns[x] ??= padded.filter(box => box.left < a[0] && a[0] < box.right)
      const advance = (next: number, obstacles: readonly RouteBox[]) => {
        const b = point(next)
        const distance = cost + length(a, b)
        if ((visited.get(next)?.cost ?? Infinity) <= distance || obstacles.some(box => crosses(a, b, box))) return
        visited.set(next, { cost: distance, parent: id })
        push(next, distance, length(b, end))
      }
      if (x > 0) advance(id - 1, row)
      if (x + 1 < width) advance(id + 1, row)
      if (y > 0) advance(id - width, column)
      if (y + 1 < ys.length) advance(id + width, column)
    }
  }
}

export function createRouteFinder(boxes: readonly RouteBox[], ports: readonly RoutePort[]) {
  const bands = AXES.map(axis => {
    const byBand = new Map<number, RouteBox[]>()
    for (const box of boxes) {
      for (let band = Math.floor(lower(box, axis) / 128); band <= Math.floor(upper(box, axis) / 128); band++) {
        const entries = byBand.get(band)
        if (entries) entries.push(box)
        else byBand.set(band, [box])
      }
    }
    return byBand
  })
  const onBand = (axis: number, at: number) => bands[axis]!.get(Math.floor(at / 128)) ?? []
  const nearby = (a: RoutePoint, b: RoutePoint) => a[1] === b[1] ? onBand(1, a[1]) : onBand(0, a[0])
  const canExit = (port: RoutePort, end: RoutePoint) => !onBand(1 - port.axis, port.point[1 - port.axis]!).some(box => box !== port.box &&
    touches(port.point, end, box))
  const clear = (points: RoutePoint[], from: RoutePort, to: RoutePort) => points.slice(1).every((point, i) => {
    const start = points[i]!
    return !nearby(start, point).some(box =>
      (box === from.box && i === 0 || box === to.box && i === points.length - 2 ? crosses : touches)(start, point, box))
  })
  // Relane only shared straight runs; never trade away a legal route when no offset fits.
  const lanes = AXES.map(() => new Map<number, [number, number][]>() )
  const interval = (a: RoutePoint, b: RoutePoint) => {
    const axis = a[1] === b[1] ? 0 : 1
    return { axis, cross: Math.round(a[1 - axis]! * 32), low: Math.min(a[axis], b[axis]), high: Math.max(a[axis], b[axis]) }
  }
  const shared = (a: RoutePoint, b: RoutePoint) => {
    const { axis, cross, low, high } = interval(a, b)
    return lanes[axis]!.get(cross)?.reduce((sum, [start, end]) => sum + Math.max(0, Math.min(high, end) - Math.max(low, start)), 0) ?? 0
  }
  const separate = (points: RoutePoint[], from: RoutePort, to: RoutePort) => {
    for (let i = 1; i + 2 < points.length; i++) {
      const a = points[i]!, b = points[i + 1]!, before = points[i - 1]!, after = points[i + 2]!
      const { axis } = interval(a, b), cross = axis === 0 ? 1 : 0
      const overlap = shared(a, b)
      if (overlap <= 10) continue
      for (const shift of [LANE, -LANE, 2 * LANE, -2 * LANE]) {
        const start = withCoord(a, cross, a[cross] + shift), end = withCoord(b, cross, b[cross] + shift)
        if ((start[cross] - before[cross]) * (a[cross] - before[cross]) <= 0 ||
          (after[cross] - end[cross]) * (after[cross] - b[cross]) <= 0 || shared(start, end) >= overlap) continue
        if (shared(before, start) + shared(end, after) > shared(before, a) + shared(b, after)) continue
        const candidate = points.with(i, start).with(i + 1, end)
        if (!clear(candidate, from, to)) continue
        points = candidate
        break
      }
    }
    for (const [i, a] of points.slice(0, -1).entries()) {
      const { axis, cross, low, high } = interval(a, points[i + 1]!)
      const spans = lanes[axis]!.get(cross)
      if (spans) {
        const joined: [number, number] = [low, high]
        const remaining = spans.filter(([start, end]) => {
          if (start > joined[1] || end < joined[0]) return true
          joined[0] = Math.min(start, joined[0]); joined[1] = Math.max(end, joined[1])
          return false
        })
        lanes[axis]!.set(cross, [...remaining, joined])
      } else lanes[axis]!.set(cross, [[low, high]])
    }
    return points
  }
  const exposed = new Map<RouteBox, RoutePort[]>()
  const openPorts = (box: RouteBox) => {
    let result = exposed.get(box)
    if (result) return result
    result = []
    for (const axis of AXES) for (const direction of DIRECTIONS) {
      const cross = 1 - axis, face = direction < 0 ? lower(box, axis) : upper(box, axis)
      let spans = [[lower(box, cross), upper(box, cross)]]
      for (const obstacle of onBand(axis, face)) {
        if (obstacle === box || face < lower(obstacle, axis) || face > upper(obstacle, axis)) continue
        const low = lower(obstacle, cross), high = upper(obstacle, cross)
        spans = spans.flatMap(([a, b]) => high <= a! || low >= b! ? [[a!, b!]] :
          [[a!, Math.min(b!, low)], [Math.max(a!, high), b!]].filter(([start, end]) => start! < end!))
      }
      for (const [a, b] of spans) result.push(portOnSide(box, axis, direction, (a! + b!) / 2))
    }
    exposed.set(box, result)
    return result
  }
  let comfortable: ReturnType<typeof searchGrid> | undefined
  let tight: ReturnType<typeof searchGrid> | undefined
  let thin = 0
  const smallestGap = (candidates: readonly RoutePort[]) => Math.min(...AXES.map(axis => {
    const coords = sorted([...boxes.flatMap(box => [lower(box, axis), upper(box, axis)]), ...candidates.map(port => port.point[axis])])
    return coords.slice(1).reduce((min, x, i) => Math.min(min, (x - coords[i]!) / 4), 1)
  }))
  const simple = (from: RoutePort, to: RoutePort) => {
    const axis = from.axis
    if (from.axis === to.axis && from.direction !== to.direction && (to.point[from.axis] - from.point[from.axis]) * from.direction > 0) {
      const middle = (from.point[axis] + to.point[axis]) / 2
      const points = compact([from.point, withCoord(from.point, axis, middle), withCoord(to.point, axis, middle), to.point])
      if (clear(points, from, to)) return points
    }
  }
  const route = (from: RoutePort, to: RoutePort, gap: number, search: () => ReturnType<typeof searchGrid>) => {
    const a = stub(from, gap), b = stub(to, gap)
    if (!canExit(from, a) || !canExit(to, b)) return
    const points = search()(a, b)
    return points && compact([from.point, ...points, to.point])
  }
  return (from: RoutePort, to: RoutePort): RoutePoint[] | undefined => {
    if (canExit(from, from.point) && canExit(to, to.point)) {
      const direct = simple(from, to) ?? route(from, to, CLEARANCE, () => comfortable ??= searchGrid(boxes, ports, CLEARANCE))
      if (direct) return separate(direct, from, to)
      // Keep every positive corridor open on the second pass, even if narrower than the preferred clearance.
      thin ||= smallestGap(ports)
      const squeezed = route(from, to, thin, () => tight ??= searchGrid(boxes, ports, thin))
      if (squeezed) return separate(squeezed, from, to)
    }
    const starts = [from, ...openPorts(from.box)].filter(port => canExit(port, port.point))
    const ends = [to, ...openPorts(to.box)].filter(port => canExit(port, port.point))
    if (!starts.length || !ends.length) return
    const candidates = [...starts, ...ends], gap = smallestGap(candidates)
    let search: ReturnType<typeof searchGrid> | undefined
    const pairs = starts.flatMap(start => ends.map(end => ({ start, end, distance: length(start.point, end.point) })))
    pairs.sort((a, b) => a.distance - b.distance)
    for (const { start, end } of pairs) {
      const path = simple(start, end) ?? route(start, end, gap, () => search ??= searchGrid(boxes, candidates, gap))
      if (path) return separate(path, start, end)
    }
  }
}

export function roundedRoute(points: RoutePoint[], boxes: readonly RouteBox[]) {
  const segments: RouteSegment[] = []
  let start = points[0]!
  let path = `M ${start[0]} ${start[1]}`
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1]!, b = points[i]!, c = points[i + 1]!
    const incoming = length(a, b), outgoing = length(b, c)
    const radius = Math.min(12, incoming / 2, outgoing / 2)
    const before: RoutePoint = [b[0] - (b[0] - a[0]) * radius / incoming, b[1] - (b[1] - a[1]) * radius / incoming]
    const after: RoutePoint = [b[0] + (c[0] - b[0]) * radius / outgoing, b[1] + (c[1] - b[1]) * radius / outgoing]
    if (boxes.some(box => touches(before, after, box))) {
      segments.push([start, b])
      start = b
      path += ` L ${b[0]} ${b[1]}`
    } else {
      segments.push([start, before])
      start = after
      path += ` L ${before[0]} ${before[1]} Q ${b[0]} ${b[1]} ${after[0]} ${after[1]}`
    }
  }
  const last = points.at(-1)!
  segments.push([start, last])
  return { path: path + ` L ${last[0]} ${last[1]}`, segments }
}
