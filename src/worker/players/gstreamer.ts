import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { PerTrackPlayer, signalChild, writeToStdin } from './shared.ts'
import type { SpawnFn, SpawnSpec } from './shared.ts'

export interface GStreamerPlayerOptions {
  spawnFn?: SpawnFn
  now?: () => number
}

/**
 * UNVERIFIED — no Linux machine available in v1; written to the PlayerAdapter
 * interface and unit-testable only behind fakes. Do not treat as runtime-verified.
 *
 * Linux fallback backend: one `gst-play-1.0` process per track. Pause/resume
 * via SIGSTOP/SIGCONT (stdin keys only reach gst-play from a tty, same
 * limitation as ffplay); 'q' on stdin is still offered before a kill.
 * Position is clock-estimated.
 * Relies on the scrubbed worker env (XDG_RUNTIME_DIR) reaching a
 * PipeWire/PulseAudio server; no DISPLAY/WAYLAND_DISPLAY is needed.
 */
export class GStreamerPlayer extends PerTrackPlayer {
  constructor(opts: GStreamerPlayerOptions = {}) {
    super({
      kind: 'gstreamer',
      unplayable: [],
      spawnFn: opts.spawnFn ?? spawn,
      now: opts.now,
    })
  }

  protected spawnSpec(path: string): SpawnSpec {
    return {
      command: 'gst-play-1.0',
      args: [path],
      // gst-play prints progress to stdout/stderr; drain both so pipes never block.
      stdio: ['pipe', 'pipe', 'pipe'],
      drainStdout: true,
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

  protected beforeKill(child: ChildProcess): void {
    writeToStdin(child, 'q')
  }

  protected async onGainChangedWhilePlaying(_gain: number): Promise<void> {
    // No verified live-gain API for gst-play-1.0 (unverified backend): the
    // base class still stores the gain and signal-mutes at 0, but level
    // changes do not respawn (gst-play has no seek we rely on here).
  }
}
