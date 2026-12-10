// The ego-browser side of the X collector: each call is one `ego-browser nodejs` script on its own task space,
// created on the Default profile (the one logged in to X) and always finished. No model ever drives it (ADR 0003).
import { spawn } from 'node:child_process'
import { assertLoggedIn, LIST_URL, type OpenXBrowser, type RawRow, type XBrowser, type XList } from './x.ts'

const MARK = '@@starsieve-json@@'
const PROFILE_ID = 'Default'
const CALL_TIMEOUT_MS = 120_000

export class BrowserError extends Error {}

/** Runs one script; it must print one `MARK <json>` line. Other output (notices) is ignored. */
async function runScript(body: string): Promise<Record<string, unknown>> {
  const script = `const out = (v) => console.log(${JSON.stringify(MARK)} + JSON.stringify(v));
try {
${body}
} catch (e) {
  out({ error: String(e && e.message ? e.message : e) });
}
`
  const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (done, fail) => {
      const child = spawn('ego-browser', ['nodejs'], { stdio: ['pipe', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => child.kill('SIGTERM'), CALL_TIMEOUT_MS)
      child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d))
      child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d))
      child.on('error', (e) => {
        clearTimeout(timer)
        fail(new BrowserError(`cannot start ego-browser: ${e.message}`))
      })
      child.on('close', (c) => {
        clearTimeout(timer)
        done({ code: c, stdout, stderr })
      })
      child.stdin.end(script)
    },
  )
  // ego-browser prints the script's console.log on stderr; look in both.
  const line = `${stdout}\n${stderr}`.split('\n').findLast((l) => l.startsWith(MARK))
  if (!line) {
    const tail = `${stderr}\n${stdout}`.trim().split('\n').slice(-5).join('\n')
    throw new BrowserError(`ego-browser nodejs exited with ${code} and no result${tail ? `: ${tail}` : ''}`)
  }
  const value = JSON.parse(line.slice(MARK.length)) as Record<string, unknown>
  if (typeof value.error === 'string') throw new BrowserError(`ego-browser: ${value.error}`)
  return value
}

/**
 * Page-side: every top-level article on screen as a RawRow. Runs inside the page.
 * Supports both X's legacy DOM (data-testid + <time>) and X's newer DOM (nested <article> for quoted posts,
 * div[lang][dir="auto"] for body text, no data-testid or <time>).
 */
const EXTRACT = `() => {
  const STATUS_RE = /^\\/[^/]+\\/status\\/\\d+$/;
  const MEDIA_SRC_RE = /pbs\\.twimg\\.com\\/(?:media|amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)\\//;
  const readText = (el) => {
    if (!el) return "";
    if (!el.querySelector("button")) return (el.innerText || "").trim();
    const clone = el.cloneNode(true);
    for (const b of clone.querySelectorAll("button")) b.remove();
    for (const br of clone.querySelectorAll("br")) br.replaceWith("\\n");
    for (const img of clone.querySelectorAll("img[alt]")) img.replaceWith(img.getAttribute("alt") || "");
    return (clone.textContent || "").trim();
  };
  return [...document.querySelectorAll("article")]
    .filter((a) => !a.parentElement?.closest("article"))
    .map((a) => {
      const own = (el) => !!el && el.closest("article") === a;
      const ownLinks = [...a.querySelectorAll("a[href]")].filter(own);
      const hrefs = ownLinks.map((x) => x.getAttribute("href"));
      const ownTime = [...a.querySelectorAll("time")].find(own) ?? null;
      const legacyTimeHref = ownTime?.closest("a")?.getAttribute("href") ?? null;
      const fallbackTimeLink = ownLinks.find(
        (l) => STATUS_RE.test(l.getAttribute("href") || "") && !l.querySelector("img") && (l.innerText || "").trim().length > 0,
      );
      const timeHref = legacyTimeHref ?? fallbackTimeLink?.getAttribute("href") ?? null;
      const ownHref = (timeHref && STATUS_RE.test(timeHref)) ? timeHref : (hrefs.find((h) => STATUS_RE.test(h || "")) ?? null);
      const textEl =
        [...a.querySelectorAll('[data-testid="tweetText"]')].find(own) ??
        [...a.querySelectorAll('div[lang][dir="auto"]')].find(own) ??
        null;
      const legacyCover = [...a.querySelectorAll('[data-testid="article-cover-image"]')].find(own) ?? null;
      const newCover = [...a.querySelectorAll('img[alt="Article cover image"]')].find(own) ?? null;
      const articleCardLink =
        newCover?.closest("a") ??
        (ownHref
          ? ownLinks.find((l) => l.getAttribute("href") === ownHref && l.querySelector("img") && l.querySelector('div[dir="auto"]'))
          : null) ??
        null;
      const article = (() => {
        if (legacyCover && legacyCover.parentElement) {
          const card = legacyCover.parentElement;
          return [...card.querySelectorAll("*")]
            .filter((e) => !legacyCover.contains(e) && e.children.length === 0 && (e.innerText || "").trim())
            .map((e) => e.innerText.trim());
        }
        if (!articleCardLink) return [];
        return [...articleCardLink.querySelectorAll('div[dir="auto"]')]
          .filter((d) => {
            if (!own(d) || !(d.innerText || "").trim()) return false;
            const ancestor = d.parentElement?.closest('div[dir="auto"]');
            return !ancestor || !articleCardLink.contains(ancestor);
          })
          .map((d) => d.innerText.trim());
      })();
      const hasMediaElement =
        [...a.querySelectorAll('[data-testid="tweetPhoto"],[data-testid="videoPlayer"],[data-testid="videoComponent"],video')].some(own) ||
        [...a.querySelectorAll("img")].some((img) => {
          if (!own(img) || img === newCover || (articleCardLink && articleCardLink.contains(img))) return false;
          return MEDIA_SRC_RE.test(img.getAttribute("src") || "");
        });
      return {
        hrefs,
        timeHref,
        datetime: ownTime?.getAttribute("datetime") ?? null,
        text: readText(textEl),
        hasMediaElement,
        article,
      };
    });
}`

