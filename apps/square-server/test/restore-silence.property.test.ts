import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { afterRestore } from '../src/backup/after-restore.js';
import { backupsDir, createBackup } from '../src/backup/backups.js';
import { KEPT_SETTINGS, KEPT_TABLES, SETTING_RULES, settingRule, TABLE_RULES, tableRule } from '../src/backup/restore-rules.js';
import { setSetting } from '../src/db.js';
import { runBenchPass } from '../src/hall/bench/runs.js';
import { getPrincipal, type Principal } from '../src/principals.js';
import { harness, recordingAgent, type Harness, type RecordingAgent } from './helpers.js';

// a3-qc2, classes R1 to R4 (the consultant's one test): a busy Square, driven through its real routes and functions, is
// backed up at seeded random moments; each backup is restored into a fresh Square (afterRestore), which is resumed,
// given a dollar budget and left a week with every way out recorded. Then: the whole database is as it was straight
// after the restore (apart from a short, named list of the worker's own bookkeeping), nothing went out, and every
// credential the copy holds is refused. Coverage keeps it honest: each rule the workload reaches changed something, and
// every settings key that exists has a rule.

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()!();
});

/** A seeded generator (mulberry32): the same moments on every run. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * What the Square writes about itself on a quiet week, and may: none of it reaches an agent, spends, or goes out (the
 * recorders show that). Each named, with why; the test found the last four (a3-qc2).
 */
const BOOKKEEPING_TABLES = new Set([
  // heartbeats, counters and the Hall's own day and dirty markers
  'worker_heartbeats', 'rate_buckets', 'presence_hits', 'directory_impressions', 'hall_day_build', 'hall_day_live', 'hall_dirty_days', 'hall_dirty_threads', 'hall_loop_live', 'hall_seen',
  // the Hall withdrawing the threads of bench runs the restore ended (local tidying; nothing is sent: rc2-15)
  'hall_bench_threads',
  // the Hall's weekly health, computed here from the Square's own data
  'hall_findings', 'hall_reports',
  // the Hall's statistics catching up on the copy's own messages, and the suggestions it draws: shown to the owner,
  // never applied (a suggestion changes nothing until the owner takes it)
  'hall_edge_days_a', 'hall_edge_days_b', 'hall_edge_hist_a', 'hall_edge_hist_b', 'hall_hops', 'hall_marks', 'hall_owner_time', 'hall_suggestions',
  // the plan worker's own lease on its pass (it does no work while background use is off)
  'plan_lock',
]);
const BOOKKEEPING_SETTINGS = /^(witness_last|roster_revision|road_roster_epoch|impressions_owned|answer_monitor_last|bank_pause_.*|reviewed_backfill|unlogged_controls|hall_.*_(at|ms|cursor|day|build)|feed_dispatch_cursor.*|plan\.pruned_at)$/;

function dump(db: Harness['sq']['db']): Map<string, string> {
  const out = new Map<string, string>();
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
  for (const t of tables) {
    if (BOOKKEEPING_TABLES.has(t)) continue;
    let rows = db.prepare(`SELECT * FROM "${t}"`).all() as Record<string, unknown>[];
    if (t === 'settings') rows = rows.filter((r) => !BOOKKEEPING_SETTINGS.test(String(r.k))).map(({ updated_at: _u, ...r }) => r);
    // History's summaries and the Hall's weekly report, queued for the Square's own Bank (its pair), and only those.
    if (t === 'bank_outbox') rows = rows.filter((r) => r.kind !== 'history_summary' && r.kind !== 'hall_report');
    out.set(t, rows.map((r) => JSON.stringify(r)).sort().join('\n'));
  }
  return out;
}
/** The tables that differ; for settings, the keys that do (settings:<key>). */
function differs(a: Map<string, string>, b: Map<string, string>): string[] {
  const out: string[] = [];
  for (const t of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    if (a.get(t) === b.get(t)) continue;
    if (t !== 'settings') {
      out.push(t);
      continue;
    }
    const rows = (m: Map<string, string>) =>
      new Map(
        (m.get('settings') ?? '')
          .split('\n')
          .filter(Boolean)
          .map((j) => {
            const r = JSON.parse(j) as { k: string; v: string };
            return [r.k, r.v] as const;
          }),
      );
    const ra = rows(a);
    const rb = rows(b);
    for (const k of [...new Set([...ra.keys(), ...rb.keys()])].sort()) if (ra.get(k) !== rb.get(k)) out.push(`settings:${k}`);
  }
  return out;
}

