import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { BankUnavailable } from '../src/bank/link.js';
import { getSetting, setSetting } from '../src/db.js';
import { getPrincipal, NO_SESSION } from '../src/principals.js';
import { askCounts, askOutcomes, askStatus, outcomeView, planPass, PLAN, runAsks } from '../src/plan/worker.js';
import { harness, type Harness } from './helpers.js';
import { fakeOpenAI, planEnv, type FakeOpenAI, type ResponsesMode } from './plan/fake-openai.js';
import { bankModule, bankRecord, bankWork, startRealBank, type RealBank } from './plan/real-bank.js';

// B2 consults M and W: the plan's queue as random sequences on the real fork Bank, in-process (OpenAI faked). The
// owner asks; records change (the Bank replaces the item); another worker leases or finishes items; the Bank's AI work
// pauses; a "no saving" rule comes and goes; the Bank misses a call; OpenAI answers well, badly, cuts the stream, fails
// at its gateway or refuses; the cap changes. After every pass:
// - pay once: at most three answers per ask, and nothing sent for an ask after a call that may have used the plan;
// - total: no pass fails unless the Bank was down in it; no reply is left undecided when the Bank answered; every ask
//   attempted is gone (with an outcome);
// - one truth: the journal's states are the five, the plan claims an item at most once a pass and never sets one aside.
// Consult 3, class M adds the Bank missing a submit (then taking it on replay, refusing it, or still down past a day),
// a crash before an ask's end is recorded, and a month passing with asks waiting. After every pass, for every ask the
// card shows: Done only when TensorBank's item is done; Done and Not done never change, Sending only ends in one of
// them; an ask that ended makes no further call; the counts are those of the asks shown, each once.

let h: Harness;
let f: FakeOpenAI;
let bank: RealBank;
afterEach(async () => {
  await h?.close();
  await f?.close();
  await bank?.close();
});

async function setup(): Promise<string> {
  const key = randomBytes(32);
  bank = await startRealBank(key);
  f = await fakeOpenAI();
  h = await harness({
    env: { ...planEnv(f.base), TS_BANK_ADMIN_URL: bank.adminUrl, TS_BANK_MCP_URL: bank.mcpUrl },
    beforeOpen: (dir) => {
      fs.mkdirSync(path.join(dir, 'secrets'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, 'secrets', 'bank.key'), key.toString('base64url'), { mode: 0o600 });
    },
  });
  const s = await h.api('POST', '/api/v1/plan/sign-in');
  const url = new URL(s.body.url as string);
  const a = h.sq.db.prepare('SELECT nonce FROM plan_attempts WHERE id = ?').get(s.body.attempt) as { nonce: string };
  const code = ((await (await fetch(`${f.base}/test/issue-code?client_id=oaiapp_test&nonce=${a.nonce}&challenge=${url.searchParams.get('code_challenge')}`)).json()) as { code: string }).code;
  expect((await fetch(`${h.base}/auth/callback?code=${code}&state=${s.body.attempt}&client_id=oaiapp_test`)).status).toBe(200);
  await planPass(h.sq);
  await h.worker.bank();
  return getSetting(h.sq.db, PLAN.principal)!;
}

