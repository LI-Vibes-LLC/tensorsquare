import { ACTIONS, type ActionId, type GrantRule } from '@tensorsquare/policy';
import { OPS } from '../../connections/catalog.js';
import type { Thresholds } from './thresholds.js';

// The detectors: each a pure function over one snapshot of the Square (HealthInput, gathered by
// hall/health/gather.ts from the Hall's tables and the Square's own rows: ids, numbers, states and times, never message
// text). None calls an agent or writes anything. Each finding names its evidence in numbers and ids (at most five
// conversations), and the threshold it was judged by, so the owner sees why. The words are the web app's.

export const DAY = 86_400_000;
const MIN = 60_000;

export type Severity = 'info' | 'watch' | 'act';
export type SubjectKind = 'edge' | 'agent' | 'schedule' | 'loop' | 'plan' | 'work' | 'pair' | 'anti_job';

export const DETECTORS = [
  'ping_pong',
  'self_grading',
  'same_vendor_review',
  'debate',
  'retry_storm',
  'runs_too_often',
  'idle_routine',
  'stale_routine',
  'irreversible',
  'anti_job_at_risk',
  'bottleneck',
  'slow_pickup',
  'fan_out',
  'rework',
  'ready_to_graduate',
  'unproven',
  'quiet',
  'drift',
] as const;
export type DetectorId = (typeof DETECTORS)[number];

export const SEVERITY: Record<DetectorId, Severity> = {
  ping_pong: 'act',
  self_grading: 'act',
  same_vendor_review: 'watch',
  debate: 'watch',
  retry_storm: 'act',
  runs_too_often: 'watch',
  idle_routine: 'watch',
  stale_routine: 'act',
  irreversible: 'act',
  anti_job_at_risk: 'watch',
  bottleneck: 'watch',
  slow_pickup: 'watch',
  fan_out: 'watch',
  rework: 'watch',
  ready_to_graduate: 'info',
  unproven: 'watch',
  quiet: 'info',
  drift: 'watch',
};

export interface Found {
  detector: DetectorId;
  severity: Severity;
  subject_kind: SubjectKind;
  subject_id: string;
  evidence: Record<string, unknown>;
}

export interface HealthAgent {
  id: string;
  name: string;
  kind: string;
  vendor: string | null;
  status: string;
  reachability: string[];
  rules: GrantRule[];
  created_ms: number;
  last_seen_ms: number | null;
  /** The agent's own Test (Agents › Test): true passed, false failed, null never run. */
  qualified: boolean | null;
}

export interface HealthInput {
  now: number;
  owner: string;
  agents: HealthAgent[];
  /** Loops in the last 7 days (hall_loops), each with whether anything new came in during it. */
  loops: { thread_id: string; a: string; b: string; start_ms: number; end_ms: number; turns: number; rounds: number; ended: string; evidence: boolean }[];
  /** Stops by the Square's own limits, last 7 days. */
  stops: { sender: string; thread: string | null; reason: 'hop_limit' | 'loop' | 'rate'; at_ms: number }[];
  /** Deliveries that failed, last 7 days, and failed wake-up tries. */
  failedDeliveries: { to: string; at_ms: number; thread: string }[];
  wakeFails: { agent: string; at_ms: number; n: number }[];
  /** Wake-up tries that worked, last 7 days, per agent. */
  wakeOk: Record<string, number>;
  schedules: {
    id: string;
    name: string;
    agent: string;
    enabled: boolean;
    /** Runs a day its rule makes (estimate), and the most it ran on one day in the last 7. */
    per_day: number;
    max_day_runs: number;
    updated_ms: number;
    /** Its last runs, newest first: whether each ran (sent), whether its notice was read, and whether the agent sent
     * anything before the next run. */
    runs: { at_ms: number; sent: boolean; read: boolean | null; acted: boolean }[];
  }[];
  work: { id: string; assignee: string | null; reviewer: string | null; state: string; changes_requested: number }[];
  /** Held messages on each line, last 30 days: decided, released unchanged, and the owner's wait against the round trip. */
  held: { from: string; to: string; items: number; released: number; unchanged: number; wait_ms: number; round_trip_ms: number }[];
  /** Median pickup per agent, last 30 days (from the histograms). */
  pickup: { agent: string; median_ms: number; n: number }[];
  /** Questions each agent has open now, as the one asking. */
  openAsks: Record<string, number>;
  antiJobs: { id: string; agent: string | null; enforceable: boolean }[];
  /** Messages sent or received per agent within the quiet window the owner set (QC-h2-17). */
  trafficRecent: Record<string, number>;
  /** Connected connections: which agents may use each, and each capability's state (QC-h2-14). */
  connections: { id: string; provider: string; agents: string[]; capabilities: Record<string, string> }[];
  /** Google connections are inert while Google is off (N2). */
  googleOn: boolean;
  /** Lines with traffic in the last 30 days. */
  edges30: { from: string; to: string; hops: number }[];
  /** Each pair's mediation mode now (relationships). */
  pairModes: { from: string; to: string; mode: string }[];
  /** The active plans (H3). Empty until plans exist. */
  plans: {
    edges: { id: string; from: string; to: string; mode: string | null }[];
    loops: { id: string; writer: string; reviewer: string }[];
    rungRefusals: { node: string; n: number }[];
  };
}

