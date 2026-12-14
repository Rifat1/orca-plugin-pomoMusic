import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, test } from 'orca/testing'
import { SUPPORTED_EXTENSIONS, parseTrack, scanLibrary, validateFolder } from './library.ts'
import type { ParseResult } from './library.ts'

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'pomo-library-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function write(root: string, rel: string, content = 'fake-audio'): Promise<string> {
  const full = join(root, rel)
  await mkdir(dirname(full), { recursive: true })
  await writeFile(full, content)
  return full
}

const okParse = async (): Promise<ParseResult> => ({ durationSec: 180 })

test('SUPPORTED_EXTENSIONS lists the supported audio extensions', () => {
  assert.deepEqual(SUPPORTED_EXTENSIONS, [
    '.mp3',
    '.wav',
    '.flac',
    '.m4a',
    '.aac',
    '.ogg',
    '.opus',
    '.aif',
    '.aiff',
    '.wma',
  ])
})

test('scanLibrary recurses into subfolders, ignores unsupported extensions, keeps tagged metadata', async () => {
  await withTempDir(async (dir) => {
    await write(dir, 'top-hit.mp3')
    await write(dir, 'sub/deep_cut.FLAC')
    await write(dir, 'sub/inner/song.wav')
    await write(dir, 'sub/notes.txt')
    await write(dir, 'cover.jpg')

    const parse = async (): Promise<ParseResult> => ({
      title: 'Tagged Title',
      artist: 'Tagged Artist',
      durationSec: 187,
    })
    const { tracks, skipped } = await scanLibrary(dir, parse)

    assert.equal(skipped, 0)
    assert.deepEqual(
      tracks.map((t) => t.id),
      ['sub/deep_cut.FLAC', 'sub/inner/song.wav', 'top-hit.mp3'],
    )
    assert.equal(tracks[0].title, 'Tagged Title')
    assert.equal(tracks[0].artist, 'Tagged Artist')
    assert.equal(tracks[0].durationSec, 187)

    const again = await scanLibrary(dir, parse)
    assert.deepEqual(
      again.tracks.map((t) => t.colorSeed),
      tracks.map((t) => t.colorSeed),
    )
    assert.equal(new Set(tracks.map((t) => t.colorSeed)).size, tracks.length)
  })
})

test('scanLibrary excludes files whose parse throws and counts them as skipped', async () => {
  await withTempDir(async (dir) => {
    await write(dir, 'good.mp3')
    await write(dir, 'bad.mp3')
    const parse = async (p: string): Promise<ParseResult> => {
      if (p.endsWith('bad.mp3')) throw new Error('corrupt file')
      return { durationSec: 60 }
    }
    const { tracks, skipped } = await scanLibrary(dir, parse)
    assert.deepEqual(
      tracks.map((t) => t.id),
      ['good.mp3'],
    )
    assert.equal(skipped, 1)
  })
})

test('scanLibrary treats missing or non-finite durations as parse failures', async () => {
  await withTempDir(async (dir) => {
    await write(dir, 'nan.mp3')
    await write(dir, 'zero.mp3')
    const parse = async (p: string): Promise<ParseResult> => {
      if (p.endsWith('zero.mp3')) return { durationSec: 0 }
      return { durationSec: Number.NaN }
    }
    const { tracks, skipped } = await scanLibrary(dir, parse)
    assert.deepEqual(tracks, [])
    assert.equal(skipped, 2)
  })
})

test('scanLibrary falls back to the cleaned filename for title and empty artist when untagged', async () => {
  await withTempDir(async (dir) => {
    await write(dir, 'my-cool_track.mp3')
    await write(dir, 'Another__One--Two.wav')
    const parse = async (): Promise<ParseResult> => ({ title: '   ', artist: '  ', durationSec: 42 })
    const { tracks, skipped } = await scanLibrary(dir, parse)
    assert.equal(skipped, 0)
    const byId = new Map(tracks.map((t) => [t.id, t]))
    assert.equal(byId.get('my-cool_track.mp3')?.title, 'my cool track')
    assert.equal(byId.get('Another__One--Two.wav')?.title, 'Another One Two')
    assert.equal(byId.get('my-cool_track.mp3')?.artist, '')
    assert.equal(byId.get('my-cool_track.mp3')?.durationSec, 42)
  })
})

test('zero-byte mp3 is skipped by the real parser without throwing', async () => {
  await withTempDir(async (dir) => {
    const empty = await write(dir, 'empty.mp3', '')
    let threw = false
    try {
      await parseTrack(empty)
    } catch {
      threw = true
    }
    assert.equal(threw, true)

    const { tracks, skipped } = await scanLibrary(dir)
    assert.deepEqual(tracks, [])
    assert.equal(skipped, 1)
  })
})

test('scanLibrary on a missing folder returns empty instead of throwing', async () => {
  await withTempDir(async (dir) => {
    const { tracks, skipped } = await scanLibrary(join(dir, 'does-not-exist'), okParse)
    assert.deepEqual(tracks, [])
    assert.equal(skipped, 0)
  })
})

test('validateFolder accepts a real directory and rejects missing paths and files', async () => {
  await withTempDir(async (dir) => {
    assert.deepEqual(await validateFolder(dir), { ok: true })

    const missing = await validateFolder(join(dir, 'does-not-exist'))
    assert.equal('ok' in missing, false)
    assert.equal(('error' in missing ? missing.error : '').length > 0, true)

    const file = await write(dir, 'song.mp3')
    const fileResult = await validateFolder(file)
    assert.equal('ok' in fileResult, false)
    assert.equal(('error' in fileResult ? fileResult.error : '').length > 0, true)

    const emptyResult = await validateFolder('')
    assert.equal('ok' in emptyResult, false)
  })
})
