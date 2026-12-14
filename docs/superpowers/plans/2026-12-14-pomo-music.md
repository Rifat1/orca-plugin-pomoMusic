# Pomo Music Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship Pomo Music v1.0.0 — an MIT-licensed Orca plugin with an HTML panel matching the mockups, a trusted Node worker that owns the pomodoro timer and local-music playback via detected system players, published to a public GitHub repo (`Rifat1/orca-plugin-pomoMusic`) and listed on orca.dev.

**Architecture:** The panel is a remote control only (Orca sandboxes it away from the filesystem). All state lives in the worker: folder scan + metadata, session queue, countdown from wall-clock timestamps, and a backend-agnostic player adapter spawning mpv/ffplay or an OS player. Panel and worker share one typed protocol (`src/protocol.ts`); the worker ships as a single esbuild bundle (`dist/worker.mjs`, source in repo) because catalog/GitHub installs copy the folder tree without running `npm install`.

**Tech Stack:** Orca plugin manifest v2 (`trusted-worker`), vanilla HTML/CSS/JS panel (no framework, no build), TypeScript worker transpiled/bundled with esbuild, `music-metadata` (pure JS, bundled), Nodetest via `orca plugin test`, `orca plugin validate/check/shot` for verification.

**Spec:** `docs/superpowers/specs/2026-12-14-pomo-music-design.md`

## Global Constraints

- Manifest: `manifestVersion: 2`, `execution: "trusted-worker"`, `id: "pomo-music"`, `pluginApi: 1`, `engines.orca: ">=1.4.248"`, `license: "MIT"`, **no `publisher` field** (deprecated; Orca derives it from the repo owner `rifat1`).
- Plugin folder ≤2000 files / ≤50MiB total; panel entry ≤10MiB; no bundled player binaries (ffmpeg/mpv) — system players only, detected at runtime with OS fallback.
- Panel↔worker bridge caps: posts ≤256KiB each, ≤200 posts/10s (state ticks ≤1Hz); `plugin.request` answers ≤1MiB. Library target ~118 tracks — whole-library snapshots are fine.
- Session presets 5/10/15/25 minutes, default 10. Timer and music start/pause together. Mid-session duration/folder changes apply next session; Reset aborts to idle.
- Windows and Linux adapters ship **unverified and flagged**; macOS is verified. README must say so.
- MIT: `LICENSE` file at repo root (standard MIT text, copyright holder = GitHub account holder name as in `gh api user`) and `"license": "MIT"` in the manifest.
- Listing policy compliance: free, no tracking/network, source readable in repo (bundled worker ships with its TypeScript source), no impersonation/explicit content.

## Review Focus

- Panel hidden/closed mid-session (or worker idle-reaped) — session must survive; reopening resyncs from `getState`, countdown never resets. Pinned in Task 5 (session independent of panel presence) and Task 7 (status-bar item keeps worker resident).
- Folder shorter than the session (or tracks shorter than remaining time) — queue loops with reshuffle, no immediate repeat across the cycle boundary, timer unaffected. Pinned in Task 4 tests.
- Timer expiry racing track-end (track ends in the same tick as the clock) — expiry wins: no next-track advance after `finished` when pause-at-end is on. Pinned in Task 5 tests with fake player/clock.
- Corrupt, zero-byte, truncated, or untagged files in the folder — skipped and counted, scan never throws; untagged valid files fall back to filename titles. Pinned in Task 3 tests.
- No player installed, or detected backend cannot play a queued format (e.g. `.ogg` with afplay only) — clear player state surfaced in the snapshot; unplayable tracks are skipped during playback, never a silent hang. Pinned in Task 6 (detection/canPlay) and Task 5 (play-error skip).

## File Structure