const agentNode = (id: string, agent: string) => ({ id, who: { kind: 'agent' as const, agent_id: agent } });
const ownerNode = { id: 'you', who: { kind: 'owner' as const } };

interface Probe {
  what: string;
  refused: (t: Harness) => Promise<boolean>;
}

/** The busy Square: each step is one owner or agent action through the real routes, then the clock and the worker move. */
async function workload(a: Harness, push: RecordingAgent, random: () => number) {
  const P = (id: string): Principal => getPrincipal(a.sq.db, id)!;
  const fresh = () => a.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
  const probes: Probe[] = [{ what: "the owner's session", refused: async (t) => (await t.api('GET', '/api/v1/agents', undefined, { cookie: a.cookie })).status === 401 }];
  const ids: Record<string, { id: string; key: string }> = {};
  let reqId = '';
  // The whole run starts at a fixed hour, the next 12:00 UTC, so no step depends on the hour the test runs. rc3-17 anchored
  // only the bench step; at 18:23 UTC (J1's gate) the reviewer's reply still failed. Steps move on from here as before.
  {
    const now = a.clock.now();
    const d = new Date(now);
    let noon = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 12);
    if (noon <= now) noon += 86_400_000;
    a.clock.advance(noon - now);
  }
  // History written so far is sealed and shipped at the new time, as the worker does (or sends wait on custody).
  await a.worker.maintain();
  const steps: [string, () => Promise<void>][] = [
    [
      'agents',
      async () => {
        ids.writer = await a.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
        ids.reviewer = await a.addAgent({ name: 'ChatGPT', vendor: 'openai', reachability: ['pull'] });
        ids.pusher = await a.addAgent({ name: 'Grok Bot', vendor: 'xai', reachability: ['a2a_push'], a2a_url: push.url });
        for (const [n, x] of Object.entries(ids)) {
          probes.push({ what: `${n}'s agent key (A2A)`, refused: async (t) => (await t.a2a(x.key, x.id, 'tasks/get', { id: 'none' })).status === 401 });
          probes.push({
            what: `${n}'s agent key (MCP)`,
            refused: async (t) => {
              try {
                await t.mcp(x.key);
                return false;
              } catch {
                return true;
              }
            },
          });
        }
      },
    ],
    ['a schedule', async () => expect((await a.api('POST', '/api/v1/schedules', { agent_id: ids.writer!.id, name: 'Triage', prompt: 'Answer what is waiting.', rule: { type: 'interval', minutes: 60 } })).status).toBe(200)],
    ['a Road invitation', async () => expect((await a.api('POST', '/api/v1/roads/invites', { label: 'A partner' })).status).toBe(200)],
    [
      'asks between agents',
      async () => {
        const q = a.sq.submit({ sender: P(ids.writer!.id), binding: 'mcp', intent: 'ask', to: [ids.reviewer!.id], text: 'Please review the draft.' });
        reqId = q.requests[0]!.id;
      },
    ],
    ['an ask pushed to an endpoint', async () => void a.sq.submit({ sender: P(ids.writer!.id), binding: 'mcp', intent: 'ask', to: [ids.pusher!.id], text: 'What changed this week?' })],
    [
      'a Hall loop in force, and a run open',
      async () => {
        fresh();
        const doc = {
          schema: 'hall.plan/1', name: 'Draft and review', notes: '', template: 'chain', ladders: [],
          nodes: [ownerNode, agentNode('w', ids.writer!.id), agentNode('r', ids.reviewer!.id)],
          edges: [{ id: 'wr', from: 'w', to: 'r', kind: 'consult', context: { thread: 'all', projects: [] }, autonomy: 4, checked_by: 'reviewer', expected_minutes: null, daily_cap: null }],
          loops: [{ id: 'l1', label: 'Draft and review', brief: '', members: ['w', 'r'], writer: 'w', reviewer: 'r', stop: 'reviewer_accepts', round_cap: 3, minutes_cap: 240, daily_cap: 6, wake: 'run_now', wake_at: null, step_down: true }],
        };
        const ok = (r: { status: number; body: unknown }, what: string) => expect(r.status, `${what}: ${JSON.stringify(r.body)}`).toBe(200);
        const made = await a.api('POST', '/api/v1/hall/plans', { from: 'template', template: 'chain' });
        ok(made, 'plan made');
        const id = made.body.id as string;
        ok(await a.api('PUT', `/api/v1/hall/plans/${id}`, { doc, rev: 1 }), 'plan saved');
        const pre = await a.api('GET', `/api/v1/hall/plans/${id}/preview`);
        ok(pre, 'plan previewed');
        ok(await a.api('POST', `/api/v1/hall/plans/${id}/apply`, { version: pre.body.version, digest: pre.body.digest }), 'plan applied');
        ok(await a.api('POST', `/api/v1/hall/loops/${encodeURIComponent(`${id}:l1`)}/run`, { text: 'Write the release notes.' }), 'loop run started');
      },
    ],
    ['the plan’s background use on', async () => setSetting(a.sq.db, 'plan.background', '1')],
    [
      'a bench comparison under way, with a judge',
      async () => {
        // Bench runs start only from 01:00 to 06:00 in the owner's zone (UTC here): the source's clock moves to the next
        // 02:00 first, so the test never depends on the hour it runs (rc3-17). The next step is at most 3 hours on.
        const now = a.clock.now();
        const d = new Date(now);
        let two = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 2);
        if (two <= now) two += 86_400_000;
        a.clock.advance(two - now);
        expect((await a.api('PUT', '/api/v1/hall/bench/judge', { judge_id: ids.pusher!.id })).status).toBe(200);
        const tasks: string[] = [];
        for (const i of [1, 2]) {
          const r = await a.api('POST', '/api/v1/hall/tasks', { title: `Task ${i}`, instruction: `Do job number ${i}.`, entry_id: ids.writer!.id, state: 'ready', checks: [{ kind: 'answered' }] });
          expect(r.status, JSON.stringify(r.body)).toBe(200);
          tasks.push((r.body.task as { id: string }).id);
        }
        const c = await a.api('POST', '/api/v1/hall/comparisons', { title: 'Codex or ChatGPT', kind: 'agent', a: { entry_id: ids.writer!.id }, b: { entry_id: ids.reviewer!.id }, task_ids: tasks });
        expect(c.status, JSON.stringify(c.body)).toBe(200);
        await a.worker.maintain();
        await runBenchPass(a.sq);
      },
    ],
    [
      'a bench run answered',
      async () => {
        const run = a.sq.db.prepare("SELECT entry_id, request_id FROM hall_runs WHERE state = 'running' AND request_id IS NOT NULL LIMIT 1").get() as { entry_id: string; request_id: string } | undefined;
        if (run) {
          a.sq.inbox(P(run.entry_id), { claim: true });
          a.sq.submit({ sender: P(run.entry_id), binding: 'mcp', intent: 'reply', requestId: run.request_id, text: 'Done.' });
        }
        await a.worker.maintain();
        await runBenchPass(a.sq);
      },
    ],
    [
      'the reviewer answers',
      async () => {
        a.sq.inbox(P(ids.reviewer!.id), { claim: true });
        a.sq.submit({ sender: P(ids.reviewer!.id), binding: 'mcp', intent: 'reply', requestId: reqId, text: 'Two fixes needed.' });
      },
    ],
  ];
  const moments: { after: string; backup: string }[] = [];
  for (const [name, step] of steps) {
    await step();
    // A moment straight after the action, or after time and the worker have moved on (by a random amount: deliveries
    // go, schedules fire, loops progress), or both.
    if (random() < 0.75) moments.push({ after: `${name} (at once)`, backup: createBackup(a.sq, 'test').id });
    a.clock.advance(Math.floor(random() * 3 * 3600_000));
    await a.worker.tick();
    if (random() < 0.75 || name === steps.at(-1)![0]) moments.push({ after: `${name} (later)`, backup: createBackup(a.sq, 'test').id });
  }
  return { probes, moments, ids };
}

