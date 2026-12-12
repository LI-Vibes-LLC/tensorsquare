import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { EVAL_TASK } from '../src/evals.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { callTotals, cancelTrial, labMetrics, LabError, normalizeEffort, noteCompletes, pruneLab, recordUsage, setTrialVerdict, startTrial, trialView, usageFor } from '../src/lab.js';
import { clearPriceCache, monthSpend, openRouterRun, openRouterTrial, saveKey, saveSettings } from '../src/openrouter.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, setReadLimits, type Principal } from '../src/principals.js';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { redactStored } from '../src/maintenance.js';
import { getRecord, insertRecord, ownerEditRecord } from '../src/records.js';
import { createWorkItem, nextWork, pendingCount, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

type DB = ReturnType<typeof makeDeps>['db'];

/** A summary done in use: handed to `who` and accepted, as a worker does it. */
function doneSummary(db: DB, who: Principal, body: string, model = 'GPT-6.1 Terra', effort?: string) {
  const rec = insertRecord(db, { kind: 'source', type: 'note', title: `Note ${body.slice(0, 12)}`, source: 'manual', bodyMd: body, originKind: 'owner' });
  const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
  const work = createWorkItem(db, 'summarize', [rec]);
  const item = nextWork(db, pb, 1, { principal: who, workId: work }).items[0]!;
  const out = submitResult(db, pb, who, { work_id: item.work_id, playbook_version: pb.version, playbook_sha256: pb.sha256, model, ...(effort ? { effort } : {}), title: 'Summary', summary_md: `- ${body} [${rec}]` });
  expect(out.status).toBe('accepted');
  return { rec, work, result: (out as { record_id: string }).record_id };
}

function setup() {
  const deps = makeDeps();
  const { db } = deps;
  const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const codex = createPrincipal(db, { kind: 'assistant', name: 'Codex (server)' });
  return { db, chat, codex };
}

const evalPb = () => loadPlaybook(PLAYBOOKS_DIR, EVAL_TASK);

/** Does every pending trial item handed to `who`, as a worker would. */
function doTrialItems(db: DB, who: Principal, model: string) {
  const pb = evalPb();
  let n = 0;
  for (;;) {
    const item = nextWork(db, pb, 1, { principal: who }).items[0];
    if (!item) return n;
    const out = submitResult(db, pb, who, { work_id: item.work_id, playbook_version: pb.version, playbook_sha256: pb.sha256, model, title: `Redone ${n}`, summary_md: `- Redone, item ${n}.` });
    expect(out).toMatchObject({ status: 'accepted', note: expect.stringMatching(/Model Lab/) });
    n++;
  }
}

describe('Model Lab metrics', () => {
  it('records each accepted result: the model and effort reported, the time since hand-out, what went in and out', () => {
    const { db, chat } = setup();
    const { work } = doneSummary(db, chat, 'We launch Lantern in May with a small beta.', 'GPT-6.1 Terra', 'Extra High');
    const m = db.prepare('SELECT * FROM work_metrics WHERE work_id = ?').get(work) as Record<string, unknown>;
    expect(m).toMatchObject({ task: 'summarize', eval: 0, principal_id: chat.id, model: 'GPT-6.1 Terra', effort: 'xhigh', rejections: 0 });
    expect(m.seconds).toBeGreaterThanOrEqual(0);
    expect(m.input_chars).toBe('We launch Lantern in May with a small beta.'.length);
    expect(m.output_chars).toBeGreaterThan(20);
    expect((db.prepare('SELECT COUNT(*) AS n FROM work_handouts').get() as { n: number }).n).toBe(0); // cleared once done
    // An effort that isn't one of the few words is never kept as sent.
    const other = doneSummary(db, chat, 'The board meets on Thursday at noon.', 'gpt-6.1-terra', 'hunter2-secret');
    expect((db.prepare('SELECT effort FROM work_metrics WHERE work_id = ?').get(other.work) as { effort: string | null }).effort).toBeNull();
    expect(normalizeEffort('x-high')).toBe('xhigh');
    expect(normalizeEffort('Medium')).toBe('medium');
    // Grouped by task, model (as one, however it is written) and effort.
    const g = labMetrics(db, 30).groups;
    expect(g.map((x) => [x.task, x.model, x.effort, x.results])).toEqual(
      expect.arrayContaining([
        ['summarize', 'GPT-6.1 Terra', 'xhigh', 1],
        ['summarize', 'gpt-6.1-terra', null, 1],
      ]),
    );
    expect(g[0]!.connections).toEqual(['ChatGPT']);
  });

  it("shares a worker run's reported token use among the results it submitted, and checks what is reported", () => {
    const { db, codex } = setup();
    const started = new Date(Date.now() - 60_000).toISOString().replace(/\.\d+Z$/, 'Z');
    doneSummary(db, codex, 'First note about the Lantern launch.', 'gpt-6.1-codex');
    doneSummary(db, codex, 'Second note about the beta testers.', 'gpt-6.1-codex');
    const ended = new Date(Date.now() + 1000).toISOString();
    recordUsage(db, codex.id, { agent: 'codex', started_at: started, ended_at: ended, input_tokens: 10_000, cached_tokens: 4_000, output_tokens: 1_200, cost_usd: null });
    const g = labMetrics(db, 30).groups.find((x) => x.model === 'gpt-6.1-codex')!;
    expect(g.tokens).toMatchObject({ results: 2, source: 'run-share', input_avg: 5000, cached_avg: 2000, output_avg: 600 });
    expect(labMetrics(db, 30).runs[0]).toMatchObject({ connection: 'Codex (server)', results: 2, input_tokens: 10_000 });
    const bad = (u: Partial<Parameters<typeof recordUsage>[2]>) => () =>
      recordUsage(db, codex.id, { agent: 'codex', started_at: started, ended_at: ended, input_tokens: 10, cached_tokens: 0, output_tokens: 1, cost_usd: null, ...u });
    expect(bad({ agent: 'grok' })).toThrow(LabError);
    expect(bad({ cached_tokens: 11 })).toThrow(/part of the input/);
    expect(bad({ ended_at: new Date(Date.now() + 3_600_000).toISOString() })).toThrow(/just ended/);
    expect(bad({ started_at: 'yesterday' })).toThrow(/UTC/);
    expect(bad({ input_tokens: 1.5 })).toThrow(/whole numbers/);
    expect(bad({ cost_usd: -1 })).toThrow(/dollars/);
  });

  it('prunes hand-outs of work no longer pending, and metrics past their keeping', () => {
    const { db, chat } = setup();
    const { work } = doneSummary(db, chat, 'A note kept for the metrics.');
    db.prepare("INSERT INTO work_handouts (work_id, principal_id, at, chars) VALUES (?, ?, '2020-01-01T00:00:00.000Z', 5)").run(work, chat.id);
    db.prepare("UPDATE work_metrics SET submitted_at = '2020-01-01T00:00:00.000Z'").run();
    pruneLab(db);
    expect((db.prepare('SELECT COUNT(*) AS n FROM work_handouts').get() as { n: number }).n).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS n FROM work_metrics').get() as { n: number }).n).toBe(0);
  });
});

describe('Model Lab trials', () => {
  beforeEach(() => clearPriceCache());

  it("a connection's trial: its items wait for it alone, nothing is saved as a record, and the comparison is blind until judged", () => {
    const { db, chat, codex } = setup();
    doneSummary(db, chat, 'We launch Lantern in May with a small beta.');
    doneSummary(db, chat, 'The beta has forty testers from three teams.');
    const t = startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id, label: 'Codex at high', size: 5 });
    expect(() => startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id })).toThrow(/already running/);
    expect((db.prepare('SELECT COUNT(*) AS n FROM lab_outputs WHERE trial_id = ?').get(t.id) as { n: number }).n).toBe(2);
    // Nobody else is given (or told of) its items.
    expect(nextWork(db, evalPb(), 1, { principal: chat }).items).toHaveLength(0);
    expect(pendingCount(db, EVAL_TASK, chat)).toBe(0);
    expect(pendingCount(db, EVAL_TASK, codex)).toBe(2);
    const records = (db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n;
    expect(doTrialItems(db, codex, 'gpt-6.1-codex')).toBe(2);
    expect((db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n).toBe(records);
    const v = trialView(db, t.id);
    expect(v.trial.status).toBe('done');
    expect(v.compared).toBe(2);
    expect(v.challenger).toBeNull(); // two compared, unjudged: shown once judged (or three compared)
    for (const it of v.items) setTrialVerdict(db, t.id, it.source_work_id, 'same');
    expect(trialView(db, t.id).challenger!.models).toEqual(['gpt-6.1-codex']);
    expect(trialView(db, t.id).in_use!.models).toEqual(['GPT-6.1 Terra']);
    // Per item: titles and text only, nothing that says which side is which until judged.
    const first = v.items[0]!;
    expect(first.revealed).toBeNull();
    expect(JSON.stringify(v.items)).not.toMatch(/codex|Terra|baseline|challenger/i);
    setTrialVerdict(db, t.id, first.source_work_id, 'A', 'Tighter.');
    const after = trialView(db, t.id).items[0]!;
    expect(after.pick).toBe('A');
    expect(after.revealed!.a).toMatch(/^(baseline|challenger)$/);
    const picked = db.prepare('SELECT pick FROM lab_outputs WHERE trial_id = ? AND source_work_id = ?').get(t.id, first.source_work_id) as { pick: string };
    expect(picked.pick).toBe(after.revealed!.a);
    expect(after.a?.title).toBeTruthy();
    setTrialVerdict(db, t.id, first.source_work_id, null);
    expect(trialView(db, t.id).items[0]!.revealed).toBeNull();
  });

  it('refuses a limited, disabled or bot connection, and a trial with nothing to compare', () => {
    const { db, chat, codex } = setup();
    expect(() => startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id })).toThrow(/no finished work/);
    doneSummary(db, chat, 'We launch Lantern in May with a small beta.');
    const bot = createPrincipal(db, { kind: 'agent', name: 'Scout' });
    expect(() => startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: bot.id })).toThrow(/Bots/);
    expect(() => startTrial(db, PLAYBOOKS_DIR, { task: 'briefing', via: 'worker', worker_id: codex.id })).toThrow(/can’t be compared/);
    expect(() => startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id, model: 'acme/x' })).toThrow(/label/);
    expect(() => startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'openrouter', model: 'acme/x' })).toThrow(/OpenRouter key/);
    setReadLimits(db, codex.id, JSON.stringify([{ field: 'project', value: 'Public' }]));
    expect(() => startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id })).toThrow(/limited/);
    // Limited after the trial began: its items are no one's, never anyone's.
    setReadLimits(db, codex.id, null);
    const t = startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id });
    setReadLimits(db, codex.id, JSON.stringify([{ field: 'project', value: 'Public' }]));
    expect(pendingCount(db, EVAL_TASK, codex)).toBe(0);
    expect(pendingCount(db, EVAL_TASK, chat)).toBe(0);
    cancelTrial(db, t.id);
    expect(trialView(db, t.id).trial.status).toBe('cancelled');
    expect((db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE task = ? AND status = 'pending'").get(EVAL_TASK) as { n: number }).n).toBe(0);
  });

  it('withdraws an item whose records changed, and one whose result in use is deleted (nothing of it kept)', () => {
    const { db, chat, codex } = setup();
    const a = doneSummary(db, chat, 'We launch Lantern in May with a small beta.');
    const b = doneSummary(db, chat, 'The beta has forty testers from three teams.');
    const t = startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id });
    // b's record changes before the challenger does it: withdrawn, never redone on other records.
    db.prepare("UPDATE records SET body_md = 'The beta has fifty testers.', body_sha256 = 'x' WHERE id = ?").run(b.rec);
    expect(doTrialItems(db, codex, 'gpt-6.1-codex')).toBe(1);
    const rows = db.prepare('SELECT source_work_id, status FROM lab_outputs WHERE trial_id = ?').all(t.id) as { source_work_id: string; status: string }[];
    expect(rows.find((r) => r.source_work_id === b.work)!.status).toBe('withdrawn');
    expect(rows.find((r) => r.source_work_id === a.work)!.status).toBe('done');
    setTrialVerdict(db, t.id, a.work, 'B', 'The Lantern one reads better.');
    // The result in use is deleted: the item keeps nothing (output, verdict, note).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-lab-'));
    requestDeletion(db, [a.result]);
    purgeDeletions(db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') });
    const gone = db.prepare('SELECT status, output, pick, note FROM lab_outputs WHERE source_work_id = ?').get(a.work);
    expect(gone).toEqual({ status: 'withdrawn', output: null, pick: null, note: null });
    expect(trialView(db, t.id).compared).toBe(0);
  });

  it('cleans credentials from trial outputs and notes when the redaction rules run', () => {
    const { db, chat, codex } = setup();
    doneSummary(db, chat, 'We launch Lantern in May with a small beta.');
    const t = startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id });
    doTrialItems(db, codex, 'gpt-6.1-codex');
    const key = 'sk-live-abcdefghijklmnopqrstuvwx123456';
    db.prepare('UPDATE lab_outputs SET output = ?, note = ? WHERE trial_id = ?').run(JSON.stringify({ title: 'x', summary_md: `api_key = "${key}"` }), `token "${key}"`, t.id);
    db.prepare('UPDATE lab_trials SET label = ? WHERE id = ?').run(`api_key = "${key}"`, t.id);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-lab-'));
    redactStored(db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') }, { apply: true });
    expect(JSON.stringify(db.prepare('SELECT * FROM lab_outputs').all())).not.toContain(key);
    expect(JSON.stringify(db.prepare('SELECT * FROM lab_trials').all())).not.toContain(key);
  });

  it('an OpenRouter trial: the chosen model and effort, under the cap, its tokens and time kept; the scheduled worker never takes it', async () => {
    const { db, chat } = setup();
    const sealKey = randomBytes(32);
    const KEY = `sk-or-v1-${'a1b2c3d4'.repeat(8)}`;
    const MODEL = 'acme/writer-1';
    const or = saveKey(db, sealKey, KEY);
    saveSettings(db, { enabled: true, default_model: MODEL, monthly_cap_usd: 5 }, ['summarize']);
    doneSummary(db, chat, 'We launch Lantern in May with a small beta.');
    const t = startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'openrouter', model: MODEL, effort: 'High', size: 3 });
    expect(t).toMatchObject({ via: 'openrouter', model: MODEL, effort: 'high', worker_id: or.id });
    expect(() => startTrial(db, PLAYBOOKS_DIR, { task: 'digest', via: 'openrouter', model: MODEL, effort: 'max' })).toThrow(/effort/);
    const calls: Record<string, unknown>[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/models')) return Response.json({ data: [{ id: MODEL, name: 'Writer', pricing: { prompt: '0.000001', completion: '0.000002' }, context_length: 100000 }] });
      calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ choices: [{ message: { content: JSON.stringify({ title: 'Lantern', summary_md: '- Lantern launches in May.' }) } }], usage: { cost: 0.002, prompt_tokens: 800, completion_tokens: 120 } });
    }) as typeof fetch;
    // The scheduled worker leaves trial work alone (it does evaluation work for no one).
    await openRouterRun(db, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl, force: true });
    expect(db.prepare("SELECT status FROM lab_outputs WHERE trial_id = ?").get(t.id)).toEqual({ status: 'pending' });
    const r = await openRouterTrial(db, t.id, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl });
    expect(r).toMatchObject({ accepted: 1, rejected: 0, errors: 0, stopped: null });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ model: MODEL, max_tokens: 16_000, reasoning: { effort: 'high' } });
    const out = db.prepare('SELECT status, model, prompt_tokens, completion_tokens, cost_usd, seconds FROM lab_outputs WHERE trial_id = ?').get(t.id) as Record<string, unknown>;
    expect(out).toMatchObject({ status: 'done', model: `openrouter/${MODEL}`, prompt_tokens: 800, completion_tokens: 120, cost_usd: 0.002 });
    expect(out.seconds).toBeGreaterThanOrEqual(0);
    expect(monthSpend(db)).toBeCloseTo(0.002);
    const v = trialView(db, t.id);
    setTrialVerdict(db, t.id, v.items[0]!.source_work_id, 'same');
    expect(trialView(db, t.id).challenger).toMatchObject({ prompt_tokens_median: 800, completion_tokens_median: 120 });
    // Its result's metrics name the effort and are left out of the use metrics.
    expect(db.prepare('SELECT eval, effort, task FROM work_metrics WHERE principal_id = ?').get(or.id)).toEqual({ eval: 1, effort: 'high', task: 'summarize' });
    expect(labMetrics(db, 30).groups.map((g) => g.model)).not.toContain(`openrouter/${MODEL}`);
    // At the cap, it stops before calling.
    db.prepare('UPDATE openrouter SET monthly_cap_usd = 0').run();
    doneSummary(db, chat, 'The beta has forty testers from three teams.');
    const t2 = startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'openrouter', model: MODEL, size: 1 });
    const r2 = await openRouterTrial(db, t2.id, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl });
    expect(r2.stopped).toMatch(/cap/);
    expect(calls).toHaveLength(1);
  });
});