- `orca-plugin.json` — manifest v2 (Task 1).
- `LICENSE`, `README.md`, `.gitignore` (`.orca/`, `node_modules/`) — Tasks 1, 9.
- `package.json` — `music-metadata` dependency, `esbuild` devDependency, `build` script for the worker bundle (Task 2).
- `panel/index.html`, `panel/styles.css`, `panel/app.js`, `panel/format.js` — mockup-adapted HTML panel and its pure formatting helpers (Tasks 1, 8).
- `assets/cover.svg` (from mockups, idle art), `assets/icon.png` (≥128×128 PNG ≤256KB, manifest icon) — Tasks 1, 9.
- `src/protocol.ts` — shared types + `PluginRequests`/`PluginPanelEvents` augmentation (Task 2).
- `src/worker/main.ts` — `activate(orca)` thin wiring: handlers, posts, status bar, notifications (Task 7).
- `src/worker/core.ts` — `WorkerCore`: settings/session/queue state machine with injected deps (`PlayerAdapter`, clock, storage, callbacks) (Task 5).
- `src/worker/library.ts` — folder validation, recursive scan, `music-metadata` parse wrapper (Task 3).
- `src/worker/queue.ts` — pure queue construction/shuffle (Task 4).
- `src/worker/player.ts` — `PlayerAdapter` interface + `detectPlayer` (Task 6).
- `src/worker/players/mpv.ts`, `ffplay.ts`, `afplay.ts`, `windows.ts`, `gstreamer.ts` — backend implementations (Task 6).
- `dist/worker.mjs` — esbuild bundle, committed (Tasks 2, 7).
- Tests: `src/worker/*.test.ts` (`node:test` + `orca/testing`), `panel/format.test.js` (Task 8).

---

### Task 1: Scaffold, manifest, license, docs commit

**Files:**
- Create via scaffold + edit: `orca-plugin.json`, `panel/index.html` (template placeholder, replaced in Task 8), `dist/worker.mjs` (stub), `assets/cover.svg`
- Create: `LICENSE`, `README.md`, `.gitignore`
- Modify: `docs/superpowers/specs/2026-12-14-pomo-music-design.md` (Status: draft → approved)

**Interfaces:**
- Produces: manifest exactly as specified below — every later task validates against it. Panel entry `panel/index.html`; worker entry `dist/worker.mjs`.

- [ ] **Step 1: Scaffold**

```bash
orca plugin create . --template panel --id pomo-music --name "Pomo Music"
```

If it refuses the non-empty folder, scaffold into `../pomo-music-scaffold` and copy only the new files it created (never overwrite `docs/`).

- [ ] **Step 2: Write `orca-plugin.json`**

```json
{
  "$schema": "https://raw.githubusercontent.com/stablyai/orca/main/docs/schemas/plugins/orca-plugin.v2.schema.json",
  "manifestVersion": 2,
  "execution": "trusted-worker",
  "id": "pomo-music",
  "name": "Pomo Music",
  "version": "1.0.0",
  "description": "Focus timer with local-music playback: music pauses when the session ends.",
  "license": "MIT",
  "author": { "name": "<GitHub display name from gh api user>" },
  "repository": "https://github.com/Rifat1/orca-plugin-pomoMusic",
  "icon": "assets/icon.png",
  "engines": { "orca": ">=1.4.248" },
  "pluginApi": 1,
  "main": "dist/worker.mjs",
  "contributes": {
    "panels": [{ "id": "pomo-music", "title": "Pomo Music", "icon": "play", "entry": "panel/index.html", "ui": "html" }],
    "commands": [{ "id": "openPanel", "title": "Open Pomo Music", "when": "global" }],
    "statusBarItems": [{ "id": "countdown", "text": "", "icon": "play", "tooltip": "Pomo Music", "command": "openPanel" }]
  },
  "capabilities": [{ "kind": "storage:own" }, { "kind": "notifications:show" }]
}
```

No `publisher` (derived = `rifat1`), no `contributes.settings` (storage-only is decided). If the template placed the panel entry elsewhere, move it to `panel/index.html`. Copy `~/Orca Mockups/pomo-music/assets/cover.svg` to `assets/cover.svg`. Create `dist/worker.mjs` stub: `export default function activate() {}`.

- [ ] **Step 3: LICENSE + README skeleton + .gitignore**

Standard MIT `LICENSE` (year 2026, holder from `gh api user --jq .name // .login`). `README.md`: title, one-paragraph description, "status: in development" line (expanded in Task 9). `.gitignore`: `.orca/`, `node_modules/`.

- [ ] **Step 4: Validate**

