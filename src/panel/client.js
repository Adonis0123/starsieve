// Browser module shared by the Portal Panel and the public site; page.ts inlines this file as one module script,
// so the pure functions tested in Node are the exact ones that run in the browser.
// Boot data comes from <script type="application/json" id="starsieve-boot">:
//   { mode: "panel" | "site", lang: "en" | "zh" | "auto", dict, dicts?, base, token, data? }
// Panel fetches data from `${base}/api/state` and writes through `${base}/api/override` and `/api/unskip`.
// Site renders inline public data read-only. Styling uses shared /_shared/local-tools.css (.lt-*) controls;
// every string is escaped and every link passes safeUrl().

export const NONE = 'starsieve:not-classified'
export const STALE_AFTER_MS = 26 * 60 * 60 * 1000

const LANG_COLORS = {
  TypeScript: '#3178C6',
  JavaScript: '#F1E05A',
  Python: '#3572A5',
  Rust: '#DEA584',
  Go: '#00ADD8',
  Swift: '#F05138',
  HTML: '#E34C26',
  CSS: '#663399',
  Shell: '#89E051',
  Vue: '#41B883',
  'C#': '#178600',
  'C++': '#F34B7D',
  C: '#555555',
  Java: '#B07219',
  Kotlin: '#A97BFF',
  Ruby: '#701516',
  PHP: '#4F5D95',
  Zig: '#EC915C',
  Elixir: '#6E4A7E',
  GLSL: '#5686A5',
  Markdown: '#083FA1',
  'Jupyter Notebook': '#DA5B0B',
  Haxe: '#DF7900',
}

const X_MARK =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>'

const COPY_MARK =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>'

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

/** English is the key; `dict` holds the Chinese. `{name}` placeholders are filled from `vars`. */
export function makeT(dict) {
  return (s, vars) => {
    let out = (dict && dict[s]) || s
    if (vars) for (const [k, v] of Object.entries(vars)) out = out.split(`{${k}}`).join(String(v))
    return out
  }
}

/** Where an Item may link: its GitHub repository or its post on X. Anything else is shown as plain text. */
const LINK_HOSTS = new Set(['github.com', 'x.com', 'twitter.com'])

/** The Item's url when it is an https link to github.com, x.com or twitter.com; otherwise null (rendered without a link). */
export function safeUrl(url) {
  let u
  try {
    u = new URL(String(url ?? ''))
  } catch {
    return null
  }
  // `host` keeps the port, so https://github.com:8443/ is refused too.
  if (u.protocol !== 'https:' || !LINK_HOSTS.has(u.host) || u.username || u.password) return null
  return u.href
}

export function compact(n) {
  if (typeof n !== 'number') return ''
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '')}M`
  if (n >= 1e5) return `${(n / 1e3).toFixed(0)}k`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}k`
  return String(n)
}

export const formatStars = compact

export function normalizeItem(raw) {
  const isGithub = raw.source === 'github' || (!raw.source && 'id' in raw)
  const title = raw.title || (isGithub ? raw.name || '' : raw.author ? `@${raw.author}` : '')
  const hasSlash = isGithub && title.includes('/')
  const owner = hasSlash ? title.split('/')[0] : (raw.author || '')
  const repo = hasSlash ? title.split('/').slice(1).join('/') : title
  const stars = isGithub
    ? (typeof raw.stars === 'number' ? raw.stars : typeof raw.stargazers === 'number' ? raw.stargazers : null)
    : null
  return {
    ...raw,
    key: raw.key || raw.id || raw.url,
    source: isGithub ? 'github' : 'x',
    title,
    owner,
    repo,
    url: raw.url ?? '',
    summary: raw.summary ?? '',
    description: raw.description ?? null,
    category: raw.category === undefined ? null : raw.category,
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    topics: Array.isArray(raw.topics) ? raw.topics : [],
    language: raw.language || null,
    stars,
    archived: Boolean(raw.archived),
    needsReview: Boolean(raw.needsReview),
    addedAt: raw.addedAt || raw.starredAt || raw.postedAt || '',
  }
}

/** The filters: source `all|github|x`, category (NONE = not classified, null = all), status (`review`|`archived`|null),
 * lang (`all`|null|language name), tag, search text. */
export function matches(item, f) {
  if (f.source && f.source !== 'all' && item.source !== f.source) return false
  if (f.category !== null && f.category !== undefined) {
    if (f.category === NONE ? item.category !== null : item.category !== f.category) return false
  }
  if (f.lang && f.lang !== 'all' && item.language !== f.lang) return false
  if (f.status === 'review' && !item.needsReview) return false
  if (f.status === 'archived' && !item.archived) return false
  if (f.tag !== null && f.tag !== undefined && !item.tags.includes(f.tag)) return false
  if (f.q) {
    const hay = [
      item.title,
      item.summary,
      item.description,
      item.category,
      item.text,
      item.language,
      ...(item.tags ?? []),
      ...(item.topics ?? []),
    ]
      .filter(Boolean)
      .join('\n')
      .toLowerCase()
    if (!f.q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w))) return false
  }
  return true
}

/** `recent`: newest saved first. `stars`: most stars first; Items without a star count last, newest first. `name`: A-Z. */
export function sortItems(items, sort) {
  const recent = (a, b) => (a.addedAt < b.addedAt ? 1 : a.addedAt > b.addedAt ? -1 : a.key < b.key ? -1 : 1)
  const list = [...items]
  if (sort === 'stars') {
    return list.sort((a, b) => {
      const sa = typeof a.stars === 'number' ? a.stars : -1
      const sb = typeof b.stars === 'number' ? b.stars : -1
      return sb - sa || recent(a, b)
    })
  }
  if (sort === 'name') {
    return list.sort((a, b) => a.title.localeCompare(b.title) || recent(a, b))
  }
  return list.sort(recent)
}

