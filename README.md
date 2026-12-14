# Pomo Music

Pomo Music is an Orca plugin that combines a Pomodoro-style focus timer with playback of your own local music files: the music pauses automatically when the focus session ends.

Status: in development.

While a focus session is active, the status-bar item shows the remaining time. Orca has no host API for a worker command to open its own panel, so pressing the item is display-first: it only toggles the right sidebar when the plugin is granted the `workspace:write` capability (not requested in v1). Open the panel from the right sidebar instead.
