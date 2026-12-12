// Shared helpers for the hill-climb specs (TensorBank's e2e/tests/hc.ts, ported to TensorSquare's owner app). Everything
// here finds things by role, accessible name or visible text, never by CSS class, so the checks survive a redesign.
// The demo has a TensorBank beside the Square, and the pages the S0-S8 builds added; one registry of the
// captured pages (PAGES) drives the screenshots, axe and the phone's no-sideways-scroll check, so every captured page is
// checked.
import { test as base, type Locator, type Page, type Route, type TestInfo } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Every spec's `test`: Playwright's, with the demo's shared state kept as it started. The Square keeps the navigation's
 * arrangement, folded sections included, on the server (PUT /api/v1/ui/nav): a test that opens a folded section (the
 * explorer, a screenshot) would otherwise change what every later page load and every other test starts from. The save is
 * answered as the server answers it (the arrangement sent back), without reaching the demo.
 */
export const test = base.extend<{ keepNav: void; readOnly: void }>({
  keepNav: [
    async ({ page }, use) => {
      await page.route('**/api/v1/ui/nav', (route) => {
        if (route.request().method() !== 'PUT') return route.fallback();
        const body = (route.request().postDataJSON() ?? {}) as { nav?: unknown };
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ nav: body.nav ?? null }) });
      });
      await use();
    },
    { auto: true },
  ],
  /**
   * The main pass leaves Today as the demo started it: two pages write as they are viewed, and Today then shows
   * less, depending on which test ran first: a hand-off's page marks it seen (POST /api/v1/handoffs/<id>/seen), an
   * assistant's page acknowledges its switch-offs (POST /api/v1/assistant-changes/ack). In the main pass those two are
   * answered here, never reaching the demo. Every other request goes through (other view-time POSTs are reads:
   * TensorBank's policy preview, a feed's refresh from TensorBank). The flows pass (which does things for real) is left
   * alone.
   */
  readOnly: [
    async ({ page }, use) => {
      if (process.env.TS_E2E_PHASE !== 'flows') {
        await page.route(
          (u) => /^\/api\/v1\/handoffs\/[^/]+\/seen$/.test(u.pathname) || u.pathname === '/api/v1/assistant-changes/ack',
          (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 200, contentType: 'application/json', body: '{"seen":true,"acknowledged":0}' }) : route.fallback()),
        );
      }
      await use();
    },
    { auto: true },
  ],
});
export { expect } from '@playwright/test';

/** e2e/out/<sub...>, created on demand. */
export function outDir(info: TestInfo, ...sub: string[]): string {
  const d = path.resolve(info.project.testDir, '..', 'out', ...sub);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

export function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

/** The viewport a project stands for (the flows projects run at the same two sizes). */
export const isPhone = (info: TestInfo): boolean => /phone/.test(info.project.name);

// ---- The demo's named fixtures (dev/demo-hc.mjs: GET /__hc/ids) ---------------------------------------------------------

export interface Ids {
  agents: Record<string, string>;
  cards: { open: string[]; decided: string; declined: string };
  handoffs: { waiting: string; held: string; rejected: string; returned: string };
  feed: string;
  records: { published: string[]; blocked: string; held: string; waiting: string[] };
  bank: { digest1: string; digest2: string; collectorPolicy: string; digestPolicy: string };
  helpers: { revoked: string; live: string };
  oauthClient: string;
  work: Record<string, string>;
  /** TensorHall's plans (H3): in force (a loop), in force (a fan-out with a trust ladder), a draft. */
  hall?: { active: string; fanout: string; draft: string };
}

let idsCache: Ids | null = null;
export async function fixtureIds(page: Page): Promise<Ids> {
  if (idsCache) return idsCache;
  const r = await page.request.get('/__hc/ids');
  if (!r.ok()) throw new Error(`/__hc/ids: HTTP ${r.status()}`);
  idsCache = (await r.json()) as Ids;
  return idsCache;
}

/** A fresh sign-in request from the demo's ChatGPT app (one lasts ten minutes): its id. */
export async function freshOAuthRequest(page: Page): Promise<string> {
  const r = await page.request.get('/__hc/oauth-request');
  if (!r.ok()) throw new Error(`/__hc/oauth-request: HTTP ${r.status()} ${await r.text()}`);
  return ((await r.json()) as { id: string }).id;
}

/**
 * A page's address with its fixtures filled in: {agent:<name>}, {card:open0|open1|open2|decided|declined},
 * {handoff:<state>}, {feed}, {record:waiting0|...}, {bank:<key>}, {oauth} (a fresh sign-in request).
 */
export async function resolveUrl(page: Page, url: string): Promise<string> {
  if (!url.includes('{')) return url;
  const ids = await fixtureIds(page);
  const parts = await Promise.all(
    url.split(/(\{[^}]+\})/).map(async (part) => {
      const m = /^\{([a-z]+)(?::([A-Za-z0-9]+))?\}$/.exec(part);
      if (!m) return part;
      const [, kind, key = ''] = m;
      const indexed = (list: string[], k: string) => list[Number(/\d+$/.exec(k)?.[0] ?? 0)]!;
      const v =
        kind === 'agent' ? ids.agents[key]
        : kind === 'card' ? (key.startsWith('open') ? indexed(ids.cards.open, key) : (ids.cards as unknown as Record<string, string>)[key])
        : kind === 'handoff' ? (ids.handoffs as unknown as Record<string, string>)[key]
        : kind === 'feed' ? ids.feed
        : kind === 'record' ? (key.startsWith('waiting') ? indexed(ids.records.waiting, key) : (ids.records as unknown as Record<string, string>)[key])
        : kind === 'bank' ? (ids.bank as unknown as Record<string, string>)[key]
        : kind === 'oauth' ? await freshOAuthRequest(page)
        : kind === 'hallplan' ? (ids.hall as Record<string, string> | undefined)?.[key]
        : undefined;
      if (!v) throw new Error(`no fixture for ${part} in ${url}`);
      return encodeURIComponent(v);
    }),
  );
  return parts.join('');
}

