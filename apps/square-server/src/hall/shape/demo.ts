import { newId } from '@tensorsquare/contracts';
import { DEFAULT_WORKSPACE } from '../../db.js';
import { getPrincipal } from '../../principals.js';
import type { Square } from '../../square.js';
import { applyPlan, loopKey, previewPlan, savePlan } from './apply.js';
import { draftFromTemplate } from './templates.js';

// The demo Square's plans (H3, dev/demo-hc.mjs only; never a real Square), for the screenshots: a loop plan in force (a
// writer and a reviewer, with a run log and a change saved since it was applied), a fan-out plan in force with a trust
// ladder part-way to its next rung, and a draft with a role still to fill. No message is sent: the runs point at
// conversations made for them, empty, and every Today note is already acknowledged, so the demo's Today is as it was.

export interface ShapeDemoAgents {
  codex: string;
  claudeCode: string;
  chatgpt: string;
  grok: string;
  digest: string;
  fable: string;
}

const yes = { confirm: () => undefined };

export function seedShapeDemo(sq: Square, a: ShapeDemoAgents): { active: string; fanout: string; draft: string } {
  const owner = getPrincipal(sq.db, sq.ownerId())!;
  const now = sq.now();

  // 1. Code and review: a loop, applied, then a change saved (the round cap raised) and not yet applied.
  const loopDoc = draftFromTemplate(sq, 'loop', [a.codex, a.claudeCode], 'Code and review');
  loopDoc.notes = 'Codex writes the change; Claude Code reviews it before it reaches me.';
  loopDoc.edges.find((e) => e.id === 'for-review')!.daily_cap = 40;
  const loop = savePlan(sq, owner, { doc: loopDoc }, yes);
  const p1 = previewPlan(sq, loop.id);
  applyPlan(sq, owner, loop.id, { version: p1.version, digest: p1.digest }, yes);
  const lid = loopKey(loop.id, 'draft-review');
  const thread = (title: string, ago: number) => {
    const id = newId('thread');
    const iso = new Date(now - ago).toISOString();
    sq.db.prepare("INSERT INTO threads (id, workspace_id, context_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, DEFAULT_WORKSPACE, `ctx-hall-demo-${id}`, title, owner.id, iso, iso);
    return id;
  };
  const run = (ago: number, minutes: number, turns: number, reason: string, verdict: string | null, by = 'owner') => {
    const t = thread('Loop: Draft and review', ago);
    const id = newId('hallLoopRun');
    sq.db
      .prepare("INSERT INTO hall_loop_runs (id, loop_id, plan_id, thread_id, writer_id, reviewer_id, members, stop, started_by, started_ms, ended_ms, end_reason, verdict, noted_ms) VALUES (?, ?, ?, ?, ?, ?, ?, 'reviewer_accepts', ?, ?, ?, ?, ?, ?)")
      .run(id, lid, loop.id, t, a.codex, a.claudeCode, JSON.stringify([a.codex, a.claudeCode]), by, now - ago, now - ago + minutes * 60_000, reason, verdict, now);
    sq.db.prepare("INSERT INTO hall_thread_caps (thread_id, kind, ref_id, turns_allowed, turns_used, deadline_ms, reached_ms, closed_ms) VALUES (?, 'loop', ?, 10, ?, ?, ?, ?)").run(t, id, turns, now - ago + 60 * 60_000, turns >= 10 ? now - ago + minutes * 60_000 : null, now - ago + minutes * 60_000);
  };
  run(3 * 86_400_000, 22, 6, 'accepted', 'good');
  run(2 * 86_400_000, 41, 10, 'round_cap', 'failed');
  run(26 * 3_600_000, 18, 4, 'accepted', 'good', 'event');
  run(3 * 3_600_000, 9, 3, 'owner_done', 'good');
  const edited = JSON.parse(JSON.stringify(loopDoc)) as typeof loopDoc;
  edited.loops[0]!.round_cap = 6;
  savePlan(sq, owner, { planId: loop.id, doc: edited, expectRev: 1 }, yes);

  // 2. Research fan-out: ChatGPT asks Grok and the digest bot, on rung 1 of its trust ladder, 4 verified runs in a row.
  const fan = draftFromTemplate(sq, 'fan_out', [a.chatgpt, a.grok, a.digest], 'Research fan-out');
  fan.nodes = fan.nodes.filter((n) => n.who.kind !== 'role');
  fan.edges = fan.edges.filter((e) => fan.nodes.some((n) => n.id === e.to) && fan.nodes.some((n) => n.id === e.from));
  fan.notes = 'ChatGPT splits a research question and asks the others at the same time.';
  const fanout = savePlan(sq, owner, { doc: fan }, yes);
  const p2 = previewPlan(sq, fanout.id);
  applyPlan(sq, owner, fanout.id, { version: p2.version, digest: p2.digest }, yes);
  const lad = sq.db.prepare('INSERT INTO hall_ladder_runs (id, agent_id, rung, ref, verified, source, at_ms) VALUES (?, ?, 1, ?, ?, ?, ?)');
  for (let i = 0; i < 4; i++) lad.run(newId('hallLadderRun'), a.chatgpt, `demo-ref-${i}`, 1, 'owner', now - (i + 1) * 3_600_000);
  sq.db.prepare('UPDATE hall_ladders SET since_ms = ? WHERE agent_id = ?').run(now - 5 * 86_400_000, a.chatgpt);

  // 3. A council, drafted: one member still a role to fill.
  const council = draftFromTemplate(sq, 'council', [a.fable, a.grok], 'Launch council');
  council.notes = 'Before a launch, three views on the plan; Fable chairs and decides.';
  const draft = savePlan(sq, owner, { doc: council }, yes);
  return { active: loop.id, fanout: fanout.id, draft: draft.id };
}