/** Category counts: the Category Table's order, then Categories only found on Items, then "not classified". */
export function categoryCounts(items, order) {
  const counts = new Map()
  for (const item of items) {
    const key = item.category === null ? NONE : item.category
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const out = []
  for (const name of order) if (counts.has(name)) out.push([name, counts.get(name)])
  const extra = [...counts.keys()].filter((k) => k !== NONE && !order.includes(k)).sort()
  for (const name of extra) out.push([name, counts.get(name)])
  if (counts.has(NONE)) out.push([NONE, counts.get(NONE)])
  return out
}

/** The most used Tags, most first, then by name. */
export function tagCounts(items, limit) {
  const counts = new Map()
  for (const item of items) for (const tag of item.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, limit)
}

/** Top languages by frequency, then by name. */
export function languageCounts(items, limit) {
  const counts = new Map()
  for (const item of items) if (item.language) counts.set(item.language, (counts.get(item.language) ?? 0) + 1)
  const sorted = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  return typeof limit === 'number' ? sorted.slice(0, limit) : sorted
}

/** Related items sharing category, tags, or language (score >= 3). */
export function getRelated(items, target, limit = 4) {
  if (!target) return []
  const tagSet = new Set(target.tags ?? [])
  return items
    .filter((x) => x.key !== target.key)
    .map((x) => {
      let score = target.category !== null && x.category === target.category ? 2 : 0
      for (const tg of x.tags ?? []) if (tagSet.has(tg)) score += 3
      if (target.language && x.language === target.language) score += 1
      return { it: x, score }
    })
    .filter((x) => x.score >= 3)
    .sort((a, b) => b.score - a.score || (b.it.stars ?? -1) - (a.it.stars ?? -1))
    .slice(0, limit)
    .map((x) => x.it)
}

function signalLabel(item, t) {
  if (item.source === 'github') return 'GitHub'
  const names = (item.signals ?? []).map((s) => (s === 'like' ? t('Like') : s === 'bookmark' ? t('Bookmark') : s))
  return names.length ? `X · ${names.join(' · ')}` : 'X'
}

function langDotHtml(language, withTip) {
  const color = LANG_COLORS[language] || 'var(--kit-faint)'
  const tip = withTip ? ` data-tip="${esc(language)}"` : ''
  return `<span class="sw-lang-dot" data-lt-allow-color style="background:${color}"${tip}></span>`
}

function avatarHtml(item, sizeCls, mode) {
  if (item.source === 'x') return `<span class="sw-avatar ${sizeCls}">${X_MARK}</span>`
  const owner = item.owner || (item.title.includes('/') ? item.title.split('/')[0] : item.title)
  const letter = esc((owner || '?')[0].toUpperCase())
  // Panel runs under `img-src 'self' data:` CSP with no external requests, so only site mode loads GitHub avatars.
  if (mode === 'site' && /^[A-Za-z0-9-]+$/.test(owner)) {
    const src = `https://github.com/${encodeURIComponent(owner)}.png?size=80`
    return `<span class="sw-avatar ${sizeCls}"><img src="${src}" alt="" loading="lazy">${letter}</span>`
  }
  return `<span class="sw-avatar ${sizeCls}">${letter}</span>`
}

function statusFlagsHtml(item, ctx) {
  const { t } = ctx
  const panel = ctx.mode === 'panel'
  const out = []
  if (item.category === null) {
    out.push(`<span class="lt-badge is-outline">${esc(t('Not classified'))}</span>`)
  }
  if (item.needsReview) {
    out.push(`<span class="lt-badge is-warn" data-tip="${esc(t('The Classifier was not sure about this one'))}">${esc(t('Needs review'))}</span>`)
  }
  if (panel && item.visibility === 'private' && !item.repoPrivate) {
    out.push(`<span class="lt-badge" data-tip="${esc(t('Never published'))}">${esc(t('Private'))}</span>`)
  }
  if (panel && item.repoPrivate) {
    out.push(`<span class="lt-badge" data-tip="${esc(t('A private repository is never published'))}">${esc(t('Private repository'))}</span>`)
  }
  if (panel && item.locked) {
    out.push(`<span class="lt-badge is-outline" data-tip="${esc(t('Changed by hand; the Classifier never overwrites it'))}">${esc(t('Locked'))}</span>`)
  }
  if (item.archived) {
    out.push(`<span class="lt-badge">${esc(t('Archived'))}</span>`)
  }
  return out.join('')
}

/** One compact row in the middle stream. */
export function rowHtml(item, ctx) {
  const it = normalizeItem(item)
  const { t } = ctx
  const panel = ctx.mode === 'panel'
  const href = safeUrl(it.url)
  const flags = statusFlagsHtml(it, ctx)
  const rightMeta =
    it.source === 'github'
      ? (it.language ? langDotHtml(it.language, true) : '') +
        (typeof it.stars === 'number' ? `<span>★ ${esc(compact(it.stars))}</span>` : '')
      : it.addedAt
        ? `<span>${esc(it.addedAt.slice(0, 10))}</span>`
        : ''
  const rowActions = href
    ? `<span class="sw-row-actions">` +
        `<button class="lt-btn lt-btn-icon" type="button" data-copy="${esc(href)}" data-tip="${esc(t('Copy link'))}" aria-label="${esc(t('Copy link'))}">${COPY_MARK}</button>` +
        `<a class="lt-btn lt-btn-sm" href="${esc(href)}" target="_blank" rel="noopener noreferrer" aria-label="${esc(t('Open {name}', { name: it.title }))}">${esc(t('Open ↗'))}</a>` +
      `</span>`
    : ''
  const titleInner =
    it.source === 'github' && it.owner
      ? `<span class="sw-owner">${esc(it.owner)}/</span>${esc(it.repo)}`
      : esc(it.title)
  const titleHtml = href
    ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${titleInner}<span class="sw-sr-only">${esc(t('(opens in a new tab)'))}</span></a>`
    : titleInner
  const summaryText =
    it.summary ||
    it.description ||
    (panel && it.text ? it.text : '') ||
    (it.source === 'x' && panel ? t('No post text was saved') : t('No summary yet'))
  return (
    `<div class="sw-row${ctx.selectedKey === it.key ? ' is-selected' : ''}" data-select="${esc(it.key)}">` +
      avatarHtml(it, 'sw-avatar-28', ctx.mode) +
      `<div class="sw-row-title-line"><span class="sw-row-title">${titleHtml}</span>${flags}</div>` +
      `<div class="sw-row-right"><span class="sw-row-meta">${rightMeta}</span>${rowActions}</div>` +
      `<div class="sw-row-sum">${esc(summaryText)}</div>` +
    `</div>`
  )
}

/** Right-pane live inspector (and mobile sheet) HTML. */
export function inspectorHtml(item, ctx) {
  const { t } = ctx
  if (!item) return `<div class="sw-empty">${esc(t('Select an item on the left to inspect'))}</div>`
  const it = normalizeItem(item)
  const panel = ctx.mode === 'panel'
  const href = safeUrl(it.url)
  const titleInner =
    it.source === 'github' && it.owner
      ? `<span class="sw-owner">${esc(it.owner)}/</span>${esc(it.repo)}`
      : esc(it.title)
  const titleHtml = href
    ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${titleInner}<span class="sw-sr-only">${esc(t('(opens in a new tab)'))}</span></a>`
    : `<span>${titleInner}</span>`
  const flags = statusFlagsHtml(it, ctx)
  const mdLink = href ? `[${it.title}](${href}) — ${it.summary}` : `${it.title} — ${it.summary}`

  const actions = [
    href ? `<a class="lt-btn lt-btn-sm lt-btn-primary" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(t('Open ↗'))}</a>` : '',
    href ? `<button class="lt-btn lt-btn-sm" type="button" data-copy="${esc(href)}">${esc(t('Copy link'))}</button>` : '',
    it.source === 'github' && href ? `<button class="lt-btn lt-btn-sm" type="button" data-clone="${esc(href)}" data-tip="${esc(t('Copy git clone command'))}">Clone</button>` : '',
    `<button class="lt-btn lt-btn-sm" type="button" data-copy="${esc(mdLink)}" data-tip="${esc(t('Copy Markdown link'))}">MD</button>`,
    ctx.editable
      ? `<button class="lt-btn lt-btn-sm" type="button" data-edit="${esc(it.key)}" aria-label="${esc(t('Edit {name}', { name: it.title }))}">${esc(t('Edit'))}</button>`
      : '',
  ].filter(Boolean)

  const summaryBody = it.summary || (it.source === 'x' && panel && !it.text ? t('No post text was saved') : t('No summary yet'))
  // Panel only: saved post text for an X Item; the public site never has or renders it.
  const fullTextHtml = panel && it.text
    ? `<div class="sw-card"><div class="sw-label">${esc(t('Saved post text'))}</div><p class="sw-fulltext">${esc(it.text)}</p></div>`
    : ''

  const tagsHtml = it.tags.length
    ? `<div class="sw-card"><div class="sw-label">${esc(t('Tags'))}</div><div class="sw-chip-row">${it.tags
        .map((tg) => `<button class="lt-chip lt-chip-sm" type="button" data-tag="${esc(tg)}" aria-pressed="${ctx.tag === tg ? 'true' : 'false'}">${esc(tg)}</button>`)
        .join('')}</div></div>`
    : ''

  const topicsHtml = it.topics.length
    ? `<div class="sw-card"><div class="sw-label">Topics</div><div class="sw-chip-row">${it.topics
        .slice(0, 16)
        .map((tp) => `<button class="lt-chip lt-chip-sm" type="button" data-topic="${esc(tp)}">${esc(tp)}</button>`)
        .join('')}</div></div>`
    : ''

  const related = ctx.related ?? []
  const relHtml = related.length
    ? `<div class="sw-card"><div class="sw-label">${esc(t('Related'))}</div>${related
        .map((r) => {
          const rn = normalizeItem(r)
          return (
            `<button class="sw-rel-item" data-lt-plain type="button" data-select="${esc(rn.key)}">` +
              avatarHtml(rn, 'sw-avatar-22', ctx.mode) +
              `<span class="sw-rel-name">${esc(rn.title)}</span>` +
              `<span class="lt-count sw-mono">${typeof rn.stars === 'number' ? '★ ' + esc(compact(rn.stars)) : esc(rn.addedAt ? rn.addedAt.slice(5, 10) : '')}</span>` +
            `</button>`
          )
        })
        .join('')}</div>`
    : ''

  return (
    `<div class="sw-insp-head">` +
      avatarHtml(it, 'sw-avatar-40', ctx.mode) +
      `<div style="min-width:0;flex:1">` +
        `<h2 class="sw-insp-title">${titleHtml}</h2>` +
        `<div class="sw-insp-sub">` +
          `<span class="lt-badge">${esc(signalLabel(it, t))}</span>` +
          (it.category !== null ? `<span>${esc(it.category)}</span>` : '') +
          (it.language ? `<span>${langDotHtml(it.language, false)}${esc(it.language)}</span>` : '') +
          (typeof it.stars === 'number' ? `<span class="sw-mono">★ ${it.stars.toLocaleString()}</span>` : '') +
          (it.addedAt ? `<span class="sw-mono">${esc(it.addedAt.slice(0, 10))}</span>` : '') +
          flags +
        `</div>` +
      `</div>` +
      (ctx.isMobile ? `<button class="lt-btn lt-btn-sm" type="button" data-close-mobile="1">${esc(t('Close'))}</button>` : '') +
    `</div>` +
    `<div class="sw-insp-actions">${actions.join('')}</div>` +
    `<div class="sw-card"><div class="sw-label">${esc(t('Summary'))}</div><p class="sw-text">${esc(summaryBody)}</p>${it.description ? `<p class="sw-en">${esc(it.description)}</p>` : ''}</div>` +
    fullTextHtml +
    tagsHtml +
    topicsHtml +
    relHtml
  )
}

/** Right-click context menu for a row or related item (uses shared .lt-menu + .lt-btn classes). */
export function contextMenuHtml(item, ctx) {
  if (!item) return ''
  const it = normalizeItem(item)
  const { t } = ctx
  const href = safeUrl(it.url)
  const mdLink = href ? `[${it.title}](${href}) — ${it.summary}` : `${it.title} — ${it.summary}`
  const rows = []
  if (href) {
    rows.push(
      `<a class="lt-btn lt-btn-ghost lt-btn-sm" role="menuitem" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(t('Open ↗'))}</a>`,
      `<button class="lt-btn lt-btn-ghost lt-btn-sm" role="menuitem" type="button" data-copy="${esc(href)}">${esc(t('Copy link'))}</button>`,
    )
    if (it.source === 'github') {
      rows.push(
        `<button class="lt-btn lt-btn-ghost lt-btn-sm" role="menuitem" type="button" data-clone="${esc(href)}">${esc(t('Copy git clone command'))}</button>`,
      )
    }
    rows.push(
      `<button class="lt-btn lt-btn-ghost lt-btn-sm" role="menuitem" type="button" data-copy="${esc(mdLink)}">${esc(t('Copy Markdown link'))}</button>`,
    )
  }
  if (ctx.editable) {
    if (rows.length) rows.push('<div class="sw-ctx-sep" role="separator"></div>')
    rows.push(
      `<button class="lt-btn lt-btn-ghost lt-btn-sm" role="menuitem" type="button" data-edit="${esc(it.key)}">${esc(t('Edit'))}</button>`,
    )
  }
  return rows.join('')
}

/** The edit form inside the inspector; fields mirror `starsieve override` options. */
export function editFormHtml(item, ctx) {
  const { t } = ctx
  const cats = ctx.categories.includes(item.category ?? '') || item.category === null ? ctx.categories : [item.category, ...ctx.categories]
  const options = cats
    .map((c) => `<option value="${esc(c)}"${c === item.category ? ' selected' : ''}>${esc(c)}</option>`)
    .join('')
  const none = item.category === null ? `<option value="" selected>${esc(t('Not classified'))}</option>` : ''
  const vis = item.visibility ?? 'private'
  return `<div class="sw-card">
<form class="sw-edit" data-edit-form data-key="${esc(item.key)}">
  <h3 class="sw-edit-title">${esc(item.title)}</h3>
  <label>${esc(t('Category'))}<select class="lt-field" name="category">${none}${options}</select></label>
  <label>${esc(t('Tags'))}<input class="lt-field" name="tags" value="${esc(item.tags.join(', '))}" placeholder="${esc(t('Comma separated, at most 6'))}" autocomplete="off"></label>
  <label>${esc(t('Summary'))}<textarea class="lt-field" name="summary" rows="3" maxlength="80">${esc(item.summary)}</textarea></label>
  <label>${esc(t('Visibility'))}<select class="lt-field" name="visibility"><option value="public"${vis === 'public' ? ' selected' : ''}>${esc(t('Public'))}</option><option value="private"${vis === 'private' ? ' selected' : ''}>${esc(t('Private'))}</option></select></label>
  ${item.repoPrivate ? `<p class="sw-note">${esc(t('A private repository is never published'))}</p>` : ''}
  <p class="sw-note">${esc(t('Saving locks it: the Classifier never overwrites it.'))}</p>
  <div class="sw-insp-actions sw-insp-actions-end">
    <button type="submit" class="lt-btn lt-btn-sm lt-btn-primary">${esc(t('Save'))}</button>
    <button type="button" class="lt-btn lt-btn-sm" data-cancel="${esc(item.key)}">${esc(t('Cancel'))}</button>
  </div>
</form>
</div>`
}

/** What the edit form changes, as `override` options; only the fields that differ. */
export function formChange(item, form) {
  const change = {}
  const category = form.category
  if (category && category !== item.category) change.category = category
  const tags = String(form.tags ?? '')
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (tags.join('\n') !== item.tags.join('\n')) change.tags = tags
  const summary = String(form.summary ?? '').trim()
  if (summary !== item.summary) change.summary = summary
  if (form.visibility && form.visibility !== (item.visibility ?? 'private')) change.visibility = form.visibility
  return change
}

/** Language-sensitive relative time via native Intl.RelativeTimeFormat. */
export function formatRelativeTime(iso, locale, t, nowMs = Date.now()) {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return ''
  const diffSec = Math.round((ms - nowMs) / 1000)
  if (Math.abs(diffSec) < 45) return t('just now')
  const rtf = new Intl.RelativeTimeFormat(locale || 'en', { numeric: 'auto', style: 'short' })
  const abs = Math.abs(diffSec)
  if (abs < 3600) return rtf.format(Math.round(diffSec / 60), 'minute')
  if (abs < 86400) return rtf.format(Math.round(diffSec / 3600), 'hour')
  if (abs < 86400 * 30) return rtf.format(Math.round(diffSec / 86400), 'day')
  if (abs < 86400 * 365) return rtf.format(Math.round(diffSec / (86400 * 30)), 'month')
  return rtf.format(Math.round(diffSec / (86400 * 365)), 'year')
}

/** Exact local timestamp via native Intl.DateTimeFormat. */
export function formatAbsoluteTime(iso, locale) {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return ''
  return new Intl.DateTimeFormat(locale || 'en', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms))
}

