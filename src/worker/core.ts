import { join } from 'node:path'
import type { SessionStatus, StateSnapshot, StoredSettings, TrackMeta } from '../protocol.ts'
import type { PlayerAdapter } from './player.ts'
import { createQueue, shuffleUpcoming } from './queue.ts'

export interface CoreDeps {
  player: PlayerAdapter
  now: () => number
  loadSettings: () => Promise<StoredSettings>
  saveSettings: (s: StoredSettings) => Promise<void>
  scan: (folder: string) => Promise<{ tracks: TrackMeta[]; skipped: number }>
  onState: (s: StateSnapshot) => void
  notify: (title: string, body?: string) => void
}

const DEFAULT_SETTINGS: StoredSettings = {
  folderPath: '',
  durationMin: 10,
  pauseMusicAtEnd: true,
}

/**
 * Session/timer state machine. Timer and music start and pause together;
 * expiry is driven by tick() (called by main's ~1s interval, or a fake clock
 * in tests). A live session captures its duration and folder at build time:
 * mid-session setFolder/setDurationMin only update stored settings and apply
 * at the next session build or on reset().
 */
export class WorkerCore {
  private settings: StoredSettings = { ...DEFAULT_SETTINGS }
  private activeFolderPath = ''
  private library: TrackMeta[] = []
  private skippedCount = 0
  private status: SessionStatus = 'idle'
  private queue: string[] = []
  private currentIndex = -1
  private sessionDurationMin = DEFAULT_SETTINGS.durationMin
  private endsAtEpochMs: number | null = null
  // Frozen time left while paused (0 once finished); null in other states.
  private remainingMs: number | null = null
  // Player is currently playing the current track (also true after a
  // toggle-off expiry, where music continues under transport control).
  private musicPlaying = false
  // Player was told to play the current track (so resume() is valid for it).
  // False when the track was selected/moved to while paused and not started.
  private trackStartedInPlayer = false
  // Bumped whenever playback intent changes so a superseded in-flight
  // play() resolution cannot resurrect stale state.
  private playGeneration = 0
  private endedAdvanceInFlight = false

  constructor(private deps: CoreDeps) {
    // A player-ended event from an adapter may carry an error; either way it
    // means the current track is over and advancement handles it the same.
    // Return the advancement promise (adapters ignore it) so main.ts can
    // route this callback through its serialization chain and await the
    // full advancement instead of racing a concurrent handler.
    this.deps.player.onEnded(() => this.handleEnded())
  }

  async init(): Promise<StateSnapshot> {
    const loaded = await this.deps.loadSettings()
    this.settings = { ...loaded }
    this.status = 'idle'
    this.queue = []
    this.currentIndex = -1
    this.endsAtEpochMs = null
    this.remainingMs = null
    this.musicPlaying = false
    this.trackStartedInPlayer = false
    this.sessionDurationMin = loaded.durationMin
    if (loaded.folderPath) {
      const result = await this.deps.scan(loaded.folderPath)
      this.commitLibrary(loaded.folderPath, result.tracks, result.skipped)
    } else {
      this.commitLibrary('', [], 0)
    }
    this.emit()
    return this.getState()
  }

  getState(): StateSnapshot {
    const currentTrackId =
      this.currentIndex >= 0 ? (this.queue[this.currentIndex] ?? null) : null
    let positionSec = 0
    if (currentTrackId !== null && this.trackStartedInPlayer) {
      try {
        const p = this.deps.player.positionSec()
        positionSec = Number.isFinite(p) && p > 0 ? p : 0
      } catch {
        positionSec = 0
      }
    }
    let degraded: string[] = []
    try {
      degraded = this.deps.player.unplayableExtensions()
    } catch {
      degraded = []
    }
    return {
      status: this.status,
      settings: { ...this.settings },
      activeFolderPath: this.activeFolderPath,
      sessionDurationMin: this.sessionDurationMin,
      library: [...this.library],
      currentTrackId,
      positionSec,
      endsAtEpochMs: this.status === 'playing' ? this.endsAtEpochMs : null,
      remainingSec: this.remainingSecNow(),
      skippedCount: this.skippedCount,
      player: { kind: this.deps.player.kind, degraded },
    }
  }

