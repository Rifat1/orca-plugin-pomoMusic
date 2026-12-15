// Shared panel ↔ worker contract, declared once and imported by both sides.
export {}

export type SessionStatus = 'idle' | 'playing' | 'paused' | 'finished'

export interface TrackMeta {
  id: string
  title: string
  artist: string
  durationSec: number
  colorSeed: number
}

export interface StoredSettings {
  folderPath: string
  durationMin: number
  pauseMusicAtEnd: boolean
  /** Last slider level 0–100 (kept while muted so unmute restores it). */
  volume: number
  muted: boolean
}

export interface PlayerInfo {
  kind: string
  degraded: string[]
}

export interface StateSnapshot {
  status: SessionStatus
  settings: StoredSettings
  activeFolderPath: string
  sessionDurationMin: number
  library: TrackMeta[]
  currentTrackId: string | null
  positionSec: number
  endsAtEpochMs: number | null
  remainingSec: number
  skippedCount: number
  player: PlayerInfo
}

declare module 'orca' {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginRequests {
    getState: { input: Record<string, never>; output: StateSnapshot }
    setFolder: { input: { path: string }; output: StateSnapshot }
    play: { input: Record<string, never>; output: StateSnapshot }
    togglePlay: { input: Record<string, never>; output: StateSnapshot }
    next: { input: Record<string, never>; output: StateSnapshot }
    previous: { input: Record<string, never>; output: StateSnapshot }
    shuffle: { input: Record<string, never>; output: StateSnapshot }
    reset: { input: Record<string, never>; output: StateSnapshot }
    setDurationMin: { input: { minutes: number }; output: StateSnapshot }
    setPauseAtEnd: { input: { value: boolean }; output: StateSnapshot }
    selectTrack: { input: { trackId: string }; output: StateSnapshot }
    setVolume: { input: { level: number }; output: StateSnapshot }
    toggleMute: { input: Record<string, never>; output: StateSnapshot }
  }
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginPanelEvents {
    state: StateSnapshot
  }
}
