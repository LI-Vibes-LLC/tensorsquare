import { getPrincipal } from '../../principals.js';
import type { Square } from '../../square.js';
import { CAP_BY_CHECK, edgeCap, LOOP_DEFAULTS, liveStop, type CheckedBy, type PlanDoc, type PlanEdge, type PlanNode, type Stop, type Template } from './plan.js';

// The seven floor plans [D] and the picker. The picker asks three questions and recommends the simplest
// template that fits [D], with one sentence on why and one on what the owner gives up; the others are listed as "when you
// outgrow this". A template's draft never widens anything: each edge starts at the lower of the pair's mode now and the
// cap its checker allows (H-2).

export interface TemplateInfo {
  id: Template;
  name: string;
  says: string;
  /** Simplest first (rule 2: the simplest arrangement is suggested first). */
  rank: number;
}

export const TEMPLATE_INFO: Record<Template, TemplateInfo> = {
  chain: { id: 'chain', name: 'Chain', rank: 1, says: 'You ask one agent; it may pass the work on to the next. One line, no branching.' },
  writer_reviewer: { id: 'writer_reviewer', name: 'Writer and reviewer', rank: 2, says: 'One agent does the work; a different agent checks it before it comes back to you.' },
  loop: { id: 'loop', name: 'Loop', rank: 3, says: 'A writer and a reviewer go back and forth until the reviewer accepts, within caps on rounds, time and runs a day.' },
  router: { id: 'router', name: 'Router', rank: 4, says: 'One agent reads each request and sends it to whichever agent suits it.' },
  fan_out: { id: 'fan_out', name: 'Fan-out', rank: 5, says: 'One agent asks several at once and gathers the answers. How many at once is earned on a trust ladder.' },
  orchestrator: { id: 'orchestrator', name: 'Orchestrator and workers', rank: 6, says: 'One agent plans the work, hands parts to workers and puts the results together.' },
  council: { id: 'council', name: 'Council', rank: 7, says: 'Several agents each give a view on the same question; one of them, or you, decides.' },
};

export interface PickAnswers {
  /** How many agents take part: 1, 2, or 3 or more. */
  agents: 1 | 2 | 3;
  /** Whether someone must check the work. */
  check: boolean;
  /** Whether it goes round more than once (draft, review, redraft). */
  repeats: boolean;
}

export interface Pick {
  recommend: Template;
  why: string;
  gives_up: string;
  outgrow: { id: Template; name: string; when: string }[];
}

const OUTGROW: Record<Template, string> = {
  chain: 'when one agent can’t do it alone',
  writer_reviewer: 'when the work must be checked before it reaches you',
  loop: 'when one review isn’t enough and the work goes round',
  router: 'when requests differ and each suits a different agent',
  fan_out: 'when parts can be done at the same time by several agents',
  orchestrator: 'when the work needs planning and putting back together',
  council: 'when a decision needs several independent views',
};

/** The simplest template that fits the three answers [D]. */
export function pick(a: PickAnswers): Pick {
  let recommend: Template;
  let why: string;
  let gives_up: string;
  if (a.repeats && a.agents >= 2) {
    recommend = 'loop';
    why = 'The work goes round until it is right, so a writer and a different reviewer take turns, stopped by caps you set.';
    gives_up = a.check ? 'Each round costs a turn of both agents; a run that hits its cap stops and waits for you.' : 'With no reviewer’s verdict, a run ends when you say it is done or at its caps.';
  } else if (a.check && a.agents >= 2) {
    recommend = 'writer_reviewer';
    why = 'Someone must check the work, and the simplest way is a second agent that didn’t write it.';
    gives_up = a.agents > 2 ? 'Only two of your agents take part; add the others when you outgrow it.' : 'One pass of review: if the reviewer wants changes, you decide what happens next.';
  } else {
    recommend = 'chain';
    why = a.agents === 1 ? 'One agent can do it: you ask, it answers.' : 'The work passes along one line, with nothing to coordinate.';
    gives_up = a.check ? 'No second agent checks the work: you check it afterwards.' : 'Nobody checks the work before it reaches you.';
  }
  const chosen = TEMPLATE_INFO[recommend].rank;
  const outgrow = (Object.values(TEMPLATE_INFO) as TemplateInfo[])
    .filter((t) => t.id !== recommend && t.rank > chosen)
    .sort((x, y) => x.rank - y.rank)
    .map((t) => ({ id: t.id, name: t.name, when: OUTGROW[t.id] }));
  return { recommend, why, gives_up, outgrow };
}

const role = (id: string, r: string): PlanNode => ({ id, who: { kind: 'role', role: r } });

function edge(id: string, from: string, to: string, kind: 'transfer' | 'consult', checked_by: CheckedBy): PlanEdge {
  return { id, from, to, kind, context: { thread: 'all', projects: [] }, autonomy: CAP_BY_CHECK[checked_by], checked_by, expected_minutes: null, daily_cap: null };
}

/**
 * A draft of a template, with the agents the owner chose filling its places in order (the rest are roles to fill).
 * Each edge between agents starts no looser than the pair is now.
 */
