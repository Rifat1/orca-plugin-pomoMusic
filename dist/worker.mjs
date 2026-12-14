// src/worker/main.ts
function defaultSnapshot() {
  const durationMin = 10;
  return {
    status: "idle",
    settings: {
      folderPath: "",
      durationMin,
      pauseMusicAtEnd: true
    },
    activeFolderPath: "",
    sessionDurationMin: durationMin,
    library: [],
    currentTrackId: null,
    positionSec: 0,
    endsAtEpochMs: null,
    remainingSec: durationMin * 60,
    skippedCount: 0,
    player: { kind: "none", degraded: [] }
  };
}
function activate(orca) {
  orca.panels.handle("getState", () => defaultSnapshot());
}
export {
  activate as default
};
