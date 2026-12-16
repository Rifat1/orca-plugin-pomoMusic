// Pomo Music panel: renders purely from worker StateSnapshots
// (getState on load + 'state' posts). A 1s local tick derives the
// clock / ring / seek from the snapshot anchors; it never polls
// the worker and writes nothing to localStorage.
import {
  clampVolumePercent,
  effectiveVolumePercent,
  formatClock,
  formatTrackTime,
  ringOffset,
  colorForSeed,
} from './format.js'

const RING_CIRCUMFERENCE = 728.85

const PAUSE_ICON =
  '<svg width="13" height="13" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true"><rect x="3" y="2.5" width="2.6" height="9" rx="1" /><rect x="8.4" y="2.5" width="2.6" height="9" rx="1" /></svg>'
const PLAY_ICON =
  '<svg width="13" height="13" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true"><path d="M4 2.6v8.8L11.2 7z" /></svg>'
const CLOCK_ICON =
  '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="4.5" stroke="currentColor" stroke-width="1.1"/><path d="M8 3.5V8l3 1.8" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>'

const $ = (id) => document.getElementById(id)
const els = {
  mainView: $('mainView'),
  tracklistView: $('tracklistView'),
  art: $('art'),
  artGlow: $('artGlow'),
  ringFill: $('ringFill'),
  sessionLabel: $('sessionLabel'),
  clock: $('clock'),
  resetBtn: $('resetBtn'),
  changeFolderLink: $('changeFolderLink'),
  folderForm: $('folderForm'),
  folderInput: $('folderInput'),
  folderCancel: $('folderCancel'),
  folderError: $('folderError'),
  trackTitle: $('trackTitle'),
  trackArtist: $('trackArtist'),
  notice: $('notice'),
  seekFill: $('seekFill'),
  seekKnob: $('seekKnob'),
  elapsedTime: $('elapsedTime'),
  totalTime: $('totalTime'),
  shuffleBtn: $('shuffleBtn'),
  previousBtn: $('previousBtn'),
  playBtn: $('playBtn'),
  nextBtn: $('nextBtn'),
  tracklistBtn: $('tracklistBtn'),
  backBtn: $('backBtn'),
  trackCount: $('trackCount'),
  trackList: $('trackList'),
  pauseSwitch: $('pauseSwitch'),
  settingsDetails: $('settingsDetails'),
  volumeBtn: $('volumeBtn'),
  volRange: $('volRange'),
  volPct: $('volPct'),
  volIconOn: $('volIconOn'),
  volIconOff: $('volIconOff'),
}
const durationButtons = [...document.querySelectorAll('.durations button')]

// --- panel state (in-memory only; the worker owns session state) ----------
let snapshot = null
let snapshotAtMs = 0 // anchor time for local position derivation
let folderEditorOpen = false
let tracklistKey = '' // last rendered rows signature (avoids rebuilding on every ~1Hz post)
let volDragging = false // a snapshot post must not fight the user's slider drag
let volSendTimer = null

function currentTrack() {
  if (!snapshot || !snapshot.currentTrackId) return null
  return snapshot.library.find((t) => t.id === snapshot.currentTrackId) ?? null
}

function folderPath() {
  if (!snapshot) return ''
  return snapshot.activeFolderPath || snapshot.settings.folderPath || ''
}

function sessionMinutes() {
  if (!snapshot) return 10
  // Captured session duration while a session exists; stored setting in idle.
  return snapshot.status === 'idle'
    ? snapshot.settings.durationMin
    : snapshot.sessionDurationMin
}

/** Remaining seconds to display, derived from the snapshot anchor. */
function remainingNow() {
  if (!snapshot) return 0
  if (snapshot.status === 'playing' && snapshot.endsAtEpochMs != null) {
    return Math.max(0, Math.ceil((snapshot.endsAtEpochMs - Date.now()) / 1000))
  }
  if (snapshot.status === 'paused') {
    // Frozen: endsAt is null while paused, remainingSec does not tick.
    return Math.max(0, Math.ceil(snapshot.remainingSec || 0))
  }
  if (snapshot.status === 'finished') return 0
  return Math.max(0, Math.ceil(snapshot.remainingSec || 0))
}

