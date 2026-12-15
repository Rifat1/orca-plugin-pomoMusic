import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { env, platform } from 'node:process'
import type { OrcaWorkerApi } from 'orca/worker'
import type { StateSnapshot, StoredSettings } from '../protocol.ts'
import { WorkerCore } from './core.ts'
import { scanLibrary, validateFolder } from './library.ts'
import { detectPlayer } from './player.ts'
import type { PlayerAdapter } from './player.ts'

const STATUS_BAR_ID = 'countdown'
const DEFAULT_DURATION_MIN = 10
const POST_INTERVAL_MS = 1000

const DEFAULT_SETTINGS: StoredSettings = {
  folderPath: '',
  durationMin: DEFAULT_DURATION_MIN,
  pauseMusicAtEnd: true,
}

/** Player used when PATH probing finds no backend: defined `kind: 'none'` handling. */
class NoPlayerAdapter implements PlayerAdapter {
  readonly kind = 'none'
  readonly id = 'none'

  unplayableExtensions(): string[] {
    // No backend at all: the panel takes its dedicated kind === 'none'
    // branch, so degraded stays empty by definition.
    return []
  }

  canPlay(): boolean {
    return false
  }

  async play(): Promise<void> {
    throw new Error(
      'No media player available. Install mpv or ffmpeg (macOS also works zero-install via afplay).',
    )
  }

  async setVolume(_gain: number): Promise<void> {}

  async pause(): Promise<void> {}

  async resume(): Promise<void> {}

  async stop(): Promise<void> {}

  positionSec(): number {
    return 0
  }

  onEnded(_cb: (err?: Error) => void): void {}

  dispose(): void {}
}

function isExecutableFile(path: string, platformName: string = platform): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, platformName === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

function safeHomedir(): string | null {
  try {
    return homedir() || null
  } catch {
    return null
  }
}

function pathSeparatorFor(platformName: string): string {
  return platformName === 'win32' ? ';' : ':'
}

/**
 * Well-known bin dirs a Finder/Dock-launched worker's PATH may miss (e.g.
 * Homebrew on Apple Silicon: launchd PATH has no /opt/homebrew/bin).
 * win32 needs none: its backend requires no PATH probe.
 */
export function supplementalPathDirs(
  platformName: string,
  homeDir: string | null | undefined,
): string[] {
  const homeBin = homeDir ? join(homeDir, '.local', 'bin') : null
  switch (platformName) {
    case 'darwin':
      return ['/opt/homebrew/bin', '/usr/local/bin', ...(homeBin ? [homeBin] : [])]
    case 'linux':
      return ['/usr/local/bin', ...(homeBin ? [homeBin] : [])]
    default:
      return []
  }
}

/**
 * Probe dirs: supplemental dirs first, then PATH segments, deduped (first
 * occurrence wins). Pure composition — existence is handled by the probe
 * itself (a missing dir simply never matches a file).
 */
export function composeProbeDirs(
  platformName: string,
  homeDir: string | null | undefined,
  pathValue: string,
): string[] {
  const fromPath = pathValue
    .split(pathSeparatorFor(platformName))
    .filter((dir) => dir.length > 0)
  return [...new Set([...supplementalPathDirs(platformName, homeDir), ...fromPath])]
}

/**
 * PATH string with existing supplemental dirs prepended, so bare-name
 * spawns (player adapters) resolve against the same augmented set the
 * probe scans. `exists` is injectable for tests; production passes real
 * directory checks.
 */
export function withSupplementalPathDirs(
  pathValue: string,
  platformName: string,
  homeDir: string | null | undefined,
  exists: (dir: string) => boolean = isDirectory,
): string {
  const separator = pathSeparatorFor(platformName)
  const existingSupplemental = supplementalPathDirs(platformName, homeDir).filter((dir) =>
    exists(dir),
  )
  const fromPath = pathValue.split(separator).filter((dir) => dir.length > 0)
  return [...new Set([...existingSupplemental, ...fromPath])].join(separator)
}

