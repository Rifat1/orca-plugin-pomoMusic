import { assert, test } from 'orca/testing'
import { createQueue, shuffleUpcoming } from './queue.ts'
import type { TrackMeta } from '../protocol.ts'

// Deterministic seeded rng (mulberry32) so shuffles are reproducible.
function seededRng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function track(id: string, durationSec: number): TrackMeta {
  return { id, title: id, artist: 'artist', durationSec, colorSeed: 1 }
}

function totalDuration(queue: string[], library: TrackMeta[]): number {
  const byId = new Map(library.map((t) => [t.id, t.durationSec]))
  return queue.reduce((sum, id) => sum + (byId.get(id) ?? 0), 0)
}

test('createQueue takes tracks until cumulative duration reaches fillSec', () => {
  const library = [track('a', 240), track('b', 240), track('c', 240), track('d', 240)]
  const queue = createQueue(library, { fillSec: 600, rng: seededRng(42) })
  assert.equal(queue.length, 3)
  assert.equal(totalDuration(queue, library) >= 600, true)
  // First cycle tracks are distinct (no repeats before library exhausted).
  assert.equal(new Set(queue).size, queue.length)
})

test('createQueue repeats a single track until fillSec is reached', () => {
  // Note: brief says "(3 entries)" for 180s/fillSec 600, but 3*180=540 < 600;
  // the binding invariant is cumulative >= fillSec, so 4 entries (720s).
  const library = [track('only', 180)]
  const queue = createQueue(library, { fillSec: 600, rng: seededRng(7) })
  assert.equal(queue.every((id) => id === 'only'), true)
  assert.equal(queue.length, 4)
  assert.equal(totalDuration(queue, library) >= 600, true)
  assert.equal(totalDuration(queue, library) - 180 < 600, true)
})

test('createQueue has no adjacent repeats across cycle boundaries with two tracks', () => {
  const library = [track('a', 200), track('b', 200)]
  // fillSec 600 needs 3 tracks, crossing a cycle boundary.
  const queue = createQueue(library, { fillSec: 600, rng: seededRng(123) })
  assert.equal(queue.length, 3)
  for (let i = 1; i < queue.length; i += 1) {
    assert.notEqual(queue[i], queue[i - 1])
  }
  // Longer fill crosses multiple boundaries; invariant must hold throughout.
  const longQueue = createQueue(library, { fillSec: 2000, rng: seededRng(999) })
  assert.equal(longQueue.length, 10)
  for (let i = 1; i < longQueue.length; i += 1) {
    assert.notEqual(longQueue[i], longQueue[i - 1])
  }
})

test('createQueue puts startTrackId first and includes the shuffled rest', () => {
  const library = [track('a', 240), track('b', 240), track('c', 240), track('d', 240)]
  const queue = createQueue(library, {
    fillSec: 960,
    startTrackId: 'c',
    rng: seededRng(5),
  })
  assert.equal(queue[0], 'c')
  assert.equal(queue.length, 4)
  assert.deepEqual([...queue].sort(), ['a', 'b', 'c', 'd'])
})

test('createQueue throws Error("unknown track") for an absent startTrackId', () => {
  const library = [track('a', 240)]
  let caught: unknown = null
  try {
    createQueue(library, { fillSec: 600, startTrackId: 'missing', rng: seededRng(1) })
  } catch (err) {
    caught = err
  }
  assert.equal(caught instanceof Error, true)
  assert.equal((caught as Error).message, 'unknown track')
})

test('createQueue excludes zero and negative duration tracks', () => {
  const library = [track('zero', 0), track('neg', -30), track('good', 300)]
  const queue = createQueue(library, { fillSec: 600, rng: seededRng(3) })
  assert.deepEqual(queue, ['good', 'good'])
})

test('createQueue on empty library returns []', () => {
  assert.deepEqual(createQueue([], { fillSec: 600, rng: seededRng(1) }), [])
  assert.deepEqual(
    createQueue([track('zero', 0)], { fillSec: 600, rng: seededRng(1) }),
    [],
  )
})

test('createQueue does not mutate the library array', () => {
  const library = [track('a', 100), track('b', 100), track('c', 100)]
  const before = library.map((t) => t.id)
  createQueue(library, { fillSec: 300, startTrackId: 'b', rng: seededRng(11) })
  assert.deepEqual(
    library.map((t) => t.id),
    before,
  )
})

test('createQueue never repeats adjacently across many seeds (library size > 1)', () => {
  const library = [track('a', 100), track('b', 150), track('c', 200)]
  for (let seed = 0; seed < 50; seed += 1) {
    const queue = createQueue(library, { fillSec: 2000, rng: seededRng(seed) })
    assert.equal(totalDuration(queue, library) >= 2000, true)
    for (let i = 1; i < queue.length; i += 1) {
      assert.notEqual(queue[i], queue[i - 1])
    }
    const withStart = createQueue(library, {
      fillSec: 2000,
      startTrackId: 'b',
      rng: seededRng(seed),
    })
    assert.equal(withStart[0], 'b')
    for (let i = 1; i < withStart.length; i += 1) {
      assert.notEqual(withStart[i], withStart[i - 1])
    }
  }
})

test('shuffleUpcoming leaves prefix up to currentIndex untouched and preserves multiset', () => {
  const queue = ['a', 'b', 'c', 'd', 'e', 'f']
  const shuffled = shuffleUpcoming(queue, 2, seededRng(21))
  assert.deepEqual(shuffled.slice(0, 3), ['a', 'b', 'c'])
  assert.deepEqual([...shuffled].sort(), [...queue].sort())
  assert.deepEqual([...shuffled.slice(3)].sort(), ['d', 'e', 'f'])
  // Input untouched.
  assert.deepEqual(queue, ['a', 'b', 'c', 'd', 'e', 'f'])
})

test('shuffleUpcoming with currentIndex at end is a no-op copy', () => {
  const queue = ['a', 'b', 'c']
  const shuffled = shuffleUpcoming(queue, 2, seededRng(4))
  assert.deepEqual(shuffled, ['a', 'b', 'c'])
  assert.notEqual(shuffled, queue)
})