Run: `orca plugin validate .`
Expected: passes (icon may warn until Task 9 if `assets/icon.png` missing — create a placeholder 128×128 PNG now so it passes clean; replace art in Task 9).

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "docs: add approved design and plugin scaffold"
```

### Task 2: Protocol types, worker skeleton, bundle wiring

**Files:**
- Create: `src/protocol.ts`, `src/worker/main.ts`, `package.json`, `src/worker/main.test.ts`
- Modify: `dist/worker.mjs` (build output)

**Interfaces:**
- Produces (all later tasks import these verbatim):

```ts
export type SessionStatus = 'idle' | 'playing' | 'paused' | 'finished'
export interface TrackMeta { id: string; title: string; artist: string; durationSec: number; colorSeed: number }
export interface StoredSettings { folderPath: string; durationMin: number; pauseMusicAtEnd: boolean }
export interface PlayerInfo { kind: string; degraded: string[] }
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
```

Request names (final): `getState {}`, `setFolder {path}`, `play {}`, `togglePlay {}`, `next {}`, `previous {}`, `shuffle {}`, `reset {}`, `setDurationMin {minutes}`, `setPauseAtEnd {value}`, `selectTrack {trackId}`. Panel event: `state` → `StateSnapshot`. Augment `orca` module: `PluginRequests` + `PluginPanelEvents` (per authoring docs' `src/protocol.ts` pattern).

- [ ] **Step 1: Write failing test `src/worker/main.test.ts`**

Using `mountWorker` from `orca/testing`: activating main with empty storage, then `worker.request('getState', {})` resolves to a snapshot with `status: 'idle'`, `settings.durationMin: 10`, `settings.pauseMusicAtEnd: true`, `library: []`.

- [ ] **Step 2: Run test, verify it fails**

Run: `orca plugin test .` — Expected: FAIL (no worker handlers).

- [ ] **Step 3: Implement `src/protocol.ts` + minimal `src/worker/main.ts`**

`activate(orca)` registers `orca.panels.handle('getState', ...)` returning the default snapshot (real handler logic lands in Tasks 5/7 via `WorkerCore`; for this task a stub core returning defaults is enough). Default export must be `activate`.

- [ ] **Step 4: Bundle wiring**

`package.json`: dependencies `{ "music-metadata": "^11" }`, devDependencies `{ "esbuild": "^0.25" }`, script `"build": "esbuild src/worker/main.ts --bundle --format=esm --platform=node --target=node20 --external:orca --external:orca/* --outfile=dist/worker.mjs"`. Run `npm install && npm run build`. (Installing deps in dev is fine on this Mac; on catalog install only `dist/worker.mjs` matters.)

- [ ] **Step 5: Run test + validate**

Run: `orca plugin test .` → PASS. Run: `orca plugin validate .` → PASS.

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json src/protocol.ts src/worker/main.ts src/worker/main.test.ts dist/worker.mjs
git commit -m "feat: add worker protocol and bundle wiring"
```

### Task 3: Library scan and metadata

**Files:**
- Create: `src/worker/library.ts`, `src/worker/library.test.ts`

**Interfaces:**
- Produces:

```ts
export const SUPPORTED_EXTENSIONS: string[] // ['.mp3','.wav','.flac','.m4a','.aac','.ogg','.opus','.aif','.aiff','.wma']
export interface ParseResult { title?: string; artist?: string; durationSec: number }
export function parseTrack(absPath: string): Promise<ParseResult> // music-metadata parseFile; throws on unreadable
export function scanLibrary(folder: string, parse?: (p: string) => Promise<ParseResult>): Promise<{ tracks: TrackMeta[]; skipped: number }>
export function validateFolder(path: string): Promise<{ ok: true } | { error: string }>
```

`id` = path relative to folder with `/` separators. `colorSeed` = stable hash of `id` (panel derives colour from it). Title fallback: cleaned filename (strip extension, `_`/`-` → space) when tag missing/empty. Artist fallback: `''` (panel falls back to folder path in display).

- [ ] **Step 1: Write failing tests `src/worker/library.test.ts`**

With an injected fake `parse` and a temp dir tree (`node:test` + `fs.mkdtemp`):
- nested subfolders scanned recursively; unsupported extensions (`.txt`, `.jpg`) ignored and not counted as skipped;
- file whose fake parse throws → excluded, `skipped: 1`;
- zero-byte `.mp3` file with real `parseTrack` → skipped, no throw;
- untagged fake result (`{durationSec: 180}`) → title = cleaned filename, artist `''`;
- `validateFolder` on missing path and on a file path → `{error}` strings; on a real dir → `{ok:true}`.