// ---- Settling: wait until the page has no requests in flight for a short quiet spell. -------------------------------

const TRACKED = new Set(['document', 'fetch', 'xhr', 'script', 'stylesheet']);
const trackers = new WeakMap<Page, { inflight: Set<unknown>; last: number }>();

function track(page: Page): { inflight: Set<unknown>; last: number } {
  let s = trackers.get(page);
  if (s) return s;
  const state = { inflight: new Set<unknown>(), last: Date.now() };
  trackers.set(page, state);
  page.on('request', (r) => {
    if (!TRACKED.has(r.resourceType())) return;
    state.inflight.add(r);
    state.last = Date.now();
  });
  const done = (r: unknown) => {
    if (state.inflight.delete(r)) state.last = Date.now();
  };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  // A navigation abandons whatever the old document had in flight.
  page.on('framenavigated', (f) => {
    if (f === page.mainFrame()) state.inflight.clear();
  });
  return state;
}

/** Waits until no document/script/API request has been in flight for quietMs (at most maxMs). */
export async function settle(page: Page, quietMs = 200, maxMs = 6000): Promise<void> {
  const s = track(page);
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    if (s.inflight.size === 0 && Date.now() - s.last >= quietMs) return;
    await page.waitForTimeout(25);
  }
}

/** Opens a path and waits for the app shell's main landmark; throws if the page doesn't load. */
export async function open(page: Page, url: string, opts: { maxSettleMs?: number } = {}): Promise<void> {
  track(page);
  const res = await page.goto(await resolveUrl(page, url), { waitUntil: 'domcontentloaded' });
  if (!res) throw new Error(`${url}: no response`);
  if (res.status() >= 400) throw new Error(`${url}: HTTP ${res.status()}`);
  await page.getByRole('main').first().waitFor({ state: 'visible', timeout: 20_000 });
  await settle(page, 200, opts.maxSettleMs ?? 6000);
}

/** After a click that may load another app (TensorBank is a full page load): waits for its main landmark and a quiet spell. */
export async function landed(page: Page, quietMs = 200): Promise<void> {
  await page.waitForLoadState('domcontentloaded').catch(() => undefined);
  await page.getByRole('main').first().waitFor({ state: 'visible', timeout: 20_000 }).catch(() => undefined);
  await settle(page, quietMs);
}

/** Adds ?theme=dark|light (the app's forced-theme parameter; TensorBank's app takes the same) to a path. */
export function themed(url: string, theme: 'dark' | 'light'): string {
  return `${url}${url.includes('?') ? '&' : '?'}theme=${theme}`;
}

// ---- Command palette -------------------------------------------------------------------------------------------------

/** Ctrl+K, then waits until a text field has focus (the palette's input). */
export async function openPalette(page: Page): Promise<void> {
  await page.keyboard.press('Control+k');
  await page.waitForFunction(
    () => {
      const a = document.activeElement as HTMLElement | null;
      if (!a) return false;
      const role = a.getAttribute('role');
      return a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || role === 'combobox' || role === 'searchbox' || role === 'textbox';
    },
    undefined,
    { timeout: 5000 },
  );
}

export async function typeQuery(page: Page, q: string): Promise<void> {
  await page.keyboard.type(q, { delay: 10 });
  // Debounced search: let the debounce fire and the answer arrive.
  await page.waitForTimeout(250);
  await settle(page, 250);
}

/** The palette's results: ARIA options (the combobox/listbox pattern). */
export function paletteOptions(page: Page): Locator {
  return page.getByRole('option').filter({ visible: true });
}

export async function optionLabels(page: Page): Promise<string[]> {
  return (await paletteOptions(page).allTextContents()).map((t) => t.replace(/\s+/g, ' ').trim());
}

// ---- Destination signals ---------------------------------------------------------------------------------------------

/** Alternatives; each alternative is a set of locators that must all be visible. */
export type Signal = (page: Page) => Locator[][];

export async function signalVisible(page: Page, signal: Signal): Promise<boolean> {
  for (const all of signal(page)) {
    let ok = true;
    for (const loc of all) {
      if (!(await loc.filter({ visible: true }).first().isVisible().catch(() => false))) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

/** Makes an inner scroll container's full height visible (the app scrolls its main column, not the page). */
export async function expandToContent(page: Page, cap = 9000): Promise<void> {
  const extra = await page.evaluate(() => {
    let best = 0;
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('*'))) {
      const oy = getComputedStyle(el).overflowY;
      if (oy !== 'auto' && oy !== 'scroll') continue;
      best = Math.max(best, el.scrollHeight - el.clientHeight);
    }
    const doc = document.scrollingElement!;
    return Math.max(best, doc.scrollHeight - doc.clientHeight);
  });
  const vp = page.viewportSize();
  if (!vp || extra <= 0) return;
  await page.setViewportSize({ width: vp.width, height: Math.min(cap, vp.height + extra) });
  await settle(page, 150, 2000);
}

// ---- Shell actions used by the captured states -----------------------------------------------------------------------

/** Opens the first collapsed toggle in the navigation that can be opened: a folded section on wide screens, the Menu on a
 * phone. A shell with none shows as it is. */
export async function openMore(page: Page): Promise<void> {
  const t = page.getByRole('navigation').getByRole('button', { expanded: false, disabled: false }).first();
  if (!(await t.count())) return;
  await t.click();
  await settle(page, 150, 2000);
}

/** The phone's Menu (the tab bar's last tab). */
export const menuButton = (page: Page): Locator => page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: /^Menu/ });

