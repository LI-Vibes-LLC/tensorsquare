// Harness v2, evidence only (never a gate; a test fails only if the browser itself breaks): two records for
// the judges, both viewports, dark theme, main pass (they change nothing in the demo).
//
// 1. "ix app-switch round trip": what happens to the owner's place when they go to TensorBank through the top bar's app
//    switch and come back. (A) A feed's records page scrolled down; to TensorBank, open a record; back to the Square: where
//    it lands (address, heading, scroll, focus, whether the records scrolled to are on screen); to TensorBank again: is the
//    record still open? (B) An agent's page with its "Memory access" tab chosen: to TensorBank and back: which tab? (C) An
//    unsaved draft in Today's answer field: to TensorBank and back: is the draft kept? (D) A draft in "Ask an agent" (a
//    dialog): can the switch be reached with it open; closed with Escape and opened again: is the draft kept; closed,
//    to TensorBank and back, opened again: is it kept?
//    interact/<viewport>-roundtrip.md (and .json), shots/<viewport>-ix-roundtrip-<nn>-dark.png. What happens is recorded,
//    not judged.
// 2. "ix aria forms": the accessibility tree (Playwright's ARIA snapshot) of the key forms: the app sign-in page with "New"
//    (consent-new), TensorBank's agent policy (bank-agent-policy), Settings › Desktop helper (settings-helper), a feed
//    record's preview (publish-preview) and a change card (card-open), each opened as its screenshot is (tests/hc.ts
//    PAGES). interact/<viewport>-aria-forms.md.
import { type Locator, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { appSwitch, fixtureIds, focusInfo, landed, open, openCapturedOnly, outDir, PAGES, sectionWith, settle, test, themed, writeJson } from './hc';

type Rec = Record<string, unknown>;

const clean = (s: string | null | undefined, n = 160) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** The address without ?theme=dark. */
function here(page: Page): string {
  const u = new URL(page.url());
  return `${u.pathname}${u.search.replace(/[?&]theme=dark/, '').replace(/^&/, '?')}`;
}

/** How far the page and its scrolling containers are scrolled (the app scrolls its main column). */
async function scrollState(page: Page): Promise<Rec> {
  return page.evaluate(() => {
    const out: string[] = [];
    const doc = document.scrollingElement!;
    if (doc.scrollTop > 0) out.push(`page ${Math.round(doc.scrollTop)} px`);
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('*'))) {
      const oy = getComputedStyle(el).overflowY;
      if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight && el.scrollTop > 0) {
        out.push(`${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${el.getAttribute('aria-label') ? `[${el.getAttribute('aria-label')}]` : ''} ${Math.round(el.scrollTop)} px`);
      }
    }
    return { scrolled: out.length ? out.join(', ') : 'not scrolled (at the top)' };
  });
}

async function h1(page: Page): Promise<string> {
  return clean(await page.getByRole('heading', { level: 1 }).first().textContent({ timeout: 1500 }).catch(() => ''), 90);
}

/** Whether a locator's box is (at least partly) inside the viewport. */
async function onScreen(page: Page, l: Locator): Promise<boolean> {
  const b = await l.boundingBox().catch(() => null);
  const vp = page.viewportSize();
  return !!b && !!vp && b.y + b.height > 0 && b.y < vp.height && b.width > 0;
}

/** Runs a step; records what it returns or its error; never throws. */
async function step(log: Rec[], what: string, fn: () => Promise<Rec>): Promise<boolean> {
  try {
    log.push({ step: what, ...(await fn()) });
    return true;
  } catch (e) {
    log.push({ step: what, error: clean(String((e as Error).message ?? e).split('\n')[0], 220) });
    return false;
  }
}

async function toBank(page: Page): Promise<void> {
  await appSwitch(page).getByRole('link', { name: /TensorBank/ }).click({ timeout: 5000 });
  await page.waitForURL(/\/bank(\/|$|\?)/, { timeout: 20_000 });
  await landed(page, 250);
}
async function toSquare(page: Page): Promise<void> {
  await appSwitch(page).getByRole('link', { name: /TensorSquare/ }).click({ timeout: 5000 });
  await page.waitForURL((u) => !u.pathname.startsWith('/bank'), { timeout: 20_000 });
  await landed(page, 250);
}