- [ ] **Step 2: Run tests, verify they fail**

Run: `orca plugin test .` — Expected: FAIL (module missing).

- [ ] **Step 3: Implement `library.ts`**

Recursive `readdir` walk; extension filter (case-insensitive); `parseFile` from `music-metadata` — use its streaming API where available, never read whole files into memory manually. Duration `Math.round(format.duration)`; missing/non-finite duration → treat as parse failure (skip).

- [ ] **Step 4: Run tests**

Run: `orca plugin test .` — Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/worker/library.ts src/worker/library.test.ts
git commit -m "feat: scan music folders and parse track metadata"
```

### Task 4: Queue construction (pure)

**Files:**
- Create: `src/worker/queue.ts`, `src/worker/queue.test.ts`

**Interfaces:**
- Produces:

```ts
export function createQueue(library: TrackMeta[], opts: { fillSec: number; startTrackId?: string | null; rng?: () => number }): string[]
export function shuffleUpcoming(queue: string[], currentIndex: number, rng?: () => number): string[]
```

Returns track ids in play order; cumulative duration ≥ `fillSec` whenever the library is non-empty (cycling with reshuffle if the whole library sums below the target; across a cycle boundary the first track differs from the previous cycle's last track when library size > 1). `startTrackId` (must exist in library) is first, then the shuffled rest. Tracks with `durationSec <= 0` are ignored.

- [ ] **Step 1: Write failing tests `src/worker/queue.test.ts`**

Deterministic `rng` (seeded stub). Cases:
- library of 4×240s tracks, `fillSec: 600` → 3 tracks, sum ≥ 600;
- one 180s track, `fillSec: 600` → same id repeated until sum ≥ 600 (3 entries);
- two 200s tracks, `fillSec: 600` → no two adjacent ids equal;
- `startTrackId` present → first element is it; absent id → throws `Error('unknown track')`;
- zero-duration tracks excluded; empty library → `[]`;
- `shuffleUpcoming` leaves prefix `queue[0..currentIndex]` untouched and keeps the same multiset after it.

- [ ] **Step 2: Run tests, verify they fail** — `orca plugin test .` FAIL (module missing).

- [ ] **Step 3: Implement `queue.ts`** — Fisher–Yates with injected `rng` (default `Math.random`); cycle algorithm as specified; no imports from `orca` (pure module).

- [ ] **Step 4: Run tests** — `orca plugin test .` PASS.

- [ ] **Step 5: Commit**

```bash
git add src/worker/queue.ts src/worker/queue.test.ts
git commit -m "feat: add session queue construction"
```

### Task 5: Worker core — session/timer state machine

**Files:**
- Create: `src/worker/core.ts`, `src/worker/core.test.ts`

**Interfaces:**
- Consumes: `TrackMeta`, `StoredSettings`, `StateSnapshot` (Task 2); `createQueue`, `shuffleUpcoming` (Task 4); `PlayerAdapter` (Task 6 — code against the interface + a fake in tests; Task 6 lands the first real implementation, order-independent because the interface is fixed below).
- Produces:

```ts
export interface CoreDeps {
  player: PlayerAdapter
  now: () => number
  loadSettings: () => Promise<StoredSettings>
  saveSettings: (s: StoredSettings) => Promise<void>
  scan: (folder: string) => Promise<{ tracks: TrackMeta[]; skipped: number }>
  onState: (s: StateSnapshot) => void
  notify: (title: string, body?: string) => void
}
export class WorkerCore {
  constructor(deps: CoreDeps)
  init(): Promise<StateSnapshot>
  getState(): StateSnapshot
  setFolder(path: string): Promise<StateSnapshot>
  setDurationMin(m: number): Promise<StateSnapshot>
  setPauseAtEnd(v: boolean): Promise<StateSnapshot>
  play(): Promise<StateSnapshot>
  togglePlay(): Promise<StateSnapshot>
  next(): Promise<StateSnapshot>
  previous(): Promise<StateSnapshot>
  shuffle(): Promise<StateSnapshot>
  reset(): Promise<StateSnapshot>
  selectTrack(trackId: string): Promise<StateSnapshot>
}
```

Semantics (from spec, binding): play+timer together; pause/resume freeze both (remaining preserved); expiry → `finished` + notify + pause player iff `pauseMusicAtEnd`, and a player-ended event arriving after expiry must not advance the queue; toggle-off expiry keeps music playing under transport control; `setFolder`/`setDurationMin` while playing/paused update stored settings only (no rescan, no `endsAt` change) and apply at next session build or on `reset()`; while idle they apply immediately (folder rescans); `selectTrack` from idle/finished builds a fresh session (queue from that track, timer starts); `selectTrack` while playing/paused jumps playback, keeps `endsAt`, rebuilds queue to fill remaining time starting at the selected track; `next` at natural track end auto-advances; play errors skip to the next track (give up after queue exhaustion → `idle`); session works with no panel attached (state independent of `onState` consumer).

- [ ] **Step 1: Write failing tests `src/worker/core.test.ts`**

Fake clock (manual `now`), fake player (records calls, controllable end/error), in-memory settings/scan. Cases: play starts timer+track; togglePlay pauses both and freezes `remainingSec`; resume re-anchors `endsAt`; expiry with pause-at-end pauses player, status `finished`, notify called once, late player-end does not advance; expiry with toggle off leaves player playing; mid-session `setDurationMin(25)` leaves `endsAt`/`sessionDurationMin` unchanged, next `play()` after reset uses 25; mid-session `setFolder` does not rescan until reset; `reset()` aborts to idle and applies pending folder (scan called); `selectTrack` while paused keeps `endsAt`, changes current track; player play-error skips to next track; getState after "panel disconnect" (no `onState` listener issues) still returns the live session.

- [ ] **Step 2: Run tests, verify they fail** — `orca plugin test .` FAIL.

- [ ] **Step 3: Implement `core.ts`** against the `PlayerAdapter` interface from Task 6's Interfaces block (define the interface in `player.ts` in this step if Task 6 hasn't landed — one canonical copy, no duplicates). Internal ~1s expiry check via the injected clock is out of scope here: expose `tick()` called by `main.ts`'s interval, tests drive it directly.

- [ ] **Step 4: Run tests** — PASS.

- [ ] **Step 5: Commit**

```bash
git add src/worker/core.ts src/worker/core.test.ts src/worker/player.ts
git commit -m "feat: add session and timer state machine"
```

### Task 6: Player adapters and detection

**Files:**
- Create: `src/worker/player.ts` (interface + detection; may already exist as stub from Task 5 — merge, don't duplicate), `src/worker/players/mpv.ts`, `src/worker/players/ffplay.ts`, `src/worker/players/afplay.ts`, `src/worker/players/windows.ts`, `src/worker/players/gstreamer.ts`, `src/worker/player.test.ts`

**Interfaces:**
- Produces:

```ts
export interface PlayerAdapter {
  readonly kind: string                       // 'mpv' | 'ffplay' | 'afplay' | 'windows-media' | 'gstreamer'
  readonly id: string                        // unique instance label for logging
  unplayableExtensions(): string[]           // e.g. afplay: ['.ogg', '.opus', '.wma']
  canPlay(path: string): boolean
  play(path: string): Promise<void>
  pause(): Promise<void>
  resume(): Promise<void>
  stop(): Promise<void>
  positionSec(): number
  onEnded(cb: (err?: Error) => void): void   // natural end or fatal play error
  dispose(): void
}
export function detectPlayer(
  probe: (cmd: string) => boolean,
  platform: string,
  spawn?: /* injectable for tests */ (...a: any[]) => any,
): PlayerAdapter | null
```

Detection precedence: `mpv` → `ffplay` → OS built-in (`darwin`: afplay; `win32`: windows-media; `linux`: gstreamer) → `null`. `probe` is `PATH` lookup (real wiring in `main.ts`).

- [ ] **Step 1: Write failing tests `src/worker/player.test.ts`**

- `detectPlayer` with probe-fakes: both present → `mpv`; only ffplay → `ffplay`; neither + `darwin` → `afplay`; neither + `linux` → `gstreamer`; neither + `win32` → `windows-media`; probe always false on `linux` with gstreamer also absent → `null` (model gst absence by probe).
- `canPlay` matrix: afplay rejects `.ogg/.opus/.wma`, accepts `.mp3/.flac/.m4a/.wav`; mpv/ffplay accept all `SUPPORTED_EXTENSIONS`.
- mpv adapter against a fake IPC socket server (test double): `play` sends `loadfile`, `pause` sends `set_property pause true`, `positionSec()` returns last `time-pos` event value, socket close after EOF triggers `onEnded`.

- [ ] **Step 2: Run tests, verify they fail** — FAIL.

- [ ] **Step 3: macOS afplay spike (manual, before implementing afplay)**

Run a scratch script: start `afplay` on a 30s sample via `node:child_process`, `SIGSTOP` it and confirm audio pauses and `SIGCONT` resumes without restart artifacts; note gap/offset error. Record the outcome in the commit message. If SIGSTOP fails audibly, fall back to restart-from-estimated-position on resume and document the limitation in `players/afplay.ts` header comment. (Position is always clock-estimated for afplay.)

- [ ] **Step 4: Implement adapters**

- `mpv.ts`: spawn `mpv --no-video --idle=yes --input-ipc-server=<tmp sock> --really-quiet <file>`; JSON IPC over the socket; scrubbed-env safe (no DISPLAY needed for `--no-video` with default audio out; pass env through untouched).
- `ffplay.ts`: spawn `ffplay -nodisp -autoexit -loglevel quiet <file>`; pause/resume via stdin `' '` toggle (track paused state internally); position estimated from accumulated play time.
- `afplay.ts`: spawn per track; pause/resume via the mechanism proven in Step 3; `stop()` kills.
- `windows.ts`: persistent PowerShell host (`powershell -NoProfile -STA -Command -`) reading line commands on stdin, using `System.Windows.Media.MediaPlayer`; emit `ended`/`position` lines on stdout. **Header comment: UNVERIFIED — no Windows machine available in v1.**
- `gstreamer.ts`: spawn `gst-play-1.0 <file>`; stdin `p` pause toggle, `q` quit; position estimated. **Header comment: UNVERIFIED.**

- [ ] **Step 5: Run tests + validate**

`orca plugin test .` PASS; `orca plugin validate .` PASS.

- [ ] **Step 6: Commit**

```bash
git add src/worker/player.ts src/worker/players src/worker/player.test.ts
git commit -m "feat: add player backends with runtime detection"
```

### Task 7: Worker wiring — handlers, posts, status bar, notifications

**Files:**
- Modify: `src/worker/main.ts`, `src/worker/main.test.ts`
- Modify: `dist/worker.mjs` (rebuild)

**Interfaces:**
- Consumes: `WorkerCore` (Task 5), `detectPlayer` + adapters (Task 6), `scanLibrary`/`validateFolder` (Task 3), protocol (Task 2).
- Produces: production `activate(orca)`: loads stored settings via `orca.storage` (`storage:own`, keys `folderPath`/`durationMin`/`pauseMusicAtEnd`), scans persisted folder at init when set, registers all `orca.panels.handle` names delegating to the core, posts `state` on every core `onState` (coalesced to ≤1Hz while a session runs, immediate on transport/track changes), drives core `tick()` + status-bar `statusBar.update` on its 1s interval while a session is active, calls `notifications.show` via core's `notify`, stops the player in `deactivate()`. Player chosen once via `detectPlayer` with a real `PATH` probe (`node:child_process` `which`/`where` equivalent or `fs` scan of `PATH` dirs — platform-correct, no shell spawn).

- [ ] **Step 1: Extend failing tests `src/worker/main.test.ts`**

`mountWorker` cases: `setFolder` with a temp dir → `getState` shows library + count; `setDurationMin(15)` persists (storage round-trip via mock host); unknown track `selectTrack` rejects with a plain error message; worker activates with no player available (`player.kind: 'none'`, empty `degraded` handling defined) and `getState.player.kind === 'none'`.

- [ ] **Step 2: Run tests, verify they fail.**

- [ ] **Step 3: Implement wiring in `main.ts`.**

Status-bar open question, resolve here: check `examples/plugins/hello-orca` + authoring docs for how a worker command opens its own panel. If a supported path exists, register `openPanel` to use it; otherwise the `openPanel` handler toggles the right sidebar via `commands.run {action:'sidebar.right.toggle'}` and the README notes the item is display-first. Do not invent a host method.

- [ ] **Step 4: Rebuild bundle, run tests + validate + check**

```bash
npm run build
orca plugin test .
orca plugin validate .
```

Expected: PASS. `orca plugin check .` — components-panel scenarios don't apply (HTML panel), but run it to confirm no worker activation errors.

- [ ] **Step 5: Commit**

```bash
git add src/worker/main.ts src/worker/main.test.ts dist/worker.mjs
git commit -m "feat: wire worker handlers, status bar, and notifications"
```

### Task 8: Panel UI from mockups

**Files:**
- Replace: `panel/index.html`; Create: `panel/styles.css`, `panel/app.js`, `panel/format.js`, `panel/format.test.js`
- Source material: `~/Orca Mockups/pomo-music/styles.css` and `screens/panel.html` / `tracklist.html` / `settings.html` (copy, then adapt — do not link outside the repo).

**Interfaces:**
- Consumes: `StateSnapshot` + request/event names (Task 2). `window.orca.plugin.request(name, input)`, `window.orca.plugin.on('state', cb)`, `window.orca.on('theme', cb)` not needed (fixed dark theme per spec).
- Produces `panel/format.js` pure helpers (ES module, no DOM): `formatClock(sec) → 'MM:SS'`, `formatTrackTime(sec) → 'M:SS'`, `ringOffset(fraction, circumference) → number`, `colorForSeed(seed) → css background` (deterministic gradient from the tracklist mockup palette).

- [ ] **Step 1: Write failing tests `panel/format.test.js`** (`node --test`)

`formatClock(512) === '08:32'`; `formatClock(0) === '00:00'`; `formatTrackTime(279) === '4:39'`; `ringOffset(0.5, 728.85) ≈ 364.4`; `colorForSeed` stable across calls for same seed, differs for different seeds.

- [ ] **Step 2: Run, verify failure.** Run: `node --test panel/format.test.js` — FAIL.

- [ ] **Step 3: Build the panel**

- `styles.css`: mockup stylesheet with tokens verbatim (`--bg #08080a` … accent `#e8826b`), panel width 396px, Georgia track title, 80px tabular clock, circular art + ring, popover, tracklist styles, `prefers-reduced-motion` block. The blurred glow that referenced `assets/cover.svg` becomes a per-track gradient (`.art` background set from `colorForSeed(current.colorSeed)`); idle art uses `assets/cover.svg`.
- `index.html`: single page with main view + tracklist view markup adapted from the three mockup screens (same classes/labels: "Focus session ·", "Now playing", "Change folder", transport aria-labels, durations 5m/10m/15m/25m, "Pause music at timer end").
- `app.js`: state object from `getState` + `state` posts; render functions per view; click handlers → requests (`togglePlay`, `next`, `previous`, `shuffle`, `reset`, `selectTrack`, `setDurationMin`, `setPauseAtEnd`, `setFolder`); folder editor replaces the "Change folder" link with a text input + Save (error text from worker shown inline); 1s local tick derives clock from `endsAtEpochMs`/`remainingSec` anchor, seek fill from `positionSec` anchor; ring offset from remaining fraction; tracklist rows from `snapshot.library`, active row = `currentTrackId`, row click → `selectTrack`, header count = `library.length`; empty states: no folder (path prompt), folder set but 0 tracks, invalid folder error, `player.kind === 'none'` notice naming missing backends, `player.degraded` formats listed. Seek bar is display-only (`aria-hidden` innerfill like mockup). No network calls, no `localStorage` dependence for session state.

