import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import type { PlayerAdapter } from '../player.ts'
import { EstimatedClock, makeCanPlay, nextInstanceId } from './shared.ts'
import type { SpawnFn } from './shared.ts'

export interface AfplayPlayerOptions {
  spawnFn?: SpawnFn
  now?: () => number
}

const UNPLAYABLE = ['.ogg', '.opus', '.wma']

/**
 * macOS afplay backend: one short-lived process per track.
 *
 * Pause mechanism (spike-verified 2026-12-14 on macOS arm64, afplay from
 * /usr/bin): SIGSTOP froze the process (ps state T, CPU time unchanged over
 * a 4 s stop), SIGCONT resumed it, and the 30 s sample then exited naturally
 * at 33.7 s wall — i.e. the playback clock shifted by exactly the stopped
 * duration with no restart. Audible silence while stopped is inferred from
 * the process being unable to render audio in state T (no listening check
 * was possible headless). Position is therefore always clock-estimated.
 * Formats follow AVFoundation: no ogg/opus/wma.
 */
export class AfplayPlayer implements PlayerAdapter {
  readonly kind = 'afplay'
  readonly id: string

  private readonly spawnFn: SpawnFn
  private readonly clock: EstimatedClock
  private readonly canPlayFn = makeCanPlay(UNPLAYABLE)

  private child: ChildProcess | null = null
  private paused = false
  private trackLoaded = false
  private intentionalEnd = false
  private disposed = false
  private endedCb: ((err?: Error) => void) | null = null

  constructor(opts: AfplayPlayerOptions = {}) {
    this.spawnFn = opts.spawnFn ?? spawn
    this.clock = new EstimatedClock(opts.now ?? Date.now)
    this.id = nextInstanceId(this.kind)
  }

  unplayableExtensions(): string[] {
    return [...UNPLAYABLE]
  }

  canPlay(path: string): boolean {
    return this.canPlayFn(path)
  }

  async play(path: string): Promise<void> {
    if (this.disposed) throw new Error('afplay player disposed')
    this.killCurrent()
    this.intentionalEnd = false
    const child = this.spawnFn('afplay', [path], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    this.child = child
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
        code === 0 ? undefined : new Error(`afplay exited with code ${code}`),
      )
    })
    this.trackLoaded = true
    this.paused = false
    this.clock.reset()
  }

  async pause(): Promise<void> {
    if (this.disposed || !this.child || !this.trackLoaded || this.paused) return
    this.signal('SIGSTOP')
    this.paused = true
    this.clock.pause()
  }

  async resume(): Promise<void> {
    if (this.disposed || !this.child || !this.trackLoaded || !this.paused) return
    this.signal('SIGCONT')
    this.paused = false
    this.clock.resume()
  }

  async stop(): Promise<void> {
    this.intentionalEnd = true
    this.trackLoaded = false
    this.clock.stop()
    this.killCurrent()
    this.paused = false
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
    this.killCurrent()
    this.paused = false
    this.child = null
  }

  private signal(sig: string): void {
    try {
      this.child?.kill(sig)
    } catch {
      // Process already gone; its exit handler reports the end.
    }
  }

  private killCurrent(): void {
    if (!this.child) return
    try {
      if (this.paused) {
        // SIGTERM stays pending on a stopped process; SIGKILL does not.
        this.child.kill('SIGCONT')
        this.child.kill('SIGKILL')
      } else {
        this.child.kill()
      }
    } catch {
      // Already gone.
    }
    this.child = null
  }
}
