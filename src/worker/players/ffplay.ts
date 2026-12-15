import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { PerTrackPlayer, writeToStdin } from './shared.ts'
import type { SpawnFn, SpawnSpec } from './shared.ts'

export interface FfplayPlayerOptions {
  spawnFn?: SpawnFn
  now?: () => number
}

/**
 * ffplay backend: one short-lived process per track. Pause/resume toggle via
 * a space on stdin (ffplay's pause key); the paused state is tracked by the
 * shared lifecycle so pause()/resume() only write on transitions. Position
 * is estimated from accumulated playing time (ffplay exposes no
 * machine-readable position).
 */
export class FfplayPlayer extends PerTrackPlayer {
  constructor(opts: FfplayPlayerOptions = {}) {
    super({ kind: 'ffplay', unplayable: [], spawnFn: opts.spawnFn ?? spawn, now: opts.now })
  }

  protected spawnSpec(path: string): SpawnSpec {
    return {
      command: 'ffplay',
      args: ['-nodisp', '-autoexit', '-loglevel', 'quiet', path],
      stdio: ['pipe', 'ignore', 'pipe'],
    }
  }

  protected doPause(child: ChildProcess): void {
    writeToStdin(child, ' ')
  }

  protected doResume(child: ChildProcess): void {
    writeToStdin(child, ' ')
  }
}