function formatCompactLocalTime(iso, nowMs) {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return ''
  const d = new Date(ms)
  const n = new Date(nowMs)
  const p = (x) => String(x).padStart(2, '0')
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`
  if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) return hm
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`
}

function stepDisplayName(step, t) {
  switch (step) {
    case 'check': return t('Checking store')
    case 'collect-github': return t('Collecting GitHub')
    case 'collect-x': return t('Collecting X')
    case 'classify': return t('Classifying')
    case 'publish': return t('Publishing')
    case 'site': return t('Building site')
    case 'private': return t('Saving store')
    case 'public': return t('Pushing public')
    case 'pr': return t('Opening PR')
    case 'wait-merge': return t('Waiting merge')
    case 'lists-sync': return t('Syncing lists')
    default: return step
  }
}

/** Re-evaluates staleness against client clock so a long-open tab flips to stale even on 304 responses. */
export function effectiveSyncOverall(sync, nowMs = Date.now()) {
  if (!sync) return 'never'
  if (sync.running) return 'running'
  if (sync.overall === 'ok') {
    const ref = sync.lastSuccessAt || sync.lastAttemptAt || sync.latestDataAt
    if (ref && nowMs - Date.parse(ref) > STALE_AFTER_MS) return 'stale'
  }
  return sync.overall || 'never'
}

/** Compact label, dot tone, and spinner flag for the topbar sync status button. */
export function syncButtonSummary(sync, ctx) {
  const { t, locale, offline, fetchError, submitting, nowMs = Date.now() } = ctx
  if (offline) return { label: t('Connection lost'), tone: 'warn', spinning: false }
  if (fetchError) return { label: t('Read failed'), tone: 'warn', spinning: false }
  if (submitting || sync?.running) {
    const label = sync?.currentStep
      ? t('Syncing · {step}', { step: stepDisplayName(sync.currentStep, t) })
      : t('Syncing…')
    return { label, tone: 'accent', spinning: true }
  }
  const overall = effectiveSyncOverall(sync, nowMs)
  if (overall === 'ok') {
    const ago = formatRelativeTime(sync.lastSuccessAt || sync.lastAttemptAt || sync.latestDataAt, locale, t, nowMs)
    return { label: ago ? t('Synced · {ago}', { ago }) : t('Synced'), tone: 'ok', spinning: false }
  }
  if (overall === 'partial') {
    const ago = formatRelativeTime(sync.lastAttemptAt || sync.latestDataAt, locale, t, nowMs)
    return { label: ago ? t('Partial issue · {ago}', { ago }) : t('Partial issue'), tone: 'warn', spinning: false }
  }
  if (overall === 'failed') {
    const ago = formatRelativeTime(sync.lastAttemptAt, locale, t, nowMs)
    return { label: ago ? t('Sync failed · {ago}', { ago }) : t('Sync failed'), tone: 'fail', spinning: false }
  }
  if (overall === 'stale') {
    const ago = formatRelativeTime(sync.lastSuccessAt || sync.lastAttemptAt || sync.latestDataAt, locale, t, nowMs)
    return { label: ago ? t('Stale · {ago}', { ago }) : t('Stale'), tone: 'warn', spinning: false }
  }
  return { label: t('Not synced'), tone: 'idle', spinning: false }
}

function stageName(id, t) {
  if (id === 'github') return t('GitHub collection')
  if (id === 'x') return t('X collection')
  if (id === 'classify') return t('AI classification')
  return t('Public publish')
}

function stageBadge(status, t) {
  if (status === 'ok') return { cls: 'is-ok', text: t('OK') }
  if (status === 'running') return { cls: 'is-accent', text: t('Running') }
  if (status === 'failed') return { cls: 'is-fail', text: t('Failed') }
  if (status === 'timeout') return { cls: 'is-warn', text: t('Timed out') }
  if (status === 'skipped') return { cls: 'is-outline', text: t('Skipped') }
  return { cls: 'is-outline', text: t('Not run') }
}

function overallBadge(overall, offline, fetchError, t) {
  if (offline) return { cls: 'is-warn', text: t('Connection lost') }
  if (fetchError) return { cls: 'is-warn', text: t('Read failed') }
  if (overall === 'running') return { cls: 'is-accent', text: t('Running') }
  if (overall === 'ok') return { cls: 'is-ok', text: t('Synced') }
  if (overall === 'partial') return { cls: 'is-warn', text: t('Partial issue') }
  if (overall === 'failed') return { cls: 'is-fail', text: t('Sync failed') }
  if (overall === 'stale') return { cls: 'is-warn', text: t('Stale') }
  return { cls: 'is-outline', text: t('Not synced') }
}

function formatStageDetail(st, pendingCount, t) {
  const raw = st.detail || ''
  let text = raw
  const gh = /^(\d+)\s+stars,\s+(\d+)\s+new,\s+(\d+)\s+updated$/i.exec(raw)
  if (gh) {
    text = t('{total} stars, {added} new, {updated} updated', { total: gh[1], added: gh[2], updated: gh[3] })
  } else {
    const cls = /^(\d+)\s+Batches,\s+(\d+)\s+Items classified,\s+(\d+)\s+still pending$/i.exec(raw)
    if (cls) {
      // Use live pendingCount so manual edits immediately reflect in the classification summary.
      text = t('{batches} batches, {classified} classified, {pending} pending', {
        batches: cls[1],
        classified: cls[2],
        pending: pendingCount,
      })
    } else {
      const pub = /^(\d+)\s+public Items\b/i.exec(raw)
      if (pub) text = t('{count} public items', { count: pub[1] })
      else if (raw === 'nothing new') text = t('Nothing new to publish')
    }
  }
  const hasPending = st.id === 'classify' && /\d+\s+(?:still pending|pending|条待分类)/i.test(text)
  const pendingNote = st.id === 'classify' && pendingCount > 0 && !hasPending ? t('{count} pending classification', { count: pendingCount }) : ''
  const combined = [text, pendingNote].filter(Boolean).join(' · ')
  return { text: combined, tip: raw && raw !== combined ? raw : '' }
}

function formatStageError(raw, t) {
  if (!raw) return { text: '', tip: '' }
  if (/showed neither posts nor an empty list/i.test(raw)) {
    return { text: t('X page timed out; check network or login'), tip: raw }
  }
  if (/X is logged out/i.test(raw)) {
    return { text: t('X is logged out in ego-browser; sign in and retry'), tip: raw }
  }
  if (/^site:.*ENOENT/i.test(raw)) {
    return { text: t('Site build failed: stylesheet file not found'), tip: raw }
  }
  if (/has uncommitted changes/i.test(raw)) {
    return { text: t('Public repo has uncommitted changes; commit or stash first'), tip: raw }
  }
  return { text: raw, tip: '' }
}

