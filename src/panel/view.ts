// The one data shape the page renders, built two ways: from the whole Private Store for the Panel, and from the Public
// Projection alone for the public site. The site path never sees a store Item, only what project() let through.
import { stat } from 'node:fs/promises'
import { pendingItems } from '../core/batch.ts'
import { skippedUrl } from '../core/override.ts'
import {
  type BackfillDoc,
  loadBackfill,
  loadCategories,
  loadClassifications,
  loadItems,
  loadSkipped,
  paths,
  requireStore,
} from '../core/store.ts'
import type { Source, Visibility } from '../core/types.ts'
import { type PublicDoc, publicKey } from '../publish/projection.ts'
import { type Heartbeat, isValidIso, loadHeartbeat, parseIsoMs, seedStepSuccessAt, type StepResult } from '../run/heartbeat.ts'

/** One card. Optional fields exist only in the Panel; the site leaves them out. */
export interface ViewItem {
  /** Item id in the Panel (what override takes); the public key (id or url) on the site. */
  key: string
  source: Source
  /** Repository full name, or `@handle` for an X post. */
  title: string
  url: string
  summary: string
  /** GitHub description. */
  description: string | null
  /** null: no Classification yet. */
  category: string | null
  tags: string[]
  /** GitHub repository topics. */
  topics?: string[]
  language: string | null
  /** When it was saved, for "Recently added": star time; for X, when starsieve first saw it. */
  addedAt: string
  /** `star`, `like`, `bookmark`. Panel only. */
  signals?: string[]
  /** Star count of a GitHub Item. */
  stars?: number
  /** X post text, Panel only, shown while there is no Summary. */
  text?: string
  visibility?: Visibility
  /** Also on the site: a public Item the Classifier was not sure about is shown as "Needs review". */
  needsReview?: boolean
  locked?: boolean
  repoPrivate?: boolean
  archived?: boolean
}

export interface SkippedView {
  id: string
  url: string
  skippedAt: string
}

export interface ReachView {
  signal: 'like' | 'bookmark'
  seen: number
  added: number
  earliestPostedAt: string | null
  reachedEnd: boolean
  finished: boolean
  updatedAt: string
}

export type SyncStageId = 'github' | 'x' | 'classify' | 'publish'
export type SyncStageStatus = 'ok' | 'running' | 'failed' | 'skipped' | 'timeout' | 'never'
export type SyncOverallStatus = 'ok' | 'running' | 'partial' | 'failed' | 'stale' | 'never'

export interface SyncStageView {
  id: SyncStageId
  status: SyncStageStatus
  /** Last time this stage finished ok (ISO), if known. */
  lastOkAt: string | null
  detail: string | null
  error: string | null
}

export interface SyncScheduleView {
  installed: boolean
  loaded: boolean
  /** Daily local run time, e.g. "08:17". */
  time: string
}

export interface SyncStatusView {
  overall: SyncOverallStatus
  running: boolean
  /** Currently executing step name when running (e.g. 'collect-github', 'collect-x', 'classify'). */
  currentStep: string | null
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  /** Latest fresh source timestamp across GitHub/X (ISO), if any. */
  latestDataAt: string | null
  /** True when heartbeat says running, but no live lock process holds run.lock. */
  interrupted: boolean
  /** Top-level error when check/run failed before stage steps or a manual quick sync failed. */
  error: string | null
  pendingClassification: number
  stages: SyncStageView[]
  schedule: SyncScheduleView | null
  canSyncGithub: boolean
  canSyncFull: boolean
  /** Opaque fingerprint of the store/publicRepo/push config shown by this state; echoed back on POST /api/sync. */
  targetHash: string | null
}

export interface SyncContext {
  running?: boolean
  /** Known scope of the active sync for this store ('github' | 'full'), 'other' (different store), or 'unknown' (lock without metadata). */
  activeScope?: 'github' | 'full' | 'other' | 'unknown' | null
  /** Fallback step name while starting a sync before heartbeat updates, or during a GitHub-only sync. */
  currentStep?: string | null
  lastQuickError?: string | null
  /** Set when run.lock could not be inspected (e.g. unreadable logDir); disables sync actions safely. */
  lockError?: string | null
  schedule?: SyncScheduleView | null
  canSyncGithub?: boolean
  canSyncFull?: boolean
  targetHash?: string | null
  now?: Date
}

export interface PanelData {
  categories: string[]
  items: ViewItem[]
  skipped: SkippedView[]
  reach: ReachView[]
  sync: SyncStatusView
}