  /** Expiry check, driven externally (~1s interval in main, fake clock in tests). */
  tick(): void {
    if (this.status !== 'playing') return
    if (this.endsAtEpochMs === null) return
    if (this.deps.now() < this.endsAtEpochMs) return
    this.expire()
  }

  async setFolder(path: string): Promise<StateSnapshot> {
    this.settings = { ...this.settings, folderPath: path }
    await this.deps.saveSettings({ ...this.settings })
    if (this.status === 'idle') {
      // Idle changes apply immediately: rescan now.
      if (path) {
        const result = await this.deps.scan(path)
        this.commitLibrary(path, result.tracks, result.skipped)
      } else {
        this.commitLibrary('', [], 0)
      }
      this.sessionDurationMin = this.settings.durationMin
    }
    // While a session is live (playing/paused/finished) this is stored only:
    // no rescan, no endsAt change; it applies at the next session build or
    // on reset().
    this.emit()
    return this.getState()
  }

  async setDurationMin(m: number): Promise<StateSnapshot> {
    this.settings = { ...this.settings, durationMin: m }
    await this.deps.saveSettings({ ...this.settings })
    if (this.status === 'idle') {
      this.sessionDurationMin = m
    }
    // Mid-session: stored only; sessionDurationMin and endsAt are untouched.
    this.emit()
    return this.getState()
  }

  async setPauseAtEnd(v: boolean): Promise<StateSnapshot> {
    this.settings = { ...this.settings, pauseMusicAtEnd: v }
    await this.deps.saveSettings({ ...this.settings })
    // Applies live: it is read at timer expiry.
    this.emit()
    return this.getState()
  }

  async play(): Promise<StateSnapshot> {
    if (this.status === 'playing') return this.getState()
    if (this.status === 'paused') return this.resumePlayback()
    // idle or finished: build a fresh session (applying any pending folder).
    return this.buildFreshSession()
  }

  async togglePlay(): Promise<StateSnapshot> {
    if (this.status === 'playing') return this.pausePlayback()
    if (this.status === 'paused') return this.resumePlayback()
    return this.buildFreshSession()
  }

  async next(): Promise<StateSnapshot> {
    if (this.currentIndex < 0 || this.queue.length === 0) return this.getState()
    if (this.currentIndex < this.queue.length - 1) {
      this.currentIndex += 1
      if (this.status === 'playing' || this.musicPlaying) {
        await this.startTrackFrom(this.currentIndex)
      } else {
        this.playGeneration += 1
        this.trackStartedInPlayer = false
      }
      this.emit()
      return this.getState()
    }
    // At the last queued track.
    if (this.status === 'playing') {
      const remainingSec =
        this.endsAtEpochMs !== null ? (this.endsAtEpochMs - this.deps.now()) / 1000 : 0
      if (remainingSec > 0 && this.appendCycle(remainingSec)) {
        await this.startTrackFrom(this.currentIndex + 1)
      }
    } else if (this.status === 'finished' && this.musicPlaying) {
      // Music continues under transport control after a toggle-off expiry:
      // an explicit next past the end reshuffles a new cycle.
      if (this.appendCycle(this.sessionDurationMin * 60)) {
        await this.startTrackFrom(this.currentIndex + 1)
      }
    }
    this.emit()
    return this.getState()
  }

  async previous(): Promise<StateSnapshot> {
    if (this.currentIndex < 0 || this.queue.length === 0) return this.getState()
    if (this.currentIndex > 0) this.currentIndex -= 1
    // At the first track, previous restarts it.
    if (this.status === 'playing' || this.musicPlaying) {
      await this.startTrackFrom(this.currentIndex)
    } else {
      this.playGeneration += 1
      this.trackStartedInPlayer = false
    }
    this.emit()
    return this.getState()
  }