/** Parts of the diagnostic popover: used both by syncPopoverHtml() and in-place DOM updates that preserve focus. */
export function syncPopoverParts(sync, ctx) {
  const { t, locale, editable, offline, fetchError, submitting, pendingUpdate, nowMs = Date.now() } = ctx
  const busy = Boolean(submitting || sync?.running)
  const overall = busy ? 'running' : effectiveSyncOverall(sync, nowMs)
  const headBadge = overallBadge(overall, offline, fetchError, t)

  const metaLines = []
  if (sync?.lastAttemptAt) {
    const abs = formatAbsoluteTime(sync.lastAttemptAt, locale)
    const rel = formatRelativeTime(sync.lastAttemptAt, locale, t, nowMs)
    metaLines.push(`<span>${esc(t('Last attempt: {time}', { time: rel ? `${abs} (${rel})` : abs }))}</span>`)
  }
  if (sync?.lastSuccessAt) {
    if (sync.lastSuccessAt !== sync.lastAttemptAt) {
      const abs = formatAbsoluteTime(sync.lastSuccessAt, locale)
      const rel = formatRelativeTime(sync.lastSuccessAt, locale, t, nowMs)
      metaLines.push(`<span>${esc(t('Last full sync: {time}', { time: rel ? `${abs} (${rel})` : abs }))}</span>`)
    }
  } else {
    metaLines.push(`<span>${esc(t('Never completed a full sync'))}</span>`)
  }
  if (sync?.schedule) {
    metaLines.push(
      `<span>${esc(
        sync.schedule.installed && sync.schedule.loaded
          ? t('Daily auto-sync at {time}', { time: sync.schedule.time })
          : t('Auto-sync schedule not active'),
      )}</span>`,
    )
  }

  const alerts = []
  if (offline) alerts.push(`<p class="sw-sync-alert">${esc(t('Could not reach the Portal; showing cached data.'))}</p>`)
  else if (fetchError) alerts.push(`<p class="sw-sync-alert">${esc(t('Showing cached data: {message}', { message: fetchError }))}</p>`)
  if (sync?.interrupted) alerts.push(`<p class="sw-sync-alert">${esc(t('Previous sync was interrupted before finishing.'))}</p>`)
  if (sync?.error) alerts.push(`<p class="sw-sync-alert">${esc(sync.error)}</p>`)
  if (pendingUpdate) {
    alerts.push(`<div class="sw-sync-pending"><span>${esc(t('New data available; it will apply after you save or cancel.'))}</span></div>`)
  }

  const pendingCount = sync?.pendingClassification ?? 0
  const stages = (sync?.stages ?? []).map((st) => {
    const b = stageBadge(st.status, t)
    const rel = st.lastOkAt ? formatRelativeTime(st.lastOkAt, locale, t, nowMs) : t('Never')
    const abs = st.lastOkAt ? formatAbsoluteTime(st.lastOkAt, locale) : ''
    const compactTime = st.lastOkAt ? formatCompactLocalTime(st.lastOkAt, nowMs) : ''
    const d = formatStageDetail(st, pendingCount, t)
    const err = formatStageError(st.error, t)
    const rawLines = []
    if (abs) rawLines.push(t('Exact time: {time}', { time: abs }))
    if (d.tip) rawLines.push(d.tip)
    if (err.tip) rawLines.push(err.tip)
    return {
      id: st.id,
      name: stageName(st.id, t),
      badgeCls: b.cls,
      badgeText: b.text,
      timeText: compactTime ? `${rel} (${compactTime})` : rel,
      detailText: d.text,
      errText: err.text,
      rawLines: d.tip || err.tip ? rawLines : [],
    }
  })

  const rowsHtml = stages
    .map((r) => {
      const detailHtml = r.detailText ? `<p class="sw-sync-detail">${esc(r.detailText)}</p>` : ''
      const errHtml = r.errText ? `<p class="sw-sync-err">${esc(r.errText)}</p>` : ''
      const moreHtml = r.rawLines.length
        ? `<details class="sw-sync-raw"><summary>${esc(t('Technical details'))}</summary><div class="sw-sync-raw-body">${r.rawLines.map(esc).join('<br>')}</div></details>`
        : ''
      return (
        `<div class="sw-sync-row" data-stage="${esc(r.id)}">` +
          `<div class="sw-sync-row-top">` +
            `<span class="sw-sync-stage">${esc(r.name)}</span>` +
            `<span class="lt-badge ${r.badgeCls}">${esc(r.badgeText)}</span>` +
            `<span class="sw-sync-time">${esc(r.timeText)}</span>` +
          `</div>` +
          detailHtml +
          errHtml +
          moreHtml +
        `</div>`
      )
    })
    .join('')

  return {
    busy,
    showGithub: Boolean(editable && sync?.canSyncGithub),
    showFull: Boolean(editable && sync?.canSyncFull),
    badgeHtml: `<span class="lt-badge ${headBadge.cls}">${esc(headBadge.text)}</span>`,
    metaHtml: metaLines.join(''),
    alertsHtml: alerts.join(''),
    rowsHtml,
    stages,
  }
}

/** Diagnostic popover HTML for the Panel topbar sync trigger (uses .lt-badge and .lt-btn only). */
export function syncPopoverHtml(sync, ctx) {
  const { t } = ctx
  const p = syncPopoverParts(sync, ctx)
  const dis = p.busy ? ' disabled' : ''
  const syncButtons =
    (p.showGithub
      ? `<button class="lt-btn lt-btn-sm sw-sync-action" type="button" data-sync-scope="github"${dis}>${esc(t('Sync GitHub'))}</button>`
      : '') +
    (p.showFull
      ? `<button class="lt-btn lt-btn-sm lt-btn-primary sw-sync-action" type="button" data-sync-scope="full"${dis}>${esc(t('Full sync'))}</button>`
      : '')

  return (
    `<div class="sw-sync-head">` +
      `<div class="sw-sync-head-left">` +
        `<h3 class="sw-sync-title">${esc(t('Sync status'))}</h3>` +
        `<span data-sync-slot="badge">${p.badgeHtml}</span>` +
      `</div>` +
      `<button class="lt-btn lt-btn-icon" type="button" data-close-sync="1" aria-label="${esc(t('Close sync details'))}">×</button>` +
    `</div>` +
    `<div class="sw-sync-meta" data-sync-slot="meta">${p.metaHtml}</div>` +
    `<div data-sync-slot="alerts">${p.alertsHtml}</div>` +
    `<div class="sw-sync-list" data-sync-slot="list"${p.rowsHtml ? '' : ' hidden'}>${p.rowsHtml}</div>` +
    `<div class="sw-sync-foot">` +
      `<button class="lt-btn lt-btn-sm" type="button" data-refresh-view="1">${esc(t('Refresh view'))}</button>` +
      `<span class="sw-sync-foot-spacer"></span>` +
      syncButtons +
    `</div>`
  )
}

function stateHtml(title, body, actions) {
  return `<div class="sw-state" role="status"><h2>${esc(title)}</h2>${body}${actions ?? ''}</div>`
}