const ids = (xs: string[]) => [...new Set(xs)].slice(0, 5);
const f = (detector: DetectorId, subject_kind: SubjectKind, subject_id: string, evidence: Record<string, unknown>): Found => ({ detector, severity: SEVERITY[detector], subject_kind, subject_id, evidence });
const pair = (a: string, b: string) => (a < b ? `${a}~${b}` : `${b}~${a}`);

/** Actions that leave the Square and write, deliver or share, which the Square doesn't always hold for the owner. */
export const IRREVERSIBLE: ActionId[] = (Object.keys(ACTIONS) as ActionId[]).filter((a) => {
  const x = ACTIONS[a] as { tags: readonly string[]; humanOnly?: boolean };
  return !x.humanOnly && x.tags.includes('external') && x.tags.some((t) => t === 'write' || t === 'deliver' || t === 'share') && a !== 'connection.send';
});

function matches(r: GrantRule, a: ActionId): boolean {
  if (r.action === '*') return true;
  if (r.action.startsWith('tag:')) return (ACTIONS[a].tags as readonly string[]).includes(r.action.slice(4));
  return r.action === a;
}

type Detector = (x: HealthInput, t: Thresholds) => Found[];

export const RULES: Record<DetectorId, Detector> = {
  // 1. Two agents back and forth with nothing new coming in (one finding per pair: its loops this week, the longest);
  //    or the hop limit was hit.
  ping_pong: (x, t) => {
    const out: Found[] = [];
    const by = new Map<string, typeof x.loops>();
    for (const l of x.loops) if (l.turns >= t.pingPongTurns && !l.evidence) by.set(pair(l.a, l.b), [...(by.get(pair(l.a, l.b)) ?? []), l]);
    for (const [k, ls] of by) {
      const worst = ls.reduce((m, l) => (l.turns > m.turns ? l : m), ls[0]!);
      out.push(f('ping_pong', 'pair', k, { a: worst.a, b: worst.b, loops: ls.length, turns: worst.turns, rounds: worst.rounds, threads: ids([worst.thread_id, ...ls.map((l) => l.thread_id)]), threshold: t.pingPongTurns }));
    }
    const hops = new Map<string, typeof x.stops>();
    for (const s of x.stops) if (s.reason === 'hop_limit') hops.set(s.sender, [...(hops.get(s.sender) ?? []), s]);
    for (const [sender, ss] of hops) out.push(f('ping_pong', 'agent', `hop_limit:${sender}`, { agent: sender, hop_limit_stops: ss.length, threads: ids(ss.map((s) => s.thread).filter((y): y is string => !!y)) }));
    return out;
  },
  // 2. A work item reviewed by its own assignee; a plan loop whose reviewer is its writer.
  self_grading: (x) => [
    ...x.work.filter((w) => w.reviewer && w.reviewer === w.assignee && w.state !== 'canceled').map((w) => f('self_grading', 'work', w.id, { work: w.id, agent: w.assignee })),
    ...x.plans.loops.filter((l) => l.writer === l.reviewer).map((l) => f('self_grading', 'plan', l.id, { loop: l.id, agent: l.writer })),
  ],
  // 2b. Reviewer and writer are different agents on one vendor.
  same_vendor_review: (x) => {
    const v = new Map(x.agents.map((a) => [a.id, a.vendor]));
    return x.work
      .filter((w) => w.reviewer && w.assignee && w.reviewer !== w.assignee && w.state !== 'canceled' && v.get(w.reviewer) && v.get(w.reviewer) === v.get(w.assignee))
      .map((w) => f('same_vendor_review', 'work', w.id, { work: w.id, writer: w.assignee, reviewer: w.reviewer, vendor: v.get(w.reviewer!) }));
  },
  // 3. Looks like debate: one pair's open-ended exchanges, several in a week, none bringing anything new.
  debate: (x, t) => {
    const by = new Map<string, typeof x.loops>();
    for (const l of x.loops) if (l.ended !== 'answered' && !l.evidence) by.set(pair(l.a, l.b), [...(by.get(pair(l.a, l.b)) ?? []), l]);
    return [...by]
      .filter(([, ls]) => ls.length >= t.debateLoops)
      .map(([k, ls]) => f('debate', 'pair', k, { a: ls[0]!.a, b: ls[0]!.b, exchanges: ls.length, rounds: ls.reduce((s, l) => s + l.rounds, 0), threads: ids(ls.map((l) => l.thread_id)), threshold: t.debateLoops }));
  },
  // 4. Failed deliveries or wake-ups piling up on one agent within minutes; or repeated loop stops for one sender.
  retry_storm: (x, t) => {
    const out: Found[] = [];
    const win = t.retryWindowMin * MIN;
    const per = new Map<string, { at: number; n: number; thread?: string }[]>();
    for (const d of x.failedDeliveries) per.set(d.to, [...(per.get(d.to) ?? []), { at: d.at_ms, n: 1, thread: d.thread }]);
    for (const w of x.wakeFails) per.set(w.agent, [...(per.get(w.agent) ?? []), { at: w.at_ms, n: w.n }]);
    for (const [agent, evs] of per) {
      const s = [...evs].sort((a, b) => a.at - b.at);
      let best = 0;
      let at = 0;
      let lo = 0;
      let sum = 0;
      for (let hi = 0; hi < s.length; hi++) {
        sum += s[hi]!.n;
        while (s[hi]!.at - s[lo]!.at > win) sum -= s[lo++]!.n;
        if (sum > best) [best, at] = [sum, s[lo]!.at];
      }
      if (best >= t.retryFails) out.push(f('retry_storm', 'agent', agent, { agent, failures: best, within_min: t.retryWindowMin, from_ms: at, threads: ids(s.map((e) => e.thread).filter((y): y is string => !!y)), threshold: t.retryFails }));
    }
    const days = new Map<string, number>();
    for (const st of x.stops) if (st.reason === 'loop') days.set(`${st.sender}|${new Date(st.at_ms).toISOString().slice(0, 10)}`, (days.get(`${st.sender}|${new Date(st.at_ms).toISOString().slice(0, 10)}`) ?? 0) + 1);
    for (const [k, n] of days) {
      if (n < t.loopStopsDay) continue;
      const [sender, day] = k.split('|') as [string, string];
      out.push(f('retry_storm', 'agent', `loop_stops:${sender}:${day}`, { agent: sender, loop_stops: n, day, threshold: t.loopStopsDay }));
    }
    return out;
  },
  // 5. A schedule above the warning level.
  runs_too_often: (x, t) =>
    x.schedules.filter((s) => s.enabled && Math.max(s.per_day, s.max_day_runs) > t.runsPerDay).map((s) => f('runs_too_often', 'schedule', s.id, { schedule: s.id, agent: s.agent, per_day: s.per_day, most_in_a_day: s.max_day_runs, threshold: t.runsPerDay })),
  // 6. Runs nobody looked at; or runs read and followed by nothing.
  idle_routine: (x, t) => {
    const out: Found[] = [];
    for (const s of x.schedules) {
      if (!s.enabled) continue;
      const sent = s.runs.filter((r) => r.sent);
      const unread = sent.slice(0, t.idleRuns);
      if (unread.length >= t.idleRuns && unread.every((r) => r.read === false)) {
        out.push(f('idle_routine', 'schedule', s.id, { schedule: s.id, agent: s.agent, unread_runs: unread.length, threshold: t.idleRuns }));
        continue;
      }
      const last = sent.slice(0, t.idleActedRuns);
      if (last.length >= t.idleActedRuns && last.every((r) => r.read === true && !r.acted)) out.push(f('idle_routine', 'schedule', s.id, { schedule: s.id, agent: s.agent, read_no_action_runs: last.length, threshold: t.idleActedRuns }));
    }
    return out;
  },
  // 7. A schedule whose agent is disabled, removed or long unseen.
  stale_routine: (x, t) => {
    const a = new Map(x.agents.map((y) => [y.id, y]));
    return x.schedules
      .filter((s) => s.enabled)
      .flatMap((s) => {
        const ag = a.get(s.agent);
        const seen = ag ? (ag.last_seen_ms ?? ag.created_ms) : null;
        const why = !ag || ag.status === 'removed' ? 'removed' : ag.status !== 'active' ? 'disabled' : seen !== null && x.now - seen > t.staleDays * DAY ? 'unseen' : null;
        return why ? [f('stale_routine', 'schedule', s.id, { schedule: s.id, agent: s.agent, why, days_unseen: seen === null ? null : Math.floor((x.now - seen) / DAY), threshold: t.staleDays })] : [];
      });
  },
  // 8. An action that leaves the Square and can complete with no decision of the owner's.
  irreversible: (x) =>
    x.agents
      .filter((a) => a.kind === 'agent' && a.status === 'active')
      .flatMap((a) => {
        const deniedOutright = (act: ActionId) => a.rules.some((r) => r.effect === 'deny' && r.target === '*' && matches(r, act));
        const allowed = IRREVERSIBLE.filter((act) => a.rules.some((r) => r.effect === 'allow' && matches(r, act)) && !deniedOutright(act));
        // Through a connection the agent is listed on (QC-h2-14): being listed is the grant (connections.ts authorize), so
        // an op that writes or shares, with its capability on (not "with my approval", not always held), counts too,
        // unless the agent's rules deny its action outright.
        const viaConnections: { connection: string; op: string; title: string }[] = [];
        for (const c of x.connections) {
          if (!c.agents.includes(a.id) || (c.provider === 'google' && !x.googleOn)) continue;
          for (const [op, def] of Object.entries(OPS) as [string, { provider: string; capability: string; action: ActionId; effect: boolean; alwaysHeld?: boolean; title: string }][]) {
            if (def.provider !== c.provider || !def.effect || def.alwaysHeld || c.capabilities[def.capability] !== 'on' || deniedOutright(def.action)) continue;
            viaConnections.push({ connection: c.id, op, title: def.title });
          }
        }
        if (!allowed.length && !viaConnections.length) return [];
        return [
          f('irreversible', 'agent', a.id, {
            agent: a.id,
            actions: allowed,
            titles: [...allowed.map((act) => ACTIONS[act].title), ...viaConnections.map((v) => `${v.title} (through a connection)`)],
            rules: a.rules.filter((r) => r.effect === 'allow' && allowed.some((act) => matches(r, act))).slice(0, 5),
            connections: [...new Set(viaConnections.map((v) => v.connection))].slice(0, 5),
            ops: viaConnections.map((v) => v.op).slice(0, 10),
          }),
        ];
      }),
  // 9. An anti-job that is only advice, on an agent with a schedule or a loop touching the same ground.
  anti_job_at_risk: (x) => {
    const active = new Set(x.agents.filter((a) => a.kind === 'agent' && a.status === 'active').map((a) => a.id));
    const scheduled = new Set(x.schedules.filter((s) => s.enabled).map((s) => s.agent));
    const looping = new Set(x.loops.flatMap((l) => [l.a, l.b]));
    return x.antiJobs
      .filter((j) => !j.enforceable)
      .flatMap((j) => {
        const who = j.agent ? [j.agent] : [...active];
        const at = who.filter((w) => scheduled.has(w) || looping.has(w));
        return at.length ? [f('anti_job_at_risk', 'anti_job', j.id, { anti_job: j.id, agents: at.slice(0, 5), scheduled: at.filter((w) => scheduled.has(w)).length, looping: at.filter((w) => looping.has(w)).length })] : [];
      });
  },
  // 10. On a busy line, the owner's wait is most of the time and almost everything goes through unchanged.
  bottleneck: (x, t) =>
    x.held
      .filter((h) => h.items >= t.bottleneckItems && h.round_trip_ms > 0 && h.wait_ms / h.round_trip_ms > t.bottleneckWaitShare / 100 && h.released > 0 && h.unchanged / h.items >= t.bottleneckUnchanged / 100)
      .map((h) => f('bottleneck', 'edge', `${h.from}>${h.to}`, { from: h.from, to: h.to, items: h.items, unchanged: h.unchanged, wait_share: Math.round((h.wait_ms / h.round_trip_ms) * 100), thresholds: [t.bottleneckItems, t.bottleneckWaitShare, t.bottleneckUnchanged] })),
  // 11. An agent reachable only by checking its inbox, slow to pick things up.
  slow_pickup: (x, t) => {
    const pullOnly = new Set(x.agents.filter((a) => a.status === 'active' && a.reachability.length === 1 && a.reachability[0] === 'pull').map((a) => a.id));
    return x.pickup.filter((p) => pullOnly.has(p.agent) && p.n >= t.slowPickupMinN && p.median_ms > t.slowPickupMin * MIN).map((p) => f('slow_pickup', 'agent', p.agent, { agent: p.agent, median_ms: p.median_ms, messages: p.n, threshold_min: t.slowPickupMin }));
  },
  // 12. Fanning out further than earned: many questions open at once outside any plan; or repeated rung refusals.
  fan_out: (x, t) => {
    const inPlan = new Set(x.plans.edges.flatMap((e) => [e.from, e.to]));
    // Agents only (QC-h2-20): the owner's own questions are never "fanning out ahead of trust".
    const agents = new Set(x.agents.filter((a) => a.kind === 'agent' && a.status === 'active').map((a) => a.id));
    return [
      ...Object.entries(x.openAsks)
        .filter(([a, n]) => agents.has(a) && !inPlan.has(a) && n > t.fanOutOpen)
        .map(([a, n]) => f('fan_out', 'agent', a, { agent: a, open: n, threshold: t.fanOutOpen })),
      ...x.plans.rungRefusals.filter((r) => r.n >= 2).map((r) => f('fan_out', 'plan', r.node, { node: r.node, refusals: r.n })),
    ];
  },
  // 13. A work item sent back for changes again and again.
  rework: (x, t) => x.work.filter((w) => w.changes_requested >= t.reworkRounds).map((w) => f('rework', 'work', w.id, { work: w.id, agent: w.assignee, sent_back: w.changes_requested, threshold: t.reworkRounds })),
  // 14. A routine stable enough to be a plain script.
  ready_to_graduate: (x, t) =>
    x.schedules
      .filter((s) => s.enabled && s.runs.length >= t.graduateRuns && x.now - s.updated_ms >= t.graduateQuietDays * DAY)
      .flatMap((s) => {
        // A run that worked (QC-h2-16): it ran, its notice was read, and its agent did something after it. A notice sent
        // and never looked at is no evidence the routine works.
        const ran = s.runs.filter((r) => r.sent && r.read === true && r.acted).length / s.runs.length;
        return ran * 100 >= t.graduateSuccess ? [f('ready_to_graduate', 'schedule', s.id, { schedule: s.id, agent: s.agent, runs: s.runs.length, ran_share: Math.round(ran * 100), days_unchanged: Math.floor((x.now - s.updated_ms) / DAY), thresholds: [t.graduateRuns, t.graduateSuccess, t.graduateQuietDays] })] : [];
      }),
  // 15. An agent that never passed its Test, or whose wake-ups keep failing.
  unproven: (x, t) => {
    const fails = new Map<string, number>();
    for (const w of x.wakeFails) if (x.now - w.at_ms <= 7 * DAY) fails.set(w.agent, (fails.get(w.agent) ?? 0) + w.n);
    return x.agents
      .filter((a) => a.kind === 'agent' && a.status === 'active')
      .flatMap((a) => {
        const wf = fails.get(a.id) ?? 0;
        const wake = wf >= t.unprovenWakeFails && !(x.wakeOk[a.id] ?? 0);
        if (a.qualified === true && !wake) return [];
        return [f('unproven', 'agent', a.id, { agent: a.id, test: a.qualified === null ? 'never' : a.qualified ? 'passed' : 'failed', wake_failures: wf, wake_failing: wake })];
      });
  },
  // 16. A plan edge with no traffic in 30 days, or an agent idle 30 days.
  quiet: (x, t) => {
    const busy = new Set(x.edges30.map((e) => `${e.from}>${e.to}`));
    return [
      ...x.agents.filter((a) => a.kind === 'agent' && a.status === 'active' && x.now - a.created_ms >= t.quietDays * DAY && !(x.trafficRecent[a.id] ?? 0)).map((a) => f('quiet', 'agent', a.id, { agent: a.id, days: t.quietDays })),
      ...x.plans.edges.filter((e) => !busy.has(`${e.from}>${e.to}`)).map((e) => f('quiet', 'plan', e.id, { from: e.from, to: e.to, days: t.quietDays })),
    ];
  },
  // 17. Traffic on a line the active plan lacks, or a pair whose mode differs from its contract.
  drift: (x) => {
    if (!x.plans.edges.length) return [];
    const planned = new Map(x.plans.edges.map((e) => [`${e.from}>${e.to}`, e]));
    const inPlan = new Set(x.plans.edges.flatMap((e) => [e.from, e.to]));
    const modes = new Map(x.pairModes.map((m) => [`${m.from}>${m.to}`, m.mode]));
    return [
      ...x.edges30.filter((e) => inPlan.has(e.from) && inPlan.has(e.to) && !planned.has(`${e.from}>${e.to}`)).map((e) => f('drift', 'edge', `${e.from}>${e.to}`, { from: e.from, to: e.to, hops: e.hops, why: 'not_in_plan' })),
      ...x.plans.edges
        .filter((e) => e.mode && modes.has(`${e.from}>${e.to}`) && modes.get(`${e.from}>${e.to}`) !== e.mode)
        .map((e) => f('drift', 'edge', `${e.from}>${e.to}`, { from: e.from, to: e.to, why: 'mode', planned: e.mode, now: modes.get(`${e.from}>${e.to}`) })),
    ];
  },
};

