# Pomo Music

Pomo Music is an Orca plugin that combines a Pomodoro-style focus timer with playback of your own local music files: the music pauses automatically when the focus session ends.

Status: in development.

While a focus session is active, the status-bar item shows the remaining time. Orca has no host API for a worker command to open its own panel directly, so pressing the item toggles the right sidebar (via the plugin's `workspace:write` capability) — open the Pomo Music panel from the sidebar itself.
