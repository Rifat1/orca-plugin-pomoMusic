# Pomo Music

Pomo Music is an Orca plugin that combines a Pomodoro-style focus timer with playback of your own local music files. Start a session and the timer and music start together; when the session ends, the music pauses automatically (unless you turn that off). It works fully offline against a folder of music on your own machine — no streaming, accounts, or bundled media player.

![Pomo Music — focus session panel, now playing, and tracklist](assets/demo.png)

## Install

From the Orca directory: <https://orca.dev/plugins/rifat1/orca-plugin-pomomusic>

Or install directly from GitHub:

```bash
orca plugin install Rifat1/orca-plugin-pomoMusic@v1.0.4
```

Requires Orca `>=1.4.248`.

### Manual / development install

Clone the repo, build the worker bundle, and load the folder as a development plugin:

```bash
git clone https://github.com/Rifat1/orca-plugin-pomoMusic.git
cd orca-plugin-pomoMusic
npm install
npm run build
orca plugin dev load .
```

Approve the capabilities Orca lists when prompted (see [Permissions](#permissions)). To remove a development load later: `orca plugin dev unload .`

## Usage

1. Open the Pomo Music panel from Orca's right sidebar.
2. Type or paste the path to your music folder in the panel ("Change folder") and confirm. The plugin validates the folder, scans it recursively, and shows the track count. The folder path is remembered across launches.
3. Pick a session length from the focus-length popover: **5, 10, 15, or 25 minutes** (default 10).
4. Optionally toggle **Pause music at timer end** (on by default). When it's on, the music pauses and you get a "Focus session complete" notification at 00:00. When it's off, the countdown stops at 00:00 and the music keeps playing.
5. Press play. Tracks are shuffled to fill the session; if your whole folder is shorter than one session, playback loops with a reshuffle. Clicking a track in the tracklist starts a session from that track. Transport controls (previous, next, shuffle) don't reset the clock, and **Reset** stops the session and returns to idle.

The slider under the transport sets this plugin's playback volume only (not system volume): drag it or use the arrow keys, click the speaker icon to mute/unmute. It starts at 70%, is remembered across restarts, and stays put across track changes and pauses. On macOS with only the built-in `afplay` backend, level changes apply from the next track (mute/unmute always act immediately).

Picking a different focus length resets the countdown to the new full length right away, keeping the current track playing. Changing the folder *during* a session instead stores the new folder and applies it at the next session (or immediately on Reset), so the running queue is never disturbed.

While a session is active, the status-bar item shows the remaining time. Orca has no host API for a worker command to open its own panel directly, so pressing the item toggles the right sidebar (via the plugin's `workspace:write` capability) — open the Pomo Music panel from the sidebar itself.

## Player requirements

Pomo Music doesn't bundle a media player. At runtime it detects a player backend in this order: **mpv → ffplay → the OS built-in**.

For full format coverage, install [mpv](https://mpv.io/) or ffmpeg (which provides `ffplay`) — either plays every format Pomo Music recognizes.

On macOS it works zero-install via the built-in `afplay` for mp3/aac/wav/flac (and m4a/aif/aiff variants), but ogg/opus/wma need mpv or ffplay there. If no player is found, the panel names the missing backend instead of failing silently.

## Supported formats

Recognized extensions: `.mp3`, `.wav`, `.flac`, `.m4a`, `.aac`, `.ogg`, `.opus`, `.aif`, `.aiff`, `.wma`. Whether a given file actually plays depends on the detected backend and its codecs:

| Backend | OS | Plays | Cannot play |
| --- | --- | --- | --- |
| mpv | all | all recognized formats above | — |
| ffplay (ffmpeg) | all | all recognized formats above | — |
| afplay | macOS | mp3, wav, flac, m4a, aac, aif, aiff | ogg, opus, wma |
| Windows MediaPlayer (via PowerShell) | Windows | mp3, wav, flac, m4a, aac, aif, aiff, wma (subject to installed Windows codecs) | ogg, opus |
| gst-play-1.0 (GStreamer) | Linux | all recognized formats above (subject to installed GStreamer codecs) | — |

## Platform status

- **macOS: verified** in v1.0.4.
- **Windows and Linux adapters: unverified in v1.0.4.** They are written against the same player-adapter interface and unit-tested behind fakes, but no real-device testing was available, so treat Windows/Linux playback as best-effort until verified.

## Permissions

- `storage:own` — stores your settings (folder path, session length, pause-at-end toggle) locally in the plugin's own storage.
- `notifications:show` — shows the "Focus session complete" notification at timer end.
- `workspace:write` — lets the status-bar item toggle Orca's right sidebar (see above); it does not modify your workspace content.

## Privacy

Pomo Music has **no network access and no tracking**. It never uploads anything: your music folder path and settings stay in local plugin storage on your machine, and audio is played locally by a system player process.

## License

[MIT](LICENSE)