export interface SiteData {
  categories: string[]
  items: ViewItem[]
}

/** Daily run is every 24h; allow 26h before marking a successful sync as stale. */
export const STALE_AFTER_MS = 26 * 60 * 60 * 1000

const PUBLISH_STEPS = ['publish', 'site', 'private', 'public', 'pr', 'wait-merge', 'lists-sync'] as const

function mapStepStatus(s: StepResult['status']): SyncStageStatus {
  if (s === 'dry-run') return 'skipped'
  return s
}

function maxIso(values: (string | null | undefined)[]): string | null {
  let best: string | null = null
  let bestMs = Number.NEGATIVE_INFINITY
  for (const v of values) {
    const ms = parseIsoMs(v)
    if (!Number.isFinite(ms)) continue
    if (best === null || ms > bestMs) {
      best = v!
      bestMs = ms
    }
  }
  return best
}

export interface BuildSyncInput {
  heartbeat?: Heartbeat
  /** Set when heartbeat.json exists on disk but could not be parsed or had an invalid shape. */
  heartbeatError?: string | null
  pendingClassification: number
  githubMtime?: string | null
  xMtime?: string | null
  context?: SyncContext
}

const VALID_STEP_STATUS = new Set(['ok', 'failed', 'skipped', 'timeout', 'dry-run'])

/** Strictly validates a parsed Heartbeat (including nested fields and ISO dates); returns undefined when corrupt. */
export function parseHeartbeatSafe(raw: unknown): Heartbeat | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  if (typeof o.lastAttemptAt !== 'string' || !Array.isArray(o.steps)) return undefined
  if (o.result !== 'success' && o.result !== 'failed' && o.result !== 'running') return undefined
  if (o.lastSuccessAt !== null && !isValidIso(o.lastSuccessAt)) return undefined
  if (o.currentStep !== undefined && typeof o.currentStep !== 'string') return undefined
  const steps: StepResult[] = []
  for (const s of o.steps) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return undefined
    const sr = s as Record<string, unknown>
    if (typeof sr.name !== 'string' || typeof sr.status !== 'string' || !VALID_STEP_STATUS.has(sr.status)) return undefined
    if (sr.ms !== undefined && typeof sr.ms !== 'number') return undefined
    if (sr.detail !== undefined && typeof sr.detail !== 'string') return undefined
    if (sr.error !== undefined && typeof sr.error !== 'string') return undefined
    steps.push({
      name: sr.name,
      status: sr.status as StepResult['status'],
      ms: typeof sr.ms === 'number' ? sr.ms : 0,
      ...(typeof sr.detail === 'string' ? { detail: sr.detail } : {}),
      ...(typeof sr.error === 'string' ? { error: sr.error } : {}),
    })
  }
  let stepSuccessAt: Record<string, string> | undefined
  if (o.stepSuccessAt !== undefined) {
    if (!o.stepSuccessAt || typeof o.stepSuccessAt !== 'object' || Array.isArray(o.stepSuccessAt)) return undefined
    stepSuccessAt = {}
    for (const [k, v] of Object.entries(o.stepSuccessAt as Record<string, unknown>)) {
      if (!isValidIso(v)) return undefined
      stepSuccessAt[k] = v
    }
  }
  let quickSync: Heartbeat['quickSync'] | undefined
  if (o.quickSync !== undefined) {
    if (!o.quickSync || typeof o.quickSync !== 'object' || Array.isArray(o.quickSync)) return undefined
    const q = o.quickSync as Record<string, unknown>
    if (q.scope !== 'github' || !isValidIso(q.at) || (q.status !== 'ok' && q.status !== 'failed')) return undefined
    if (q.detail !== undefined && typeof q.detail !== 'string') return undefined
    if (q.error !== undefined && typeof q.error !== 'string') return undefined
    quickSync = {
      scope: 'github',
      at: q.at,
      status: q.status,
      ...(typeof q.detail === 'string' ? { detail: q.detail } : {}),
      ...(typeof q.error === 'string' ? { error: q.error } : {}),
    }
  }
  // Empty lastAttemptAt is valid only for a quick-sync-only heartbeat (no full run yet).
  const emptyQuickOnly = o.lastAttemptAt === '' && steps.length === 0 && Boolean(quickSync)
  if (!emptyQuickOnly && !isValidIso(o.lastAttemptAt)) return undefined
  return {
    schemaVersion: typeof o.schemaVersion === 'number' ? o.schemaVersion : 1,
    lastAttemptAt: o.lastAttemptAt,
    lastSuccessAt: o.lastSuccessAt as string | null,
    result: o.result,
    nothingNew: Boolean(o.nothingNew),
    steps,
    ...(typeof o.currentStep === 'string' ? { currentStep: o.currentStep } : {}),
    ...(stepSuccessAt ? { stepSuccessAt } : {}),
    ...(quickSync ? { quickSync } : {}),
  }
}

