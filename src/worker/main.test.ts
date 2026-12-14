import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { env, platform } from 'node:process'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as worker from './main.ts'
import { WorkerCore } from './core.ts'
import type { PlayerAdapter } from './player.ts'
import type { TrackMeta } from '../protocol.ts'

// The serialization seam main.ts wires around the player (see the
// ended-advancement tests below). mountWorker cannot inject a fake player
// into activate(), so those tests drive the same proxy + chain + WorkerCore
// composition directly with a fake adapter.
const {
  createSerialChain,
  EndedSerializingPlayer,
  supplementalPathDirs,
  composeProbeDirs,
  withSupplementalPathDirs,
  probeInDirs,
  pathProbe,
} = worker

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'pomo-main-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// Minimal PCM WAV (8 kHz mono 16-bit): music-metadata parses its header for
// duration/title without needing a real recording.
function wavBytes(seconds: number): Buffer {
  const sampleRate = 8000
  const dataSize = sampleRate * seconds * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  return buf
}

async function writeWav(root: string, rel: string, seconds = 2): Promise<void> {
  const full = join(root, rel)
  await mkdir(dirname(full), { recursive: true })
  await writeFile(full, wavBytes(seconds))
}

class GatedFakePlayer implements PlayerAdapter {
  readonly kind = 'fake'
  readonly id = 'fake-player'
  playCalls: string[] = []
  stopCalls = 0
  disposeCalls = 0
  emitEndedOnStop = false
  private activePlays = 0
  maxActivePlays = 0
  private gateArmed = false
  private releaseGate: (() => void) | null = null
  private endedCb: ((err?: Error) => void) | null = null

  unplayableExtensions(): string[] {
    return []
  }
  canPlay(): boolean {
    return true
  }
  armGate(): void {
    this.gateArmed = true
  }
  release(): void {
    this.releaseGate?.()
  }
  async play(path: string): Promise<void> {
    this.playCalls.push(path)
    this.activePlays += 1
    if (this.activePlays > this.maxActivePlays) this.maxActivePlays = this.activePlays
    if (this.gateArmed) {
      this.gateArmed = false
      await new Promise<void>((resolve) => {
        this.releaseGate = resolve
      })
    }
    this.activePlays -= 1
  }
  async pause(): Promise<void> {}
  async resume(): Promise<void> {}
  async stop(): Promise<void> {
    this.stopCalls += 1
    if (this.emitEndedOnStop) this.emitEnded()
  }
  positionSec(): number {
    return 0
  }
  onEnded(cb: (err?: Error) => void): void {
    this.endedCb = cb
  }
  emitEnded(): void {
    this.endedCb?.()
  }
  dispose(): void {
    this.disposeCalls += 1
  }
}

