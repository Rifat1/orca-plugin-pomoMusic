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

/** Clamp a gain value to [0, 1]. Non-finite input is treated as silence. */
export function clampGain(gain: number): number {
  const n = Number(gain)
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Ramp gain from `from` to `to` in small steps so rapid slider drags do not
 * click or crackle. `isCurrent()` is the cancellation check (a newer
 * setVolume supersedes this ramp); `apply` performs one backend step.
 */
export async function rampGain(
  from: number,
  to: number,
  apply: (gain: number) => Promise<void> | void,
  isCurrent: () => boolean,
): Promise<void> {
  const steps = 4
  for (let i = 1; i <= steps; i += 1) {
    if (!isCurrent()) return
    await apply(from + ((to - from) * i) / steps)
    if (i < steps) await sleep(20)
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
  /** Current target gain (0..1) and the gain baked into the running spawn. */
  protected gain = 1
  private spawnGain = 1
  private currentPath: string | null = null
  /** True while gain 0 signal-stops the process (mute), independent of pause. */
  private mutedStop = false
  private respawnTimer: ReturnType<typeof setTimeout> | null = null

  protected constructor(config: PerTrackConfig) {
    this.kind = config.kind
    this.id = nextInstanceId(config.kind)
    this.spawnFn = config.spawnFn
    this.clock = new EstimatedClock(config.now ?? Date.now)
    this.unplayableList = config.unplayable
    this.canPlayFn = makeCanPlay(config.unplayable)
  }

  /** How to spawn the per-track process for `path`, optionally seeked to `seekSec`. */
  protected abstract spawnSpec(path: string, seekSec: number): SpawnSpec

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
    this.currentPath = path
    await this.spawnTrack(path, 0)
  }

  /** (Re)spawn the process for `path` at `seekSec`, suppressing the old child's end. */
  protected async spawnTrack(path: string, seekSec: number): Promise<void> {
    this.intentionalEnd = true
    this.killCurrent()
    this.intentionalEnd = false
    this.mutedStop = false
    this.clearRespawnTimer()
    const spec = this.spawnSpec(path, seekSec)
    const child = this.spawnFn(spec.command, spec.args, { stdio: spec.stdio })
    this.child = child
    this.spawnGain = this.gain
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
    if (seekSec > 0) this.clock.rebase(seekSec)
  }

  /** Restart the current track at `seekSec` (e.g. to apply a new spawn-time gain), preserving pause state. */
  protected async respawnAt(seekSec: number): Promise<void> {
    if (this.disposed || !this.trackLoaded || !this.currentPath || !this.child) return
    const wasPaused = this.paused
    await this.spawnTrack(this.currentPath, seekSec)
    if (wasPaused && this.child) {
      this.doPause(this.child)
      this.paused = true
      this.clock.pause()
    }
  }

  private clearRespawnTimer(): void {
    if (this.respawnTimer) {
      clearTimeout(this.respawnTimer)
      this.respawnTimer = null
    }
  }

  /** Coalesce rapid gain changes into one trailing respawn. */
  protected scheduleRespawn(): void {
    this.clearRespawnTimer()
    this.respawnTimer = setTimeout(() => {
      this.respawnTimer = null
      void this.respawnAt(this.clock.positionSec())
    }, 90)
  }

  /** Live gain change while a track is sounding. Default: respawn at position (spawn-time gain backends). */
  protected async onGainChangedWhilePlaying(_gain: number): Promise<void> {
    this.scheduleRespawn()
  }

  /**
   * Set playback gain 0..1. Gain 0 signal-stops the process (mute) regardless
   * of pause state; a positive gain releases the mute-stop. Level changes
   * whose gain differs from the spawn gain go through
   * `onGainChangedWhilePlaying`. Before any track, the gain is simply stored
   * for the next spawn.
   */
  async setVolume(gainRaw: number): Promise<void> {
    const gain = clampGain(gainRaw)
    this.gain = gain
    if (this.disposed || !this.trackLoaded || !this.child) return
    if (gain === 0) {
      if (!this.mutedStop) {
        this.mutedStop = true
        if (!this.paused) this.doPause(this.child)
      }
      return
    }
    if (this.mutedStop) {
      this.mutedStop = false
      if (!this.paused) this.doResume(this.child)
    }
    if (Math.abs(gain - this.spawnGain) >= 0.001) {
      await this.onGainChangedWhilePlaying(gain)
    }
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
    this.mutedStop = false
    this.clearRespawnTimer()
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
    this.mutedStop = false
    this.clearRespawnTimer()
    if (this.child) this.beforeKill(this.child)
    this.killCurrent()
    this.paused = false
    this.child = null
  }

  private killCurrent(): void {
    if (!this.child) return
    try {
      // A mute-stopped process is frozen like a paused one: SIGTERM would stay pending.
      this.killChild(this.child, this.paused || this.mutedStop)
    } catch {
      // Already gone.
    }
    this.child = null
  }
}