describe('Model Lab QC368', () => {
  beforeEach(() => clearPriceCache());

  it('never shows a model name folded into a credential, only names as workers sent them (QC368-1)', () => {
    const { db, chat } = setup();
    const raw = `sk_${'abcdefghij'.repeat(3)}`;
    doneSummary(db, chat, 'We launch Lantern in May with a small beta.', raw);
    const shown = JSON.stringify(labMetrics(db, 30));
    expect(shown).not.toContain(`sk-${'abcdefghij'.repeat(3)}`);
  });

  it('refuses a verdict note that completes a credential with a result, and the sweep clears one stored before (QC368-2)', () => {
    const { db, chat, codex } = setup();
    doneSummary(db, chat, 'We launch Lantern in May with a small beta.');
    const t = startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id });
    const pb = evalPb();
    const item = nextWork(db, pb, 1, { principal: codex }).items[0]!;
    expect(submitResult(db, pb, codex, { work_id: item.work_id, playbook_version: pb.version, playbook_sha256: pb.sha256, model: 'gpt-6.1-codex', title: 'DB_PASSWORD', summary_md: '- Redone.' }).status).toBe('accepted');
    const src = (db.prepare('SELECT source_work_id FROM lab_outputs WHERE trial_id = ?').get(t.id) as { source_work_id: string }).source_work_id;
    expect(() => setTrialVerdict(db, t.id, src, 'A', '= "TestOnly42!AB"')).toThrow(/credential/);
    setTrialVerdict(db, t.id, src, 'A', 'Clearer.');
    db.prepare('UPDATE lab_outputs SET note = ? WHERE trial_id = ?').run('= "TestOnly42!AB"', t.id);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-lab-'));
    redactStored(db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') }, { apply: true });
    expect(db.prepare('SELECT note, status FROM lab_outputs WHERE trial_id = ?').get(t.id)).toEqual({ note: null, status: 'done' });
  });

  it('shows neither side of an item until both are in (QC368-3), and the summaries only once they can point to no unjudged item', () => {
    const { db, chat, codex } = setup();
    doneSummary(db, chat, 'We launch Lantern in May with a small beta.');
    const t = startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id });
    const pending = trialView(db, t.id);
    expect(pending.items[0]).toMatchObject({ status: 'pending', a: null, b: null });
    doTrialItems(db, codex, 'gpt-6.1-codex');
    const v = trialView(db, t.id);
    expect(v.items[0]!.a).not.toBeNull();
    expect(v.items[0]!.b).not.toBeNull();
    expect(v.in_use).toBeNull(); // one compared and unjudged: a summary would say which side is which
    setTrialVerdict(db, t.id, v.items[0]!.source_work_id, 'same');
    expect(trialView(db, t.id).in_use).toMatchObject({ output_chars_median: expect.any(Number) });
  });

  it('compares with the result in use as it was when the trial began, whatever is done to it since (QC368-4)', () => {
    const { db, chat, codex } = setup();
    const a = doneSummary(db, chat, 'We launch Lantern in May with a small beta.');
    const t = startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id });
    doTrialItems(db, codex, 'gpt-6.1-codex');
    const before = trialView(db, t.id).items[0]!;
    const original = [before.a, before.b].find((s) => s?.summary_md.includes('Lantern'))!;
    ownerEditRecord(db, a.result, { title: 'My own summary', bodyMd: 'I rewrote this myself.' });
    const after = trialView(db, t.id).items[0]!;
    expect([after.a, after.b]).toContainEqual(original);
    expect(JSON.stringify(after)).not.toContain('I rewrote this myself');
    // An edited result is never sampled for a new trial.
    expect(() => startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id })).toThrow(/no finished work/);
  });

  it('an OpenRouter trial item counts the time, tokens and cost of every call, across runs of the trial (QC368-5)', async () => {
    const { db, chat } = setup();
    const sealKey = randomBytes(32);
    const MODEL = 'acme/writer-1';
    saveKey(db, sealKey, `sk-or-v1-${'a1b2c3d4'.repeat(8)}`);
    saveSettings(db, { enabled: false, default_model: MODEL, monthly_cap_usd: 5 }, ['summarize']);
    doneSummary(db, chat, 'We launch Lantern in May with a small beta.');
    const t = startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'openrouter', model: MODEL, size: 1 });
    const replies = ['not json at all', JSON.stringify({ title: 'Lantern', summary_md: '- Lantern launches in May.' })];
    const fetchImpl = (async (input: string | URL | Request) => {
      if (String(input).endsWith('/models')) return Response.json({ data: [{ id: MODEL, name: 'Writer', pricing: { prompt: '0.000001', completion: '0.000002' }, context_length: 100000 }] });
      return Response.json({ choices: [{ message: { content: replies.shift() } }], usage: { cost: 0.002, prompt_tokens: 800, completion_tokens: 120 } });
    }) as typeof fetch;
    expect((await openRouterTrial(db, t.id, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl })).accepted).toBe(0);
    expect((await openRouterTrial(db, t.id, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl })).accepted).toBe(1);
    const out = db.prepare('SELECT prompt_tokens, completion_tokens, cost_usd, seconds FROM lab_outputs WHERE trial_id = ?').get(t.id) as Record<string, number>;
    expect(out).toMatchObject({ prompt_tokens: 1600, completion_tokens: 240 });
    expect(out.cost_usd).toBeCloseTo(0.004);
    expect(out.seconds).toBeGreaterThanOrEqual(0);
    expect(monthSpend(db)).toBeCloseTo(0.004);
  });

  it('counts a result submitted in the last second of a run as its own, when the end is given to the second (QC368-6)', () => {
    const { db, codex } = setup();
    const { work } = doneSummary(db, codex, 'First note about the Lantern launch.', 'gpt-6.1-codex');
    const end = new Date(Math.floor(Date.now() / 1000) * 1000);
    db.prepare('UPDATE work_metrics SET submitted_at = ? WHERE work_id = ?').run(new Date(end.getTime() + 500).toISOString(), work);
    recordUsage(db, codex.id, {
      agent: 'codex',
      started_at: new Date(end.getTime() - 30_000).toISOString(),
      ended_at: end.toISOString().replace(/\.\d+Z$/, 'Z'),
      input_tokens: 900,
      cached_tokens: 0,
      output_tokens: 90,
      cost_usd: null,
    });
    expect(labMetrics(db, 30).groups[0]!.tokens).toMatchObject({ results: 1, input_avg: 900 });
  });

  it('measures both sides of a trial, and the metrics, by the title and text shown (QC368-7)', () => {
    const { db, chat, codex } = setup();
    const a = doneSummary(db, chat, 'We launch Lantern in May with a small beta.');
    const shown = getRecord(db, a.result)!;
    expect((db.prepare('SELECT output_chars FROM work_metrics WHERE work_id = ?').get(a.work) as { output_chars: number }).output_chars).toBe(shown.title.length + shown.body_md.length);
    const t = startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id });
    const pb = evalPb();
    const item = nextWork(db, pb, 1, { principal: codex }).items[0]!;
    submitResult(db, pb, codex, { work_id: item.work_id, playbook_version: pb.version, playbook_sha256: pb.sha256, model: 'gpt-6.1-codex', title: shown.title, summary_md: shown.body_md });
    const v = trialView(db, t.id);
    setTrialVerdict(db, t.id, v.items[0]!.source_work_id, 'same');
    const r = trialView(db, t.id).items[0]!.revealed!;
    expect(r.a_metrics!.output_chars).toBe(r.b_metrics!.output_chars);
  });
});