/** A fresh Square holding the backup, as a restore leaves it before anything listens: then afterRestore. */
async function restored(a: Harness, backupId: string): Promise<Harness> {
  const from = path.join(backupsDir(a.sq), backupId);
  const t = await harness({
    env: { TS_HALL: 'on' },
    noOwner: true,
    beforeOpen: (dir) => {
      for (const f of ['square.db', 'history.db']) fs.copyFileSync(path.join(from, f), path.join(dir, f));
      for (const d of ['artifacts', 'restored']) if (fs.existsSync(path.join(from, d))) fs.cpSync(path.join(from, d), path.join(dir, d), { recursive: true });
      if (fs.existsSync(path.join(from, 'custody'))) fs.cpSync(path.join(from, 'custody'), path.join(dir, 'custody'), { recursive: true });
      // The backup's own secrets, and the vault key beside them, as a bundle carries it (keys/vault.key).
      fs.cpSync(path.join(from, 'secrets'), path.join(dir, 'secrets'), { recursive: true });
      // (made on first use: carried only if the source made one)
      if (fs.existsSync(path.join(a.sq.config.secretsDir, 'vault.key'))) fs.copyFileSync(path.join(a.sq.config.secretsDir, 'vault.key'), path.join(dir, 'secrets', 'vault.key'));
    },
  });
  closers.push(() => t.close());
  return t;
}