/** Pure: builds the Panel's sync freshness summary from Heartbeat, live lock state, and store file mtimes. */
export function buildSyncStatus(input: BuildSyncInput): SyncStatusView {
  const hb = input.heartbeat
  const ctx = input.context ?? {}
  const nowMs = (ctx.now ?? new Date()).getTime()
  const running = Boolean(ctx.running)
  const isGithubQuickRunning = running && ctx.activeScope === 'github'
  const isFullRunningHere = running && ctx.activeScope === 'full'
  // Only a confirmed active full sync for this store owns a `result === 'running'` heartbeat; otherwise preserve the interrupted notice.
  const interrupted = (!running || !isFullRunningHere) && hb?.result === 'running'
  const stepOk = seedStepSuccessAt(hb)
  const byName = new Map((hb?.steps ?? []).map((s) => [s.name, s]))
  const currentStep = !running
    ? null
    : isGithubQuickRunning
      ? 'collect-github'
      : isFullRunningHere
        ? (hb?.result === 'running' && hb.currentStep ? hb.currentStep : (ctx.currentStep ?? null))
        : null
  const hasFullRun = Boolean(hb && (hb.steps.length > 0 || hb.lastSuccessAt !== null || hb.lastAttemptAt !== ''))
  const latestQuick =
    hb?.quickSync &&
    (!hb.lastAttemptAt || parseIsoMs(hb.quickSync.at) >= parseIsoMs(hb.lastAttemptAt))
      ? hb.quickSync
      : null
  // Legacy heartbeat predates stepSuccessAt; only backfill from lastSuccessAt when stepSuccessAt is absent.
  const isLegacyHb = Boolean(hb && hb.stepSuccessAt === undefined)

  const stageFromStep = (id: SyncStageId, stepName: string, fallbackMtime?: string | null): SyncStageView => {
    const step = byName.get(stepName)
    const legacyOkAt = isLegacyHb && step?.status !== 'skipped' ? (hb?.lastSuccessAt ?? null) : null
    // Preserve on-disk source file mtime when this collector stage has no recorded run success yet (e.g. CLI-collected before first run or check failed).
    const lastOkAt = stepOk[stepName] ?? legacyOkAt ?? (fallbackMtime ?? null)
    if (running && currentStep === stepName) {
      return { id, status: 'running', lastOkAt, detail: step?.detail ?? null, error: null }
    }
    // For GitHub stage, surface a newer standalone quick sync while preserving full-run failure note if any.
    if (id === 'github' && latestQuick) {
      const priorErr = step?.status === 'failed' && step.error ? `last daily run failed: ${step.error}` : null
      if (latestQuick.status === 'failed') {
        return {
          id,
          status: 'failed',
          lastOkAt,
          detail: priorErr,
          error: latestQuick.error ?? 'GitHub sync failed',
        }
      }
      return {
        id,
        status: 'ok',
        lastOkAt: maxIso([lastOkAt, latestQuick.at]),
        detail: [latestQuick.detail, priorErr].filter(Boolean).join(' · ') || null,
        error: null,
      }
    }
    if (step) {
      return {
        id,
        status: mapStepStatus(step.status),
        lastOkAt,
        detail: step.detail ?? null,
        error: step.error ?? null,
      }
    }
    return {
      id,
      status: lastOkAt ? 'ok' : 'never',
      lastOkAt,
      detail: null,
      error: null,
    }
  }

  const githubStage = stageFromStep('github', 'collect-github', input.githubMtime)
  const xStage = stageFromStep('x', 'collect-x', input.xMtime)
  const classifyStage = stageFromStep('classify', 'classify')

  // Publish stage rolls up publish, site build, commits/push, PR, merge wait and GitHub Lists sync.
  const publishStage: SyncStageView = (() => {
    const failed = PUBLISH_STEPS.map((n) => byName.get(n)).find((s) => s?.status === 'failed')
    const timedOut = PUBLISH_STEPS.map((n) => byName.get(n)).find((s) => s?.status === 'timeout')
    const pub = byName.get('publish')
    // Only confirmed completed publishes count toward publish lastOkAt: modern heartbeats record stepSuccessAt['publish-complete'];
    // legacy heartbeats (without stepSuccessAt) may use lastSuccessAt only when the run completed without publish failure/timeout.
    const legacyPublishOk = isLegacyHb && !failed && !timedOut && hb?.result === 'success' ? hb.lastSuccessAt : null
    const stageOkTime = maxIso([stepOk['publish-complete'], legacyPublishOk])
    if (running && currentStep && (PUBLISH_STEPS as readonly string[]).includes(currentStep)) {
      return { id: 'publish', status: 'running', lastOkAt: stageOkTime, detail: currentStep, error: null }
    }
    if (failed) {
      return {
        id: 'publish',
        status: 'failed',
        lastOkAt: stageOkTime,
        detail: null,
        error: `${failed.name}: ${failed.error ?? 'failed'}`,
      }
    }
    if (timedOut) {
      return { id: 'publish', status: 'timeout', lastOkAt: stageOkTime, detail: timedOut.detail ?? null, error: null }
    }
    if (pub?.status === 'ok' || (hasFullRun && hb?.result === 'success')) {
      const hasAnyPublishStep = PUBLISH_STEPS.some((n) => byName.has(n))
      if (hasAnyPublishStep) {
        return {
          id: 'publish',
          status: 'ok',
          lastOkAt: stageOkTime,
          detail: pub?.detail ?? (hb?.nothingNew ? 'nothing new' : null),
          error: null,
        }
      }
    }
    if (pub?.status === 'skipped') {
      return { id: 'publish', status: 'skipped', lastOkAt: stageOkTime, detail: pub.detail ?? null, error: null }
    }
    return { id: 'publish', status: stageOkTime ? 'ok' : 'never', lastOkAt: stageOkTime, detail: null, error: null }
  })()

  const stages: SyncStageView[] = [githubStage, xStage, classifyStage, publishStage]
  const latestDataAt = maxIso([githubStage.lastOkAt, xStage.lastOkAt, publishStage.lastOkAt, hb?.lastSuccessAt, hb?.lastAttemptAt || null, hb?.quickSync?.at])
  const topError = input.heartbeatError ?? ctx.lockError ?? byName.get('check')?.error ?? byName.get('run')?.error ?? ctx.lastQuickError ?? null

  const overall: SyncOverallStatus = (() => {
    if (running) return 'running'
    if (input.heartbeatError) return 'failed'
    if (interrupted) return 'failed'
    if (ctx.lockError) return githubStage.lastOkAt || xStage.lastOkAt || hb?.lastSuccessAt ? 'partial' : 'failed'
    if (ctx.lastQuickError || latestQuick?.status === 'failed') {
      return githubStage.lastOkAt || xStage.lastOkAt || hb?.lastSuccessAt ? 'partial' : 'failed'
    }
    if (!hb) return 'never'
    if (!hasFullRun && latestQuick) {
      if (nowMs - parseIsoMs(latestQuick.at) > STALE_AFTER_MS) return 'stale'
      return 'ok'
    }
    if (hb.result === 'failed') {
      const someCollectorOk =
        githubStage.status === 'ok' || byName.get('collect-github')?.status === 'ok' || byName.get('collect-x')?.status === 'ok'
      return someCollectorOk ? 'partial' : 'failed'
    }
    if (stages.some((s) => s.status === 'timeout')) {
      return 'partial'
    }
    const refAt = hb.lastSuccessAt ?? (hb.lastAttemptAt || null) ?? latestDataAt
    if (refAt && nowMs - parseIsoMs(refAt) > STALE_AFTER_MS) return 'stale'
    return 'ok'
  })()

  return {
    overall,
    running,
    currentStep,
    lastAttemptAt: maxIso([hb?.lastAttemptAt || null, hb?.quickSync?.at]),
    lastSuccessAt: hb?.lastSuccessAt ?? null,
    latestDataAt,
    interrupted,
    error: topError,
    pendingClassification: input.pendingClassification,
    stages,
    schedule: ctx.schedule ?? null,
    canSyncGithub: Boolean(ctx.canSyncGithub) && !ctx.lockError,
    canSyncFull: Boolean(ctx.canSyncFull) && !ctx.lockError,
    targetHash: ctx.targetHash ?? null,
  }
}