describe('Model Lab QC369', () => {
  beforeEach(() => clearPriceCache());

  it("refuses a note completing a credential with the result in use's model, and the sweep clears one (QC369-1)", () => {
    const { db, chat, codex } = setup();
    doneSummary(db, chat, 'We launch Lantern in May with a small beta.', 'DB_PASSWORD');
    const t = startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id });
    doTrialItems(db, codex, 'gpt-6.1-codex');
    const src = (db.prepare('SELECT source_work_id FROM lab_outputs WHERE trial_id = ?').get(t.id) as { source_work_id: string }).source_work_id;
    expect(() => setTrialVerdict(db, t.id, src, 'same', '= "TestOnly42!AB"')).toThrow(/credential/);
    setTrialVerdict(db, t.id, src, 'same', 'Fine.');
    db.prepare('UPDATE lab_outputs SET note = ? WHERE trial_id = ?').run('= "TestOnly42!AB"', t.id);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-lab-'));
    redactStored(db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') }, { apply: true });
    expect(db.prepare('SELECT note FROM lab_outputs WHERE trial_id = ?').get(t.id)).toEqual({ note: null });
  });

  it('shares overlapping worker runs among their results without losing either (QC369-2)', () => {
    const { db, codex } = setup();
    const started = new Date(Date.now() - 60_000).toISOString();
    doneSummary(db, codex, 'First note about the Lantern launch.', 'gpt-6.1-codex');
    doneSummary(db, codex, 'Second note about the beta testers.', 'gpt-6.1-codex');
    const ended = new Date(Date.now() + 1000).toISOString();
    for (const input of [10_000, 20_000]) recordUsage(db, codex.id, { agent: 'codex', started_at: started, ended_at: ended, input_tokens: input, cached_tokens: 0, output_tokens: 0, cost_usd: null });
    expect(labMetrics(db, 30).groups[0]!.tokens).toMatchObject({ results: 2, input_avg: 15_000 });
  });

  it('times an OpenRouter result in use by every call made for it, failed ones included (QC369-3, QC369-4)', async () => {
    const { db, chat, codex } = setup();
    // Written by OpenRouter, in two calls of 30 seconds.
    const sealKey = randomBytes(32);
    const orWorker = saveKey(db, sealKey, `sk-or-v1-${'a1b2c3d4'.repeat(8)}`);
    const { work } = doneSummary(db, orWorker, 'We launch Lantern in May with a small beta.');
    for (const n of [1, 2]) {
      db.prepare("INSERT INTO openrouter_calls (id, at, month, task, work_id, model, reserved_usd, cost_usd, prompt_tokens, completion_tokens, outcome, seconds) VALUES (?, ?, ?, 'summarize', ?, 'acme/x', 0.01, 0.001, 500, 80, ?, 30)").run(
        `orc_${n}`,
        new Date().toISOString(),
        new Date().toISOString().slice(0, 7),
        work,
        n === 1 ? 'rejected' : 'accepted',
      );
    }
    const t = startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id });
    doTrialItems(db, codex, 'gpt-6.1-codex');
    const src = trialView(db, t.id).items[0]!.source_work_id;
    setTrialVerdict(db, t.id, src, 'same');
    const r = trialView(db, t.id).items[0]!.revealed!;
    const base = r.a === 'baseline' ? r.a_metrics! : r.b_metrics!;
    expect(base).toMatchObject({ seconds: 60, prompt_tokens: 1000, completion_tokens: 160, token_source: 'exact' });
    expect(labMetrics(db, 30).groups[0]!.seconds_median).toBe(60);
    // A refused call keeps how long it took.
    saveSettings(db, { enabled: false, default_model: 'acme/writer-1', monthly_cap_usd: 5 }, ['summarize']);
    doneSummary(db, chat, 'The beta has forty testers from three teams.');
    const t2 = startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'openrouter', model: 'acme/writer-1', size: 1 });
    const fetchImpl = (async (input: string | URL | Request) =>
      String(input).endsWith('/models')
        ? Response.json({ data: [{ id: 'acme/writer-1', name: 'Writer', pricing: { prompt: '0.000001', completion: '0.000002' }, context_length: 100000 }] })
        : new Response('no', { status: 404 })) as typeof fetch;
    await openRouterTrial(db, t2.id, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl });
    const failed = db.prepare("SELECT outcome, seconds FROM openrouter_calls WHERE model = 'acme/writer-1'").get() as { outcome: string; seconds: number | null };
    expect(failed.outcome).toBe('error');
    expect(failed.seconds).not.toBeNull();
  });

  it('pins trials made before the fix to the version current when they began, or withdraws them (QC369-5)', () => {
    const { db, chat, codex } = setup();
    doneSummary(db, chat, 'We launch Lantern in May with a small beta.');
    const t = startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id });
    doTrialItems(db, codex, 'gpt-6.1-codex');
    const kept = (db.prepare('SELECT baseline_revision_id AS r FROM lab_outputs WHERE trial_id = ?').get(t.id) as { r: string }).r;
    db.prepare('UPDATE lab_outputs SET baseline_revision_id = NULL').run();
    const m175 = MIGRATIONS.find((m) => m.version === 175)!;
    db.exec(m175.sql);
    expect(db.prepare('SELECT baseline_revision_id AS r, status FROM lab_outputs WHERE trial_id = ?').get(t.id)).toEqual({ r: kept, status: 'done' });
    // One begun before any version it can be pinned to: withdrawn.
    db.prepare("UPDATE lab_trials SET created_at = '2000-01-01T00:00:00.000Z'").run();
    db.prepare('UPDATE lab_outputs SET baseline_revision_id = NULL').run();
    db.exec(m175.sql);
    expect(db.prepare('SELECT baseline_revision_id AS r, status, output FROM lab_outputs WHERE trial_id = ?').get(t.id)).toEqual({ r: null, status: 'withdrawn', output: null });
  });

  it("shows a connection's reported run usage on both sides of its trial (QC369-6)", () => {
    const { db, chat, codex } = setup();
    doneSummary(db, chat, 'We launch Lantern in May with a small beta.');
    const t = startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id });
    const started = new Date(Date.now() - 60_000).toISOString();
    doTrialItems(db, codex, 'gpt-6.1-codex');
    recordUsage(db, codex.id, { agent: 'codex', started_at: started, ended_at: new Date(Date.now() + 1000).toISOString(), input_tokens: 4000, cached_tokens: 1000, output_tokens: 300, cost_usd: 0.05 });
    const src = trialView(db, t.id).items[0]!.source_work_id;
    setTrialVerdict(db, t.id, src, 'same');
    const r = trialView(db, t.id).items[0]!.revealed!;
    const challenger = r.a === 'challenger' ? r.a_metrics! : r.b_metrics!;
    expect(challenger).toMatchObject({ prompt_tokens: 4000, completion_tokens: 300, cost_usd: 0.05, token_source: 'run-share' });
  });
});

