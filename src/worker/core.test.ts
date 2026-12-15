import { assert, test } from 'orca/testing'
import { MAX_CONSECUTIVE_IMMEDIATE_FAILURES, WorkerCore } from './core.ts'
import type { PlayerAdapter } from './player.ts'
import type { StateSnapshot, StoredSettings, TrackMeta } from '../protocol.ts'

class FakePlayer implements PlayerAdapter {
  readonly kind = 'fake'
  readonly id = 'fake-player'
  playCalls: string[] = []
  pauseCalls = 0
  resumeCalls = 0
  stopCalls = 0
  position = 0
  gainCalls: number[] = []
  rejectNextPlays = 0
  canPlayImpl: ((path: string) => boolean) | null = null
  private endedCb: ((err?: Error) => void) | null = null

  unplayableExtensions(): string[] {
    return []
  }
  canPlay(path: string): boolean {
    return this.canPlayImpl ? this.canPlayImpl(path) : true
  }
  async play(path: string): Promise<void> {
    this.playCalls.push(path)
    if (this.rejectNextPlays > 0) {
      this.rejectNextPlays -= 1
      throw new Error(`fake play failure: ${path}`)
    }
    this.position = 0
  }
  async pause(): Promise<void> {
    this.pauseCalls += 1
  }
  async resume(): Promise<void> {
    this.resumeCalls += 1
  }
  async stop(): Promise<void> {
    this.stopCalls += 1
  }
  async setVolume(gain: number): Promise<void> {
    this.gainCalls.push(gain)
  }
  positionSec(): number {
    return this.position
  }
  onEnded(cb: (err?: Error) => void): void {
    this.endedCb = cb
  }
  emitEnded(err?: Error): void {
    this.endedCb?.(err)
  }
  dispose(): void {}
}

function track(id: string, durationSec = 240): TrackMeta {
  return { id, title: id, artist: 'artist', durationSec, colorSeed: 1 }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

interface Harness {
  core: WorkerCore
  player: FakePlayer
  scanCalls: string[]
  saves: StoredSettings[]
  notifications: { title: string; body?: string }[]
  snapshots: StateSnapshot[]
  advance: (ms: number) => void
  nowMs: () => number
}

function makeHarness(
  opts: {
    settings?: Partial<StoredSettings>
    libraries?: Record<string, TrackMeta[]>
    onStateThrow?: boolean
    canPlay?: (path: string) => boolean
  } = {},
): Harness {
  const player = new FakePlayer()
  if (opts.canPlay) player.canPlayImpl = opts.canPlay
  let nowMs = 1_000_000
  let stored: StoredSettings = {
    folderPath: '/music',
    durationMin: 10,
    pauseMusicAtEnd: true,
    volume: 70,
    muted: false,
    ...opts.settings,
  }
  const libraries = opts.libraries ?? {
    '/music': [track('a.mp3'), track('b.mp3'), track('c.mp3')],
    '/other': [track('x.mp3', 100), track('y.mp3', 100)],
  }
  const scanCalls: string[] = []
  const saves: StoredSettings[] = []
  const notifications: { title: string; body?: string }[] = []
  const snapshots: StateSnapshot[] = []

  const core = new WorkerCore({
    player,
    now: () => nowMs,
    loadSettings: async () => ({ ...stored }),
    saveSettings: async (s) => {
      stored = { ...s }
      saves.push({ ...s })
    },
    scan: async (folder) => {
      scanCalls.push(folder)
      return { tracks: (libraries[folder] ?? []).map((t) => ({ ...t })), skipped: 0 }
    },
    onState: (s) => {
      snapshots.push(s)
      if (opts.onStateThrow) throw new Error('panel gone')
    },
    notify: (title, body) => {
      notifications.push(body === undefined ? { title } : { title, body })
    },
  })

  return {
    core,
    player,
    scanCalls,
    saves,
    notifications,
    snapshots,
    advance: (ms) => {
      nowMs += ms
    },
    nowMs: () => nowMs,
  }
}

test('init loads persisted settings and scans the folder', async () => {
  const h = makeHarness({ settings: { durationMin: 15, pauseMusicAtEnd: false } })
  const state = await h.core.init()
  assert.equal(state.status, 'idle')
  assert.equal(state.settings.durationMin, 15)
  assert.equal(state.settings.pauseMusicAtEnd, false)
  assert.equal(state.sessionDurationMin, 15)
  assert.equal(state.remainingSec, 900)
  assert.equal(state.library.length, 3)
  assert.deepEqual(h.scanCalls, ['/music'])
  assert.equal(state.activeFolderPath, '/music')
})

test('play starts timer and track together', async () => {
  const h = makeHarness()
  await h.core.init()
  const startedAt = h.nowMs()
  const state = await h.core.play()
  assert.equal(state.status, 'playing')
  assert.equal(state.sessionDurationMin, 10)
  assert.equal(state.endsAtEpochMs, startedAt + 600_000)
  assert.equal(state.remainingSec, 600)
  assert.equal(h.player.playCalls.length, 1)
  assert.notEqual(state.currentTrackId, null)
  assert.equal(h.player.playCalls[0], `/music/${state.currentTrackId}`)
  assert.equal(state.player.kind, 'fake')
})

test('play while already playing is a no-op', async () => {
  const h = makeHarness()
  await h.core.init()
  const first = await h.core.play()
  h.advance(30_000)
  const second = await h.core.play()
  assert.equal(second.status, 'playing')
  assert.equal(second.endsAtEpochMs, first.endsAtEpochMs)
  assert.equal(h.player.playCalls.length, 1)
})

test('togglePlay pauses timer and player and freezes remainingSec', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.play()
  h.advance(90_000)
  const paused = await h.core.togglePlay()
  assert.equal(paused.status, 'paused')
  assert.equal(paused.remainingSec, 510)
  assert.equal(paused.endsAtEpochMs, null)
  assert.equal(h.player.pauseCalls, 1)
  h.advance(120_000)
  const later = h.core.getState()
  assert.equal(later.status, 'paused')
  assert.equal(later.remainingSec, 510)
})

