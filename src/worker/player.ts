// Canonical player backend contract. Implementations (mpv, ffplay, OS
// built-ins) live in this directory and code against this single copy.
export interface PlayerAdapter {
  readonly kind: string
  readonly id: string
  unplayableExtensions(): string[]
  canPlay(path: string): boolean
  play(path: string): Promise<void>
  pause(): Promise<void>
  resume(): Promise<void>
  stop(): Promise<void>
  positionSec(): number
  onEnded(cb: (err?: Error) => void): void
  dispose(): void
}
