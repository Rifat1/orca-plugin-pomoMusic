import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import type { PlayerAdapter } from '../player.ts'
import { EstimatedClock, makeCanPlay, nextInstanceId } from './shared.ts'
import type { SpawnFn } from './shared.ts'

export interface FfplayPlayerOptions {
  spawnFn?: SpawnFn
  now?: () => number
}

/**
 * ffplay backend: one short-lived process per track. Pause/resume toggle via
 * a space on stdin (ffplay's pause key); the paused state is tracked here so
 * pause()/resume() only write on transitions. Position is estimated from
 * accumulated playing time (ffplay exposes no machine-readable position).
 */
export class FfplayPlayer implements PlayerAdapter {
  readonly kind = 'ffplay'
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

  constructor(opts: FfplayPlayerOptions = {}) {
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
    if (this.disposed) throw new Error('ffplay player disposed')
    this.killCurrent()
    this.intentionalEnd = false
    const child = this.spawnFn(
      'ffplay',
      ['-nodisp', '-autoexit', '-loglevel', 'quiet', path],
      { stdio: ['pipe', 'ignore', 'pipe'] },
    )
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
        code === 0 ? undefined : new Error(`ffplay exited with code ${code}`),
      )
    })
    this.trackLoaded = true
    this.paused = false
    this.clock.reset()
  }

  async pause(): Promise<void> {
    if (this.disposed || !this.child || !this.trackLoaded || this.paused) return
    this.writeStdin(' ')
    this.paused = true
    this.clock.pause()
  }

  async resume(): Promise<void> {
    if (this.disposed || !this.child || !this.trackLoaded || !this.paused) return
    this.writeStdin(' ')
    this.paused = false
    this.clock.resume()
  }

  async stop(): Promise<void> {
    this.intentionalEnd = true
    this.trackLoaded = false
    this.paused = false
    this.clock.stop()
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
    this.killCurrent()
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
