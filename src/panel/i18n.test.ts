// Every page string has Chinese, and no Chinese entry is left over; client.js filters, sorts and renders safely.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
// @ts-expect-error client.js is the Panel's plain browser script and ships no type declarations
import { categoryCounts, contextMenuHtml, effectiveSyncOverall, formChange, formatRelativeTime, getRelated, inspectorHtml, makeT, matches, NONE, normalizeItem, rowHtml, safeUrl, sortItems, syncButtonSummary, syncPopoverHtml } from './client.js'
import { ZH } from './i18n.ts'
import { buildSyncStatus, parseHeartbeatSafe } from './view.ts'
import { seedStepSuccessAt } from '../run/heartbeat.ts'

const read = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')

describe('i18n', () => {
  it('has a Chinese entry for every t() string in client.js, page.ts and the README, and every entry is used', () => {
    const client = read('./client.js')
    const page = read('./page.ts')
    const readme = read('../publish/projection.ts')
    const used = new Set([client, page, readme].flatMap((src) => [...src.matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]!)))
    const missing = [...used].filter((s) => !(s in ZH))
    assert.deepEqual(missing, [], 'add these to ZH in src/panel/i18n.ts')
    const unused = Object.keys(ZH).filter((k) => !used.has(k) && !page.includes(`'${k}'`))
    assert.deepEqual(unused, [], 'remove these from ZH in src/panel/i18n.ts, or use them')
  })
})