export function mountSplitPortal(cfg) {
  let dict = cfg.dict || {}
  if (cfg.lang === 'auto') {
    const zh = /^zh\b/i.test(navigator.language || '')
    dict = zh ? (cfg.dicts?.zh || {}) : {}
    document.documentElement.lang = zh ? 'zh-CN' : 'en'
  }
  const t = makeT(dict)
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n)
  for (const el of document.querySelectorAll('[data-i18n-placeholder]')) el.setAttribute('placeholder', t(el.dataset.i18nPlaceholder))
  for (const el of document.querySelectorAll('[data-i18n-tip]')) el.setAttribute('data-tip', t(el.dataset.i18nTip))
  for (const el of document.querySelectorAll('[data-i18n-aria-label]')) el.setAttribute('aria-label', t(el.dataset.i18nAriaLabel))

  const panel = cfg.mode === 'panel'
  const locale = document.documentElement.lang || (cfg.lang === 'zh' ? 'zh-CN' : 'en')
  const $ = (id) => document.getElementById(id)

  let data = null
  let items = []
  let itemByKey = new Map()
  let categories = []
  let editable = false
  let editingKey = null
  let editSessionId = 0
  let currentList = []
  let toastTimer = 0
  let lastEtag = null
  let lastCheckedAt = 0
  let refreshInFlight = false
  let queuedRefresh = null
  let refreshSeq = 0
  let syncAcceptedSeq = 0
  let mutationSeq = 0
  let syncSubmitting = false
  let syncOffline = false
  let syncFetchError = null
  let activeStoreHash = null
  let pendingData = null
  let pollTimer = 0
  let tickTimer = 0

  const state = {
    source: 'all',
    category: null,
    lang: 'all',
    tag: null,
    status: null,
    q: '',
    sort: 'recent',
    limit: 80,
    selectedKey: null,
    view: 'items',
  }

  try {
    if (localStorage.getItem('stars_nav_collapsed') === '1') {
      $('workspace')?.classList.add('is-collapsed')
    }
  } catch {}

  const toast = (msg, error) => {
    const el = $('toast')
    el.textContent = msg
    el.classList.toggle('is-error', Boolean(error))
    el.hidden = false
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => {
      el.hidden = true
    }, error ? 6000 : 1800)
  }

  async function post(path, body, retried) {
    const res = await fetch(`${cfg.base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-starsieve-token': cfg.token },
      body: JSON.stringify(body),
    })
    const json = await res.json().catch(() => ({}))
    // The Panel was restarted since this page loaded: take its new token and try once more.
    if (res.status === 403 && json.error?.code === 'bad-token' && !retried) {
      const fresh = await fetch(`${cfg.base}/api/token`).then((r) => (r.ok ? r.json() : null)).catch(() => null)
      if (fresh?.token) {
        cfg.token = fresh.token
        return post(path, body, true)
      }
    }
    if (!res.ok || json.ok === false) {
      const err = new Error(json.error?.message || `HTTP ${res.status}`)
      if (json.error?.code) err.code = json.error.code
      throw err
    }
    return json
  }

  // Fallback for broken GitHub avatars in site mode without inline onerror handlers (CSP-clean).
  document.addEventListener(
    'error',
    (e) => {
      const target = e.target
      if (target && target.tagName === 'IMG' && target.closest?.('.sw-avatar')) target.remove()
    },
    true,
  )

  function showState(html) {
    $('state-view').innerHTML = html
    $('state-view').hidden = false
    $('workspace').hidden = true
    if ($('view-skipped')) $('view-skipped').hidden = true
    if ($('view-tabs')) $('view-tabs').hidden = true
  }

  function showWorkspace() {
    $('state-view').hidden = true
    if ($('view-tabs')) $('view-tabs').hidden = false
    showView()
  }

  function showView() {
    const view = panel && location.hash === '#skipped' ? 'skipped' : 'items'
    state.view = view
    for (const a of document.querySelectorAll('[data-view]')) {
      const on = a.dataset.view === view
      a.setAttribute('aria-selected', String(on))
      if (on) a.setAttribute('aria-current', 'page')
      else a.removeAttribute('aria-current')
    }
    $('workspace').hidden = view !== 'items'
    const sk = $('view-skipped')
    if (sk) sk.hidden = view !== 'skipped'
  }

  function syncTopCounts() {
    const ghTotal = items.filter((i) => i.source === 'github').length
    const xTotal = items.length - ghTotal
    $('cnt-all').textContent = String(items.length)
    $('cnt-gh').textContent = String(ghTotal)
    $('cnt-x').textContent = String(xTotal)

    const allLangs = languageCounts(items)
    const prevLang = state.lang
    $('lang-select').innerHTML =
      `<option value="all">${esc(t('All languages'))}</option>` +
      allLangs.map(([l, c]) => `<option value="${esc(l)}">${esc(l)} (${c})</option>`).join('')
    $('lang-select').value = allLangs.some(([l]) => l === prevLang) ? prevLang : 'all'
  }

  function renderInspector(it) {
    const ctx = {
      t,
      mode: cfg.mode,
      editable,
      tag: state.tag,
      categories,
      related: getRelated(items, it, 4),
    }
    const html = it && editingKey === it.key && editable ? editFormHtml(it, ctx) : inspectorHtml(it, { ...ctx, isMobile: false })
    $('inspector').innerHTML = html
    if (!$('mobile-modal').hidden) {
      $('mobile-sheet').innerHTML =
        it && editingKey === it.key && editable ? editFormHtml(it, ctx) : inspectorHtml(it, { ...ctx, isMobile: true })
    }
  }

  function renderSidebar() {
    const scoped = state.source === 'all' ? items : items.filter((i) => i.source === state.source)
    const cats = categoryCounts(scoped, categories)
    const pendingCount = cats.find(([name]) => name === NONE)?.[1] ?? 0
    const reviewCount = scoped.filter((i) => i.needsReview).length
    const archivedCount = scoped.filter((i) => i.archived).length

    document.querySelectorAll('#source-seg [data-src]').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.src === state.source))
    })

    const badge = $('cat-scope-badge')
    if (state.source === 'all') {
      badge.hidden = true
    } else {
      badge.hidden = false
      badge.textContent = state.source === 'github' ? 'GitHub' : 'X'
    }

    const catMap = new Map(cats)
    const visibleCats = cats.filter(([name]) => name !== NONE).map(([name]) => name)
    if (state.category && state.category !== NONE && !visibleCats.includes(state.category)) visibleCats.push(state.category)

    $('cat-list').innerHTML =
      `<button class="lt-list-item" type="button" data-cat="" aria-pressed="${state.category === null}"><span class="sw-nav-label">${esc(t('All categories'))}</span><span class="lt-count">${scoped.length}</span></button>` +
      visibleCats
        .map(
          (c) =>
            `<button class="lt-list-item" type="button" data-cat="${esc(c)}" aria-pressed="${state.category === c}"><span class="sw-nav-label">${esc(c)}</span><span class="lt-count">${catMap.get(c) || 0}</span></button>`,
        )
        .join('')

    const statusRows = []
    if (panel && (pendingCount > 0 || state.category === NONE)) {
      statusRows.push(
        `<button class="lt-list-item" type="button" data-cat="${NONE}" aria-pressed="${state.category === NONE}"><span class="sw-nav-label">${esc(t('Not classified'))}</span><span class="lt-count">${pendingCount}</span></button>`,
      )
    }
    statusRows.push(
      `<button class="lt-list-item" type="button" data-status="review" aria-pressed="${state.status === 'review'}"><span class="sw-nav-label">${esc(t('Needs review'))}</span><span class="lt-count">${reviewCount}</span></button>`,
    )
    if (state.source !== 'x') {
      statusRows.push(
        `<button class="lt-list-item" type="button" data-status="archived" aria-pressed="${state.status === 'archived'}"><span class="sw-nav-label">${esc(t('Archived'))}</span><span class="lt-count">${archivedCount}</span></button>`,
      )
    }
    $('status-list').innerHTML = statusRows.join('')

    const topTags = tagCounts(scoped, 14)
    if (state.tag !== null && !topTags.some(([tg]) => tg === state.tag)) {
      topTags.unshift([state.tag, scoped.filter((i) => i.tags.includes(state.tag)).length])
    }
    $('tag-section').hidden = topTags.length === 0
    $('tag-cloud').innerHTML = topTags
      .map(([tg]) => `<button class="lt-chip lt-chip-sm" type="button" data-tag="${esc(tg)}" aria-pressed="${state.tag === tg}">${esc(tg)}</button>`)
      .join('')

    const topLangs = languageCounts(scoped, 8)
    $('lang-section').hidden = topLangs.length === 0
    $('lang-select').hidden = state.source === 'x' || topLangs.length === 0
    $('lang-list').innerHTML = topLangs
      .map(
        ([l, c]) =>
          `<button class="lt-list-item" type="button" data-lang="${esc(l)}" aria-pressed="${state.lang === l}">` +
            `<span class="sw-nav-label">${langDotHtml(l, false)}${esc(l)}</span>` +
            `<span class="lt-count">${c}</span>` +
          `</button>`,
      )
      .join('')

    const reach = $('reach')
    if (reach) {
      const lines = (data.reach ?? []).map((r) => {
        const list = r.signal === 'like' ? t('Likes') : t('Bookmarks')
        const text = r.earliestPostedAt
          ? t('{list} backfill: {seen} read, back to {date}', { list, seen: r.seen, date: r.earliestPostedAt.slice(0, 10) })
          : t('{list} backfill: {seen} read', { list, seen: r.seen })
        const end = r.reachedEnd ? t('reached the end') : r.finished ? t('stopped before the end') : t('interrupted')
        return `<p data-tip="${esc(t('X lists are not ordered by post time, so completeness stays unknown'))}">${esc(text)} <span class="lt-badge ${r.reachedEnd ? 'is-ok' : 'is-warn'}">${esc(end)}</span></p>`
      })
      reach.innerHTML = lines.join('')
      reach.hidden = !lines.length
    }
  }

  function renderList() {
    currentList = sortItems(items.filter((it) => matches(it, state)), state.sort)
    const currentItem = itemByKey.get(state.selectedKey)
    const activeItem =
      currentItem && currentList.some((x) => x.key === state.selectedKey) ? currentItem : currentList[0] || currentItem || null
    if (activeItem) state.selectedKey = activeItem.key
    else state.selectedKey = null
    if (editingKey && editingKey !== state.selectedKey) {
      if (finishEditing()) return
    }

    $('result-cnt').textContent = t('{count} items', { count: currentList.length })
    const chips = []
    if (state.source !== 'all') chips.push({ k: 'src', label: state.source === 'github' ? 'GitHub' : 'X' })
    if (state.category !== null) chips.push({ k: 'cat', label: state.category === NONE ? t('Not classified') : state.category })
    if (state.lang !== 'all') chips.push({ k: 'lang', label: state.lang })
    if (state.tag) chips.push({ k: 'tag', label: '#' + state.tag })
    if (state.status !== null) chips.push({ k: 'status', label: state.status === 'review' ? t('Needs review') : t('Archived') })
    if (state.q) chips.push({ k: 'q', label: `"${state.q}"` })

    $('active-chips').innerHTML =
      chips.map((c) => `<button class="lt-chip lt-chip-sm" type="button" aria-pressed="true" data-clear="${c.k}">${esc(c.label)} ×</button>`).join('') +
      (chips.length ? `<button class="lt-btn-link" type="button" data-reset="1">${esc(t('Clear filters'))}</button>` : '')

    const slice = currentList.slice(0, state.limit)
    const remain = currentList.length - slice.length

    if (!slice.length) {
      $('list-body').innerHTML = `<div class="sw-empty"><p style="margin:0 0 10px">${esc(t('No Items match'))}</p>${
        chips.length ? `<button class="lt-btn lt-btn-sm" type="button" data-reset="1">${esc(t('Clear filters'))}</button>` : ''
      }</div>`
      renderInspector(null)
      return
    }

    const rowCtx = { t, mode: cfg.mode, selectedKey: state.selectedKey }
    $('list-body').innerHTML =
      slice.map((it) => rowHtml(it, rowCtx)).join('') +
      (remain > 0
        ? `<div class="sw-more"><button class="lt-btn lt-btn-sm" type="button" data-more="1">${esc(t('Load more ({count} remaining)', { count: remain }))}</button></div>`
        : '')

    renderInspector(activeItem)
  }

  function renderSkipped() {
    const el = $('view-skipped')
    if (!el || !data) return
    const skipped = data.skipped ?? []
    const cntEl = $('skipped-count')
    if (cntEl) cntEl.textContent = String(skipped.length)
    if (!skipped.length) {
      el.innerHTML = stateHtml(t('No Skipped Items'), `<p>${esc(t('Posts the Classifier judges not technical are listed here by id.'))}</p>`)
      return
    }
    const rows = skipped
      .map((s) => {
        const href = safeUrl(s.url)
        return `<li class="sw-skipped-row" data-skipped="${esc(s.id)}">
${href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(s.id)}</a>` : `<span>${esc(s.id)}</span>`}
<span class="sw-skipped-meta">${esc(t('Skipped {date}', { date: s.skippedAt.slice(0, 10) }))}</span>
${editable ? `<button type="button" class="lt-btn lt-btn-sm" data-unskip="${esc(s.id)}" data-tip="${esc(t('The next X collection stores it again as pending'))}">${esc(t('Unskip'))}</button>` : ''}
</li>`
      })
      .join('')
    el.innerHTML = `<div class="sw-skipped-inner"><p class="sw-note">${esc(
      t('Only the id of a Skipped Item is kept, so it is never judged, shown or published. Unskip brings it back with the next X collection.'),
    )}</p><ul class="sw-skipped-rows">${rows}</ul></div>`
  }

  function finishEditing(fallbackRender) {
    const wasEditing = editingKey !== null
    editingKey = null
    editSessionId++
    if (wasEditing && pendingData) {
      const next = pendingData
      pendingData = null
      applySnapshot(next.data, { preserveUi: true, storeHash: next.storeHash, storePath: next.storePath })
      toast(t('Updated in background'))
      return true
    }
    fallbackRender?.()
    return false
  }

  function selectKey(key, scrollIntoView, silentMobile = false) {
    const it = itemByKey.get(key)
    if (!it) return
    state.selectedKey = key
    if (editingKey && editingKey !== key) {
      if (finishEditing()) {
        if (scrollIntoView) document.querySelector(`.sw-row[data-select="${CSS.escape(key)}"]`)?.scrollIntoView({ block: 'nearest' })
        return
      }
    }
    document.querySelectorAll('.sw-row').forEach((r) => {
      const hit = r.dataset.select === key
      r.classList.toggle('is-selected', hit)
      if (hit && scrollIntoView) r.scrollIntoView({ block: 'nearest' })
    })
    renderInspector(it)
    if (!silentMobile && window.innerWidth <= 860) {
      const ctx = {
        t,
        mode: cfg.mode,
        editable,
        tag: state.tag,
        categories,
        related: getRelated(items, it, 4),
        isMobile: true,
      }
      $('mobile-sheet').innerHTML = editingKey === it.key && editable ? editFormHtml(it, ctx) : inspectorHtml(it, ctx)
      $('mobile-modal').hidden = false
    }
  }

  function resetAll() {
    state.category = null
    state.source = 'all'
    state.lang = 'all'
    state.tag = null
    state.status = null
    state.q = ''
    state.limit = 80
    $('q').value = ''
    $('q-clear').hidden = true
    $('lang-select').value = 'all'
    if (panel && location.hash === '#skipped') location.hash = '#items'
    if (finishEditing()) return
    renderSidebar()
    renderList()
  }

  function emptyStore() {
    showState(
      panel
        ? stateHtml(
            t('Nothing collected yet'),
            `<p>${esc(t('Collect your GitHub stars, then sort them:'))}</p><pre><code>pnpm starsieve collect github --store ${esc(cfg.storePath ?? '<store>')}
pnpm starsieve categories init --store ${esc(cfg.storePath ?? '<store>')}
pnpm starsieve classify --store ${esc(cfg.storePath ?? '<store>')}</code></pre>`,
          )
        : stateHtml(t('Nothing public yet'), `<p>${esc(t('Items appear here once they are classified as public.'))}</p>`),
    )
  }

  function ensureSyncPopoverShell(pop) {
    if (pop.dataset.shellReady === '1') return
    pop.dataset.shellReady = '1'
    const stageShell = ['github', 'x', 'classify', 'publish']
      .map(
        (id) =>
          `<div class="sw-sync-row" data-stage="${id}" hidden>` +
            `<div class="sw-sync-row-top">` +
              `<span class="sw-sync-stage" data-part="name">${esc(stageName(id, t))}</span>` +
              `<span class="lt-badge" data-part="badge"></span>` +
              `<span class="sw-sync-time" data-part="time"></span>` +
            `</div>` +
            `<p class="sw-sync-detail" data-part="detail" hidden></p>` +
            `<p class="sw-sync-err" data-part="err" hidden></p>` +
            `<details class="sw-sync-raw" data-part="raw" hidden>` +
              `<summary>${esc(t('Technical details'))}</summary>` +
              `<div class="sw-sync-raw-body" data-part="raw-body"></div>` +
            `</details>` +
          `</div>`,
      )
      .join('')
    pop.innerHTML =
      `<div class="sw-sync-head">` +
        `<div class="sw-sync-head-left">` +
          `<h3 class="sw-sync-title">${esc(t('Sync status'))}</h3>` +
          `<span data-sync-slot="badge"></span>` +
        `</div>` +
        `<button class="lt-btn lt-btn-icon" type="button" data-close-sync="1" aria-label="${esc(t('Close sync details'))}">×</button>` +
      `</div>` +
      `<div class="sw-sync-meta" data-sync-slot="meta"></div>` +
      `<div data-sync-slot="alerts"></div>` +
      `<div class="sw-sync-list" data-sync-slot="list" hidden>${stageShell}</div>` +
      `<div class="sw-sync-foot">` +
        `<button class="lt-btn lt-btn-sm" type="button" data-refresh-view="1">${esc(t('Refresh view'))}</button>` +
        `<span class="sw-sync-foot-spacer"></span>` +
        `<button class="lt-btn lt-btn-sm sw-sync-action" type="button" data-sync-scope="github" hidden>${esc(t('Sync GitHub'))}</button>` +
        `<button class="lt-btn lt-btn-sm lt-btn-primary sw-sync-action" type="button" data-sync-scope="full" hidden>${esc(t('Full sync'))}</button>` +
      `</div>`
  }

  function renderSyncUi() {
    if (!panel) return
    const wrap = $('sync-wrap')
    if (!wrap) return
    if (!data?.sync) {
      wrap.hidden = true
      return
    }
    wrap.hidden = false
    const ctx = {
      t,
      locale,
      editable,
      offline: syncOffline,
      fetchError: syncFetchError,
      submitting: syncSubmitting,
      pendingUpdate: Boolean(pendingData),
    }
    const summary = syncButtonSummary(data.sync, ctx)
    const dot = $('sync-dot')
    const spin = $('sync-spin')
    const label = $('sync-label')
    if (dot) {
      dot.hidden = summary.spinning
      dot.className = `sw-sync-dot${summary.tone !== 'idle' ? ` is-${summary.tone}` : ''}`
    }
    if (spin) spin.hidden = !summary.spinning
    if (label && label.textContent !== summary.label) label.textContent = summary.label
    const pop = $('sync-popover')
    if (pop) {
      // Keep interactive buttons and per-stage <details> persistent so ticks & polls never close details or drop focus.
      ensureSyncPopoverShell(pop)
      const p = syncPopoverParts(data.sync, ctx)
      const setSlot = (name, html) => {
        const el = pop.querySelector(`[data-sync-slot="${name}"]`)
        if (el && el.innerHTML !== html) el.innerHTML = html
      }
      setSlot('badge', p.badgeHtml)
      setSlot('meta', p.metaHtml)
      setSlot('alerts', p.alertsHtml)
      const listSlot = pop.querySelector('[data-sync-slot="list"]')
      if (listSlot) {
        const byId = new Map(p.stages.map((s) => [s.id, s]))
        listSlot.hidden = p.stages.length === 0
        for (const row of listSlot.querySelectorAll('.sw-sync-row[data-stage]')) {
          const st = byId.get(row.dataset.stage)
          row.hidden = !st
          if (!st) continue
          const badgeEl = row.querySelector('[data-part="badge"]')
          if (badgeEl) {
            const cls = `lt-badge ${st.badgeCls}`
            if (badgeEl.className !== cls) badgeEl.className = cls
            if (badgeEl.textContent !== st.badgeText) badgeEl.textContent = st.badgeText
          }
          const timeEl = row.querySelector('[data-part="time"]')
          if (timeEl && timeEl.textContent !== st.timeText) timeEl.textContent = st.timeText
          const detEl = row.querySelector('[data-part="detail"]')
          if (detEl) {
            detEl.hidden = !st.detailText
            if (detEl.textContent !== st.detailText) detEl.textContent = st.detailText
          }
          const errEl = row.querySelector('[data-part="err"]')
          if (errEl) {
            errEl.hidden = !st.errText
            if (errEl.textContent !== st.errText) errEl.textContent = st.errText
          }
          const rawEl = row.querySelector('[data-part="raw"]')
          const rawBodyEl = row.querySelector('[data-part="raw-body"]')
          if (rawEl && rawBodyEl) {
            const hasRaw = st.rawLines.length > 0
            rawEl.hidden = !hasRaw
            if (!hasRaw) rawEl.open = false
            const nextRawHtml = st.rawLines.map(esc).join('<br>')
            if (rawBodyEl.innerHTML !== nextRawHtml) rawBodyEl.innerHTML = nextRawHtml
          }
        }
      }
      const ghBtn = pop.querySelector('[data-sync-scope="github"]')
      if (ghBtn) {
        ghBtn.hidden = !p.showGithub
        ghBtn.disabled = p.busy
      }
      const fullBtn = pop.querySelector('[data-sync-scope="full"]')
      if (fullBtn) {
        fullBtn.hidden = !p.showFull
        fullBtn.disabled = p.busy
      }
    }
  }

  function clearSyncTimers() {
    if (pollTimer) {
      clearTimeout(pollTimer)
      pollTimer = 0
    }
    if (tickTimer) {
      clearInterval(tickTimer)
      tickTimer = 0
    }
  }

  function scheduleSyncTimers() {
    clearSyncTimers()
    if (!panel || !data || document.visibilityState === 'hidden') return
    const fast = Boolean(data.sync?.running || syncSubmitting)
    pollTimer = setTimeout(() => {
      pollTimer = 0
      void refreshState({ manual: false, force: false })
    }, fast ? 2500 : 60_000)
    tickTimer = setInterval(() => {
      if (document.visibilityState === 'visible') renderSyncUi()
    }, 30_000)
  }

  function applySnapshot(nextData, { preserveUi = false, storeHash = activeStoreHash, storePath = cfg.storePath } = {}) {
    if (activeStoreHash !== (storeHash ?? null)) editSessionId++
    activeStoreHash = storeHash ?? null
    if (storePath !== undefined) cfg.storePath = storePath
    const empty = !(nextData.items || []).length && !(nextData.skipped || []).length
    if (empty) {
      data = nextData
      pendingData = null
      items = []
      itemByKey = new Map()
      categories = data.categories?.length ? data.categories : []
      currentList = []
      state.selectedKey = null
      syncTopCounts()
      renderSkipped()
      renderSyncUi()
      emptyStore()
      scheduleSyncTimers()
      return
    }
    hydrate(nextData, { preserveUi })
  }

  function hydrate(nextData, { preserveUi = false } = {}) {
    const prevScroll = preserveUi ? ($('list-body')?.scrollTop ?? 0) : 0
    const prevSelected = preserveUi ? state.selectedKey : null
    data = nextData
    pendingData = null
    items = sortItems((data.items || []).map(normalizeItem), 'recent')
    itemByKey = new Map(items.map((it) => [it.key, it]))
    categories = data.categories?.length ? data.categories : [...new Set(items.map((i) => i.category).filter(Boolean))]
    state.selectedKey = prevSelected && itemByKey.has(prevSelected) ? prevSelected : (items[0]?.key || null)
    syncTopCounts()
    renderSkipped()
    showWorkspace()
    renderSidebar()
    renderList()
    if (preserveUi && $('list-body')) $('list-body').scrollTop = prevScroll
    renderSyncUi()
    scheduleSyncTimers()
  }

  async function refreshState({ manual = false, force = false } = {}) {
    if (!panel) return
    if (refreshInFlight) {
      queuedRefresh = queuedRefresh
        ? { manual: queuedRefresh.manual || manual, force: queuedRefresh.force || force }
        : { manual, force }
      return
    }
    refreshInFlight = true
    const seq = ++refreshSeq
    const refreshBtn = $('refresh-btn')
    if (manual && refreshBtn) {
      refreshBtn.disabled = true
      refreshBtn.classList.add('is-spinning')
      refreshBtn.setAttribute('aria-busy', 'true')
    }
    try {
      const headers = { accept: 'application/json' }
      if (!force && lastEtag && !syncFetchError) headers['if-none-match'] = lastEtag
      const res = await fetch(`${cfg.base}/api/state`, { headers })
      lastCheckedAt = Date.now()
      if (res.status === 304) {
        syncOffline = false
        renderSyncUi()
        if (manual) toast(t('View is already up to date'))
        return
      }
      const etag = res.headers.get('etag')
      const st = await res.json()
      if (!res.ok && !st.status) throw new Error(st.error?.message || `HTTP ${res.status}`)
      // Ignore any GET that started before a local write (override/unskip) finished so old data cannot overwrite it.
      if (seq < mutationSeq) return
      syncOffline = false
      editable = !st.readOnly
      if (st.status !== 'ok') {
        lastEtag = null
        syncFetchError = st.error?.message || st.status
        if (!data) {
          cfg.storePath = st.storePath
          activeStoreHash = null
          applyStateError(st)
        } else {
          renderSyncUi()
          if (manual) toast(t('Could not refresh: {message}', { message: syncFetchError }), true)
        }
        return
      }
      lastEtag = etag || null
      syncFetchError = null
      const hadData = Boolean(data)
      const prevCount = items.length
      const nextCount = (st.data.items || []).length
      const wasRunning = Boolean(data?.sync?.running || syncSubmitting)
      const nowRunning = Boolean(st.data.sync?.running)
      const canFinishSubmit = seq >= syncAcceptedSeq
      if (!nowRunning && canFinishSubmit) {
        syncSubmitting = false
        syncAcceptedSeq = 0
      }
      if (editingKey && hadData) {
        // Keep the user's open edit form and displayed store binding intact until they save or cancel.
        const sameStore = !activeStoreHash || !st.storeHash || st.storeHash === activeStoreHash
        if (sameStore) data.sync = st.data.sync
        pendingData = { data: st.data, storeHash: st.storeHash ?? null, storePath: st.storePath }
        renderSyncUi()
        scheduleSyncTimers()
      } else {
        applySnapshot(st.data, { preserveUi: hadData, storeHash: st.storeHash ?? null, storePath: st.storePath })
      }
      const delta = nextCount - prevCount
      if (canFinishSubmit && wasRunning && !nowRunning) {
        const overall = effectiveSyncOverall(st.data.sync)
        if (overall === 'failed' || overall === 'partial') {
          toast(t('Sync finished with issues; click top status for details'), true)
        } else if (delta > 0) {
          toast(t('View refreshed (+{count} new)', { count: delta }))
        } else {
          toast(t('Sync completed'))
        }
      } else if (manual) {
        toast(delta > 0 ? t('View refreshed (+{count} new)', { count: delta }) : t('View refreshed'))
      } else if (hadData && delta > 0) {
        toast(t('Updated in background (+{count} new)', { count: delta }))
      }
    } catch (e) {
      if (data) {
        syncOffline = true
        renderSyncUi()
        if (manual) toast(t('Could not refresh: {message}', { message: String(e.message || e) }), true)
      } else {
        showState(
          stateHtml(
            t('Could not load Stars'),
            `<p>${esc(String(e.message || e))}</p><p>${esc(t('Check that the Portal is running, then retry.'))}</p>`,
            `<button type="button" class="lt-btn lt-btn-primary" data-retry="1">${esc(t('Retry'))}</button>`,
          ),
        )
      }
    } finally {
      refreshInFlight = false
      if (manual && refreshBtn) {
        refreshBtn.disabled = false
        refreshBtn.classList.remove('is-spinning')
        refreshBtn.removeAttribute('aria-busy')
      }
      if (queuedRefresh) {
        const next = queuedRefresh
        queuedRefresh = null
        void refreshState(next)
      } else {
        scheduleSyncTimers()
      }
    }
  }

  function applyStateError(st) {
    if (st.status === 'unconfigured') {
      showState(
        stateHtml(
          t('No store set up'),
          `<p>${esc(t('Tell the Panel where your Private Store is, in {path}:', { path: st.configPath }))}</p><pre><code>${esc('{ "storePath": "~/path/to/stars-private" }')}</code></pre><p>${esc(t('Then reload this page.'))}</p>`,
          `<button type="button" class="lt-btn" data-retry="1">${esc(t('Reload'))}</button>`,
        ),
      )
      return
    }
    showState(
      stateHtml(
        t('Could not read the store'),
        `<p>${esc(st.error?.message ?? '')}</p>${st.next ? `<p>${esc(t('Next step:'))} <code>${esc(st.next)}</code></p>` : ''}`,
        `<button type="button" class="lt-btn lt-btn-primary" data-retry="1">${esc(t('Retry'))}</button>`,
      ),
    )
  }

  async function triggerSync(scope) {
    if (!panel || !editable || syncSubmitting || data?.sync?.running) return
    if (scope === 'github' && !data?.sync?.canSyncGithub) return
    if (scope === 'full' && !data?.sync?.canSyncFull) return
    const targetHash = data?.sync?.targetHash
    if (!targetHash) return
    syncSubmitting = true
    // Prevent any GET that was already in flight before POST /api/sync from clearing syncSubmitting prematurely.
    syncAcceptedSeq = Number.MAX_SAFE_INTEGER
    renderSyncUi()
    try {
      await post('/api/sync', { scope, targetHash })
      syncAcceptedSeq = refreshSeq + 1
      toast(scope === 'github' ? t('Started GitHub sync…') : t('Started full sync…'))
      void refreshState({ manual: false, force: true })
    } catch (err) {
      if (err.code === 'sync-running') {
        syncAcceptedSeq = refreshSeq + 1
        toast(t('A sync is already running'))
        void refreshState({ manual: false, force: true })
      } else if (err.code === 'target-changed') {
        syncSubmitting = false
        syncAcceptedSeq = 0
        renderSyncUi()
        toast(t('Sync target changed; view refreshed. Click again to confirm.'), true)
        void refreshState({ manual: false, force: true })
      } else {
        syncSubmitting = false
        syncAcceptedSeq = 0
        renderSyncUi()
        toast(t('Could not start sync: {message}', { message: err.message }), true)
      }
    }
  }

  async function load() {
    if (!panel) {
      const siteData = cfg.data || { categories: [], items: [] }
      if (!siteData.items.length) return emptyStore()
      return hydrate(siteData)
    }
    showState(stateHtml(t('Loading…'), `<p>${esc(t('Reading the store.'))}</p>`))
    lastEtag = null
    await refreshState({ manual: false, force: true })
  }

  function hideContextMenu() {
    const menu = $('ctx-menu')
    if (menu) menu.hidden = true
  }

  function showContextMenu(it, x, y) {
    const menu = $('ctx-menu')
    if (!menu) return false
    const html = contextMenuHtml(it, { t, editable })
    if (!html) return false
    menu.innerHTML = html
    menu.hidden = false
    const pad = 8
    const left = Math.max(pad, Math.min(x, window.innerWidth - menu.offsetWidth - pad))
    const top = Math.max(pad, Math.min(y, window.innerHeight - menu.offsetHeight - pad))
    menu.style.left = `${left}px`
    menu.style.top = `${top}px`
    menu.querySelector('[role="menuitem"]')?.focus()
    return true
  }

  document.addEventListener('contextmenu', (e) => {
    if (e.shiftKey || !data) {
      hideContextMenu()
      return
    }
    const row = e.target.closest('.sw-row[data-select], .sw-rel-item[data-select]')
    if (!row) {
      hideContextMenu()
      return
    }
    const it = itemByKey.get(row.dataset.select)
    if (!it) return
    selectKey(it.key, false, true)
    if (showContextMenu(it, e.clientX, e.clientY)) e.preventDefault()
  })

  document.addEventListener('click', async (e) => {
    const inCtx = Boolean(e.target.closest('#ctx-menu'))
    if (inCtx) hideContextMenu()
    else if ($('ctx-menu') && !$('ctx-menu').hidden) hideContextMenu()
    const retry = e.target.closest('[data-retry]')
    if (retry) {
      load()
      return
    }
    const refreshView = e.target.closest('[data-refresh-view]')
    if (refreshView) {
      void refreshState({ manual: true, force: true })
      return
    }
    const syncScope = e.target.closest('[data-sync-scope]')
    if (syncScope) {
      void triggerSync(syncScope.dataset.syncScope)
      return
    }
    if (e.target.closest('[data-close-sync]')) {
      const pop = $('sync-popover')
      if (pop && typeof pop.hidePopover === 'function') pop.hidePopover()
      return
    }
    const src = e.target.closest('[data-src]')
    if (src && data) {
      state.source = src.dataset.src
      if (state.source === 'x') {
        state.lang = 'all'
        $('lang-select').value = 'all'
        if (state.status === 'archived') state.status = null
      }
      if (
        state.category !== null &&
        !items.some(
          (i) =>
            (state.source === 'all' || i.source === state.source) &&
            (state.category === NONE ? i.category === null : i.category === state.category),
        )
      ) {
        state.category = null
      }
      state.limit = 80
      renderSidebar()
      renderList()
      return
    }
    const cat = e.target.closest('[data-cat]')
    if (cat && data) {
      state.category = cat.dataset.cat === '' ? null : cat.dataset.cat
      if (state.category === NONE) state.status = null
      state.limit = 80
      renderSidebar()
      renderList()
      return
    }
    const stBtn = e.target.closest('[data-status]')
    if (stBtn && data) {
      state.status = state.status === stBtn.dataset.status ? null : stBtn.dataset.status
      if (state.category === NONE) state.category = null
      state.limit = 80
      renderSidebar()
      renderList()
      return
    }
    const lang = e.target.closest('[data-lang]')
    if (lang && data) {
      state.lang = state.lang === lang.dataset.lang ? 'all' : lang.dataset.lang
      $('lang-select').value = state.lang
      state.limit = 80
      renderSidebar()
      renderList()
      return
    }
    const tag = e.target.closest('[data-tag]')
    if (tag && data) {
      state.tag = state.tag === tag.dataset.tag ? null : tag.dataset.tag
      state.limit = 80
      $('mobile-modal').hidden = true
      renderSidebar()
      renderList()
      return
    }
    const topic = e.target.closest('[data-topic]')
    if (topic && data) {
      state.q = topic.dataset.topic
      $('q').value = state.q
      $('q-clear').hidden = false
      state.limit = 80
      $('mobile-modal').hidden = true
      renderList()
      return
    }
    const cp = e.target.closest('[data-copy]')
    if (cp) {
      navigator.clipboard?.writeText(cp.dataset.copy)
      toast(t('Copied to clipboard'))
      return
    }
    const sel = e.target.closest('[data-select]')
    if (sel && data) {
      selectKey(sel.dataset.select, false, Boolean(e.target.closest('a[href]')))
      return
    }
    const cl = e.target.closest('[data-clone]')
    if (cl) {
      navigator.clipboard?.writeText(`git clone ${cl.dataset.clone}.git`)
      toast(t('Copied git clone command'))
      return
    }
    const editBtn = e.target.closest('[data-edit]')
    if (editBtn && editable && data) {
      editingKey = editBtn.dataset.edit
      editSessionId++
      const it = itemByKey.get(editingKey)
      if (it) {
        renderInspector(it)
        const host = !$('mobile-modal').hidden ? $('mobile-sheet') : $('inspector')
        host.querySelector('select, input, textarea')?.focus()
      }
      return
    }
    const cancelBtn = e.target.closest('[data-cancel]')
    if (cancelBtn && data) {
      const key = cancelBtn.dataset.cancel
      finishEditing(() => renderInspector(itemByKey.get(key)))
      return
    }
    const unskipBtn = e.target.closest('[data-unskip]')
    if (unskipBtn && editable && data) {
      const id = unskipBtn.dataset.unskip
      const submitStoreHash = activeStoreHash
      if (!submitStoreHash) return
      unskipBtn.disabled = true
      try {
        await post('/api/unskip', { id, storeHash: submitStoreHash })
        mutationSeq = refreshSeq + 1
        lastEtag = null
        if (activeStoreHash === submitStoreHash) {
          pendingData = null
          data.skipped = (data.skipped || []).filter((s) => s.id !== id)
          renderSkipped()
        }
        toast(t('{id} is no longer skipped. The next X collection stores it as pending.', { id }))
        void refreshState({ manual: false, force: true })
      } catch (err) {
        if (unskipBtn.isConnected) unskipBtn.disabled = false
        if (err.code === 'store-changed') {
          toast(t('Store changed; view refreshed. Try again if needed.'), true)
          void refreshState({ manual: false, force: true })
        } else {
          toast(t('Could not unskip: {message}', { message: err.message }), true)
        }
      }
      return
    }
    const clr = e.target.closest('[data-clear]')
    if (clr && data) {
      const k = clr.dataset.clear
      if (k === 'cat') state.category = null
      if (k === 'src') state.source = 'all'
      if (k === 'lang') {
        state.lang = 'all'
        $('lang-select').value = 'all'
      }
      if (k === 'tag') state.tag = null
      if (k === 'status') state.status = null
      if (k === 'q') {
        state.q = ''
        $('q').value = ''
        $('q-clear').hidden = true
      }
      renderSidebar()
      renderList()
      return
    }
    if (e.target.closest('[data-reset]') && data) {
      resetAll()
      return
    }
    if (e.target.closest('[data-more]') && data) {
      state.limit += 80
      renderList()
      return
    }
    if (e.target.closest('[data-close-mobile]')) {
      $('mobile-modal').hidden = true
      if (editingKey) finishEditing(() => renderInspector(itemByKey.get(state.selectedKey)))
      return
    }
  })

  document.addEventListener('dblclick', (e) => {
    const row = e.target.closest('.sw-row[data-select]')
    if (!row || !data || e.target.closest('a, button')) return
    const it = itemByKey.get(row.dataset.select)
    const href = it ? safeUrl(it.url) : null
    if (href) window.open(href, '_blank', 'noopener,noreferrer')
  })

  document.addEventListener('submit', async (e) => {
    const form = e.target.closest('[data-edit-form]')
    if (!form || !editable || !data) return
    e.preventDefault()
    const key = form.dataset.key
    const item = itemByKey.get(key)
    if (!item) return
    const values = Object.fromEntries(new FormData(form))
    const change = formChange(item, values)
    if (!Object.keys(change).length) {
      finishEditing(() => renderInspector(item))
      return
    }
    const submitStoreHash = activeStoreHash
    const submitSession = editSessionId
    if (!submitStoreHash) return
    for (const b of form.querySelectorAll('button')) b.disabled = true
    try {
      const r = await post('/api/override', { id: item.key, storeHash: submitStoreHash, ...change })
      mutationSeq = refreshSeq + 1
      lastEtag = null
      const sameSession = activeStoreHash === submitStoreHash && editSessionId === submitSession
      if (sameSession) {
        const c = r.classification
        Object.assign(item, {
          category: c.category,
          tags: c.tags,
          summary: c.summary,
          visibility: c.visibility,
          needsReview: c.needsReview,
          locked: c.locked,
        })
        editingKey = null
        editSessionId++
        pendingData = null
        renderSidebar()
        renderList()
      }
      toast(t('Saved and Locked: {name}', { name: item.title }))
      void refreshState({ manual: false, force: true })
    } catch (err) {
      if (form.isConnected) {
        for (const b of form.querySelectorAll('button')) b.disabled = false
      }
      if (err.code === 'store-changed') {
        toast(t('Store changed; draft kept and not saved. Cancel to load the new store.'), true)
      } else {
        toast(t('Could not save: {message}', { message: err.message }), true)
      }
    }
  })

  $('toggle-nav').onclick = () => {
    const collapsed = $('workspace').classList.toggle('is-collapsed')
    try {
      localStorage.setItem('stars_nav_collapsed', collapsed ? '1' : '0')
    } catch {}
  }
  $('brand-home').onclick = (e) => {
    e.preventDefault()
    if (data) resetAll()
  }
  $('q').oninput = (e) => {
    state.q = e.target.value
    state.limit = 80
    $('q-clear').hidden = !state.q
    if (data) renderList()
  }
  $('q-clear').onclick = () => {
    state.q = ''
    $('q').value = ''
    $('q-clear').hidden = true
    if (data) renderList()
    $('q').focus()
  }
  $('lang-select').onchange = (e) => {
    state.lang = e.target.value
    state.limit = 80
    if (data) {
      renderSidebar()
      renderList()
    }
  }
  $('sort-select').onchange = (e) => {
    state.sort = e.target.value
    state.limit = 80
    if (data) renderList()
  }
  $('mobile-modal').onclick = (e) => {
    if (e.target === $('mobile-modal')) {
      $('mobile-modal').hidden = true
      if (editingKey) finishEditing(() => renderInspector(itemByKey.get(state.selectedKey)))
    }
  }
  if ($('refresh-btn')) {
    $('refresh-btn').onclick = () => {
      void refreshState({ manual: true, force: true })
    }
  }
  if ($('sync-popover')) {
    $('sync-popover').addEventListener('toggle', (e) => {
      const open = e.newState === 'open'
      $('sync-btn')?.setAttribute('aria-expanded', String(open))
      if (open) {
        renderSyncUi()
        if (Date.now() - lastCheckedAt >= 3000) void refreshState({ manual: false, force: false })
      }
    })
  }
  if (panel) {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        clearSyncTimers()
      } else if (data) {
        scheduleSyncTimers()
        if (Date.now() - lastCheckedAt >= 5000) void refreshState({ manual: false, force: false })
      }
    })
    window.addEventListener('focus', () => {
      if (data && Date.now() - lastCheckedAt >= 5000) void refreshState({ manual: false, force: false })
    })
  }
  $('list-body').addEventListener('scroll', hideContextMenu, { passive: true })
  window.addEventListener('resize', hideContextMenu)
  window.addEventListener('blur', hideContextMenu)

  document.addEventListener('keydown', (e) => {
    const menu = $('ctx-menu')
    if (menu && !menu.hidden) {
      if (e.key === 'Escape') {
        e.preventDefault()
        hideContextMenu()
        return
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const items = [...menu.querySelectorAll('[role="menuitem"]')]
        if (items.length) {
          const cur = items.indexOf(document.activeElement)
          const next = e.key === 'ArrowDown' ? (cur + 1) % items.length : (cur - 1 + items.length) % items.length
          items[next].focus()
        }
        return
      }
    }
    const tag = document.activeElement?.tagName
    const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault()
      $('q').focus()
      $('q').select()
      return
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
      e.preventDefault()
      $('toggle-nav').click()
      return
    }
    if (e.key === '/' && !inInput && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault()
      $('q').focus()
      return
    }
    if (e.key === 'Escape') {
      if ($('sync-popover')?.matches?.(':popover-open')) return
      if (!$('mobile-modal').hidden) {
        $('mobile-modal').hidden = true
        if (editingKey) finishEditing(() => renderInspector(itemByKey.get(state.selectedKey)))
      } else if (editingKey) {
        const key = editingKey
        finishEditing(() => renderInspector(itemByKey.get(key)))
      } else if (inInput) document.activeElement.blur()
      return
    }
    const active = document.activeElement
    const onInteractive = Boolean(
      active &&
        active !== document.body &&
        active.closest?.('button, a, summary, [role="button"], [role="menuitem"], [role="dialog"], [popover]'),
    )
    const syncPopOpen = Boolean($('sync-popover')?.matches?.(':popover-open'))
    if (inInput || onInteractive || syncPopOpen || state.view !== 'items' || !currentList.length) return
    const maxVisible = Math.min(currentList.length, state.limit)
    const idx = currentList.findIndex((x) => x.key === state.selectedKey)
    if (e.key === 'j' || e.key === 'ArrowDown') {
      e.preventDefault()
      const next = currentList[Math.min(maxVisible - 1, Math.max(0, idx) + 1)]
      if (next) selectKey(next.key, true)
    } else if (e.key === 'k' || e.key === 'ArrowUp') {
      e.preventDefault()
      const prev = currentList[Math.max(0, idx - 1)]
      if (prev) selectKey(prev.key, true)
    } else if ((e.key === 'o' || e.key === 'Enter') && state.selectedKey) {
      const it = itemByKey.get(state.selectedKey)
      const href = it ? safeUrl(it.url) : null
      if (href) window.open(href, '_blank', 'noopener,noreferrer')
    } else if (e.key === 'c' && state.selectedKey) {
      const it = itemByKey.get(state.selectedKey)
      const href = it ? safeUrl(it.url) : null
      if (href) {
        navigator.clipboard?.writeText(href)
        toast(t('Copied {name}', { name: it.title }))
      }
    }
  })

  window.addEventListener('hashchange', () => {
    if (data) showView()
  })

  load()
}

if (typeof document !== 'undefined') {
  const bootEl = document.getElementById('starsieve-boot')
  if (bootEl) mountSplitPortal(JSON.parse(bootEl.textContent))
}
