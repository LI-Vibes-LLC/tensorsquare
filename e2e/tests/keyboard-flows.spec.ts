// Harness v2, evidence only: two flows done with the keyboard alone at the desktop size (1440×900, dark):
// (a) approve a held message from Today, (b) publish a feed item. Only keys a keyboard user presses: Tab, Shift+Tab, Enter,
// Space, Escape, the app's own shortcuts (and, only when Tab can't get there, Ctrl+K: said as such). Every key press is a
// line in interact/desktop-keyboard-flows.md (and .json): the key, where focus is after it (role, accessible name, whether a
// focus ring shows: an outline or a box shadow while :focus-visible), the address; screenshots at each landing and at the
// end, shots/desktop-ix-kbd-flow-<a|b>-<nn>-dark.png. Whether each flow completes is the result; the test never fails on
// it (not a gate).
//
// Where it runs: these change the demo (a message approved, a record published), so they run in the flows pass. They are
// in the flows-phone project, at the desktop's size (test.use below), so they run after every other flow, desktop and
// phone (Playwright runs the flows pass project by project, one worker, files in name order: flows.spec.ts first), and
// leave the original flows' evidence exactly as it was. The fixtures are their own: (a) Fable Fixture's question to Grok
// Fixture ("Ask Grok how our launch post landed…"; the desktop's flow a approves ChatGPT's, the phone's Claude Code's
// hand-off), (b) the feed's held record "Release Watch daily — 2026-11-11" (the two records waiting for review are the mouse
// flows'; a held one is published the same way, Preview and publish, then Publish this version).
import { type Locator, type Page, type TestInfo } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { landed, open, openPalette, outDir, sectionWith, settle, test, themed, typeQuery, writeJson } from './hc';

type Rec = Record<string, unknown>;

