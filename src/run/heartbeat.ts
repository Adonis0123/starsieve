// Heartbeat: <store>/heartbeat.json, the last attempted and last successful run with each step's result.
// The private repository's CI reads lastSuccessAt and opens an issue after 48 hours without one.
import { readJson, writeJson } from '../core/json.ts'
import { paths } from '../core/store.ts'
import { SCHEMA_VERSION } from '../core/types.ts'

export type StepStatus = 'ok' | 'failed' | 'skipped' | 'timeout' | 'dry-run'

export interface StepResult {
  name: string
  status: StepStatus
  ms: number
  /** What the step did, in a few words. */
  detail?: string
  error?: string
}

export interface QuickSyncResult {
  scope: 'github'
  at: string
  status: 'ok' | 'failed'
  detail?: string
  error?: string
}

export interface Heartbeat {
  schemaVersion: number
  lastAttemptAt: string
  /** null until the first run where no step failed. */
  lastSuccessAt: string | null
  /** The last run: `success`, `failed`, or `running` while it is in progress. */
  result: 'success' | 'failed' | 'running'
  /** The last run found nothing new to classify or publish and only wrote this file. */
  nothingNew: boolean
  steps: StepResult[]
  /** Step currently executing while `result === 'running'`; omitted once the run finishes. */
  currentStep?: string
  /** Last ISO timestamp each step finished with status `ok`, preserved across later partial failures. */
  stepSuccessAt?: Record<string, string>
  /** Persisted outcome of a standalone quick sync (e.g. GitHub-only), separate from full-run `result` / `lastSuccessAt`. */
  quickSync?: QuickSyncResult
}

const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|([+-])(\d{2}):(\d{2}))$/

/** Strictly parses an ISO-8601 timestamp with explicit timezone (`Z` or `±HH:MM`) into epoch ms, or NaN if invalid. */
export function parseIsoMs(v: unknown): number {
  if (typeof v !== 'string') return Number.NaN
  const m = ISO_TIMESTAMP.exec(v)
  if (!m) return Number.NaN
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const hour = Number(m[4])
  const min = Number(m[5])
  const sec = Number(m[6])
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || min > 59 || sec > 59) return Number.NaN
  if (m[8] !== undefined) {
    const tzH = Number(m[9])
    const tzM = Number(m[10])
    if (tzH > 23 || tzM > 59) return Number.NaN
  }
  const cal = new Date(Date.UTC(year, month - 1, day))
  if (cal.getUTCFullYear() !== year || cal.getUTCMonth() !== month - 1 || cal.getUTCDate() !== day) return Number.NaN
  return Date.parse(v)
}

export const isValidIso = (v: unknown): v is string => Number.isFinite(parseIsoMs(v))

const PUBLISH_STEP_NAMES = new Set(['publish', 'site', 'private', 'public', 'pr', 'wait-merge', 'lists-sync'])
const PUBLISH_TERMINAL_NAMES = new Set(['lists-sync', 'wait-merge', 'pr', 'public', 'private', 'site'])

/** Carries forward per-step last-ok times from an earlier Heartbeat; tolerates malformed legacy files safely. */
export function seedStepSuccessAt(previous: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!previous || typeof previous !== 'object' || Array.isArray(previous)) return out
  const p = previous as Record<string, unknown>
  const hasExplicitMap = Boolean(p.stepSuccessAt && typeof p.stepSuccessAt === 'object' && !Array.isArray(p.stepSuccessAt))
  if (hasExplicitMap) {
    for (const [k, v] of Object.entries(p.stepSuccessAt as Record<string, unknown>)) {
      if (isValidIso(v)) out[k] = v
    }
  }
  if (isValidIso(p.lastAttemptAt) && Array.isArray(p.steps)) {
    let publishRanOk = false
    let publishTerminalSeen = false
    let publishIncomplete = false
    for (const raw of p.steps) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const s = raw as Record<string, unknown>
      if (typeof s.name === 'string') {
        if (s.status === 'ok' && !out[s.name]) out[s.name] = p.lastAttemptAt
        if (s.name === 'publish' && s.status === 'ok') publishRanOk = true
        if (PUBLISH_TERMINAL_NAMES.has(s.name)) publishTerminalSeen = true
        if (PUBLISH_STEP_NAMES.has(s.name) && (s.status === 'failed' || s.status === 'timeout')) publishIncomplete = true
      }
    }
    // Only backfill publish-complete for completed legacy heartbeats (never for running/interrupted or modern heartbeats that intentionally omitted it).
    if (!hasExplicitMap && p.result !== 'running' && !out['publish-complete'] && publishRanOk && publishTerminalSeen && !publishIncomplete) {
      out['publish-complete'] = p.lastAttemptAt
    }
  }
  return out
}

export async function loadHeartbeat(storeDir: string): Promise<Heartbeat | undefined> {
  return readJson<Heartbeat>(paths.heartbeat(storeDir))
}

export async function saveHeartbeat(storeDir: string, hb: Omit<Heartbeat, 'schemaVersion'>): Promise<void> {
  const clean: Omit<Heartbeat, 'schemaVersion'> = {
    lastAttemptAt: hb.lastAttemptAt,
    lastSuccessAt: hb.lastSuccessAt,
    result: hb.result,
    nothingNew: hb.nothingNew,
    steps: hb.steps,
    ...(hb.currentStep ? { currentStep: hb.currentStep } : {}),
    ...(hb.stepSuccessAt && Object.keys(hb.stepSuccessAt).length > 0 ? { stepSuccessAt: hb.stepSuccessAt } : {}),
    ...(hb.quickSync ? { quickSync: hb.quickSync } : {}),
  }
  await writeJson(paths.heartbeat(storeDir), { schemaVersion: SCHEMA_VERSION, ...clean })
}
