// starsieve Panel for the Local Tools Portal (`kind: "panel"`, §4 of the Portal's docs/portal-architecture.md).
// createPanelHandler({ basePath, allowedHosts, theme, readOnly, lang }) serves:
//   GET  /             the page (client.js renders it; the public site uses the same page with inline data)
//   GET  /api/health   { app: "starsieve", version }
//   GET  /api/token    the per-instance write token, for a page that outlived its handler
//   GET  /api/state    every Item with its Classification, Skipped Items, Backfill reach and sync freshness (supports ETag / 304)
//   POST /api/override { id, category?, tags?, summary?, visibility? } -> overrideItem, as `starsieve override`
//   POST /api/unskip   { id }                                       -> unskipItem, as `starsieve override --unskip`
//   POST /api/sync     { scope?: "github" | "full" }                -> spawns `starsieve collect github` or `starsieve run`
// The Panel has no write the CLI lacks. Every request must carry an allowed Host; a POST also needs the same-origin
// Origin and the per-instance token the page got, and is refused (403) when readOnly. The store is read on each request.
import { spawn } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { overrideItem, OverrideError, unskipItem } from '../core/override.ts'
import { paths } from '../core/store.ts'
import { defaultUserConfigPath, loadUserConfig, type UserConfig, UserConfigError } from '../core/user-config.ts'
import { loadHeartbeat, parseIsoMs } from '../run/heartbeat.ts'
import { canonicalPath, isLockHeld, type LockMeta } from '../run/lock.ts'
import { defaultLogDir } from '../run/log.ts'
import { HOUR, MINUTE, status as scheduleStatus } from '../schedule/launchd.ts'
import type { Lang } from './i18n.ts'
import { renderPage } from './page.ts'
import { panelData, parseHeartbeatSafe, STALE_AFTER_MS, type SyncScheduleView } from './view.ts'

export const MAX_BODY_BYTES = 16 * 1024
const TOKEN_HEADER = 'x-starsieve-token'
const REPO_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CLI_MAIN = join(REPO_DIR, 'src', 'cli', 'main.ts')
const GITHUB_SYNC_JOB = join(dirname(fileURLToPath(import.meta.url)), 'github-sync-job.ts')
const SCHEDULE_CACHE_MS = 60_000

export type SyncScope = 'github' | 'full'

export interface PanelRuntime {
  env: NodeJS.ProcessEnv
}

/** Optional Portal hook: receives the login shell's PATH so `gh` / `ego-browser` work when launched by launchd. */
export function createRuntime(options: { env?: NodeJS.ProcessEnv } = {}): PanelRuntime {
  return { env: options.env ?? process.env }
}

export interface PanelTheme {
  colorScheme?: 'auto' | 'light' | 'dark'
  header?: 'plain' | 'bar'
  /** Token values; the page reads the Portal's /_shared/local-tools.css instead, so they are accepted and unused. */
  light?: Record<string, string>
  dark?: Record<string, string>
}

export interface SyncRunRequest {
  scope: SyncScope
  store: string
  config: UserConfig
  env: NodeJS.ProcessEnv
  logDir: string
}

export interface PanelOptions {
  basePath?: string
  allowedHosts: string[]
  theme?: PanelTheme
  /** Hides editing and sync triggers, and refuses every POST with 403. */
  readOnly?: boolean
  lang?: 'auto' | Lang
  version?: string
  /** Default ~/.config/starsieve/config.json; its `storePath` is the store shown. */
  configPath?: string
  /** Overrides the config file's storePath (tests). */
  storePath?: string
  /** Portal runtime factory providing login shell PATH. */
  runtime?: () => PanelRuntime
  /** Overrides the log and run.lock directory (tests). */
  logDir?: string
  /** Overrides background sync execution (tests). */
  syncRunner?: (req: SyncRunRequest) => Promise<void>
  /** Overrides LaunchAgent schedule lookup (tests). */
  readSchedule?: () => Promise<SyncScheduleView | null>
  /** Clock for staleness evaluation and ETag freshness buckets (tests). */
  now?: () => Date
}

export type PanelHandler = ((req: IncomingMessage, res: ServerResponse) => Promise<boolean>) & { readonly token: string }

