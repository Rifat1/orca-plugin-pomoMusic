import type { OrcaWorkerApi } from 'orca/worker'
import type { StateSnapshot } from '../protocol'

function defaultSnapshot(): StateSnapshot {
  const durationMin = 10
  return {
    status: 'idle',
    settings: {
      folderPath: '',
      durationMin,
      pauseMusicAtEnd: true,
    },
    activeFolderPath: '',
    sessionDurationMin: durationMin,
    library: [],
    currentTrackId: null,
    positionSec: 0,
    endsAtEpochMs: null,
    remainingSec: durationMin * 60,
    skippedCount: 0,
    player: { kind: 'none', degraded: [] },
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('getState', () => defaultSnapshot())
}
