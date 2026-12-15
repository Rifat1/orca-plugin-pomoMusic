import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { connect } from 'node:net'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PlayerAdapter } from '../player.ts'
import { clampGain, makeCanPlay, nextInstanceId, rampGain } from './shared.ts'
import type { SpawnFn } from './shared.ts'

export interface MpvPlayerOptions {
  spawnFn?: SpawnFn
  socketPath?: string
}

const CONNECT_ATTEMPTS = 50
const CONNECT_RETRY_MS = 100

function defaultSocketPath(): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\pomo-mpv-${process.pid}-${Date.now()}`
  }
  return join(tmpdir(), `pomo-mpv-${process.pid}-${Date.now()}.sock`)
}

/**
 * mpv backend: one persistent idle mpv process driven over its JSON IPC
 * socket. Spawned lazily on first play; tracks are loaded with `loadfile`
 * so switching tracks never restarts the process. Environment is inherited
 * untouched (the scrubbed worker env is sufficient with --no-video).
 */
export class MpvPlayer implements PlayerAdapter {
  readonly kind = 'mpv'
  readonly id: string

  private readonly spawnFn: SpawnFn
  private readonly socketPath: string
  private readonly canPlayFn = makeCanPlay([])

  private child: ChildProcess | null = null
  private childExited = false
  private spawnError: Error | null = null
  private socket: Socket | null = null
  private connectPromise: Promise<Socket> | null = null
  private buffer = ''
  private lastPositionSec = 0
  private trackLoaded = false
  private intentionalEnd = false
  private endedNotified = false
  private disposed = false
  private endedCb: ((err?: Error) => void) | null = null
  private gain = 1
  private volumeRamp = 0

  constructor(opts: MpvPlayerOptions = {}) {
    this.spawnFn = opts.spawnFn ?? spawn
    this.socketPath = opts.socketPath ?? defaultSocketPath()
    this.id = nextInstanceId(this.kind)
  }

  unplayableExtensions(): string[] {
    return []
  }

  canPlay(path: string): boolean {
    return this.canPlayFn(path)
  }

  async play(path: string): Promise<void> {
    if (this.disposed) throw new Error('mpv player disposed')
    this.ensureChild()
    await this.ensureConnected()
    this.lastPositionSec = 0
    this.trackLoaded = true
    this.intentionalEnd = false
    this.endedNotified = false
    await this.send({ command: ['loadfile', path] })
    await this.send({ command: ['set_property', 'pause', false] })
  }

  async pause(): Promise<void> {
    if (this.disposed || !this.trackLoaded) return
    await this.send({ command: ['set_property', 'pause', true] })
  }

  async resume(): Promise<void> {
    if (this.disposed || !this.trackLoaded) return
    await this.send({ command: ['set_property', 'pause', false] })
  }

  async setVolume(gainRaw: number): Promise<void> {
    const target = clampGain(gainRaw)
    const from = this.gain
    this.gain = target
    if (this.disposed || !this.child || !this.socket || this.socket.destroyed) return
    const token = ++this.volumeRamp
    await rampGain(
      from,
      target,
      async (g) => {
        await this.send({ command: ['set_property', 'volume', Math.round(g * 100)] })
      },
      () => token === this.volumeRamp && !this.disposed,
    )
  }

  async stop(): Promise<void> {
    this.intentionalEnd = true
    this.trackLoaded = false
    this.lastPositionSec = 0
    if (this.socket && !this.socket.destroyed) {
      try {
        await this.send({ command: ['stop'] })
      } catch {
        // Best effort: the session is being torn down anyway.
      }
    }
  }

  positionSec(): number {
    return this.lastPositionSec
  }

  onEnded(cb: (err?: Error) => void): void {
    this.endedCb = cb
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.intentionalEnd = true
    this.trackLoaded = false
    if (this.socket) {
      this.socket.destroy()
      this.socket = null
    }
    if (this.child && !this.childExited) {
      try {
        this.child.kill()
      } catch {
        // Already gone.
      }
    }
    this.child = null
  }

  // --- internals ---------------------------------------------------------

  private ensureChild(): void {
    if (this.child && !this.childExited) return
    // A previous process died; any socket belongs to that dead process.
    if (this.socket) {
      this.socket.destroy()
      this.socket = null
    }
    this.childExited = false
    this.spawnError = null
    const child = this.spawnFn(
      'mpv',
      [
        '--no-video',
        '--idle=yes',
        `--input-ipc-server=${this.socketPath}`,
        '--really-quiet',
        `--volume=${Math.round(clampGain(this.gain) * 100)}`,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    )
    this.child = child
    child.stderr?.on('data', () => {})
    child.on('error', (err) => {
      this.spawnError = err instanceof Error ? err : new Error(String(err))
    })
    child.on('exit', () => {
      this.childExited = true
      if (this.disposed || this.intentionalEnd) return
      if (this.trackLoaded) {
        this.notifyEnded(new Error('mpv process exited during playback'))
      }
    })
  }

  private ensureConnected(): Promise<Socket> {
    if (this.socket && !this.socket.destroyed) {
      return Promise.resolve(this.socket)
    }
    if (!this.connectPromise) {
      this.connectPromise = this.connectWithRetry().finally(() => {
        this.connectPromise = null
      })
    }
    return this.connectPromise
  }

  private async connectWithRetry(): Promise<Socket> {
    let lastErr: Error | null = this.spawnError
    for (let attempt = 0; attempt < CONNECT_ATTEMPTS; attempt += 1) {
      if (this.disposed) throw new Error('mpv player disposed')
      if (this.spawnError) throw this.spawnError
      try {
        const socket = await this.connectOnce()
        if (this.disposed) {
          socket.destroy()
          throw new Error('mpv player disposed')
        }
        this.socket = socket
        this.attachSocketHandlers(socket)
        await this.send({ command: ['observe_property', 1, 'time-pos'] })
        return socket
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err))
        if (this.spawnError) throw this.spawnError
        await new Promise((resolve) => setTimeout(resolve, CONNECT_RETRY_MS))
      }
    }
    throw lastErr ?? new Error('could not connect to mpv IPC socket')
  }

  private connectOnce(): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = connect(this.socketPath)
      const onError = (err: Error) => {
        socket.off('connect', onConnect)
        reject(err)
      }
      const onConnect = () => {
        socket.off('error', onError)
        resolve(socket)
      }
      socket.once('error', onError)
      socket.once('connect', onConnect)
    })
  }

  private attachSocketHandlers(socket: Socket): void {
    socket.on('data', (chunk) => {
      this.buffer += chunk.toString()
      let idx: number
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx)
        this.buffer = this.buffer.slice(idx + 1)
        if (line.trim()) this.handleMessage(line)
      }
    })
    socket.on('error', () => {
      // The close handler that follows decides whether this is fatal.
    })
    socket.on('close', () => {
      if (this.socket === socket) this.socket = null
      if (this.disposed || this.intentionalEnd) return
      if (this.trackLoaded) {
        this.notifyEnded(new Error('mpv IPC connection closed during playback'))
      }
    })
  }

  private handleMessage(line: string): void {
    let msg: { event?: string; name?: string; data?: unknown; reason?: string; error?: string }
    try {
      msg = JSON.parse(line) as typeof msg
    } catch {
      return
    }
    if (msg.event === 'property-change' && msg.name === 'time-pos') {
      const value = Number(msg.data)
      if (Number.isFinite(value) && value >= 0) this.lastPositionSec = value
    } else if (msg.event === 'end-file') {
      if (msg.reason === 'eof') {
        this.trackLoaded = false
        this.notifyEnded()
      } else if (msg.reason === 'error') {
        this.trackLoaded = false
        this.notifyEnded(new Error(msg.error ? `mpv playback error: ${msg.error}` : 'mpv playback error'))
      }
      // 'stop' / 'redirect' are our own loadfile/stop commands: not natural ends.
    }
  }

  private send(obj: unknown): Promise<void> {
    const socket = this.socket
    if (!socket || socket.destroyed) {
      return Promise.reject(new Error('mpv IPC socket not connected'))
    }
    return new Promise((resolve, reject) => {
      socket.write(`${JSON.stringify(obj)}\n`, (err) => {
        if (err) reject(err)
        else resolve()
      })
    })
  }

  private notifyEnded(err?: Error): void {
    if (this.endedNotified || this.disposed) return
    this.endedNotified = true
    this.endedCb?.(err)
  }
}