/** Track position to display, derived from the positionSec anchor. */
function positionNow(track) {
  if (!snapshot || !track) return 0
  const base = Math.max(0, snapshot.positionSec || 0)
  if (snapshot.status === 'playing') {
    const advanced = base + Math.max(0, (Date.now() - snapshotAtMs) / 1000)
    return Math.min(track.durationSec, advanced)
  }
  return Math.min(track.durationSec, base)
}

function notices() {
  if (!snapshot) return []
  const lines = []
  const { player } = snapshot
  if (player.kind === 'none') {
    lines.push(
      'No music player found. Install mpv or ffmpeg to play music (macOS also works zero-install via afplay).',
    )
  } else if (Array.isArray(player.degraded) && player.degraded.length > 0) {
    lines.push(
      `Your player can't play ${player.degraded.join(', ')} files. Install mpv or ffmpeg for full format support.`,
    )
  }
  if (snapshot.skippedCount > 0) {
    lines.push(
      `${snapshot.skippedCount} ${snapshot.skippedCount === 1 ? 'track was' : 'tracks were'} skipped because they couldn't be read.`,
    )
  }
  return lines
}

function showMain() {
  els.mainView.hidden = false
  els.tracklistView.hidden = true
}

function showTracklist() {
  els.mainView.hidden = true
  els.tracklistView.hidden = false
}

// --- rendering ---------------------------------------------------------------

function renderClockAndSeek() {
  if (!snapshot) return
  const track = currentTrack()
  const remaining = remainingNow()
  els.clock.textContent = formatClock(remaining)

  const totalSec = Math.max(0, (sessionMinutes() || 0) * 60)
  const fraction = totalSec > 0 ? remaining / totalSec : 0
  els.ringFill.setAttribute('stroke-dashoffset', String(ringOffset(fraction, RING_CIRCUMFERENCE)))

  const duration = track ? track.durationSec : 0
  const position = positionNow(track)
  const pct = duration > 0 ? Math.min(100, Math.max(0, (position / duration) * 100)) : 0
  els.seekFill.style.width = `${pct}%`
  els.seekKnob.style.left = `${pct}%`
  els.elapsedTime.textContent = formatClock(position)
  els.totalTime.textContent = formatClock(duration)
}

function artistLine(track) {
  if (!track) return ''
  return track.artist || 'local file'
}

// Title/artist are visually truncated to one line (styles.css); keep the
// full text on the title attribute so it stays available on hover.
function setTrackText(el, text) {
  el.textContent = text
  el.title = text
}

function paintVolume(shownPct, mutedVisual) {
  els.volRange.value = String(shownPct)
  els.volRange.style.setProperty('--fill', `${shownPct}%`)
  els.volRange.setAttribute('aria-valuetext', `${shownPct} percent`)
  els.volPct.textContent = `${shownPct}%`
  els.volIconOn.hidden = mutedVisual
  els.volIconOff.hidden = !mutedVisual
  els.volumeBtn.setAttribute('aria-label', mutedVisual ? 'Unmute' : 'Mute')
}

function renderVolume() {
  if (!snapshot || volDragging) return
  const settings = snapshot.settings || {}
  const eff = effectiveVolumePercent(settings.volume, settings.muted)
  paintVolume(eff, eff === 0)
}

