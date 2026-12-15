import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { assert, test } from 'orca/testing'
import { SUPPORTED_EXTENSIONS } from './library.ts'
import { detectPlayer } from './player.ts'
import { MpvPlayer } from './players/mpv.ts'
import { FfplayPlayer } from './players/ffplay.ts'
import { GStreamerPlayer } from './players/gstreamer.ts'
import { WindowsMediaPlayer } from './players/windows.ts'

function probeFor(present: string[]): (cmd: string) => boolean {
  return (cmd: string) => present.includes(cmd)
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10))
}

interface FakeChild extends EventEmitter {
  stdin: PassThrough & { written: string[] }
  stdout: PassThrough
  stderr: PassThrough
  killed: boolean
  signals: string[]
  kill: (signal?: string) => boolean
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild
  const stdin = new PassThrough() as FakeChild['stdin']
  stdin.written = []
  const origWrite = stdin.write.bind(stdin)
  stdin.write = ((chunk: unknown, ...rest: unknown[]) => {
    stdin.written.push(String(chunk))
    return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest)
  }) as FakeChild['stdin']['write']
  child.stdin = stdin
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.killed = false
  child.signals = []
  child.kill = (signal?: string) => {
    const sig = signal ?? 'SIGTERM'
    child.signals.push(sig)
    child.killed = true
    // Stop/continue signals freeze/resume a real process; they do not exit it.
    if (sig !== 'SIGSTOP' && sig !== 'SIGCONT') child.emit('exit', 0, null)
    return true
  }
  return child
}

// --- detectPlayer precedence ------------------------------------------------

test('detectPlayer prefers mpv when both mpv and ffplay are present', () => {
  const player = detectPlayer(probeFor(['mpv', 'ffplay']), 'darwin')
  assert.notEqual(player, null)
  assert.equal(player?.kind, 'mpv')
  player?.dispose()
})

test('detectPlayer falls back to ffplay when mpv is absent', () => {
  const player = detectPlayer(probeFor(['ffplay']), 'darwin')
  assert.equal(player?.kind, 'ffplay')
  player?.dispose()
})

test('detectPlayer falls back to afplay on darwin when neither mpv nor ffplay exists', () => {
  const player = detectPlayer(probeFor(['afplay']), 'darwin')
  assert.equal(player?.kind, 'afplay')
  player?.dispose()
})

test('detectPlayer returns null on darwin when afplay is also absent', () => {
  assert.equal(detectPlayer(probeFor([]), 'darwin'), null)
})

test('detectPlayer falls back to gstreamer on linux', () => {
  const player = detectPlayer(probeFor(['gst-play-1.0']), 'linux')
  assert.equal(player?.kind, 'gstreamer')
  player?.dispose()
})

test('detectPlayer returns null on linux when gst-play-1.0 is absent', () => {
  assert.equal(detectPlayer(probeFor([]), 'linux'), null)
})

test('detectPlayer falls back to windows-media on win32', () => {
  const player = detectPlayer(probeFor([]), 'win32')
  assert.equal(player?.kind, 'windows-media')
  player?.dispose()
})

test('detectPlayer returns null on an unknown platform with nothing present', () => {
  assert.equal(detectPlayer(probeFor([]), 'freebsd'), null)
})

// --- canPlay matrix -----------------------------------------------------------

test('afplay cannot play ogg/opus/wma but plays the AVFoundation formats', () => {
  const player = detectPlayer(probeFor(['afplay']), 'darwin')
  assert.notEqual(player, null)
  if (!player) return
  try {
    assert.deepEqual(player.unplayableExtensions(), ['.ogg', '.opus', '.wma'])
    assert.equal(player.canPlay('/music/song.ogg'), false)
    assert.equal(player.canPlay('/music/song.opus'), false)
    assert.equal(player.canPlay('/music/song.wma'), false)
    for (const ext of ['.mp3', '.flac', '.m4a', '.wav', '.aac', '.aif', '.aiff']) {
      assert.equal(player.canPlay(`/music/song${ext}`), true, ext)
      assert.equal(player.canPlay(`/music/SONG${ext.toUpperCase()}`), true, `upper ${ext}`)
    }
  } finally {
    player.dispose()
  }
})

test('mpv and ffplay accept every supported extension', () => {
  const mpv = detectPlayer(probeFor(['mpv', 'ffplay']), 'linux')
  const ffplay = detectPlayer(probeFor(['ffplay']), 'linux')
  assert.notEqual(mpv, null)
  assert.notEqual(ffplay, null)
  if (!mpv || !ffplay) return
  try {
    assert.deepEqual(mpv.unplayableExtensions(), [])
    assert.deepEqual(ffplay.unplayableExtensions(), [])
    for (const ext of SUPPORTED_EXTENSIONS) {
      assert.equal(mpv.canPlay(`/music/song${ext}`), true, `mpv ${ext}`)
      assert.equal(ffplay.canPlay(`/music/song${ext}`), true, `ffplay ${ext}`)
    }
  } finally {
    mpv.dispose()
    ffplay.dispose()
  }
})

