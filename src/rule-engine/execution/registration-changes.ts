export function registrationChanges<Key, Desired, Live>(
  current: ReadonlyMap<Key, Live>,
  desired: ReadonlyMap<Key, Desired>,
  reusable: (live: Live, wanted: Desired) => boolean,
) {
  const retained = new Map<Key, Live>()
  const removed = new Map<Key, Live>()
  for (const [key, live] of current) {
    const wanted = desired.get(key)
    if (wanted !== undefined && reusable(live, wanted)) retained.set(key, live)
    else removed.set(key, live)
  }
  const additions = new Map<Key, Desired>()
  for (const [key, wanted] of desired) {
    if (!retained.has(key)) additions.set(key, wanted)
  }
  return { retained, removed, additions }
}