- [ ] **Step 4: Run panel unit tests** — `node --test panel/format.test.js` PASS.

- [ ] **Step 5: Visual verification (macOS)**

```bash
orca plugin dev load .   # approve when prompted (trusted-worker)
orca plugin shot <plugin-key>
```

Compare the shot against `~/Orca Mockups/pomo-music/snapshots/` / `assets/Demo-pomoMusic.png`: layout, colours, type sizes match; fix divergences. Also drive one transport action via clicking in the real panel (dev load) with a 3-track test folder: play → clock ticks → panel hide/show (switch sidebar tab and back) → state resynced, music still playing.

- [ ] **Step 6: Commit**

```bash
git add panel
git commit -m "feat: build panel UI from mockups"
```

### Task 9: README, listing assets, publish to GitHub and orca.dev

**Files:**
- Modify: `README.md`, `orca-plugin.json` (version stays `1.0.0`), `assets/icon.png`
- Create: none (screenshots optional; generate with `orca plugin shot` if time permits — directory listing works without)

**Interfaces:**
- Produces: public repo `Rifat1/orca-plugin-pomoMusic` at tag `v1.0.0` with topic `orca-plugin`, listed at `https://orca.dev/plugins/rifat1/orca-plugin-pomomusic`.

- [ ] **Step 1: Finish README**