/** Page-side empty-list detector: supports legacy `[data-testid="emptyState"]` and X's newer timeline empty card. */
const EMPTY_STATE_EXPR = `(() => {
  if (document.querySelector('[data-testid="emptyState"]')) return true;
  if (document.querySelector("article")) return false;
  if (document.querySelector('[role="progressbar"]')) return false;
  if (!document.querySelector('[role="tab"][aria-selected="true"]')) return false;
  const section = document.querySelector("main section");
  if (!section) return false;
  const hasHeading = [...section.querySelectorAll("h1, h2, h3")].some(
    (h) => !h.classList.contains("sr-only") && (h.innerText || "").trim().length > 0,
  );
  const hasDesc = [...section.querySelectorAll("p")].some((p) => (p.innerText || "").trim().length > 0);
  const hasActionBtn = !!section.querySelector("button");
  return hasHeading && hasDesc && !hasActionBtn;
})()`

const resume = (spaceId: number) => `const task = await taskSpace(${spaceId});
const page = task.page("p1");`

function loadScript(spaceId: number, list: XList): string {
  const url = LIST_URL[list]
  const path = new URL(url).pathname
  return `${resume(spaceId)}
let lastError;
for (let attempt = 1; attempt <= 3; attempt++) {
  try {
    await page.goto(${JSON.stringify(url)}, { timeout: 30000 });
    lastError = undefined;
    break;
  } catch (e) {
    lastError = e;
    await page.waitForTimeout(2000 * attempt);
  }
}
if (lastError) throw new Error("cannot open ${url} after 3 tries: " + (lastError.message ?? lastError));
let ready = true;
await page.waitForFunction(
  () => document.querySelector("article") || ${EMPTY_STATE_EXPR} || /^\\/(i\\/jf\\/|i\\/flow\\/login|login|logout)/.test(location.pathname),
  undefined,
  { timeout: 20000 },
).catch(() => { ready = false; });
const state = await page.evaluate(() => {
  const tabs = [...document.querySelectorAll('[role="tab"]')];
  const selectedIdx = tabs.findIndex((t) => t.getAttribute("aria-selected") === "true");
  const selected = selectedIdx >= 0 ? tabs[selectedIdx] : null;
  return {
    url: location.href,
    empty: ${EMPTY_STATE_EXPR},
    selectedTab: selected?.getAttribute("href") ?? null,
    selectedTabIndex: selectedIdx,
  };
});
out({ ready, ...state, expectedTab: ${JSON.stringify(path)}, rows: await page.evaluate(${EXTRACT}) });`
}

function scrollScript(spaceId: number): string {
  return `${resume(spaceId)}
const size = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
await page.mouse.move(Math.round(size.w / 2), Math.round(size.h / 2));
await page.mouse.wheel(0, 2500);
await page.waitForTimeout(1500);
out({ url: await page.url(), rows: await page.evaluate(${EXTRACT}) });`
}

/** Opens a new task space on the Default profile; every method below reuses it by id. */
export const openEgoBrowser: OpenXBrowser = async () => {
  const opened = await runScript(`const task = await taskSpace("starsieve x " + Date.now(), { profileId: ${JSON.stringify(PROFILE_ID)} });
out({ spaceId: task.spaceId });`)
  const spaceId = opened.spaceId
  if (typeof spaceId !== 'number') throw new BrowserError('ego-browser did not return a task space id')

  const browser: XBrowser = {
    async load(list) {
      const r = await runScript(loadScript(spaceId, list))
      const url = String(r.url)
      assertLoggedIn(url)
      if (r.ready !== true) {
        throw new BrowserError(`${url} showed neither posts nor an empty list within 20 s; X may not have loaded`)
      }
      if (typeof r.selectedTab === 'string' && r.selectedTab !== r.expectedTab) {
        throw new BrowserError(`${url}: selected tab is ${r.selectedTab}, expected ${String(r.expectedTab)}`)
      }
      if (list === 'likes' && r.selectedTab === null && r.selectedTabIndex === 0) {
        throw new BrowserError(`${url}: Bookmarks tab is selected instead of Likes`)
      }
      return { rows: (r.rows as RawRow[]) ?? [], empty: r.empty === true }
    },
    async scroll() {
      const r = await runScript(scrollScript(spaceId))
      assertLoggedIn(String(r.url))
      return (r.rows as RawRow[]) ?? []
    },
    async close() {
      await runScript(`const task = await taskSpace(${spaceId});
await task.finish({ keep: [] });
out({ finished: true });`)
    },
  }
  return browser
}
