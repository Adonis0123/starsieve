// Every page string has Chinese, and no Chinese entry is left over; client.js filters, sorts and renders safely.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
// @ts-expect-error client.js is the Panel's plain browser script and ships no type declarations
import { categoryCounts, contextMenuHtml, formChange, getRelated, inspectorHtml, makeT, matches, NONE, normalizeItem, rowHtml, safeUrl, sortItems } from './client.js'
import { ZH } from './i18n.ts'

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