test('resume re-anchors endsAt from the frozen remaining time', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.play()
  h.advance(90_000)
  await h.core.togglePlay()
  h.advance(30_000)
  const resumed = await h.core.togglePlay()
  assert.equal(resumed.status, 'playing')
  assert.equal(resumed.endsAtEpochMs, h.nowMs() + 510_000)
  assert.equal(resumed.remainingSec, 510)
  assert.equal(h.player.resumeCalls, 1)
  assert.equal(h.player.playCalls.length, 1)
})

test('play() while paused resumes', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.play()
  h.advance(60_000)
  await h.core.togglePlay()
  const resumed = await h.core.play()
  assert.equal(resumed.status, 'playing')
  assert.equal(resumed.endsAtEpochMs, h.nowMs() + 540_000)
  assert.equal(h.player.resumeCalls, 1)
})

test('expiry with pause-at-end pauses player, finishes, notifies once, late end does not advance', async () => {
  const h = makeHarness()
  await h.core.init()
  const playing = await h.core.play()
  const trackId = playing.currentTrackId
  h.advance(600_000)
  h.core.tick()
  const finished = h.core.getState()
  assert.equal(finished.status, 'finished')
  assert.equal(finished.remainingSec, 0)
  assert.equal(finished.endsAtEpochMs, null)
  assert.equal(h.player.pauseCalls, 1)
  assert.equal(h.notifications.length, 1)
  assert.equal(h.notifications[0].title, 'Focus session complete')
  // Second tick must not notify again.
  h.core.tick()
  assert.equal(h.notifications.length, 1)
  // A player-ended event arriving after expiry must not advance the queue.
  h.player.emitEnded()
  await flush()
  const after = h.core.getState()
  assert.equal(after.status, 'finished')
  assert.equal(after.currentTrackId, trackId)
  assert.equal(h.player.playCalls.length, 1)
})

