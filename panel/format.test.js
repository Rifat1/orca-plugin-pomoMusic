import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  clampVolumePercent,
  effectiveVolumePercent,
  formatClock,
  formatTrackTime,
  ringOffset,
  colorForSeed,
} from './format.js'

test('formatClock formats seconds as MM:SS', () => {
  assert.equal(formatClock(512), '08:32')
  assert.equal(formatClock(0), '00:00')
  assert.equal(formatClock(600), '10:00')
  assert.equal(formatClock(65), '01:05')
})

test('formatTrackTime formats seconds as M:SS', () => {
  assert.equal(formatTrackTime(279), '4:39')
  assert.equal(formatTrackTime(0), '0:00')
  assert.equal(formatTrackTime(65), '1:05')
  assert.equal(formatTrackTime(222), '3:42')
})

test('ringOffset returns half the circumference at fraction 0.5', () => {
  const offset = ringOffset(0.5, 728.85)
  assert.ok(Math.abs(offset - 364.425) < 0.01, `expected ~364.425, got ${offset}`)
})

test('ringOffset follows the remaining-fraction convention of the mockup ring', () => {
  // Mockup: 08:32 of a 10 min session -> remaining fraction 512/600,
  // stroke-dashoffset 621.6 of 728.85 (visible arc = elapsed fraction).
  const offset = ringOffset(512 / 600, 728.85)
  assert.ok(Math.abs(offset - 621.6) < 0.5, `expected ~621.6, got ${offset}`)
  assert.equal(ringOffset(1, 728.85), 728.85)
  assert.equal(ringOffset(0, 728.85), 0)
})

test('colorForSeed is stable for the same seed and differs for different seeds', () => {
  assert.equal(colorForSeed(42), colorForSeed(42))
  assert.equal(colorForSeed(0), colorForSeed(0))
  assert.notEqual(colorForSeed(1), colorForSeed(2))
  assert.notEqual(colorForSeed(42), colorForSeed(43))
})

test('colorForSeed returns a gradient built from the tracklist palette', () => {
  const css = colorForSeed(7)
  assert.match(css, /gradient/)
  assert.match(css, /#[0-9a-f]{6}/i)
})

test('clampVolumePercent clamps to 0-100 and falls back to 70 for non-finite input', () => {
  assert.equal(clampVolumePercent(40), 40)
  assert.equal(clampVolumePercent(150), 100)
  assert.equal(clampVolumePercent(-5), 0)
  assert.equal(clampVolumePercent(33.6), 34)
  assert.equal(clampVolumePercent(Number.NaN), 70)
  assert.equal(clampVolumePercent(undefined), 70)
})

test('effectiveVolumePercent is 0 while muted regardless of the stored level', () => {
  assert.equal(effectiveVolumePercent(70, false), 70)
  assert.equal(effectiveVolumePercent(70, true), 0)
  assert.equal(effectiveVolumePercent(0, false), 0)
})
