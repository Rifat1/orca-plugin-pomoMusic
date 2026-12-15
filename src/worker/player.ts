import { AfplayPlayer } from './players/afplay.ts'
import { FfplayPlayer } from './players/ffplay.ts'
import { GStreamerPlayer } from './players/gstreamer.ts'
import { MpvPlayer } from './players/mpv.ts'
import { WindowsMediaPlayer } from './players/windows.ts'

// Canonical player backend contract. Implementations (mpv, ffplay, OS
// built-ins) live in this directory and code against this single copy.
export interface PlayerAdapter {
  readonly kind: string
  readonly id: string
  unplayableExtensions(): string[]
  canPlay(path: string): boolean
  play(path: string): Promise<void>
  /** Set playback gain 0..1 (never above 1.0). Implementations ramp where the backend allows. */
  setVolume(gain: number): Promise<void>
  pause(): Promise<void>
  resume(): Promise<void>
  stop(): Promise<void>
  positionSec(): number
  onEnded(cb: (err?: Error) => void): void
  dispose(): void
}

/**
 * Pick a player backend by probing PATH, in precedence order:
 * mpv → ffplay → OS built-in. `probe(cmd)` answers whether `cmd` exists;
 * `platform` is `process.platform`. Returns null when nothing usable exists
 * (linux without gst-play-1.0, darwin without afplay, unknown platforms).
 * win32's windows-media backend needs no probe: PowerShell/MediaPlayer ship
 * with Windows. `spawnFn` is injectable for tests; production passes the
 * real `node:child_process` spawn via main wiring.
 */
export function detectPlayer(
  probe: (cmd: string) => boolean,
  platform: string,
  spawnFn?: typeof import('node:child_process').spawn,
): PlayerAdapter | null {
  if (probe('mpv')) return new MpvPlayer({ spawnFn })
  if (probe('ffplay')) return new FfplayPlayer({ spawnFn })
  switch (platform) {
    case 'darwin':
      return probe('afplay') ? new AfplayPlayer({ spawnFn }) : null
    case 'win32':
      return new WindowsMediaPlayer({ spawnFn })
    case 'linux':
      return probe('gst-play-1.0') ? new GStreamerPlayer({ spawnFn }) : null
    default:
      return null
  }
}
