// Detached child job for Panel "Sync GitHub" (`scope: "github"`).
// Holds `run.lock` under its OWN pid and supervises its own timeout (SIGTERM -> SIGKILL on `gh`'s process group),
// so a Portal restart never leaves an unlocked writer or hung `gh` behind.
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { collectGithub, type FetchStars, type RawStar } from '../collect/github.ts'
import { withStoreLock } from '../core/store.ts'
import { loadHeartbeat, saveHeartbeat, seedStepSuccessAt } from '../run/heartbeat.ts'
import { acquireLock, clearLockMeta, LockedError, writeLockMeta } from '../run/lock.ts'
import { defaultLogDir } from '../run/log.ts'
import { parseHeartbeatSafe } from './view.ts'

const DEFAULT_TIMEOUT_MS = 180_000
const KILL_GRACE_MS = 2000

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch {}
  }
}

/** Runs `gh api user/starred` in its own process group with a hard SIGTERM -> SIGKILL timeout. */
function makeSupervisedFetch(timeoutMs: number): FetchStars {
  return () =>
    new Promise<RawStar[]>((resolve, reject) => {
      const child = spawn(
        'gh',
        ['api', 'user/starred?per_page=100', '--paginate', '--slurp', '-H', 'Accept: application/vnd.github.star+json'],
        { detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
      )
      const outChunks: Buffer[] = []
      const errChunks: Buffer[] = []
      let timedOut = false
      let done = false
      let killTimer: ReturnType<typeof setTimeout> | undefined

      const stopChild = () => {
        if (!child.pid) return
        killGroup(child.pid, 'SIGTERM')
        killTimer = setTimeout(() => {
          if (child.pid) killGroup(child.pid, 'SIGKILL')
        }, KILL_GRACE_MS)
        killTimer.unref()
      }

      const onParentSignal = () => stopChild()
      process.once('SIGTERM', onParentSignal)
      process.once('SIGINT', onParentSignal)

      const timer = setTimeout(() => {
        timedOut = true
        stopChild()
      }, timeoutMs)
      timer.unref()

      const cleanup = () => {
        clearTimeout(timer)
        if (killTimer) clearTimeout(killTimer)
        process.off('SIGTERM', onParentSignal)
        process.off('SIGINT', onParentSignal)
      }

      child.stdout.on('data', (c: Buffer) => outChunks.push(c))
      child.stderr.on('data', (c: Buffer) => errChunks.push(c))
      child.on('error', (e) => {
        if (done) return
        done = true
        cleanup()
        reject(e)
      })
      child.on('close', (code) => {
        if (done) return
        done = true
        cleanup()
        if (timedOut) {
          reject(new Error('GitHub sync timed out'))
          return
        }
        const stdout = Buffer.concat(outChunks).toString('utf8')
        const stderr = Buffer.concat(errChunks).toString('utf8')
        if (code !== 0) {
          reject(new Error(stderr.trim().split('\n').pop() || `gh exited with code ${code}`))
          return
        }
        try {
          const pages = JSON.parse(stdout) as unknown
          if (!Array.isArray(pages) || !pages.every(Array.isArray)) {
            reject(new Error('gh api user/starred: unexpected output'))
            return
          }
          resolve(pages.flat() as RawStar[])
        } catch (e) {
          reject(e)
        }
      })
    })
}

async function recordGithubOutcome(
  store: string,
  at: string,
  ok: boolean,
  detail?: string,
  error?: string,
): Promise<void> {
  await withStoreLock(store, async () => {
    let prev: ReturnType<typeof parseHeartbeatSafe>
    try {
      prev = parseHeartbeatSafe(await loadHeartbeat(store))
    } catch {
      prev = undefined
    }
    const stepSuccessAt = seedStepSuccessAt(prev)
    if (ok) stepSuccessAt['collect-github'] = at
    // Preserve full-run steps, result, lastAttemptAt, and lastSuccessAt untouched; store quick sync in its own field.
    const hasFullRun = Boolean(prev && (prev.steps.length > 0 || prev.lastSuccessAt !== null || prev.lastAttemptAt !== ''))
    await saveHeartbeat(store, {
      lastAttemptAt: hasFullRun ? prev!.lastAttemptAt : '',
      lastSuccessAt: prev?.lastSuccessAt ?? null,
      result: hasFullRun ? prev!.result : ok ? 'success' : 'failed',
      nothingNew: prev ? prev.nothingNew : false,
      steps: prev?.steps ?? [],
      ...(prev?.currentStep ? { currentStep: prev.currentStep } : {}),
      stepSuccessAt,
      quickSync: {
        scope: 'github',
        at,
        status: ok ? 'ok' : 'failed',
        ...(detail ? { detail } : {}),
        ...(error ? { error } : {}),
      },
    })
  })
}

async function run(): Promise<number> {
  const store = process.argv[2]
  if (!store) {
    process.stderr.write('github-sync-job: missing store path\n')
    return 2
  }
  const rawTimeout = Number(process.env.STARSIEVE_GITHUB_SYNC_TIMEOUT_MS)
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_TIMEOUT_MS
  const lockPath = join(defaultLogDir(), 'run.lock')
  let release: () => Promise<void>
  try {
    release = await acquireLock(lockPath, process.pid, { waitMs: 1000 })
  } catch (e) {
    if (e instanceof LockedError) {
      process.stderr.write(`github-sync-job: ${e.message}\n`)
      return 3
    }
    throw e
  }
  try {
    await writeLockMeta(lockPath, { pid: process.pid, scope: 'github', store }).catch(() => {})
    const r = await collectGithub(store, makeSupervisedFetch(timeoutMs))
    const at = new Date().toISOString()
    const detail = `${r.total} stars, ${r.added} new, ${r.updated} updated`
    await recordGithubOutcome(store, at, true, detail)
    return 0
  } catch (e) {
    const at = new Date().toISOString()
    const error = (e as Error).message
    await recordGithubOutcome(store, at, false, undefined, error).catch(() => {})
    process.stderr.write(`github-sync-job: ${error}\n`)
    return 1
  } finally {
    await clearLockMeta(lockPath, process.pid).catch(() => {})
    await release().catch(() => {})
  }
}

process.exitCode = await run()
