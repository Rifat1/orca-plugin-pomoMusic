// Pure formatting helpers for the Pomo Music panel. No DOM, no app state.

function safeSeconds(sec) {
  const n = Number(sec)
  if (!Number.isFinite(n) || n < 0) return 0
  return Math.floor(n)
}

/** Seconds -> 'MM:SS' (minutes zero-padded to at least two digits). */
export function formatClock(sec) {
  const total = safeSeconds(sec)
  const mm = String(Math.floor(total / 60)).padStart(2, '0')
  const ss = String(total % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

/** Seconds -> 'M:SS' (minutes not padded, as in the tracklist mockup). */
export function formatTrackTime(sec) {
  const total = safeSeconds(sec)
  const mm = String(Math.floor(total / 60))
  const ss = String(total % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

/**
 * SVG stroke-dashoffset for the progress ring.
 *
 * `fraction` is the *remaining* fraction of the session (1 at the start,
 * 0 when finished), matching the mockup ring: at 08:32 of a 10 min
 * session the mockup uses offset 621.6 of a 728.85 circumference, i.e.
 * offset = circumference * remainingFraction, so the visible accent arc
 * grows with elapsed time. The fraction is clamped to [0, 1].
 */
export function ringOffset(fraction, circumference) {
  const f = Number(fraction)
  const c = Number(circumference)
  if (!Number.isFinite(f) || !Number.isFinite(c)) return 0
  const clamped = Math.min(1, Math.max(0, f))
  return c * clamped
}

// Muted thumb palette taken verbatim from the tracklist mockup
// (screens/tracklist.html, the --c values on .thumb).
const PALETTE = [
  '#6d4a52',
  '#3f5463',
  '#5a4a3f',
  '#4a5a4f',
  '#6a5a3f',
  '#4a4a63',
  '#5c4a5c',
  '#3f5a57',
  '#6a4a3f',
  '#555c6a',
  '#63553f',
  '#5a4252',
]

/**
 * Deterministic CSS background (a gradient) for a track's `colorSeed`.
 * Same seed always yields the same two palette colours; nearby seeds
 * pick different base colours.
 */
export function colorForSeed(seed) {
  const n = Number(seed)
  const s = Number.isFinite(n) ? n >>> 0 : 0
  const firstIndex = s % PALETTE.length
  let secondIndex = (Math.floor(s / PALETTE.length) + 5 + (s % 3)) % PALETTE.length
  if (secondIndex === firstIndex) secondIndex = (firstIndex + 1) % PALETTE.length
  return `linear-gradient(135deg, ${PALETTE[firstIndex]}, ${PALETTE[secondIndex]})`
}

/** Clamp a volume level to an integer 0-100; non-finite input falls back to the 70% default. */
export function clampVolumePercent(level) {
  const n = Number(level)
  if (!Number.isFinite(n)) return 70
  return Math.min(100, Math.max(0, Math.round(n)))
}

/** Percent the slider/label should show: 0 while muted, regardless of stored level. */
export function effectiveVolumePercent(volume, muted) {
  return muted ? 0 : clampVolumePercent(volume)
}
