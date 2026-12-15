import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import type { PlayerAdapter } from '../player.ts'
import {
  EstimatedClock,
  clampGain,
  guardStdin,
  makeCanPlay,
  nextInstanceId,
  rampGain,
  writeToStdin,
} from './shared.ts'
import type { SpawnFn } from './shared.ts'

export interface WindowsMediaPlayerOptions {
  spawnFn?: SpawnFn
  now?: () => number
}

const UNPLAYABLE = ['.ogg', '.opus']

/**
 * UNVERIFIED — no Windows machine available in v1; written to the
 * PlayerAdapter interface and unit-testable only behind fakes. Do not treat
 * as runtime-verified.
 *
 * Persistent PowerShell host (-STA, required by WPF MediaPlayer) driven by
 * line commands on stdin ('|'-separated; '|' is invalid in Windows file
 * names, so paths survive verbatim): play|<path>, pause, resume, stop,
 * volume|<percent>, position, quit. The host replies with 'ended', 'position|<sec>' and
 * 'error|<message>' lines on stdout. The host script is passed inline via
 * `-Command <script>` (spawn argv form, no shell quoting) so stdin stays
 * free for the protocol — `-Command -` would consume stdin as script source.
 * Position reported to the core is clock-estimated; host position replies
 * only rebase the estimate.
 */
const HOST_SCRIPT = `
$ErrorActionPreference = 'Continue'
try { Add-Type -AssemblyName PresentationCore } catch {
  [Console]::Out.WriteLine('error|' + $_.Exception.Message); [Console]::Out.Flush(); exit 1
}
$player = New-Object System.Windows.Media.MediaPlayer
$player.add_MediaEnded({ [Console]::Out.WriteLine('ended'); [Console]::Out.Flush() })
while (($line = [Console]::In.ReadLine()) -ne $null) {
  try {
    $parts = $line.Split('|', 2)
    $cmd = $parts[0]
    if ($cmd -eq 'play') { $player.Open([Uri]$parts[1]); $player.Play() }
    elseif ($cmd -eq 'pause') { $player.Pause() }
    elseif ($cmd -eq 'resume') { $player.Play() }
    elseif ($cmd -eq 'stop') { $player.Stop() }
    elseif ($cmd -eq 'volume') { $player.Volume = [double]$parts[1] }
    elseif ($cmd -eq 'position') {
      $pos = 0
      if ($player.NaturalDuration.HasTimeSpan) { $pos = $player.Position.TotalSeconds }
      [Console]::Out.WriteLine('position|' + $pos); [Console]::Out.Flush()
    }
    elseif ($cmd -eq 'quit') { $player.Stop(); break }
  } catch {
    [Console]::Out.WriteLine('error|' + $_.Exception.Message); [Console]::Out.Flush()
  }
}
`

export class WindowsMediaPlayer implements PlayerAdapter {
  readonly kind = 'windows-media'
  readonly id: string

  private readonly spawnFn: SpawnFn
  private readonly clock: EstimatedClock
  private readonly canPlayFn = makeCanPlay(UNPLAYABLE)

  private child: ChildProcess | null = null
  private buffer = ''
  private paused = false
  private trackLoaded = false
  private intentionalEnd = false
  private disposed = false
  private endedCb: ((err?: Error) => void) | null = null
  private gain = 1
  private volumeRamp = 0

  constructor(opts: WindowsMediaPlayerOptions = {}) {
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
    if (this.disposed) throw new Error('windows-media player disposed')
    this.ensureHost()
    this.intentionalEnd = false
    this.trackLoaded = true
    this.paused = false
    this.clock.reset()
    this.writeLine(`play|${path}`)
    this.writeLine(`volume|${Math.round(clampGain(this.gain) * 100)}`)
  }

  async setVolume(gainRaw: number): Promise<void> {
    const target = clampGain(gainRaw)
    const from = this.gain
    this.gain = target
    if (this.disposed || !this.child) return
    const token = ++this.volumeRamp
    await rampGain(
      from,
      target,
      async (g) => {
        this.writeLine(`volume|${Math.round(g * 100)}`)
      },
      () => token === this.volumeRamp && !this.disposed,
    )
  }

  async pause(): Promise<void> {
    if (this.disposed || !this.child || !this.trackLoaded || this.paused) return
    this.writeLine('pause')
    this.paused = true
    this.clock.pause()
  }

  async resume(): Promise<void> {
    if (this.disposed || !this.child || !this.trackLoaded || !this.paused) return
    this.writeLine('resume')
    this.paused = false
    this.clock.resume()
  }

  async stop(): Promise<void> {
    this.intentionalEnd = true
    this.trackLoaded = false
    this.paused = false
    this.clock.stop()
    if (this.child) this.writeLine('stop')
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
    if (this.child) {
      this.writeLine('quit')
      try {
        this.child.stdin?.end()
      } catch {
        // Already closed.
      }
      try {
        this.child.kill()
      } catch {
        // Already gone.
      }
      this.child = null
    }
  }

  // --- internals ---------------------------------------------------------

  private ensureHost(): void {
    if (this.child) return
    const child = this.spawnFn(
      'powershell',
      ['-NoProfile', '-STA', '-Command', HOST_SCRIPT],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    this.child = child
    guardStdin(child)
    child.stderr?.on('data', () => {})
    child.stdout?.on('data', (chunk: Buffer) => this.handleStdout(chunk))
    child.on('error', (err) => {
      if (this.child !== child || this.disposed) return
      this.child = null
      if (this.trackLoaded && !this.intentionalEnd) {
        this.trackLoaded = false
        this.endedCb?.(err instanceof Error ? err : new Error(String(err)))
      }
    })
    child.on('exit', () => {
      if (this.child !== child) return
      this.child = null
      if (this.disposed || this.intentionalEnd) return
      if (this.trackLoaded) {
        this.trackLoaded = false
        this.endedCb?.(new Error('windows-media host exited during playback'))
      }
    })
  }

  private handleStdout(chunk: Buffer): void {
    this.buffer += chunk.toString()
    let idx: number
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim()
      this.buffer = this.buffer.slice(idx + 1)
      if (line) this.handleLine(line)
    }
  }

  private handleLine(line: string): void {
    if (line === 'ended') {
      if (this.trackLoaded && !this.intentionalEnd && !this.disposed) {
        this.trackLoaded = false
        this.endedCb?.()
      }
      return
    }
    const sep = line.indexOf('|')
    if (sep < 0) return
    const head = line.slice(0, sep)
    const rest = line.slice(sep + 1)
    if (head === 'position') {
      const value = Number(rest)
      if (Number.isFinite(value) && value >= 0 && this.trackLoaded) {
        this.clock.rebase(value)
      }
    } else if (head === 'error') {
      if (this.trackLoaded && !this.intentionalEnd && !this.disposed) {
        this.trackLoaded = false
        this.endedCb?.(new Error(`windows-media: ${rest}`))
      }
    }
  }

  private writeLine(line: string): void {
    writeToStdin(this.child, `${line}\n`)
  }
}
