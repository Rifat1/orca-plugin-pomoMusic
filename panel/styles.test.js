import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8')
const appJs = readFileSync(new URL('./app.js', import.meta.url), 'utf8')

function ruleBody(selector) {
  const match = css.match(new RegExp(`^${selector}\\s*\\{([^}]*)\\}`, 'm'))
  assert.ok(match, `missing ${selector} rule`)
  return match[1].replace(/\s+/g, ' ')
}

test('now-playing title is truncated to one line so panel height never shifts', () => {
  const body = ruleBody('.track')
  assert.match(body, /overflow:\s*hidden/)
  assert.match(body, /text-overflow:\s*ellipsis/)
  assert.match(body, /white-space:\s*nowrap/)
})

test('artist line is truncated to one line so long artists cannot shift layout either', () => {
  const body = ruleBody('.artist')
  assert.match(body, /overflow:\s*hidden/)
  assert.match(body, /text-overflow:\s*ellipsis/)
  assert.match(body, /white-space:\s*nowrap/)
})

test('full title and artist stay available on hover when visually truncated', () => {
  assert.match(appJs, /el\.title\s*=\s*text/)
  assert.match(appJs, /setTrackText\(els\.trackTitle/)
  assert.match(appJs, /setTrackText\(els\.trackArtist/)
})
