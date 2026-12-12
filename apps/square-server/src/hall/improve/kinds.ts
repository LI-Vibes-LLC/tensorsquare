import { ACTIONS, type ActionId } from '@tensorsquare/policy';
import { OPS } from '../../connections/catalog.js';
import type { Square } from '../../square.js';
import { isOutsidePair } from '../outside.js';
import type { FindingRow } from '../health/findings.js';
import { readTarget, type Change } from './appliers.js';
import type { Metric } from './measure.js';
import { planChanger, planChangerAvailable, type ShapeableCard } from './seams.js';

// Suggestion cards (H6): one per finding, at the strongest layer that can express its fix
// with what the Square has (1 remove the step, 2 a script, 3 a Square rule, 4 a contract, 5 the schedule or wake,
// 6 which agent or model, 7 the words, 8 a note to the owner). Every card has the same five parts: what was seen (the
// finding's numbers and links), what is suggested (one sentence), the exact change (each setting before and after, or the
// instruction where the Square can't make the change itself), why this layer and not a stronger one, and how the Hall
// will know whether it worked. Cards are the Hall's own words; nothing here changes anything.

export const KINDS = ['autonomy', 'deny_rule', 'schedule_pause', 'schedule_slow', 'loop_cap', 'add_reviewer', 'wake_route', 'swap_agent', 'model_effort', 'prompt_fix', 'graduate', 'disable_agent', 'plan_change', 'note'] as const;
export type Kind = (typeof KINDS)[number];

export interface Card {
  saw: string;
  evidence: Record<string, unknown>;
  suggest: string;
  /** The exact change: each setting's value before and after. Empty where the Square can't make it (an instruction). */
  changes: Change[];
  instruction?: { text: string; link: string; label: string };
  /** For "graduate to a script": the brief for the script, from the routine's recorded runs. */
  brief?: string;
  why: string;
  measure: { metric: Metric; subject: Record<string, string>; words: string };
  /** The change is to a plan (lane B's plans; available once they are in). */
  plan?: boolean;
  /** An A/B on the bench is offered first (swapping an agent). */
  bench_first?: boolean;
}

export interface Proposed {
  kind: Kind;
  layer: number;
  subject: string;
  card: Card;
}

const LAYER_WHY: Record<number, string> = {
  1: 'Removing the step is the strongest fix: nothing can go wrong in a step that doesn’t run, and it can be switched back on.',
  2: 'A script does the same thing the same way every time, with no agent turns: stronger than any rule about an agent doing it.',
  3: 'A rule the Square enforces holds whatever the agents do. Removing a step or a script doesn’t fit here.',
  4: 'A contract in a plan is enforced by the Square at each send. A Square-wide rule would be too broad for this.',
  5: 'It is how and when the agent is woken that goes wrong: a rule, a contract or a script wouldn’t change that.',
  6: 'Which agent, model or effort level does the work: the setting itself is fine, the doer isn’t.',
  7: 'Only the words can change here: nothing stronger expresses it.',
  8: 'The Hall can’t choose this for you: you know which rule fits, or whether any does.',
};

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const num = (v: unknown) => (typeof v === 'number' ? v : 0);

/**
 * A finding's card (integration 4): the detectors' card, made concrete by the plan module where it can be (seams.ts
 * PlanChanger.shape): a plan card gets its plan before and after; a pair mode a plan in force sets becomes a change to
 * that plan, applied and undone by the plan's own rules.
 */
export function cardFor(sq: Square, f: FindingRow, names: (id: string) => string): Proposed | null {
  const p = detectorCard(sq, f, names);
  if (!p || !planChangerAvailable()) return p;
  const shape = planChanger().shape;
  // A card the plan module can't make right (its plan refuses the change) is not offered at all (QC-b1-1): null.
  return shape ? (shape(sq, p as unknown as ShapeableCard) as unknown as Proposed | null) : p;
}

