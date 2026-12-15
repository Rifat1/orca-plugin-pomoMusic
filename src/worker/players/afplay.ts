import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { PerTrackPlayer } from './shared.ts'
import type { SpawnFn, SpawnSpec } from './shared.ts'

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
export class AfplayPlayer extends PerTrackPlayer {
  constructor(opts: AfplayPlayerOptions = {}) {
    super({ kind: 'afplay', unplayable: UNPLAYABLE, spawnFn: opts.spawnFn ?? spawn, now: opts.now })
  }

  protected spawnSpec(path: string): SpawnSpec {
    return { command: 'afplay', args: [path], stdio: ['ignore', 'ignore', 'pipe'] }
  }

  protected doPause(child: ChildProcess): void {
    signal(child, 'SIGSTOP')
  }

  protected doResume(child: ChildProcess): void {
    signal(child, 'SIGCONT')
  }

  protected killChild(child: ChildProcess, paused: boolean): void {
    if (paused) {
      // SIGTERM stays pending on a stopped process; SIGKILL does not.
      // (No SIGCONT first: that would briefly resume audio before dying.)
      child.kill('SIGKILL')
    } else {
      child.kill()
    }
  }
}

function signal(child: ChildProcess, sig: string): void {
  try {
    child.kill(sig)
  } catch {
    // Process already gone; its exit handler reports the end.
  }
}