  async shuffle(): Promise<StateSnapshot> {
    if (this.queue.length > 0 && this.currentIndex >= 0) {
      this.queue = shuffleUpcoming(this.queue, this.currentIndex)
    }
    this.emit()
    return this.getState()
  }

  async reset(): Promise<StateSnapshot> {
    const hadSession =
      this.queue.length > 0 || this.currentIndex >= 0 || this.musicPlaying
    this.playGeneration += 1
    this.status = 'idle'
    this.queue = []
    this.currentIndex = -1
    this.endsAtEpochMs = null
    this.remainingMs = null
    this.musicPlaying = false
    this.trackStartedInPlayer = false
    this.sessionDurationMin = this.settings.durationMin
    if (hadSession) {
      try {
        await this.deps.player.stop()
      } catch {
        // Best effort: the session is already discarded.
      }
    }
    // Applies any pending folder (rescans only if it changed) and the
    // stored duration (via sessionDurationMin above).
    await this.applyPendingFolder()
    this.emit()
    return this.getState()
  }

  async selectTrack(trackId: string): Promise<StateSnapshot> {
    if (this.status === 'playing' || this.status === 'paused') {
      // Jump playback but keep the timer: rebuild the queue to fill the
      // remaining time starting at the selected track, endsAt untouched.
      const fillSec =
        this.status === 'playing'
          ? Math.max(
              0,
              this.endsAtEpochMs !== null
                ? (this.endsAtEpochMs - this.deps.now()) / 1000
                : 0,
            )
          : (this.remainingMs ?? 0) / 1000
      // Throws 'unknown track' before any state changes if absent.
      const queue = createQueue(this.library, { fillSec, startTrackId: trackId })
      this.queue = queue
      this.currentIndex = 0
      if (this.status === 'playing') {
        await this.startTrackFrom(0)
      } else {
        this.playGeneration += 1
        this.musicPlaying = false
        this.trackStartedInPlayer = false
      }
      this.emit()
      return this.getState()
    }
    // idle or finished: build a fresh session from the selected track.
    return this.buildFreshSession(trackId)
  }

  // --- internals ---------------------------------------------------------

  private remainingSecNow(): number {
    if (this.status === 'playing' && this.endsAtEpochMs !== null) {
      return Math.max(0, Math.ceil((this.endsAtEpochMs - this.deps.now()) / 1000))
    }
    if (this.status === 'paused') {
      return Math.max(0, Math.ceil((this.remainingMs ?? 0) / 1000))
    }
    if (this.status === 'finished') return 0
    return this.sessionDurationMin * 60
  }

  private currentId(): string | null {
    return this.currentIndex >= 0 ? (this.queue[this.currentIndex] ?? null) : null
  }

  private absPath(id: string): string {
    return join(this.activeFolderPath, ...id.split('/'))
  }

  private commitLibrary(folder: string, tracks: TrackMeta[], skipped: number): void {
    this.activeFolderPath = folder
    this.library = tracks
    this.skippedCount = skipped
  }

  /** Library a new session would use: scans (without committing) if a folder change is pending. */
  private async peekEffectiveLibrary(): Promise<{
    folder: string
    tracks: TrackMeta[]
    skipped: number
  }> {
    if (this.settings.folderPath === this.activeFolderPath) {
      return { folder: this.activeFolderPath, tracks: this.library, skipped: this.skippedCount }
    }
    if (!this.settings.folderPath) {
      return { folder: '', tracks: [], skipped: 0 }
    }
    const result = await this.deps.scan(this.settings.folderPath)
    return { folder: this.settings.folderPath, tracks: result.tracks, skipped: result.skipped }
  }

  private async applyPendingFolder(): Promise<void> {
    const effective = await this.peekEffectiveLibrary()
    this.commitLibrary(effective.folder, effective.tracks, effective.skipped)
  }