function detectorCard(sq: Square, f: FindingRow, names: (id: string) => string): Proposed | null {
  const e = f.evidence;
  const nm = (k: string) => names(str(e[k]));
  const findingMeasure = { metric: 'finding_open' as const, subject: { finding: f.key }, words: 'whether the Hall still finds this' };
  switch (f.detector) {
    case 'ping_pong':
    case 'debate': {
      const a = str(e.a);
      const b = str(e.b);
      if (!a || !b) return note(f, `${nm('agent')} hit your Square’s hop limit: a chain between agents ran too long.`, 'Look at the conversations behind it, and tell the agents to stop and ask you when a chain gets long.', '/hall/findings');
      const changes = [pair(sq, a, b), pair(sq, b, a)].filter((c): c is Change => c !== null);
      if (!changes.length) return null;
      return {
        kind: 'autonomy',
        layer: 3,
        subject: `${a}~${b}`,
        card: {
          saw: f.detector === 'debate' ? `${nm('a')} and ${nm('b')} seem to debate: ${num(e.exchanges)} exchanges this week with nothing new.` : `${nm('a')} and ${nm('b')} went back and forth ${num(e.turns)} times in one conversation with nothing new coming in.`,
          evidence: e,
          suggest: `Hold what ${nm('a')} and ${nm('b')} send each other for your approval, so a round only happens when you let it.`,
          changes,
          why: `${LAYER_WHY[3]} A loop cap in a plan (layer 4) would still allow rounds before it stopped them.`,
          measure: { metric: 'pair_loops', subject: { a, b }, words: `loops between ${nm('a')} and ${nm('b')} a day` },
        },
      };
    }
    case 'irreversible': {
      const agent = str(e.agent);
      // The actions its allow rules give, and those its connections give (QC-h6-17: an op's policy action), once each.
      const viaOps = (Array.isArray(e.ops) ? e.ops : []).map(String).flatMap((op) => (op in OPS ? [OPS[op as keyof typeof OPS].action as string] : []));
      const acts = [...new Set([...(Array.isArray(e.actions) ? e.actions : []).map(String), ...viaOps])].filter((x): x is ActionId => x in ACTIONS);
      const changes: Change[] = acts.map((a) => ({ target: { kind: 'agent_rule', agent, rule: { effect: 'deny', action: a, target: '*' } }, before: false, after: true }));
      if (!changes.length) return null;
      return {
        kind: 'deny_rule',
        layer: 3,
        subject: agent,
        card: {
          saw: `${nm('agent')} may act outside your Square without you deciding first: ${acts.map((a) => ACTIONS[a].title.toLowerCase()).join('; ')}.`,
          evidence: e,
          suggest: `Refuse ${nm('agent')} ${acts.length === 1 ? 'that' : 'those'}, outright: a rule nothing can override.`,
          changes,
          why: LAYER_WHY[3]!,
          measure: findingMeasure,
        },
      };
    }
    case 'bottleneck': {
      const from = str(e.from);
      const to = str(e.to);
      const before = sq.relationshipMode(from, to);
      if (before === 'auto_redact' || before === 'pass_through') return null;
      // QC-b1-1 (H-4): a guest's or a Road's pair stays held: no card offers to let its messages through.
      if (isOutsidePair(sq.db, from, to)) return null;
      return {
        kind: 'autonomy',
        layer: 3,
        subject: `${from}>${to}`,
        card: {
          saw: `On ${nm('from')} to ${nm('to')}, ${num(e.items)} messages waited for you, your wait is ${num(e.wait_share)}% of the time they took, and ${num(e.unchanged)} went through unchanged.`,
          evidence: e,
          suggest: `Let ${nm('from')}’s messages to ${nm('to')} go through with secrets removed, instead of waiting for you.`,
          changes: [{ target: { kind: 'pair_mode', from, to }, before, after: 'auto_redact' }],
          why: `${LAYER_WHY[3]} This widens what happens without you, so it asks you to confirm it’s you.`,
          measure: { metric: 'edge_wait', subject: { from, to }, words: `how long ${nm('from')}’s messages to ${nm('to')} wait for you` },
        },
      };
    }
    case 'idle_routine':
    case 'stale_routine': {
      const id = str(e.schedule);
      return schedulePause(sq, f, id, f.detector === 'idle_routine' ? `Nobody acts on ${nm('schedule')}’s runs.` : `${nm('schedule')} runs for ${nm('agent')}, which ${str(e.why) === 'unseen' ? 'hasn’t been seen for a while' : `is ${str(e.why)}`}.`, nm('schedule'), findingMeasure);
    }
    case 'runs_too_often': {
      const id = str(e.schedule);
      const cap = num(e.threshold) || 24;
      let before: unknown;
      try {
        before = readTarget(sq, { kind: 'schedule_runs_per_day', schedule: id });
      } catch {
        return null;
      }
      if (typeof before === 'number' && before <= cap) return null;
      return {
        kind: 'schedule_slow',
        layer: 5,
        subject: id,
        card: {
          saw: `${nm('schedule')} runs about ${num(e.per_day)} times a day (the most in one day this week: ${num(e.most_in_a_day)}).`,
          evidence: e,
          suggest: `Cap ${nm('schedule')} at ${cap} runs a day.`,
          changes: [{ target: { kind: 'schedule_runs_per_day', schedule: id }, before, after: cap }],
          why: `${LAYER_WHY[5]} Pausing it (layer 1) would stop it altogether, more than this finding asks.`,
          measure: { metric: 'schedule_runs', subject: { schedule: id }, words: `${nm('schedule')}’s runs a day` },
        },
      };
    }
    case 'retry_storm':
    case 'slow_pickup':
    case 'unproven': {
      const agent = str(e.agent);
      if (!agent) return null;
      return {
        kind: 'wake_route',
        layer: 5,
        subject: agent,
        card: {
          saw: f.detector === 'retry_storm' ? `${num(e.failures) || num(e.loop_stops)} failures reaching ${nm('agent')} close together.` : f.detector === 'slow_pickup' ? `${nm('agent')} only checks its inbox, and is slow to pick things up.` : `${nm('agent')} hasn’t passed its Test${e.wake_failing ? ', and its wake-ups keep failing' : ''}.`,
          evidence: e,
          suggest: `Fix how ${nm('agent')} is reached: open its set-up, check how it is woken, and run its Test.`,
          changes: [],
          instruction: { text: `On ${nm('agent')}’s page: Connect (how it is woken), then Test. Come back and say it’s done.`, link: `/agents/${agent}`, label: `Open ${nm('agent')}’s set-up` },
          why: LAYER_WHY[5]!,
          measure: f.detector === 'slow_pickup' ? { metric: 'agent_pickup', subject: { agent }, words: `how long ${nm('agent')} takes to pick messages up` } : f.detector === 'retry_storm' ? { metric: 'agent_failures', subject: { agent }, words: `failures reaching ${nm('agent')} a day` } : findingMeasure,
        },
      };
    }
    case 'ready_to_graduate': {
      const id = str(e.schedule);
      let enabled: unknown;
      try {
        enabled = readTarget(sq, { kind: 'schedule_enabled', schedule: id });
      } catch {
        return null;
      }
      if (enabled !== true) return null;
      const prompt = (sq.db.prepare('SELECT prompt FROM schedules WHERE id = ?').get(id) as { prompt: string } | undefined)?.prompt ?? '';
      return {
        kind: 'graduate',
        layer: 2,
        subject: id,
        card: {
          saw: `${nm('schedule')} ran ${num(e.runs)} times, ${num(e.ran_share)}% of them as planned, unchanged for ${num(e.days_unchanged)} days.`,
          evidence: e,
          suggest: `Turn ${nm('schedule')} into a plain script, then pause the routine.`,
          changes: [{ target: { kind: 'schedule_enabled', schedule: id }, before: true, after: false }],
          brief: [
            `Write a script that does what the routine "${nm('schedule')}" asks ${nm('agent')} to do, the same way every time, with no AI turns.`,
            `The routine has run ${num(e.runs)} times, ${num(e.ran_share)}% as planned, and hasn’t changed for ${num(e.days_unchanged)} days.`,
            `What it asks: ${prompt ? `"${prompt.slice(0, 600)}"` : '(its prompt is empty: it only wakes the agent)'}`,
            'Done when the script runs on its own schedule and its output is where the routine’s was. Then the routine is paused here.',
          ].join('\n'),
          why: LAYER_WHY[2]!,
          measure: { metric: 'schedule_runs', subject: { schedule: id }, words: `${nm('schedule')}’s runs a day (none, once the script has taken over)` },
        },
      };
    }
    case 'quiet': {
      if (f.subject_kind === 'plan') return planCard(f, 'plan_change', 4, `${nm('from')} to ${nm('to')} is in your plan, and nothing went that way for ${num(e.days)} days.`, 'Take that line out of the plan.', { what: 'edge_contract', ref: { edge: f.subject_id } });
      const agent = str(e.agent);
      let status: unknown;
      try {
        status = readTarget(sq, { kind: 'agent_status', agent });
      } catch {
        return null;
      }
      if (status !== 'active') return null;
      return {
        kind: 'disable_agent',
        layer: 1,
        subject: agent,
        card: {
          saw: `${nm('agent')} has sent and received nothing for ${num(e.days)} days.`,
          evidence: e,
          suggest: `Disable ${nm('agent')}: nothing reaches it or leaves it until you enable it again.`,
          changes: [{ target: { kind: 'agent_status', agent }, before: 'active', after: 'disabled' }],
          why: LAYER_WHY[1]!,
          measure: findingMeasure,
        },
      };
    }
    case 'self_grading':
    case 'same_vendor_review':
      return planCard(f, 'add_reviewer', 4, f.detector === 'self_grading' ? `${nm('agent')} reviews its own work.` : `${nm('writer')}’s work is reviewed by ${nm('reviewer')}, on the same vendor.`, 'Add a reviewer from another vendor, in a plan with a writer and a reviewer.', { what: 'add_reviewer', ref: { subject: f.subject_id } });
    case 'rework': {
      const p = planCard(f, 'swap_agent', 6, `A work item of ${nm('agent')}’s was sent back ${num(e.sent_back)} times.`, 'Try another agent on this work, after comparing them on the bench.', { what: 'swap_agent', ref: { subject: f.subject_id } });
      return { ...p, card: { ...p.card, bench_first: true } };
    }
    case 'fan_out':
      return planCard(f, 'plan_change', 4, e.open !== undefined ? `${nm('agent')} has ${num(e.open)} questions open at once with no plan that allows it.` : 'A plan’s fan-out was refused at its rung again and again.', 'Put it in a plan with a fan-out ladder: 1 at a time, then 3, then 10, as it earns them.', { what: 'ladder', ref: { subject: f.subject_id } });
    case 'drift':
      return planCard(f, 'plan_change', 4, str(e.why) === 'mode' ? `${nm('from')} to ${nm('to')} is mediated differently from its contract.` : `${nm('from')} sent ${nm('to')} messages on a line your plan doesn’t have.`, str(e.why) === 'mode' ? 'Set the pair back to its contract.' : 'Add the line to the plan, or stop it.', { what: 'edge_contract', ref: { from: str(e.from), to: str(e.to) } });
    case 'anti_job_at_risk':
      return note(f, 'An anti-job that is only advice applies to agents that run on a schedule or in loops: nothing stops it from happening.', 'Make the anti-job enforceable, if one of its forms fits: an action, a kind of action, or someone it may not reach.', '/hall/settings#anti-jobs');
    default:
      return null;
  }

  function pair(s: Square, from: string, to: string): Change | null {
    const before = s.relationshipMode(from, to);
    if (before === 'hold' || before === 'owner_edits') return null;
    return { target: { kind: 'pair_mode', from, to }, before, after: 'hold' };
  }
}