/** Where focus is, for a keyboard user: role, accessible name (approximate), whether a ring shows, landmark, on screen. */
async function focusNow(page: Page): Promise<Rec> {
  return page.evaluate(() => {
    const a = document.activeElement as HTMLElement | null;
    if (!a || a === document.body || a === document.documentElement) return { role: 'body (nothing focused)', ring: false };
    const lb = a.getAttribute('aria-labelledby');
    const byId = lb ? lb.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ') : '';
    const labels = (a as HTMLInputElement).labels ? Array.from((a as HTMLInputElement).labels ?? []).map((l) => l.textContent ?? '').join(' ') : '';
    const name = (a.getAttribute('aria-label') || byId || labels || a.textContent || (a as HTMLInputElement).placeholder || a.getAttribute('title') || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    const implicit: Record<string, string> = { A: 'link', BUTTON: 'button', INPUT: 'textbox', SELECT: 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button', ARTICLE: 'article' };
    let role = a.getAttribute('role') || implicit[a.tagName] || a.tagName.toLowerCase();
    if (a.tagName === 'INPUT' && ['checkbox', 'radio'].includes((a as HTMLInputElement).type)) role = (a as HTMLInputElement).type;
    const cs = getComputedStyle(a);
    const outline = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0;
    const shadow = !!cs.boxShadow && cs.boxShadow !== 'none';
    const fv = a.matches(':focus-visible');
    const lm = a.closest('dialog,[role=dialog],nav,[role=navigation],main,[role=main],header,[role=banner],aside,[role=complementary]');
    const landmark = lm ? `${lm.getAttribute('role') || lm.tagName.toLowerCase()}${lm.getAttribute('aria-label') ? ` "${lm.getAttribute('aria-label')}"` : ''}` : '';
    const r = a.getBoundingClientRect();
    return {
      role,
      name,
      ring: fv && (outline || shadow),
      ringStyle: outline ? `outline ${cs.outlineWidth} ${cs.outlineStyle} ${cs.outlineColor}` : shadow ? `box-shadow ${cs.boxShadow.slice(0, 60)}` : 'none',
      focusVisible: fv,
      landmark,
      onScreen: r.bottom > 0 && r.top < innerHeight && r.width > 0,
    };
  });
}

/** One keyboard flow's log: a line per key, screenshots at landings. */
class Keys {
  lines: Rec[] = [];
  private shots = 0;
  completed: boolean | null = null;
  result = '';
  constructor(
    private page: Page,
    private info: TestInfo,
    readonly id: string,
    readonly title: string,
  ) {}

  private where(): string {
    const u = new URL(this.page.url());
    return `${u.pathname}${u.search.replace(/[?&]theme=dark/, '').replace(/^&/, '?')}`;
  }

  async press(key: string, why = ''): Promise<Rec> {
    await this.page.keyboard.press(key);
    await this.page.waitForTimeout(/Tab$/.test(key) ? 50 : 150);
    const line: Rec = { n: this.lines.length + 1, key, ...(why ? { why } : {}), focus: await focusNow(this.page).catch(() => ({})), at: this.where() };
    this.lines.push(line);
    return line;
  }

  note(text: string): void {
    this.lines.push({ n: this.lines.length + 1, key: '(observed)', note: text, at: this.where() });
  }

  async shot(label: string): Promise<void> {
    const file = `desktop-ix-kbd-flow-${this.id}-${String(++this.shots).padStart(2, '0')}-dark.png`;
    await this.page.screenshot({ path: path.join(outDir(this.info, 'shots'), file), animations: 'disabled', caret: 'hide' }).catch(() => undefined);
    const last = this.lines.at(-1);
    if (last && !last.shot) {
      last.shot = file;
      last.shotOf = label;
    } else this.lines.push({ n: this.lines.length + 1, key: '(screenshot)', note: label, shot: file, at: this.where() });
  }

  /**
   * Presses Tab until focus is on (or inside) an element marked data-hc-kbd (marked by the caller), at most `max` times.
   * `expand`: a collapsed navigation toggle whose text matches it is opened with Enter on the way (a folded section).
   */
  async tabTo(max: number, expand?: RegExp, remark?: () => Promise<unknown>): Promise<boolean> {
    for (let i = 0; i < max; i++) {
      const line = await this.press('Tab');
      const there = await this.page.evaluate(() => !!document.activeElement?.closest('[data-hc-kbd]'));
      if (there) {
        line.reached = true;
        return true;
      }
      if (expand) {
        const open = await this.page.evaluate(
          (src) => {
            const a = document.activeElement as HTMLElement | null;
            if (!a || a.getAttribute('aria-expanded') !== 'false' || !a.closest('nav,[role=navigation]')) return false;
            // What a keyboard user learns about the folded section: the toggle's own text, its description (a tooltip
            // read as its description) and the lines shown beside it (its section's text, up to a few levels out).
            const ids = (a.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
            let around = a.textContent ?? '';
            for (let p = a.parentElement, i = 0; p && i < 4; p = p.parentElement, i++) if ((p.textContent ?? '').length < 300) around = p.textContent ?? '';
            const said = [a.textContent ?? '', ...ids.map((id) => document.getElementById(id)?.textContent ?? ''), around].join(' ');
            return new RegExp(src).test(said);
          },
          expand.source,
        );
        if (open) {
          await this.press('Enter', 'a folded section that holds it: opened');
          // What the section shows now (links rendered only once it is open) is marked too.
          if (remark) await remark();
        }
      }
    }
    return false;
  }
}

/** Marks what a flow tabs to (data-hc-kbd), clearing earlier marks; false if there is none. */
async function mark(page: Page, target: Locator): Promise<boolean> {
  await page.evaluate(() => document.querySelectorAll('[data-hc-kbd]').forEach((e) => e.removeAttribute('data-hc-kbd')));
  const n = await target.count();
  for (let i = 0; i < n; i++) await target.nth(i).evaluate((e) => e.setAttribute('data-hc-kbd', '')).catch(() => undefined);
  return n > 0;
}

/** Visible status and alert texts. */
async function said(page: Page): Promise<string[]> {
  const all = (await page.getByRole('status').filter({ visible: true }).allTextContents().catch(() => [])).concat(await page.getByRole('alert').filter({ visible: true }).allTextContents().catch(() => []));
  return all.map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean);
}
async function newMessage(page: Page, before: string[], timeout = 4000): Promise<string> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const fresh = (await said(page)).find((t) => !before.includes(t));
    if (fresh) return fresh;
    await page.waitForTimeout(100);
  }
  return '';
}