  private async buildFreshSession(startTrackId?: string): Promise<StateSnapshot> {
    // A previous session may still hold the player (playing after a
    // toggle-off expiry, or paused mid-track after a toggle-on expiry).
    const hadPlayerTrack = this.musicPlaying || this.trackStartedInPlayer
    const effective = await this.peekEffectiveLibrary()
    const durationMin = this.settings.durationMin
    // Build (and validate) the queue before committing session state, so an
    // unknown start track throws with the prior session untouched.
    const queue = createQueue(effective.tracks, {
      fillSec: durationMin * 60,
      startTrackId: startTrackId ?? null,
    })
    this.commitLibrary(effective.folder, effective.tracks, effective.skipped)
    this.sessionDurationMin = durationMin
    if (queue.length === 0) {
      this.queue = []
      this.currentIndex = -1
      this.status = 'idle'
      this.endsAtEpochMs = null
      this.remainingMs = null
      this.musicPlaying = false
      this.trackStartedInPlayer = false
      if (hadPlayerTrack) {
        this.playGeneration += 1
        try {
          await this.deps.player.stop()
        } catch {
          // Best effort.
        }
      }
      this.emit()
      return this.getState()
    }
    this.queue = queue
    this.currentIndex = 0
    this.endsAtEpochMs = this.deps.now() + durationMin * 60_000
    this.remainingMs = null
    this.status = 'playing'
    this.musicPlaying = false
    this.trackStartedInPlayer = false
    await this.startTrackFrom(0)
    this.emit()
    return this.getState()
  }

  /**
   * Start playback at queue[index]; a play error skips forward to the next
   * track, giving up to idle once the queue is exhausted.
   */
  private async startTrackFrom(index: number): Promise<boolean> {
    const generation = ++this.playGeneration
    let i = index
    while (i < this.queue.length) {
      const id = this.queue[i]
      this.currentIndex = i
      try {
        await this.deps.player.play(this.absPath(id))
      } catch {
        if (generation !== this.playGeneration) return false
        i += 1
        continue
      }
      if (generation !== this.playGeneration) return false
      this.trackStartedInPlayer = true
      this.musicPlaying = true
      this.emit()
      return true
    }
    if (generation !== this.playGeneration) return false
    this.queue = []
    this.currentIndex = -1
    this.status = 'idle'
    this.endsAtEpochMs = null
    this.remainingMs = null
    this.musicPlaying = false
    this.trackStartedInPlayer = false
    this.sessionDurationMin = this.settings.durationMin
    try {
      await this.deps.player.stop()
    } catch {
      // Best effort.
    }
    this.emit()
    return false
  }

  /** Append a reshuffled cycle filling fillSec, avoiding an immediate repeat of the current track. */
  private appendCycle(fillSec: number): boolean {
    if (this.library.length === 0 || !(fillSec > 0)) return false
    const cycle = createQueue(this.library, { fillSec })
    if (cycle.length === 0) return false
    const current = this.currentId()
    if (current !== null && this.library.length > 1 && cycle[0] === current) {
      const swapIndex = cycle.findIndex((t, idx) => idx > 0 && t !== current)
      if (swapIndex > 0) {
        const tmp = cycle[0]
        cycle[0] = cycle[swapIndex]
        cycle[swapIndex] = tmp
      }
    }
    this.queue = [...this.queue, ...cycle]
    return true
  }

  private async advanceNatural(): Promise<void> {
    if (this.currentIndex < this.queue.length - 1) {
      await this.startTrackFrom(this.currentIndex + 1)
      return
    }
    if (this.status === 'playing') {
      // Session still running at queue exhaustion: reshuffle-cycle to fill
      // the remaining time.
      const remainingSec =
        this.endsAtEpochMs !== null ? (this.endsAtEpochMs - this.deps.now()) / 1000 : 0
      if (remainingSec > 0 && this.appendCycle(remainingSec)) {
        await this.startTrackFrom(this.currentIndex + 1)
      } else {
        this.musicPlaying = false
        this.trackStartedInPlayer = false
        this.emit()
      }
      return
    }
    // Finished (toggle-off) with the queue exhausted: the timer ended, so no
    // new cycle — music simply stops at the end of the last track.
    this.musicPlaying = false
    this.trackStartedInPlayer = false
    this.emit()
  }