function schedulePause(sq: Square, f: FindingRow, id: string, saw: string, name: string, measure: Card['measure']): Proposed | null {
  let before: unknown;
  try {
    before = readTarget(sq, { kind: 'schedule_enabled', schedule: id });
  } catch {
    return null;
  }
  if (before !== true) return null;
  return {
    kind: 'schedule_pause',
    layer: 1,
    subject: id,
    card: { saw, evidence: f.evidence, suggest: `Pause ${name}. You can switch it back on whenever you like.`, changes: [{ target: { kind: 'schedule_enabled', schedule: id }, before: true, after: false }], why: LAYER_WHY[1]!, measure },
  };
}

function planCard(f: FindingRow, kind: Kind, layer: number, saw: string, suggest: string, target: { what: string; ref: Record<string, string> }): Proposed {
  return {
    kind,
    layer,
    subject: f.subject_id,
    card: { saw, evidence: f.evidence, suggest, changes: [{ target: { kind: 'plan', ...target }, before: null, after: null }], why: LAYER_WHY[layer]!, measure: { metric: 'finding_open', subject: { finding: f.key }, words: 'whether the Hall still finds this' }, plan: true },
  };
}

function note(f: FindingRow, saw: string, suggest: string, link: string): Proposed {
  return {
    kind: 'note',
    layer: 8,
    subject: f.subject_id,
    card: { saw, evidence: f.evidence, suggest, changes: [], instruction: { text: suggest, link, label: 'Open it' }, why: LAYER_WHY[8]!, measure: { metric: 'finding_open', subject: { finding: f.key }, words: 'whether the Hall still finds this' } },
  };
}