/** Every detector over one snapshot. A finding's key (detector and subject) is what makes it the same finding next time. */
export function detectAll(x: HealthInput, t: Thresholds): Found[] {
  const out: Found[] = [];
  const seen = new Set<string>();
  const pingPong = new Set<string>();
  for (const d of DETECTORS) {
    for (const found of RULES[d](x, t)) {
      // Debate between a pair already flagged as ping-pong says the same thing again: one finding is enough.
      if (found.detector === 'ping_pong') pingPong.add(found.subject_id);
      if (found.detector === 'debate' && pingPong.has(found.subject_id)) continue;
      const k = findingKey(found);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(found);
    }
  }
  return out;
}

export const findingKey = (x: Pick<Found, 'detector' | 'subject_kind' | 'subject_id'>) => `${x.detector}|${x.subject_kind}|${x.subject_id}`;

/** An empty snapshot (tests and an empty Square). */
export function emptyInput(now: number, owner = ''): HealthInput {
  return { now, owner, agents: [], loops: [], stops: [], failedDeliveries: [], wakeFails: [], wakeOk: {}, schedules: [], work: [], held: [], pickup: [], openAsks: {}, antiJobs: [], trafficRecent: {}, connections: [], googleOn: false, edges30: [], pairModes: [], plans: { edges: [], loops: [], rungRefusals: [] } };
}
