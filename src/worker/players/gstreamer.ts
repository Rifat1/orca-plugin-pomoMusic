import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import type { PlayerAdapter } from '../player.ts'
import { EstimatedClock, makeCanPlay, nextInstanceId } from './shared.ts'
import type { SpawnFn } from './shared.ts'

export interface GStreamerPlayerOptions {
  spawnFn?: SpawnFn
  now?: () => number
}

/**
 * UNVERIFIED — no Linux machine available in v1; written to the PlayerAdapter
 * interface and unit-testable only behind fakes. Do not treat as runtime-verified.
 *
 * Linux fallback backend: one `gst-play-1.0` process per track, driven by its
 * stdin keys ('p' pause toggle, 'q' quit). Position is clock-estimated.
 * Relies on the scrubbed worker env (XDG_RUNTIME_DIR) reaching a
 * PipeWire/PulseAudio server; no DISPLAY/WAYLAND_DISPLAY is needed.
 */
export class GStreamerPlayer implements PlayerAdapter {
  readonly kind = 'gstreamer'
  readonly id: string

  private readonly spawnFn: SpawnFn
  private readonly clock: EstimatedClock
  private readonly canPlayFn = makeCanPlay([])

  private child: ChildProcess | null = null
  private paused = false
  private trackLoaded = false
  private intentionalEnd = false
  private disposed = false
  private endedCb: ((err?: Error) => void) | null = null

  constructor(opts: GStreamerPlayerOptions = {}) {
    this.spawnFn = opts.spawnFn ?? spawn
    this.clock = new EstimatedClock(opts.now ?? Date.now)
    this.id = nextInstanceId(this.kind)
  }

  unplayableExtensions(): string[] {
    return []
  }

  canPlay(path: string): boolean {
    return this.canPlayFn(path)
  }

  async play(path: string): Promise<void> {
    if (this.disposed) throw new Error('gstreamer player disposed')
    this.killCurrent()
    this.intentionalEnd = false
    const child = this.spawnFn('gst-play-1.0', [path], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    // gst-play prints progress to stdout/stderr; drain so pipes never block.
    child.stdout?.on('data', () => {})
    child.stderr?.on('data', () => {})
    child.on('error', (err) => {
      if (this.child !== child || this.intentionalEnd || this.disposed) return
      this.trackLoaded = false
      this.endedCb?.(err instanceof Error ? err : new Error(String(err)))
    })
    child.on('exit', (code) => {
      if (this.child !== child || this.intentionalEnd || this.disposed) return
      if (!this.trackLoaded) return
      this.trackLoaded = false
      this.endedCb?.(
        code === 0 ? undefined : new Error(`gst-play-1.0 exited with code ${code}`),
      )
    })
    this.trackLoaded = true
    this.paused = false
    this.clock.reset()
  }

  async pause(): Promise<void> {
    if (this.disposed || !this.child || !this.trackLoaded || this.paused) return
    this.writeStdin('p')
    this.paused = true
    this.clock.pause()
  }

  async resume(): Promise<void> {
    if (this.disposed || !this.child || !this.trackLoaded || !this.paused) return
    this.writeStdin('p')
    this.paused = false
    this.clock.resume()
  }

  async stop(): Promise<void> {
    this.intentionalEnd = true
    this.trackLoaded = false
    this.paused = false
    this.clock.stop()
    this.writeStdin('q')
    this.killCurrent()
  }

  positionSec(): number {
    return this.clock.positionSec()
  }

  onEnded(cb: (err?: Error) => void): void {
    this.endedCb = cb
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.intentionalEnd = true
    this.trackLoaded = false
    this.writeStdin('q')
    this.killCurrent()
    this.paused = false
    this.child = null
  }

  private writeStdin(text: string): void {
    try {
      this.child?.stdin?.write(text)
    } catch {
      // Process already gone; its exit handler reports the end.
    }
  }

  private killCurrent(): void {
    if (this.child) {
      try {
        this.child.kill()
      } catch {
        // Already gone.
      }
      this.child = null
    }
  }
}