const MODE_WORDS: Record<string, string> = { owner_edits: 'You edit it first', hold: 'You approve it', auto_redact: 'Goes through with secrets removed', pass_through: 'Goes straight through' };
const modeWords = (m: unknown) => (typeof m === 'string' ? (MODE_WORDS[m] ?? m) : 'The default');

/** Each change of a card in words (what it is, before, after), from the names of what it touches. */
export function withWords(c: Change, names: (id: string) => string, sq?: Pick<Square, 'effectiveMediation'>): Change {
  const t = c.target;
  // A pair with no mode of its own follows the Square's default for it: said as what that default is.
  const pairWords = (v: unknown): string => {
    if (typeof v === 'string' || t.kind !== 'pair_mode' || !sq) return modeWords(v);
    const d = sq.effectiveMediation(t.from, t.to);
    return d ? `The default: ${modeWords(d.mode).toLowerCase()}` : 'The default';
  };
  const w =
    t.kind === 'pair_mode'
      ? { what: `${names(t.from)} to ${names(t.to)}: how messages go`, before: pairWords(c.before), after: pairWords(c.after) }
      : t.kind === 'agent_rule'
        ? { what: `${names(t.agent)}: ${t.rule.action === '*' ? 'anything' : ((ACTIONS as Record<string, { title: string }>)[t.rule.action]?.title ?? t.rule.action).toLowerCase()}`, before: c.before ? 'Refused' : 'Allowed', after: c.after ? 'Refused, whatever else allows it' : 'Allowed' }
        : t.kind === 'agent_status'
          ? { what: names(t.agent), before: c.before === 'active' ? 'Enabled' : 'Disabled', after: c.after === 'active' ? 'Enabled' : 'Disabled' }
          : t.kind === 'schedule_enabled'
            ? { what: `Schedule “${names(t.schedule)}”`, before: c.before ? 'On' : 'Paused', after: c.after ? 'On' : 'Paused' }
            : t.kind === 'schedule_runs_per_day'
              ? { what: `Schedule “${names(t.schedule)}”: runs a day at most`, before: c.before === null ? 'No cap' : String(c.before), after: c.after === null ? 'No cap' : String(c.after) }
              : t.kind === 'schedule_prompt'
                ? { what: `Schedule “${names(t.schedule)}”: what it asks`, before: String(c.before ?? ''), after: String(c.after ?? '') }
                : t.kind === 'plan' && t.words
                  ? t.words
                  : { what: 'Your plan', before: 'As it is', after: 'As you finish it in the plan' };
  return { ...c, words: w };
}