describe('Model Lab QC370', () => {
  it('refuses a note that completes a credential with any one text beside it, whatever else they hold (QC370-1)', () => {
    const { db, chat, codex } = setup();
    doneSummary(db, chat, 'We launch Lantern in May with a small beta.', 'DB_PASSWORD');
    const t = startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id });
    const pb = evalPb();
    const item = nextWork(db, pb, 1, { principal: codex }).items[0]!;
    expect(submitResult(db, pb, codex, { work_id: item.work_id, playbook_version: pb.version, playbook_sha256: pb.sha256, model: 'gpt-6.1-codex', title: 'Redone', summary_md: '= "ExampleAlpha42!"' }).status).toBe('accepted');
    const src = (db.prepare('SELECT source_work_id FROM lab_outputs WHERE trial_id = ?').get(t.id) as { source_work_id: string }).source_work_id;
    expect(() => setTrialVerdict(db, t.id, src, 'same', '= "ExampleBravo84!"')).toThrow(/credential/);
    expect(noteCompletes('= "ExampleBravo84!"', ['DB_PASSWORD', '= "ExampleAlpha42!"'])).toBe(true);
    expect(noteCompletes('Shorter, nothing lost.', ['DB_PASSWORD', '= "ExampleAlpha42!"'])).toBe(false);
  });

  it("counts both OpenRouter attempts and the worker run that did the item, timed by that worker (QC370-2); an unreported cost stays unknown (QC370-3)", () => {
    const { db, codex } = setup();
    const started = new Date(Date.now() - 60_000).toISOString();
    const { work } = doneSummary(db, codex, 'First note about the Lantern launch.', 'gpt-6.1-codex');
    db.prepare("INSERT INTO openrouter_calls (id, at, month, task, work_id, model, reserved_usd, cost_usd, prompt_tokens, completion_tokens, outcome, seconds) VALUES ('orc_x', ?, ?, 'summarize', ?, 'acme/x', 0.01, 0.001, 500, 80, 'rejected', 300)").run(
      new Date().toISOString(),
      new Date().toISOString().slice(0, 7),
      work,
    );
    recordUsage(db, codex.id, { agent: 'codex', started_at: started, ended_at: new Date(Date.now() + 1000).toISOString(), input_tokens: 2000, cached_tokens: 0, output_tokens: 100, cost_usd: null });
    const g = labMetrics(db, 30).groups[0]!;
    expect(g.tokens).toMatchObject({ source: 'mixed', input_avg: 2500, output_avg: 180, cost_avg_usd: null });
    expect(g.seconds_median).not.toBe(300); // the worker's own time, not OpenRouter's failed attempt
  });

  it('keeps OpenRouter time and cost when its calls reported no token counts (QC370-4)', () => {
    const { db } = setup();
    const or = saveKey(db, randomBytes(32), `sk-or-v1-${'a1b2c3d4'.repeat(8)}`);
    db.prepare("INSERT INTO work_metrics (work_id, task, eval, principal_id, model, submitted_at, seconds, output_chars) VALUES ('wrk_or1', 'summarize', 0, ?, 'openrouter/acme/x', ?, 5, 100)").run(or.id, new Date().toISOString());
    for (const n of [1, 2])
      db.prepare("INSERT INTO openrouter_calls (id, at, month, task, work_id, model, reserved_usd, cost_usd, outcome, seconds) VALUES (?, ?, ?, 'summarize', 'wrk_or1', 'acme/x', 0.01, 0.002, ?, 30)").run(
        `orc_${n}`,
        new Date().toISOString(),
        new Date().toISOString().slice(0, 7),
        n === 1 ? 'error' : 'accepted',
      );
    const g = labMetrics(db, 30).groups[0]!;
    expect(g.seconds_median).toBe(60);
    expect(g.tokens).toMatchObject({ results: 0, cost_avg_usd: 0.004 });
  });
});