export function packageVersion(): string {
  try {
    return (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string }).version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

class HttpError extends Error {
  readonly status: number
  /** Machine-readable reason the page acts on: `bad-token` makes it fetch a fresh token and retry once. */
  readonly code?: string
  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    if (code) this.code = code
  }
}

function normalizeBase(p: string | undefined): string {
  if (!p || p === '/') return ''
  return (p.startsWith('/') ? p : `/${p}`).replace(/\/+$/, '')
}

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

function tildify(path: string, home: string): string {
  return home && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path
}

/** Strips URL credentials, query params, fragments, and common auth tokens before sending diagnostics to the browser. */
export function sanitizeDiagnostic(value: unknown, home = homedir()): string | null {
  if (typeof value !== 'string' || !value) return null
  let out = value
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^\s'"<>]+)/gi, (_m, scheme: string, rest: string) => {
      // Peel unmatched outer wrapper brackets/parens like "(https://...)" or "[https://...]" while keeping ')' in passwords/queries and IPv6 '[...]'.
      let trailing = ''
      let urlRest = rest
      for (;;) {
        if (urlRest.endsWith(']')) {
          const opens = (urlRest.match(/\[/g) ?? []).length
          const closes = (urlRest.match(/\]/g) ?? []).length
          if (closes > opens) {
            trailing = `]${trailing}`
            urlRest = urlRest.slice(0, -1)
            continue
          }
        }
        if (urlRest.endsWith(')')) {
          const opens = (urlRest.match(/\(/g) ?? []).length
          const closes = (urlRest.match(/\)/g) ?? []).length
          if (closes > opens) {
            trailing = `)${trailing}`
            urlRest = urlRest.slice(0, -1)
            continue
          }
        }
        break
      }
      // Strip query string and fragment first (may hold OAuth/access_token/code parameters), then redact userinfo.
      const base = urlRest.split(/[?#]/, 1)[0] ?? ''
      const slash = base.indexOf('/')
      const authority = slash === -1 ? base : base.slice(0, slash)
      const pathPart = slash === -1 ? '' : base.slice(slash)
      const at = authority.lastIndexOf('@')
      const cleanAuthority = at === -1 ? authority : `<redacted>@${authority.slice(at + 1)}`
      return `${scheme}${cleanAuthority}${pathPart}${trailing}`
    })
    .replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 <redacted>')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/g, '<redacted>')
    .replace(/(authorization\s*[:=]\s*)[^\r\n,;]+/gi, '$1<redacted>')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
    .trim()
  if (home) out = out.replaceAll(home, '~')
  if (out.length > 360) out = `${out.slice(0, 357)}…`
  return out || null
}

function sendJson(res: ServerResponse, status: number, body: unknown, head = false, extraHeaders?: Record<string, string>): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; frame-ancestors 'self'",
    'content-length': String(Buffer.byteLength(text)),
    ...extraHeaders,
  })
  res.end(head ? undefined : text)
}

function sendNotModified(res: ServerResponse, etag: string): void {
  res.writeHead(304, {
    etag,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end()
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return Promise.reject(new HttpError(413, `request body over ${MAX_BODY_BYTES} bytes`))
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let failed = false
    req.on('data', (c: Buffer) => {
      if (failed) return
      size += c.length
      if (size > MAX_BODY_BYTES) {
        failed = true
        reject(new HttpError(413, `request body over ${MAX_BODY_BYTES} bytes`))
        return
      }
      chunks.push(c)
    })
    req.on('error', (e) => !failed && reject(e))
    req.on('end', () => {
      if (failed) return
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object')
        resolve(parsed as Record<string, unknown>)
      } catch {
        reject(new HttpError(400, 'request body must be a JSON object'))
      }
    })
  })
}

function optString(body: Record<string, unknown>, key: string): string | undefined {
  const v = body[key]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string') throw new HttpError(400, `"${key}" must be a string`)
  return v
}

function optStrings(body: Record<string, unknown>, key: string): string[] | undefined {
  const v = body[key]
  if (v === undefined || v === null) return undefined
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new HttpError(400, `"${key}" must be a list of strings`)
  return v as string[]
}