test('expiry with toggle off leaves the player playing under transport control', async () => {
  const h = makeHarness({ settings: { pauseMusicAtEnd: false } })
  await h.core.init()
  const playing = await h.core.play()
  h.advance(600_000)
  h.core.tick()
  const finished = h.core.getState()
  assert.equal(finished.status, 'finished')
  assert.equal(finished.remainingSec, 0)
  assert.equal(h.player.pauseCalls, 0)
  assert.equal(h.notifications.length, 1)
  // Music keeps playing: a natural track end still advances the queue.
  h.player.emitEnded()
  await flush()
  const after = h.core.getState()
  assert.equal(after.status, 'finished')
  assert.equal(h.player.playCalls.length, 2)
  assert.notEqual(after.currentTrackId, playing.currentTrackId)
})

test('track end arriving at expiry before tick does not advance; tick then finishes', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.play()
  h.advance(600_000)
  h.player.emitEnded()
  await flush()
  assert.equal(h.player.playCalls.length, 1)
  h.core.tick()
  const finished = h.core.getState()
  assert.equal(finished.status, 'finished')
  assert.equal(h.player.pauseCalls, 1)
  assert.equal(h.notifications.length, 1)
})

test('pending empty folder applies at next session build and stops the old player', async () => {
  const h = makeHarness({
    libraries: {
      '/music': [track('a.mp3'), track('b.mp3'), track('c.mp3')],
      '/empty': [],
    },
  })
  await h.core.init()
  await h.core.play()
  h.advance(600_000)
  h.core.tick()
  assert.equal(h.core.getState().status, 'finished')
  assert.equal(h.player.pauseCalls, 1)
  const scansBefore = h.scanCalls.length
  await h.core.setFolder('/empty')
  // Finished is not idle: stored only, no rescan yet.
  assert.equal(h.scanCalls.length, scansBefore)
  const state = await h.core.play()
  assert.equal(state.status, 'idle')
  assert.equal(state.activeFolderPath, '/empty')
  assert.equal(state.library.length, 0)
  assert.equal(h.player.stopCalls, 1)
  assert.deepEqual(h.scanCalls.slice(scansBefore), ['/empty'])
})

test('play from finished (toggle off, music playing) starts a fresh session', async () => {
  const h = makeHarness({ settings: { pauseMusicAtEnd: false } })
  await h.core.init()
  await h.core.play()
  h.advance(600_000)
  h.core.tick()
  assert.equal(h.core.getState().status, 'finished')
  const restarted = await h.core.play()
  assert.equal(restarted.status, 'playing')
  assert.equal(restarted.endsAtEpochMs, h.nowMs() + 600_000)
  assert.equal(restarted.remainingSec, 600)
  assert.equal(h.player.playCalls.length, 2)
})

test('setPauseAtEnd applies live at expiry', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.play()
  h.advance(300_000)
  const changed = await h.core.setPauseAtEnd(false)
  assert.equal(changed.settings.pauseMusicAtEnd, false)
  h.advance(300_000)
  h.core.tick()
  assert.equal(h.core.getState().status, 'finished')
  assert.equal(h.player.pauseCalls, 0)
  assert.equal(h.notifications.length, 1)
})

test('mid-session setDurationMin resets the clock to the new length and keeps the current track playing', async () => {
  const h = makeHarness()
  await h.core.init()
  const playing = await h.core.play()
  h.advance(60_000)
  const changed = await h.core.setDurationMin(25)
  assert.equal(changed.settings.durationMin, 25)
  assert.equal(changed.sessionDurationMin, 25)
  assert.equal(changed.endsAtEpochMs, h.nowMs() + 1500_000)
  assert.equal(changed.remainingSec, 1500)
  assert.equal(changed.status, 'playing')
  // Music is untouched: same track, no restart.
  assert.equal(changed.currentTrackId, playing.currentTrackId)
  assert.equal(h.player.playCalls.length, 1)
})

test('paused setDurationMin resets remaining to the new length and stays paused', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.play()
  await h.core.togglePlay()
  h.advance(60_000)
  const changed = await h.core.setDurationMin(5)
  assert.equal(changed.status, 'paused')
  assert.equal(changed.sessionDurationMin, 5)
  assert.equal(changed.remainingSec, 300)
  assert.equal(h.player.resumeCalls, 0)
  const resumed = await h.core.togglePlay()
  assert.equal(resumed.endsAtEpochMs, h.nowMs() + 300_000)
})

