import { constants } from 'node:fs'
import { access, readdir, realpath, stat } from 'node:fs/promises'
import { basename, extname, join, relative, sep } from 'node:path'
// Relative path: Orca's test loader refuses bare package specifiers, and
// esbuild resolves this same file when bundling the shipped worker.
import { parseFile } from '../../node_modules/music-metadata/lib/index.js'
import type { TrackMeta } from '../protocol'

export const SUPPORTED_EXTENSIONS: string[] = [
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
]

export interface ParseResult {
  title?: string
  artist?: string
  durationSec: number
}

const SUPPORTED = new Set(SUPPORTED_EXTENSIONS)

// FNV-1a (32-bit): stable across runs and platforms for a given id.
function hashSeed(id: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

function cleanFilenameTitle(absPath: string): string {
  const stem = basename(absPath, extname(absPath))
  const cleaned = stem.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim()
  return cleaned || stem.trim() || basename(absPath)
}

export async function parseTrack(absPath: string): Promise<ParseResult> {
  const meta = await parseFile(absPath, { skipCovers: true })
  const rawDuration = meta.format.duration
  if (rawDuration == null || !Number.isFinite(rawDuration)) {
    throw new Error(`Could not determine duration: ${absPath}`)
  }
  const durationSec = Math.round(rawDuration)
  if (durationSec <= 0) {
    throw new Error(`Could not determine duration: ${absPath}`)
  }
  const result: ParseResult = { durationSec }
  const title = meta.common?.title?.trim()
  if (title) result.title = title
  const artist = meta.common?.artist?.trim()
  if (artist) result.artist = artist
  return result
}

async function collectFiles(folder: string): Promise<string[]> {
  const files: string[] = []
  const visitedDirs = new Set<string>()

  async function walk(dir: string): Promise<void> {
    let canonical: string
    try {
      canonical = await realpath(dir)
    } catch {
      return
    }
    if (visitedDirs.has(canonical)) return
    visitedDirs.add(canonical)

    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile()) {
        if (SUPPORTED.has(extname(entry.name).toLowerCase())) files.push(full)
      } else if (entry.isSymbolicLink()) {
        try {
          const target = await stat(full)
          if (target.isDirectory()) {
            await walk(full)
          } else if (target.isFile() && SUPPORTED.has(extname(entry.name).toLowerCase())) {
            files.push(full)
          }
        } catch {
          // Broken symlink: ignore.
        }
      }
    }
  }

  await walk(folder)
  return files
}

export async function scanLibrary(
  folder: string,
  parse: (p: string) => Promise<ParseResult> = parseTrack,
): Promise<{ tracks: TrackMeta[]; skipped: number }> {
  const tracks: TrackMeta[] = []
  let skipped = 0

  const files = await collectFiles(folder)
  for (const file of files) {
    try {
      const result = await parse(file)
      const durationSec = Math.round(result?.durationSec)
      if (!Number.isFinite(durationSec) || durationSec <= 0) {
        skipped++
        continue
      }
      const id = relative(folder, file).split(sep).join('/')
      const taggedTitle = result.title?.trim()
      tracks.push({
        id,
        title: taggedTitle ? taggedTitle : cleanFilenameTitle(file),
        artist: result.artist?.trim() || '',
        durationSec,
        colorSeed: hashSeed(id),
      })
    } catch {
      skipped++
    }
  }

  tracks.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { tracks, skipped }
}

export async function validateFolder(
  path: string,
): Promise<{ ok: true } | { error: string }> {
  if (!path) return { error: 'Folder path is empty.' }
  let stats
  try {
    stats = await stat(path)
  } catch (err) {
    const code = (err as { code?: string } | null)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { error: `Folder not found: ${path}` }
    }
    return { error: `Could not access folder: ${path}` }
  }
  if (!stats.isDirectory()) {
    return { error: `Not a folder: ${path}` }
  }
  try {
    await access(path, constants.R_OK)
  } catch {
    return { error: `Folder is not readable: ${path}` }
  }
  return { ok: true }
}