test('ix app-switch round trip', async ({ page }, info) => {
  test.setTimeout(180_000);
  const log: Rec[] = [];
  let shots = 0;
  const shot = async () => {
    const f = `${info.project.name}-ix-roundtrip-${String(++shots).padStart(2, '0')}-dark.png`;
    await page.screenshot({ path: path.join(outDir(info, 'shots'), f), animations: 'disabled', caret: 'hide' }).catch(() => undefined);
    return f;
  };
  const where = async () => ({ at: here(page), h1: await h1(page), ...(await scrollState(page)), focus: await focusInfo(page).catch(() => ({})) });
  const ids = await fixtureIds(page);
  const bankTitle = 'Morning digest — 13 November';

  // (A) A feed's records, scrolled down to its oldest record.
  const oldest = 'Release Watch daily — 2026-11-08';
  log.push({ part: 'A. A place in the Square: a feed’s records, scrolled down' });
  const okA = await step(log, `Open the feed release-watch-raw and scroll down to “${oldest}”`, async () => {
    await open(page, themed(`/publish/${ids.feed}`, 'dark'));
    const sec = sectionWith(page, oldest);
    await sec.scrollIntoViewIfNeeded();
    await settle(page, 150, 1500);
    return { ...(await where()), [`“${oldest}” on screen`]: await onScreen(page, sec), shot: await shot() };
  });
  if (okA) {
    await step(log, 'Top bar: TensorBank', async () => (await toBank(page), { ...(await where()), shot: await shot() }));
    let record = '';
    await step(log, `Open the record “${bankTitle}”`, async () => {
      await page.getByRole('main').getByText(bankTitle).first().click({ timeout: 5000 });
      await settle(page, 250, 3000);
      record = new URL(page.url()).searchParams.get('r') ?? '';
      return { ...(await where()), recordInAddress: record || '(none)', recordShown: await page.getByRole('heading', { name: bankTitle }).first().isVisible().catch(() => false), shot: await shot() };
    });
    await step(log, 'Top bar: TensorSquare (back)', async () => {
      await toSquare(page);
      const sec = sectionWith(page, oldest);
      return {
        ...(await where()),
        backOnTheFeed: new URL(page.url()).pathname === `/publish/${ids.feed}`,
        [`“${oldest}” on screen`]: (await sec.count()) ? await onScreen(page, sec) : 'not on this page',
        shot: await shot(),
      };
    });
    await step(log, 'Top bar: TensorBank again', async () => {
      await toBank(page);
      const r = new URL(page.url()).searchParams.get('r') ?? '';
      return {
        ...(await where()),
        sameRecordInAddress: !!record && r === record,
        recordShown: await page.getByRole('heading', { name: bankTitle }).first().isVisible().catch(() => false),
        shot: await shot(),
      };
    });
  }

  // (B) A tab chosen on an agent's page.
  log.push({ part: 'B. A tab chosen: Morning Digest’s “Memory access”' });
  const okB = await step(log, 'Open Morning Digest’s page and choose its “Memory access” tab', async () => {
    await open(page, themed(`/agents/${ids.agents.digest}`, 'dark'));
    const tab = page.getByRole('tab', { name: 'Memory access' });
    await tab.scrollIntoViewIfNeeded();
    await tab.click({ timeout: 5000 });
    await settle(page, 250, 3000);
    return { ...(await where()), selectedTab: clean(await page.getByRole('tab', { selected: true }).first().textContent().catch(() => ''), 40), shot: await shot() };
  });
  if (okB) {
    await step(log, 'Top bar: TensorBank', async () => (await toBank(page), { ...(await where()), shot: await shot() }));
    await step(log, 'Top bar: TensorSquare (back)', async () => {
      await toSquare(page);
      return { ...(await where()), selectedTab: clean(await page.getByRole('tab', { selected: true }).first().textContent({ timeout: 1500 }).catch(() => '(no tab selected on this page)'), 40), shot: await shot() };
    });
  }

  // (C) An unsaved draft in a form on the page: Today's answer to an agent's question.
  log.push({ part: 'C. An unsaved draft: Today’s answer to Claude Code’s question' });
  const draft = 'Skip them for the release build; fix them next week.';
  const answer = (p: Page) => p.getByRole('main').getByRole('textbox').first();
  const okC = await step(log, 'Open Today and type an answer (not sent)', async () => {
    await open(page, themed('/', 'dark'));
    const f = answer(page);
    await f.scrollIntoViewIfNeeded();
    await f.click({ timeout: 5000 });
    await f.pressSequentially(draft, { delay: 5 });
    const name = clean((await f.getAttribute('aria-label')) || (await f.getAttribute('placeholder')) || '', 60);
    return { ...(await where()), field: name || '(unnamed)', value: await f.inputValue(), shot: await shot() };
  });
  if (okC) {
    await step(log, 'Top bar: TensorBank', async () => (await toBank(page), { ...(await where()), shot: await shot() }));
    await step(log, 'Top bar: TensorSquare (back)', async () => {
      await toSquare(page);
      const onToday = new URL(page.url()).pathname === '/';
      if (!onToday) return { ...(await where()), draftKept: 'not on Today', shot: await shot() };
      const f = answer(page);
      await f.scrollIntoViewIfNeeded().catch(() => undefined);
      const v = await f.inputValue().catch(() => '');
      return { ...(await where()), value: v, draftKept: v === draft ? 'yes' : v ? 'partly' : 'no', shot: await shot() };
    });
  }

  // (D) A draft in "Ask an agent" (a dialog).
  log.push({ part: 'D. An unsaved draft in “Ask an agent”' });
  const question = 'What did the launch replies say about pricing?';
  const dialog = page.getByRole('dialog', { name: /Ask an agent/ });
  const okD = await step(log, 'On Today, open “Ask an agent”, tick the first agent and type a question (not sent)', async () => {
    await open(page, themed('/', 'dark'));
    const trigger = page.getByRole('main').getByRole('button', { name: /Ask an agent/ }).or(page.getByRole('main').getByRole('link', { name: /Ask an agent/ })).first();
    await trigger.click({ timeout: 5000 });
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.getByRole('checkbox').first().check({ timeout: 3000 }).catch(() => undefined);
    const q = dialog.getByRole('textbox').last();
    await q.click();
    await q.pressSequentially(question, { delay: 5 });
    return { ...(await where()), ticked: await dialog.getByRole('checkbox').first().isChecked().catch(() => 'no checkbox'), value: await q.inputValue(), shot: await shot() };
  });
  if (okD) {
    await step(log, 'With it open, click TensorBank in the top bar', async () => {
      try {
        await appSwitch(page).getByRole('link', { name: /TensorBank/ }).click({ timeout: 3000 });
        await page.waitForURL(/\/bank(\/|$|\?)/, { timeout: 10_000 });
        await landed(page, 250);
        const r: Rec = { reached: 'yes: it switched with the dialog open', ...(await where()), shot: await shot() };
        await toSquare(page);
        return { ...r, back: here(page), dialogOpenAgain: await dialog.isVisible().catch(() => false) };
      } catch (e) {
        return { reached: `no: ${clean(String((e as Error).message).split('\n')[0], 140)}`, note: 'the dialog is modal: the top bar behind it cannot be clicked', ...(await where()), shot: await shot() };
      }
    });
    await step(log, 'Escape, then open “Ask an agent” again', async () => {
      if (await dialog.isVisible().catch(() => false)) await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
      const closed = !(await dialog.isVisible().catch(() => false));
      const trigger = page.getByRole('main').getByRole('button', { name: /Ask an agent/ }).or(page.getByRole('main').getByRole('link', { name: /Ask an agent/ })).first();
      await trigger.click({ timeout: 5000 });
      await dialog.waitFor({ state: 'visible', timeout: 5000 });
      const v = await dialog.getByRole('textbox').last().inputValue().catch(() => '');
      return { closedByEscape: closed, ...(await where()), value: v, draftKept: v === question ? 'yes' : v ? 'partly' : 'no', ticked: await dialog.getByRole('checkbox').first().isChecked().catch(() => 'no checkbox'), shot: await shot() };
    });
    // The round trip itself, the way it can be done: the dialog closed (Escape), TensorBank and back, then opened again.
    await step(log, 'Escape, top bar: TensorBank, top bar: TensorSquare (back), open “Ask an agent” again', async () => {
      if (await dialog.isVisible().catch(() => false)) await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
      await toBank(page);
      const bank = here(page);
      await toSquare(page);
      const landedAt = await where();
      const trigger = page.getByRole('main').getByRole('button', { name: /Ask an agent/ }).or(page.getByRole('main').getByRole('link', { name: /Ask an agent/ })).first();
      const openNow = await dialog.isVisible().catch(() => false);
      if (!openNow) {
        await trigger.click({ timeout: 5000 });
        await dialog.waitFor({ state: 'visible', timeout: 5000 });
      }
      const v = await dialog.getByRole('textbox').last().inputValue().catch(() => '');
      return { inTensorBank: bank, backOn: landedAt, dialogOpenOnReturn: openNow, value: v, draftKept: v === question ? 'yes' : v ? 'partly' : 'no', shot: await shot() };
    });
  }

  const d = outDir(info, 'interact');
  writeJson(path.join(d, `${info.project.name}-roundtrip.json`), log);
  const cell = (v: unknown): string => (v && typeof v === 'object' ? Object.entries(v as Rec).map(([k, x]) => `${k}: ${cell(x)}`).join('; ') : String(v));
  const lines = log.map((r) =>
    r.part ? `\n## ${r.part}\n` : `- **${r.step}**: ${Object.entries(r).filter(([k]) => k !== 'step').map(([k, v]) => `${k} = ${cell(v)}`).join(' · ')}`,
  );
  fs.writeFileSync(
    path.join(d, `${info.project.name}-roundtrip.md`),
    `# App-switch round trip (${info.project.name}, dark)\n\nEvidence only: what happens, not a check. Each switch is the top bar’s TensorSquare / TensorBank switch, clicked. “scrolled” lists the page or containers scrolled away from the top; “focus” is where keyboard focus is after landing.\n${lines.join('\n')}\n`,
  );
});