test('finished setDurationMin returns to idle at the new length', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.play()
  h.advance(600_000)
  h.core.tick()
  assert.equal(h.core.getState().status, 'finished')
  const changed = await h.core.setDurationMin(15)
  assert.equal(changed.status, 'idle')
  assert.equal(changed.sessionDurationMin, 15)
  assert.equal(changed.remainingSec, 900)
})

test('finished with music still playing (toggle off) setDurationMin restarts the clock and keeps music', async () => {
  const h = makeHarness({ settings: { pauseMusicAtEnd: false } })
  await h.core.init()
  const playing = await h.core.play()
  h.advance(600_000)
  h.core.tick()
  assert.equal(h.core.getState().status, 'finished')
  const changed = await h.core.setDurationMin(20)
  assert.equal(changed.status, 'playing')
  assert.equal(changed.remainingSec, 1200)
  assert.equal(changed.currentTrackId, playing.currentTrackId)
  assert.equal(h.player.playCalls.length, 1)
})

test('idle setDurationMin applies immediately', async () => {
  const h = makeHarness()
  await h.core.init()
  const changed = await h.core.setDurationMin(15)
  assert.equal(changed.sessionDurationMin, 15)
  assert.equal(changed.remainingSec, 900)
})

test('mid-session setFolder does not rescan until reset, then applies the pending folder', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.play()
  const scansBefore = h.scanCalls.length
  const changed = await h.core.setFolder('/other')
  assert.equal(changed.settings.folderPath, '/other')
  assert.equal(changed.activeFolderPath, '/music')
  assert.equal(changed.library.length, 3)
  assert.equal(h.scanCalls.length, scansBefore)
  const reset = await h.core.reset()
  assert.equal(reset.status, 'idle')
  assert.equal(reset.activeFolderPath, '/other')
  assert.deepEqual(h.scanCalls.slice(scansBefore), ['/other'])
  assert.equal(reset.library.length, 2)
  assert.equal(reset.library[0].id, 'x.mp3')
})

test('idle setFolder rescans immediately', async () => {
  const h = makeHarness()
  await h.core.init()
  const changed = await h.core.setFolder('/other')
  assert.equal(changed.activeFolderPath, '/other')
  assert.equal(changed.library.length, 2)
  assert.deepEqual(h.scanCalls, ['/music', '/other'])
})

test('reset aborts a playing session to idle and stops the player', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.play()
  h.advance(45_000)
  const scansBefore = h.scanCalls.length
  const reset = await h.core.reset()
  assert.equal(reset.status, 'idle')
  assert.equal(reset.currentTrackId, null)
  assert.equal(reset.endsAtEpochMs, null)
  assert.equal(reset.remainingSec, 600)
  assert.equal(h.player.stopCalls, 1)
  // Folder unchanged: no rescan on reset.
  assert.equal(h.scanCalls.length, scansBefore)
})

test('reset from finished with music playing stops the player', async () => {
  const h = makeHarness({ settings: { pauseMusicAtEnd: false } })
  await h.core.init()
  await h.core.play()
  h.advance(600_000)
  h.core.tick()
  assert.equal(h.player.stopCalls, 0)
  const reset = await h.core.reset()
  assert.equal(reset.status, 'idle')
  assert.equal(reset.currentTrackId, null)
  assert.equal(h.player.stopCalls, 1)
})

test('selectTrack while playing jumps playback, keeps endsAt', async () => {
  const h = makeHarness()
  await h.core.init()
  const playing = await h.core.play()
  h.advance(60_000)
  const jumped = await h.core.selectTrack('b.mp3')
  assert.equal(jumped.status, 'playing')
  assert.equal(jumped.currentTrackId, 'b.mp3')
  assert.equal(jumped.endsAtEpochMs, playing.endsAtEpochMs)
  assert.equal(jumped.remainingSec, 540)
  assert.equal(h.player.playCalls.length, 2)
  assert.equal(h.player.playCalls[1], '/music/b.mp3')
})