function checkTheme(theme: unknown): PanelTheme | undefined {
  if (theme === undefined) return undefined
  if (!theme || typeof theme !== 'object' || Array.isArray(theme)) throw new TypeError('theme must be an object')
  const t = theme as PanelTheme
  if (t.colorScheme !== undefined && !['auto', 'light', 'dark'].includes(t.colorScheme)) {
    throw new TypeError(`theme.colorScheme must be auto, light or dark, not ${JSON.stringify(t.colorScheme)}`)
  }
  return t
}

export function createPanelHandler(options: PanelOptions): PanelHandler {
  if (!options || !Array.isArray(options.allowedHosts)) throw new TypeError('allowedHosts must be an array of host[:port] strings')
  const lang = options.lang ?? 'auto'
  if (!['auto', 'en', 'zh'].includes(lang)) throw new TypeError('lang must be "auto", "en" or "zh"')
  const theme = checkTheme(options.theme)
  const scheme = theme?.colorScheme ?? 'auto'
  const headerBar = theme?.header === 'bar'
  const base = normalizeBase(options.basePath)
  const allowed = new Set(options.allowedHosts.map((h) => h.toLowerCase()))
  const readOnly = Boolean(options.readOnly)
  const version = options.version ?? packageVersion()
  // Resolve paths to absolute once so parent and detached children (which run in REPO_DIR) always agree.
  const configPath = resolve(options.configPath ?? defaultUserConfigPath())
  const storePathOverride = options.storePath ? resolve(options.storePath) : undefined
  const logDir = resolve(options.logDir ?? defaultLogDir())
  const nowClock = options.now ?? (() => new Date())
  const runLockPath = join(logDir, 'run.lock')
  const runtimeEnv = (): NodeJS.ProcessEnv => {
    try {
      return options.runtime?.().env ?? process.env
    } catch {
      return process.env
    }
  }
  const home = homedir()
  const token = randomBytes(32).toString('base64url')
  // One write at a time, so two quick edits never race on classifications.json.
  let writes: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = writes.then(fn, fn)
    writes = run.catch(() => undefined)
    return run
  }

  let activeSync: { id: string; scope: SyncScope; store: string | null; step: string; startedAt: string } | null = null
  const lastQuickErrors = new Map<string, { message: string; at: string }>()
  let scheduleCache: { at: number; value: SyncScheduleView | null } | null = null
  const setQuickError = (canonStore: string, message: string, at = new Date().toISOString()) => {
    if (lastQuickErrors.size > 32 && !lastQuickErrors.has(canonStore)) lastQuickErrors.clear()
    lastQuickErrors.set(canonStore, { message, at })
  }

  async function readScheduleCached(): Promise<SyncScheduleView | null> {
    if (options.readSchedule) return options.readSchedule()
    if (process.platform !== 'darwin') return null
    const now = Date.now()
    if (scheduleCache && now - scheduleCache.at < SCHEDULE_CACHE_MS) return scheduleCache.value
    try {
      const s = await scheduleStatus({})
      const time = `${String(HOUR).padStart(2, '0')}:${String(MINUTE).padStart(2, '0')}`
      const value: SyncScheduleView = { installed: s.installed, loaded: s.loaded, time }
      scheduleCache = { at: now, value }
      return value
    } catch {
      return scheduleCache?.value ?? null
    }
  }

  async function storeInfo(): Promise<{ store?: string; config?: UserConfig; error?: string }> {
    if (storePathOverride) return { store: storePathOverride, config: {} }
    try {
      const config = await loadUserConfig(configPath)
      return config?.storePath ? { store: config.storePath, config } : { config: config ?? {} }
    } catch (e) {
      if (e instanceof UserConfigError) return { error: e.message }
      throw e
    }
  }

  async function safeInspectLock(): Promise<{ held: boolean; pid?: number; meta?: LockMeta; error?: string }> {
    try {
      return await isLockHeld(runLockPath)
    } catch (e) {
      return { held: false, error: `run.lock could not be inspected: ${(e as Error).message}` }
    }
  }

  function canonicalConfig(store: string, config: UserConfig | undefined): { canonStore: string; resolvedConfig: UserConfig } {
    const canonStore = canonicalPath(store)
    const resolvedConfig: UserConfig = {
      ...(config ?? {}),
      storePath: canonStore,
      ...(config?.publicRepoPath ? { publicRepoPath: canonicalPath(config.publicRepoPath) } : {}),
      ...(config?.portalCss ? { portalCss: canonicalPath(config.portalCss) } : {}),
    }
    return { canonStore, resolvedConfig }
  }

  function storeHashFor(canonStore: string): string {
    return createHash('sha1').update(canonStore).digest('hex').slice(0, 16)
  }

  function targetHashFor(canonStore: string, resolvedConfig: UserConfig): string {
    const raw = JSON.stringify({
      store: canonStore,
      publicRepoPath: resolvedConfig.publicRepoPath ?? null,
      publicRepo: resolvedConfig.publicRepo ?? null,
      schedulePush: resolvedConfig.schedulePush === true,
      scheduleMaxBatches: resolvedConfig.scheduleMaxBatches ?? null,
      collectX: resolvedConfig.collectX !== false,
      portalCss: resolvedConfig.portalCss ?? null,
      mergeTimeoutMs: resolvedConfig.mergeTimeoutMs ?? null,
      readme: resolvedConfig.readme ?? null,
      siteUrl: resolvedConfig.siteUrl ?? null,
    })
    return createHash('sha1').update(raw).digest('hex').slice(0, 16)
  }

  async function statKey(file: string): Promise<string> {
    const s = await stat(file).catch(() => undefined)
    return s ? `${s.isDirectory() ? 'd' : 'f'}:${s.mtimeMs}:${s.size}` : '-'
  }

  async function computeEtag(
    canonStore: string | undefined,
    storeHash: string,
    targetHash: string,
    lock: { held: boolean; pid?: number; meta?: LockMeta; error?: string },
    schedule: SyncScheduleView | null,
    nowDate: Date,
  ): Promise<{ etag: string; cfgKey: string; storeExists: boolean; hb?: ReturnType<typeof parseHeartbeatSafe> }> {
    const files = canonStore
      ? [
          configPath,
          canonStore,
          paths.items(canonStore),
          paths.xItems(canonStore),
          paths.classifications(canonStore),
          paths.skipped(canonStore),
          paths.backfill(canonStore),
          paths.categories(canonStore),
          paths.heartbeat(canonStore),
        ]
      : [configPath]
    const [stats, rawHb] = await Promise.all([
      Promise.all(files.map(statKey)),
      canonStore ? loadHeartbeat(canonStore).catch(() => undefined) : Promise.resolve(undefined),
    ])
    const hb = parseHeartbeatSafe(rawHb)
    const refAt = hb?.lastSuccessAt ?? (hb?.lastAttemptAt || null) ?? hb?.quickSync?.at ?? null
    const refMs = parseIsoMs(refAt)
    const staleBit = Number.isFinite(refMs) && nowDate.getTime() - refMs > STALE_AFTER_MS ? '1' : '0'
    const storeExists = Boolean(canonStore && stats[1]?.startsWith('d:'))
    const lockTag = lock.error
      ? `lockerr:${lock.error}`
      : lock.held
        ? `lock:${lock.pid ?? 1}:${lock.meta ? `${lock.meta.scope}:${lock.meta.store}` : 'nometa'}`
        : 'lock:0'
    const quickErr = canonStore ? lastQuickErrors.get(canonStore) : undefined
    const raw = [
      version,
      String(readOnly),
      canonStore ?? '',
      storeHash,
      targetHash,
      staleBit,
      lockTag,
      activeSync ? `${activeSync.id}:${activeSync.scope}:${activeSync.store ?? ''}:${activeSync.step}:${activeSync.startedAt}` : 'sync:0',
      quickErr ? `${quickErr.at}:${quickErr.message}` : '',
      schedule ? `${schedule.installed}:${schedule.loaded}:${schedule.time}` : '-',
      ...stats,
    ].join('|')
    return {
      etag: `W/"${createHash('sha1').update(raw).digest('hex').slice(0, 16)}"`,
      cfgKey: stats[0]!,
      storeExists,
      hb,
    }
  }

  async function stateWithEtag(ifNoneMatch: string | undefined): Promise<{ etag?: string; body?: Record<string, unknown> }> {
    const head = { schemaVersion: 1, app: 'starsieve', version, readOnly, configPath: tildify(configPath, home) }
    for (let attempt = 0; attempt < 2; attempt++) {
      const nowDate = nowClock()
      const cfgBefore = await statKey(configPath)
      const [{ store, config, error }, lock, schedule] = await Promise.all([storeInfo(), safeInspectLock(), readScheduleCached()])
      if (error) {
        return { body: { ...head, status: 'error', storePath: null, error: { message: sanitizeDiagnostic(error, home) ?? 'invalid config' }, next: `fix ${tildify(configPath, home)}` } }
      }
      if (!store) return { body: { ...head, status: 'unconfigured', storePath: null } }
      const { canonStore, resolvedConfig } = canonicalConfig(store, config)
      const storeHash = storeHashFor(canonStore)
      const targetHash = targetHashFor(canonStore, resolvedConfig)
      const first = await computeEtag(canonStore, storeHash, targetHash, lock, schedule, nowDate)
      const stableBefore = first.cfgKey === cfgBefore
      if (!stableBefore && attempt === 0) continue
      // Only return 304 when the store directory itself exists; deleting an empty store must return the error.
      if (stableBefore && first.storeExists && ifNoneMatch && ifNoneMatch === first.etag) return { etag: first.etag }

      const shown = tildify(store, home)
      try {
        const running = Boolean(activeSync || lock.held)
        const hb = first.hb
        // Drop an older in-memory error for THIS store once a newer run or quick sync landed on disk.
        const storeQuickErr = lastQuickErrors.get(canonStore)
        const latestDiskMs = Math.max(
          ...[parseIsoMs(hb?.lastAttemptAt), parseIsoMs(hb?.quickSync?.at)].filter(Number.isFinite),
          Number.NEGATIVE_INFINITY,
        )
        const errMs = storeQuickErr ? parseIsoMs(storeQuickErr.at) : Number.NaN
        if (storeQuickErr && Number.isFinite(errMs) && latestDiskMs > errMs) {
          lastQuickErrors.delete(canonStore)
        }
        const effectiveScope: 'github' | 'full' | 'other' | 'unknown' | null = activeSync
          ? !activeSync.store || activeSync.store === canonStore
            ? activeSync.scope
            : 'other'
          : lock.held
            ? lock.meta
              ? lock.meta.store === canonStore
                ? lock.meta.scope
                : 'other'
              : 'unknown'
            : null
        const effectiveStep =
          effectiveScope === 'github'
            ? 'collect-github'
            : effectiveScope === 'full'
              ? (activeSync?.step ?? null)
              : null
        const data = await panelData(canonStore, {
          running,
          activeScope: effectiveScope,
          currentStep: effectiveStep,
          lastQuickError: lastQuickErrors.get(canonStore)?.message ?? null,
          lockError: lock.error ?? null,
          schedule,
          canSyncGithub: !readOnly && !lock.error,
          canSyncFull: !readOnly && !lock.error && Boolean(resolvedConfig.publicRepoPath || options.syncRunner),
          targetHash,
          now: nowDate,
        })
        data.sync.error = sanitizeDiagnostic(data.sync.error, home)
        for (const st of data.sync.stages) {
          st.error = sanitizeDiagnostic(st.error, home)
          st.detail = sanitizeDiagnostic(st.detail, home)
        }
        const after = await computeEtag(canonStore, storeHash, targetHash, await safeInspectLock(), schedule, nowDate)
        if (stableBefore && after.storeExists && after.etag === first.etag) {
          return { etag: first.etag, body: { ...head, status: 'ok', storePath: shown, storeHash, data } }
        }
        if (attempt === 1) {
          return { body: { ...head, status: 'ok', storePath: shown, storeHash, data } }
        }
      } catch (e) {
        const message = sanitizeDiagnostic((e as Error).message, home) ?? 'failed to read store'
        const next = /does not exist/.test(message)
          ? `pnpm starsieve collect github --store ${shown}`
          : `pnpm starsieve check --store ${shown}`
        return { body: { ...head, status: 'error', storePath: shown, error: { message }, next } }
      }
    }
    return { body: { ...head, status: 'error', storePath: null, error: { message: 'config changed while reading; retry' } } }
  }

  async function triggerSync(scope: SyncScope, expectedTargetHash: string): Promise<Record<string, unknown>> {
    // Claim the in-process slot synchronously before any `await` so concurrent POST /api/sync calls cannot both enter.
    if (activeSync) throw new HttpError(409, 'a sync is already running', 'sync-running')
    const startedAt = new Date().toISOString()
    const startedMs = parseIsoMs(startedAt)
    const claim: { id: string; scope: SyncScope; store: string | null; step: string; startedAt: string } = {
      id: randomBytes(8).toString('hex'),
      scope,
      store: null,
      step: scope === 'github' ? 'collect-github' : 'check',
      startedAt,
    }
    activeSync = claim
    const releaseClaim = () => {
      if (activeSync === claim) activeSync = null
    }
    let logFd: number | undefined
    let snapshotPath: string | undefined
    const cleanupSnapshot = () => {
      if (!snapshotPath) return
      const p = snapshotPath
      snapshotPath = undefined
      try {
        rmSync(p, { force: true })
      } catch {}
    }
    try {
      const { store, config, error } = await storeInfo()
      if (error || !store) throw new HttpError(409, error ?? `no storePath in ${tildify(configPath, home)}`)
      // Resolve symlinks once so targetHash, child args, snapshot, and diagnostics all bind to the exact same canonical path.
      const { canonStore, resolvedConfig } = canonicalConfig(store, config)
      claim.store = canonStore
      const currentHash = targetHashFor(canonStore, resolvedConfig)
      if (expectedTargetHash !== currentHash) {
        throw new HttpError(409, 'sync target config changed; reload the view and confirm again', 'target-changed')
      }
      if (scope === 'full' && !resolvedConfig.publicRepoPath && !options.syncRunner) {
        throw new HttpError(409, `publicRepoPath is not set in ${tildify(configPath, home)}`)
      }
      const lock = await safeInspectLock()
      if (lock.error) throw new HttpError(500, sanitizeDiagnostic(lock.error, home) ?? 'cannot inspect run.lock')
      if (lock.held) {
        throw new HttpError(409, 'a sync is already running', 'sync-running')
      }
      const env: NodeJS.ProcessEnv = {
        ...runtimeEnv(),
        STARSIEVE_LOG_DIR: logDir,
        STARSIEVE_CONFIG_PATH: configPath,
      }
      lastQuickErrors.delete(canonStore)

      if (options.syncRunner) {
        void options
          .syncRunner({ scope, store: canonStore, config: resolvedConfig, env, logDir })
          .catch((e: unknown) => {
            setQuickError(canonStore, sanitizeDiagnostic((e as Error).message, home) ?? 'sync failed')
          })
          .finally(releaseClaim)
        return { ok: true, started: true, scope }
      }

      mkdirSync(logDir, { recursive: true })
      logFd = openSync(join(logDir, 'panel-sync.log'), 'a')

      if (scope === 'github') {
        // Detached child holds run.lock under its own PID and supervises its own gh timeout (survives Portal restarts).
        const child = spawn(process.execPath, [GITHUB_SYNC_JOB, canonStore], {
          cwd: REPO_DIR,
          env,
          detached: true,
          stdio: ['ignore', logFd, logFd],
        })
        child.on('error', (e) => {
          setQuickError(canonStore, sanitizeDiagnostic(e.message, home) ?? 'GitHub sync failed')
          releaseClaim()
        })
        child.on('exit', (code, signal) => {
          const exitedAt = new Date().toISOString()
          releaseClaim()
          if (signal) {
            setQuickError(canonStore, `GitHub sync was terminated by signal ${signal}`, exitedAt)
            return
          }
          if (code === 3) {
            setQuickError(canonStore, 'another sync already held the lock; retry after it finishes', exitedAt)
            return
          }
          if (code !== 0) {
            void loadHeartbeat(canonStore)
              .then((raw) => {
                const hb = parseHeartbeatSafe(raw)
                const quickMs = parseIsoMs(hb?.quickSync?.at)
                if (!Number.isFinite(quickMs) || quickMs < startedMs) {
                  setQuickError(canonStore, `GitHub sync exited with code ${code}; check panel-sync.log`, exitedAt)
                }
              })
              .catch(() => {})
          }
        })
        child.unref()
        return { ok: true, started: true, scope }
      }

      // Freeze the validated canonical config snapshot; child deletes it after reading so Portal restarts never orphan config files.
      snapshotPath = join(logDir, `panel-run-config-${claim.id}.json`)
      writeFileSync(snapshotPath, `${JSON.stringify(resolvedConfig, null, 2)}\n`, { mode: 0o600 })
      const childEnv: NodeJS.ProcessEnv = {
        ...env,
        STARSIEVE_CONFIG_PATH: snapshotPath,
        STARSIEVE_CONFIG_SNAPSHOT: snapshotPath,
      }

      // Full daily pipeline: explicit canonical --store/--public + frozen snapshot + STARSIEVE_LOG_DIR match the Panel's validated config.
      const args = [
        CLI_MAIN,
        'run',
        '--store',
        canonStore,
        '--public',
        resolvedConfig.publicRepoPath!,
        ...(resolvedConfig.schedulePush === true ? [] : ['--no-push']),
        ...(resolvedConfig.scheduleMaxBatches ? ['--max-batches', String(resolvedConfig.scheduleMaxBatches)] : []),
      ]
      const child = spawn(process.execPath, args, {
        cwd: REPO_DIR,
        env: childEnv,
        detached: true,
        stdio: ['ignore', logFd, logFd],
      })
      child.on('error', (e) => {
        cleanupSnapshot()
        setQuickError(canonStore, sanitizeDiagnostic(e.message, home) ?? 'sync failed')
        releaseClaim()
      })
      child.on('exit', (code, signal) => {
        const exitedAt = new Date().toISOString()
        cleanupSnapshot()
        releaseClaim()
        if (signal) {
          setQuickError(canonStore, `sync was terminated by signal ${signal}`, exitedAt)
          return
        }
        if (code !== 0) {
          void loadHeartbeat(canonStore)
            .then((raw) => {
              const hb = parseHeartbeatSafe(raw)
              const attemptMs = parseIsoMs(hb?.lastAttemptAt)
              if (!Number.isFinite(attemptMs) || attemptMs < startedMs) {
                setQuickError(canonStore, `sync exited with code ${code}; check panel-sync.log`, exitedAt)
              }
            })
            .catch(() => {})
        }
      })
      child.unref()
      return { ok: true, started: true, scope }
    } catch (e) {
      cleanupSnapshot()
      releaseClaim()
      throw e
    } finally {
      if (logFd !== undefined) closeSync(logFd)
    }
  }

  async function write(route: string, body: Record<string, unknown>): Promise<{ status: number; payload: Record<string, unknown> }> {
    if (route === '/api/sync') {
      const hasScope = Object.prototype.hasOwnProperty.call(body, 'scope') && body.scope !== undefined
      const rawScope = hasScope ? body.scope : 'full'
      if (rawScope !== 'github' && rawScope !== 'full') throw new HttpError(400, '"scope" must be "github" or "full"')
      const targetHash = optString(body, 'targetHash')
      if (!targetHash) throw new HttpError(400, '"targetHash" is required')
      return { status: 202, payload: await triggerSync(rawScope, targetHash) }
    }
    const { store, error } = await storeInfo()
    if (error || !store) throw new HttpError(409, error ?? `no storePath in ${tildify(configPath, home)}`)
    const canonStore = canonicalPath(store)
    const expectedStoreHash = optString(body, 'storeHash')
    if (!expectedStoreHash) throw new HttpError(400, '"storeHash" is required')
    if (expectedStoreHash !== storeHashFor(canonStore)) {
      throw new HttpError(409, 'store changed; reload before saving', 'store-changed')
    }
    const id = optString(body, 'id')
    if (!id) throw new HttpError(400, '"id" is required')
    if (route === '/api/unskip') return { status: 200, payload: { ok: true, ...(await serial(() => unskipItem(canonStore, id))) } }
    const change = {
      category: optString(body, 'category'),
      tags: optStrings(body, 'tags'),
      summary: optString(body, 'summary'),
      visibility: optString(body, 'visibility'),
    }
    const classification = await serial(() => overrideItem(canonStore, id, change))
    return { status: 200, payload: { ok: true, id, classification } }
  }

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const raw = req.url ?? '/'
    if (base && !(raw === base || raw.startsWith(`${base}/`) || raw.startsWith(`${base}?`))) return false
    const method = req.method ?? 'GET'
    const head = method === 'HEAD'
    try {
      const host = String(req.headers.host ?? '').toLowerCase()
      if (!allowed.has(host)) throw new HttpError(403, 'host not allowed')
      let path: string
      try {
        path = new URL(raw.slice(base.length) || '/', 'http://localhost').pathname
      } catch {
        throw new HttpError(400, 'bad url')
      }
      const writeRoute = path === '/api/override' || path === '/api/unskip' || path === '/api/sync'
      if (writeRoute) {
        if (method !== 'POST') throw Object.assign(new HttpError(405, 'use POST'), { allow: 'POST' })
        const origin = req.headers.origin
        if (!origin || origin.toLowerCase() !== `http://${host}`) throw new HttpError(403, 'origin not allowed')
        const given = req.headers[TOKEN_HEADER]
        if (typeof given !== 'string' || !sameSecret(given, token)) {
          throw new HttpError(403, `missing or wrong ${TOKEN_HEADER}; reload the page`, 'bad-token')
        }
        if (readOnly) throw new HttpError(403, 'this Panel is read-only; use "starsieve override" instead')
        try {
          const out = await write(path, await readBody(req))
          sendJson(res, out.status, out.payload)
        } catch (e) {
          if (e instanceof OverrideError) throw new HttpError(400, e.message)
          throw e
        }
        return true
      }
      if (method !== 'GET' && !head) throw Object.assign(new HttpError(405, 'use GET'), { allow: 'GET, HEAD' })
      if (path === '/api/health') {
        sendJson(res, 200, { app: 'starsieve', version }, head)
        return true
      }
      if (path === '/api/token') {
        // A new handler (Portal restart, code reload) has a new token; the page fetches it here and retries once.
        // A cross-site page cannot read the answer, and the Host check above blocks DNS rebinding.
        if (req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'origin not allowed')
        if (readOnly) throw new HttpError(403, 'this Panel is read-only; use "starsieve override" instead')
        sendJson(res, 200, { token }, head)
        return true
      }
      if (path === '/api/state') {
        if (req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'origin not allowed')
        const inm = typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'].trim() : undefined
        const out = await stateWithEtag(inm)
        if (!out.body && out.etag) {
          sendNotModified(res, out.etag)
        } else {
          sendJson(res, 200, out.body, head, out.etag ? { etag: out.etag } : undefined)
        }
        return true
      }
      if (path === '/' || path === '/index.html') {
        const nonce = randomBytes(16).toString('base64')
        const html = renderPage({
          mode: 'panel',
          lang: lang === 'auto' ? (/^zh|,\s*zh/i.test(String(req.headers['accept-language'] ?? '')) ? 'zh' : 'en') : lang,
          scheme,
          headerBar,
          nonce,
          base,
          token: readOnly ? '' : token,
        })
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'same-origin',
          'content-security-policy': [
            "default-src 'self'",
            `script-src 'self' 'nonce-${nonce}'`,
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data:",
            "connect-src 'self'",
            "base-uri 'none'",
            "form-action 'none'",
            "frame-ancestors 'self'",
          ].join('; '),
          'content-length': String(Buffer.byteLength(html)),
        })
        res.end(head ? undefined : html)
        return true
      }
      throw new HttpError(404, 'not found')
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500
      const allow = (e as { allow?: string }).allow
      if (allow) res.setHeader('allow', allow)
      const code = e instanceof HttpError ? e.code : undefined
      sendJson(res, status, { ok: false, error: { message: tildify((e as Error).message, home), ...(code ? { code } : {}) } }, head)
      return true
    }
  }
  return Object.assign(handle, { token })
}