// ---- ARIA snapshots of the key forms ----------------------------------------------------------------------------------

const FORMS: { page: string; what: string; scope: (p: Page) => Locator }[] = [
  { page: 'consent-new', what: 'The app sign-in page with “New” chosen', scope: (p) => p.getByRole('main') },
  { page: 'bank-agent-policy', what: 'TensorBank: an agent’s policy (Morning Digest)', scope: (p) => p.getByRole('main') },
  { page: 'settings-helper', what: 'Settings › Desktop helper', scope: (p) => sectionWith(p, /Desktop helper/) },
  { page: 'publish-preview', what: 'Publish: a record’s preview (“Release Watch daily — 2026-11-13”)', scope: (p) => sectionWith(p, /Release Watch daily — 2026-11-13/) },
  { page: 'card-open', what: 'A change card waiting for the owner', scope: (p) => p.getByRole('main') },
];

test('ix aria forms', async ({ page }, info) => {
  test.setTimeout(120_000);
  const MAX = 400;
  const parts: string[] = [];
  for (const f of FORMS) {
    const p = PAGES.find((x) => x.name === f.page)!;
    let undo = async () => {};
    try {
      undo = await openCapturedOnly(page, p, 'dark');
      let scope = f.scope(page);
      let note = '';
      if (!(await scope.count())) {
        scope = page.getByRole('main');
        note = ' (its own section was not found: the whole main landmark)';
      }
      const lines = (await scope.first().ariaSnapshot()).split('\n');
      const cut = lines.length > MAX ? `\n# … ${lines.length - MAX} more lines left out` : '';
      parts.push(`## ${f.what} (\`${f.page}\`: ${p.url})${note}\n\n\`\`\`yaml\n${lines.slice(0, MAX).join('\n')}${cut}\n\`\`\``);
    } catch (e) {
      parts.push(`## ${f.what} (\`${f.page}\`)\n\n(error: ${clean(String((e as Error).message).split('\n')[0], 200)})`);
    }
    // Only this page's stub (none of these has one): never page.unrouteAll, which would take the read-only routes away too.
    await undo().catch(() => undefined);
  }
  fs.writeFileSync(
    path.join(outDir(info, 'interact'), `${info.project.name}-aria-forms.md`),
    `# Accessibility tree of the key forms (${info.project.name}, dark)\n\nPlaywright’s ARIA snapshot of each form as its screenshot shows it (the same page and state). Roles, accessible names, states (checked, disabled, expanded, selected) and values as a screen reader gets them.\n\n${parts.join('\n\n')}\n`,
  );
});
