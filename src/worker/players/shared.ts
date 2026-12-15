import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { extname } from 'node:path'
import { SUPPORTED_EXTENSIONS } from '../library.ts'

export type SpawnFn = typeof import('node:child_process').spawn

export function extOf(path: string): string {
  return extname(path).toLowerCase()
}

/** canPlay predicate: extension must be supported overall and not excluded for this backend. */
export function makeCanPlay(unplayable: readonly string[]): (path: string) => boolean {
  const blocked = new Set(unplayable)
  const supported = new Set(SUPPORTED_EXTENSIONS)
  return (path: string) => {
    const ext = extOf(path)
    return supported.has(ext) && !blocked.has(ext)
  }
}

let instanceCounter = 0

export function nextInstanceId(kind: string): string {
  instanceCounter += 1
  return `${kind}-${process.pid}-${instanceCounter}`
}

/**
 * Attach a no-op `error` handler to a child's stdin. Writing to an exited
 * child's stdin fails asynchronously with EPIPE; without a listener that
 * error is unhandled and can crash the worker. The child's exit handler is
 * responsible for reporting the actual end of playback.
 */
export function guardStdin(child: ChildProcess): void {
  child.stdin?.on('error', () => {})
}

/** Best-effort signal delivery: a dead child must never throw into pause/resume/kill paths. */
export function signalChild(child: ChildProcess | null | undefined, sig: string): void {
  if (!child) return
  try {
    child.kill(sig)
  } catch {
    // Process already gone; its exit handler reports the end.
  }
}

/** Best-effort stdin write: synchronous failures are swallowed (async ones hit guardStdin). */
export function writeToStdin(child: ChildProcess | null | undefined, text: string): void {
  if (!child) return
  try {
    child.stdin?.write(text)
  } catch {
    // Process already gone; its exit handler reports the end.
  }
}

/**
 * Position estimated from accumulated playing time. Used by backends with no
 * position reporting (ffplay, afplay, gst-play, windows-media); the injected
 * clock makes the bookkeeping testable.
 */
export class EstimatedClock {
  private accumulatedSec = 0
  private segmentStartMs: number | null = null

  constructor(private readonly now: () => number = Date.now) {}

  /** Start a fresh track: position 0 and playing. */
  reset(): void {
    this.accumulatedSec = 0
    this.segmentStartMs = this.now()
  }

  pause(): void {
    if (this.segmentStartMs !== null) {
      this.accumulatedSec += (this.now() - this.segmentStartMs) / 1000
      this.segmentStartMs = null
    }
  }

  resume(): void {
    if (this.segmentStartMs === null) {
      this.segmentStartMs = this.now()
    }
  }

  /** Rebase the estimate (e.g. from a backend-reported position). */
  rebase(positionSec: number): void {
    this.accumulatedSec = positionSec
    if (this.segmentStartMs !== null) {
      this.segmentStartMs = this.now()
    }
  }

  stop(): void {
    this.accumulatedSec = 0
    this.segmentStartMs = null
  }

  positionSec(): number {
    if (this.segmentStartMs === null) return this.accumulatedSec
    return this.accumulatedSec + (this.now() - this.segmentStartMs) / 1000
  }
}

export interface SpawnSpec {
  command: string
  args: string[]
  stdio: SpawnOptions['stdio']
  /** Drain stdout so a chatty child (gst-play progress) never blocks on a full pipe. */
  drainStdout?: boolean
}

export interface PerTrackConfig {
  kind: string
  unplayable: readonly string[]
  spawnFn: SpawnFn
  now?: () => number
}

/**
 * Shared lifecycle for backends that spawn one short-lived process per track
 * (ffplay, afplay, gst-play): spawn-error/exit handling with identity guards
 * so a superseded child's events never fire `onEnded`, intentional-stop
 * suppression, paused-state and clock bookkeeping, and a stdin error guard
 * attached at spawn. Subclasses supply only the spawn spec and the
 * pause/resume/kill hooks that differ per backend.
 */
export abstract class PerTrackPlayer {
  readonly kind: string
  readonly id: string

  private readonly spawnFn: SpawnFn
  private readonly clock: EstimatedClock
  private readonly unplayableList: readonly string[]
  private readonly canPlayFn: (path: string) => boolean

  private child: ChildProcess | null = null
  private paused = false
  private trackLoaded = false
  private intentionalEnd = false
  private disposed = false
  private endedCb: ((err?: Error) => void) | null = null

  protected constructor(config: PerTrackConfig) {
    this.kind = config.kind
    this.id = nextInstanceId(config.kind)
    this.spawnFn = config.spawnFn
    this.clock = new EstimatedClock(config.now ?? Date.now)
    this.unplayableList = config.unplayable
    this.canPlayFn = makeCanPlay(config.unplayable)
  }

  /** How to spawn the per-track process for `path`. */
  protected abstract spawnSpec(path: string): SpawnSpec

  /** Pause action for the current child (stdin key or signal). Default: none. */
  protected doPause(_child: ChildProcess): void {}

  /** Resume action for the current child. Default: none. */
  protected doResume(_child: ChildProcess): void {}

  /** Last write before killing on stop/dispose (e.g. gst-play's `q`). Default: none. */
  protected beforeKill(_child: ChildProcess): void {}

  /** Kill the current child. Default: SIGTERM via `kill()`. */
  protected killChild(child: ChildProcess, _paused: boolean): void {
    child.kill()
  }

  unplayableExtensions(): string[] {
    return [...this.unplayableList]
  }

  canPlay(path: string): boolean {
    return this.canPlayFn(path)
  }

  async play(path: string): Promise<void> {
    if (this.disposed) throw new Error(`${this.kind} player disposed`)
    this.killCurrent()
    this.intentionalEnd = false
    const spec = this.spawnSpec(path)
    const child = this.spawnFn(spec.command, spec.args, { stdio: spec.stdio })
    this.child = child
    guardStdin(child)
    child.stderr?.on('data', () => {})
    if (spec.drainStdout) child.stdout?.on('data', () => {})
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
        code === 0 ? undefined : new Error(`${spec.command} exited with code ${code}`),
      )
    })
    this.trackLoaded = true
    this.paused = false
    this.clock.reset()
  }

  async pause(): Promise<void> {
    if (this.disposed || !this.child || !this.trackLoaded || this.paused) return
    this.doPause(this.child)
    this.paused = true
    this.clock.pause()
  }

  async resume(): Promise<void> {
    if (this.disposed || !this.child || !this.trackLoaded || !this.paused) return
    this.doResume(this.child)
    this.paused = false
    this.clock.resume()
  }

  async stop(): Promise<void> {
    this.intentionalEnd = true
    this.trackLoaded = false
    this.clock.stop()
    if (this.child) this.beforeKill(this.child)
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
    if (this.child) this.beforeKill(this.child)
    this.killCurrent()
    this.paused = false
    this.child = null
  }

  private killCurrent(): void {
    if (!this.child) return
    try {
      this.killChild(this.child, this.paused)
    } catch {
      // Already gone.
    }
    this.child = null
  }
}
