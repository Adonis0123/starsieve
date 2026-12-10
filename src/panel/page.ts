// The one split-workspace page for the Panel and the public site: compact topbar, 3-pane master-detail workspace,
// boot JSON, and the inlined portal.css + client.js. Colors and shared controls (.lt-*) come from the Portal's
// /_shared/local-tools.css; the site cannot reach the Portal, so `site build` passes that stylesheet's text to inline.
import { readFileSync } from 'node:fs'
import { dictFor, type Lang, translator, ZH } from './i18n.ts'
import type { SiteData } from './view.ts'

const PORTAL_CSS = readFileSync(new URL('./portal.css', import.meta.url), 'utf8')
if (/<\/style/i.test(PORTAL_CSS)) throw new Error('portal.css must not contain "</style"; it is inlined into a page')

const CLIENT = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
if (/<\/script/i.test(CLIENT)) throw new Error('client.js must not contain "</script"; it is inlined into a page')

export const PAGE_CSS = PORTAL_CSS

export interface PageOptions {
  mode: 'panel' | 'site'
  /** `auto` (site only): the browser language picks, at load time. */
  lang: Lang | 'auto'
  /** `data-lt-theme` on <html>. */
  scheme: 'auto' | 'light' | 'dark'
  /** Panel: accepted for Portal contract compatibility; the split-workspace always renders its compact topbar. */
  headerBar?: boolean
  /** Panel: CSP nonce for the scripts. */
  nonce?: string
  /** Panel: the handler's basePath and per-instance token. */
  base?: string
  token?: string
  /** Site: the Portal stylesheet's text, inlined because the Portal is not there. */
  sharedCss?: string
  /** Site: the cards, from the Public Projection. */
  data?: SiteData
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/** JSON inside <script type="application/json">: `<` escaped so no text can close the element. */
function inlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

export function renderPage(o: PageOptions): string {
  const t = translator(o.lang === 'auto' ? 'en' : o.lang)
  const site = o.mode === 'site'
  const panel = !site
  const nonce = o.nonce ? ` nonce="${esc(o.nonce)}"` : ''
  const boot = {
    mode: o.mode,
    lang: o.lang,
    dict: o.lang === 'auto' ? {} : dictFor(o.lang),
    ...(o.lang === 'auto' ? { dicts: { zh: ZH } } : {}),
    base: o.base ?? '',
    token: o.token ?? '',
    ...(site ? { data: o.data } : {}),
  }
  const styles = site
    ? `<style>\n${(o.sharedCss ?? '').replace(/<\/style/gi, '<\\/style')}\n</style>`
    : '<link rel="stylesheet" href="/_shared/local-tools.css">'
  // In a same-origin iframe the Portal's nav script is out of reach, so the Panel loads the tooltip script itself.
  const tips = site ? '' : `<script${nonce} src="/_shared/local-tools.js"></script>`
  const panelSync = panel
    ? `<div class="sw-sync-wrap" id="sync-wrap" hidden>
      <button class="lt-btn lt-btn-sm sw-sync-btn" id="sync-btn" type="button" popovertarget="sync-popover" aria-expanded="false" data-tip="${esc(t('View sync status and trigger updates'))}" data-i18n-tip="View sync status and trigger updates">
        <span class="sw-sync-dot" id="sync-dot" aria-hidden="true"></span>
        <svg class="sw-spin" id="sync-spin" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true" hidden><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>
        <span class="sw-sync-label" id="sync-label"></span>
      </button>
      <button class="lt-btn lt-btn-icon sw-refresh-btn" id="refresh-btn" type="button" data-tip="${esc(t('Reload local store data'))}" data-i18n-tip="Reload local store data" aria-label="${esc(t('Refresh view'))}" data-i18n-aria-label="Refresh view">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>
      </button>
    </div>`
    : ''
  const panelSyncPopover = panel
    ? `<div class="sw-sync-popover" id="sync-popover" popover="auto" role="dialog" aria-label="${esc(t('Sync status'))}" data-i18n-aria-label="Sync status"></div>`
    : ''
  const htmlLang = o.lang === 'zh' ? 'zh-CN' : 'en'
  const panelViews = panel
    ? `<nav class="lt-segmented" id="view-tabs" role="tablist" aria-label="${esc(t('Views'))}" data-i18n-aria-label="Views" hidden>
      <a class="lt-seg-item" role="tab" href="#items" data-view="items" aria-selected="true"><span data-i18n="Items">${esc(t('Items'))}</span></a>
      <a class="lt-seg-item" role="tab" href="#skipped" data-view="skipped" aria-selected="false"><span data-i18n="Skipped">${esc(t('Skipped'))}</span> <span class="lt-count" id="skipped-count">0</span></a>
    </nav>`
    : ''

  return `<!DOCTYPE html>
<html lang="${htmlLang}" data-lt-theme="${esc(o.scheme)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title data-i18n="Stars">${esc(t('Stars'))}</title>
${styles}
<style>${PORTAL_CSS}</style>
</head>
<body>
<header class="sw-topbar">
  <div class="sw-topbar-inner">
    <button class="lt-btn lt-btn-icon" id="toggle-nav" type="button" data-tip="${esc(t('Toggle sidebar (⌘B)'))}" data-i18n-tip="Toggle sidebar (⌘B)" aria-label="${esc(t('Toggle sidebar'))}" data-i18n-aria-label="Toggle sidebar">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="6" x2="20" y2="6"/><line x1="7" y1="12" x2="17" y2="12"/><line x1="10" y1="18" x2="14" y2="18"/></svg>
    </button>
    <a class="sw-brand" href="#items" id="brand-home">
      <span class="sw-brand-dot"></span>
      <span data-i18n="Stars">${esc(t('Stars'))}</span>
    </a>
    ${panelViews}
    <div class="lt-segmented" role="group" aria-label="${esc(t('Source'))}" data-i18n-aria-label="Source" id="source-seg">
      <button class="lt-seg-item" type="button" data-src="all" aria-pressed="true"><span data-i18n="All">${esc(t('All'))}</span> <span class="lt-count" id="cnt-all"></span></button>
      <button class="lt-seg-item" type="button" data-src="github" aria-pressed="false">GitHub <span class="lt-count" id="cnt-gh"></span></button>
      <button class="lt-seg-item" type="button" data-src="x" aria-pressed="false">X <span class="lt-count" id="cnt-x"></span></button>
    </div>
    <div class="sw-search">
      <svg class="sw-search-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
      <input class="lt-field sw-search-input" id="q" type="search" placeholder="${esc(t('Search repos, summaries, tags, language or topics…'))}" data-i18n-placeholder="Search repos, summaries, tags, language or topics…" aria-label="${esc(t('Search'))}" data-i18n-aria-label="Search" autocomplete="off">
      <span class="sw-search-right">
        <button class="lt-btn lt-btn-icon sw-clear" id="q-clear" type="button" hidden aria-label="${esc(t('Clear search'))}" data-i18n-aria-label="Clear search">×</button>
        <span class="sw-kbd">/</span>
      </span>
    </div>
    ${panelSync}
  </div>
</header>

<section class="sw-panel-shell" id="state-view"${site ? ' hidden' : ''}><noscript><p class="sw-state">${esc(t('This page needs JavaScript.'))}</p></noscript></section>

<div class="sw-workspace" id="workspace"${panel ? ' hidden' : ''}>
  <aside class="sw-scroll sw-pane-nav" id="pane-nav" aria-label="${esc(t('Filters'))}" data-i18n-aria-label="Filters">
    <div>
      <div class="sw-side-h">
        <span data-i18n="Category">${esc(t('Category'))}</span>
        <span class="lt-badge is-accent" id="cat-scope-badge" hidden></span>
      </div>
      <div class="sw-nav-group" id="cat-list"></div>
    </div>
    <div class="sw-side-extra" id="status-section">
      <div class="sw-side-h"><span data-i18n="Status">${esc(t('Status'))}</span></div>
      <div class="sw-nav-group" id="status-list"></div>
    </div>
    <div class="sw-side-extra" id="tag-section">
      <div class="sw-side-h"><span data-i18n="Top tags">${esc(t('Top tags'))}</span></div>
      <div class="sw-tag-cloud" id="tag-cloud"></div>
    </div>
    <div class="sw-side-extra" id="lang-section">
      <div class="sw-side-h"><span data-i18n="Languages">${esc(t('Languages'))}</span></div>
      <div class="sw-nav-group" id="lang-list"></div>
    </div>
    ${panel ? '<div class="sw-side-extra sw-reach" id="reach" hidden></div>' : ''}
  </aside>

  <main class="sw-pane-list">
    <div class="sw-list-bar">
      <div class="sw-bar-group">
        <span class="sw-result-cnt" id="result-cnt" aria-live="polite"></span>
        <div class="sw-chip-row" id="active-chips"></div>
      </div>
      <div class="sw-bar-group">
        <select class="lt-field" id="lang-select" aria-label="${esc(t('Language'))}" data-i18n-aria-label="Language"></select>
        <select class="lt-field" id="sort-select" aria-label="${esc(t('Sort'))}" data-i18n-aria-label="Sort">
          <option value="recent" data-i18n="Recently added">${esc(t('Recently added'))}</option>
          <option value="stars" data-i18n="Most stars">${esc(t('Most stars'))}</option>
          <option value="name" data-i18n="Name A–Z">${esc(t('Name A–Z'))}</option>
        </select>
      </div>
    </div>
    <div class="sw-list-body" id="list-body"></div>
    <div class="sw-list-foot">
      <span data-i18n="j / k navigate · o open · c copy link">${esc(t('j / k navigate · o open · c copy link'))}</span>
      <span data-i18n="/ search · ⌘B sidebar">${esc(t('/ search · ⌘B sidebar'))}</span>
    </div>
  </main>

  <aside class="sw-scroll sw-pane-inspector" id="inspector"></aside>
</div>

${panel ? '<section class="sw-panel-shell" id="view-skipped" hidden></section>' : ''}

<div class="sw-backdrop" id="mobile-modal" hidden>
  <div class="sw-sheet" id="mobile-sheet"></div>
</div>
${panelSyncPopover}
<div class="lt-menu sw-ctx-menu" id="ctx-menu" role="menu" hidden></div>
<div class="lt-open-toast" id="toast" role="status" aria-live="polite" hidden></div>

<script type="application/json" id="starsieve-boot">${inlineJson(boot)}</script>
${tips}
<script type="module"${nonce}>
${CLIENT}
</script>
</body>
</html>
`
}