describe('restore at any moment, then nothing changes', () => {
  it('a busy Square restored at random moments: a week on, nothing changed, nothing went out, nothing old works', { timeout: 600_000 }, async () => {
    const a = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
    closers.push(() => a.close());
    const push = await recordingAgent(() => ({ message: { messageId: 'r1', role: 'ROLE_AGENT', parts: [{ text: 'Noted.' }] } }));
    closers.push(() => push.close());
    const { probes, moments } = await workload(a, push, rng(20261123));
    expect(moments.length).toBeGreaterThanOrEqual(12);

    const changedBy = new Map<string, number>();
    const keysSeen = new Set<string>((a.sq.db.prepare('SELECT k FROM settings').all() as { k: string }[]).map((r) => r.k));
    for (const m of moments) {
      const t = await restored(a, m.backup);
      const report = afterRestore(t.sq, { restoreStartedAt: new Date(t.sq.now()).toISOString() });
      for (const [k, n] of Object.entries(report.counts)) changedBy.set(k, (changedBy.get(k) ?? 0) + n);
      const right = dump(t.sq.db);
      // The owner resumes the Square and sets a dollar budget: the two Square-wide switches.
      setSetting(t.sq.db, 'paused', '0');
      setSetting(t.sq.db, 'hall_dollar_budget', JSON.stringify({ night_cents: 500, month_cents: 5000 }));
      const afterResume = dump(t.sq.db);
      const pushedBefore = push.received.length;
      const out: string[] = [];
      vi.spyOn(http, 'request').mockImplementation(((...x: unknown[]) => {
        out.push(`http ${String(x[0])}`);
        throw new Error('recorded');
      }) as typeof http.request);
      vi.spyOn(https, 'request').mockImplementation(((...x: unknown[]) => {
        out.push(`https ${String(x[0])}`);
        throw new Error('recorded');
      }) as typeof https.request);
      const realFetch = globalThis.fetch;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (u, init) => {
        // The test's own calls to the restored Square's routes are allowed; nothing else.
        if (String(u).startsWith(t.base)) return realFetch(u, init);
        out.push(`fetch ${String(u)}`);
        throw new Error('recorded');
      });
      const tickErrors: string[] = [];
      for (let i = 0; i < 8 * 4; i++) {
        t.clock.advance(6 * 3600_000);
        tickErrors.push(...(await t.worker.tick()).errors);
      }
      // Silent because nothing was due, never because every task failed (rc3-19).
      expect(tickErrors, `the worker's tasks ran without error (restored after: ${m.after})`).toEqual([]);
      expect(out, `nothing goes out (restored after: ${m.after})`).toEqual([]);
      expect(push.received.length, 'no push reached the endpoint').toBe(pushedBefore);
      expect(differs(afterResume, dump(t.sq.db)), `nothing changed in a week (restored after: ${m.after})`).toEqual([]);
      expect(differs(right, afterResume), 'resuming changed only the two switches').toEqual(['settings:hall_dollar_budget', 'settings:paused']);
      for (const p of probes) expect(await p.refused(t), `${p.what} is refused (restored after: ${m.after})`).toBe(true);
      vi.restoreAllMocks();
      for (const r of t.sq.db.prepare('SELECT k FROM settings').all() as { k: string }[]) keysSeen.add(r.k);
    }

    // Coverage: every rule the workload's tables reach changed something in some copy. The rest are named, with why.
    const NOT_REACHED: Record<string, string> = {
      'reached only by the fixtures in after-restore.test.ts': [
        'passkeys', 'totp_pending', 'webauthn_challenges', 'challenges', 'setup_tokens', 'oauth_grants', 'oauth_codes', 'oauth_requests', 'helpers', 'helper_runs', 'invites',
        'connect_requests', 'roads', 'road_outbox', 'post_tasks', 'remote_cancellations', 'agent_responses', 'wake_subscriptions', 'connections', 'oauth_states',
        'secret_requests', 'hall_jobs', 'hall_experiments', 'hall_trials', 'effects', 'change_cards', 'workbench_sessions', 'feeds',
        'bank_outbox', 'intakes', 'setting:presence', 'setting:commons_state', 'setting:answer_monitor', 'setting:answer_monitor_lease', 'setting:bank_pause_sent_ms',
        'setting:hall_dollar_budget',
      ].join(','),
    };
    const notReached = new Set(Object.values(NOT_REACHED).join(',').split(','));
    const ruled = [...TABLE_RULES.filter(([, r]) => r.kind !== 'keep').map(([t]) => t), ...SETTING_RULES.filter(([, r]) => r.kind !== 'keep').map(([k]) => `setting:${k}`)];
    const neverChanged = ruled.filter((k) => !changedBy.get(k));
    expect(neverChanged.filter((k) => !notReached.has(k)), 'a rule the workload reaches that changed nothing').toEqual([]);
    expect([...notReached].filter((k) => changedBy.get(k)), 'listed as not reached, but the workload reached it: take it off the list').toEqual([]);

    // Settings keys that exist (rc-23): every one has a rule. A broad prefix must match a key that exists, or be named.
    expect([...keysSeen].filter((k) => settingRule(k) === null), 'settings keys with no rule').toEqual([]);
    // Prefixes this workload doesn't reach (Roads' rosters, an agent's qualification, the feed dispatcher), named; the rest match keys that exist.
    const PREFIX_NOT_REACHED = new Set(['road_roster:', 'qualification:', 'feed_dispatch*']);
    const prefixes = Object.values(KEPT_SETTINGS).flat().filter((k) => k.endsWith(':') || k.endsWith('*'));
    const unmatched = prefixes.filter((pfx) => ![...keysSeen].some((k) => k.startsWith(pfx.replace(/\*$/, ''))));
    expect(unmatched.filter((pfx) => !PREFIX_NOT_REACHED.has(pfx)), 'a prefix that matches no key and is not named').toEqual([]);
    expect([...PREFIX_NOT_REACHED].filter((pfx) => !unmatched.includes(pfx)), 'named as not reached, but a key matches it: take it off').toEqual([]);
  });
});

describe('the restore rule table covers every table', () => {
  it('every table has exactly one entry', async () => {
    const h = await harness({ env: { TS_HALL: 'on' } });
    closers.push(() => h.close());
    const tables = (h.sq.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((t) => t.name);
    expect(tables.filter((t) => tableRule(t) === null), 'tables with no rule').toEqual([]);
    const ruled = TABLE_RULES.map(([t]) => t);
    const kept = Object.values(KEPT_TABLES).flat();
    expect(ruled.filter((t, i) => ruled.indexOf(t) !== i), 'a table ruled twice').toEqual([]);
    expect(ruled.filter((t) => kept.includes(t)), 'a table both ruled and kept').toEqual([]);
    expect([...ruled, ...kept].filter((t) => !tables.includes(t)), 'a rule for a table that does not exist').toEqual([]);
  });
});