test('selectTrack while paused keeps remaining time, changes track, starts it on resume', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.play()
  h.advance(120_000)
  await h.core.togglePlay()
  h.player.position = 42
  const jumped = await h.core.selectTrack('c.mp3')
  assert.equal(jumped.status, 'paused')
  assert.equal(jumped.currentTrackId, 'c.mp3')
  assert.equal(jumped.remainingSec, 480)
  assert.equal(jumped.positionSec, 0)
  // No playback started while paused.
  assert.equal(h.player.playCalls.length, 1)
  const resumed = await h.core.togglePlay()
  assert.equal(resumed.status, 'playing')
  assert.equal(resumed.endsAtEpochMs, h.nowMs() + 480_000)
  assert.equal(h.player.playCalls.length, 2)
  assert.equal(h.player.playCalls[1], '/music/c.mp3')
  assert.equal(h.player.resumeCalls, 0)
})

test('selectTrack from idle builds a fresh session starting at that track', async () => {
  const h = makeHarness()
  await h.core.init()
  const state = await h.core.selectTrack('b.mp3')
  assert.equal(state.status, 'playing')
  assert.equal(state.currentTrackId, 'b.mp3')
  assert.equal(state.endsAtEpochMs, h.nowMs() + 600_000)
  assert.equal(h.player.playCalls[0], '/music/b.mp3')
})

test('selectTrack from finished builds a fresh session', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.play()
  h.advance(600_000)
  h.core.tick()
  assert.equal(h.core.getState().status, 'finished')
  const state = await h.core.selectTrack('c.mp3')
  assert.equal(state.status, 'playing')
  assert.equal(state.currentTrackId, 'c.mp3')
  assert.equal(state.endsAtEpochMs, h.nowMs() + 600_000)
  assert.equal(state.remainingSec, 600)
})

test('selectTrack with an unknown id throws and leaves state untouched', async () => {
  const h = makeHarness()
  await h.core.init()
  let caught: unknown = null
  try {
    await h.core.selectTrack('nope.mp3')
  } catch (err) {
    caught = err
  }
  assert.equal(caught instanceof Error, true)
  assert.equal((caught as Error).message, 'unknown track')
  const state = h.core.getState()
  assert.equal(state.status, 'idle')
  assert.equal(state.currentTrackId, null)
  assert.equal(h.player.playCalls.length, 0)
})

test('natural track end auto-advances while playing without touching the timer', async () => {
  const h = makeHarness()
  await h.core.init()
  const playing = await h.core.play()
  h.player.emitEnded()
  await flush()
  const state = h.core.getState()
  assert.equal(state.status, 'playing')
  assert.equal(state.endsAtEpochMs, playing.endsAtEpochMs)
  assert.equal(h.player.playCalls.length, 2)
  assert.notEqual(state.currentTrackId, playing.currentTrackId)
})

test('natural end of the last queued track reshuffles a new cycle while the session runs', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.play()
  await h.core.next()
  const last = await h.core.next()
  assert.equal(h.player.playCalls.length, 3)
  h.player.emitEnded()
  await flush()
  const state = h.core.getState()
  assert.equal(state.status, 'playing')
  assert.equal(h.player.playCalls.length, 4)
  assert.notEqual(state.currentTrackId, last.currentTrackId)
})

test('next and previous move within the queue without touching the timer', async () => {
  const h = makeHarness()
  await h.core.init()
  const playing = await h.core.play()
  const firstId = playing.currentTrackId
  const next = await h.core.next()
  assert.equal(next.status, 'playing')
  assert.equal(next.endsAtEpochMs, playing.endsAtEpochMs)
  assert.notEqual(next.currentTrackId, firstId)
  const prev = await h.core.previous()
  assert.equal(prev.currentTrackId, firstId)
  assert.equal(prev.endsAtEpochMs, playing.endsAtEpochMs)
  assert.equal(h.player.playCalls.length, 3)
})

test('shuffle keeps the current track and timer untouched', async () => {
  const h = makeHarness()
  await h.core.init()
  const playing = await h.core.play()
  const shuffled = await h.core.shuffle()
  assert.equal(shuffled.currentTrackId, playing.currentTrackId)
  assert.equal(shuffled.endsAtEpochMs, playing.endsAtEpochMs)
  assert.equal(shuffled.status, 'playing')
})