/** Synchronous filesystem scan of an explicit dir list (no shell spawn). */
export function probeInDirs(
  command: string,
  dirs: readonly string[],
  platformName: string,
): boolean {
  if (platformName === 'win32') {
    const extensions = (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
      .split(';')
      .map((ext) => ext.trim().toLowerCase())
      .filter(Boolean)
    const names = [command, ...extensions.map((ext) => `${command}${ext}`)]
    for (const dir of dirs) {
      for (const name of names) {
        if (isExecutableFile(join(dir, name), platformName)) return true
      }
    }
    return false
  }
  for (const dir of dirs) {
    if (isExecutableFile(join(dir, command), platformName)) return true
  }
  return false
}

/**
 * Real probe for `detectPlayer`: supplemental dirs in addition to the
 * worker's PATH segments (see composeProbeDirs). Empty PATH segments are
 * skipped rather than treated as the current directory.
 */
export function pathProbe(command: string): boolean {
  const dirs = composeProbeDirs(platform, safeHomedir(), env.PATH ?? '')
  return probeInDirs(command, dirs, platform)
}

async function loadSettings(orca: OrcaWorkerApi): Promise<StoredSettings> {
  try {
    const [folderPath, durationMin, pauseMusicAtEnd, volume, muted] = await Promise.all([
      orca.storage.get('folderPath'),
      orca.storage.get('durationMin'),
      orca.storage.get('pauseMusicAtEnd'),
      orca.storage.get('volume'),
      orca.storage.get('muted'),
    ])
    return {
      folderPath: typeof folderPath === 'string' ? folderPath : '',
      durationMin:
        typeof durationMin === 'number' && Number.isFinite(durationMin) && durationMin > 0
          ? durationMin
          : DEFAULT_DURATION_MIN,
      pauseMusicAtEnd: typeof pauseMusicAtEnd === 'boolean' ? pauseMusicAtEnd : true,
      volume:
        typeof volume === 'number' && Number.isFinite(volume)
          ? Math.min(100, Math.max(0, Math.round(volume)))
          : 70,
      muted: typeof muted === 'boolean' ? muted : false,
    }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

async function saveSettings(orca: OrcaWorkerApi, settings: StoredSettings): Promise<void> {
  await orca.storage.set('folderPath', settings.folderPath)
  await orca.storage.set('durationMin', settings.durationMin)
  await orca.storage.set('pauseMusicAtEnd', settings.pauseMusicAtEnd)
  await orca.storage.set('volume', settings.volume)
  await orca.storage.set('muted', settings.muted)
}

function formatCountdown(totalSec: number): string {
  const sec = Math.max(0, Math.floor(totalSec))
  const mm = String(Math.floor(sec / 60)).padStart(2, '0')
  const ss = String(sec % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

export interface SerialChain {
  enqueue: <T>(task: () => Promise<T> | T) => Promise<T>
  settle: () => Promise<void>
}

/**
 * The single serialization chain every WorkerCore call runs on (binding
 * ruling B): panel handlers, the 1s tick, init, and player-ended
 * advancements. Tasks run one at a time in enqueue order; the tail never
 * rejects, so one failed task cannot stall the chain.
 */
export function createSerialChain(): SerialChain {
  let chain: Promise<void> = Promise.resolve()
  return {
    enqueue: <T>(task: () => Promise<T> | T): Promise<T> => {
      const run = chain.then(task)
      chain = run.then(
        () => undefined,
        () => undefined,
      )
      return run
    },
    settle: () => chain,
  }
}

/**
 * Player proxy that routes ended events through the serial chain. The core
 * registers its advancement callback on the wrapped player; the callback
 * returns the advancement promise, so enqueueing it makes the chain await
 * the whole advancement — an ended event arriving while a handler awaits
 * `play()` queues behind that handler instead of advancing concurrently.
 * Once `acceptsEnded` goes false (deactivate), ended events are dropped, so
 * a stop-triggered ended event cannot resurrect playback during shutdown.
 */
export class EndedSerializingPlayer implements PlayerAdapter {
  private readonly innerPlayer: PlayerAdapter
  private readonly enqueueEnded: SerialChain['enqueue']
  private readonly acceptsEnded: () => boolean

  constructor(
    innerPlayer: PlayerAdapter,
    enqueueEnded: SerialChain['enqueue'],
    acceptsEnded: () => boolean = () => true,
  ) {
    this.innerPlayer = innerPlayer
    this.enqueueEnded = enqueueEnded
    this.acceptsEnded = acceptsEnded
  }

  get kind(): string {
    return this.innerPlayer.kind
  }

  get id(): string {
    return this.innerPlayer.id
  }

  unplayableExtensions(): string[] {
    return this.innerPlayer.unplayableExtensions()
  }

  canPlay(path: string): boolean {
    return this.innerPlayer.canPlay(path)
  }

  play(path: string): Promise<void> {
    return this.innerPlayer.play(path)
  }

  setVolume(gain: number): Promise<void> {
    return this.innerPlayer.setVolume(gain)
  }

  pause(): Promise<void> {
    return this.innerPlayer.pause()
  }

  resume(): Promise<void> {
    return this.innerPlayer.resume()
  }

  stop(): Promise<void> {
    return this.innerPlayer.stop()
  }

  positionSec(): number {
    return this.innerPlayer.positionSec()
  }

  onEnded(cb: (err?: Error) => void): void {
    this.innerPlayer.onEnded((err?: Error) => {
      if (!this.acceptsEnded()) return
      void this.enqueueEnded(async () => {
        await cb(err)
      })
    })
  }

  dispose(): void {
    this.innerPlayer.dispose()
  }
}

function plainError(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err)
  return new Error(message || 'Action failed')
}

interface ActiveWorker {
  player: PlayerAdapter
  clearTimers: () => void
  settleChain: () => Promise<void>
  beginShutdown: () => void
}

let activeWorker: ActiveWorker | null = null

export default function activate(orca: OrcaWorkerApi): Promise<void> {
  // --- serialization chain (binding ruling B) ------------------------------
  // Every WorkerCore call (panel handlers, the 1s tick, init, and
  // player-ended advancements via EndedSerializingPlayer) runs through this
  // single promise chain so core awaits cannot interleave.
  const serial = createSerialChain()
  const enqueue = serial.enqueue

  let acceptingEnded = true
  // Prepend existing supplemental bin dirs to the worker PATH before both
  // detection and any bare-name player spawn (adapters inherit this env),
  // so a Finder/Dock-launched Orca still finds e.g. Homebrew mpv/ffplay.
  // Best effort: augmentation failure must never break activation.
  try {
    env.PATH = withSupplementalPathDirs(env.PATH ?? '', platform, safeHomedir())
  } catch {
    // Detection still probes supplemental dirs via pathProbe below.
  }
  const detectedPlayer: PlayerAdapter =
    detectPlayer(pathProbe, platform) ?? new NoPlayerAdapter()
  const player: PlayerAdapter = new EndedSerializingPlayer(
    detectedPlayer,
    enqueue,
    () => acceptingEnded,
  )
  function serialized<T>(task: () => Promise<T> | T): Promise<T> {
    return enqueue(task).catch((err: unknown) => {
      throw plainError(err)
    })
  }

  // --- state posts (coalesced; immediate on transport/track changes) -------
  let lastPosted: StateSnapshot | null = null
  let lastPostedAt = 0
  let pendingPost: StateSnapshot | null = null
  let pendingTimer: ReturnType<typeof setTimeout> | null = null

  function deliverPost(snapshot: StateSnapshot): void {
    lastPosted = snapshot
    lastPostedAt = Date.now()
    pendingPost = null
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer)
      pendingTimer = null
    }
    try {
      orca.panels.post('state', snapshot)
    } catch {
      // No open panel (or post refused): the session lives in the core.
    }
  }

  function isImmediateChange(prev: StateSnapshot, next: StateSnapshot): boolean {
    return (
      prev.status !== next.status ||
      prev.currentTrackId !== next.currentTrackId ||
      prev.activeFolderPath !== next.activeFolderPath ||
      prev.sessionDurationMin !== next.sessionDurationMin ||
      prev.skippedCount !== next.skippedCount ||
      prev.endsAtEpochMs !== next.endsAtEpochMs ||
      JSON.stringify(prev.settings) !== JSON.stringify(next.settings) ||
      JSON.stringify(prev.library) !== JSON.stringify(next.library) ||
      JSON.stringify(prev.player) !== JSON.stringify(next.player)
    )
  }

  function postState(snapshot: StateSnapshot): void {
    // The core emits twice per track start with an identical snapshot;
    // an exact duplicate of the last post is dropped.
    if (lastPosted !== null && JSON.stringify(snapshot) === JSON.stringify(lastPosted)) {
      pendingPost = null
      return
    }
    if (lastPosted === null || isImmediateChange(lastPosted, snapshot)) {
      deliverPost(snapshot)
      return
    }
    // Routine updates (remaining/position only): coalesce to at most 1 Hz
    // with a trailing post carrying the latest snapshot.
    pendingPost = snapshot
    const now = Date.now()
    if (now - lastPostedAt >= POST_INTERVAL_MS) {
      deliverPost(snapshot)
      return
    }
    if (pendingTimer === null) {
      pendingTimer = setTimeout(() => {
        pendingTimer = null
        if (pendingPost !== null) deliverPost(pendingPost)
      }, POST_INTERVAL_MS - (now - lastPostedAt))
      pendingTimer.unref?.()
    }
  }

  // --- status bar ------------------------------------------------------------
  // Start unmatched so the first idle snapshot re-syncs the item (the host
  // keeps its text across a worker restart; only Orca restarts clear it).
  let lastStatusBarKey = ''
  function updateStatusBar(snapshot: StateSnapshot): void {
    let text = ''
    let icon: 'play' | 'pause' = 'play'
    if (snapshot.status === 'playing') {
      text = formatCountdown(snapshot.remainingSec)
      icon = 'play'
    } else if (snapshot.status === 'paused') {
      text = formatCountdown(snapshot.remainingSec)
      icon = 'pause'
    }
    // finished/idle: reset to the manifest's display-first item.
    const key = `${icon}|${text}`
    if (key === lastStatusBarKey) return
    lastStatusBarKey = key
    void orca.host
      .call('statusBar.update', { id: STATUS_BAR_ID, text, icon, tooltip: 'Pomo Music' })
      .catch(() => {})
  }

  const core = new WorkerCore({
    player,
    now: Date.now,
    loadSettings: () => loadSettings(orca),
    saveSettings: (settings) => saveSettings(orca, settings),
    scan: (folder) => scanLibrary(folder),
    onState: (snapshot) => {
      postState(snapshot)
      updateStatusBar(snapshot)
    },
    notify: (title, body) => {
      void orca.host
        .call('notifications.show', body === undefined ? { title } : { title, body })
        .catch(() => {})
    },
  })

  let timer: ReturnType<typeof setInterval> | null = null
  let tickQueued = false

  function clearTimers(): void {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer)
      pendingTimer = null
    }
    pendingPost = null
  }

  // --- panel handlers (all protocol names, delegating to the core) ---------
  orca.panels.handle('getState', () => serialized(() => core.getState()))
  orca.panels.handle('setFolder', (input) =>
    serialized(async () => {
      const path = typeof input?.path === 'string' ? input.path.trim() : ''
      const validation = await validateFolder(path)
      if ('error' in validation) throw new Error(validation.error)
      return core.setFolder(path)
    }),
  )
  orca.panels.handle('play', () => serialized(() => core.play()))
  orca.panels.handle('togglePlay', () => serialized(() => core.togglePlay()))
  orca.panels.handle('next', () => serialized(() => core.next()))
  orca.panels.handle('previous', () => serialized(() => core.previous()))
  orca.panels.handle('shuffle', () => serialized(() => core.shuffle()))
  orca.panels.handle('reset', () => serialized(() => core.reset()))
  orca.panels.handle('setDurationMin', (input) =>
    serialized(() => {
      const minutes = input?.minutes
      if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) {
        throw new Error('Invalid duration.')
      }
      return core.setDurationMin(minutes)
    }),
  )
  orca.panels.handle('setPauseAtEnd', (input) =>
    serialized(() => {
      const value = input?.value
      if (typeof value !== 'boolean') throw new Error('Invalid pause-at-end value.')
      return core.setPauseAtEnd(value)
    }),
  )
  orca.panels.handle('setVolume', (input) =>
    serialized(() => {
      const level = input?.level
      if (typeof level !== 'number' || !Number.isFinite(level)) {
        throw new Error('Invalid volume level.')
      }
      return core.setVolume(level)
    }),
  )
  orca.panels.handle('toggleMute', () => serialized(() => core.toggleMute()))
  orca.panels.handle('selectTrack', (input) =>
    serialized(() => {
      const trackId = input?.trackId
      if (typeof trackId !== 'string' || trackId.length === 0) throw new Error('unknown track')
      return core.selectTrack(trackId)
    }),
  )

  // Status-bar open question resolved: there is no supported host method for
  // a worker command to open its own panel (checked examples/plugins/
  // hello-orca and the authoring/host-api docs: `orca.plugin.open` is a CLI
  // dev tool only, and `commands.run` offers built-in actions, never a
  // plugin panel). Per the brief fallback, `openPanel` toggles the right
  // sidebar via `commands.run`, which needs the `workspace:write`
  // capability the manifest requests for exactly this; the check below only
  // guards the (defensive) case where consent somehow did not grant it. No
  // host method is invented, and no refused call is made in that case.
  orca.commands.register('openPanel', async () => {
    if (!orca.grantedCapabilities.includes('workspace:write')) {
      orca.log(
        'Pomo Music status-bar item is display-first: no panel-open host API exists and workspace:write is not granted.',
      )
      return 'Pomo Music countdown shows in the status bar; open the panel from the right sidebar.'
    }
    try {
      await orca.host.call('commands.run', { action: 'sidebar.right.toggle' })
      return 'Toggled the right sidebar.'
    } catch (err) {
      orca.log(`openPanel: sidebar toggle failed: ${plainError(err).message}`)
      return 'Could not toggle the right sidebar.'
    }
  })

  // --- 1s ticker: core tick() + status bar, through the same chain --------
  timer = setInterval(() => {
    if (tickQueued) return
    tickQueued = true
    void enqueue(() => {
      tickQueued = false
      core.tick()
      const snapshot = core.getState()
      if (snapshot.status === 'idle') return
      postState(snapshot)
      updateStatusBar(snapshot)
    }).catch(() => {
      tickQueued = false
    })
  }, 1000)
  timer.unref?.()

  activeWorker = {
    player,
    clearTimers,
    settleChain: () => serial.settle(),
    beginShutdown: () => {
      acceptingEnded = false
    },
  }

  // Init (load settings + scan persisted folder) is the first task on the
  // chain, so every handler queued after it sees the loaded state.
  const initDone = enqueue(() => core.init()).catch((err: unknown) => {
    try {
      orca.log(`Pomo Music init failed: ${plainError(err).message}`)
    } catch {
      // Logging must never break activation.
    }
  })
  return initDone.then(() => undefined)
}

export async function deactivate(): Promise<void> {
  const current = activeWorker
  activeWorker = null
  if (current === null) return
  // First, synchronously: drop any ended event from here on. An advancement
  // already queued is still awaited via settleChain below, but the ended
  // event that player.stop() itself triggers can no longer enqueue one, so
  // dispose cannot race a resurrecting advancement.
  current.beginShutdown()
  current.clearTimers()
  try {
    await current.settleChain()
  } catch {
    // The chain tail never rejects; belt and braces for shutdown.
  }
  try {
    await current.player.stop()
  } catch {
    // Best effort: the worker is stopping either way.
  }
  try {
    current.player.dispose()
  } catch {
    // Best effort: the worker is stopping either way.
  }
}