export async function openMenu(page: Page): Promise<void> {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: /^Menu/, expanded: false }).click();
  await settle(page, 150, 2000);
}

/** Customize navigation: at the sidebar's foot, or in the phone Menu's. */
export async function openCustomize(page: Page): Promise<void> {
  const btn = () => page.getByRole('button', { name: /customi[sz]e/i }).filter({ visible: true }).first();
  if (!(await btn().isVisible().catch(() => false))) await openMenu(page);
  await btn().click();
  await page.getByRole('dialog', { name: /customi[sz]e/i }).waitFor({ state: 'visible', timeout: 5000 });
  await settle(page, 150, 2000);
}

/** The top bar's app switch (TensorSquare / TensorBank). */
export const appSwitch = (page: Page): Locator => page.getByRole('navigation', { name: 'Apps' });

/** TensorBank through the apps switch in the top bar (a full page load: the other app). */
export async function openBank(page: Page): Promise<void> {
  await appSwitch(page).getByRole('link', { name: /TensorBank/ }).click();
  await page.waitForURL(/\/bank(\/|$)/, { timeout: 20_000 });
  await landed(page);
}

/** A card on a page (a section), found by its heading's text. */
export const sectionWith = (page: Page, heading: string | RegExp): Locator => page.locator('section').filter({ has: page.getByRole('heading', { name: heading }) }).first();

// ---- The captured pages (screenshots, axe, and no sideways scroll on the phone) ----------------------------------------

/** An API answered by the test instead of the demo: held (loading), failed (500) or empty (the given body). */
export interface Stub {
  /** The API's path; it may name fixtures as a page's address does ({feed}, resolveUrl). */
  path: string;
  mode: 'hold' | 'fail' | 'empty';
  body?: unknown;
  /** Other reads on the same page answered with these bodies too (H8: an empty state shot shows nothing real beside it). */
  also?: { path: string; body: unknown }[];
}

/** Routes a stub's other reads (`also`), each answered with its body; returns what takes them away again. */
async function routeAlso(page: Page, s: Stub | undefined): Promise<() => Promise<void>> {
  const undo: (() => Promise<void>)[] = [];
  for (const a of s?.also ?? []) {
    const match = (u: URL) => u.pathname === a.path;
    const handler = (route: Route) => (route.request().method() !== 'GET' ? route.fallback() : route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(a.body) }));
    await page.route(match, handler);
    undo.push(() => page.unroute(match, handler));
  }
  return async () => {
    for (const u of undo) await u();
  };
}

export interface CapturedPage {
  name: string;
  url: string;
  /** Long pages: grown to their content's height (capped at 9000 px). */
  full?: boolean;
  only?: 'desktop' | 'phone';
  stub?: Stub;
  act?: (page: Page) => Promise<void>;
  /** Skipped by axe and the layout check (none today: every captured page is checked). */
  shotOnly?: boolean;
}

/** Applies a page's stub before it opens. */
export async function applyStub(page: Page, s: Stub | undefined): Promise<void> {
  if (!s) return;
  await routeAlso(page, s);
  const target = await resolveUrl(page, s.path);
  await page.route(
    (u) => u.pathname === target,
    (route: Route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      if (s.mode === 'hold') return new Promise<void>(() => {});
      if (s.mode === 'fail') return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'INTERNAL', message: 'demo: this failed to load' }) });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(s.body ?? {}) });
    },
  );
}

/**
 * Harness v2: opens a captured page as openCaptured does, for a test that opens many in one go (touch targets, the ARIA
 * forms), and returns what takes its stub away again: only that route, never the read-only and navigation routes every
 * test keeps (page.unrouteAll would take those too, and the main pass would then write: a hand-off marked seen, switch-offs
 * acknowledged).
 */
export async function openCapturedOnly(page: Page, p: CapturedPage, theme: 'dark' | 'light' = 'dark'): Promise<() => Promise<void>> {
  const s = p.stub;
  let undo = async () => {};
  if (s) {
    const target = await resolveUrl(page, s.path);
    const match = (u: URL) => u.pathname === target;
    // A held request is let go (aborted) when the stub is taken away, so no handler is left waiting.
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const handler = async (route: Route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      if (s.mode === 'hold') return gate.then(() => route.abort().catch(() => undefined));
      if (s.mode === 'fail') return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'INTERNAL', message: 'demo: this failed to load' }) });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(s.body ?? {}) });
    };
    await page.route(match, handler);
    const undoAlso = await routeAlso(page, s);
    undo = async () => {
      release();
      await page.unroute(match, handler);
      await undoAlso();
    };
  }
  try {
    await open(page, themed(p.url, theme), { maxSettleMs: s?.mode === 'hold' ? 1500 : 6000 });
    if (p.act) await p.act(page);
  } catch (e) {
    await undo().catch(() => undefined);
    throw e;
  }
  return undo;
}

/** A feed's Website update card (feeds/dispatch.ts), scrolled into view once it has loaded. */
const toWebsiteUpdate = async (page: Page) => {
  const heading = page.getByRole('heading', { name: 'Website update' });
  await heading.waitFor({ state: 'visible', timeout: 10_000 });
  await heading.scrollIntoViewIfNeeded();
  await settle(page, 150, 2000);
};

/** What the Website update answers for the stubbed states: settings as the Release Watch feed's defaults. */
const websiteUpdate = (o: Record<string, unknown>) => ({
  feed_id: 'stub',
  host: 'api.github.com',
  settings: { enabled: true, repo: 'example-org/example-website', workflow: 'release-watch.yml', ref: 'main', rev: 0, updated_at: null },
  token: { stored: true, stored_at: '2026-11-16T09:30:00Z' },
  pending: null,
  last: null,
  readable_minutes: 10,
  ...o,
});