describe('client filters', () => {
  const item = (key: string, over: Record<string, unknown> = {}) =>
    normalizeItem({
      key,
      source: 'github',
      title: key,
      summary: '',
      description: null,
      category: 'A',
      tags: [] as string[],
      topics: [] as string[],
      language: null,
      addedAt: '2026-01-01',
      ...over,
    })

  it('filters by source, category (including not classified), language, tag, status and words/topics', () => {
    const items = [
      item('acme/alpha', { tags: ['rust'], language: 'Rust', topics: ['cli-tool'], archived: true }),
      item('b', { source: 'x', category: null, summary: 'Agent skill notes' }),
    ]
    const f = { source: 'all', category: null, lang: 'all', status: null, tag: null, q: '' }
    assert.deepEqual(items.filter((i) => matches(i, { ...f, source: 'x' })).map((i) => i.key), ['b'])
    assert.deepEqual(items.filter((i) => matches(i, { ...f, category: NONE })).map((i) => i.key), ['b'])
    assert.deepEqual(items.filter((i) => matches(i, { ...f, lang: 'Rust' })).map((i) => i.key), ['acme/alpha'])
    assert.deepEqual(items.filter((i) => matches(i, { ...f, tag: 'rust' })).map((i) => i.key), ['acme/alpha'])
    assert.deepEqual(items.filter((i) => matches(i, { ...f, status: 'archived' })).map((i) => i.key), ['acme/alpha'])
    assert.deepEqual(items.filter((i) => matches(i, { ...f, q: 'skill agent' })).map((i) => i.key), ['b'])
    assert.deepEqual(items.filter((i) => matches(i, { ...f, q: 'cli-tool' })).map((i) => i.key), ['acme/alpha'])
    assert.equal(items[0]!.owner, 'acme')
    assert.equal(items[0]!.repo, 'alpha')
  })

  it('sorts by recently added, by stars, or by name, and lists Categories in table order', () => {
    const items = [
      item('old', { stars: 900, addedAt: '2025-01-01' }),
      item('new', { stars: 5, addedAt: '2026-05-01' }),
      item('x', { addedAt: '2026-06-01' }),
    ]
    assert.deepEqual(sortItems(items, 'recent').map((i: { key: string }) => i.key), ['x', 'new', 'old'])
    assert.deepEqual(sortItems(items, 'stars').map((i: { key: string }) => i.key), ['old', 'new', 'x'])
    assert.deepEqual(sortItems(items, 'name').map((i: { key: string }) => i.key), ['new', 'old', 'x'])
    const cats = categoryCounts(
      [item('1', { category: 'B' }), item('2', { category: 'A' }), item('3', { category: null }), item('4', { category: 'Z' })],
      ['A', 'B'],
    )
    assert.deepEqual(cats, [['A', 1], ['B', 1], ['Z', 1], [NONE, 1]])
  })

  it('filters to Items that need review only when asked', () => {
    const items = [item('a', { needsReview: true }), item('b', { needsReview: false })]
    const f = { source: 'all', category: null, tag: null, q: '' }
    assert.deepEqual(items.filter((i) => matches(i, f)).map((i) => i.key), ['a', 'b'])
    assert.deepEqual(items.filter((i) => matches(i, { ...f, status: 'review' })).map((i) => i.key), ['a'])
  })

  it('links an inspector only to its GitHub repository or X post; any other url is plain text', () => {
    assert.equal(safeUrl('https://github.com/acme/alpha'), 'https://github.com/acme/alpha')
    assert.equal(safeUrl('https://x.com/dev/status/21'), 'https://x.com/dev/status/21')
    assert.equal(safeUrl('https://twitter.com/dev/status/21'), 'https://twitter.com/dev/status/21')
    for (const bad of [
      'http://github.com/a/b',
      'https://github.com.evil.dev/a',
      'https://evil.dev/?u=https://github.com/',
      'javascript:alert(1)',
      'https://user@github.com/a',
      'https://github.com:8443/a/b',
      '',
      null,
    ]) {
      assert.equal(safeUrl(bad), null, String(bad))
    }
    const ctx = { t: makeT({}), mode: 'site', editable: false, tag: null, categories: ['A'], related: [] }
    const linked = inspectorHtml(item('acme/alpha', { url: 'https://github.com/acme/alpha' }), ctx)
    assert.match(linked, /<a href="https:\/\/github\.com\/acme\/alpha" target="_blank" rel="noopener noreferrer"/)
    const plain = inspectorHtml(item('acme/beta', { url: 'https://evil.dev/acme/beta' }), ctx)
    assert.ok(!plain.includes('<a '), plain)
    assert.ok(!plain.includes('evil.dev'), plain)
    const linkedRow = rowHtml(item('acme/alpha', { url: 'https://github.com/acme/alpha' }), { t: makeT({}), mode: 'site', selectedKey: null })
    assert.match(linkedRow, /<a href="https:\/\/github\.com\/acme\/alpha" target="_blank" rel="noopener noreferrer"/)
    assert.match(linkedRow, /class="lt-btn lt-btn-sm" href="https:\/\/github\.com\/acme\/alpha"/)
    const xRow = rowHtml(item('@dev', { source: 'x', url: 'https://x.com/dev/status/1', addedAt: '2026-11-28T00:00:00Z' }), { t: makeT({}), mode: 'site', selectedKey: null })
    assert.match(xRow, /<span>2026-11-28<\/span>/)
    assert.ok(!xRow.includes('<span class="lt-badge">X</span>'))
    const plainRow = rowHtml(item('acme/beta', { url: 'https://evil.dev/acme/beta' }), { t: makeT({}), mode: 'site', selectedKey: null })
    assert.ok(!plainRow.includes('<a '), plainRow)
    assert.ok(!plainRow.includes('evil.dev'), plainRow)
    const menuOk = contextMenuHtml(item('acme/alpha', { url: 'https://github.com/acme/alpha' }), { t: makeT({}), editable: true })
    assert.match(menuOk, /role="menuitem" href="https:\/\/github\.com\/acme\/alpha"/)
    assert.match(menuOk, /data-clone="https:\/\/github\.com\/acme\/alpha"/)
    assert.match(menuOk, /data-edit="acme\/alpha"/)
    const menuBad = contextMenuHtml(item('acme/beta', { url: 'https://evil.dev/acme/beta' }), { t: makeT({}), editable: false })
    assert.equal(menuBad, '')
  })

  it('shows saved X post text and Edit in the Panel only, and keeps Panel free of external avatar img or inline onerror', () => {
    const post = item('@dev', { source: 'x', url: 'https://x.com/dev/status/1', text: 'the full post', tags: ['a', 'b', 'c'] })
    const repo = item('acme/alpha', { url: 'https://github.com/acme/alpha', topics: ['agent'] })
    const panelInsp = inspectorHtml(post, { t: makeT({}), mode: 'panel', editable: true, tag: null, categories: ['A'], related: [] })
    const siteInsp = inspectorHtml(post, { t: makeT({}), mode: 'site', editable: false, tag: null, categories: ['A'], related: [] })
    assert.match(panelInsp, /<p class="sw-fulltext">the full post<\/p>/)
    assert.match(panelInsp, /data-edit="@dev"/)
    assert.ok(!siteInsp.includes('the full post'))
    assert.ok(!siteInsp.includes('data-edit='))

    const panelRow = rowHtml(repo, { t: makeT({}), mode: 'panel', selectedKey: null })
    const siteRow = rowHtml(repo, { t: makeT({}), mode: 'site', selectedKey: null })
    assert.ok(!panelRow.includes('<img '))
    assert.match(siteRow, /https:\/\/github\.com\/acme\.png\?size=80/)
    assert.ok(!siteRow.includes('onerror='))
  })

  it('computes related items by shared tags, category and language', () => {
    const target = item('acme/a', { category: 'Tools', tags: ['cli', 'rust'], language: 'Rust' })
    const match1 = item('acme/b', { category: 'Tools', tags: ['cli'], language: 'Rust', stars: 50 })
    const match2 = item('acme/c', { category: 'Other', tags: ['cli'], language: 'Go', stars: 200 })
    const unrelated = item('acme/d', { category: 'Other', tags: ['web'], language: 'TypeScript' })
    const rel = getRelated([target, match1, match2, unrelated], target, 4)
    assert.deepEqual(rel.map((x: { key: string }) => x.key), ['acme/b', 'acme/c'])
  })

  it('sends only the fields the edit form changed', () => {
    const it0 = item('a', { tags: ['rust', 'cli'], summary: 'S', visibility: 'private' })
    assert.deepEqual(formChange(it0, { category: 'A', tags: 'rust, cli', summary: 'S', visibility: 'private' }), {})
    assert.deepEqual(formChange(it0, { category: 'B', tags: 'rust，web', summary: ' T ', visibility: 'public' }), {
      category: 'B',
      tags: ['rust', 'web'],
      summary: 'T',
      visibility: 'public',
    })
  })
})