interface Done {
  flow: string;
  title: string;
  completed: boolean | null;
  result: string;
  keys: Rec[];
}

/** Writes this flow into interact/desktop-keyboard-flows.json and .md, keeping the other flow's (each test writes its own). */
function write(info: TestInfo, k: Keys): void {
  const d = outDir(info, 'interact');
  const file = path.join(d, 'desktop-keyboard-flows.json');
  let done: Done[] = [];
  try {
    done = JSON.parse(fs.readFileSync(file, 'utf8')) as Done[];
  } catch {
    done = [];
  }
  done = done.filter((x) => x.flow !== k.id).concat({ flow: k.id, title: k.title, completed: k.completed, result: k.result, keys: k.lines });
  done.sort((a, b) => a.flow.localeCompare(b.flow));
  writeJson(file, done);
  const flows = done.map((x) => ({ id: x.flow, title: x.title, completed: x.completed, result: x.result, lines: x.keys }));
  const out: string[] = [
    '# Keyboard-only flows (desktop 1440×900, dark)',
    '',
    'Evidence only, not a gate. Each flow is done with the keyboard alone: Tab, Shift+Tab, Enter, Space, Escape and the app’s own shortcuts (Ctrl+K only where Tab could not get there, and said). After each key: where focus is (role, “name”), whether a focus ring shows (an outline or box shadow while :focus-visible: yes/no) and the address. Run at the end of the flows pass, after the mouse flows.',
    '',
  ];
  for (const f of flows) {
    const keys = f.lines.filter((l) => !String(l.key).startsWith('('));
    const count = (k: string) => keys.filter((l) => l.key === k).length;
    const noRing = keys.filter((l) => (l.focus as Rec | undefined)?.ring === false && !String((l.focus as Rec | undefined)?.role ?? '').startsWith('body')).length;
    const onBody = keys.filter((l) => String((l.focus as Rec | undefined)?.role ?? '').startsWith('body')).length;
    out.push(`## Flow ${f.id}: ${f.title}`, '');
    out.push(`- Completed: ${f.completed ? 'yes' : 'no'}${f.result ? ` (${f.result})` : ''}`);
    out.push(`- Keys pressed: ${keys.length} (Tab ${count('Tab')}, Shift+Tab ${count('Shift+Tab')}, Enter ${count('Enter')}, Space ${count('Space')}, Escape ${count('Escape')}${keys.length - count('Tab') - count('Shift+Tab') - count('Enter') - count('Space') - count('Escape') ? `, other ${keys.length - count('Tab') - count('Shift+Tab') - count('Enter') - count('Space') - count('Escape')}` : ''})`);
    out.push(`- Focus stops without a visible ring: ${noRing} of ${keys.length - onBody}; on the page body (nothing focused): ${onBody}`, '');
    out.push('| # | Key | Focus after it | Ring | Address | Shot |', '|---|---|---|---|---|---|');
    for (const l of f.lines) {
      const fo = (l.focus ?? {}) as Rec;
      const focus = l.key === '(observed)' || l.key === '(screenshot)' ? String(l.note ?? '') : `${fo.role ?? ''}${fo.name ? ` “${fo.name}”` : ''}${fo.landmark ? ` in ${fo.landmark}` : ''}${fo.onScreen === false ? ' (off screen)' : ''}${l.why ? `; ${l.why}` : ''}${l.reached ? '; **the target**' : ''}`;
      const ring = l.focus ? (fo.ring ? `yes (${fo.ringStyle})` : String(fo.role ?? '').startsWith('body') ? '-' : 'no') : '';
      out.push(`| ${l.n} | ${l.key} | ${focus.replace(/\|/g, '/')} | ${ring} | \`${l.at ?? ''}\` | ${l.shot ? `${l.shot}${l.shotOf ? ` (${l.shotOf})` : ''}` : ''} |`);
    }
    out.push('');
  }
  fs.writeFileSync(path.join(d, 'desktop-keyboard-flows.md'), out.join('\n'));
}