const clickPreview = (title: RegExp) => async (page: Page) => {
  await sectionWith(page, title).getByRole('button', { name: 'Preview' }).click();
  await settle(page, 200, 4000);
  await page.getByRole('button', { name: 'Publish this version' }).first().waitFor({ state: 'visible', timeout: 10_000 });
};

/**
 * Chooses "new" on the app sign-in page, however the design offers it: a choice of its own ("A new agent", a radio: c2
 * of hill climb 2), or, as before, the "New…" entry of the "Sign in as" list. The same state either way: the page asking
 * for the new agent's name.
 */
export const chooseNew = async (page: Page) => {
  const radio = page.getByRole('radio', { name: /^A new agent/ });
  if (await radio.count()) await radio.check();
  else await page.getByRole('combobox', { name: 'Sign in as' }).selectOption({ label: 'New…' });
  await settle(page, 150, 2000);
};

const olderHandoffs = async (page: Page) => {
  await page.getByRole('button', { name: 'Older' }).click();
  await settle(page, 200, 4000);
};

/** TensorHall's switch-off dialog, opened and left open (nothing is changed). */
const askHallOff = async (page: Page) => {
  await page.getByRole('button', { name: 'Turn off TensorHall…' }).click();
  await page.getByRole('dialog', { name: 'Turn off TensorHall?' }).waitFor({ state: 'visible', timeout: 5000 });
  await settle(page, 150, 2000);
};

/** TensorHall's test budget as a Square with no test runs answers it (stubbed pages: H0). */
const HALL_BUDGET = {
  tz: 'UTC',
  window: { start: '01:00', end: '06:00', open: false, next_open: '2026-11-17T01:00:00.000Z', closes: '2026-11-17T06:00:00.000Z' },
  night: '2026-11-17',
  week: '2026-11-16',
  runs: { tonight: 0, per_night: 30, this_week: 0, per_week: 100 },
  vendors: [],
  analyst: { tonight: 0, per_night: 3 },
  judge: { tonight: 0, per_night: 10 },
  dollars: { set: false, night_cents: null, month_cents: null },
  holds: [],
  defaults: { windowStartHour: 1, windowEndHour: 6, runMaxTurns: 15, runMaxMinutes: 20, abTasks: 5, abVersions: 2, perVendorNight: 10, perNight: 30, perWeek: 100, analystNight: 3, judgeNight: 10, apiNightCents: 500, apiMonthCents: 2500 },
  ceilings: { perNight: 60, perWeek: 300 },
};
/** A Square with one agent and no traffic yet: what the Hall needs. */
const HALL_EMPTY = {
  recorded: { hops: 0, approx: 0, agents: 0, pairs: 0, days: 0, first_day: null, last_day: null, stops: 0 },
  week: { from: '2026-11-10', hops: 0, approx: 0, pairs: 0, with_you: 0, held: 0, answered: 0, stops: 0 },
  needs: { agents: 1, agent_traffic: false },
  building: false,
  budget: HALL_BUDGET,
};
/** TensorHall's map with nothing in its window (H1). */
const HALL_MAP_EMPTY = {
  range: { window: '7d', from_ms: 0, to_ms: 0, days: [] },
  owner: 'own_x',
  grouped: false,
  nodes: [{ id: 'own_x', kind: 'owner', name: 'tom', role: null, vendor: null, status: 'active', members: 1, schedules: 0, stops: 0 }],
  edges: [],
  loops: [],
  memory: [],
  helpers: [],
  layout: {},
  thresholds: { speed: { ok: 900000, warn: 7200000 }, wait: { ok: 1800000, warn: 14400000 }, failures: { ok: 0.05, warn: 0.2 } },
  since: null,
  counters_from: '2026-11-10',
  building: false,
};
/** TensorHall's findings with nothing in them (H2). */
const HALL_FINDINGS_EMPTY = { findings: [], counts: { open: 0, snoozed: 0, dismissed: 0, fixed: 0 }, open_by_severity: { info: 0, watch: 0, act: 0 }, names: {}, next: null, checked_at: '2026-11-16T12:00:00.000Z' };
/** TensorHall's newest weekly check, opened from the list (H2). */
const openFirstReport = async (page: Page) => {
  await page.locator('.health-reports a').first().click();
  await page.waitForURL((u) => u.pathname.startsWith('/hall/reports/hrp_'), { timeout: 8000 });
  await settle(page, 200, 3000);
};
/** TensorHall's replay, started (H1). */
const openReplay = async (page: Page) => {
  await page.getByRole('button', { name: 'Replay day by day' }).click();
  await page.getByRole('slider', { name: 'Day' }).waitFor({ state: 'visible', timeout: 8000 });
  await settle(page, 200, 3000);
};
/** TensorHall's bench (H4) with nothing on it yet. */
const HALL_BENCH_EMPTY = { judge: null, tasks: [], counts: { ready: 0, drafts: 0, held_out: 0, goal: 20 }, queue: [], recent: [], agents: [], caps: { turns: 15, minutes: 20 }, budget: HALL_BUDGET };
/** Opens one of the bench's own links by its words (the first, or the last of several). */
const openBenchLink =
  (name: string, which: 'first' | 'last' = 'first') =>
  async (page: Page) => {
    const links = page.getByRole('main').getByRole('link', { name, exact: true });
    await (which === 'last' ? links.last() : links.first()).click();
    await settle(page, 250, 5000);
  };