Sections: what it is (one paragraph), install (Orca directory link + manual dev-folder steps), usage (type folder path, presets, pause-at-end), formats table per OS/backend, player requirements (recommended: install mpv or ffmpeg for full format coverage; macOS works zero-install via afplay for mp3/aac/wav/flac), **platform status: macOS verified; Windows and Linux adapters unverified in v1.0.0**, privacy (no network, no tracking; folder path stored locally in plugin storage), MIT license link.

- [ ] **Step 2: Icon**

`assets/icon.png`: square PNG ≥128×128, ≤256KB, derived from `assets/cover.svg` rendered (e.g. `rsvg-convert -w 512 -h 512 assets/cover.svg -o assets/icon.png` or equivalent available tool). No explicit content, no impersonation.

- [ ] **Step 3: Full verification sweep**

```bash
npm run build
orca plugin test .
node --test panel/format.test.js
orca plugin validate .
orca plugin check .
git status --porcelain   # must be clean except intended files
```

Expected: all green, clean tree (`.orca/`, `node_modules/` gitignored).

- [ ] **Step 4: Commit release state**

```bash
git add -A
git commit -m "chore: prepare v1.0.0 listing assets and docs"
```

- [ ] **Step 5: Create the public GitHub repo and push**

```bash
gh repo create Rifat1/orca-plugin-pomoMusic --public --source . --remote origin --push --description "Focus timer with local-music playback for Orca"
```