describe('Model Lab QC371', () => {
  const call = (db: DB, id: string, work: string, f: { outcome: string; p?: number | null; c?: number | null; usd?: number; s?: number | null }) =>
    db
      .prepare("INSERT INTO openrouter_calls (id, at, month, task, work_id, model, reserved_usd, cost_usd, prompt_tokens, completion_tokens, outcome, seconds) VALUES (?, ?, ?, 'summarize', ?, 'acme/x', 0.01, ?, ?, ?, ?, ?)")
      .run(id, new Date().toISOString(), new Date().toISOString().slice(0, 7), work, f.usd ?? 0.001, f.p ?? null, f.c ?? null, f.outcome, f.s ?? 10);

  it('never shows a partial OpenRouter count as the total, prompt and completion apart (QC371-1, QC371-2)', () => {
    const { db } = setup();
    const or = saveKey(db, randomBytes(32), `sk-or-v1-${'a1b2c3d4'.repeat(8)}`);
    const { work } = doneSummary(db, or, 'We launch Lantern in May with a small beta.', 'openrouter/acme/x');
    call(db, 'orc_1', work, { outcome: 'error' }); // no counts
    call(db, 'orc_2', work, { outcome: 'accepted', p: 800, c: null }); // prompt only
    expect(callTotals(db, work)).toMatchObject({ prompt: null, completion: null, seconds: 20 });
    const g = labMetrics(db, 30).groups[0]!;
    expect(g.tokens).toMatchObject({ results: 0, cost_results: 1 });
  });

  it("leaves another worker's usage unknown until its run is reported, never OpenRouter's failed attempts alone (QC371-3)", () => {
    const { db, chat } = setup();
    const { work } = doneSummary(db, chat, 'We launch Lantern in May with a small beta.');
    call(db, 'orc_1', work, { outcome: 'rejected', p: 500, c: 80, usd: 0.01 });
    expect(labMetrics(db, 30).groups[0]!.tokens).toBeNull();
  });

  it('totals a side of a trial only when every cost is known (QC371-4)', () => {
    const { db, chat, codex } = setup();
    doneSummary(db, chat, 'We launch Lantern in May with a small beta.');
    doneSummary(db, chat, 'The beta has forty testers from three teams.');
    doneSummary(db, chat, 'Pricing is free with one ad.');
    const t = startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id });
    const started = new Date(Date.now() - 60_000).toISOString();
    doTrialItems(db, codex, 'gpt-6.1-codex');
    recordUsage(db, codex.id, { agent: 'claude', started_at: started, ended_at: new Date(Date.now() + 1000).toISOString(), input_tokens: 900, cached_tokens: 0, output_tokens: 90, cost_usd: 0.03 });
    const v = trialView(db, t.id);
    expect(v.challenger).toMatchObject({ cost_usd_total: 0.03, costed: 3 });
    expect(v.in_use).toMatchObject({ cost_usd_total: null, costed: 0 }); // ChatGPT reports no cost: unknown, not $0
  });

  it('times OpenRouter results by their calls however the OpenRouter connection changes (QC371-5)', () => {
    const { db } = setup();
    const or = saveKey(db, randomBytes(32), `sk-or-v1-${'a1b2c3d4'.repeat(8)}`);
    const { work } = doneSummary(db, or, 'We launch Lantern in May with a small beta.', 'openrouter/acme/x');
    call(db, 'orc_1', work, { outcome: 'rejected', p: 500, c: 80, s: 30 });
    call(db, 'orc_2', work, { outcome: 'accepted', p: 500, c: 80, s: 30 });
    // The connection replaced (removed, then a key saved again: a new connection).
    const replaced = createPrincipal(db, { kind: 'assistant', name: 'OpenRouter (new key)' });
    db.prepare('UPDATE openrouter SET principal_id = ? WHERE id = 1').run(replaced.id);
    expect(labMetrics(db, 30).groups[0]!.seconds_median).toBe(60);
  });

  it('keeps a run stopped at its time limit as partial, and says so (QC371-6)', () => {
    const { db, codex } = setup();
    const started = new Date(Date.now() - 60_000).toISOString();
    doneSummary(db, codex, 'First note about the Lantern launch.', 'gpt-6.1-codex');
    recordUsage(db, codex.id, { agent: 'codex', started_at: started, ended_at: new Date(Date.now() + 1000).toISOString(), input_tokens: 900, cached_tokens: 0, output_tokens: 90, cost_usd: null, partial: true });
    const m = labMetrics(db, 30);
    expect(m.groups[0]!.tokens).toMatchObject({ partial: true, input_avg: 900 });
    expect(m.runs[0]).toMatchObject({ partial: true });
  });
});

