// Panel: the HTTP API reads the whole store and writes only through overrideItem / unskipItem, behind Host, Origin,
// token and readOnly checks. The page itself is checked in a browser, not here.
import assert from 'node:assert/strict'
import { chmod, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { request, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { overrideItem } from '../core/override.ts'
import { loadClassifications, loadSkipped, saveSkipped } from '../core/store.ts'
import { loadHeartbeat, saveHeartbeat } from '../run/heartbeat.ts'
import { acquireLock, canonicalPath, clearLockMeta, isLockHeld, writeLockMeta } from '../run/lock.ts'
import { seedMixedStore, star, withDir, xRaw } from '../testing/fixtures.ts'
import { createPanelHandler, type PanelOptions, sanitizeDiagnostic } from './index.ts'

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  json: Record<string, any>
  text: string
}

async function withPanel(options: Omit<PanelOptions, 'allowedHosts'>, fn: (call: Call, token: string, host: string) => Promise<void>) {
  let handler: ReturnType<typeof createPanelHandler> | undefined
  const server = createServer((req, res) => void handler!(req, res))
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`
  handler = createPanelHandler({ ...options, allowedHosts: [host], basePath: '/panel' })
  const call: Call = (method, path, o = {}) =>
    new Promise((done, fail) => {
      const body = o.body === undefined ? undefined : JSON.stringify(o.body)
      const req = request(
        {
          host: '127.0.0.1',
          port: Number(host.split(':')[1]),
          method,
          path: `/panel${path}`,
          headers: {
            host: o.host ?? host,
            ...(o.origin !== null ? { origin: o.origin ?? `http://${host}` } : {}),
            ...(o.token ? { 'x-starsieve-token': o.token } : {}),
            ...(o.ifNoneMatch ? { 'if-none-match': o.ifNoneMatch } : {}),
            ...(body ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } : {}),
          },
        },
        (res) => {
          let text = ''
          res.setEncoding('utf8').on('data', (d: string) => (text += d))
          res.on('end', () => {
            let json: Record<string, any> = {}
            try {
              json = JSON.parse(text)
            } catch {}
            done({ status: res.statusCode ?? 0, headers: res.headers, json, text })
          })
        },
      )
      req.on('error', fail)
      req.end(body)
    })
  try {
    await fn(call, handler.token, host)
  } finally {
    server.close()
  }
}

type Call = (
  method: string,
  path: string,
  o?: { body?: unknown; token?: string; host?: string; origin?: string | null; ifNoneMatch?: string },
) => Promise<Reply>

async function store(dir: string): Promise<string> {
  const s = await seedMixedStore(
    dir,
    [star('acme/alpha', { stargazers_count: 120 }), star('acme/secret', { private: true })],
    [xRaw('11', { text: 'a post about Rust' })],
  )
  await overrideItem(s, 'github:acme/alpha', { category: '库与框架', visibility: 'public' })
  await saveSkipped(s, { 'x:99': { skippedAt: '2026-11-19T00:00:00.000Z' } })
  return s
}