/** "How did this go?" on a real conversation (H4), opened from a returned hand-off and left open (nothing is saved). */
const markHowItWent = async (page: Page) => {
  await page.getByRole('link', { name: 'Open the whole conversation' }).click();
  await settle(page, 250, 5000);
  await page.getByRole('button', { name: 'How did this go?…' }).click();
  await page.getByRole('dialog', { name: 'How did this go?' }).waitFor({ state: 'visible', timeout: 5000 });
  await settle(page, 150, 2000);
};
/** The session of a Square whose owner has TensorHall switched off (allowed). */
const HALL_OFF_SESSION = { authenticated: true, owner_exists: true, username: 'tom', csrf: 'e2e', handle: 'demo', features: { google: false, hall: false, hall_allowed: true } };

/** TensorHall's Plans with no plans and no traffic yet (stubbed: H3). */
const HALL_PLANS_EMPTY = {
  plans: [],
  templates: [
    { id: 'chain', name: 'Chain', rank: 1, says: 'You ask one agent; it may pass the work on to the next. One line, no branching.' },
    { id: 'writer_reviewer', name: 'Writer and reviewer', rank: 2, says: 'One agent does the work; a different agent checks it before it comes back to you.' },
    { id: 'loop', name: 'Loop', rank: 3, says: 'A writer and a reviewer go back and forth until the reviewer accepts, within caps on rounds, time and runs a day.' },
  ],
  from_map: false,
  roster: [],
};
/** The plan picker answered for a loop: two agents, checked, going round (H3). */
const pickLoop = async (page: Page) => {
  await page.getByRole('radio', { name: 'Yes: draft, review, redraft' }).check();
  await page.getByText('Suggested: Loop.').waitFor({ state: 'visible', timeout: 5000 });
  await settle(page, 150, 2000);
};
/** A small Hall pack (H8): two roles, one line, one task. */
export const DEMO_PACK = {
  schema: 'hall.pack/1',
  name: 'Writer and reviewer',
  made: '2026-11-17',
  plan: {
    schema: 'hall.plan/1',
    name: 'Writer and reviewer',
    notes: '',
    template: 'writer_reviewer',
    nodes: [
      { id: 'you', who: { kind: 'owner' } },
      { id: 'w', who: { kind: 'role', role: 'A writer' } },
      { id: 'r', who: { kind: 'role', role: 'A reviewer' } },
    ],
    edges: [{ id: 'wr', from: 'w', to: 'r', kind: 'consult', context: { thread: 'all', projects: [] }, autonomy: 2, checked_by: 'nobody', expected_minutes: null, daily_cap: null }],
    loops: [],
    ladders: [],
  },
  tasks: [{ title: 'Summarise the week', instruction: 'Summarise the week in three lines.', good_result: 'Three short lines.', checks: [{ kind: 'answered' }], skill: null, held_out: false, node: 'w' }],
  left_out: { agents_made_roles: 2 },
};
/** Settings › Hall packs with a pack file chosen: what it holds, before importing (H8). */
const choosePack = async (page: Page) => {
  await page.getByLabel('Pack file').setInputFiles({ name: 'hall-pack-writer-and-reviewer.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(DEMO_PACK)) });
  await page.getByRole('button', { name: 'Import as drafts' }).waitFor({ state: 'visible', timeout: 10_000 });
  await page.locator('#packs').scrollIntoViewIfNeeded();
  await settle(page, 150, 2000);
};
/** A plan's first connection selected from its sentences: shown on the graph, explained beside it (H3). */
const selectEdge = async (page: Page) => {
  await page.getByRole('button', { name: 'Show on the graph' }).first().click();
  await settle(page, 150, 2000);
};
/** A button that opens a dialog, and the dialog open (H3). */
const openDialog = (button: string, title: RegExp) => async (page: Page) => {
  await page.getByRole('button', { name: button }).first().click();
  await page.getByRole('dialog', { name: title }).waitFor({ state: 'visible', timeout: 5000 });
  await settle(page, 150, 2000);
};

export const PAGES: CapturedPage[] = [
  // The first hill climb's states.
  { name: 'today', url: '/', full: true },
  { name: 'sidebar-more-open', url: '/', act: openMore },
  { name: 'menu-open', url: '/', only: 'phone', act: openMenu },
  { name: 'palette-open', url: '/', act: openPalette },
  { name: 'palette-query', url: '/', act: async (p) => (await openPalette(p), await typeQuery(p, 'google')) },
  { name: 'palette-empty', url: '/', act: async (p) => (await openPalette(p), await typeQuery(p, 'zzqx')) },
  { name: 'agents', url: '/agents', full: true },
  { name: 'connections', url: '/connections', full: true },
  { name: 'schedules', url: '/schedules', full: true },
  { name: 'invites-requests', url: '/invites?tab=requests', full: true },
  { name: 'presence', url: '/presence', full: true },
  { name: 'settings', url: '/settings', full: true },
  { name: 'setup', url: '/setup', full: true },
  { name: 'activity', url: '/activity', full: true },
  { name: 'customize', url: '/', act: openCustomize },
  // The saved navigation still loading, and failed; the first collapsed toggle opened shows the state.
  { name: 'sidebar-loading', url: '/', stub: { path: '/api/v1/ui/nav', mode: 'hold' }, act: openMore },
  { name: 'sidebar-failed', url: '/', stub: { path: '/api/v1/ui/nav', mode: 'fail' }, act: openMore },
  { name: 'bank', url: '/', act: openBank },
  // A card opened by its stable id (?show=), as the palette, Today and server links open it.
  { name: 'show-landing', url: '/settings?show=emergency' },
  // Conversations, with Ask an agent open.
  { name: 'conversations', url: '/conversations', full: true },
  { name: 'conversations-ask', url: '/conversations?new=1' },
  // S0 Publish: the feeds, one feed's records, a record's preview.
  { name: 'publish', url: '/publish', full: true },
  { name: 'publish-feed', url: '/publish/{feed}', full: true },
  { name: 'publish-preview', url: '/publish/{feed}', full: true, act: clickPreview(/Release Watch daily — 2026-11-13/) },
  // The website update after the feed publishes (feeds/dispatch.ts): its card as the demo holds it (a token stored, the
  // last update started), and stubbed: no token stored yet, and a failure after three tries.
  { name: 'publish-website', url: '/publish/{feed}', act: toWebsiteUpdate },
  {
    name: 'publish-website-no-token',
    url: '/publish/{feed}',
    act: toWebsiteUpdate,
    stub: { path: '/api/v1/feeds/{feed}/dispatch', mode: 'empty', body: websiteUpdate({ token: { stored: false, stored_at: null } }) },
  },
  {
    name: 'publish-website-failed',
    url: '/publish/{feed}',
    act: toWebsiteUpdate,
    stub: { path: '/api/v1/feeds/{feed}/dispatch', mode: 'empty', body: websiteUpdate({ last: { at: '2026-11-17T14:02:31Z', outcome: 'failed', status: 401, attempts: 3, seq: 4, item_id: 'stub', covers: 1, note: 'Bad credentials' } }) },
  },
  // S2: the app sign-in page, and with "New…" chosen.
  { name: 'consent', url: '/oauth/consent?request={oauth}', full: true },
  { name: 'consent-new', url: '/oauth/consent?request={oauth}', full: true, act: chooseNew },
  // S3/S4/S5: an assistant's page (status, Help with settings on Manage, Changed with Codex) and a bot's (status).
  { name: 'agent-assistant', url: '/agents/{agent:codex}', full: true },
  { name: 'agent-bot', url: '/agents/{agent:claudeCode}', full: true },
  { name: 'changed-with', url: '/agents/{agent:codex}?show=help-with-settings' },
  // S4: a card waiting for the owner, and one decided.
  { name: 'card-open', url: '/cards/{card:open0}', full: true },
  { name: 'card-decided', url: '/cards/{card:decided}', full: true },
  // S6: the hand-offs (and the older page), one handed back, one held.
  { name: 'handoffs', url: '/handoffs' },
  { name: 'handoffs-older', url: '/handoffs', act: olderHandoffs },
  { name: 'handoff', url: '/handoffs/{handoff:returned}', full: true },
  { name: 'handoff-held', url: '/handoffs/{handoff:held}', full: true },
  // S7: changes by agents, both sections.
  { name: 'changes', url: '/changes', full: true },
  // S8: Settings › Desktop helper.
  { name: 'settings-helper', url: '/settings?show=desktop-helper' },
  // TensorBank: the records, a record, the agents and an agent's policy (with "Also may save to"), the projects.
  { name: 'bank-library', url: '/bank/library', full: true },
  { name: 'bank-record', url: '/bank/library?r={bank:digest2}' },
  { name: 'bank-agents', url: '/bank/agents', full: true },
  { name: 'bank-agent-policy', url: '/bank/agents?id={agent:digest}', full: true },
  { name: 'bank-projects', url: '/bank/projects', full: true },
  // Loading, empty and failed states of the new screens.
  { name: 'handoffs-loading', url: '/handoffs', stub: { path: '/api/v1/handoffs', mode: 'hold' } },
  { name: 'handoffs-empty', url: '/handoffs', stub: { path: '/api/v1/handoffs', mode: 'empty', body: { handoffs: [], next: null } } },
  { name: 'handoffs-failed', url: '/handoffs', stub: { path: '/api/v1/handoffs', mode: 'fail' } },
  { name: 'publish-loading', url: '/publish', stub: { path: '/api/v1/feeds', mode: 'hold' } },
  { name: 'publish-empty', url: '/publish', stub: { path: '/api/v1/feeds', mode: 'empty', body: { feeds: [], bots: [] } } },
  { name: 'publish-failed', url: '/publish', stub: { path: '/api/v1/feeds', mode: 'fail' } },
  { name: 'changes-loading', url: '/changes', stub: { path: '/api/v1/agent-changes', mode: 'hold' } },
  { name: 'changes-empty', url: '/changes', stub: { path: '/api/v1/agent-changes', mode: 'empty', body: { square: { changes: [], next: null }, bank: { changes: [], next: null } } } },
  { name: 'changes-failed', url: '/changes', stub: { path: '/api/v1/agent-changes', mode: 'fail' } },
  { name: 'helper-empty', url: '/settings?show=desktop-helper', stub: { path: '/api/v1/helpers', mode: 'empty', body: { helpers: [], runs: [], public_url: 'http://127.0.0.1' } } },
  // TensorHall (H0): its Overview (the demo's four weeks of seeded traffic) and Settings; its switch in the Square's
  // Settings and the switch-off dialog; what it needs (no traffic yet), loading and failed; and a Hall address while it is off.
  { name: 'hall-overview', url: '/hall', full: true },
  { name: 'hall-settings', url: '/hall/settings', full: true },
  { name: 'hall-packs-preview', url: '/hall/settings', act: choosePack },
  // The rows behind the stop counts (QC-h0-11).
  { name: 'hall-stops', url: '/hall/stops', full: true },
  { name: 'hall-switch-off', url: '/hall/settings', act: askHallOff },
  { name: 'settings-hall', url: '/settings?show=hall' },
  // A Square with one agent has nothing found and nothing suggested yet: those cards are answered empty too (H8).
  {
    name: 'hall-overview-empty',
    url: '/hall',
    full: true,
    stub: {
      path: '/api/v1/hall/overview',
      mode: 'empty',
      body: HALL_EMPTY,
      also: [
        { path: '/api/v1/hall/findings', body: { findings: [], counts: { open: 0, snoozed: 0, dismissed: 0, fixed: 0, gone: 0 }, open_by_severity: { info: 0, watch: 0, act: 0 }, names: {}, next: null, checked_at: null } },
        { path: '/api/v1/hall/suggestions', body: { suggestions: [], counts: { new: 0, applied: 0, measured: 0, undone: 0, snoozed: 0, never: 0, gone: 0 }, plans_available: true, bench_available: true, next: null } },
      ],
    },
  },
  { name: 'hall-overview-loading', url: '/hall', stub: { path: '/api/v1/hall/overview', mode: 'hold' } },
  { name: 'hall-overview-failed', url: '/hall', stub: { path: '/api/v1/hall/overview', mode: 'fail' } },
  { name: 'hall-off', url: '/hall', stub: { path: '/api/v1/session', mode: 'empty', body: HALL_OFF_SESSION } },
  // TensorHall H1 (See): the map and its list, another lens and window, an edge's and an agent's sheet, TensorBank's, the
  // replay, and the map's loading, empty and failed states.
  { name: 'hall-map', url: '/hall/map?view=map', full: true },
  { name: 'hall-map-list', url: '/hall/map?view=list', full: true },
  { name: 'hall-map-wait', url: '/hall/map?view=map&lens=wait&window=30d', full: true },
  { name: 'hall-map-edge', url: '/hall/map?view=list&edge={agent:codex}%3E{agent:chatgpt}' },
  { name: 'hall-map-agent', url: '/hall/map?view=map&node={agent:codex}' },
  { name: 'hall-map-bank', url: '/hall/map?view=map&node=bank' },
  { name: 'hall-map-replay', url: '/hall/map?view=map&window=30d', act: openReplay },
  { name: 'hall-map-loading', url: '/hall/map', stub: { path: '/api/v1/hall/map', mode: 'hold' } },
  { name: 'hall-map-empty', url: '/hall/map', stub: { path: '/api/v1/hall/map', mode: 'empty', body: HALL_MAP_EMPTY } },
  { name: 'hall-map-failed', url: '/hall/map', stub: { path: '/api/v1/hall/map', mode: 'fail' } },
  // TensorHall H2 (Health): the findings (open and gone), the weekly checks and one opened, and their loading, empty and
  // failed states. Settings (anti-jobs, the checks' limits) is hall-settings; an agent's findings, hall-map-agent.
  { name: 'hall-findings', url: '/hall/findings', full: true },
  { name: 'hall-findings-gone', url: '/hall/findings?state=fixed', full: true },
  { name: 'hall-reports', url: '/hall/reports', full: true },
  { name: 'hall-report', url: '/hall/reports', full: true, act: openFirstReport },
  { name: 'hall-findings-loading', url: '/hall/findings', stub: { path: '/api/v1/hall/findings', mode: 'hold' } },
  { name: 'hall-findings-empty', url: '/hall/findings', stub: { path: '/api/v1/hall/findings', mode: 'empty', body: HALL_FINDINGS_EMPTY } },
  { name: 'hall-findings-failed', url: '/hall/findings', stub: { path: '/api/v1/hall/findings', mode: 'fail' } },
  { name: 'hall-reports-empty', url: '/hall/reports', stub: { path: '/api/v1/hall/reports', mode: 'empty', body: { reports: [] } } },
  // TensorHall (H3): Plans: the list and the picker (a loop suggested); a loop plan in force with a change saved since,
  // its graph with a connection selected, the apply dialog and Run now; a fan-out with its trust ladder; a draft with a
  // role to fill; a plan that isn't there; the list loading, empty and failed.
  { name: 'hall-plans', url: '/hall/plans', full: true },
  { name: 'hall-plans-picker', url: '/hall/plans', act: pickLoop },
  { name: 'hall-plan', url: '/hall/plans/{hallplan:active}', full: true },
  { name: 'hall-plan-edge', url: '/hall/plans/{hallplan:active}', act: selectEdge },
  { name: 'hall-plan-apply', url: '/hall/plans/{hallplan:active}', act: openDialog('Apply…', /^Apply “/) },
  { name: 'hall-plan-run', url: '/hall/plans/{hallplan:active}', act: openDialog('Run now…', /^Run “/) },
  { name: 'hall-plan-fanout', url: '/hall/plans/{hallplan:fanout}', full: true },
  { name: 'hall-plan-draft', url: '/hall/plans/{hallplan:draft}', full: true },
  { name: 'hall-plan-missing', url: '/hall/plans/hpl_00000000000000000000000000' },
  { name: 'hall-plans-empty', url: '/hall/plans', full: true, stub: { path: '/api/v1/hall/plans', mode: 'empty', body: HALL_PLANS_EMPTY } },
  { name: 'hall-plans-loading', url: '/hall/plans', stub: { path: '/api/v1/hall/plans', mode: 'hold' } },
  { name: 'hall-plans-failed', url: '/hall/plans', stub: { path: '/api/v1/hall/plans', mode: 'fail' } },
  // TensorHall's bench (H4): the bench (the demo's tasks, runs, judge and a paused vendor), a task, a new task, every run, a
  // judged and graded run, the failure list and its heat map, "good at"; empty, loading and failed; "How did this go?".
  { name: 'hall-bench', url: '/hall/bench', full: true },
  { name: 'hall-bench-task', url: '/hall/bench', full: true, act: openBenchLink('Review the changelog draft') },
  { name: 'hall-bench-task-new', url: '/hall/bench/tasks/new', full: true },
  { name: 'hall-bench-runs', url: '/hall/bench/runs', full: true },
  { name: 'hall-bench-run', url: '/hall/bench/runs', full: true, act: openBenchLink('Review the changelog draft', 'last') },
  { name: 'hall-bench-failures', url: '/hall/bench/failures', full: true },
  { name: 'hall-bench-good-at', url: '/hall/bench/good-at', full: true },
  { name: 'hall-bench-empty', url: '/hall/bench', full: true, stub: { path: '/api/v1/hall/bench', mode: 'empty', body: HALL_BENCH_EMPTY } },
  { name: 'hall-bench-loading', url: '/hall/bench', stub: { path: '/api/v1/hall/bench', mode: 'hold' } },
  { name: 'hall-bench-failed', url: '/hall/bench', stub: { path: '/api/v1/hall/bench', mode: 'fail' } },
  { name: 'hall-thread-mark', url: '/handoffs/{handoff:returned}', act: markHowItWent },
  // H5: comparisons (the list, a new one, one done and shown, one still graded blind), costs; empty and failed.
  { name: 'hall-bench-compare', url: '/hall/bench/compare', full: true },
  { name: 'hall-bench-compare-new', url: '/hall/bench/compare/new', full: true },
  { name: 'hall-bench-comparison', url: '/hall/bench/compare', full: true, act: openBenchLink('Claude Code or ChatGPT for the writing jobs?') },
  { name: 'hall-bench-comparison-blind', url: '/hall/bench/compare', full: true, act: openBenchLink('Does a one-line brief help?') },
  { name: 'hall-bench-costs', url: '/hall/bench/costs', full: true },
  { name: 'hall-bench-compare-empty', url: '/hall/bench/compare', stub: { path: '/api/v1/hall/comparisons', mode: 'empty', body: { comparisons: [], agents: [], tasks: [] } } },
  { name: 'hall-bench-costs-failed', url: '/hall/bench/costs', stub: { path: '/api/v1/hall/costs', mode: 'fail' } },
  // H7: experiments (the list with the analyst's jobs, a new one, one done with a tested suggestion, one waiting on the
  // analyst's ideas); empty and failed. The analyst and dollar cards are on hall-settings.
  { name: 'hall-experiments', url: '/hall/experiments', full: true },
  { name: 'hall-experiments-new', url: '/hall/experiments/new', full: true },
  { name: 'hall-experiment-done', url: '/hall/experiments', full: true, act: openBenchLink('Shorter answers that still cover everything') },
  { name: 'hall-experiment-waiting', url: '/hall/experiments', full: true, act: openBenchLink('Fewer made-up numbers in research answers') },
  {
    name: 'hall-experiments-empty',
    url: '/hall/experiments',
    stub: { path: '/api/v1/hall/research', mode: 'empty', body: { analyst: null, assistants: [], jobs: [], experiments: [], dollars: { budget: null, ceilings: { night_cents: 10000, month_cents: 100000 } } } },
  },
  { name: 'hall-experiments-failed', url: '/hall/experiments', stub: { path: '/api/v1/hall/research', mode: 'fail' } },
  // TensorHall H6 (Improve): the suggestions (new, applied with its watch, put off), and loading, empty and failed.
  { name: 'hall-suggestions', url: '/hall/suggestions', full: true },
  { name: 'hall-suggestions-applied', url: '/hall/suggestions?state=applied', full: true },
  { name: 'hall-suggestions-snoozed', url: '/hall/suggestions?state=snoozed', full: true },
  { name: 'hall-suggestions-loading', url: '/hall/suggestions', stub: { path: '/api/v1/hall/suggestions', mode: 'hold' } },
  { name: 'hall-suggestions-empty', url: '/hall/suggestions', stub: { path: '/api/v1/hall/suggestions', mode: 'empty', body: { suggestions: [], counts: { new: 0, applied: 0, measured: 0, undone: 0, snoozed: 0, never: 0, gone: 0 }, plans_available: false, bench_available: false } } },
  { name: 'hall-suggestions-failed', url: '/hall/suggestions', stub: { path: '/api/v1/hall/suggestions', mode: 'fail' } },
];

/** Opens a captured page in a theme, with its stub, and does its action. */
export async function openCaptured(page: Page, p: CapturedPage, theme: 'dark' | 'light' = 'dark'): Promise<void> {
  await applyStub(page, p.stub);
  await open(page, themed(p.url, theme), { maxSettleMs: p.stub?.mode === 'hold' ? 1500 : 6000 });
  if (p.act) await p.act(page);
}

// ---- Focus ---------------------------------------------------------------------------------------------------------------

/** What has keyboard focus: role, accessible name (approximate), whether a focus indicator shows, its landmark. */
export async function focusInfo(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(() => {
    const a = document.activeElement as HTMLElement | null;
    if (!a || a === document.body) return { role: 'body (nothing focused)' };
    const lb = a.getAttribute('aria-labelledby');
    const byId = lb ? lb.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ') : '';
    const name = (a.getAttribute('aria-label') || byId || a.textContent || (a as HTMLInputElement).placeholder || a.getAttribute('title') || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90);
    const implicit: Record<string, string> = { A: 'link', BUTTON: 'button', INPUT: 'textbox', SELECT: 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button', ARTICLE: 'article' };
    const role = a.getAttribute('role') || implicit[a.tagName] || a.tagName.toLowerCase();
    const cs = getComputedStyle(a);
    const ring = (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) || (!!cs.boxShadow && cs.boxShadow !== 'none');
    const lm = a.closest('dialog,[role=dialog],nav,[role=navigation],main,[role=main],header,[role=banner],aside,[role=complementary]');
    const landmark = lm ? `${lm.getAttribute('role') || lm.tagName.toLowerCase()}${lm.getAttribute('aria-label') ? ` "${lm.getAttribute('aria-label')}"` : ''}` : '';
    const r = a.getBoundingClientRect();
    return { role, name, focusVisible: a.matches(':focus-visible'), indicator: ring, landmark, onScreen: r.bottom > 0 && r.top < innerHeight && r.width > 0 };
  });
}