/** A small seeded generator (mulberry32), so a failing sequence can be replayed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STATES = ['calling', 'answered', 'submitted', 'failed', 'uncertain'];
const ANSWERED = "(state <> 'failed' OR error IN ('unreadable', 'rejected', 'invalid', 'credential', 'refused', 'unanswered', 'restored'))";
const WORKER = fs.readFileSync(path.resolve(import.meta.dirname, '../src/plan/worker.ts'), 'utf8');

describe('M and W on the real Bank: the queue as random sequences (consult M §3)', () => {
  for (const seed of [11, 23, 37, 41, 53, 67, 79, 97]) {
    it(`sequence ${seed}: pay once, total, one truth after every pass`, async () => {
      const me = await setup();
      const r = rng(seed);
      const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
      const recOf = new Map<string, string>();
      const items: string[] = [];
      for (let i = 0; i < 4; i++) {
        const rec = await bankRecord(bank, { origin: 'owner' });
        const id = await bankWork(bank, 'summarize', [rec]);
        recOf.set(id, rec);
        items.push(id);
      }
      const { createPrincipal } = await bankModule('principals.ts');
      const { setSetting: bankSetting, SETTING_KEYS } = await bankModule('settings.ts');
      const { currentWorkId } = await bankModule('work.ts');
      const other = createPrincipal(bank.db, { kind: 'assistant', name: 'Another app' });
      // Every Bank call the plan makes, and whether it was a claim (a work:write token on next_work).
      const calls: { name: string; claim: boolean }[] = [];
      let down = false;
      let downAtSubmit = false;
      const b = h.sq.bank!;
      const real = b.callTool.bind(b);
      b.callTool = async (...a: Parameters<typeof real>) => {
        calls.push({ name: a[1], claim: a[1] === 'tensorbank_next_work' && !a[4]?.scopes });
        if (down || (downAtSubmit && a[1] === 'tensorbank_submit_result')) {
          if (a[1] === 'tensorbank_submit_result') downAtSubmit = false;
          else down = false;
          throw new BankUnavailable('TensorBank did not answer the call.');
        }
        return real(...a);
      };
      // What the card showed for each ended ask, and how many journal rows it had then.
      const seen = new Map<string, { status: string; rows: number }>();
      // Asks put back as if the pass had stopped before recording their end (a crash).
      const replayed = new Set<string>();
      const rowsOf = (id: string, at: string) => (h.sq.db.prepare('SELECT COUNT(*) AS n FROM plan_calls WHERE ask_id = ? AND ask_at = ?').get(id, at) as { n: number }).n;
      let good = true;
      let deny = false;
      let faulted = false;
      const log: string[] = [];
      for (let step = 0; step < 24; step++) {
        const op = r() < 0.4 ? 'pass' : pick(['ask', 'ask', 'edit', 'lease', 'complete', 'aipause', 'deny', 'down', 'provider', 'provider', 'cap', 'wait', 'submit-down', 'day', 'crash', 'month'] as const);
        log.push(op);
        if (op === 'ask') {
          const ids = [...new Set([pick(items), pick(items)])];
          const res = await h.api('POST', '/api/v1/plan/run', { work_ids: ids });
          expect(res.status, JSON.stringify(res.body)).toBe(200);
        } else if (op === 'edit') {
          bank.db.prepare("UPDATE records SET title = ?, body_sha256 = ? WHERE id = ?").run(`Edited ${step}`, `changed-${step}`, recOf.get(pick(items)));
        } else if (op === 'lease') {
          bank.db.prepare('UPDATE work_items SET lease_by = ?, lease_until = ? WHERE id = ?').run(other.id, new Date(Date.now() + 3600_000).toISOString(), currentWorkId(bank.db, pick(items)));
        } else if (op === 'complete') {
          bank.db.prepare("UPDATE work_items SET status = 'done' WHERE id = ? AND status = 'pending'").run(currentWorkId(bank.db, pick(items)));
        } else if (op === 'aipause') {
          bankSetting(bank.db, SETTING_KEYS.pauseAi, r() < 0.5 ? '1' : '0');
        } else if (op === 'deny') {
          deny = !deny;
          const p = getPrincipal(h.sq.db, me)!;
          const rules = deny ? [...p.rules, { effect: 'deny' as const, action: 'message.remember' as const, target: '*' }] : p.rules.filter((x) => x.action !== 'message.remember');
          h.sq.patchAgent(getPrincipal(h.sq.db, h.sq.ownerId())!, me, { rules }, { proof: NO_SESSION('fixture') });
        } else if (op === 'down') {
          down = true;
          faulted = true;
        } else if (op === 'provider') {
          f.set({ responses: pick(['ok', 'ok', 'ok', 'cut', 'gateway_502', 'unsupported_400', 'usage_limit'] as ResponsesMode[]) });
          good = r() < 0.7;
        } else if (op === 'cap') {
          await h.api('PUT', '/api/v1/plan', { hourly_cap: pick([1, 2, 30]) });
        } else if (op === 'wait') {
          setSetting(h.sq.db, PLAN.retryAt, '');
        } else if (op === 'submit-down') {
          // The next submit isn't answered: the reply is kept and replayed.
          downAtSubmit = true;
          faulted = true;
        } else if (op === 'day') {
          // A kept reply older than a day: replay gives it up.
          h.sq.db.prepare("UPDATE plan_calls SET started_at = ? WHERE state = 'answered'").run(new Date(h.sq.now() - 25 * 3600_000).toISOString());
        } else if (op === 'crash') {
          // The last ended ask whose journal decided it, put back as if its end was never recorded.
          const o = askOutcomes(h.sq).find((x) => askStatus(h.sq, { id: x.id, at: x.ask_at }).status !== 'open');
          if (o && !runAsks(h.sq).some((a) => a.id === o.id)) {
            setSetting(h.sq.db, PLAN.run, JSON.stringify([...runAsks(h.sq), { id: o.id, at: o.ask_at }]));
            replayed.add(`${o.id}|${o.ask_at}`);
          }
        } else if (op === 'month') {
          // Thirty-one days on for the journal (the clock stays: history's custody bound), and the prune due.
          h.sq.db.prepare('UPDATE plan_calls SET started_at = ?').run(new Date(h.sq.now() - 31 * 86_400_000).toISOString());
          setSetting(h.sq.db, PLAN.prunedAt, '0');
        } else {
          // The answer cites the record of the item asked for first (the Bank checks citations).
          const first = runAsks(h.sq)[0];
          const rec = first ? recOf.get(first.id) : undefined;
          f.set({ replyText: good && rec ? JSON.stringify({ title: 'T', summary_md: `What it says [${rec}]` }) : 'not an answer' });
          const before = calls.length;
          const report = await planPass(h.sq);
          const ctx = `seed ${seed}, step ${step}, ops ${log.join(' ')}`;
          // Total: a pass fails only when the Bank didn't answer in it.
          if (!faulted) expect(report.why, ctx).not.toBe('error');
          const rows = h.sq.db.prepare('SELECT id, work_id, ask_id, ask_at, state, error FROM plan_calls ORDER BY rowid').all() as { id: string; work_id: string; ask_id: string; ask_at: string; state: string; error: string | null }[];
          // One truth: the journal's own five states; at most one claim a pass; never a set-aside or a Bank work list.
          for (const row of rows) expect(STATES, ctx).toContain(row.state);
          expect(calls.slice(before).filter((c) => c.claim).length, ctx).toBeLessThanOrEqual(1);
          expect(calls.some((c) => c.name === 'tensorbank_hold_work'), ctx).toBe(false);
          // Pay once: at most three answers per ask, and nothing after a call that may have used the plan.
          const groups = new Map<string, typeof rows>();
          for (const row of rows) groups.set(`${row.ask_id}|${row.ask_at}`, [...(groups.get(`${row.ask_id}|${row.ask_at}`) ?? []), row]);
          for (const [k, g] of groups) {
            expect((h.sq.db.prepare(`SELECT COUNT(*) AS n FROM plan_calls WHERE ask_id = ? AND ask_at = ? AND ${ANSWERED}`).get(...k.split('|')) as { n: number }).n, ctx).toBeLessThanOrEqual(3);
            const u = g.findIndex((x) => x.state === 'uncertain');
            if (u >= 0) expect(g.length - 1, `${ctx}: a call after a possibly-used one (${k})`).toBe(u);
          }
          if (!faulted) {
            // A reply is never left undecided when the Bank answered, and every ask attempted is gone.
            expect(rows.filter((x) => x.state === 'answered'), ctx).toEqual([]);
            for (const a of runAsks(h.sq)) {
              if (replayed.has(`${a.id}|${a.at}`)) continue;
              const n = (h.sq.db.prepare(`SELECT COUNT(*) AS n FROM plan_calls WHERE ask_id = ? AND ask_at = ? AND ${ANSWERED}`).get(a.id, a.at) as { n: number }).n;
              expect(n, `${ctx}: ask ${a.id} attempted but kept`).toBe(0);
            }
          }
          // The card's view of every ended ask, read from the journal (consult 3, class M).
          const view = ((await h.api('GET', '/api/v1/plan', undefined)).body as { outcomes: { id: string; work_id: string | null; status: string }[]; last_30_days: { done: number; not_done: number } });
          const shown = askOutcomes(h.sq);
          expect(view.outcomes.map((o) => o.status), ctx).toEqual(shown.map((o) => outcomeView(h.sq, o).status));
          for (const o of shown) {
            const k = `${o.id}|${o.ask_at}`;
            const now = outcomeView(h.sq, o);
            const n = rowsOf(o.id, o.ask_at);
            // Done only when TensorBank's item is done.
            if (now.status === 'done') expect((bank.db.prepare('SELECT status FROM work_items WHERE id = ?').get(now.work_id) as { status: string } | undefined)?.status, `${ctx}: ${k} done`).toBe('done');
            const was = seen.get(k);
            if (was) {
              if (was.status === 'done' || was.status === 'not_done') expect(now.status, `${ctx}: ${k} changed after it ended`).toBe(was.status);
              // An ask that ended makes no further call (replay changes a row's state, never adds one).
              if (was.status !== 'sending') expect(n, `${ctx}: ${k} called again after it ended`).toBe(was.rows);
            }
            seen.set(k, { status: now.status, rows: n });
          }
          // The counts are the asks shown, each once.
          const views = shown.filter((o) => !runAsks(h.sq).some((a) => a.id === o.id && a.at === o.ask_at)).map((o) => outcomeView(h.sq, o));
          expect(askCounts(h.sq), ctx).toEqual({ done: views.filter((v) => v.status === 'done').length, not_done: views.filter((v) => v.status === 'not_done').length });
          expect(view.last_30_days, ctx).toEqual(askCounts(h.sq));
          faulted = down;
        }
      }
      // Whatever came before, the plan still works: a fresh item, asked for in good conditions, is done (each sequence
      // ends with something sent, so the invariants above weren't met by sending nothing).
      f.set({ responses: 'ok' });
      bankSetting(bank.db, SETTING_KEYS.pauseAi, '0');
      if (deny) h.sq.patchAgent(getPrincipal(h.sq.db, h.sq.ownerId())!, me, { rules: getPrincipal(h.sq.db, me)!.rules.filter((x) => x.action !== 'message.remember') }, { proof: NO_SESSION('fixture') });
      await h.api('PUT', '/api/v1/plan', { hourly_cap: 300 });
      setSetting(h.sq.db, PLAN.retryAt, '');
      down = false;
      downAtSubmit = false;
      const rec = await bankRecord(bank, { origin: 'owner' });
      const last = await bankWork(bank, 'summarize', [rec]);
      setSetting(h.sq.db, PLAN.run, '[]');
      expect((await h.api('POST', '/api/v1/plan/run', { work_ids: [last] })).status).toBe(200);
      f.set({ replyText: JSON.stringify({ title: 'T', summary_md: `What it says [${rec}]` }) });
      const sent = f.requests.filter((x) => x.path === '/v1/responses').length;
      await planPass(h.sq);
      expect(f.requests.filter((x) => x.path === '/v1/responses').length, log.join(' ')).toBe(sent + 1);
      expect((bank.db.prepare('SELECT status FROM work_items WHERE id = ?').get(last) as { status: string }).status, log.join(' ')).toBe('done');
    }, 120_000);
  }
});

describe('the code holds the strategy (source scans)', () => {
  it('consult M: the worker never reads the Bank\'s work list or sets an item aside; one claim per ask', () => {
    expect(WORKER).not.toMatch(/admin\(\s*'GET'/);
    expect(WORKER).not.toContain("'/work'");
    expect(WORKER).not.toContain('tensorbank_hold_work');
    for (const gone of ['setAside', 'retryHolds', 'holdPending', 'hold_pending', 'bankStatus', 'pendingByTask', 'noteAsk', 'replaceAsk', 'dequeueIfEnded', 'LOOKS_PER_PASS']) expect(WORKER, gone).not.toContain(gone);
  });

  it('consult W: a provider call is reached only from doItem, which takes an ask; the schema requires one', () => {
    const src = path.resolve(import.meta.dirname, '../src');
    const files = fs.readdirSync(src, { recursive: true }).map(String).filter((x) => x.endsWith('.ts'));
    const callers = files.filter((x) => /\.respond\(/.test(fs.readFileSync(path.join(src, x), 'utf8')));
    expect(callers.map((x) => x.replaceAll('\\', '/'))).toEqual(['plan/worker.ts']);
    expect(WORKER.match(/\.respond\(/g)).toHaveLength(1);
    const doItem = WORKER.slice(WORKER.indexOf('async function doItem('), WORKER.indexOf('\ninterface CallRow'));
    expect(doItem).toMatch(/^async function doItem\(c: Ctx, t: TokenSet, ask: Ask,/);
    expect(doItem).toContain('.respond(');
    expect(WORKER).not.toMatch(/fromOutside|OUTSIDE_SOURCES/);
    const schema = fs.readFileSync(path.join(src, 'plan/schema.ts'), 'utf8');
    expect(schema).toMatch(/ask_id TEXT NOT NULL/);
    expect(schema).toMatch(/ask_at TEXT NOT NULL/);
  });
});