test('windows-media cannot play ogg/opus', () => {
  const player = detectPlayer(probeFor([]), 'win32')
  assert.notEqual(player, null)
  if (!player) return
  try {
    assert.equal(player.canPlay('/music/song.ogg'), false)
    assert.equal(player.canPlay('/music/song.opus'), false)
    assert.equal(player.canPlay('/music/song.mp3'), true)
    assert.equal(player.canPlay('/music/song.wma'), true)
  } finally {
    player.dispose()
  }
})

test('canPlay rejects unsupported extensions and extensionless paths', () => {
  const player = detectPlayer(probeFor(['mpv']), 'linux')
  assert.notEqual(player, null)
  if (!player) return
  try {
    assert.equal(player.canPlay('/music/notes.txt'), false)
    assert.equal(player.canPlay('/music/noext'), false)
  } finally {
    player.dispose()
  }
})

// --- mpv IPC adapter against a fake socket server -----------------------------

test('mpv adapter sends loadfile/pause over IPC, tracks time-pos, ends on EOF + close', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pomo-mpv-'))
  const sockPath = join(dir, 'mpv.sock')
  const received: Array<Record<string, unknown>> = []
  let serverSocket: import('node:net').Socket | null = null

  const server = createServer((socket) => {
    serverSocket = socket
    let buf = ''
    socket.on('data', (chunk) => {
      buf += chunk.toString()
      let idx: number
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 1)
        if (line.trim()) {
          try {
            received.push(JSON.parse(line) as Record<string, unknown>)
          } catch {
            // ignore partial/garbage lines in the double
          }
        }
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(sockPath, resolve))

  const child = fakeChild()
  const spawnCalls: Array<{ cmd: string; args: string[] }> = []
  const fakeSpawn = ((cmd: string, args: string[]) => {
    spawnCalls.push({ cmd, args })
    return child
  }) as unknown as typeof spawn

  const player = new MpvPlayer({ spawnFn: fakeSpawn, socketPath: sockPath })
  let endedCount = 0
  player.onEnded(() => {
    endedCount += 1
  })

  try {
    await player.play('/music/song one.mp3')
    await flush()

    const loadfile = received.find(
      (m) => Array.isArray(m.command) && (m.command as unknown[])[0] === 'loadfile',
    )
    assert.notEqual(loadfile, undefined)
    assert.equal((loadfile?.command as unknown[])[1], '/music/song one.mp3')
    assert.equal(spawnCalls.length, 1)
    assert.equal(spawnCalls[0].cmd, 'mpv')
    assert.equal(spawnCalls[0].args.includes('--no-video'), true)
    assert.equal(
      spawnCalls[0].args.some((a) => a.includes('--input-ipc-server=')),
      true,
    )
    assert.equal(player.positionSec(), 0)

    await player.pause()
    await flush()
    const pauseCmd = received.find(
      (m) =>
        Array.isArray(m.command) &&
        (m.command as unknown[])[0] === 'set_property' &&
        (m.command as unknown[])[1] === 'pause' &&
        (m.command as unknown[])[2] === true,
    )
    assert.notEqual(pauseCmd, undefined)

    assert.notEqual(serverSocket, null)
    if (!serverSocket) return
    const sock: import('node:net').Socket = serverSocket
    sock.write(
      JSON.stringify({ event: 'property-change', name: 'time-pos', data: 12.5 }) + '\n',
    )
    await flush()
    assert.equal(player.positionSec(), 12.5)

    // Natural EOF: mpv reports end-file, then the socket closes.
    sock.write(JSON.stringify({ event: 'end-file', reason: 'eof' }) + '\n')
    await flush()
    sock.destroy()
    await flush()
    assert.equal(endedCount, 1)
  } finally {
    player.dispose()
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

// --- ffplay signal pause + estimated position ---------------------------------

test('ffplay adapter pauses via SIGSTOP/SIGCONT (stdin keys are unreachable) and estimates position', async () => {
  const child = fakeChild()
  const spawnCalls: Array<{ cmd: string; args: string[] }> = []
  const fakeSpawn = ((cmd: string, args: string[]) => {
    spawnCalls.push({ cmd, args })
    return child
  }) as unknown as typeof spawn
  let nowMs = 1_000_000
  const player = new FfplayPlayer({ spawnFn: fakeSpawn, now: () => nowMs })

  try {
    await player.play('/music/song.mp3')
    assert.equal(spawnCalls.length, 1)
    assert.equal(spawnCalls[0].cmd, 'ffplay')
    assert.deepEqual(spawnCalls[0].args, [
      '-nodisp',
      '-autoexit',
      '-loglevel',
      'quiet',
      '-volume',
      '100',
      '/music/song.mp3',
    ])

    nowMs += 5_000
    assert.equal(player.positionSec(), 5)

    await player.pause()
    assert.deepEqual(child.signals, ['SIGSTOP'])
    assert.equal(child.stdin.written.join(''), '')
    nowMs += 10_000
    assert.equal(player.positionSec(), 5)

    await player.resume()
    assert.deepEqual(child.signals, ['SIGSTOP', 'SIGCONT'])
    nowMs += 3_000
    assert.equal(player.positionSec(), 8)

    await player.stop()
    assert.equal(child.killed, true)
  } finally {
    player.dispose()
  }
})

test('stdin error guard: async stdin errors after spawn do not throw (ffplay/gstreamer/windows)', async () => {
  const fixedSpawn = (child: FakeChild) =>
    (() => child) as unknown as typeof spawn

  const ffChild = fakeChild()
  const ffplay = new FfplayPlayer({ spawnFn: fixedSpawn(ffChild) })
  await ffplay.play('/music/song.mp3')
  assert.equal(ffChild.stdin.listenerCount('error') >= 1, true)
  // Simulates EPIPE from a write racing child death: must be handled, not thrown.
  ffChild.stdin.emit('error', new Error('EPIPE'))
  await ffplay.pause()
  ffplay.dispose()

  const gstChild = fakeChild()
  const gstreamer = new GStreamerPlayer({ spawnFn: fixedSpawn(gstChild) })
  await gstreamer.play('/music/song.mp3')
  assert.equal(gstChild.stdin.listenerCount('error') >= 1, true)
  gstChild.stdin.emit('error', new Error('EPIPE'))
  await gstreamer.stop()
  gstreamer.dispose()

  const winChild = fakeChild()
  const windows = new WindowsMediaPlayer({ spawnFn: fixedSpawn(winChild) })
  await windows.play('C:\\music\\song.mp3')
  assert.equal(winChild.stdin.listenerCount('error') >= 1, true)
  winChild.stdin.emit('error', new Error('EPIPE'))
  await windows.pause()
  windows.dispose()
})

// --- volume (gain) ------------------------------------------------------------

test('ffplay applies gain at spawn and restarts at position on live volume change (debounced)', async () => {
  const children: FakeChild[] = []
  const calls: Array<{ cmd: string; args: string[] }> = []
  const fakeSpawn = ((cmd: string, args: string[]) => {
    const child = fakeChild()
    children.push(child)
    calls.push({ cmd, args })
    return child
  }) as unknown as typeof spawn
  let nowMs = 1_000_000
  const player = new FfplayPlayer({ spawnFn: fakeSpawn, now: () => nowMs })
  try {
    await player.setVolume(0.4)
    await player.play('/music/song.mp3')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].args[calls[0].args.indexOf('-volume') + 1], '40')

    nowMs += 5_000
    await player.setVolume(0.2)
    await player.setVolume(0.6)
    await new Promise((r) => setTimeout(r, 300))
    // Rapid dragging coalesces into one restart at the estimated position.
    assert.equal(calls.length, 2)
    assert.equal(calls[1].args[calls[1].args.indexOf('-volume') + 1], '60')
    const ss = Number(calls[1].args[calls[1].args.indexOf('-ss') + 1])
    assert.equal(Math.abs(ss - 5) < 0.01, true)

    // Mute (gain 0) stops the process; restoring the level resumes it without
    // another restart when the level equals the spawn level.
    await player.setVolume(0)
    assert.equal(children[1].signals.includes('SIGSTOP'), true)
    await player.setVolume(0.6)
    assert.equal(children[1].signals.includes('SIGCONT'), true)
    await new Promise((r) => setTimeout(r, 250))
    assert.equal(calls.length, 2)
  } finally {
    player.dispose()
  }
})

test('afplay spawns with -v gain; mute signal-stops, unmute resumes, level changes wait for next track', async () => {
  const children: FakeChild[] = []
  const calls: Array<{ cmd: string; args: string[] }> = []
  const fakeSpawn = ((cmd: string, args: string[]) => {
    const child = fakeChild()
    children.push(child)
    calls.push({ cmd, args })
    return child
  }) as unknown as typeof spawn
  const player = detectPlayer(probeFor(['afplay']), 'darwin', fakeSpawn)
  assert.notEqual(player, null)
  if (!player) return
  try {
    await player.setVolume(0.4)
    await player.play('/music/song.mp3')
    assert.deepEqual(calls[0].args, ['-v', '0.4', '/music/song.mp3'])

    await player.setVolume(0)
    assert.deepEqual(children[0].signals, ['SIGSTOP'])
    await player.setVolume(0.4)
    assert.deepEqual(children[0].signals, ['SIGSTOP', 'SIGCONT'])
    assert.equal(children.length, 1)

    await player.setVolume(0.9)
    await new Promise((r) => setTimeout(r, 250))
    assert.equal(children.length, 1)
  } finally {
    player.dispose()
  }
})

test('mpv setVolume ramps the volume property and caps at 100', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pomo-mpv-vol-'))
  const sockPath = join(dir, 'mpv.sock')
  const received: Array<Record<string, unknown>> = []
  const server = createServer((socket) => {
    let buf = ''
    socket.on('data', (chunk) => {
      buf += chunk.toString()
      let idx: number
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 1)
        if (line.trim()) {
          try {
            received.push(JSON.parse(line) as Record<string, unknown>)
          } catch {
            // ignore partial/garbage lines in the double
          }
        }
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(sockPath, resolve))
  const child = fakeChild()
  const spawnCalls: Array<{ cmd: string; args: string[] }> = []
  const fakeSpawn = ((cmd: string, args: string[]) => {
    spawnCalls.push({ cmd, args })
    return child
  }) as unknown as typeof spawn
  const player = new MpvPlayer({ spawnFn: fakeSpawn, socketPath: sockPath })
  const volumeValues = () =>
    received
      .filter(
        (m) =>
          Array.isArray(m.command) &&
          (m.command as unknown[])[0] === 'set_property' &&
          (m.command as unknown[])[1] === 'volume',
      )
      .map((m) => Number((m.command as unknown[])[2]))
  try {
    await player.setVolume(0.4)
    await player.play('/music/song.mp3')
    assert.equal(
      spawnCalls[0].args.some((a) => a === '--volume=40'),
      true,
    )
    await player.setVolume(0.4)
    await new Promise((r) => setTimeout(r, 300))
    const vals = volumeValues()
    assert.equal(vals.length >= 1, true)
    assert.equal(vals.every((v) => v <= 100), true)
    assert.equal(vals[vals.length - 1], 40)

    await player.setVolume(1.5)
    await new Promise((r) => setTimeout(r, 300))
    const vals2 = volumeValues()
    assert.equal(vals2[vals2.length - 1], 100)
  } finally {
    player.dispose()
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('windows setVolume writes volume lines capped at 100; gst mute uses signals without respawn', async () => {
  const winChild = fakeChild()
  const windows = new WindowsMediaPlayer({
    spawnFn: (() => winChild) as unknown as typeof spawn,
  })
  try {
    await windows.play('C:\\music\\song.mp3')
    await windows.setVolume(0.4)
    await new Promise((r) => setTimeout(r, 300))
    const lines = winChild.stdin.written.join('').split('\n').filter(Boolean)
    const volLines = lines.filter((l) => l.startsWith('volume|'))
    assert.equal(volLines.length >= 1, true)
    assert.equal(volLines[volLines.length - 1], 'volume|40')
    await windows.setVolume(2)
    await new Promise((r) => setTimeout(r, 300))
    const lines2 = winChild.stdin.written.join('').split('\n').filter(Boolean)
    const vol2 = lines2.filter((l) => l.startsWith('volume|'))
    assert.equal(vol2[vol2.length - 1], 'volume|100')
  } finally {
    windows.dispose()
  }

  const gstChild = fakeChild()
  let gstSpawns = 0
  const gst = new GStreamerPlayer({
    spawnFn: (() => {
      gstSpawns += 1
      return gstChild
    }) as unknown as typeof spawn,
  })
  try {
    await gst.play('/music/song.mp3')
    await gst.setVolume(0)
    assert.deepEqual(gstChild.signals, ['SIGSTOP'])
    await gst.setVolume(0.5)
    assert.deepEqual(gstChild.signals, ['SIGSTOP', 'SIGCONT'])
    assert.equal(gstSpawns, 1)
  } finally {
    gst.dispose()
  }
})

test('dispose is safe before anything was played', () => {
  const mpv = detectPlayer(probeFor(['mpv']), 'linux')
  const ffplay = detectPlayer(probeFor(['ffplay']), 'linux')
  const afplay = detectPlayer(probeFor(['afplay']), 'darwin')
  const windows = detectPlayer(probeFor([]), 'win32')
  const gst = detectPlayer(probeFor(['gst-play-1.0']), 'linux')
  for (const p of [mpv, ffplay, afplay, windows, gst]) {
    assert.notEqual(p, null)
    p?.dispose()
    p?.dispose()
  }
})
