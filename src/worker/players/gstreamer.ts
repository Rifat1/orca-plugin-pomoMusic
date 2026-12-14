import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { PerTrackPlayer, writeToStdin } from './shared.ts'
import type { SpawnFn, SpawnSpec } from './shared.ts'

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
    writeToStdin(child, 'p')
  }

  protected doResume(child: ChildProcess): void {
    writeToStdin(child, 'p')
  }

  protected beforeKill(child: ChildProcess): void {
    writeToStdin(child, 'q')
  }
}