function fakeTrack(id: string): TrackMeta {
  return { id, title: id, artist: 'artist', durationSec: 240, colorSeed: 1 }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

// Mirrors main.ts composition: EndedSerializingPlayer around the raw player,
// core calls and ended advancements sharing one createSerialChain chain.
function makeEndedHarness() {
  const serial = createSerialChain()
  const raw = new GatedFakePlayer()
  let acceptingEnded = true
  const player = new EndedSerializingPlayer(raw, serial.enqueue, () => acceptingEnded)
  const core = new WorkerCore({
    player,
    now: () => 1_000_000,
    loadSettings: async () => ({ folderPath: '/music', durationMin: 10, pauseMusicAtEnd: true }),
    saveSettings: async () => {},
    scan: async () => ({
      tracks: [fakeTrack('a.mp3'), fakeTrack('b.mp3'), fakeTrack('c.mp3')],
      skipped: 0,
    }),
    onState: () => {},
    notify: () => {},
  })
  return {
    serial,
    raw,
    core,
    setAcceptingEnded: (value: boolean) => {
      acceptingEnded = value
    },
  }
}

test('getState returns default idle snapshot with empty storage', async () => {
  const mounted = await mountWorker(worker)
  try {
    const state = await mounted.request('getState', {})
    assert.equal(state.status, 'idle')
    assert.equal(state.settings.durationMin, 10)
    assert.equal(state.settings.pauseMusicAtEnd, true)
    assert.deepEqual(state.library, [])
  } finally {
    await mounted.deactivate()
  }
})

test('setFolder with a temp dir shows the scanned library and count', async () => {
  await withTempDir(async (dir) => {
    await writeWav(dir, 'one.wav')
    await writeWav(dir, 'sub/two.wav')
    await writeFile(join(dir, 'notes.txt'), 'not audio')

    const mounted = await mountWorker(worker)
    try {
      const state = await mounted.request('setFolder', { path: dir })
      assert.equal(state.settings.folderPath, dir)
      assert.equal(state.activeFolderPath, dir)
      assert.equal(state.library.length, 2)
      assert.deepEqual(
        state.library.map((t) => t.id),
        ['one.wav', 'sub/two.wav'],
      )
      assert.equal(state.library[0].durationSec, 2)
      assert.equal(state.skippedCount, 0)

      const again = await mounted.request('getState', {})
      assert.equal(again.library.length, 2)
      assert.deepEqual(mounted.refusals, [])
    } finally {
      await mounted.deactivate()
    }
  })
})

test('setDurationMin(15) persists through storage round-trip', async () => {
  const first = await mountWorker(worker)
  const host = first.host
  try {
    const state = await first.request('setDurationMin', { minutes: 15 })
    assert.equal(state.settings.durationMin, 15)
    assert.equal(host.data().storage.durationMin, 15)
    // The settings change is posted to panels as a state event.
    assert.equal(first.posts.length > 0, true)
    const lastPost = first.posts[first.posts.length - 1]
    assert.equal(lastPost.event, 'state')
    const postedDuration = (lastPost.payload as { settings: { durationMin: number } }).settings
      .durationMin
    assert.equal(postedDuration, 15)
  } finally {
    await first.deactivate()
  }

  const second = await mountWorker(worker, { host })
  try {
    const state = await second.request('getState', {})
    assert.equal(state.settings.durationMin, 15)
    assert.equal(state.sessionDurationMin, 15)
    assert.equal(state.remainingSec, 900)
  } finally {
    await second.deactivate()
  }
})

test('selectTrack with an unknown track rejects with a plain error message', async () => {
  await withTempDir(async (dir) => {
    await writeWav(dir, 'one.wav')
    const mounted = await mountWorker(worker)
    try {
      await mounted.request('setFolder', { path: dir })
      let caught: unknown = null
      try {
        await mounted.request('selectTrack', { trackId: 'nope.wav' })
      } catch (err) {
        caught = err
      }
      assert.notEqual(caught, null)
      const message = caught instanceof Error ? caught.message : String(caught)
      assert.match(message, /unknown track/)
      assert.equal(message.includes('\n    at '), false)
    } finally {
      await mounted.deactivate()
    }
  })
})

test('worker activates with no player available', async () => {
  // win32 always resolves to the windows-media built-in; the none player is
  // only reachable where PATH probing can find nothing (darwin/linux).
  if (platform === 'win32') return
  // Supplemental-dir probing (Finding 2) can legitimately find a Homebrew
  // mpv/ffplay even with an empty PATH, in which case the none player is
  // unreachable on this machine and the scenario does not apply.
  const supplementalDirs = composeProbeDirs(platform, homedir(), '')
  if (probeInDirs('mpv', supplementalDirs, platform)) return
  if (probeInDirs('ffplay', supplementalDirs, platform)) return
  const savedPath = env.PATH
  env.PATH = ''
  let mounted: Awaited<ReturnType<typeof mountWorker>> | null = null
  try {
    mounted = await mountWorker(worker)
  } finally {
    env.PATH = savedPath
  }
  try {
    const state = await mounted.request('getState', {})
    assert.equal(state.player.kind, 'none')
    // Defined empty-degraded handling: no backend, so the panel takes its
    // dedicated kind === 'none' branch rather than a degraded-formats list.
    assert.deepEqual(state.player.degraded, [])
    assert.equal(state.status, 'idle')
    assert.deepEqual(mounted.refusals, [])
  } finally {
    await mounted.deactivate()
  }
})

test('all panel handlers are registered and answer on an idle worker', async () => {
  const mounted = await mountWorker(worker)
  try {
    for (const name of ['play', 'togglePlay', 'next', 'previous', 'shuffle', 'reset'] as const) {
      const state = await mounted.request(name, {})
      assert.equal(state.status, 'idle', name)
    }
    const paused = await mounted.request('setPauseAtEnd', { value: false })
    assert.equal(paused.settings.pauseMusicAtEnd, false)
    assert.equal(mounted.host.data().storage.pauseMusicAtEnd, false)
    assert.deepEqual(mounted.refusals, [])
  } finally {
    await mounted.deactivate()
  }
})

test('openPanel command toggles the right sidebar with manifest capabilities', async () => {
  // No mockHost capability override: mountWorker defaults to the manifest's
  // declared capabilities, which include workspace:write for commands.run.
  const mounted = await mountWorker(worker)
  try {
    await mounted.command('openPanel')
    const calls = mounted.host.callsOf('commands.run') as Array<{ action: string }>
    assert.equal(calls.length, 1)
    assert.equal(calls[0].action, 'sidebar.right.toggle')
    assert.deepEqual(mounted.refusals, [])
  } finally {
    await mounted.deactivate()
  }
})

test('openPanel without workspace:write makes no commands.run call', async () => {
  const host = mockHost({ capabilities: ['storage:own', 'notifications:show'] })
  const mounted = await mountWorker(worker, { host })
  try {
    const result = await mounted.command('openPanel')
    assert.equal(typeof result, 'string')
    assert.deepEqual(host.callsOf('commands.run'), [])
    assert.deepEqual(mounted.refusals, [])
  } finally {
    await mounted.deactivate()
  }
})

test('ended event during a next handler awaiting play does not double-advance', async () => {
  const { serial, raw, core } = makeEndedHarness()
  await serial.enqueue(() => core.init())
  const started = await serial.enqueue(() => core.play())
  const firstTrack = started.currentTrackId
  assert.notEqual(firstTrack, null)
  assert.equal(raw.playCalls.length, 1)

  // Handler task: next() moves to the second track and awaits a gated play.
  raw.armGate()
  const nextPromise = serial.enqueue(() => core.next())
  await flush()
  assert.equal(raw.playCalls.length, 2)

  // The previous track's ended event arrives while that play is pending. It
  // must queue behind the handler on the chain, not advance concurrently.
  raw.emitEnded()
  await flush()
  assert.equal(raw.playCalls.length, 2)
  assert.equal(raw.maxActivePlays, 1)

  raw.release()
  const afterNext = await nextPromise
  assert.notEqual(afterNext.currentTrackId, firstTrack)

  // Now the queued advancement runs exactly one more step: three sequential
  // plays, never two in flight, three distinct tracks.
  await serial.settle()
  const finished = core.getState()
  assert.equal(finished.status, 'playing')
  assert.equal(raw.playCalls.length, 3)
  assert.equal(raw.maxActivePlays, 1)
  assert.notEqual(finished.currentTrackId, firstTrack)
  assert.notEqual(finished.currentTrackId, afterNext.currentTrackId)
})

test('ended event during deactivate does not advance after stop', async () => {
  const { serial, raw, core, setAcceptingEnded } = makeEndedHarness()
  await serial.enqueue(() => core.init())
  const started = await serial.enqueue(() => core.play())
  const firstTrack = started.currentTrackId
  assert.equal(raw.playCalls.length, 1)

  raw.emitEndedOnStop = true
  // main.ts deactivate() sequence: stop accepting ended events, settle the
  // chain, stop the player, dispose. The stop-triggered ended event must be
  // dropped, not resurrect playback.
  setAcceptingEnded(false)
  await serial.settle()
  await raw.stop()
  raw.dispose()
  await flush()
  await serial.settle()

  assert.equal(raw.stopCalls, 1)
  assert.equal(raw.disposeCalls, 1)
  assert.equal(raw.playCalls.length, 1)
  assert.equal(core.getState().currentTrackId, firstTrack)
})

test('supplementalPathDirs returns platform-correct dirs', () => {
  // Literal expectations assume a POSIX host for path joining (the dev
  // platform); win32 is asserted host-independently below via the empty list.
  if (platform !== 'win32') {
    assert.deepEqual(supplementalPathDirs('darwin', '/Users/test'), [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/Users/test/.local/bin',
    ])
    assert.deepEqual(supplementalPathDirs('linux', '/home/test'), [
      '/usr/local/bin',
      '/home/test/.local/bin',
    ])
    // No home dir: ~/.local/bin is omitted rather than invented.
    assert.deepEqual(supplementalPathDirs('darwin', null), ['/opt/homebrew/bin', '/usr/local/bin'])
    assert.deepEqual(supplementalPathDirs('linux', undefined), ['/usr/local/bin'])
  }
  assert.deepEqual(supplementalPathDirs('win32', '/Users/test'), [])
  assert.deepEqual(supplementalPathDirs('freebsd', '/home/test'), [])
})

test('composeProbeDirs prepends supplemental dirs to PATH segments and dedupes', () => {
  if (platform !== 'win32') {
    assert.deepEqual(composeProbeDirs('darwin', '/Users/test', '/usr/bin:/opt/homebrew/bin:/bin'), [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/Users/test/.local/bin',
      '/usr/bin',
      '/bin',
    ])
    assert.deepEqual(composeProbeDirs('linux', '/home/test', ''), [
      '/usr/local/bin',
      '/home/test/.local/bin',
    ])
  }
  assert.deepEqual(composeProbeDirs('win32', 'C:\\Users\\test', 'C:\\Windows;C:\\bin'), [
    'C:\\Windows',
    'C:\\bin',
  ])
})

test('withSupplementalPathDirs prepends only existing supplemental dirs', () => {
  if (platform === 'win32') return
  const onlyBrew = (dir: string) => dir === '/opt/homebrew/bin'
  assert.equal(
    withSupplementalPathDirs('/usr/bin:/bin', 'darwin', '/Users/test', onlyBrew),
    '/opt/homebrew/bin:/usr/bin:/bin',
  )
  // Nothing supplemental exists: PATH is unchanged apart from normalization.
  assert.equal(
    withSupplementalPathDirs('/usr/bin:/bin', 'darwin', '/Users/test', () => false),
    '/usr/bin:/bin',
  )
  assert.equal(
    withSupplementalPathDirs('', 'linux', '/home/test', () => true),
    '/usr/local/bin:/home/test/.local/bin',
  )
  // Already-augmented PATH does not grow duplicates.
  assert.equal(
    withSupplementalPathDirs('/usr/local/bin:/usr/bin', 'linux', '/home/test', () => true),
    '/usr/local/bin:/home/test/.local/bin:/usr/bin',
  )
})

test('probe finds a binary that exists only in a supplemental dir', async () => {
  if (platform === 'win32') return
  await withTempDir(async (home) => {
    const bin = join(home, '.local', 'bin')
    await mkdir(bin, { recursive: true })
    const exe = join(bin, 'pomo-probe-only-cmd')
    await writeFile(exe, '#!/bin/sh\n')
    await chmod(exe, 0o755)

    // Not in any probed dir yet.
    assert.equal(probeInDirs('pomo-probe-only-cmd', [], platform), false)

    // Wire it exactly as production does in activate(): augment env.PATH
    // with existing supplemental dirs (temp home lands in ~/.local/bin),
    // then the real PATH probe resolves the bare command name.
    const savedPath = env.PATH
    try {
      env.PATH = withSupplementalPathDirs('', platform, home)
      assert.equal(env.PATH.split(':').includes(bin), true)
      assert.equal(pathProbe('pomo-probe-only-cmd'), true)
    } finally {
      env.PATH = savedPath
    }
  })
})