function renderMain() {
  if (!snapshot) return
  els.sessionLabel.textContent = `Focus session · ${sessionMinutes()} min`

  for (const btn of durationButtons) {
    btn.setAttribute(
      'aria-pressed',
      String(Number(btn.dataset.minutes) === snapshot.settings.durationMin),
    )
  }
  els.pauseSwitch.setAttribute('aria-checked', String(Boolean(snapshot.settings.pauseMusicAtEnd)))

  const track = currentTrack()
  const hasFolder = Boolean(folderPath())
  const hasLibrary = snapshot.library.length > 0

  // Artwork: per-track gradient while a track is current, idle cover otherwise.
  if (track) {
    const bg = colorForSeed(track.colorSeed)
    els.art.style.background = bg
    els.artGlow.style.background = bg
    els.art.setAttribute('aria-label', `Abstract cover artwork for ${track.title}`)
  } else {
    els.art.style.background = ''
    els.artGlow.style.background = ''
    els.art.setAttribute('aria-label', 'Pomo Music artwork')
  }

  // Now-playing block + empty states.
  if (track) {
    setTrackText(els.trackTitle, track.title)
    setTrackText(els.trackArtist, artistLine(track))
  } else if (!hasFolder) {
    setTrackText(els.trackTitle, 'No folder chosen')
    setTrackText(els.trackArtist, 'Paste a music folder path above to get started.')
  } else if (!hasLibrary) {
    setTrackText(els.trackTitle, 'No tracks found')
    setTrackText(els.trackArtist, '')
  } else {
    setTrackText(els.trackTitle, 'Press play to start')
    setTrackText(
      els.trackArtist,
      `${snapshot.library.length} ${snapshot.library.length === 1 ? 'track' : 'tracks'}`,
    )
  }

  const lines = notices()
  if (hasFolder && !hasLibrary && lines.length === 0) {
    lines.push('No playable music files were found in this folder.')
  }
  els.notice.hidden = lines.length === 0
  els.notice.textContent = lines.join(' ')

  // Transport affordances.
  const playing = snapshot.status === 'playing'
  els.playBtn.innerHTML = playing ? PAUSE_ICON : PLAY_ICON
  els.playBtn.setAttribute('aria-label', playing ? 'Pause music' : 'Play music')
  const noPlayer = snapshot.player.kind === 'none'
  els.playBtn.disabled = !hasLibrary || noPlayer
  els.previousBtn.disabled = !track
  els.nextBtn.disabled = !track
  els.shuffleBtn.disabled = !track

  // Folder editor: a prompt when no folder is set, otherwise on demand via
  // the "Change folder" link (which the editor replaces while open).
  const editorVisible = folderEditorOpen || !hasFolder
  els.folderForm.hidden = !editorVisible
  els.changeFolderLink.hidden = editorVisible
  els.folderCancel.hidden = !hasFolder

  renderVolume()
  renderClockAndSeek()
}

function renderTracklist() {
  if (!snapshot) return
  const count = snapshot.library.length
  els.trackCount.textContent = `${count} ${count === 1 ? 'track' : 'tracks'}`

  // State posts arrive ~1Hz while playing; rebuilding the rows each time
  // would reset the user's scroll position. Rows only change when the
  // library, the folder, or the active track changes.
  const key = JSON.stringify([
    snapshot.currentTrackId,
    folderPath(),
    snapshot.library.map((t) => [t.id, t.title, t.artist, t.durationSec, t.colorSeed]),
  ])
  if (key === tracklistKey) return
  tracklistKey = key

  els.trackList.textContent = ''

  if (count === 0) {
    const li = document.createElement('li')
    li.className = 'tl-empty'
    li.textContent = folderPath()
      ? 'No tracks found in this folder.'
      : 'No folder chosen yet. Set a folder in the player to see your tracks here.'
    els.trackList.appendChild(li)
    return
  }

  for (const track of snapshot.library) {
    const li = document.createElement('li')
    const row = document.createElement('button')
    row.type = 'button'
    row.className = track.id === snapshot.currentTrackId ? 'tl-row active' : 'tl-row'
    row.setAttribute('aria-label', `Play ${track.title}`)

    const thumb = document.createElement('span')
    thumb.className = 'thumb'
    thumb.style.setProperty('--c', colorForSeed(track.colorSeed))
    thumb.setAttribute('aria-hidden', 'true')
    thumb.innerHTML = CLOCK_ICON

    const meta = document.createElement('span')
    meta.className = 'tl-meta'
    const title = document.createElement('b')
    title.textContent = track.title
    const sub = document.createElement('small')
    sub.textContent = artistLine(track)
    meta.append(title, sub)

    const time = document.createElement('time')
    time.textContent = formatTrackTime(track.durationSec)

    row.append(thumb, meta, time)
    row.addEventListener('click', () => {
      void ask('selectTrack', { trackId: track.id })
        .then(showMain)
        .catch(() => {})
    })
    li.appendChild(row)
    els.trackList.appendChild(li)
  }
}

function applySnapshot(next) {
  if (!next || typeof next !== 'object') return
  snapshot = next
  snapshotAtMs = Date.now()
  renderMain()
  renderTracklist()
}

// --- worker requests -----------------------------------------------------------

function errorMessage(err) {
  if (err && typeof err.message === 'string' && err.message) return err.message
  return 'Something went wrong. Please try again.'
}

