// Flow walkthroughs: the journeys as a user takes them, step by step, so judges can judge flows and not only screens.
// Each flow starts on Today and does the job for real in the demo (dark theme): every step is a click or some typing, with
// a screenshot after it and a line in e2e/out/interact/<project>-flow-<id>.md (and .json): what was done, where it landed
// (address, heading, an open dialog, any message shown), where focus is, and what the step waited for and how long.
// Desktop runs all eight; the phone runs the first three. Flows change the demo (a message approved, a record published,
// a card made...), so they run in their own pass after every other test (e2e/hc-verify.sh: the flows-desktop and
// flows-phone projects, one worker, desktop first), each on fixtures of its own, never on what the other viewport uses.
// A flow fails only when a step can't be done (an element missing, an error); what a step shows is evidence, not a check.
// Harness v2, evidence only: each desktop flow's last screen also in the light theme
// (shots/flows-desktop-flow-<id>-<nn>-light.png, named on its last step); and the phone runs d-h too (at the end of this
// file), which never fail the test: a step that can't be done is recorded as the flow's result. The original eleven
// (desktop a-h, phone a-c) and what they check are unchanged.
import { type Locator, type Page, type TestInfo } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { appSwitch, chooseNew, DEMO_PACK, fixtureIds, focusInfo, freshOAuthRequest, isPhone, landed, menuButton, open, outDir, sectionWith, settle, test, themed, writeJson } from './hc';

type Rec = Record<string, unknown>;

/** Thrown by an evidence-only flow's step that could not be done: already recorded; the test ends there without failing. */
class FlowStopped extends Error {}

/** A flow's log: each step's action, landing, focus and wait, and its screenshot. */
class Flow {
  private steps: Rec[] = [];
  private n = 0;
  /**
   * `evidenceOnly` (harness v2: the phone's flows d-h): a step that can't be done is recorded as the flow's result and
   * ends the flow (FlowStopped, caught by `evidence`), never failing the test: these walkthroughs are evidence, not a
   * gate (gate 8 stays the original eleven).
   */
  constructor(
    private page: Page,
    private info: TestInfo,
    private id: string,
    private title: string,
    private evidenceOnly = false,
  ) {}

  /**
   * Harness v2: the flow's last screen again in the light theme, as the owner would see it after the top bar's theme
   * button (its click dispatched, so focus and hover stay where they were), then the dark theme back. Desktop only;
   * recorded on the last step as `shotLight`. Never fails the flow: what went wrong is recorded instead.
   */
  async light(): Promise<void> {
    if (isPhone(this.info)) return;
    const last = this.steps.filter((s) => s.shot).at(-1);
    if (!last) return;
    const shot = String(last.shot).replace(/\.png$/, '-light.png');
    try {
      const toLight = this.page.getByRole('button', { name: /light theme/i }).filter({ visible: true }).first();
      let how = 'the top bar’s theme button';
      if (await toLight.count()) {
        await toLight.dispatchEvent('click');
      } else {
        // A screen without the button (none today): the app's theme attribute, as the button sets it.
        how = 'the page’s theme attribute (no theme button on this screen)';
        await this.page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
      }
      await this.page.waitForTimeout(150);
      await this.page.screenshot({ path: path.join(outDir(this.info, 'shots'), shot), animations: 'disabled', caret: 'hide' });
      const toDark = this.page.getByRole('button', { name: /dark theme/i }).filter({ visible: true }).first();
      if (await toDark.count()) await toDark.dispatchEvent('click');
      else await this.page.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
      last.shotLight = shot;
      last.lightVia = how;
    } catch (e) {
      last.lightError = String((e as Error).message ?? e).split('\n')[0]!.slice(0, 200);
    }
    this.save();
  }

  /** Does one step; `fn` returns what it waited for (and any note). Records it, then a screenshot. A failure is recorded, then thrown. */
  async step(did: string, fn: () => Promise<{ waited?: string; note?: string } | void>): Promise<void> {
    const n = ++this.n;
    const t0 = Date.now();
    let out: { waited?: string; note?: string } | void = undefined;
    let error: string | undefined;
    try {
      out = await fn();
    } catch (e) {
      error = String((e as Error).message ?? e).split('\n')[0]!.slice(0, 240);
    }
    const ms = Date.now() - t0;
    const shot = `${this.info.project.name}-flow-${this.id}-${String(n).padStart(2, '0')}.png`;
    await this.page.screenshot({ path: path.join(outDir(this.info, 'shots'), shot), animations: 'disabled', caret: 'hide' }).catch(() => undefined);
    this.steps.push({ n, did, ...(await this.where()), focus: await focusInfo(this.page).catch(() => ({})), waited: `${out?.waited ?? 'the page to settle'} (${ms} ms)`, ...(out?.note ? { note: out.note } : {}), ...(error ? { error } : {}), shot });
    this.save();
    if (error && this.evidenceOnly) throw new FlowStopped(`${this.title}, step ${n} (${did}): ${error}`);
    if (error) throw new Error(`${this.title}, step ${n} (${did}): ${error}`);
  }

  /** An evidence-only flow's body: a step that couldn't be done ends it (already recorded); anything else thrown is recorded as the result. */
  async evidence(body: () => Promise<void>): Promise<void> {
    try {
      await body();
    } catch (e) {
      if (e instanceof FlowStopped) return;
      this.steps.push({ n: ++this.n, did: '(could not go on)', error: String((e as Error).message ?? e).split('\n')[0]!.slice(0, 240) });
      this.save();
    }
  }

  /** A note without an action (what a screen shows, or doesn't). */
  note(text: string): void {
    this.steps.push({ n: ++this.n, did: '(observed)', note: text });
    this.save();
  }

