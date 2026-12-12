import { newId } from '@tensorsquare/contracts';
import type { DB } from '../db.js';
import { DAY_MS, utcDay } from './ingest.js';

// The demo Square's Hall traffic (H0, dev/demo-hc.mjs only; never a real Square): four weeks of SYNTHETIC hops written
// straight into hall_hops, so every round's screenshots have something to show. The patterns later rounds look for:
//  - a ping-pong pair (two agents of one vendor answering each other many times in one conversation),
//  - a slow edge (questions answered hours later),
//  - a held edge (across vendors, each message waiting for the owner),
//  - a schedule (a daily run and the digest it posts to the owner),
//  - a few stops by the Square's own limits.
// The first week is flagged approx, as a Square that had traffic before its Hall began would show it. Deterministic.

export interface DemoAgents {
  owner: string;
  fable: string;
  grok: string;
  codex: string;
  chatgpt: string;
  claudeCode: string;
  digest: string;
}

export function seedHallDemo(db: DB, a: DemoAgents, now: number, days = 28): { hops: number } {
  let seed = 42;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const between = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo));
  const ins = db.prepare(
    `INSERT OR IGNORE INTO hall_hops (message_id, recipient_id, thread_id, from_id, kind, binding, hop, request_id, mode, size_bytes, created_ms, held_ms, released_ms, delivered_ms, read_ms, answered_ms, ended_ms, outcome, approx, updated_ms)
     VALUES (@message_id, @recipient_id, @thread_id, @from_id, @kind, @binding, @hop, @request_id, @mode, @size_bytes, @created_ms, @held_ms, @released_ms, @delivered_ms, @read_ms, @answered_ms, @ended_ms, @outcome, @approx, @updated_ms)`,
  );
  const owner = db.prepare("INSERT OR IGNORE INTO hall_owner_time (message_id, recipient_id, item, from_id, to_id, wait_from_ms, seen_ms, decided_ms, decision) VALUES (?, ?, 'held_message', ?, ?, ?, NULL, ?, ?)");
  const dirty = db.prepare('INSERT OR IGNORE INTO hall_dirty_days (day) VALUES (?)');
  const runs = db.prepare('INSERT INTO hall_agent_days (day, agent_id, schedule_runs) VALUES (?, ?, 1) ON CONFLICT(day, agent_id) DO UPDATE SET schedule_runs = schedule_runs + 1');
  const stop = db.prepare('INSERT INTO hall_stops (sender_id, thread_id, reason, at_ms) VALUES (?, ?, ?, ?)');
  let hops = 0;
  const hop = (h: { from: string; to: string; kind: string; thread: string; created: number; mode?: string; held?: number | null; released?: number | null; delivered?: number | null; read?: number | null; answered?: number | null; ended?: number | null; outcome: string; approx: boolean; request?: string | null; n?: number }) => {
    const id = newId('message');
    ins.run({
      message_id: id,
      recipient_id: h.to,
      thread_id: h.thread,
      from_id: h.from,
      kind: h.kind,
      binding: h.from === a.owner ? 'owner_ui' : 'mcp',
      hop: h.n ?? 1,
      request_id: h.request ?? null,
      mode: h.mode ?? 'pass_through',
      size_bytes: between(200, 4000),
      created_ms: h.created,
      held_ms: h.held ?? null,
      released_ms: h.released ?? null,
      delivered_ms: h.delivered ?? null,
      read_ms: h.read ?? null,
      answered_ms: h.answered ?? null,
      ended_ms: h.ended ?? null,
      outcome: h.outcome,
      approx: h.approx ? 1 : 0,
      updated_ms: now,
    });
    dirty.run(utcDay(h.created));
    hops++;
    return id;
  };
  const min = 60_000;
  db.transaction(() => {
    for (let d = days; d >= 1; d--) {
      const day0 = Math.floor((now - d * DAY_MS) / DAY_MS) * DAY_MS;
      const approx = d > days - 7;
      // The ping-pong pair: Codex and ChatGPT, one conversation a day, 6 to 10 turns each way.
      const pp = newId('thread');
      let t = day0 + 10 * 3_600_000 + between(0, 60) * min;
      const turns = between(6, 11);
      for (let i = 0; i < turns; i++) {
        const [from, to] = i % 2 ? [a.chatgpt, a.codex] : [a.codex, a.chatgpt];
        const pick = between(1, 4) * min;
        const ans = pick + between(1, 6) * min;
        hop({ from, to, kind: 'ask', thread: pp, created: t, delivered: t + pick, read: t + pick, answered: t + ans, outcome: 'answered', approx, request: newId('request'), n: i + 1 });
        t += ans + between(1, 3) * min;
      }
      // The slow edge: ChatGPT asks Claude Code; answered two to six hours later (one in four never: expired).
      for (let i = 0; i < between(1, 3); i++) {
        const c = day0 + between(8, 18) * 3_600_000;
        const pick = between(30, 180) * min;
        const expired = rnd() < 0.25;
        hop({ from: a.chatgpt, to: a.claudeCode, kind: 'ask', thread: newId('thread'), created: c, delivered: c + pick, read: c + pick, answered: expired ? null : c + pick + between(60, 240) * min, ended: expired ? c + DAY_MS : null, outcome: expired ? 'expired' : 'answered', approx, request: newId('request') });
      }
      // The held edge: Fable asks Grok across vendors; each waits for the owner (released after one to four hours; one in
      // six rejected).
      for (let i = 0; i < between(1, 4); i++) {
        const c = day0 + between(7, 20) * 3_600_000;
        const wait = between(20, 240) * min;
        const rejected = rnd() < 1 / 6;
        const id = hop({
          from: a.fable,
          to: a.grok,
          kind: 'ask',
          thread: newId('thread'),
          created: c,
          mode: 'hold',
          held: c,
          released: rejected ? null : c + wait,
          delivered: rejected ? null : c + wait + 2000,
          answered: rejected ? null : c + wait + between(1, 3) * min,
          ended: rejected ? c + wait : null,
          outcome: rejected ? 'rejected' : 'answered',
          approx,
          request: newId('request'),
        });
        owner.run(id, a.grok, a.fable, a.grok, c, c + wait, rejected ? 'rejected' : 'released');
      }
      // The schedule: Morning Digest runs at 07:30 and posts its digest to the owner, read most days.
      const run = day0 + 7.5 * 3_600_000;
      runs.run(utcDay(run), a.digest);
      hop({ from: a.digest, to: a.owner, kind: 'post', thread: newId('thread'), created: run + between(2, 9) * min, delivered: run + 10 * min, read: rnd() < 0.7 ? run + between(60, 600) * min : null, outcome: 'delivered', approx });
      // The owner asks an agent something most days.
      if (rnd() < 0.7) {
        const c = day0 + between(9, 17) * 3_600_000;
        hop({ from: a.owner, to: a.claudeCode, kind: 'ask', thread: newId('thread'), created: c, delivered: c + between(1, 30) * min, answered: c + between(31, 120) * min, outcome: 'answered', approx, request: newId('request') });
      }
      // Now and then the Square's own limits stop a send (the ping-pong pair's loops).
      if (d % 5 === 0) stop.run(a.codex, pp, 'loop', t);
      if (d % 9 === 0) stop.run(a.chatgpt, pp, 'hop_limit', t + min);
    }
  }).immediate();
  return { hops };
}