async function ask(name, input = {}) {
  const snap = await window.orca.plugin.request(name, input)
  if (snap) applySnapshot(snap)
  return snap
}

async function askCatching(name, input = {}) {
  try {
    await ask(name, input)
  } catch (err) {
    // Surface command failures in the notice area instead of throwing
    // into the page; the next successful snapshot replaces it.
    const lines = [errorMessage(err)]
    els.notice.hidden = false
    els.notice.textContent = lines.join(' ')
  }
}

// --- wiring ----------------------------------------------------------------------

els.playBtn.addEventListener('click', () => void askCatching('togglePlay'))
els.nextBtn.addEventListener('click', () => void askCatching('next'))
els.previousBtn.addEventListener('click', () => void askCatching('previous'))
els.shuffleBtn.addEventListener('click', () => void askCatching('shuffle'))
els.resetBtn.addEventListener('click', () => void askCatching('reset'))
els.tracklistBtn.addEventListener('click', showTracklist)
els.backBtn.addEventListener('click', showMain)

for (const btn of durationButtons) {
  btn.addEventListener('click', () => {
    void askCatching('setDurationMin', { minutes: Number(btn.dataset.minutes) })
  })
}

els.pauseSwitch.addEventListener('click', () => {
  if (!snapshot) return
  void askCatching('setPauseAtEnd', { value: !snapshot.settings.pauseMusicAtEnd })
})

// Settings popover: close on outside click or Escape (native <details> only
// toggles from its summary).
document.addEventListener('click', (event) => {
  const details = els.settingsDetails
  if (details?.open && !details.contains(event.target)) {
    details.removeAttribute('open')
  }
})
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') els.settingsDetails?.removeAttribute('open')
})

// --- volume ---------------------------------------------------------------------

function sendVolume(level) {
  if (volSendTimer) clearTimeout(volSendTimer)
  volSendTimer = setTimeout(() => {
    volSendTimer = null
    void askCatching('setVolume', { level })
  }, 80)
}

els.volRange.addEventListener('input', () => {
  volDragging = true
  const level = clampVolumePercent(Number(els.volRange.value))
  paintVolume(level, level === 0)
  sendVolume(level)
})

els.volRange.addEventListener('change', () => {
  const level = clampVolumePercent(Number(els.volRange.value))
  volDragging = false
  if (volSendTimer) {
    clearTimeout(volSendTimer)
    volSendTimer = null
    void askCatching('setVolume', { level })
  } else {
    renderVolume()
  }
})

els.volumeBtn.addEventListener('click', () => void askCatching('toggleMute'))

els.changeFolderLink.addEventListener('click', (event) => {
  event.preventDefault()
  folderEditorOpen = true
  els.folderError.hidden = true
  els.folderError.textContent = ''
  els.folderInput.value = folderPath()
  renderMain()
  els.folderInput.focus()
  els.folderInput.select()
})

els.folderCancel.addEventListener('click', () => {
  folderEditorOpen = false
  els.folderError.hidden = true
  els.folderError.textContent = ''
  els.folderInput.value = folderPath()
  renderMain()
})

els.folderForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  const path = els.folderInput.value.trim()
  try {
    await ask('setFolder', { path })
    folderEditorOpen = false
    els.folderError.hidden = true
    els.folderError.textContent = ''
    renderMain()
  } catch (err) {
    // Worker validation errors (including an empty path — there is no
    // clear-folder action in v1) are shown inline; saved settings stand.
    folderEditorOpen = true
    els.folderError.hidden = false
    els.folderError.textContent = errorMessage(err)
    renderMain()
  }
})

// 1s local tick: display only, derived from the latest snapshot anchors.
setInterval(renderClockAndSeek, 1000)

// --- boot --------------------------------------------------------------------------

els.playBtn.innerHTML = PLAY_ICON

if (!window.orca?.plugin?.request || !window.orca?.plugin?.on) {
  setTrackText(els.trackTitle, 'Open Pomo Music in Orca')
  setTrackText(els.trackArtist, 'This panel talks to its worker through Orca.')
} else {
  window.orca.plugin.on('state', applySnapshot)
  void ask('getState').catch((err) => {
    setTrackText(els.trackTitle, 'Could not load Pomo Music')
    setTrackText(els.trackArtist, errorMessage(err))
  })
}