test.describe('keyboard-only flows at the desktop size', () => {
  test.use({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false });

  test('keyboard flow a (desktop size, evidence): approve a held message from Today', async ({ page }, info) => {
    test.skip(info.project.name !== 'flows-phone', 'runs once, last in the flows pass (the flows-phone project, at the desktop size)');
    const k = new Keys(page, info, 'a', 'Approve a held message from Today, keyboard only');
    try {
      await open(page, themed('/', 'dark'));
      k.note('Opened Today (the address; not a key). Focus as the page opens: ' + JSON.stringify(await focusNow(page)));
      await k.shot('Today as it opens');
      const lane = page.getByRole('region', { name: 'Held messages' });
      let card = lane.getByRole('article').filter({ hasText: /launch post landed on X last week/ }).first();
      if (!(await card.count())) {
        card = lane.getByRole('article').first();
        k.note('Fable Fixture’s question about the launch post is not in Held messages; the first held message is used instead.');
      }
      const label = ((await card.getAttribute('aria-label').catch(() => null)) ?? ((await card.textContent().catch(() => '')) ?? '').slice(0, 80)).replace(/\s+/g, ' ').trim();
      if (!(await mark(page, card.getByRole('button', { name: /^Approve/ })))) throw new Error('no Approve button on the held message');
      k.note(`Target: “Approve and send” on the held message “${label}”. Tab until focus is on it.`);
      if (!(await k.tabTo(150))) {
        k.completed = false;
        k.result = 'Tab never reached the held message’s Approve button within 150 presses';
        await k.shot('where focus is after 150 Tabs');
        return;
      }
      await k.shot('focus on Approve and send');
      const before = await said(page);
      const held = await lane.getByRole('article').count();
      await k.press('Enter', 'approve it');
      const msg = await newMessage(page, before);
      await settle(page, 300);
      const after = await lane.getByRole('article').count().catch(() => 0);
      const gone = !(await lane.getByRole('article').filter({ hasText: label.slice(0, 30) }).count().catch(() => 0));
      k.note(`message: ${msg || '(none)'}; held messages ${held} → ${after}; the approved one ${gone ? 'is gone from the lane' : 'is still listed'}; focus now: ${JSON.stringify(await focusNow(page))}`);
      await k.shot('after Enter');
      k.completed = !!msg || after < held;
      k.result = k.completed ? `approved with ${k.lines.filter((l) => l.key === 'Tab').length} Tabs and Enter` : 'Enter on the button did not approve it (no message, the lane unchanged)';
    } catch (e) {
      k.completed = false;
      k.result = `could not go on: ${String((e as Error).message ?? e).split('\n')[0]!.slice(0, 200)}`;
      await k.shot('where it stopped');
    } finally {
      write(info, k);
    }
  });

  test('keyboard flow b (desktop size, evidence): publish a feed item', async ({ page }, info) => {
    test.skip(info.project.name !== 'flows-phone', 'runs once, last in the flows pass (the flows-phone project, at the desktop size)');
    test.setTimeout(240_000);
    const k = new Keys(page, info, 'b', 'Publish a feed item (the held “Release Watch daily — 2026-11-11”), keyboard only');
    const record = 'Release Watch daily — 2026-11-11';
    let viaPalette = false;
    try {
      await open(page, themed('/', 'dark'));
      k.note('Opened Today (the address; not a key). Focus as the page opens: ' + JSON.stringify(await focusNow(page)));
      await k.shot('Today as it opens');
      // 1. To Publish: Today's signpost or the navigation's Publish link (opening a folded section on the way).
      const publishLinks = () => mark(page, page.locator('a[href^="/publish"]').filter({ visible: true }));
      await publishLinks();
      k.note('Target: any link to Publish (Today’s “Public feeds” signpost, or Publish in the navigation; a folded section that names Publish is opened with Enter on the way).');
      if (await k.tabTo(120, /Publish/, publishLinks)) {
        await k.press('Enter', 'follow the link');
        await landed(page);
      } else {
        viaPalette = true;
        k.note('Tab did not reach a link to Publish within 120 presses: Ctrl+K and “publish” instead.');
        await openPalette(page);
        k.lines.push({ n: k.lines.length + 1, key: 'Control+k', focus: await focusNow(page), at: '' });
        await typeQuery(page, 'publish');
        k.lines.push({ n: k.lines.length + 1, key: 'type “publish”', focus: await focusNow(page), at: '' });
        await k.press('Enter', 'the first result');
        await landed(page);
      }
      await k.shot('after following the link');
      // 2. The feed, unless the link went straight there.
      if (!(await sectionWith(page, record).count())) {
        if (!(await mark(page, page.getByRole('main').getByRole('link', { name: 'release-watch-raw', exact: true }).filter({ visible: true })))) throw new Error('no link to the feed release-watch-raw on this page');
        k.note('Target: the feed “release-watch-raw”.');
        if (!(await k.tabTo(80))) throw new Error('Tab never reached the feed “release-watch-raw” within 80 presses');
        await k.press('Enter', 'open the feed');
        await landed(page);
        await k.shot('the feed’s records');
      }
      // 3. Preview the record.
      const sec = sectionWith(page, record);
      if (!(await mark(page, sec.getByRole('button', { name: /Preview/ })))) throw new Error(`no Preview button on “${record}”`);
      k.note(`Target: “Preview” on “${record}” (${(((await sec.textContent()) ?? '').replace(/\s+/g, ' ').trim()).slice(0, 120)}).`);
      if (!(await k.tabTo(120))) throw new Error(`Tab never reached “Preview” on “${record}” within 120 presses`);
      await k.shot('focus on Preview');
      await k.press('Space', 'open the preview');
      await sec.getByRole('button', { name: 'Publish this version' }).waitFor({ state: 'visible', timeout: 10_000 });
      await settle(page, 200);
      await k.shot('the preview open');
      // 4. Publish this version.
      await mark(page, sec.getByRole('button', { name: 'Publish this version' }));
      k.note('Target: “Publish this version”.');
      if (!(await k.tabTo(120))) throw new Error('Tab never reached “Publish this version” within 120 presses');
      await k.shot('focus on Publish this version');
      const before = await said(page);
      await k.press('Enter', 'publish');
      const msg = await newMessage(page, before);
      await settle(page, 300);
      const row = ((await sec.textContent().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
      k.note(`message: ${msg || '(none)'}; the record’s row now: ${row}; focus now: ${JSON.stringify(await focusNow(page))}`);
      await k.shot('after Enter');
      k.completed = /Published/.test(msg) || /Published/.test(row);
      k.result = k.completed ? `published${viaPalette ? ' (Publish reached through the palette, Ctrl+K: Tab did not get there)' : ''}` : 'Enter on “Publish this version” did not publish it';
    } catch (e) {
      k.completed = false;
      k.result = `could not go on: ${String((e as Error).message ?? e).split('\n')[0]!.slice(0, 200)}`;
      await k.shot('where it stopped');
    } finally {
      write(info, k);
    }
  });
});
