import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { env, platform } from 'node:process'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as worker from './main.ts'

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

test('openPanel command toggles the right sidebar when permitted', async () => {
  const host = mockHost({
    capabilities: ['storage:own', 'notifications:show', 'workspace:write'],
  })
  const mounted = await mountWorker(worker, { host })
  try {
    await mounted.command('openPanel')
    const calls = host.callsOf('commands.run') as Array<{ action: string }>
    assert.equal(calls.length, 1)
    assert.equal(calls[0].action, 'sidebar.right.toggle')
    assert.deepEqual(mounted.refusals, [])
  } finally {
    await mounted.deactivate()
  }
})
