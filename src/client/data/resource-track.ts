export interface LatestSequence {
  latest: number
}

export function beginLatest(holder: LatestSequence): number {
  return ++holder.latest
}

export function isLatest(holder: LatestSequence, seq: number): boolean {
  return seq === holder.latest
}