- [ ] **Step 6: Tag and publish listing**

```bash
git tag -a v1.0.0 -m "v1.0.0"
git push origin v1.0.0
gh repo edit Rifat1/orca-plugin-pomoMusic --add-topic orca-plugin
```

- [ ] **Step 7: Verify listing**

Open `https://orca.dev/plugins/rifat1/orca-plugin-pomomusic`. Expected: listed within ~an hour of the tag push. If it errors, fix per the page/`orca plugin validate` output, bump nothing — push a new tag (`v1.0.1`) with the fix committed (directory pins tags; commits without a new tag do not update the listing).

- [ ] **Step 8: Commit (plan housekeeping)**

```bash
git add docs/superpowers/plans/2026-12-14-pomo-music.md
git commit -m "docs: add implementation plan"
git push
```

---

## Self-Review

**Spec coverage:** panel views/tokens → Task 8; tracklist-as-library + click-starts → Tasks 3/5/8; together play/pause, queue fill+loop, select-first, remaining-fill → Tasks 4/5; pending mid-session changes + Reset → Task 5; timer-end toggle + notification → Tasks 5/7; panel-hidden survival + status bar → Tasks 5/7/8; folder typed path + validation → Tasks 3/7/8; metadata parser → Task 3; player detection/fallback + format gaps surfaced → Tasks 6/7/8; Win/Linux unverified flags → Tasks 6/9 (README); MIT + GitHub + orca.dev listing → Tasks 1/9. No spec requirement lacks a task.

**Step scan:** every step names an exact file/signature/command and a checkable result; bodies are given only where copy/manifest values are pinned by the spec.

**Type consistency:** `StateSnapshot`, `TrackMeta`, request names, `PlayerAdapter`, `WorkerCore` signatures are defined once (Tasks 2/5/6) and consumed verbatim later; `scanLibrary` injection seam is consistent between Tasks 3 and 5 (`CoreDeps.scan`).

**Review Focus:** each of the five lines maps to tests in its owning task (panel-survival → Task 5 getState-after-disconnect + Task 8 hide/show check; loop-without-repeat → Task 4; expiry race → Task 5 fake-clock test; corrupt files → Task 3; missing/unplayable player → Tasks 5/6).

**Proportion:** plan is longer than the spec because the spec span covers worker+panel+three OS backends+publishing; code bodies are kept to signatures/assertions except the manifest, which the platform pins exactly.