describe('sync freshness summary and popover', () => {
  const now = new Date('2026-12-10T04:00:00.000Z')

  it('distinguishes partial failure, stale, running, and crashed-running (no live lock)', () => {
    const partial = buildSyncStatus({
      heartbeat: {
        schemaVersion: 1,
        lastAttemptAt: '2026-12-10T00:20:00.000Z',
        lastSuccessAt: '2026-11-28T00:19:00.000Z',
        result: 'failed',
        nothingNew: false,
        steps: [
          { name: 'collect-github', status: 'ok', ms: 1000, detail: '435 stars, 2 new' },
          { name: 'collect-x', status: 'failed', ms: 5000, error: 'X timeout <script>' },
          { name: 'classify', status: 'ok', ms: 2000, detail: '25 classified' },
          { name: 'site', status: 'failed', ms: 0, error: 'ENOENT css' },
        ],
      },
      pendingClassification: 134,
      context: { running: false, canSyncGithub: true, canSyncFull: true, schedule: { installed: true, loaded: true, time: '08:17' }, now },
    })
    assert.equal(partial.overall, 'partial')
    assert.equal(partial.stages[0]!.status, 'ok')
    assert.equal(partial.stages[0]!.lastOkAt, '2026-12-10T00:20:00.000Z')
    assert.equal(partial.stages[1]!.status, 'failed')
    assert.equal(partial.stages[3]!.status, 'failed')
    assert.match(partial.stages[3]!.error!, /^site: ENOENT css$/)

    const stale = buildSyncStatus({
      heartbeat: {
        schemaVersion: 1,
        lastAttemptAt: '2026-12-08T00:17:00.000Z',
        lastSuccessAt: '2026-12-08T00:17:00.000Z',
        result: 'success',
        nothingNew: true,
        steps: [],
      },
      pendingClassification: 0,
      context: { running: false, now },
    })
    assert.equal(stale.overall, 'stale')

    const crashed = buildSyncStatus({
      heartbeat: {
        schemaVersion: 1,
        lastAttemptAt: '2026-12-10T00:17:00.000Z',
        lastSuccessAt: null,
        result: 'running',
        nothingNew: false,
        steps: [],
        currentStep: 'collect-x',
      },
      pendingClassification: 0,
      context: { running: false, now },
    })
    assert.equal(crashed.overall, 'failed')
    assert.equal(crashed.interrupted, true)
    assert.equal(crashed.running, false)

    const tZh = makeT(ZH)
    const btn = syncButtonSummary(partial, { t: tZh, locale: 'zh-CN', offline: false, submitting: false, nowMs: now.getTime() })
    assert.equal(btn.tone, 'warn')
    assert.match(btn.label, /^部分异常/)
    assert.equal(formatRelativeTime('2026-12-10T03:59:50.000Z', 'zh-CN', tZh, now.getTime()), '刚刚')

    const html = syncPopoverHtml(partial, { t: tZh, locale: 'zh-CN', editable: true, offline: false, submitting: false, pendingUpdate: false, nowMs: now.getTime() })
    assert.ok(!html.includes('<script>'), 'errors must be escaped')
    assert.match(html, /data-sync-scope="github"/)
    assert.match(html, /data-sync-scope="full"/)
    assert.match(html, /134 条待分类/)

    const roHtml = syncPopoverHtml(partial, { t: tZh, locale: 'zh-CN', editable: false, offline: false, submitting: false, pendingUpdate: false, nowMs: now.getTime() })
    assert.ok(!roHtml.includes('data-sync-scope='))

    // Client clock flips an "ok" snapshot to "stale" after 26h even on 304 responses.
    assert.equal(
      effectiveSyncOverall({ overall: 'ok', running: false, lastSuccessAt: '2026-12-08T00:00:00.000Z' }, now.getTime()),
      'stale',
    )

    // Modern heartbeats with stepSuccessAt never fabricate a success time for a step that never succeeded (e.g. disabled X).
    const disabledX = buildSyncStatus({
      heartbeat: {
        schemaVersion: 1,
        lastAttemptAt: '2026-12-10T00:20:00.000Z',
        lastSuccessAt: '2026-12-09T00:20:00.000Z',
        result: 'failed',
        nothingNew: false,
        steps: [
          { name: 'collect-github', status: 'ok', ms: 100 },
          { name: 'collect-x', status: 'failed', ms: 100, error: 'logged out' },
        ],
        stepSuccessAt: { 'collect-github': '2026-12-10T00:17:00.000Z' },
      },
      pendingClassification: 0,
      context: { running: false, now },
    })
    assert.equal(disabledX.stages[1]!.lastOkAt, null)

    // Quick-sync-only store recovers from failed to ok when retry succeeds.
    const quickOk = buildSyncStatus({
      heartbeat: {
        schemaVersion: 1,
        lastAttemptAt: '',
        lastSuccessAt: null,
        result: 'success',
        nothingNew: false,
        steps: [],
        stepSuccessAt: { 'collect-github': '2026-12-10T03:00:00.000Z' },
        quickSync: { scope: 'github', at: '2026-12-10T03:00:00.000Z', status: 'ok', detail: '10 stars, 1 new, 0 updated' },
      },
      pendingClassification: 0,
      context: { running: false, now },
    })
    assert.equal(quickOk.overall, 'ok')
    assert.equal(quickOk.stages[0]!.status, 'ok')

    // Modern stepSuccessAt timestamps are never overwritten by a later lastAttemptAt.
    const seeded = seedStepSuccessAt({
      schemaVersion: 1,
      lastAttemptAt: '2026-12-10T01:00:00.000Z',
      lastSuccessAt: '2026-12-10T01:00:00.000Z',
      result: 'success',
      nothingNew: false,
      steps: [
        { name: 'collect-github', status: 'ok', ms: 100 },
        { name: 'collect-x', status: 'ok', ms: 100 },
      ],
      stepSuccessAt: { 'collect-github': '2026-12-10T00:05:00.000Z' },
    })
    assert.equal(seeded['collect-github'], '2026-12-10T00:05:00.000Z')
    assert.equal(seeded['collect-x'], '2026-12-10T01:00:00.000Z')

    // Malformed heartbeat entries never throw in seedStepSuccessAt and invalid ISO strings fail parseHeartbeatSafe.
    assert.deepEqual(
      seedStepSuccessAt({ lastAttemptAt: '2026-12-10T01:00:00.000Z', steps: [null, 42, { name: 'collect-github', status: 'ok' }] }),
      { 'collect-github': '2026-12-10T01:00:00.000Z' },
    )
    assert.equal(
      parseHeartbeatSafe({
        schemaVersion: 1,
        lastAttemptAt: 'not-a-date',
        lastSuccessAt: null,
        result: 'failed',
        nothingNew: false,
        steps: [],
      }),
      undefined,
    )
    assert.equal(
      parseHeartbeatSafe({
        schemaVersion: 1,
        lastAttemptAt: '2026-12-10T01:00:00.000Z',
        lastSuccessAt: 'bad-date',
        result: 'success',
        nothingNew: false,
        steps: [],
      }),
      undefined,
    )
    assert.equal(
      parseHeartbeatSafe({
        schemaVersion: 1,
        lastAttemptAt: '',
        lastSuccessAt: null,
        result: 'success',
        nothingNew: false,
        steps: [],
        quickSync: { scope: 'github', at: 'invalid', status: 'ok' },
      }),
      undefined,
    )

    // GitHub quick sync started over a crashed-running full run shows collect-github without clearing interrupted.
    const quickOverCrashed = buildSyncStatus({
      heartbeat: {
        schemaVersion: 1,
        lastAttemptAt: '2026-12-10T00:17:00.000Z',
        lastSuccessAt: null,
        result: 'running',
        nothingNew: false,
        steps: [],
        currentStep: 'classify',
      },
      pendingClassification: 0,
      context: { running: true, activeScope: 'github', currentStep: 'collect-github', now },
    })
    assert.equal(quickOverCrashed.running, true)
    assert.equal(quickOverCrashed.currentStep, 'collect-github')
    assert.equal(quickOverCrashed.interrupted, true)
    assert.equal(quickOverCrashed.stages[0]!.status, 'running')
    assert.notEqual(quickOverCrashed.stages[2]!.status, 'running')

    // Publish stage keeps its own publish-complete timestamp even when collect-x failed in that same run.
    const publishOkWithXFail = buildSyncStatus({
      heartbeat: {
        schemaVersion: 1,
        lastAttemptAt: '2026-12-10T00:25:00.000Z',
        lastSuccessAt: '2026-11-28T00:19:00.000Z',
        result: 'failed',
        nothingNew: false,
        steps: [
          { name: 'collect-github', status: 'ok', ms: 100 },
          { name: 'collect-x', status: 'failed', ms: 100, error: 'timed out' },
          { name: 'publish', status: 'ok', ms: 50 },
          { name: 'site', status: 'ok', ms: 50 },
        ],
        stepSuccessAt: {
          'collect-github': '2026-12-10T00:17:00.000Z',
          publish: '2026-12-10T00:22:00.000Z',
          site: '2026-12-10T00:23:00.000Z',
          'publish-complete': '2026-12-10T00:25:00.000Z',
        },
      },
      pendingClassification: 0,
      context: { running: false, now },
    })
    assert.equal(publishOkWithXFail.stages[3]!.status, 'ok')
    assert.equal(publishOkWithXFail.stages[3]!.lastOkAt, '2026-12-10T00:25:00.000Z')

    // Year-only and rolled-over dates are rejected; timezone-offset ISO timestamps compare chronologically, not lexicographically.
    assert.equal(
      parseHeartbeatSafe({
        schemaVersion: 1,
        lastAttemptAt: '2026',
        lastSuccessAt: null,
        result: 'failed',
        nothingNew: false,
        steps: [],
      }),
      undefined,
    )
    assert.equal(
      parseHeartbeatSafe({
        schemaVersion: 1,
        lastAttemptAt: '2026-02-31T00:00:00Z',
        lastSuccessAt: null,
        result: 'failed',
        nothingNew: false,
        steps: [],
      }),
      undefined,
    )
    const tzCompared = buildSyncStatus({
      heartbeat: parseHeartbeatSafe({
        schemaVersion: 1,
        // 10:00+08:00 == 02:00Z, which is ONE HOUR EARLIER than quickSync at 03:00Z despite sorting higher lexicographically.
        lastAttemptAt: '2026-12-10T10:00:00+08:00',
        lastSuccessAt: '2026-12-10T10:00:00+08:00',
        result: 'failed',
        nothingNew: false,
        steps: [{ name: 'collect-github', status: 'failed', ms: 100, error: 'rate limit' }],
        quickSync: { scope: 'github', at: '2026-12-10T03:00:00.000Z', status: 'ok', detail: '2 stars, 1 new, 0 updated' },
      })!,
      pendingClassification: 0,
      context: { running: false, now },
    })
    assert.equal(tzCompared.stages[0]!.status, 'ok')
    assert.equal(tzCompared.stages[0]!.lastOkAt, '2026-12-10T03:00:00.000Z')
    assert.equal(tzCompared.lastAttemptAt, '2026-12-10T03:00:00.000Z')

    // First failed GitHub quick sync on a CLI-collected store (no full run yet) preserves existing GitHub & X mtime history.
    const firstQuickFail = buildSyncStatus({
      heartbeat: {
        schemaVersion: 1,
        lastAttemptAt: '',
        lastSuccessAt: null,
        result: 'failed',
        nothingNew: false,
        steps: [],
        quickSync: { scope: 'github', at: '2026-12-10T03:30:00.000Z', status: 'failed', error: 'gh error' },
      },
      pendingClassification: 0,
      githubMtime: '2026-12-09T12:00:00.000Z',
      xMtime: '2026-12-09T11:00:00.000Z',
      context: { running: false, now },
    })
    assert.equal(firstQuickFail.overall, 'partial')
    assert.equal(firstQuickFail.stages[0]!.status, 'failed')
    assert.equal(firstQuickFail.stages[0]!.lastOkAt, '2026-12-09T12:00:00.000Z')
    assert.equal(firstQuickFail.stages[1]!.status, 'ok')
    assert.equal(firstQuickFail.stages[1]!.lastOkAt, '2026-12-09T11:00:00.000Z')

    // First full run failing at check keeps prior CLI collection file mtimes while showing stages as skipped (OCR-036).
    const firstCheckFail = buildSyncStatus({
      heartbeat: {
        schemaVersion: 1,
        lastAttemptAt: '2026-12-10T03:40:00.000Z',
        lastSuccessAt: null,
        result: 'failed',
        nothingNew: false,
        steps: [
          { name: 'check', status: 'failed', ms: 5, error: 'broken config' },
          { name: 'collect-github', status: 'skipped', ms: 0 },
          { name: 'collect-x', status: 'skipped', ms: 0 },
        ],
        stepSuccessAt: {},
      },
      pendingClassification: 0,
      githubMtime: '2026-12-09T12:00:00.000Z',
      xMtime: '2026-12-09T11:00:00.000Z',
      context: { running: false, now },
    })
    assert.equal(firstCheckFail.stages[0]!.status, 'skipped')
    assert.equal(firstCheckFail.stages[0]!.lastOkAt, '2026-12-09T12:00:00.000Z')
    assert.equal(firstCheckFail.stages[1]!.status, 'skipped')
    assert.equal(firstCheckFail.stages[1]!.lastOkAt, '2026-12-09T11:00:00.000Z')

    // Publish succeeded at T1, timed out at T2 (lastSuccessAt=T2, publish-complete=T1), then failed at check at T3: publish lastOkAt stays T1 (OCR-031).
    const afterTimeoutThenCheckFail = buildSyncStatus({
      heartbeat: {
        schemaVersion: 1,
        lastAttemptAt: '2026-12-10T03:50:00.000Z',
        lastSuccessAt: '2026-12-10T02:00:00.000Z',
        result: 'failed',
        nothingNew: false,
        steps: [{ name: 'check', status: 'failed', ms: 5, error: 'bad json' }],
        stepSuccessAt: { 'publish-complete': '2026-12-09T01:00:00.000Z' },
      },
      pendingClassification: 0,
      context: { running: false, now },
    })
    assert.equal(afterTimeoutThenCheckFail.stages[3]!.lastOkAt, '2026-12-09T01:00:00.000Z')

    // First-ever run interrupted during wait-merge must NOT invent publish-complete in seedStepSuccessAt or publishStage (OCR-031).
    const crashedWaitMergeHb = {
      schemaVersion: 1,
      lastAttemptAt: '2026-12-10T03:55:00.000Z',
      lastSuccessAt: null,
      result: 'running' as const,
      nothingNew: false,
      currentStep: 'wait-merge',
      steps: [
        { name: 'publish', status: 'ok' as const, ms: 50 },
        { name: 'site', status: 'ok' as const, ms: 50 },
        { name: 'pr', status: 'ok' as const, ms: 50 },
      ],
    }
    assert.equal(seedStepSuccessAt(crashedWaitMergeHb)['publish-complete'], undefined)
    const crashedWaitView = buildSyncStatus({ heartbeat: crashedWaitMergeHb, pendingClassification: 0, context: { running: false, now } })
    assert.equal(crashedWaitView.stages[3]!.lastOkAt, null)
  })
})
