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
  volume: 70,
  muted: false,
}

function clampVolumeLevel(value: unknown): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.min(100, Math.max(0, Math.round(n)))
}

function sanitizeVolume(value: unknown): number {
  return Number.isFinite(Number(value)) ? clampVolumeLevel(value) : 70
}

/** An error-ended (or play-rejected) track that started within this window counts as an immediate failure. */
export const IMMEDIATE_FAILURE_WINDOW_MS = 1000
/** Consecutive immediate failures that trip the breaker: playback gives up to idle instead of respawning forever. */
export const MAX_CONSECUTIVE_IMMEDIATE_FAILURES = 3

/**
 * Session/timer state machine. Timer and music start and pause together;
 * expiry is driven by tick() (called by main's ~1s interval, or a fake clock
 * in tests). A live session captures its folder at build time: mid-session
 * setFolder only updates stored settings and applies at the next session
 * build or on reset(). setDurationMin instead resets the clock to the new
 * full length immediately, keeping the current track playing.
 *
 * Queue candidates are filtered by player.canPlay() whenever a queue is
 * built/appended (the library snapshot stays the full scanned library), so
 * known-unplayable formats are never spawned. The one exception is an
 * explicitly selected start track: user intent keeps it first even when
 * unplayable, and the immediate-failure breaker bounds any damage. The
 * breaker counts consecutive immediate failures — a play() rejection, or an
 * error-ended event within IMMEDIATE_FAILURE_WINDOW_MS of the track segment
 * start — and gives up to idle at the threshold (no expiry, no notification,
 * no further spawns). A natural end, a late error end, manual transport
 * navigation, resume, or a fresh session resets the streak; a successful
 * play() spawn alone does not, because some backends spawn fine and only
 * fail when the format is decoded.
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
  // Consecutive immediate failures (see class comment); reset on natural or
  // late ends, manual navigation, resume, and fresh sessions.
  private consecutiveImmediateFailures = 0
  // Segment start of the current track: last successful play() or resume().
  private currentTrackSegmentStartMs: number | null = null
  // Last slider level above zero, so unmuting after dragging to 0 (or a
  // restart with volume 0) restores the previous level, not the 70% default.
  private lastNonZeroVolume = 70

  constructor(private deps: CoreDeps) {
    // The ended error argument distinguishes a natural track end (advance,
    // reset the failure streak) from a fatal player error (counts toward
    // the immediate-failure breaker). Return the advancement promise
    // (adapters ignore it) so main.ts can route this callback through its
    // serialization chain and await the full advancement instead of racing
    // a concurrent handler.
    this.deps.player.onEnded((err) => this.handleEnded(err))
  }

  /** Effective playback gain 0..1 (capped at 1.0): silent while muted. */
  private effectiveGain(): number {
    if (this.settings.muted) return 0
    return Math.min(1, Math.max(0, this.settings.volume / 100))
  }

  private async applyGain(): Promise<void> {
    try {
      // Optional-chained: some test doubles/backends may not implement it yet.
      await this.deps.player.setVolume?.(this.effectiveGain())
    } catch {
      // Volume is best-effort; a backend failure must not break the session.
    }
  }

  async init(): Promise<StateSnapshot> {
    const loaded = await this.deps.loadSettings()
    this.settings = {
      ...loaded,
      volume: sanitizeVolume(loaded.volume),
      muted: typeof loaded.muted === 'boolean' ? loaded.muted : false,
    }
    this.lastNonZeroVolume = this.settings.volume > 0 ? this.settings.volume : 70
    await this.applyGain()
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

  /**
   * Picking a new focus length resets the clock to the full new length
   * immediately, keeping the current track/queue playing untouched:
   * playing re-anchors endsAt, paused replaces the frozen remaining,
   * finished returns to idle (toggle-on) or resumes counting (toggle-off,
   * where the music never stopped). Folder changes remain deferred.
   */
  async setDurationMin(m: number): Promise<StateSnapshot> {
    this.settings = { ...this.settings, durationMin: m }
    await this.deps.saveSettings({ ...this.settings })
    this.sessionDurationMin = m
    if (this.status === 'playing') {
      this.endsAtEpochMs = this.deps.now() + m * 60_000
    } else if (this.status === 'paused') {
      this.remainingMs = m * 60_000
    } else if (this.status === 'finished') {
      if (this.musicPlaying) {
        this.status = 'playing'
        this.endsAtEpochMs = this.deps.now() + m * 60_000
        this.remainingMs = null
      } else {
        this.status = 'idle'
        this.endsAtEpochMs = null
        this.remainingMs = null
      }
    }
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

  /** Slider level 0–100 (clamped). Level > 0 unmutes; level 0 is silent but remembers the last non-zero level. */
  async setVolume(level: number): Promise<StateSnapshot> {
    const v = clampVolumeLevel(level)
    this.settings = { ...this.settings, volume: v }
    if (v > 0) {
      this.settings.muted = false
      this.lastNonZeroVolume = v
    } else {
      this.settings.muted = true
    }
    await this.deps.saveSettings({ ...this.settings })
    await this.applyGain()
    this.emit()
    return this.getState()
  }

  /** Speaker toggle: muting keeps the level; unmuting restores the last non-zero level. */
  async toggleMute(): Promise<StateSnapshot> {
    if (this.effectiveGain() > 0) {
      this.settings = { ...this.settings, muted: true }
    } else {
      this.settings = { ...this.settings, muted: false }
      if (this.settings.volume === 0) {
        this.settings.volume = this.lastNonZeroVolume
      }
    }
    await this.deps.saveSettings({ ...this.settings })
    await this.applyGain()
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
    // Manual transport intervention breaks any auto-advancement failure streak.
    this.consecutiveImmediateFailures = 0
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
    this.consecutiveImmediateFailures = 0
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
    this.consecutiveImmediateFailures = 0
    this.currentTrackSegmentStartMs = null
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
      // Throws 'unknown track' before any state changes if absent. Fill
      // comes from playable tracks only, but an explicitly selected track
      // stays first even when the backend cannot play it (user intent;
      // the breaker bounds a resulting immediate failure).
      const queue = createQueue(this.queueSourceTracks(this.library, this.activeFolderPath, trackId), {
        fillSec,
        startTrackId: trackId,
      })
      this.queue = queue
      this.currentIndex = 0
      this.consecutiveImmediateFailures = 0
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

  private canPlayTrack(folder: string, track: TrackMeta): boolean {
    try {
      return this.deps.player.canPlay(join(folder, ...track.id.split('/')))
    } catch {
      // A broken canPlay predicate must not crash queue building; treat the
      // track as unplayable rather than spawning blind.
      return false
    }
  }

  /** Tracks the detected backend can actually play, judged against `folder`. */
  private playableTracks(tracks: TrackMeta[], folder: string): TrackMeta[] {
    return tracks.filter((t) => this.canPlayTrack(folder, t))
  }

  /**
   * Queue candidates: playable tracks only, plus — when a start track was
   * explicitly chosen — that track itself even if unplayable, so it stays
   * first per user intent (see class comment). `createQueue` still throws
   * 'unknown track' for an id absent from the library.
   */
  private queueSourceTracks(
    tracks: TrackMeta[],
    folder: string,
    startTrackId?: string | null,
  ): TrackMeta[] {
    const playable = this.playableTracks(tracks, folder)
    if (startTrackId == null) return playable
    if (playable.some((t) => t.id === startTrackId)) return playable
    const start = tracks.find((t) => t.id === startTrackId)
    return start ? [...playable, start] : playable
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
    // unknown start track throws with the prior session untouched. Queue
    // candidates are playable-only; an explicitly selected unplayable start
    // track is kept first (user intent, breaker-bounded).
    const queue = createQueue(
      this.queueSourceTracks(effective.tracks, effective.folder, startTrackId ?? null),
      {
        fillSec: durationMin * 60,
        startTrackId: startTrackId ?? null,
      },
    )
    this.commitLibrary(effective.folder, effective.tracks, effective.skipped)
    this.sessionDurationMin = durationMin
    this.consecutiveImmediateFailures = 0
    this.currentTrackSegmentStartMs = null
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
   * track, giving up to idle once the queue is exhausted or the
   * immediate-failure breaker trips. Queues are playable-filtered at build
   * time, so the only known-unplayable spawn here is an explicitly selected
   * start track; rejections from playable tracks also count toward the
   * breaker, bounding attempts even in a long appended cycle.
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
        this.consecutiveImmediateFailures += 1
        if (this.consecutiveImmediateFailures >= MAX_CONSECUTIVE_IMMEDIATE_FAILURES) {
          await this.giveUpToIdle()
          return false
        }
        i += 1
        continue
      }
      if (generation !== this.playGeneration) return false
      // Deliberately no failure-streak reset here: some backends spawn fine
      // and fail only at decode time (reported via an error-ended event).
      this.currentTrackSegmentStartMs = this.deps.now()
      this.trackStartedInPlayer = true
      this.musicPlaying = true
      // Reapply the current gain on every track start: volume survives track
      // changes (backends that bake gain into spawn args read it back here).
      await this.applyGain()
      this.emit()
      return true
    }
    if (generation !== this.playGeneration) return false
    await this.giveUpToIdle()
    return false
  }

  /**
   * Give up on the session to idle: queue discarded, player stopped, no
   * timer expiry and no notification. Used by queue exhaustion and by the
   * immediate-failure breaker.
   */
  private async giveUpToIdle(): Promise<void> {
    this.playGeneration += 1
    this.queue = []
    this.currentIndex = -1
    this.status = 'idle'
    this.endsAtEpochMs = null
    this.remainingMs = null
    this.musicPlaying = false
    this.trackStartedInPlayer = false
    this.consecutiveImmediateFailures = 0
    this.currentTrackSegmentStartMs = null
    this.sessionDurationMin = this.settings.durationMin
    try {
      await this.deps.player.stop()
    } catch {
      // Best effort.
    }
    this.emit()
  }

  /** Append a reshuffled cycle of playable tracks filling fillSec, avoiding an immediate repeat of the current track. */
  private appendCycle(fillSec: number): boolean {
    const playable = this.playableTracks(this.library, this.activeFolderPath)
    if (playable.length === 0 || !(fillSec > 0)) return false
    const cycle = createQueue(playable, { fillSec })
    if (cycle.length === 0) return false
    const current = this.currentId()
    if (current !== null && playable.length > 1 && cycle[0] === current) {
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

  private async handleEnded(err?: Error): Promise<void> {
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
      if (err != null) {
        // Error end: an immediate failure (within the window of the current
        // track segment start) counts toward the breaker; a late failure
        // means the track substantially played, so the streak resets. Either
        // way advancement continues unless the breaker trips — giving up to
        // idle with no further spawns, expiry, or notification.
        const startedAt = this.currentTrackSegmentStartMs
        const immediate =
          startedAt === null || this.deps.now() - startedAt <= IMMEDIATE_FAILURE_WINDOW_MS
        if (immediate) {
          this.consecutiveImmediateFailures += 1
          if (this.consecutiveImmediateFailures >= MAX_CONSECUTIVE_IMMEDIATE_FAILURES) {
            await this.giveUpToIdle()
            return
          }
        } else {
          this.consecutiveImmediateFailures = 0
        }
      } else {
        // Natural end: a completed track breaks any failure streak.
        this.consecutiveImmediateFailures = 0
      }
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
    // Manual resume is fresh user intent: clear any failure streak, and a
    // successful resume re-anchors the track segment start.
    this.consecutiveImmediateFailures = 0
    if (this.trackStartedInPlayer && this.currentIndex >= 0) {
      const generation = ++this.playGeneration
      try {
        await this.deps.player.resume()
        if (generation === this.playGeneration) {
          this.musicPlaying = true
          this.currentTrackSegmentStartMs = this.deps.now()
        }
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
