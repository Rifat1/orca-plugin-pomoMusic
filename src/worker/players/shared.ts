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