describe('Model Lab QC372', () => {
  beforeEach(() => clearPriceCache());

  it('records an OpenRouter call another worker beat to the result as an error, never as the winner (QC372-1)', async () => {
    const { db, chat } = setup();
    const sealKey = randomBytes(32);
    const MODEL = 'acme/writer-1';
    saveKey(db, sealKey, `sk-or-v1-${'a1b2c3d4'.repeat(8)}`);
    saveSettings(db, { enabled: true, default_model: MODEL, monthly_cap_usd: 5 }, ['summarize']);
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Launch moved to May.', originKind: 'owner' });
    const work = createWorkItem(db, 'summarize', [rec]);
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    // While OpenRouter's model works, ChatGPT finishes the item.
    const fetchImpl = (async (input: string | URL | Request) => {
      if (String(input).endsWith('/models')) return Response.json({ data: [{ id: MODEL, name: 'Writer', pricing: { prompt: '0.000001', completion: '0.000002' }, context_length: 100000 }] });
      const item = nextWork(db, pb, 1, { principal: chat, workId: work }).items[0]!;
      submitResult(db, pb, chat, { work_id: item.work_id, playbook_version: pb.version, playbook_sha256: pb.sha256, model: 'gpt-6.1-sol', title: 'Plan', summary_md: `- Launch moved to May. [${rec}]` });
      return Response.json({ choices: [{ message: { content: JSON.stringify({ title: 'Plan', summary_md: `- Launch moved to May. [${rec}]` }) } }], usage: { cost: 0.001, prompt_tokens: 100, completion_tokens: 10 } });
    }) as typeof fetch;
    await openRouterRun(db, { sealKey: () => sealKey, playbooksDir: PLAYBOOKS_DIR, fetchImpl, force: true });
    expect(db.prepare('SELECT outcome FROM openrouter_calls WHERE work_id = ?').get(work)).toEqual({ outcome: 'error' });
    expect(usageFor(db, [{ work_id: work, principal_id: chat.id, submitted_at: new Date().toISOString() }]).get(work)).toBeUndefined(); // ChatGPT reports none
  });

  it('cancels pending trial work when its result in use is deleted (QC372-2)', () => {
    const { db, chat, codex } = setup();
    const a = doneSummary(db, chat, 'We launch Lantern in May with a small beta.');
    startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id });
    expect(pendingCount(db, EVAL_TASK, codex)).toBe(1);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-lab-'));
    requestDeletion(db, [a.result]);
    purgeDeletions(db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') });
    expect(pendingCount(db, EVAL_TASK, codex)).toBe(0);
    expect(nextWork(db, evalPb(), 1, { principal: codex }).items).toHaveLength(0);
  });

  it("keeps an OpenRouter result's time unknown when a call kept none, never its last hand-out (QC372-3)", () => {
    const { db } = setup();
    const or = saveKey(db, randomBytes(32), `sk-or-v1-${'a1b2c3d4'.repeat(8)}`);
    const { work } = doneSummary(db, or, 'We launch Lantern in May with a small beta.', 'openrouter/acme/x');
    db.prepare("INSERT INTO openrouter_calls (id, at, month, task, work_id, model, reserved_usd, outcome) VALUES ('orc_1', ?, ?, 'summarize', ?, 'acme/x', 0.01, 'reserved')").run(new Date().toISOString(), new Date().toISOString().slice(0, 7), work);
    db.prepare("INSERT INTO openrouter_calls (id, at, month, task, work_id, model, reserved_usd, cost_usd, prompt_tokens, completion_tokens, outcome, seconds) VALUES ('orc_2', ?, ?, 'summarize', ?, 'acme/x', 0.01, 0.001, 5, 1, 'accepted', 2)").run(new Date().toISOString(), new Date().toISOString().slice(0, 7), work);
    db.prepare('UPDATE work_metrics SET seconds = 2 WHERE work_id = ?').run(work);
    expect(labMetrics(db, 30).groups[0]!.seconds_median).toBeNull();
  });

  it('marks trial totals from a run cut short as at least (QC372-4)', () => {
    const { db, chat, codex } = setup();
    doneSummary(db, chat, 'We launch Lantern in May with a small beta.');
    const t = startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id });
    const started = new Date(Date.now() - 60_000).toISOString();
    doTrialItems(db, codex, 'gpt-6.1-codex');
    recordUsage(db, codex.id, { agent: 'claude', started_at: started, ended_at: new Date(Date.now() + 1000).toISOString(), input_tokens: 900, cached_tokens: 0, output_tokens: 90, cost_usd: 0.02, partial: true });
    setTrialVerdict(db, t.id, trialView(db, t.id).items[0]!.source_work_id, 'same');
    expect(trialView(db, t.id).challenger).toMatchObject({ partial: true, cost_usd_total: 0.02 });
  });
});

describe('Model Lab QC373', () => {
  it('stops offering a trial item once deletion of its result in use is asked for, before any purge (QC373-11)', () => {
    const { db, chat, codex } = setup();
    const a = doneSummary(db, chat, 'We launch Lantern in May with a small beta.');
    startTrial(db, PLAYBOOKS_DIR, { task: 'summarize', via: 'worker', worker_id: codex.id });
    expect(pendingCount(db, EVAL_TASK, codex)).toBe(1);
    requestDeletion(db, [a.result]);
    expect(pendingCount(db, EVAL_TASK, codex)).toBe(0);
    expect(nextWork(db, evalPb(), 1, { principal: codex }).items).toHaveLength(0);
    expect(db.prepare("SELECT status FROM work_items WHERE task = ? ORDER BY created_at DESC LIMIT 1").get(EVAL_TASK)).toEqual({ status: 'cancelled' });
  });
});