async function mtimeIso(path: string): Promise<string | null> {
  const s = await stat(path).catch(() => undefined)
  return s ? s.mtime.toISOString() : null
}

async function safeLoadHeartbeat(storeDir: string): Promise<{ heartbeat?: Heartbeat; error?: string }> {
  try {
    const raw = await loadHeartbeat(storeDir)
    if (raw === undefined) return {}
    const parsed = parseHeartbeatSafe(raw)
    if (!parsed) return { error: 'heartbeat.json has an unexpected format' }
    return { heartbeat: parsed }
  } catch (e) {
    return { error: `heartbeat.json could not be read: ${(e as Error).message}` }
  }
}

/** Every Item with its Classification, newest first. */
export async function panelData(storeDir: string, syncContext?: SyncContext): Promise<PanelData> {
  await requireStore(storeDir)
  const [items, classifications, skipped, backfill, table, hbRes, githubMtime, xMtime] = await Promise.all([
    loadItems(storeDir),
    loadClassifications(storeDir),
    loadSkipped(storeDir),
    loadBackfill(storeDir),
    loadCategories(storeDir),
    safeLoadHeartbeat(storeDir),
    mtimeIso(paths.items(storeDir)),
    mtimeIso(paths.xItems(storeDir)),
  ])
  const pendingClassification = pendingItems(items, classifications).length
  const views: ViewItem[] = items.map((item) => {
    const c = classifications[item.id]
    const base = {
      key: item.id,
      source: item.source,
      summary: c?.summary ?? '',
      category: c ? c.category : null,
      tags: c?.tags ?? [],
      ...(c ? { visibility: c.visibility, needsReview: c.needsReview, locked: c.locked } : {}),
    }
    if (item.source === 'github') {
      return {
        ...base,
        title: item.name,
        url: item.url,
        description: item.description,
        language: item.language,
        topics: item.topics,
        addedAt: item.starredAt,
        signals: ['star'],
        stars: item.stargazers,
        repoPrivate: item.repoPrivate,
        archived: item.archived,
      }
    }
    return {
      ...base,
      title: item.author ? `@${item.author}` : item.id,
      url: item.url,
      description: null,
      language: null,
      addedAt: item.collectedAt,
      signals: [...item.signals],
      text: item.text,
    }
  })
  return {
    categories: (table?.categories ?? []).map((x) => x.name),
    items: sortNewest(views),
    skipped: Object.entries(skipped)
      .map(([id, s]) => ({ id, url: skippedUrl(id), skippedAt: s.skippedAt }))
      .sort((a, b) => (a.skippedAt < b.skippedAt ? 1 : a.skippedAt > b.skippedAt ? -1 : a.id < b.id ? -1 : 1)),
    reach: reachViews(backfill),
    sync: buildSyncStatus({
      heartbeat: hbRes.heartbeat,
      heartbeatError: hbRes.error ?? null,
      pendingClassification,
      githubMtime,
      xMtime,
      context: syncContext,
    }),
  }
}