test('player play-error skips to the next track', async () => {
  const h = makeHarness()
  await h.core.init()
  h.player.rejectNextPlays = 1
  const state = await h.core.play()
  assert.equal(state.status, 'playing')
  assert.equal(h.player.playCalls.length, 2)
  assert.equal(state.currentTrackId, h.player.playCalls[1].replace('/music/', ''))
  assert.equal(state.endsAtEpochMs, h.nowMs() + 600_000)
})

test('play errors exhausting the queue give up to idle', async () => {
  const h = makeHarness()
  await h.core.init()
  h.player.rejectNextPlays = 99
  const state = await h.core.play()
  assert.equal(state.status, 'idle')
  assert.equal(state.currentTrackId, null)
  assert.equal(state.endsAtEpochMs, null)
  assert.equal(h.player.playCalls.length, 3)
  assert.equal(h.player.stopCalls, 1)
})

test('session works with no panel attached (onState consumer throwing)', async () => {
  const h = makeHarness({ onStateThrow: true })
  await h.core.init()
  const playing = await h.core.play()
  assert.equal(playing.status, 'playing')
  h.advance(600_000)
  h.core.tick()
  const state = h.core.getState()
  assert.equal(state.status, 'finished')
  assert.equal(h.notifications.length, 1)
})

test('positionSec comes from the player for the started track', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.play()
  h.player.position = 42
  assert.equal(h.core.getState().positionSec, 42)
})

test('play with an empty library stays idle', async () => {
  const h = makeHarness({
    settings: { folderPath: '' },
    libraries: { '': [] },
  })
  const init = await h.core.init()
  assert.equal(init.status, 'idle')
  assert.deepEqual(h.scanCalls, [])
  const state = await h.core.play()
  assert.equal(state.status, 'idle')
  assert.equal(state.endsAtEpochMs, null)
  assert.equal(h.player.playCalls.length, 0)
})

test('play excludes unplayable tracks from the queue while the library snapshot stays full', async () => {
  const h = makeHarness({
    libraries: {
      '/music': [track('a.mp3'), track('b.ogg'), track('c.mp3'), track('d.ogg')],
    },
    canPlay: (p) => !p.endsWith('.ogg'),
  })
  const init = await h.core.init()
  // Display library is the full scanned library, unplayable tracks included.
  assert.deepEqual(
    init.library.map((t) => t.id),
    ['a.mp3', 'b.ogg', 'c.mp3', 'd.ogg'],
  )
  const playing = await h.core.play()
  assert.equal(playing.status, 'playing')
  assert.equal(playing.currentTrackId?.endsWith('.mp3'), true)
  // Advance naturally several times (past the first queue into appended
  // cycles): no spawn may ever target an unplayable track.
  for (let i = 0; i < 4; i += 1) {
    h.player.emitEnded()
    await flush()
  }
  const state = h.core.getState()
  assert.equal(state.status, 'playing')
  assert.equal(h.player.playCalls.length, 5)
  assert.equal(
    h.player.playCalls.every((p) => p.endsWith('.mp3')),
    true,
  )
  assert.equal(state.library.length, 4)
})

test('all-unplayable library settles to idle on play with bounded (zero) play attempts', async () => {
  const h = makeHarness({
    libraries: { '/music': [track('a.ogg'), track('b.ogg')] },
    canPlay: (p) => !p.endsWith('.ogg'),
  })
  const init = await h.core.init()
  assert.equal(init.library.length, 2)
  const state = await h.core.play()
  assert.equal(state.status, 'idle')
  assert.equal(state.currentTrackId, null)
  assert.equal(state.endsAtEpochMs, null)
  // Known-unplayable candidates are filtered before any spawn.
  assert.equal(h.player.playCalls.length, 0)
  assert.equal(h.player.playCalls.length <= MAX_CONSECUTIVE_IMMEDIATE_FAILURES, true)
  assert.equal(h.notifications.length, 0)
  // No timer expiry lurking behind the idle state either.
  h.advance(600_000)
  h.core.tick()
  assert.equal(h.core.getState().status, 'idle')
  assert.equal(h.notifications.length, 0)
  assert.equal(h.player.playCalls.length, 0)
})