  private async where(): Promise<Rec> {
    const p = this.page;
    const u = new URL(p.url());
    const h1 = ((await p.getByRole('heading', { level: 1 }).first().textContent({ timeout: 1000 }).catch(() => '')) ?? '').replace(/\s+/g, ' ').trim();
    const dialog = await p.evaluate(() => document.querySelector('dialog[open], [role="dialog"]')?.getAttribute('aria-label') ?? null).catch(() => null);
    const said = (await p.getByRole('status').filter({ visible: true }).allTextContents().catch(() => []))
      .concat(await p.getByRole('alert').filter({ visible: true }).allTextContents().catch(() => []))
      .map((t) => t.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 3);
    return { landed: `${u.pathname}${u.search.replace(/[?&]theme=dark/, '').replace(/^&/, '?')}`, h1, ...(dialog ? { dialog } : {}), ...(said.length ? { shown: said.join(' | ') } : {}) };
  }

  private save(): void {
    const d = outDir(this.info, 'interact');
    const base = `${this.info.project.name}-flow-${this.id}`;
    writeJson(path.join(d, `${base}.json`), { flow: this.id, title: this.title, project: this.info.project.name, ...(this.evidenceOnly ? { evidenceOnly: true } : {}), steps: this.steps });
    const f = (r: Rec) => {
      const focus = r.focus as Rec | undefined;
      const parts = [
        r.landed ? `landed on \`${r.landed}\`${r.h1 ? ` (heading “${r.h1}”)` : ''}${r.dialog ? `, dialog “${r.dialog}” open` : ''}` : '',
        r.shown ? `shown: “${r.shown}”` : '',
        focus && focus.role ? `focus: ${focus.role}${focus.name ? ` “${focus.name}”` : ''}${focus.landmark ? ` in ${focus.landmark}` : ''}${focus.indicator === false ? ' (no visible indicator)' : ''}` : '',
        r.waited ? `waited for ${r.waited}` : '',
        r.note ? `note: ${r.note}` : '',
        r.error ? `**error: ${r.error}**` : '',
        r.shot ? `shot: ${r.shot}` : '',
        r.shotLight ? `the same screen in the light theme (via ${r.lightVia}): ${r.shotLight}` : '',
        r.lightError ? `light-theme shot not taken: ${r.lightError}` : '',
      ].filter(Boolean);
      return `${r.n}. **${r.did}**${parts.length ? ` — ${parts.join('; ')}` : ''}`;
    };
    const err = this.steps.find((s) => s.error);
    const head = this.evidenceOnly
      ? `# Flow: ${this.title} (${this.info.project.name}, dark; evidence only, not gated)\n\nCompleted: ${err ? `no, at step ${err.n}` : 'yes'}.\n\n`
      : `# Flow: ${this.title} (${this.info.project.name}, dark)\n\n`;
    fs.writeFileSync(path.join(d, `${base}.md`), `${head}${this.steps.map(f).join('\n')}\n`);
  }
}

/** The text of every visible status and alert (toasts, notices). */
async function statusTexts(page: Page): Promise<string[]> {
  const all = (await page.getByRole('status').filter({ visible: true }).allTextContents().catch(() => [])).concat(await page.getByRole('alert').filter({ visible: true }).allTextContents().catch(() => []));
  return all.map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/** Does an action and returns the message it brought up (a toast or a notice that wasn't there before), or ''. */
async function withMessage(page: Page, act: () => Promise<void>, timeout = 5000): Promise<string> {
  const before = new Set(await statusTexts(page));
  await act();
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const fresh = (await statusTexts(page)).find((t) => !before.has(t));
    if (fresh) return fresh;
    await page.waitForTimeout(100);
  }
  return '';
}

/** A screen by its name in the navigation: the sidebar, or the phone's tab bar or Menu (opened if needed). */
async function navTo(page: Page, name: string): Promise<string> {
  const link = () => page.getByRole('navigation').getByRole('link', { name: new RegExp(`^${name}\\b`) }).filter({ visible: true }).first();
  let via = isPhone(test.info()) ? 'the tab bar' : 'the sidebar';
  if (!(await link().isVisible().catch(() => false))) {
    if (isPhone(test.info())) {
      await menuButton(page).click();
      await settle(page, 150, 2000);
      via = 'Menu';
    }
    if (!(await link().isVisible().catch(() => false))) {
      // A folded section: open the one that holds it.
      // A folded section (never Customize navigation, a dialog).
      const folded = page.getByRole('navigation').getByRole('button', { expanded: false }).filter({ visible: true }).filter({ hasNotText: /customi[sz]e/i });
      for (let i = 0; i < 6 && (await folded.count()); i++) {
        // Each one opened leaves the list, so the first is always the next.
        await folded.first().click();
        await settle(page, 100, 1000);
        if (await link().isVisible().catch(() => false)) {
          via = `${via}, a folded section opened`;
          break;
        }
      }
    }
  }
  await link().click();
  await landed(page);
  return via;
}

const scrollTo = async (l: Locator) => {
  await l.scrollIntoViewIfNeeded();
  await l.page().waitForTimeout(100);
};


