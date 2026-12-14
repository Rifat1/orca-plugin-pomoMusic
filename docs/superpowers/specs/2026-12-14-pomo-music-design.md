# Pomo Music — Orca plugin design

Date: 2026-12-14 · Status: draft for approval · Repo: `orca-plugin-pomoMusic` (empty apart from initial commit)

## Intent and why

A Pomodoro-style focus timer inside Orca that plays the user's own local music
files and pauses the music when the timer ends. Default session 10 minutes
(presets 5/10/15/25 from the mockups). If a single track is shorter than the
session, playback shuffles through other tracks in the folder so music covers
the whole session (and loops, reshuffled, if the whole folder is shorter than
one session). It must run on macOS, Linux, and Windows, play the popular music
formats, and stay lightweight — no RAM-hog design, no bundled media player.

Mockups live outside the repo at `~/Orca Mockups/pomo-music/` (`screens/panel.html`,
`tracklist.html`, `settings.html`, shared `styles.css`, `assets/cover.svg`).
Target Orca on the dev machine: 1.4.310. Plugin docs referenced:
`docs/reference/plugin-authoring.md`, `plugin-manifest.md`, `plugin-host-api.md`,
`plugin-declarative-ui.md` in stablyai/orca.

## Goals

- One right-sidebar panel matching the mockups closely: circular artwork with
  progress ring, "Focus session · <n> min", large countdown clock, Reset button,
  "Now playing" block with folder path, seek bar with elapsed/total, transport
  (shuffle, previous, play/pause, next, tracklist), focus-length popover
  (5/10/15/25m + "Pause music at timer end" switch), and a tracklist view
  (back button, track count, scrollable rows with thumb/title/artist/duration).
- The tracklist is the full scanned library, populated after folder scan and
  usable before the first Play. Clicking a track starts a session from that
  track (see Queue). When a short folder loops with repeats, the library list
  still shows each track once; the highlight simply returns to it.
- Timer and music start and pause together (single play/pause affordance).
  Skip/prev/shuffle do not reset the clock.