export function draftFromTemplate(sq: Square, t: Template, agentIds: string[], name?: string): PlanDoc {
  const ids = [...new Set(agentIds)].filter((id) => {
    const p = getPrincipal(sq.db, id);
    return p !== null && p.status === 'active' && p.kind !== 'owner' && p.kind !== 'member';
  });
  const slots: PlanNode[] = [];
  const fill = (id: string, r: string): string => {
    const agent = ids[slots.length];
    slots.push(agent ? { id, who: { kind: 'agent', agent_id: agent } } : role(id, r));
    return id;
  };
  const nodes: PlanNode[] = [{ id: 'you', who: { kind: 'owner' } }];
  const edges: PlanEdge[] = [];
  const loops: PlanDoc['loops'] = [];
  const ladders: PlanDoc['ladders'] = [];
  switch (t) {
    case 'chain': {
      fill('first', 'the first agent');
      if (ids.length >= 2) fill('second', 'the next agent');
      for (let i = 2; i < Math.min(ids.length, 5); i++) fill(`agent-${i + 1}`, 'the next agent');
      edges.push(edge('ask-first', 'you', slots[0]!.id, 'consult', 'owner_after'));
      for (let i = 1; i < slots.length; i++) edges.push(edge(`pass-${i}`, slots[i - 1]!.id, slots[i]!.id, 'transfer', 'owner_after'));
      break;
    }
    case 'writer_reviewer': {
      fill('writer', 'a writer');
      fill('reviewer', 'a reviewer');
      edges.push(edge('give-work', 'you', 'writer', 'transfer', 'owner_after'), edge('for-review', 'writer', 'reviewer', 'consult', 'reviewer'));
      break;
    }
    case 'loop': {
      fill('writer', 'a writer');
      fill('reviewer', 'a reviewer');
      edges.push(edge('give-work', 'you', 'writer', 'transfer', 'owner_after'), edge('for-review', 'writer', 'reviewer', 'consult', 'reviewer'));
      loops.push({ id: 'draft-review', label: 'Draft and review', brief: '', members: ['writer', 'reviewer'], writer: 'writer', reviewer: 'reviewer', stop: 'reviewer_accepts', ...LOOP_DEFAULTS, wake: 'run_now', wake_at: null, step_down: true });
      break;
    }
    case 'router': {
      fill('router', 'a router');
      fill('worker-1', 'a worker');
      fill('worker-2', 'another worker');
      edges.push(edge('ask-router', 'you', 'router', 'consult', 'owner_after'), edge('route-1', 'router', 'worker-1', 'transfer', 'owner_after'), edge('route-2', 'router', 'worker-2', 'transfer', 'owner_after'));
      break;
    }
    case 'fan_out': {
      fill('lead', 'a lead');
      fill('worker-1', 'a worker');
      fill('worker-2', 'another worker');
      fill('worker-3', 'a third worker');
      edges.push(edge('ask-lead', 'you', 'lead', 'consult', 'owner_after'));
      for (const w of ['worker-1', 'worker-2', 'worker-3']) edges.push(edge(`ask-${w}`, 'lead', w, 'consult', 'owner_after'));
      ladders.push({ node: 'lead' });
      break;
    }
    case 'orchestrator': {
      fill('orchestrator', 'an orchestrator');
      fill('worker-1', 'a worker');
      fill('worker-2', 'another worker');
      edges.push(edge('give-work', 'you', 'orchestrator', 'transfer', 'owner_after'));
      for (const w of ['worker-1', 'worker-2']) edges.push(edge(`hand-${w}`, 'orchestrator', w, 'transfer', 'owner_after'), edge(`back-${w}`, w, 'orchestrator', 'transfer', 'owner_after'));
      ladders.push({ node: 'orchestrator' });
      break;
    }
    case 'council': {
      fill('chair', 'a chair');
      fill('member-1', 'a member');
      fill('member-2', 'another member');
      edges.push(edge('ask-chair', 'you', 'chair', 'consult', 'owner_after'));
      for (const m of ['member-1', 'member-2']) edges.push(edge(`ask-${m}`, 'chair', m, 'consult', 'owner_after'));
      break;
    }
  }
  nodes.push(...slots);
  // Laid out top to bottom: the owner first, then each step (the canvas lets the owner move them).
  const depth = new Map<string, number>([['you', 0]]);
  for (let pass = 0; pass < nodes.length; pass++)
    for (const e of edges) if (depth.has(e.from) && !depth.has(e.to)) depth.set(e.to, depth.get(e.from)! + 1);
  const rows = new Map<number, string[]>();
  for (const n of nodes) {
    const d = depth.get(n.id) ?? 1;
    rows.set(d, [...(rows.get(d) ?? []), n.id]);
  }
  for (const n of nodes) {
    const d = depth.get(n.id) ?? 1;
    const row = rows.get(d)!;
    n.x = 60 + Math.round(((row.indexOf(n.id) + 0.5) / row.length) * Math.max(560, row.length * 190));
    n.y = 50 + d * 120;
  }
  const doc: PlanDoc = { schema: 'hall.plan/1', name: (name ?? TEMPLATE_INFO[t].name).slice(0, 80), notes: '', template: t, nodes, edges, loops, ladders };
  return startNoLooser(sq, doc);
}

/** Each edge between two agents starts at the lower of its cap and the pair's mode now: a draft never widens (H-2). */
export function startNoLooser(sq: Square, doc: PlanDoc): PlanDoc {
  const agent = new Map(doc.nodes.flatMap((n) => (n.who.kind === 'agent' ? [[n.id, n.who.agent_id] as [string, string]] : [])));
  for (const e of doc.edges) {
    const a = agent.get(e.from);
    const b = agent.get(e.to);
    const cap = edgeCap(sq, doc, e);
    const now = a && b ? liveStop(sq, a, b) : null;
    e.autonomy = Math.min(cap, now ?? 2) as Stop;
  }
  return doc;
}