// (a) Approve a held message from Today.
test('flow a: approve a held message from Today', async ({ page }, info) => {
  const f = new Flow(page, info, 'a-approve-held', 'Approve a held message from Today');
  // Each viewport approves its own: the desktop ChatGPT's question to Claude Code, the phone Claude Code's hand-off to ChatGPT.
  const target = isPhone(info) ? /release notes for the flaky-test fix/ : /pricing page still links to the old checkout/;
  await f.step('Open Today', async () => (await open(page, themed('/', 'dark')), { waited: 'Today to load' }));
  const lane = page.getByRole('region', { name: 'Held messages' });
  const card = lane.getByRole('article').filter({ hasText: target }).first();
  await f.step('Find the held message in Held messages', async () => {
    await scrollTo(card);
    return { note: `${await lane.getByRole('article').count()} held in the lane; this one: “${((await card.getAttribute('aria-label')) ?? '').trim()}”` };
  });
  await f.step('Click “Approve and send” on it', async () => {
    const said = await withMessage(page, () => card.getByRole('button', { name: 'Approve and send' }).click());
    await settle(page, 300);
    return { waited: 'the approval to be sent and Today to update', note: said ? `message: ${said}` : 'no message shown' };
  });
  await f.step('Look at Held messages again', async () => {
    const left = await lane.getByRole('article').count().catch(() => 0);
    const still = await lane.getByRole('article').filter({ hasText: target }).count();
    return { note: `${left} held now; the approved one ${still ? 'is still listed' : 'is gone from the lane'}` };
  });
  // Harness v2: the last screen in the light theme too (desktop).
  await f.light();
});

