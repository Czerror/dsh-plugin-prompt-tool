export interface RouteBox { left: number; right: number; top: number; bottom: number }
export type RoutePoint = [number, number]
export type RouteSegment = [RoutePoint, RoutePoint]
export interface RoutePort { point: RoutePoint; box: RouteBox; direction: 1 | -1 }

const CLEARANCE = 14
const length = (a: RoutePoint, b: RoutePoint) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1])
const crosses = (a: RoutePoint, b: RoutePoint, box: RouteBox) =>
  Math.min(a[0], b[0]) < box.right && Math.max(a[0], b[0]) > box.left &&
  Math.min(a[1], b[1]) < box.bottom && Math.max(a[1], b[1]) > box.top
const touches = (a: RoutePoint, b: RoutePoint, box: RouteBox) =>
  Math.min(a[0], b[0]) <= box.right && Math.max(a[0], b[0]) >= box.left &&
  Math.min(a[1], b[1]) <= box.bottom && Math.max(a[1], b[1]) >= box.top
const sorted = (values: number[]) => [...new Set(values)].sort((a, b) => a - b)
const stub = (port: RoutePort, gap: number): RoutePoint => [port.point[0] + port.direction * gap, port.point[1]]

function compact(points: RoutePoint[]): RoutePoint[] {
  const result: RoutePoint[] = []
  for (const point of points) {
    const prev = result.at(-1), before = result.at(-2)
    if (prev && !length(prev, point)) continue
    if (before && prev && (before[0] === prev[0] && prev[0] === point[0] || before[1] === prev[1] && prev[1] === point[1])) result.pop()
    result.push(point)
  }
  return result
}

function searchGrid(boxes: readonly RouteBox[], ports: readonly RoutePort[], gap: number) {
  const padded = boxes.map(box => ({ left: box.left - gap, right: box.right + gap, top: box.top - gap, bottom: box.bottom + gap }))
  const xs = sorted([...padded.flatMap(box => [box.left, box.right]), ...ports.map(port => stub(port, gap)[0])])
  const ys = sorted([...padded.flatMap(box => [box.top, box.bottom]), ...ports.map(port => port.point[1])])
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
  const canExit = (port: RoutePort, end: RoutePoint) => !boxes.some(box => box !== port.box &&
    touches(port.point, end, box))
  let comfortable: ReturnType<typeof searchGrid> | undefined
  let tight: ReturnType<typeof searchGrid> | undefined
  let thin = 0
  const smallestGap = (values: number[]) => {
    const coordinates = sorted(values)
    return coordinates.slice(1).reduce((min, x, i) => Math.min(min, (x - coordinates[i]!) / 4), 1)
  }
  return (from: RoutePort, to: RoutePort): RoutePoint[] | undefined => {
    const [x1, y1] = from.point, [x2, y2] = to.point
    if (!canExit(from, from.point) || !canExit(to, to.point)) return
    const clear = (points: RoutePoint[]) => points.slice(1).every((point, i) => !boxes.some(box =>
      (box === from.box && i === 0 || box === to.box && i === points.length - 2 ? crosses : touches)(points[i]!, point, box)))
    if (x2 > x1) {
      const middle = (x1 + x2) / 2
      const points: RoutePoint[] = [from.point, [middle, y1], [middle, y2], to.point]
      if (clear(points)) return compact(points)
    } else {
      const turns = [Math.min(from.box.top, to.box.top) - CLEARANCE, Math.max(from.box.bottom, to.box.bottom) + CLEARANCE]
        .sort((a, b) => Math.abs((y1 + y2) / 2 - a) - Math.abs((y1 + y2) / 2 - b))
      for (const y of turns) {
        const xOut = x1 + CLEARANCE, xIn = x2 - CLEARANCE
        const points: RoutePoint[] = [from.point, [xOut, y1], [xOut, y], [xIn, y], [xIn, y2], to.point]
        if (clear(points)) return compact(points)
      }
    }
    const route = (gap: number, search: () => ReturnType<typeof searchGrid>) => {
      const a = stub(from, gap), b = stub(to, gap)
      if (!canExit(from, a) || !canExit(to, b)) return
      const points = search()(a, b)
      return points && compact([from.point, ...points, to.point])
    }
    const result = route(CLEARANCE, () => comfortable ??= searchGrid(boxes, ports, CLEARANCE))
    if (result) return result
    // Keep every positive corridor open on the second pass, even if narrower than the preferred clearance.
    thin ||= Math.min(smallestGap(boxes.flatMap(box => [box.left, box.right])), smallestGap([
      ...boxes.flatMap(box => [box.top, box.bottom]), ...ports.map(port => port.point[1]),
    ]))
    return route(thin, () => tight ??= searchGrid(boxes, ports, thin))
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