test('explicitly selected unplayable track stays first, then advances to playable tracks', async () => {
  const h = makeHarness({
    libraries: { '/music': [track('a.mp3'), track('b.ogg'), track('c.mp3')] },
    canPlay: (p) => !p.endsWith('.ogg'),
  })
  await h.core.init()
  const state = await h.core.selectTrack('b.ogg')
  // User intent: the selected track goes first despite being unplayable.
  assert.equal(state.status, 'playing')
  assert.equal(state.currentTrackId, 'b.ogg')
  assert.equal(h.player.playCalls[0], '/music/b.ogg')
  // Its immediate error end advances into the playable-filtered queue
  // (one bounded failure, below the breaker threshold).
  h.player.emitEnded(new Error('cannot decode'))
  await flush()
  const after = h.core.getState()
  assert.equal(after.status, 'playing')
  assert.equal(after.currentTrackId?.endsWith('.mp3'), true)
  assert.equal(h.player.playCalls[1].endsWith('.mp3'), true)
  assert.equal(h.notifications.length, 0)
})

test('error-ended advances below threshold like natural end, and natural end resets the failure streak', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.play()
  // Immediate error end (frozen fake clock): streak 1, still advances.
  h.player.emitEnded(new Error('decode failed'))
  await flush()
  assert.equal(h.core.getState().status, 'playing')
  assert.equal(h.player.playCalls.length, 2)
  // Natural end: advances and resets the streak.
  h.player.emitEnded()
  await flush()
  assert.equal(h.player.playCalls.length, 3)
  // Two more immediate errors: streak reaches only 2 thanks to the reset
  // (without it the second of these would be the third and trip the breaker).
  h.player.emitEnded(new Error('decode failed'))
  await flush()
  h.player.emitEnded(new Error('decode failed'))
  await flush()
  const state = h.core.getState()
  assert.equal(state.status, 'playing')
  assert.equal(h.player.playCalls.length, 5)
  assert.equal(h.notifications.length, 0)
})

test('consecutive immediate error ends trip the breaker to idle with bounded spawns and no notification', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.play()
  assert.equal(h.player.playCalls.length, 1)
  for (let i = 0; i < MAX_CONSECUTIVE_IMMEDIATE_FAILURES; i += 1) {
    h.player.emitEnded(new Error('decode failed'))
    await flush()
  }
  const state = h.core.getState()
  assert.equal(state.status, 'idle')
  assert.equal(state.currentTrackId, null)
  assert.equal(state.endsAtEpochMs, null)
  // Play attempts bounded by the threshold: initial play + advances up to
  // the tripping error, and no respawn after tripping.
  assert.equal(h.player.playCalls.length, MAX_CONSECUTIVE_IMMEDIATE_FAILURES)
  assert.equal(h.player.stopCalls, 1)
  assert.equal(h.notifications.length, 0)
  h.player.emitEnded(new Error('decode failed'))
  await flush()
  assert.equal(h.player.playCalls.length, MAX_CONSECUTIVE_IMMEDIATE_FAILURES)
  // Giving up to idle is not a timer expiry: ticking past the old deadline
  // must not finish or notify.
  h.advance(600_000)
  h.core.tick()
  assert.equal(h.core.getState().status, 'idle')
  assert.equal(h.notifications.length, 0)
})

test('error end after the immediate window does not count toward the breaker', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.play()
  // First track plays for 2s (fake clock), then errors: not immediate.
  h.advance(2_000)
  h.player.emitEnded(new Error('late failure'))
  await flush()
  assert.equal(h.player.playCalls.length, 2)
  // Two immediate errors on the following tracks: streak 2, still playing.
  // (Had the late error counted, the streak would be 3 here and tripped.)
  h.player.emitEnded(new Error('decode failed'))
  await flush()
  h.player.emitEnded(new Error('decode failed'))
  await flush()
  const state = h.core.getState()
  assert.equal(state.status, 'playing')
  assert.equal(h.player.playCalls.length, 4)
  assert.equal(h.notifications.length, 0)
})

