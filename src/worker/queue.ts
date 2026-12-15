import type { TrackMeta } from '../protocol.ts'

function shuffled<T>(items: readonly T[], rng: () => number): T[] {
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const raw = Math.floor(rng() * (i + 1))
    const j = Math.min(i, Math.max(0, raw))
    const tmp = copy[i]
    copy[i] = copy[j]
    copy[j] = tmp
  }
  return copy
}

export function createQueue(
  library: TrackMeta[],
  opts: { fillSec: number; startTrackId?: string | null; rng?: () => number },
): string[] {
  const { fillSec, startTrackId } = opts
  const rng = opts.rng ?? Math.random

  const valid = library.filter((t) => t.durationSec > 0)

  let start: TrackMeta | undefined
  if (startTrackId != null) {
    start = valid.find((t) => t.id === startTrackId)
    if (!start) throw new Error('unknown track')
  }

  if (valid.length === 0) return []
  if (!(fillSec > 0)) return start ? [start.id] : []

  const durationById = new Map(valid.map((t) => [t.id, t.durationSec]))

  const queue: string[] = []
  let total = 0
  if (start) {
    queue.push(start.id)
    total += start.durationSec
  }

  // First cycle is the library minus the start track (if any); later cycles
  // reshuffle the whole valid library.
  let pool: TrackMeta[] = start ? valid.filter((t) => t.id !== start.id) : [...valid]

  while (total < fillSec) {
    if (pool.length === 0) pool = [...valid]
    const cycle = shuffled(pool, rng)

    // No immediate repeat across a cycle boundary (library size > 1):
    // if the shuffled cycle would start with the previously queued track,
    // swap its first element with a later differing one.
    if (valid.length > 1 && queue.length > 0 && cycle.length > 1) {
      const lastId = queue[queue.length - 1]
      if (cycle[0].id === lastId) {
        const swapIndex = cycle.findIndex((t, idx) => idx > 0 && t.id !== lastId)
        if (swapIndex > 0) {
          const tmp = cycle[0]
          cycle[0] = cycle[swapIndex]
          cycle[swapIndex] = tmp
        }
      }
    }

    for (const track of cycle) {
      if (total >= fillSec) break
      queue.push(track.id)
      total += durationById.get(track.id) ?? track.durationSec
    }

    pool = [...valid]
  }

  return queue
}

export function shuffleUpcoming(
  queue: string[],
  currentIndex: number,
  rng: () => number = Math.random,
): string[] {
  const prefixLen = Math.min(queue.length, Math.max(0, currentIndex + 1))
  return [...queue.slice(0, prefixLen), ...shuffled(queue.slice(prefixLen), rng)]
}