function reachViews(doc: BackfillDoc): ReachView[] {
  const out: ReachView[] = []
  for (const signal of ['like', 'bookmark'] as const) {
    const r = doc.x[signal]
    if (!r) continue
    out.push({
      signal,
      seen: r.seen,
      added: r.added,
      earliestPostedAt: r.earliestPostedAt,
      reachedEnd: r.reachedEnd,
      finished: r.finished,
      updatedAt: r.updatedAt,
    })
  }
  return out
}

/** The site's cards, from the Public Projection only: nothing project() did not let through can appear. */
export function siteData(doc: PublicDoc, categories: string[]): SiteData {
  const items: ViewItem[] = doc.items.map((p) => {
    if ('id' in p) {
      return {
        key: publicKey(p),
        source: 'github',
        title: p.name,
        url: p.url,
        summary: p.summary,
        description: p.description,
        category: p.category,
        tags: p.tags,
        topics: p.topics,
        language: p.language,
        addedAt: p.addedAt,
        stars: p.stargazers,
        needsReview: p.needsReview,
        archived: p.archived,
      }
    }
    return {
      key: publicKey(p),
      source: 'x',
      title: `@${p.author}`,
      url: p.url,
      summary: p.summary,
      description: null,
      category: p.category,
      tags: p.tags,
      language: null,
      addedAt: p.addedAt,
      needsReview: p.needsReview,
    }
  })
  return { categories, items: sortNewest(items) }
}

function sortNewest(items: ViewItem[]): ViewItem[] {
  return items.sort((a, b) => (a.addedAt < b.addedAt ? 1 : a.addedAt > b.addedAt ? -1 : a.key < b.key ? -1 : 1))
}