test('consecutive play rejections trip the breaker instead of spawning through a long queue', async () => {
  const tracks = Array.from({ length: 10 }, (_, i) => track(`t${i}.mp3`, 10))
  const h = makeHarness({ libraries: { '/music': tracks } })
  await h.core.init()
  h.player.rejectNextPlays = 99
  const state = await h.core.play()
  assert.equal(state.status, 'idle')
  assert.equal(state.currentTrackId, null)
  // The built queue holds ~60 entries; the breaker stops at the threshold.
  assert.equal(h.player.playCalls.length, MAX_CONSECUTIVE_IMMEDIATE_FAILURES)
  assert.equal(h.player.stopCalls, 1)
  assert.equal(h.notifications.length, 0)
})

// --- volume -------------------------------------------------------------------

function lastGain(h: Harness): number {
  return h.player.gainCalls[h.player.gainCalls.length - 1]
}

test('volume defaults to 70 unmuted and applies gain 0.7 at init', async () => {
  const h = makeHarness()
  const state = await h.core.init()
  assert.equal(state.settings.volume, 70)
  assert.equal(state.settings.muted, false)
  assert.equal(lastGain(h), 0.7)
})

test('setVolume persists and applies; toggleMute restores the previous level', async () => {
  const h = makeHarness()
  await h.core.init()
  const s1 = await h.core.setVolume(40)
  assert.equal(s1.settings.volume, 40)
  assert.equal(s1.settings.muted, false)
  assert.equal(lastGain(h), 0.4)
  assert.equal(h.saves[h.saves.length - 1].volume, 40)

  const s2 = await h.core.toggleMute()
  assert.equal(s2.settings.muted, true)
  assert.equal(s2.settings.volume, 40)
  assert.equal(lastGain(h), 0)

  const s3 = await h.core.toggleMute()
  assert.equal(s3.settings.muted, false)
  assert.equal(s3.settings.volume, 40)
  assert.equal(lastGain(h), 0.4)
})

test('setVolume(0) then toggleMute restores the last non-zero level, not the default', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.setVolume(40)
  const s1 = await h.core.setVolume(0)
  assert.equal(s1.settings.volume, 0)
  assert.equal(lastGain(h), 0)
  const s2 = await h.core.toggleMute()
  assert.equal(s2.settings.volume, 40)
  assert.equal(lastGain(h), 0.4)
})

test('track change reapplies the current gain', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.play()
  await h.core.setVolume(40)
  const playsBefore = h.player.playCalls.length
  h.player.emitEnded()
  await flush()
  assert.equal(h.player.playCalls.length, playsBefore + 1)
  assert.equal(lastGain(h), 0.4)
})

test('gain is kept across pause/resume', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.play()
  await h.core.setVolume(40)
  h.player.gainCalls.length = 0
  await h.core.togglePlay()
  await h.core.togglePlay()
  // Resume must not reset gain to the 70% default (no calls, or only 0.4).
  assert.equal(h.player.gainCalls.every((g) => g === 0.4), true)
})

test('persisted volume and muted survive init; unmute restores stored level', async () => {
  const h = makeHarness({ settings: { volume: 33, muted: true } })
  const s1 = await h.core.init()
  assert.equal(s1.settings.volume, 33)
  assert.equal(s1.settings.muted, true)
  assert.equal(lastGain(h), 0)
  const s2 = await h.core.toggleMute()
  assert.equal(s2.settings.volume, 33)
  assert.equal(lastGain(h), 0.33)
})

test('volume survives timer-end pause and fresh play after finish', async () => {
  const h = makeHarness()
  await h.core.init()
  await h.core.play()
  await h.core.setVolume(40)
  h.advance(600_000)
  h.core.tick()
  assert.equal(h.core.getState().status, 'finished')
  assert.equal(h.player.pauseCalls, 1)
  const again = await h.core.togglePlay()
  assert.equal(again.status, 'playing')
  assert.equal(lastGain(h), 0.4)
})

test('setVolume clamps out-of-range levels and caps gain at 1.0', async () => {
  const h = makeHarness()
  await h.core.init()
  const s1 = await h.core.setVolume(150)
  assert.equal(s1.settings.volume, 100)
  assert.equal(lastGain(h), 1)
  const s2 = await h.core.setVolume(-5)
  assert.equal(s2.settings.volume, 0)
  assert.equal(lastGain(h), 0)
})
