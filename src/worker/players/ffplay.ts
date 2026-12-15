import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { PerTrackPlayer, clampGain, signalChild } from './shared.ts'
import type { SpawnFn, SpawnSpec } from './shared.ts'

export interface FfplayPlayerOptions {
  spawnFn?: SpawnFn
  now?: () => number
}

/**
 * ffplay backend: one short-lived process per track. Pause/resume via
 * SIGSTOP/SIGCONT: ffplay's keyboard controls (space etc.) arrive as SDL
 * window events, which a piped stdin never receives (ffplay 9 has no
 * `-stdin` option — verified: key bytes on stdin are ignored, so stdin
 * pause silently does nothing). Freezing the process is backend-agnostic
 * and matches the afplay mechanism. Position is estimated from accumulated
 * playing time (ffplay exposes no machine-readable position).
 */
export class FfplayPlayer extends PerTrackPlayer {
  constructor(opts: FfplayPlayerOptions = {}) {
    super({ kind: 'ffplay', unplayable: [], spawnFn: opts.spawnFn ?? spawn, now: opts.now })
  }

  protected spawnSpec(path: string, seekSec: number): SpawnSpec {
    // Gain is a spawn-time ffplay option (-volume 0..100); live changes
    // restart at the estimated position via the base class respawn path.
    const args = ['-nodisp', '-autoexit', '-loglevel', 'quiet']
    if (seekSec > 0.05) args.push('-ss', seekSec.toFixed(2))
    args.push('-volume', String(Math.round(clampGain(this.gain) * 100)), path)
    return {
      command: 'ffplay',
      args,
      stdio: ['pipe', 'ignore', 'pipe'],
    }
  }

  protected doPause(child: ChildProcess): void {
    signalChild(child, 'SIGSTOP')
  }

  protected doResume(child: ChildProcess): void {
    signalChild(child, 'SIGCONT')
  }

  protected killChild(child: ChildProcess, paused: boolean): void {
    if (paused) {
      // SIGTERM stays pending on a stopped (SIGSTOP) process; SIGKILL does not.
      signalChild(child, 'SIGKILL')
    } else {
      child.kill()
    }
  }
}