- Music folder chosen by typing/pasting a path in the panel ("Change folder");
  the worker validates it, scans it recursively, and reports track count or a
  plain error. Persisted across launches. Target library size is ~118 tracks
  (the user's actual folder), so straightforward whole-library scans and
  snapshots are fine; no progressive-scan machinery needed in v1.
- Session queue: shuffle the scanned tracks, take tracks until cumulative
  duration ≥ session length; if the entire folder is shorter, loop with a
  reshuffle. One track longer than the remaining session is allowed and is
  paused mid-track at timer end (when the toggle is on).
- Changing duration or folder mid-session never disturbs the live session:
  the new value is stored and applies at the next session build. Reset aborts
  to idle immediately (stops music and clock, applies any pending settings,
  rescans if the folder changed).
- Popular formats playable everywhere a player backend exists: at minimum
  mp3, wav, flac, m4a/aac, ogg/opus (backend-dependent, see Player backend).
- Timer end (toggle on): music pauses, clock shows 00:00, desktop notification
  ("Focus session complete"). Toggle off: countdown stops at 00:00, music keeps
  playing.
- Session state survives the panel being hidden/closed: the worker owns the
  countdown; reopening the panel re-syncs from the worker.
- Status-bar item showing remaining time (and play state) while a session is
  active; this also keeps the worker running while the plugin is enabled, so an
  idle worker reap cannot kill a session.

## Non-goals (v1)

- No break timer, no multiple/single-folder libraries beyond one folder,
  no playlists files (m3u), no streaming/radio/online music (Orca panels have
  no network anyway).
- No volume control (system volume), no draggable seek in v1 (display-only
  position; per-player seek may be added where the backend supports it).
- No real embedded cover art (coloured gradient per track instead; see
  Constraints on message caps). No crossfade/gapless guarantees — quiet gaps
  between tracks acceptable in v1.
- No restoring an in-flight session across an Orca restart (settings and folder
  persist; sessions do not).
- Windows/Linux player adapters ship unverified (no test machines available);
  they are flagged as such, not silently claimed to work.

## Constraints found in the Orca plugin platform

- Panels are sandboxed (opaque origin, host-injected CSP, no network): a panel
  cannot read the user's `~/Music`, cannot load `file://` media, and can only
  load the plugin's own files / `data:` / `blob:`. Components panels (`ui:
  "components"`) have no DOM or `<audio>` at all. Therefore panel-side playback
  (`<audio>`, WebAudio streaming from disk) is not viable; audio must be played
  by the trusted worker spawning an OS player process.
- Worker = trusted Node process forked by Orca (full system access after user
  consent; crash-isolated, not sandboxed). Panel ↔ worker via `plugin.request`
  (starts worker on demand; inputs ≤64KiB, answers ≤1MiB) and fire-and-forget
  `orca.panels.post` (≤256KiB each, ≤200 posts/10s/plugin — so state ticks at
  ~1Hz max, not animation-rate). Worker may be idle-reaped; declaring a
  status-bar item keeps it running while enabled.
- Plugin folder limits: ≤2000 files, ≤50MiB total; panel entry ≤10MiB;
  transpiled files ≤1MiB each. This rules out bundling ffmpeg/mpv static builds
  (each tens of MB, ×3 OSes, >50MB on disk) — heavy and against the brief.
- Worker environment is scrubbed (PATH, HOME, locale, XDG_RUNTIME_DIR,
  DBUS_SESSION_BUS_ADDRESS kept; DISPLAY/WAYLAND_DISPLAY withheld). Linux audio
  backends must work under that env; verify during implementation (PipeWire/
  PulseAudio via XDG_RUNTIME_DIR socket is the expected path).
- Panels close when hidden by default (`whenHidden: "close"`); state that must
  outlive the panel lives in the worker/storage, not the page. No reliance on
  `visibilitychange`.
- HTML panels get Orca theme CSS variables (`--orca-*`) and follow light/dark;
  the mockups are dark-only custom colours (below) — v1 keeps the mockup look
  as the panel's own theme rather than chasing Orca light mode.

## Approaches considered

**A. HTML panel + trusted worker, no build step (CHOSEN).**
Panel: the mockup HTML/CSS reused nearly as-is, vanilla JS talking to
`window.orca`; served straight from the plugin folder (Orca transpiles
`.ts`/`.tsx` if used, but plain JS needs nothing). Worker: TypeScript/Node
module transpiled by Orca (`main`, execution `trusted-worker`) doing folder
scan, metadata parsing, queue/timer ownership, player-process control, status
bar, notifications. Player backend detected at runtime: prefer mpv/ffplay,
fall back to OS built-ins (afplay on macOS, PowerShell MediaPlayer on
Windows, mpv/gst-play on Linux). Trade-offs: exact mockup fidelity, lightest
footprint (no framework, no bundler, at most one small pure-JS dependency),
but full format coverage depends on a player binary being installed; gaps are
surfaced in the UI rather than failing silently. A bundled-React variant of A
(hello-components style) was rejected: build tooling and runtime weight for no
benefit — the mockup is already framework-free HTML/CSS.

**B. Components panel (`ui: "components"`) + same worker.**
Orca's TSX catalog (Stack/Text/Button atoms…), auto light/dark, keyboard/focus
rules handled by Orca, testable headless via `orca/testing`, no build step.
Rejected: cannot reproduce the mockup — catalog has semantic tones only (no
`#e8826b`), text sizes xs/sm/md (no 80px clock, no Georgia serif title), no
circular artwork/ring (Progress bar instead). It also does not solve playback
(components panels have no audio either), so B changes only the skin while
giving up the design the user already made.

**C. Panel plays audio itself. RULED OUT.** Sandbox blocks local-file access;
worker→panel answers are capped at 1MiB and posts at 256KiB, so a typical
4-minute track (several MB) cannot be streamed through the bridge; copying a
library into the plugin folder breaks the 50MiB cap. No host API in 1.10
serves arbitrary user files or loopback media origins.

**D. Bundle a player binary (static ffmpeg/mpv). RULED OUT.** Exceeds the
50MiB plugin cap once three OSes are included; contrary to the lightweight
requirement.

## Decisions (user-approved in brainstorm)

1. Stack A above. 2. Player: detect mpv/ffplay, fall back to OS built-ins,
   show a clear notice for unsupported formats (zero-install remains usable:
   mp3/aac/wav/flac on macOS via afplay, mp3/wma/wav/aac/flac-ish on Windows
   via MediaPlayer; ogg/opus need mpv/ffplay on those OSes). 3. Timer and music
   start/pause together. 4. Folder path typed/pasted in panel, validated by
   worker. 5. Metadata via a pure-JS header parser (`music-metadata`): gives
   duration/title/artist for scanning and queue math on every OS without
   ffmpeg; title falls back to cleaned filename, artist line falls back to
   folder path (as in mockups). 6. Mid-session duration/folder changes are
   stored and apply at the next session build; Reset aborts to idle. 7. The
   tracklist shows the full scanned library; clicking a track starts playback
   from it. 8. Library target ~118 tracks — simple whole-library handling.
   9. Windows/Linux adapters ship unverified and flagged; macOS is the
   verified platform in v1.

## Design

### Manifest sketch

`manifestVersion: 2`, `execution: "trusted-worker"`, id `pomo-music`,
`engines.orca >=1.4.248` (status bar items; HTML panel + worker need ≥1.4.246,
`whenHidden` not used), `pluginApi: 1`. Contributions: one `panels[]` entry
(`ui: "html"`, `whenHidden` default close), one `statusBarItems[]` entry whose
command opens the panel, `settings` for defaults only if needed (folder path is
edited in-panel instead — decided). Capabilities: `storage:own`,
`notifications:show`, `settings:own` (only if the panel/worker use plugin
settings; folder/duration/pause-at-end keys may live purely in storage —
builder's call, keep capability list minimal for consent).

### Visual tokens (from mockups `styles.css`, reuse as-is)

`--bg #08080a`, `--panel #0f0f12`, `--panel-2 #17171b`, `--ink #f5f5f4`,
`--soft #d6d6d3`, `--muted #9b9ba4`, `--faint #71717a`, `--line #232328`,
accent `#e8826b` / deep `#c9634e`, sand `#d7c7b5`. Panel width 396px, radius
16px, padding 24px. Type: system sans/Inter stack 14px base; clock 80px
weight 500 tabular-nums; track title Georgia serif 21px. Circular art 232px
with blurred glow + SVG progress ring (stroke-dashoffset from remaining
fraction, accent stroke). Respect `prefers-reduced-motion` as mockup does.

### Panel (HTML, vanilla JS)

Three views in one page, matching mockups: main panel, settings popover
(inside main view, anchored at the gear — same markup as mockup), tracklist
view (full library; back button returns). All interaction goes through
`window.orca`: `orca.plugin.request(...)` for commands/queries,
`orca.plugin.on(...)` for worker state pushes. Panel renders purely from a
state object supplied by the worker (`getState` on load + `state` posts). Local
1s display tick derives the clock from worker-supplied `endsAt`/remaining so
the page does no polling of the worker; seek position likewise from
worker-supplied anchor + timestamp. The session line ("Focus session · 10 min")
shows the *active session's* captured duration while a session is active and
the stored setting otherwise; the popover's pressed state shows the stored
setting (which may be a pending change mid-session). Empty/error states the
mockups don't show (builder designs, same tokens): no folder set (prompt to
type a path), folder invalid/empty, no supported tracks found, player missing
(name the missing backend + formats affected), track skipped as unreadable.

### Panel ↔ worker protocol

Requests (panel→worker): `getState`, `setFolder {path}`, `play`, `pause`
(toggle semantics: one `togglePlay` may be simpler — builder picks, keep names
stable once written), `next`, `previous`, `shuffle`, `reset`, `setDurationMin`,
`setPauseAtEnd`, `selectTrack {libraryIndex}` (tracklist click).
Posts (worker→panel): `state` (full session snapshot, throttled to ≤1Hz while
running, immediate on track change/transport events). Snapshot:

```
{
  status: idle|playing|paused|finished,
  settings: { folderPath, durationMin, pauseMusicAtEnd },  // stored; may be pending mid-session
  activeFolderPath,        // folder the current library/queue came from
  sessionDurationMin,      // captured at session build
  library: [{ id, title, artist, durationSec, colorSeed }],  // id = path relative to folder
  currentTrackId|null, positionSec,
  endsAtEpochMs|null, remainingSec,
  player: { kind, degraded?: string[] }   // formats the detected backend cannot play
}
```

The queue order itself stays worker-internal (the panel never displays it; the
library list + current-track highlight is the whole tracklist UI). At ~118
tracks the whole library fits comfortably in a snapshot. Declare the contract
once in a shared TS types file included by both sides
(`PluginRequests`/`PluginPanelEvents` module augmentation per authoring docs).

### Worker (the engine)

- **Settings vs session:** stored settings (`folderPath`, `durationMin`,
  `pauseMusicAtEnd`) persist in `storage:own`. A live session captures its own
  `durationMin` and folder at build time. `setDurationMin`/`setFolder` while
  idle apply immediately (folder: rescan now); while playing/paused (or
  finished-with-music-playing) they only update stored settings — no `endsAt`
  change, no rescan, library untouched. Pending values are applied at the next
  session build, and on Reset (which returns to idle and rescans if the folder
  changed). `setPauseAtEnd` applies live (it is read at timer end).
- **Scan:** recursive walk of the effective folder (follow subfolders; symlinks
  best-effort), keep files whose extension is in the supported set
  (`.mp3 .wav .flac .m4a .aac .ogg .opus .aif .aiff .wma` — filter finally by
  what the detected backend can play; unreadable/metadata-less files skipped
  with count reported). Parse headers with `music-metadata` (streaming parse,
  not whole-file loads for big FLACs where the lib allows). Scan runs at
  activation when a persisted folder exists, on idle `setFolder`, and when a
  pending folder is applied; results live in worker memory. Expected scale
  ~118 tracks — one awaited scan is fine, no progress UI needed, but keep it
  off any hot path.
- **Queue:** built at session-build time — on Play from idle/finished, and on
  `selectTrack`. Fisher–Yates shuffle of the library; if a track was selected,
  it goes first, then shuffled others until cumulative duration ≥ the fill
  target; if the whole library sums below the target, reshuffle and continue
  appending cycles (excluding an immediate repeat of the previous track where
  the library has >1 track). Fill target = full session length for a fresh
  session; for `selectTrack` *during* an active session the timer keeps running
  (`endsAt` unchanged) and the target is the *remaining* time, with the
  selected track first. `shuffle` transport button reshuffles only the upcoming
  portion (after the current track). `next`/`previous` move within the queue
  without touching the timer. Reset discards queue and session.
- **Timer:** single `endsAt = now + durationSec*1000` set at session build or
  resume; remaining computed from timestamps (survives process/blocking hiccups
  better than tick counting). Pause stores remaining; resume re-anchors. A
  coarse worker timer (~1s) checks expiry → on end: if `pauseMusicAtEnd`, pause
  player; status `finished`; `notifications.show`; status-bar item reset. If
  toggle off: status `finished`, music continues (transport still controls it;
  pressing Play then starts a fresh session — builder defines exactly, tests
  cover it).
- **Player adapter:** interface `{ name, canPlay(path/ext), play(path),
  pause(), resume(), stop(), seek?(sec), positionSec() }`, one implementation
  per backend, chosen by probing `PATH` (`mpv`, `ffplay`) then OS built-ins:
  - mpv: subprocess with `--input-ipc-server` socket; JSON IPC pause/seek/
    time-pos. Covers essentially all popular formats incl. ogg/opus/wma.
  - ffplay: subprocess, stdin key control (`space` pause); position estimated
    from elapsed + pause bookkeeping. Covers the same set.
  - afplay (macOS only): pause/resume have no native command — evaluate
    SIGSTOP/SIGCONT vs restart-with-offset in a spike during planning; position
    estimated from clock. Formats: AVFoundation set (mp3/aac/wav/aiff/flac on
    modern macOS), no ogg/opus.
  - Windows MediaPlayer via a short PowerShell host process (full
    pause/seek/position API); formats follow Windows codecs (mp3/wma/wav/aac,
    flac on recent Windows), no ogg/opus. **Unverified in v1** (no Windows
    machine available) — written to the adapter interface, flagged in docs.
  - Linux fallback order after mpv/ffplay: `gst-play-1.0` if present (position/
    seek via its stdin) else clear "no player found" state. Must work with
    scrubbed env (no DISPLAY/WAYLAND_DISPLAY). **Unverified in v1** — same
    flagging.
  Natural track end (process exit / IPC event) → advance queue; if session
  still running and queue exhausted, reshuffle-cycle (above) unless timer ended.
  Kill the player child on pause-at-end only via pause (not stop) so resume
  continues mid-track; kill on reset/disable/deactivate.
- **Status bar:** item text = remaining `mm:ss` + play glyph while session
  active (updated on the ~1s tick — permitted since worker-hosted, and it is
  what keeps the worker resident); pressing it runs the panel-open command.
- **Lifecycle:** `activate(orca)` registers `orca.panels.handle(...)` handlers;
  `deactivate()` stops the player child. All handler errors return plain
  messages the panel can show; never throw raw stacks into the panel.

### Data persisted

Storage keys: `folderPath` (string), `durationMin` (5|10|15|25, default 10),
`pauseMusicAtEnd` (bool, default true). In-memory only: scan results, queue,
session, player handles.

## Testing

- `orca plugin validate` + `orca plugin check` (with check scenarios for:
  no folder, empty folder, mid-session, finished).
- `orca plugin test` unit tests (`orca/testing` mountWorker): queue-fill math
  (short tracks, folder shorter than session, long single track, select-first),
  timer pause/resume/end with injected clock, toggle-off behaviour,
  pending-settings application (mid-session changes deferred, applied on next
  build/Reset), folder validation errors, protocol handlers against a fake
  player adapter.
- macOS manual/spike verification at implementation time: afplay pause
  mechanism; panel hidden mid-session and reopened (state resync); notification
  at end; the user's own ~118-track folder end-to-end. Windows/Linux adapters:
  unit-tested behind fakes only; real-device behaviour explicitly unverified
  and documented as such.
- Visual check: `orca plugin shot` against the three mockup screens.

## What's left to the builder

- Exact player-adapter mechanics per backend (especially afplay pause and
  position estimation error bounds, mpv IPC socket under scrubbed env on Linux)
  — spike early in implementation; this design's adapter interface is the
  contract, internals are free.
- Precise `engines.orca` floor once the builder confirms the newest field used
  (guide: ≥1.4.248), manifest cosmetics (icon/cover/screenshots for listing).
- Whether plugin `settings:` contributions are used at all vs storage-only.
- Empty/error-state copy and layout details beyond the mockups.
- Optional later: draggable seek where supported, fade-out at timer end,
  native folder picker button, embedded cover art (needs a ≤256KiB-safe
  downscale path), custom minute durations.

## Anti-goals / failure definition

This is a failure if: it needs bundled binaries or Electron-scale deps;
playback dies when the panel closes; the timer drifts noticeably from wall
clock; unsupported formats fail silently; Windows/Linux support is claimed as
verified when it isn't; or the panel deviates from the mockup look without a
platform-forced reason.