describe('panel handler', () => {
  it('answers health and state with every Item, the Skipped Items and the store path', async () => {
    await withDir(async (dir) => {
      const s = await store(dir)
      await withPanel({ storePath: s, version: '9.9.9' }, async (call) => {
        assert.deepEqual((await call('GET', '/api/health')).json, { app: 'starsieve', version: '9.9.9' })
        const st = await call('GET', '/api/state')
        assert.equal(st.status, 200)
        assert.equal(st.json.status, 'ok')
        const keys = st.json.data.items.map((i: { key: string }) => i.key).sort()
        assert.deepEqual(keys, ['github:acme/alpha', 'github:acme/secret', 'x:11'])
        const alpha = st.json.data.items.find((i: { key: string }) => i.key === 'github:acme/alpha')
        assert.deepEqual([alpha.category, alpha.visibility, alpha.locked, alpha.stars], ['库与框架', 'public', true, 120])
        assert.equal(st.json.data.items.find((i: { key: string }) => i.key === 'x:11').category, null)
        assert.deepEqual(st.json.data.skipped.map((x: { id: string }) => x.id), ['x:99'])
        const page = await call('GET', '/')
        assert.equal(page.status, 200)
        assert.match(page.text, /\/_shared\/local-tools\.css/)
      })
    })
  })

  it('override writes through overrideItem: cleaned, Locked, and refused like the CLI', async () => {
    await withDir(async (dir) => {
      const s = await store(dir)
      await withPanel({ storePath: s }, async (call, token) => {
        const storeHash = (await call('GET', '/api/state')).json.storeHash as string
        assert.match(storeHash, /^[0-9a-f]{16}$/)
        const ok = await call('POST', '/api/override', {
          token,
          body: { id: 'x:11', storeHash, category: 'CLI 与开发工具', tags: ['rust', 'Rust', 'cli'], summary: 'see <b>https://x.y</b> now' },
        })
        assert.equal(ok.status, 200)
        const c = (await loadClassifications(s))['x:11']!
        assert.deepEqual([c.category, c.tags, c.summary, c.locked, c.by, c.needsReview], ['CLI 与开发工具', ['rust', 'cli'], 'see now', true, 'owner', false])
        assert.deepEqual(ok.json.classification, c)

        const bad = await call('POST', '/api/override', { token, body: { id: 'x:11', storeHash, category: 'Nope' } })
        assert.equal(bad.status, 400)
        assert.match(bad.json.error.message, /not in the Category Table/)
        const missing = await call('POST', '/api/override', { token, body: { id: 'x:404', storeHash, category: 'CLI 与开发工具' } })
        assert.equal(missing.status, 400)
        const noHash = await call('POST', '/api/override', { token, body: { id: 'x:11', category: 'CLI 与开发工具' } })
        assert.equal(noHash.status, 400)
      })
    })
  })

  it('unskip writes through unskipItem', async () => {
    await withDir(async (dir) => {
      const s = await store(dir)
      await withPanel({ storePath: s }, async (call, token) => {
        const storeHash = (await call('GET', '/api/state')).json.storeHash as string
        const r = await call('POST', '/api/unskip', { token, body: { id: 'x:99', storeHash } })
        assert.deepEqual([r.status, r.json.id], [200, 'x:99'])
        assert.deepEqual(await loadSkipped(s), {})
      })
    })
  })

  it('refuses writes without the token, from another origin or host, and always when readOnly', async () => {
    await withDir(async (dir) => {
      const s = await store(dir)
      const before = await readFile(join(s, 'classifications.json'), 'utf8')
      const body = { id: 'x:11', category: 'CLI 与开发工具' }
      await withPanel({ storePath: s }, async (call, token) => {
        assert.equal((await call('POST', '/api/override', { body })).status, 403)
        const wrong = await call('POST', '/api/override', { body, token: 'wrong' })
        assert.deepEqual([wrong.status, wrong.json.error.code], [403, 'bad-token'])
        assert.equal((await call('GET', '/api/token')).json.token, token)
        assert.equal((await call('POST', '/api/override', { body, token, origin: 'http://evil.localhost' })).status, 403)
        assert.equal((await call('POST', '/api/override', { body, token, origin: null })).status, 403)
        assert.equal((await call('GET', '/api/state', { host: 'evil.localhost:1' })).status, 403)
        assert.equal((await call('GET', '/api/override')).status, 405)
      })
      await withPanel({ storePath: s, readOnly: true }, async (call, token) => {
        const r = await call('POST', '/api/override', { body, token })
        assert.equal(r.status, 403)
        assert.match(r.json.error.message, /read-only/)
        assert.equal((await call('POST', '/api/unskip', { body: { id: 'x:99' }, token })).status, 403)
        assert.equal((await call('GET', '/api/state')).json.readOnly, true)
        assert.equal((await call('GET', '/api/token')).status, 403)
        // The page gets no token to write with.
        assert.ok(!(await call('GET', '/')).text.includes(token))
      })
      assert.equal(await readFile(join(s, 'classifications.json'), 'utf8'), before)
      assert.deepEqual(Object.keys(await loadSkipped(s)), ['x:99'])
    })
  })

  it('reports no store set up, and a store that is missing, with a next step', async () => {
    await withDir(async (dir) => {
      const configPath = join(dir, 'config.json')
      await withPanel({ configPath }, async (call) => {
        assert.equal((await call('GET', '/api/state')).json.status, 'unconfigured')
      })
      await writeFile(configPath, JSON.stringify({ storePath: join(dir, 'nowhere') }))
      await withPanel({ configPath }, async (call) => {
        const st = (await call('GET', '/api/state')).json
        assert.equal(st.status, 'error')
        assert.match(st.next, /collect github --store/)
      })
    })
  })

  it('rejects options outside the Portal contract with a TypeError', () => {
    assert.throws(() => createPanelHandler({ allowedHosts: [], lang: 'fr' as 'en' }), TypeError)
    assert.throws(() => createPanelHandler({ allowedHosts: [], theme: { colorScheme: 'sepia' as 'auto' } }), TypeError)
    assert.doesNotThrow(() =>
      createPanelHandler({ allowedHosts: [], theme: { colorScheme: 'auto', header: 'bar', light: { bg: '#fff' }, dark: { bg: '#000' } } }),
    )
  })

  it('serves ETag / 304 on /api/state and invalidates when heartbeat or items change', async () => {
    await withDir(async (dir) => {
      const s = await store(dir)
      const logDir = join(dir, 'logs')
      await withPanel({ storePath: s, logDir, readSchedule: async () => ({ installed: true, loaded: true, time: '08:17' }) }, async (call) => {
        const first = await call('GET', '/api/state')
        assert.equal(first.status, 200)
        const etag = String(first.headers.etag ?? '')
        assert.match(etag, /^W\/"[0-9a-f]{16}"$/)
        assert.equal(first.json.data.sync.overall, 'never')
        assert.equal(first.json.data.sync.schedule.time, '08:17')

        const notMod = await call('GET', '/api/state', { ifNoneMatch: etag })
        assert.equal(notMod.status, 304)
        assert.equal(notMod.text, '')

        await saveHeartbeat(s, {
          lastAttemptAt: '2026-12-10T00:20:00.000Z',
          lastSuccessAt: '2026-11-28T00:19:00.000Z',
          result: 'failed',
          nothingNew: false,
          steps: [
            { name: 'collect-github', status: 'ok', ms: 1000, detail: '2 stars, 1 new, 0 updated' },
            { name: 'collect-x', status: 'failed', ms: 500, error: 'timed out' },
          ],
          stepSuccessAt: { 'collect-github': '2026-12-10T00:17:00.000Z' },
        })
        const updated = await call('GET', '/api/state', { ifNoneMatch: etag })
        assert.equal(updated.status, 200)
        assert.notEqual(updated.headers.etag, etag)
        assert.equal(updated.json.data.sync.overall, 'partial')
        assert.equal(updated.json.data.sync.stages[0].status, 'ok')
        assert.equal(updated.json.data.sync.stages[1].status, 'failed')
      })
    })
  })

  it('POST /api/sync enforces auth, readOnly, valid scope, and concurrency lock', async () => {
    await withDir(async (dir) => {
      const s = await store(dir)
      const logDir = join(dir, 'logs')
      let releaseSync!: () => void
      const startedScopes: string[] = []
      await withPanel(
        {
          storePath: s,
          logDir,
          readSchedule: async () => null,
          syncRunner: ({ scope }) => {
            startedScopes.push(scope)
            return new Promise<void>((resolve) => {
              releaseSync = resolve
            })
          },
        },
        async (call, token) => {
          const initial = await call('GET', '/api/state')
          const targetHash = initial.json.data.sync.targetHash as string
          assert.match(targetHash, /^[0-9a-f]{16}$/)

          assert.equal((await call('POST', '/api/sync', { body: { scope: 'github', targetHash } })).status, 403)
          assert.equal((await call('POST', '/api/sync', { token, body: { scope: 'github' } })).status, 400)
          assert.equal((await call('POST', '/api/sync', { token, body: { scope: 'bogus', targetHash } })).status, 400)
          assert.equal((await call('POST', '/api/sync', { token, body: { scope: null, targetHash } })).status, 400)
          assert.equal((await call('POST', '/api/sync', { token, body: { scope: '', targetHash } })).status, 400)
          const staleHash = await call('POST', '/api/sync', { token, body: { scope: 'github', targetHash: '0000000000000000' } })
          assert.deepEqual([staleHash.status, staleHash.json.error.code], [409, 'target-changed'])

          // Parallel concurrent requests: atomically allow exactly one 202 and reject the other with 409 sync-running.
          const [r1, r2] = await Promise.all([
            call('POST', '/api/sync', { token, body: { scope: 'github', targetHash } }),
            call('POST', '/api/sync', { token, body: { scope: 'full', targetHash } }),
          ])
          const statuses = [r1.status, r2.status].sort()
          assert.deepEqual(statuses, [202, 409])
          const rejected = r1.status === 409 ? r1 : r2
          assert.equal(rejected.json.error.code, 'sync-running')

          const mid = await call('GET', '/api/state')
          assert.equal(mid.json.data.sync.running, true)
          assert.equal(mid.json.data.sync.overall, 'running')
          assert.equal(mid.json.data.sync.currentStep, 'collect-github')

          releaseSync()
          await new Promise((r) => setTimeout(r, 20))

          const after = await call('GET', '/api/state')
          assert.equal(after.json.data.sync.running, false)
          assert.deepEqual(startedScopes, ['github'])
        },
      )
      await withPanel({ storePath: s, logDir, readOnly: true, readSchedule: async () => null }, async (call, token) => {
        const st = await call('GET', '/api/state')
        const targetHash = st.json.data.sync.targetHash as string
        const denied = await call('POST', '/api/sync', { token, body: { scope: 'github', targetHash } })
        assert.equal(denied.status, 403)
        assert.equal(st.json.data.sync.canSyncGithub, false)
        assert.equal(st.json.data.sync.canSyncFull, false)
      })
    })
  })

  it('rejects POST /api/sync with 409 target-changed after config changes (including publicRepo), rejects cross-store writes, recovers lock meta after restart, and keeps serving items when logDir is unreadable', async () => {
    await withDir(async (dir) => {
      const s1 = await store(join(dir, 's1'))
      const s2 = await store(join(dir, 's2'))
      const configPath = join(dir, 'config.json')
      const logDir = join(dir, 'logs')
      await writeFile(
        configPath,
        JSON.stringify({ storePath: s1, publicRepoPath: join(dir, 'pub1'), publicRepo: 'alice/stars', schedulePush: false }),
      )
      const receivedRepos: (string | undefined)[] = []
      await withPanel(
        {
          configPath,
          logDir,
          readSchedule: async () => null,
          syncRunner: async ({ config }) => {
            receivedRepos.push(config.publicRepo)
          },
        },
        async (call, token) => {
          const before = await call('GET', '/api/state')
          const hash1 = before.json.data.sync.targetHash as string
          const storeHash1 = before.json.storeHash as string

          // Changing ONLY publicRepo must invalidate targetHash and return 409 target-changed without running syncRunner.
          await writeFile(
            configPath,
            JSON.stringify({ storePath: s1, publicRepoPath: join(dir, 'pub1'), publicRepo: 'bob/stars', schedulePush: false }),
          )
          const repoChanged = await call('POST', '/api/sync', { token, body: { scope: 'full', targetHash: hash1 } })
          assert.deepEqual([repoChanged.status, repoChanged.json.error.code], [409, 'target-changed'])
          assert.deepEqual(receivedRepos, [])

          // Switching storePath invalidates both targetHash and storeHash (protecting edits/unskip from writing into s2).
          const s2BeforeCls = await readFile(join(s2, 'classifications.json'), 'utf8')
          const s2BeforeSkip = await readFile(join(s2, 'skipped.json'), 'utf8')
          await writeFile(
            configPath,
            JSON.stringify({ storePath: s2, publicRepoPath: join(dir, 'pub2'), publicRepo: 'bob/stars', schedulePush: true }),
          )
          const staleOverride = await call('POST', '/api/override', {
            token,
            body: { id: 'x:11', storeHash: storeHash1, category: 'CLI 与开发工具', visibility: 'public' },
          })
          assert.deepEqual([staleOverride.status, staleOverride.json.error.code], [409, 'store-changed'])
          const staleUnskip = await call('POST', '/api/unskip', { token, body: { id: 'x:99', storeHash: storeHash1 } })
          assert.deepEqual([staleUnskip.status, staleUnskip.json.error.code], [409, 'store-changed'])
          assert.equal(await readFile(join(s2, 'classifications.json'), 'utf8'), s2BeforeCls)
          assert.equal(await readFile(join(s2, 'skipped.json'), 'utf8'), s2BeforeSkip)

          const after = await call('GET', '/api/state')
          const hash2 = after.json.data.sync.targetHash as string
          assert.notEqual(hash2, hash1)
          const ok = await call('POST', '/api/sync', { token, body: { scope: 'full', targetHash: hash2 } })
          assert.equal(ok.status, 202)
        },
      )

      // Portal restart recovery: detached GitHub sync still holds run.lock + meta while store has a crashed full-run heartbeat.
      const restartLogDir = join(dir, 'restart-logs')
      await saveHeartbeat(s1, {
        lastAttemptAt: '2026-12-10T00:17:00.000Z',
        lastSuccessAt: null,
        result: 'running',
        nothingNew: false,
        steps: [],
        currentStep: 'classify',
      })
      const lockPath = join(restartLogDir, 'run.lock')
      const release = await acquireLock(lockPath)
      try {
        await writeLockMeta(lockPath, { pid: process.pid, scope: 'github', store: s1 })
        // Brand-new panel handler has no in-memory activeSync (simulates Portal restart).
        await withPanel({ storePath: s1, logDir: restartLogDir, readSchedule: async () => null }, async (call) => {
          const st = await call('GET', '/api/state')
          assert.equal(st.status, 200)
          assert.equal(st.json.data.sync.running, true)
          assert.equal(st.json.data.sync.currentStep, 'collect-github')
          assert.equal(st.json.data.sync.interrupted, true)
          assert.equal(st.json.data.sync.stages[0].status, 'running')
          assert.notEqual(st.json.data.sync.stages[2].status, 'running')
        })
      } finally {
        await clearLockMeta(lockPath, process.pid)
        await release()
      }

      // Frozen config snapshot: modifying collectX in config.json immediately after POST /api/sync cannot change the spawned full run.
      const snapStore = await store(join(dir, 'snap-store'))
      const snapPub = join(dir, 'snap-pub')
      const snapCfg = join(dir, 'snap-config.json')
      const snapLogDir = join(dir, 'snap-logs')
      const fakeBin = join(dir, 'fake-bin')
      await mkdir(snapPub, { recursive: true })
      await mkdir(fakeBin, { recursive: true })
      const ghStub = join(fakeBin, 'gh')
      await writeFile(ghStub, '#!/bin/sh\necho "[]"\n')
      await chmod(ghStub, 0o755)
      await writeFile(snapCfg, JSON.stringify({ storePath: snapStore, publicRepoPath: snapPub, schedulePush: false, collectX: false }))
      await withPanel(
        {
          configPath: snapCfg,
          logDir: snapLogDir,
          readSchedule: async () => null,
          runtime: () => ({ env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` } }),
        },
        async (call, token) => {
          const st = await call('GET', '/api/state')
          const started = await call('POST', '/api/sync', {
            token,
            body: { scope: 'full', targetHash: st.json.data.sync.targetHash },
          })
          assert.equal(started.status, 202)
          // Immediately flip collectX to true on disk while the child starts up.
          await writeFile(snapCfg, JSON.stringify({ storePath: snapStore, publicRepoPath: snapPub, schedulePush: false, collectX: true }))
          // Wait until the spawned run finishes writing a terminal heartbeat (check fails cleanly because snapStore isn't a git repo, or collect-x stays skipped).
          const deadline = Date.now() + 8000
          let finalRunning = true
          while (Date.now() < deadline) {
            const poll = await call('GET', '/api/state')
            finalRunning = poll.json.data.sync.running
            if (!finalRunning) break
            await new Promise((r) => setTimeout(r, 80))
          }
          assert.equal(finalRunning, false)
          const hb = await loadHeartbeat(snapStore)
          // Because collectX was frozen as false, collect-x must never fail trying to launch ego-browser.
          const xStep = hb?.steps.find((step) => step.name === 'collect-x')
          assert.ok(!xStep || xStep.status === 'skipped', `expected collect-x skipped or not reached, got ${JSON.stringify(xStep)}`)
          // Frozen config snapshot must be cleaned up (child removes it right after reading).
          const leftover = (await readdir(snapLogDir)).filter((f) => f.startsWith('panel-run-config-'))
          assert.deepEqual(leftover, [])
        },
      )

      // Symlink target binding (OCR-029) and per-store lastQuickError isolation (OCR-033).
      const linkStore = join(dir, 'store-link')
      await symlink(s1, linkStore)
      const symCfg = join(dir, 'sym-config.json')
      await writeFile(symCfg, JSON.stringify({ storePath: linkStore, publicRepoPath: join(dir, 'pub1') }))
      let failA!: (e: Error) => void
      const syncStoresSeen: string[] = []
      await withPanel(
        {
          configPath: symCfg,
          logDir: join(dir, 'sym-logs'),
          readSchedule: async () => null,
          syncRunner: ({ store: runStore }) => {
            syncStoresSeen.push(runStore)
            return new Promise<void>((_res, rej) => {
              failA = rej
            })
          },
        },
        async (call, token) => {
          const stA = await call('GET', '/api/state')
          const hashA = stA.json.data.sync.targetHash as string
          const started = await call('POST', '/api/sync', { token, body: { scope: 'github', targetHash: hashA } })
          assert.equal(started.status, 202)
          assert.deepEqual(syncStoresSeen, [canonicalPath(s1)])

          // Switch symlink from s1 to s2 while s1's sync is still running, then fail s1's sync.
          await rm(linkStore)
          await symlink(s2, linkStore)
          failA(new Error('store-A-only boom'))
          await new Promise((r) => setTimeout(r, 20))

          // s2 must NOT see s1's error; switching symlink back to s1 still surfaces s1's error.
          const stB = await call('GET', '/api/state')
          assert.equal(stB.json.data.sync.error, null)
          assert.notEqual(stB.json.data.sync.overall, 'failed')

          await rm(linkStore)
          await symlink(s1, linkStore)
          const stA2 = await call('GET', '/api/state')
          assert.match(stA2.json.data.sync.error, /store-A-only boom/)
        },
      )

      // isLockHeld prefers the live claim whose PID matches verified sidecar metadata regardless of waiter claims (OCR-034).
      const contentionLogDir = join(dir, 'contention-logs')
      await mkdir(contentionLogDir, { recursive: true })
      const cLock = join(contentionLogDir, 'run.lock')
      // Create a waiter claim with a lexicographically earlier name (pid 10001) and a holder claim (pid 20002) with sidecar meta.
      await writeFile(join(contentionLogDir, 'run.lock.10001.00000000-0000-0000-0000-000000000001'), '')
      await writeFile(join(contentionLogDir, 'run.lock.20002.ffffffff-ffff-ffff-ffff-ffffffffffff'), '')
      await writeLockMeta(cLock, { pid: 20002, scope: 'full', store: s1 })
      const held = await isLockHeld(cLock, { alive: () => true, startedAt: async () => undefined })
      assert.equal(held.held, true)
      assert.equal(held.pid, 20002)
      assert.equal(held.meta?.scope, 'full')
      assert.equal(held.meta?.store, canonicalPath(s1))

      // Regular file where logDir should be: isLockHeld fails with ENOTDIR, yet /api/state still serves items safely.
      const brokenLogDir = join(dir, 'not-a-dir')
      await writeFile(brokenLogDir, 'plain file')
      let spawned = false
      await withPanel(
        {
          storePath: s1,
          logDir: brokenLogDir,
          readSchedule: async () => null,
          syncRunner: async () => {
            spawned = true
          },
        },
        async (call, token) => {
          const st = await call('GET', '/api/state')
          assert.equal(st.status, 200)
          assert.equal(st.json.status, 'ok')
          assert.equal(st.json.data.items.length, 3)
          assert.equal(st.json.data.sync.canSyncGithub, false)
          assert.equal(st.json.data.sync.canSyncFull, false)
          assert.match(st.json.data.sync.error, /run\.lock/)

          const blocked = await call('POST', '/api/sync', {
            token,
            body: { scope: 'github', targetHash: st.json.data.sync.targetHash },
          })
          assert.equal(blocked.status, 500)
          assert.equal(spawned, false)
        },
      )
    })
  })

  it('redacts URL credentials (including IPv6), query strings, fragments and keeps serving items when heartbeat.json is corrupt', async () => {
    assert.equal(
      sanitizeDiagnostic('remote https://alice:secret123@github.com/org/repo.git?access_token=abc#frag failed with Bearer tok_999999', '/Users/alice'),
      'remote https://<redacted>@github.com/org/repo.git failed with Bearer <redacted>',
    )
    assert.equal(
      sanitizeDiagnostic('redirect https://api.example.com/oauth?code=secret_123&state=xyz#token=999', '/Users/alice'),
      'redirect https://api.example.com/oauth',
    )
    assert.equal(
      sanitizeDiagnostic('proxy https://alice:pw123@[2001:db8::1]:8080/hook?token=secret_q#frag_sec [err]', '/Users/alice'),
      'proxy https://<redacted>@[2001:db8::1]:8080/hook [err]',
    )
    assert.equal(
      sanitizeDiagnostic('[see https://u:p@[::1]/api?k=secret#f]', '/Users/alice'),
      '[see https://<redacted>@[::1]/api]',
    )
    assert.equal(
      sanitizeDiagnostic('(err https://user:p)w@example.com/api?k=1)secret#a)frag)', '/Users/alice'),
      '(err https://<redacted>@example.com/api)',
    )
    assert.equal(
      sanitizeDiagnostic('https://user:p)w@[2001:db8::1]:8080/hook?x=(secret)&y=1)2#f)z tail', '/Users/alice'),
      'https://<redacted>@[2001:db8::1]:8080/hook tail',
    )
    await withDir(async (dir) => {
      const s = await store(dir)
      const logDir = join(dir, 'logs')
      await writeFile(join(s, 'heartbeat.json'), '{ broken json')
      await withPanel({ storePath: s, logDir, readSchedule: async () => null }, async (call) => {
        const st = await call('GET', '/api/state')
        assert.equal(st.status, 200)
        assert.equal(st.json.status, 'ok')
        assert.equal(st.json.data.items.length, 3)
        assert.equal(st.json.data.sync.overall, 'failed')
        assert.match(st.json.data.sync.error, /heartbeat\.json/)
      })

      // Malformed nested step fields (object error/detail) must not crash /api/state.
      await writeFile(
        join(s, 'heartbeat.json'),
        JSON.stringify({
          schemaVersion: 1,
          lastAttemptAt: '2026-12-10T00:10:00.000Z',
          lastSuccessAt: null,
          result: 'failed',
          nothingNew: false,
          steps: [{ name: 'collect-github', status: 'failed', ms: 1, error: { nested: true } }],
        }),
      )
      await withPanel({ storePath: s, logDir, readSchedule: async () => null }, async (call) => {
        const st = await call('GET', '/api/state')
        assert.equal(st.status, 200)
        assert.equal(st.json.status, 'ok')
        assert.equal(st.json.data.items.length, 3)
        assert.equal(st.json.data.sync.overall, 'failed')
        assert.match(st.json.data.sync.error, /unexpected format/)
      })

      await saveHeartbeat(s, {
        lastAttemptAt: '2026-12-10T00:10:00.000Z',
        lastSuccessAt: '2026-12-10T00:10:00.000Z',
        result: 'success',
        nothingNew: false,
        steps: [
          { name: 'collect-github', status: 'ok', ms: 100, detail: '2 stars, 0 new, 0 updated' },
        ],
        quickSync: { scope: 'github', at: '2026-12-10T01:00:00.000Z', status: 'failed', error: 'https://u:pw@[2001:db8::1]:8443/a/b?token=leaked#frag' },
      })
      // Fresh panel handler (simulates Portal restart): persisted quickSync failure still flags partial issue and strips IPv6 credentials/query/fragment.
      await withPanel({ storePath: s, logDir, readSchedule: async () => null }, async (call) => {
        const st = await call('GET', '/api/state')
        assert.equal(st.json.data.sync.overall, 'partial')
        assert.equal(st.json.data.sync.lastSuccessAt, '2026-12-10T00:10:00.000Z')
        assert.ok(!st.text.includes('u:pw'), 'credentials must never appear in /api/state')
        assert.ok(!st.text.includes('leaked'), 'query params must never appear in /api/state')
        assert.ok(!st.text.includes('#frag'), 'fragments must never appear in /api/state')
        assert.match(st.json.data.sync.stages[0].error, /<redacted>@\[2001:db8::1\]:8443\/a\/b/)
      })
    })
  })

  it('invalidates ETag when an empty store is removed or when 26h staleness flips', async () => {
    await withDir(async (dir) => {
      const emptyStore = join(dir, 'empty-store')
      const logDir = join(dir, 'logs')
      await mkdir(emptyStore, { recursive: true })
      let clock = new Date('2026-12-10T00:10:00.000Z')
      await withPanel({ storePath: emptyStore, logDir, readSchedule: async () => null, now: () => clock }, async (call) => {
        const first = await call('GET', '/api/state')
        assert.equal(first.status, 200)
        const etag = String(first.headers.etag ?? '')
        assert.ok(etag)
        await rm(emptyStore, { recursive: true, force: true })
        const gone = await call('GET', '/api/state', { ifNoneMatch: etag })
        assert.equal(gone.status, 200)
        assert.equal(gone.json.status, 'error')
      })

      const s = await store(dir)
      await saveHeartbeat(s, {
        lastAttemptAt: '2026-12-10T00:00:00.000Z',
        lastSuccessAt: '2026-12-10T00:00:00.000Z',
        result: 'success',
        nothingNew: true,
        steps: [],
        stepSuccessAt: { 'collect-github': '2026-12-10T00:00:00.000Z' },
      })
      clock = new Date('2026-12-10T10:00:00.000Z')
      await withPanel({ storePath: s, logDir, readSchedule: async () => null, now: () => clock }, async (call) => {
        const fresh = await call('GET', '/api/state')
        assert.equal(fresh.json.data.sync.overall, 'ok')
        const etag = String(fresh.headers.etag ?? '')
        clock = new Date('2026-12-11T03:00:00.000Z') // > 26h later
        const stale = await call('GET', '/api/state', { ifNoneMatch: etag })
        assert.equal(stale.status, 200)
        assert.equal(stale.json.data.sync.overall, 'stale')
      })
    })
  })
})