  private async handleEnded(): Promise<void> {
    if (this.endedAdvanceInFlight) return
    if (!this.musicPlaying) return
    if (this.status === 'playing') {
      if (this.currentIndex < 0) return
      // Expiry race: a track ending at/after endsAt must not advance the
      // queue — tick() owns finishing the session.
      if (this.endsAtEpochMs !== null && this.deps.now() >= this.endsAtEpochMs) return
    } else if (this.status === 'finished') {
      // Only reachable in the toggle-off case (musicPlaying stayed true);
      // a toggle-on expiry clears musicPlaying before pausing the player,
      // so a late ended event after expiry is ignored there.
      if (this.currentIndex < 0) return
    } else {
      return
    }
    this.endedAdvanceInFlight = true
    try {
      await this.advanceNatural()
    } catch {
      // startTrackFrom handles play errors; never let advancement throw
      // into the player's callback.
    } finally {
      this.endedAdvanceInFlight = false
    }
  }

  /** Timer expiry transition. Synchronous state change first so racing player events see the final state. */
  private expire(): void {
    if (this.status === 'finished') return
    const pauseAtEnd = this.settings.pauseMusicAtEnd
    this.status = 'finished'
    this.endsAtEpochMs = null
    this.remainingMs = 0
    if (pauseAtEnd) {
      this.musicPlaying = false
      this.playGeneration += 1
      try {
        void Promise.resolve(this.deps.player.pause()).catch(() => {})
      } catch {
        // Best effort: the session is finished regardless.
      }
    }
    // Toggle off: musicPlaying/trackStartedInPlayer stay true and the
    // player keeps playing the current track under transport control.
    try {
      this.deps.notify('Focus session complete')
    } catch {
      // Notification failure must not break the state machine.
    }
    this.emit()
  }

  private async pausePlayback(): Promise<StateSnapshot> {
    if (this.status !== 'playing') return this.getState()
    this.remainingMs =
      this.endsAtEpochMs !== null
        ? Math.max(0, this.endsAtEpochMs - this.deps.now())
        : 0
    this.endsAtEpochMs = null
    this.status = 'paused'
    this.musicPlaying = false
    this.playGeneration += 1
    try {
      await this.deps.player.pause()
    } catch {
      // State is paused regardless; a later resume falls back to play().
    }
    this.emit()
    return this.getState()
  }

  private async resumePlayback(): Promise<StateSnapshot> {
    if (this.status !== 'paused') return this.getState()
    const remaining = this.remainingMs ?? 0
    if (remaining <= 0) {
      this.expire()
      return this.getState()
    }
    this.endsAtEpochMs = this.deps.now() + remaining
    this.remainingMs = null
    this.status = 'playing'
    if (this.trackStartedInPlayer && this.currentIndex >= 0) {
      const generation = ++this.playGeneration
      try {
        await this.deps.player.resume()
        if (generation === this.playGeneration) this.musicPlaying = true
      } catch {
        if (generation === this.playGeneration) {
          // Resume failed: restart the track via play (with skip-on-error).
          await this.startTrackFrom(this.currentIndex)
        }
      }
    } else if (this.currentIndex >= 0) {
      // Current track was never started in the player (selected/moved to
      // while paused): start it instead of resuming the old track.
      await this.startTrackFrom(this.currentIndex)
    }
    this.emit()
    return this.getState()
  }

  private emit(): void {
    try {
      this.deps.onState(this.getState())
    } catch {
      // The state machine is independent of any panel listener: a missing
      // or broken onState consumer must not break the live session.
    }
  }
}