// (b) Publish a waiting feed item: Publish › the feed › Preview › Publish this version.
test('flow b: publish a waiting feed item', async ({ page }, info) => {
  const f = new Flow(page, info, 'b-publish', 'Publish a waiting feed item');
  const record = isPhone(info) ? 'Release Watch daily — 2026-11-12' : 'Release Watch daily — 2026-11-13';
  await f.step('Open Today', async () => (await open(page, themed('/', 'dark')), { waited: 'Today to load' }));
  const signpost = page.getByRole('main').getByRole('link', { name: /Public feeds/ }).first();
  if (await signpost.isVisible().catch(() => false)) {
    await f.step('Click Today’s “Public feeds” signpost', async () => (await signpost.click(), await landed(page), { waited: 'Publish to load' }));
  } else {
    f.note('Today shows no signpost to Publish; going through the navigation.');
    await f.step('Open Publish from the navigation', async () => ({ note: `via ${await navTo(page, 'Publish')}`, waited: 'Publish to load' }));
  }
  await f.step('Click the feed “release-watch-raw”', async () => (await page.getByRole('link', { name: 'release-watch-raw', exact: true }).click(), await landed(page), { waited: 'the feed’s records to load' }));
  const sec = sectionWith(page, record);
  await f.step(`Click “Preview” on “${record}”`, async () => {
    await scrollTo(sec);
    const before = ((await sec.textContent()) ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
    await sec.getByRole('button', { name: 'Preview' }).click();
    await sec.getByRole('button', { name: 'Publish this version' }).waitFor({ state: 'visible', timeout: 10_000 });
    return { waited: 'the preview of exactly what the public receives', note: `the row before: ${before}` };
  });
  await f.step('Click “Publish this version”', async () => {
    await scrollTo(sec.getByRole('button', { name: 'Publish this version' }));
    const said = await withMessage(page, () => sec.getByRole('button', { name: 'Publish this version' }).click());
    await settle(page, 300);
    return { waited: 'the publish and the list to reload', note: said ? `message: ${said}` : 'no message shown' };
  });
  await f.step('Look at the record now', async () => {
    await scrollTo(sec);
    return { note: `its row says: ${((await sec.textContent()) ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)}` };
  });
  // Harness v2: the last screen in the light theme too (desktop).
  await f.light();
});

// (c) Review and make an assistant's proposed settings change: from Today to its card.
test('flow c: review an assistant’s proposed change', async ({ page }, info) => {
  const f = new Flow(page, info, 'c-card', 'Review and make an assistant’s proposed settings change, from Today to its card');
  const ids = await fixtureIds(page);
  const card = isPhone(info) ? ids.cards.open[1]! : ids.cards.open[0]!;
  await f.step('Open Today', async () => (await open(page, themed('/', 'dark')), { waited: 'Today to load' }));
  const onToday = page.getByRole('main').locator(`a[href^="/cards/"]`);
  if (await onToday.first().isVisible().catch(() => false)) {
    await f.step('Click Today’s link to the card', async () => (await onToday.first().click(), await landed(page), { waited: 'the card to load' }));
  } else {
    f.note('Today shows no card waiting and no link to one (it lists only what an assistant switched off). The card’s link is given in the assistant’s own app; in the Square it is under Activity › Changes by agents.');
    await f.step('Open Activity from the navigation', async () => ({ note: `via ${await navTo(page, 'Activity')}`, waited: 'Activity to load' }));
    await f.step('Click “Changes by agents”', async () => (await page.getByRole('main').getByRole('link', { name: /Changes by agents/ }).first().click(), await landed(page), { waited: 'the changes to load' }));
    const row = page.getByRole('listitem').filter({ has: page.locator(`a[href="/cards/${card}"]`) }).first();
    await f.step('Find Codex’s “drafted changes for you” and click its “open”', async () => {
      await scrollTo(row);
      const said = ((await row.textContent()) ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
      await row.locator(`a[href="/cards/${card}"]`).click();
      await landed(page);
      return { waited: 'the card to load', note: `the row: ${said}` };
    });
  }
  await f.step('Read the card', async () => {
    const boxes = page.getByRole('checkbox');
    const n = await boxes.count();
    let ticked = 0;
    for (let i = 0; i < n; i++) if (await boxes.nth(i).isChecked()) ticked++;
    return { note: `${n} change(s), ${ticked} ticked; the buttons: ${(await page.getByRole('main').getByRole('button').allTextContents()).map((t) => t.trim()).filter(Boolean).join(', ')}` };
  });
  await f.step('Click “Make …”', async () => {
    const make = page.getByRole('button', { name: /^Make / });
    await scrollTo(make);
    const label = ((await make.textContent()) ?? '').trim();
    const said = await withMessage(page, () => make.click());
    await settle(page, 300);
    return { waited: 'the changes to be made and the card to reload', note: `clicked “${label}”${said ? `; message: ${said}` : ''}` };
  });
  await f.step('Look at the card now', async () => ({ note: ((await page.getByRole('main').textContent()) ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) }));
  // Harness v2: the last screen in the light theme too (desktop).
  await f.light();
});

// (d) Undo a change an agent made.
test('flow d: undo a change an agent made', async ({ page }, info) => {
  test.skip(isPhone(info), 'desktop only');
  const f = new Flow(page, info, 'd-undo', 'Undo a change an agent made');
  await f.step('Open Today', async () => (await open(page, themed('/', 'dark')), { waited: 'Today to load' }));
  await f.step('Open Activity from the navigation', async () => ({ note: `via ${await navTo(page, 'Activity')}`, waited: 'Activity to load' }));
  await f.step('Click “Changes by agents”', async () => (await page.getByRole('main').getByRole('link', { name: /Changes by agents/ }).first().click(), await landed(page), { waited: 'both sections to load' }));
  const row = page.getByRole('listitem').filter({ hasText: /Cursor\s*set a wake address/ }).first();
  await f.step('Find “Cursor set a wake address” and click its Undo', async () => {
    await scrollTo(row);
    const said = ((await row.textContent()) ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    const msg = await withMessage(page, () => row.getByRole('button', { name: 'Undo' }).click());
    await settle(page, 300);
    return { waited: 'the undo and the list to reload', note: `the row before: ${said}${msg ? `; message: ${msg}` : ''}` };
  });
  await f.step('Look at the row now', async () => {
    await scrollTo(row);
    return { note: ((await row.textContent()) ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) };
  });
  // Harness v2: the last screen in the light theme too (desktop).
  await f.light();
});

// (e) Add an agent with the setup prompt: copy it on Agents, then (as the AI app would) sign in on the Square's own page
// with "New…".
test('flow e: add an agent with the setup prompt', async ({ page, context }, info) => {
  test.skip(isPhone(info), 'desktop only');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  // The app's own address, where the sign-in returns: a stand-in page (the demo never reaches chatgpt.com).
  await page.route('https://chatgpt.com/**', (r) =>
    r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html lang="en"><title>ChatGPT (stand-in)</title><main><h1>Back in ChatGPT (a stand-in page: the demo never reaches chatgpt.com)</h1></main></html>' }),
  );
  const f = new Flow(page, info, 'e-setup-prompt', 'Add an agent with the setup prompt');
  await f.step('Open Today', async () => (await open(page, themed('/', 'dark')), { waited: 'Today to load' }));
  await f.step('Open Agents from the navigation', async () => ({ note: `via ${await navTo(page, 'Agents')}`, waited: 'Agents to load' }));
  await f.step('Click “Copy setup prompt”', async () => {
    const said = await withMessage(page, () => page.getByRole('button', { name: 'Copy setup prompt' }).first().click());
    const copied = await page.evaluate(() => navigator.clipboard.readText()).catch(() => '(could not read the clipboard)');
    return { waited: 'the prompt to be copied', note: `message: ${said || '(none)'}; copied: “${copied.replace(/\n/g, ' / ')}”` };
  });
  f.note('The owner pastes the prompt into ChatGPT, which connects to the Square and opens its sign-in page: the next step opens that page as the app would (a fresh sign-in request from the demo’s registered ChatGPT app).');
  await f.step('The app opens the Square’s sign-in page', async () => {
    const id = await freshOAuthRequest(page);
    await open(page, themed(`/oauth/consent?request=${id}`, 'dark'));
    // What the page starts at: the choice it has made of its own (c2: "A new agent" / "An existing agent"), and the agent
    // in "Sign in as" where that list shows.
    const list = page.getByRole('combobox', { name: 'Sign in as' });
    const chosen = (await list.count()) ? await list.evaluate((s: HTMLSelectElement) => s.options[s.selectedIndex]?.text ?? '') : '(no list shown)';
    const choice = ((await page.getByRole('radio', { checked: true }).first().locator('xpath=..').textContent({ timeout: 1000 }).catch(() => '')) ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
    return { waited: 'the sign-in page to load', note: `${choice ? `the page starts at: ${choice}; ` : ''}“Sign in as” starts at: ${chosen}` };
  });
  await f.step('Choose a new agent (“A new agent”, or “New…” in “Sign in as”)', async () => {
    await chooseNew(page);
    const name = await page.getByRole('main').getByRole('textbox').first().inputValue().catch(() => '');
    return { note: `the new agent’s name starts as “${name}”` };
  });
  await f.step('Name it “ChatGPT Work”', async () => {
    const field = page.getByRole('main').getByRole('textbox').first();
    await field.fill('');
    await field.pressSequentially('ChatGPT Work', { delay: 10 });
    return { note: `the name field shows “${await field.inputValue()}”` };
  });
  await f.step('Click “Allow”', async () => {
    let said = '';
    const back = page.waitForURL(/chatgpt\.com/, { timeout: 15_000 });
    said = await withMessage(page, () => page.getByRole('button', { name: 'Allow' }).click(), 1500).catch(() => '');
    try {
      await back;
    } catch {
      throw new Error(`the browser stayed on the sign-in page${said ? `; message: ${said}` : ''}`);
    }
    return { waited: 'the Square to send the browser back to the app' };
  });
  await f.step('Back in the Square: open Agents', async () => (await open(page, themed('/agents', 'dark')), { waited: 'Agents to load', note: (await page.getByText('ChatGPT Work').count()) ? 'ChatGPT Work is listed' : 'ChatGPT Work is not listed' }));
  await f.step('Open Today', async () => (await open(page, themed('/', 'dark')), { waited: 'Today to load', note: (await page.getByText(/ChatGPT Work was added/).count()) ? 'Today says ChatGPT Work was added' : 'Today doesn’t mention ChatGPT Work' }));
  // Harness v2: the last screen in the light theme too (desktop).
  await f.light();
});

// (f) Follow a hand-off from Today to its page.
test('flow f: follow a hand-off from Today', async ({ page }, info) => {
  test.skip(isPhone(info), 'desktop only');
  const f = new Flow(page, info, 'f-handoff', 'Follow a hand-off from Today to its page');
  await f.step('Open Today', async () => (await open(page, themed('/', 'dark')), { waited: 'Today to load' }));
  const signpost = page.getByRole('main').getByRole('link', { name: /handed back: / }).first();
  await f.step('Click “Codex handed back: …”', async () => {
    await scrollTo(signpost);
    const said = ((await signpost.textContent()) ?? '').replace(/\s+/g, ' ').trim();
    await signpost.click();
    await landed(page);
    return { waited: 'the hand-off’s page to load', note: `the signpost: ${said}` };
  });
  await f.step('Read the hand-off', async () => ({ note: ((await page.getByRole('main').textContent()) ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) }));
  await f.step('Click the “Hand-offs” breadcrumb', async () => (await page.getByRole('link', { name: 'Hand-offs', exact: true }).first().click(), await landed(page), { waited: 'the list to load' }));
  await f.step('Back on Today', async () => (await open(page, themed('/', 'dark')), { waited: 'Today to load', note: (await page.getByRole('main').getByRole('link', { name: /handed back: / }).count()) ? 'Today still shows the hand-back' : 'Today no longer shows the hand-back (seen)' }));
  // Harness v2: the last screen in the light theme too (desktop).
  await f.light();
});

// (g) Make a desktop-helper key.
test('flow g: make a desktop-helper key', async ({ page }, info) => {
  test.skip(isPhone(info), 'desktop only');
  const f = new Flow(page, info, 'g-helper', 'Make a desktop-helper key');
  await f.step('Open Today', async () => (await open(page, themed('/', 'dark')), { waited: 'Today to load' }));
  await f.step('Open Settings from the navigation', async () => ({ note: `via ${await navTo(page, 'Settings')}`, waited: 'Settings to load' }));
  const card = sectionWith(page, /Desktop helper/);
  await f.step('Scroll to “Desktop helper”', async () => (await scrollTo(card.getByRole('heading', { name: /Desktop helper/ })), { note: `the card: ${((await card.textContent()) ?? '').replace(/\s+/g, ' ').trim().slice(0, 240)}` }));
  await f.step('Tick “Claude Code”', async () => (await card.getByRole('checkbox', { name: /Claude Code/ }).check(), {}));
  await f.step('Name it “Work laptop”', async () => (await card.getByRole('textbox', { name: 'Helper name' }).pressSequentially('Work laptop', { delay: 10 }), {}));
  await f.step('Click “Make a helper key”', async () => {
    await card.getByRole('button', { name: 'Make a helper key' }).click();
    await card.getByText(/tshp_/).first().waitFor({ state: 'visible', timeout: 10_000 });
    const shown = ((await card.textContent()) ?? '').replace(/tshp_[A-Za-z0-9_-]+/g, 'tshp_…(the key, shown once)').replace(/\s+/g, ' ').trim().slice(0, 300);
    return { waited: 'the key to be made', note: `the card now: ${shown}` };
  });
  // Harness v2: the last screen in the light theme too (desktop).
  await f.light();
});

// (h) TensorBank: edit an agent's "Also may save to" (a value with spaces and commas) and save.
test('flow h: edit an agent’s “Also may save to” in TensorBank', async ({ page }, info) => {
  test.skip(isPhone(info), 'desktop only');
  const f = new Flow(page, info, 'h-bank-policy', 'In TensorBank, edit an agent’s “Also may save to” and save');
  const typed = 'Daily digests, Launch, Release Watch Notes';
  await f.step('Open Today', async () => (await open(page, themed('/', 'dark')), { waited: 'Today to load' }));
  // In a Square, TensorBank's own navigation has no Agents (the Square's Agents is the one roster): a bot's TensorBank
  // rules are reached from its page in the Square, Memory access.
  await f.step('Open Agents from the navigation', async () => ({ note: `via ${await navTo(page, 'Agents')}`, waited: 'Agents to load' }));
  await f.step('Click “Morning Digest”', async () => (await page.getByRole('main').getByRole('link', { name: /Morning Digest/ }).first().click(), await landed(page), { waited: 'its page to load' }));
  await f.step('Click the “Memory access” tab', async () => (await page.getByRole('tab', { name: 'Memory access' }).click(), await settle(page, 300), { waited: 'what it may read in TensorBank to load' }));
  await f.step('Click “All rules in TensorBank”', async () => {
    await page.getByRole('link', { name: 'All rules in TensorBank' }).click();
    await page.waitForURL(/\/bank\/agents/, { timeout: 20_000 });
    await landed(page, 300);
    return { waited: 'TensorBank’s Agents to load (another app: a full page load), Morning Digest’s policy open' };
  });
  const field = page.getByRole('textbox', { name: /Also may save to/ });
  await f.step('Scroll to “Also may save to”', async () => (await scrollTo(field), { note: `it shows “${await field.inputValue()}”` }));
  await f.step(`Clear it and type “${typed}”, key by key`, async () => {
    await field.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');
    const seen: string[] = [];
    for (const ch of typed) {
      await page.keyboard.type(ch);
      if (ch === ',' || ch === ' ') seen.push(`after “${ch === ' ' ? 'space' : ch}”: “${await field.inputValue()}”`);
    }
    return { note: `the field shows “${await field.inputValue()}” (typed “${typed}”); along the way: ${seen.slice(0, 6).join('; ')}` };
  });
  await f.step('Click “Save policy”', async () => {
    const said = await withMessage(page, () => page.getByRole('button', { name: 'Save policy' }).click());
    await settle(page, 300);
    return { waited: 'the save', note: said ? `message: ${said}` : 'no message shown' };
  });
  await f.step('Reload and open “Morning Digest” again', async () => {
    const ids = await fixtureIds(page);
    await open(page, themed(`/bank/agents?id=${ids.agents.digest}`, 'dark'));
    await scrollTo(field);
    return { waited: 'TensorBank to load', note: `saved: “${await field.inputValue()}”` };
  });
  // Harness v2: the last screen in the light theme too (desktop).
  await f.light();
});

// ---- Harness v2: the phone's flows d-h (evidence only, not gated) -------------------------------------------------------
// The same jobs as the desktop's d-h, done at the phone's size the way a phone user does them (the Menu instead of the
// sidebar), with a screenshot and a log line per step: interact/flows-phone-flow-<id>.md, shots/flows-phone-flow-<id>-<nn>.png.
// They run after the desktop's flows (which already used their fixtures), so each works on fixtures of its own: (d) Claude
// Code's work item, not Cursor's wake address; (e) "ChatGPT Phone", not "ChatGPT Work"; (f) the handed-back hand-off,
// which the desktop has already seen, so Today may no longer point to it; (g) a key named "Phone"; (h) Release Watch
// Collector's policy, not Morning Digest's. A step that can't be done is recorded as the result and ends the flow; the test
// never fails on it (gate 8 stays the original eleven flows).

// (d, phone) Undo a change an agent made.
test('flow d (phone, evidence): undo a change an agent made', async ({ page }, info) => {
  test.skip(!isPhone(info), 'phone only (the desktop runs flow d above)');
  const f = new Flow(page, info, 'd-undo', 'Undo a change an agent made', true);
  await f.evidence(async () => {
    await f.step('Open Today', async () => (await open(page, themed('/', 'dark')), { waited: 'Today to load' }));
    await f.step('Open Activity from the navigation', async () => ({ note: `via ${await navTo(page, 'Activity')}`, waited: 'Activity to load' }));
    await f.step('Tap “Changes by agents”', async () => (await page.getByRole('main').getByRole('link', { name: /Changes by agents/ }).first().click(), await landed(page), { waited: 'both sections to load' }));
    const row = page.getByRole('listitem').filter({ hasText: /Review the Windows CI logs/ }).first();
    await f.step('Find “Claude Code made a work item” and tap its Undo', async () => {
      await scrollTo(row);
      const said = ((await row.textContent()) ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
      // The desktop's flow finds the button by the word Undo; a design that names it by its consequence only is tapped by
      // its row's last button, and that is said.
      const byName = row.getByRole('button', { name: 'Undo' });
      const btn = (await byName.count()) ? byName.first() : row.getByRole('button').last();
      const label = ((await btn.getAttribute('aria-label')) || (await btn.textContent()) || '').replace(/\s+/g, ' ').trim();
      await btn.scrollIntoViewIfNeeded();
      const msg = await withMessage(page, () => btn.click());
      await settle(page, 300);
      return { waited: 'the undo and the list to reload', note: `the row before: ${said}; tapped “${label}”${msg ? `; message: ${msg}` : ''}` };
    });
    await f.step('Look at the row now', async () => {
      await scrollTo(row);
      return { note: ((await row.textContent()) ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) };
    });
  });
});

// (e, phone) Add an agent with the setup prompt.
test('flow e (phone, evidence): add an agent with the setup prompt', async ({ page, context }, info) => {
  test.skip(!isPhone(info), 'phone only (the desktop runs flow e above)');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => undefined);
  await page.route('https://chatgpt.com/**', (r) =>
    r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>ChatGPT (stand-in)</title><main><h1>Back in ChatGPT (a stand-in page: the demo never reaches chatgpt.com)</h1></main></html>' }),
  );
  const f = new Flow(page, info, 'e-setup-prompt', 'Add an agent with the setup prompt', true);
  const name = 'ChatGPT Phone';
  await f.evidence(async () => {
    await f.step('Open Today', async () => (await open(page, themed('/', 'dark')), { waited: 'Today to load' }));
    await f.step('Open Agents from the navigation', async () => ({ note: `via ${await navTo(page, 'Agents')}`, waited: 'Agents to load' }));
    await f.step('Tap “Copy setup prompt”', async () => {
      const btn = page.getByRole('button', { name: 'Copy setup prompt' }).filter({ visible: true }).first();
      await btn.scrollIntoViewIfNeeded();
      const said = await withMessage(page, () => btn.click());
      const copied = await page.evaluate(() => navigator.clipboard.readText()).catch(() => '(could not read the clipboard)');
      return { waited: 'the prompt to be copied', note: `message: ${said || '(none)'}; copied: “${copied.replace(/\n/g, ' / ')}”` };
    });
    f.note('The owner pastes the prompt into ChatGPT on the phone, which opens the Square’s sign-in page: the next step opens that page as the app would (a fresh sign-in request from the demo’s registered ChatGPT app).');
    await f.step('The app opens the Square’s sign-in page', async () => {
      const id = await freshOAuthRequest(page);
      await open(page, themed(`/oauth/consent?request=${id}`, 'dark'));
      const list = page.getByRole('combobox', { name: 'Sign in as' });
      const chosen = (await list.count()) ? await list.evaluate((s: HTMLSelectElement) => s.options[s.selectedIndex]?.text ?? '') : '(no list shown)';
      const choice = ((await page.getByRole('radio', { checked: true }).first().locator('xpath=..').textContent({ timeout: 1000 }).catch(() => '')) ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
      return { waited: 'the sign-in page to load', note: `${choice ? `the page starts at: ${choice}; ` : ''}“Sign in as” starts at: ${chosen}` };
    });
    await f.step('Choose a new agent (“A new agent”, or “New…” in “Sign in as”)', async () => {
      await chooseNew(page);
      const v = await page.getByRole('main').getByRole('textbox').first().inputValue().catch(() => '');
      return { note: `the new agent’s name starts as “${v}”` };
    });
    await f.step(`Name it “${name}”`, async () => {
      const field = page.getByRole('main').getByRole('textbox').first();
      await field.scrollIntoViewIfNeeded();
      await field.fill('');
      await field.pressSequentially(name, { delay: 10 });
      return { note: `the name field shows “${await field.inputValue()}”` };
    });
    await f.step('Tap “Allow”', async () => {
      const back = page.waitForURL(/chatgpt\.com/, { timeout: 15_000 });
      const btn = page.getByRole('button', { name: 'Allow' }).first();
      await btn.scrollIntoViewIfNeeded();
      const said = await withMessage(page, () => btn.click(), 1500).catch(() => '');
      try {
        await back;
      } catch {
        throw new Error(`the browser stayed on the sign-in page${said ? `; message: ${said}` : ''}`);
      }
      return { waited: 'the Square to send the browser back to the app' };
    });
    await f.step('Back in the Square: open Agents', async () => (await open(page, themed('/agents', 'dark')), { waited: 'Agents to load', note: (await page.getByText(name).count()) ? `${name} is listed` : `${name} is not listed` }));
    await f.step('Open Today', async () => (await open(page, themed('/', 'dark')), { waited: 'Today to load', note: (await page.getByText(new RegExp(`${name} was added`)).count()) ? `Today says ${name} was added` : `Today doesn’t mention ${name}` }));
  });
});

// (f, phone) Follow a hand-off from Today to its page.
test('flow f (phone, evidence): follow a hand-off from Today', async ({ page }, info) => {
  test.skip(!isPhone(info), 'phone only (the desktop runs flow f above)');
  const f = new Flow(page, info, 'f-handoff', 'Follow a hand-off from Today to its page', true);
  const goal = 'Check the pricing page still links to the old checkout';
  await f.evidence(async () => {
    await f.step('Open Today', async () => (await open(page, themed('/', 'dark')), { waited: 'Today to load' }));
    const signpost = page.getByRole('main').getByRole('link', { name: /handed back: / }).first();
    if (await signpost.isVisible().catch(() => false)) {
      await f.step('Tap “Codex handed back: …”', async () => {
        await scrollTo(signpost);
        const said = ((await signpost.textContent()) ?? '').replace(/\s+/g, ' ').trim();
        await signpost.click();
        await landed(page);
        return { waited: 'the hand-off’s page to load', note: `the signpost: ${said}` };
      });
    } else {
      f.note('Today shows no visible “handed back” link to it here (once the desktop’s flow f has opened it, it counts as seen): going through the navigation to Hand-offs.');
      await f.step('Open Work from the navigation', async () => ({ note: `via ${await navTo(page, 'Work')}`, waited: 'Work to load' }));
      await f.step('Tap “Hand-offs”', async () => {
        const link = page.getByRole('link', { name: /^Hand-offs\b/ }).filter({ visible: true }).first();
        await link.scrollIntoViewIfNeeded();
        await link.click();
        await landed(page);
        return { waited: 'the hand-offs to load' };
      });
      await f.step(`Tap “${goal}”`, async () => {
        const link = page.getByRole('main').getByRole('link', { name: new RegExp(goal) }).first();
        await scrollTo(link);
        await link.click();
        await landed(page);
        return { waited: 'the hand-off’s page to load' };
      });
    }
    await f.step('Read the hand-off', async () => ({ note: ((await page.getByRole('main').textContent()) ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) }));
    await f.step('Tap the “Hand-offs” breadcrumb', async () => {
      const crumb = page.getByRole('link', { name: 'Hand-offs', exact: true }).filter({ visible: true }).first();
      await crumb.scrollIntoViewIfNeeded();
      await crumb.click();
      await landed(page);
      return { waited: 'the list to load' };
    });
    await f.step('Back on Today', async () => (await open(page, themed('/', 'dark')), { waited: 'Today to load', note: (await page.getByRole('main').getByRole('link', { name: /handed back: / }).count()) ? 'Today still shows the hand-back' : 'Today no longer shows the hand-back (seen)' }));
  });
});

// (g, phone) Make a desktop-helper key.
test('flow g (phone, evidence): make a desktop-helper key', async ({ page }, info) => {
  test.skip(!isPhone(info), 'phone only (the desktop runs flow g above)');
  const f = new Flow(page, info, 'g-helper', 'Make a desktop-helper key', true);
  await f.evidence(async () => {
    await f.step('Open Today', async () => (await open(page, themed('/', 'dark')), { waited: 'Today to load' }));
    await f.step('Open Settings from the navigation', async () => ({ note: `via ${await navTo(page, 'Settings')}`, waited: 'Settings to load' }));
    const card = sectionWith(page, /Desktop helper/);
    await f.step('Scroll to “Desktop helper”', async () => (await scrollTo(card.getByRole('heading', { name: /Desktop helper/ })), { note: `the card: ${((await card.textContent()) ?? '').replace(/\s+/g, ' ').trim().slice(0, 240)}` }));
    await f.step('Tick “Claude Code”', async () => {
      const box = card.getByRole('checkbox', { name: /Claude Code/ });
      await box.scrollIntoViewIfNeeded();
      await box.check();
      return {};
    });
    await f.step('Name it “Phone”', async () => {
      const field = card.getByRole('textbox', { name: 'Helper name' });
      await field.scrollIntoViewIfNeeded();
      await field.pressSequentially('Phone', { delay: 10 });
      return {};
    });
    await f.step('Tap “Make a helper key”', async () => {
      const btn = card.getByRole('button', { name: 'Make a helper key' });
      await btn.scrollIntoViewIfNeeded();
      await btn.click();
      await card.getByText(/tshp_/).first().waitFor({ state: 'visible', timeout: 10_000 });
      const shown = ((await card.textContent()) ?? '').replace(/tshp_[A-Za-z0-9_-]+/g, 'tshp_…(the key, shown once)').replace(/\s+/g, ' ').trim().slice(0, 300);
      return { waited: 'the key to be made', note: `the card now: ${shown}` };
    });
  });
});

// (h, phone) TensorBank: edit an agent's "Also may save to" and save.
test('flow h (phone, evidence): edit an agent’s “Also may save to” in TensorBank', async ({ page }, info) => {
  test.skip(!isPhone(info), 'phone only (the desktop runs flow h above)');
  const f = new Flow(page, info, 'h-bank-policy', 'In TensorBank, edit an agent’s “Also may save to” and save', true);
  const typed = 'Release Watch Notes, Launch, Weekly reviews';
  await f.evidence(async () => {
    await f.step('Open Today', async () => (await open(page, themed('/', 'dark')), { waited: 'Today to load' }));
    await f.step('Open Agents from the navigation', async () => ({ note: `via ${await navTo(page, 'Agents')}`, waited: 'Agents to load' }));
    await f.step('Tap “Release Watch Collector”', async () => {
      const link = page.getByRole('main').getByRole('link', { name: /Release Watch Collector/ }).first();
      await link.scrollIntoViewIfNeeded();
      await link.click();
      await landed(page);
      return { waited: 'its page to load' };
    });
    await f.step('Tap the “Memory access” tab', async () => {
      const tab = page.getByRole('tab', { name: 'Memory access' });
      await tab.scrollIntoViewIfNeeded();
      await tab.click();
      await settle(page, 300);
      return { waited: 'what it may read in TensorBank to load' };
    });
    await f.step('Tap “All rules in TensorBank”', async () => {
      const link = page.getByRole('link', { name: 'All rules in TensorBank' }).filter({ visible: true }).first();
      await link.scrollIntoViewIfNeeded();
      await link.click();
      await page.waitForURL(/\/bank\/agents/, { timeout: 20_000 });
      await landed(page, 300);
      return { waited: 'TensorBank’s Agents to load (another app: a full page load), Release Watch Collector’s policy open' };
    });
    const field = page.getByRole('textbox', { name: /Also may save to/ });
    await f.step('Scroll to “Also may save to”', async () => (await scrollTo(field), { note: `it shows “${await field.inputValue()}”` }));
    await f.step(`Clear it and type “${typed}”, key by key`, async () => {
      await field.click();
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Delete');
      const seen: string[] = [];
      for (const ch of typed) {
        await page.keyboard.type(ch);
        if (ch === ',' || ch === ' ') seen.push(`after “${ch === ' ' ? 'space' : ch}”: “${await field.inputValue()}”`);
      }
      return { note: `the field shows “${await field.inputValue()}” (typed “${typed}”); along the way: ${seen.slice(0, 6).join('; ')}` };
    });
    await f.step('Tap “Save policy”', async () => {
      const btn = page.getByRole('button', { name: 'Save policy' });
      await btn.scrollIntoViewIfNeeded();
      const said = await withMessage(page, () => btn.click());
      await settle(page, 300);
      return { waited: 'the save', note: said ? `message: ${said}` : 'no message shown' };
    });
    await f.step('Reload and open “Release Watch Collector” again', async () => {
      const ids = await fixtureIds(page);
      await open(page, themed(`/bank/agents?id=${ids.agents.collector}`, 'dark'));
      await scrollTo(field);
      return { waited: 'TensorBank to load', note: `saved: “${await field.inputValue()}”` };
    });
  });
});

// (i) TensorHall H8: import a Hall pack as drafts: Settings › Hall packs › choose the file › see what it holds › Import.
test('flow i: import a Hall pack as drafts', async ({ page }, info) => {
  const f = new Flow(page, info, 'i-hall-pack', 'Import a Hall pack as drafts');
  await f.step('Open TensorHall’s Settings', async () => (await open(page, themed('/hall/settings', 'dark')), { waited: 'Settings to load' }));
  await f.step('Choose a pack file under Hall packs', async () => {
    await page.getByLabel('Pack file').setInputFiles({ name: 'hall-pack-writer-and-reviewer.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(DEMO_PACK)) });
    const preview = page.locator('.hall-pack-preview');
    await preview.waitFor({ state: 'visible', timeout: 10_000 });
    await preview.scrollIntoViewIfNeeded();
    return { waited: 'what the pack holds', note: (await preview.innerText()).replace(/\s+/g, ' ').slice(0, 200) };
  });
  await f.step('Click “Import as drafts”', async () => {
    await page.getByRole('button', { name: 'Import as drafts' }).click();
    await page.waitForURL(/\/hall\/plans\/hpl_/, { timeout: 15_000 });
    await settle(page, 300);
    return { waited: 'the new draft plan to open', note: `${new URL(page.url()).pathname}: ${(await page.getByRole('heading', { level: 1 }).first().innerText().catch(() => '')).slice(0, 80)}` };
  });
  await f.light();
});
