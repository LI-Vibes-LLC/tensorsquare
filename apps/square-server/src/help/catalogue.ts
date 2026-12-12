import { createHash } from 'node:crypto';
import * as z from 'zod';
import { SquareError } from '@tensorsquare/contracts';
import { findSecrets } from '@tensorsquare/policy';
import { kickBankPause } from '../bank/pause.js';
import { freshProof, getPrincipal, NO_SESSION, principalView, type Principal } from '../principals.js';
import { createSchedule, deleteSchedule, listSchedules, setScheduleSettings, updateSchedule } from '../schedule/schedules.js';
import { patchOnlyNarrows, type Square } from '../square.js';
import { end as endWake } from '../wake/wake.js';
import { normalizeRule, validTimeZone } from '../schedule/cron.js';

// "Help with settings" (S4; D20): the fixed list of changes an assistant at Manage can make or draft. Each
// kind declares how it is applied (directly, only ever switching something off; or as a card the owner confirms in the
// Square, some with a passkey tap), what the owner is shown (written by the Square from the change itself, never from
// the assistant's words), and how it is undone. Anything else isn't in the list: the assistant links the owner to the
// screen (Guide). Nothing here touches held messages, approvals, feeds, sign-in, exports, roles, resuming, TensorBank's
// AI or collection, or any assistant's help level, and no kind can target the assistant itself or the owner.

export type Applied = 'direct' | 'card' | 'card_fresh';

const id40 = z.string().min(1).max(40);
const Rule = z.object({ effect: z.enum(['allow', 'deny']), action: z.string().max(80), target: z.string().max(80) }).strict();

export const CHANGE = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('pause_square') }).strict(),
  z.object({ kind: z.literal('disable_agent'), agent_id: id40 }).strict(),
  z.object({ kind: z.literal('narrow_agent'), agent_id: id40, rules: z.array(Rule).max(100) }).strict(),
  z.object({ kind: z.literal('schedule_off'), schedule_id: id40 }).strict(),
  z.object({ kind: z.literal('end_wake_route'), subscription_id: id40 }).strict(),
  z.object({ kind: z.literal('describe_agent'), agent_id: id40, description: z.string().max(500) }).strict(),
  z.object({ kind: z.literal('schedule_settings'), time_zone: z.string().max(64).optional(), quiet: z.object({ start: z.string().max(5), end: z.string().max(5) }).strict().nullable().optional() }).strict(),
  z.object({ kind: z.literal('schedule_create'), agent_id: id40, name: z.string().max(80), prompt: z.string().max(1000).default(''), rule: z.unknown() }).strict(),
  z
    .object({ kind: z.literal('schedule_edit'), schedule_id: id40, name: z.string().max(80).optional(), prompt: z.string().max(1000).optional(), rule: z.unknown().optional(), enabled: z.boolean().optional(), quiet: z.boolean().optional() })
    .strict(),
  z.object({ kind: z.literal('add_bot'), name: z.string().max(48), vendor: z.string().max(40), description: z.string().max(500).default('') }).strict(),
  z.object({ kind: z.literal('change_agent_rules'), agent_id: id40, rules: z.array(Rule).max(100) }).strict(),
]);
export type Change = z.infer<typeof CHANGE>;

export const DIRECT_KINDS = new Set(['pause_square', 'disable_agent', 'narrow_agent', 'schedule_off', 'end_wake_route']);
export const CARD_KINDS = new Set(['describe_agent', 'schedule_settings', 'schedule_create', 'schedule_edit', 'add_bot', 'change_agent_rules']);

/** What undoing a change takes: the owner's own call, in the owner's session. */
export type Undo =
  | { kind: 'resume' }
  // `after`: what the change left in each field it set (final QC5-2): undone only while they are still so.
  | { kind: 'agent_patch'; agent_id: string; patch: { status?: 'active' | 'disabled'; description?: string; rules?: unknown }; after?: Record<string, unknown> }
  | { kind: 'schedule_on'; schedule_id: string }
  | { kind: 'schedule_patch'; schedule_id: string; patch: Record<string, unknown>; after?: Record<string, unknown> }
  | { kind: 'schedule_delete'; schedule_id: string }
  // Only the fields the card changed, with what they were set to (final QC2-5): undone only while they still are.
  | { kind: 'schedule_settings'; time_zone?: string; quiet?: { start: string; end: string } | null; after?: { time_zone?: string; quiet?: { start: string; end: string } | null } }
  | { kind: 'remove_agent'; agent_id: string }
  | null;

function agentFor(sq: Square, assistant: Principal, id: string, opts: { notSelf: boolean }): Principal {
  const p = getPrincipal(sq.db, id);
  if (!p || p.kind !== 'agent' || p.status === 'removed') throw new SquareError('NOT_FOUND', 'No such agent.');
  // Its own access, in either direction, is never an assistant's to change (S4).
  if (opts.notSelf && p.id === assistant.id) throw new SquareError('FORBIDDEN', 'An assistant never changes its own access: the owner does, in the Square.');
  return p;
}

function scheduleFor(sq: Square, id: string) {
  const s = listSchedules(sq).schedules.find((x) => x.id === id);
  if (!s) throw new SquareError('NOT_FOUND', 'No such schedule.');
  return s;
}

function wakeFor(sq: Square, id: string): { id: string; principal_id: string } {
  const w = sq.db.prepare("SELECT id, principal_id FROM wake_subscriptions WHERE id = ? AND ended_at IS NULL AND format = 'square'").get(id) as { id: string; principal_id: string } | undefined;
  if (!w) throw new SquareError('NOT_FOUND', 'No such wake address.');
  return w;
}

const name = (sq: Square, id: string) => getPrincipal(sq.db, id)?.name ?? 'an agent';

function noSecrets(...values: (string | undefined)[]): void {
  for (const v of values) if (v && findSecrets(v).length) throw new SquareError('INVALID_REQUEST', 'That looks like a password, key or token.');
}

/** Checks a change against the Square now: its target exists, isn't the assistant itself, and the kind's own limits. */
export function check(sq: Square, assistant: Principal, c: Change): void {
  switch (c.kind) {
    // A change that would change nothing is refused (QC1-5 of S4): its Undo would undo something it didn't do.
    case 'pause_square':
      if (sq.paused()) throw new SquareError('CONFLICT', 'The Square is already paused.');
      return;
    case 'disable_agent':
    case 'describe_agent': {
      const p = agentFor(sq, assistant, c.agent_id, { notSelf: true });
      if (c.kind === 'disable_agent' && p.status === 'disabled') throw new SquareError('CONFLICT', `${p.name} is already switched off.`);
      if (c.kind === 'describe_agent') noSecrets(c.description);
      return;
    }
    case 'narrow_agent': {
      const p = agentFor(sq, assistant, c.agent_id, { notSelf: true });
      if (!patchOnlyNarrows(p, { rules: c.rules })) throw new SquareError('FORBIDDEN', 'Those rules aren’t only narrower: draft them as a change for the owner to confirm.');
      return;
    }
    case 'change_agent_rules':
      agentFor(sq, assistant, c.agent_id, { notSelf: true });
      return;
    case 'schedule_off':
    case 'schedule_edit': {
      const s = scheduleFor(sq, c.schedule_id);
      if (c.kind === 'schedule_off' && !s.enabled) throw new SquareError('CONFLICT', 'That schedule is already off.');
      if (c.kind === 'schedule_edit') {
        noSecrets(c.name, c.prompt);
        if (c.rule !== undefined) ruleOk(c.rule);
      }
      return;
    }
    case 'schedule_create':
      agentFor(sq, assistant, c.agent_id, { notSelf: false });
      noSecrets(c.name, c.prompt);
      ruleOk(c.rule);
      return;
    case 'end_wake_route':
      wakeFor(sq, c.subscription_id);
      return;
    case 'schedule_settings':
      // Checked in full before anything is applied (QC1-2 of S4).
      if (c.time_zone !== undefined && !validTimeZone(c.time_zone)) throw new SquareError('INVALID_REQUEST', 'That isn’t a time zone (like Europe/London).');
      if (c.quiet && (!/^\d{2}:\d{2}$/.test(c.quiet.start) || !/^\d{2}:\d{2}$/.test(c.quiet.end))) throw new SquareError('INVALID_REQUEST', 'Quiet hours are HH:MM to HH:MM.');
      return;
    case 'add_bot':
      noSecrets(c.name, c.vendor, c.description);
      if (!/^[a-z0-9][a-z0-9.-]{0,39}$/.test(c.vendor.trim().toLowerCase())) throw new SquareError('INVALID_REQUEST', 'The vendor is a short id such as openai, anthropic or xai.');
      if (sq.db.prepare("SELECT 1 FROM principals WHERE name_key = ? AND status != 'removed'").get(c.name.trim().toLowerCase())) throw new SquareError('CONFLICT', `There is already someone called ${c.name.trim()} here.`);
      return;
  }
}

function ruleOk(rule: unknown): void {
  try {
    normalizeRule(rule);
  } catch (e) {
    throw new SquareError('INVALID_REQUEST', e instanceof Error ? e.message.slice(0, 200) : 'That isn’t a schedule rule.');
  }
}

/** How a kind is applied: directly (switching off only), as a card, or as a card that takes a passkey tap. */
export function applied(sq: Square, c: Change): Applied {
  if (DIRECT_KINDS.has(c.kind)) return 'direct';
  if (c.kind === 'add_bot') return 'card_fresh';
  if (c.kind === 'change_agent_rules') {
    const p = getPrincipal(sq.db, c.agent_id);
    return p && patchOnlyNarrows(p, { rules: c.rules }) ? 'card' : 'card_fresh';
  }
  return 'card';
}

/** What the owner is shown: written here, from the change and the Square as it is now. */
export function describe(sq: Square, c: Change): { summary: string; before: string | null; after: string | null } {
  switch (c.kind) {
    case 'pause_square':
      return { summary: 'Pause the whole Square', before: 'Running', after: 'Paused (only you can resume it)' };
    case 'disable_agent':
      return { summary: `Switch off ${name(sq, c.agent_id)}`, before: 'Active', after: 'Disabled' };
    case 'narrow_agent':
    case 'change_agent_rules': {
      const p = getPrincipal(sq.db, c.agent_id);
      const show = (rules: unknown) => JSON.stringify(rules);
      return { summary: `${c.kind === 'narrow_agent' ? 'Narrow' : 'Change'} what ${p?.name ?? 'an agent'} may do`, before: p ? show(p.rules) : null, after: show(c.rules) };
    }
    case 'schedule_off': {
      const s = listSchedules(sq).schedules.find((x) => x.id === c.schedule_id);
      return { summary: `Switch off the schedule ${s?.name ?? ''}`.trim(), before: 'On', after: 'Off' };
    }
    case 'end_wake_route':
      return { summary: `End a wake address of ${name(sq, wakeFor(sq, c.subscription_id).principal_id)}`, before: 'Woken at its own address', after: 'Not woken there (it can register again)' };
    case 'describe_agent':
      return { summary: `Describe ${name(sq, c.agent_id)}`, before: getPrincipal(sq.db, c.agent_id)?.description ?? '', after: c.description };
    case 'schedule_settings': {
      const now = listSchedules(sq);
      const q = (v: { start: string; end: string } | null | undefined) => (v ? `${v.start}–${v.end}` : 'none');
      return { summary: 'Change your time zone or quiet hours', before: `${now.time_zone}, quiet ${q(now.quiet)}`, after: `${c.time_zone ?? now.time_zone}, quiet ${q(c.quiet === undefined ? now.quiet : c.quiet)}` };
    }
    case 'schedule_create':
      return { summary: `Add a schedule “${c.name}” for ${name(sq, c.agent_id)}`, before: null, after: JSON.stringify({ rule: c.rule, prompt: c.prompt, time_zone: listSchedules(sq).time_zone }) };
    case 'schedule_edit': {
      const s = listSchedules(sq).schedules.find((x) => x.id === c.schedule_id);
      const { kind: _k, schedule_id: _s, ...rest } = c;
      return { summary: `Change the schedule ${s?.name ?? ''}`.trim(), before: s ? JSON.stringify({ name: s.name, prompt: s.prompt, rule: s.rule, enabled: s.enabled, quiet: s.quiet }) : null, after: JSON.stringify(rest) };
    }
    case 'add_bot':
      // Everything it would set, its description included, as the assistant wrote it (QC1-7 of S4).
      return { summary: `Add a bot, ${c.name} (${c.vendor})`, before: null, after: `A new bot with the access a new agent gets; its key is shown to you once. Description, as the assistant wrote it: “${c.description}”` };
  }
}

/** What a change was drafted against: if any of it changed since, the card can't be applied. */
export function basis(sq: Square, c: Change): string {
  const parts: unknown[] = [c.kind];
  switch (c.kind) {
    case 'disable_agent':
    case 'narrow_agent':
    case 'describe_agent':
    case 'change_agent_rules': {
      const p = getPrincipal(sq.db, c.agent_id);
      parts.push(p?.updated_at ?? null, p?.status ?? null);
      break;
    }
    case 'schedule_off':
    case 'schedule_edit':
      parts.push(listSchedules(sq).schedules.find((x) => x.id === c.schedule_id)?.rev ?? null);
      break;
    case 'schedule_settings': {
      const now = listSchedules(sq);
      parts.push(now.time_zone, now.quiet);
      break;
    }
    case 'schedule_create': {
      // What it inherits (QC1-6 of S4): the time zone and quiet hours, and the agent it wakes.
      const now = listSchedules(sq);
      const p = getPrincipal(sq.db, c.agent_id);
      parts.push(now.time_zone, now.quiet, p?.updated_at ?? null, p?.status ?? null);
      break;
    }
    case 'pause_square':
      parts.push(sq.paused());
      break;
    default:
      break;
  }
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/**
 * A direct switch-off by an assistant at Manage: applied at once, in the owner's name but recorded as the assistant's
 * (`via`). Returns how the owner undoes it (null: it can't be).
 */
export function applyDirect(sq: Square, assistant: Principal, c: Change): Undo {
  const owner = getPrincipal(sq.db, sq.ownerId())!;
  switch (c.kind) {
    case 'pause_square':
      if (sq.paused()) throw new SquareError('CONFLICT', 'The Square is already paused.');
      sq.setPaused(owner, true, { via: assistant });
      kickBankPause(sq);
      return { kind: 'resume' };
    case 'disable_agent': {
      const p = agentFor(sq, assistant, c.agent_id, { notSelf: true });
      if (p.status === 'disabled') throw new SquareError('CONFLICT', `${p.name} is already switched off.`);
      sq.patchAgent(owner, p.id, { status: 'disabled' }, { via: assistant, proof: NO_SESSION('narrowing') });
      return { kind: 'agent_patch', agent_id: p.id, patch: { status: 'active' } };
    }
    case 'narrow_agent': {
      const p = agentFor(sq, assistant, c.agent_id, { notSelf: true });
      const before = p.rules;
      sq.patchAgent(owner, p.id, { rules: c.rules }, { via: assistant, proof: NO_SESSION('narrowing') });
      return { kind: 'agent_patch', agent_id: p.id, patch: { rules: before } };
    }
    case 'schedule_off': {
      const s = scheduleFor(sq, c.schedule_id);
      if (!s.enabled) throw new SquareError('CONFLICT', 'That schedule is already off.');
      updateSchedule(sq, assistant, s.id, { expected_rev: s.rev, enabled: false });
      return { kind: 'schedule_on', schedule_id: s.id };
    }
    case 'end_wake_route': {
      const w = wakeFor(sq, c.subscription_id);
      endWake(sq, w.id, 'ended by an assistant with help from the owner’s settings');
      sq.logAfterRestrictive({ type: 'wake.ended', actor: assistant.id, chain: [assistant.id], subject: w.principal_id, payload: { subscription: w.id, with_help_from: assistant.id } });
      return null;
    }
    default:
      throw new SquareError('FORBIDDEN', 'That isn’t a switch-off: draft it as a change for the owner to confirm.');
  }
}

/** A card's change, confirmed by the owner in the Square: applied by the owner's own functions, as the owner. */
export function applyAsOwner(sq: Square, owner: Principal, c: Change, opts: { confirm: () => void }): { undo: Undo; shown?: Record<string, unknown> } {
  switch (c.kind) {
    case 'describe_agent': {
      const before = getPrincipal(sq.db, c.agent_id)?.description ?? '';
      sq.patchAgent(owner, c.agent_id, { description: c.description }, { proof: NO_SESSION('narrowing') });
      return { undo: { kind: 'agent_patch', agent_id: c.agent_id, patch: { description: before } } };
    }
    case 'change_agent_rules': {
      const before = getPrincipal(sq.db, c.agent_id)?.rules;
      sq.patchAgent(owner, c.agent_id, { rules: c.rules }, { proof: freshProof(opts.confirm) });
      return { undo: { kind: 'agent_patch', agent_id: c.agent_id, patch: { rules: before } } };
    }
    case 'schedule_settings': {
      const now = listSchedules(sq);
      setScheduleSettings(sq, owner, { ...(c.time_zone !== undefined ? { time_zone: c.time_zone } : {}), ...(c.quiet !== undefined ? { quiet: c.quiet } : {}) });
      const then = listSchedules(sq);
      return {
        undo: {
          kind: 'schedule_settings',
          ...(c.time_zone !== undefined ? { time_zone: now.time_zone } : {}),
          ...(c.quiet !== undefined ? { quiet: now.quiet } : {}),
          after: { ...(c.time_zone !== undefined ? { time_zone: then.time_zone } : {}), ...(c.quiet !== undefined ? { quiet: then.quiet } : {}) },
        },
      };
    }
    case 'schedule_create': {
      const made = createSchedule(sq, owner, { agent_id: c.agent_id, name: c.name, prompt: c.prompt, rule: c.rule });
      return { undo: { kind: 'schedule_delete', schedule_id: made.id } };
    }
    case 'schedule_edit': {
      const s = scheduleFor(sq, c.schedule_id);
      const { kind: _k, schedule_id: _s, ...rest } = c;
      const before: Record<string, unknown> = {};
      for (const k of Object.keys(rest)) before[k] = (s as unknown as Record<string, unknown>)[k];
      updateSchedule(sq, owner, s.id, { expected_rev: s.rev, ...rest });
      return { undo: { kind: 'schedule_patch', schedule_id: s.id, patch: before } };
    }
    case 'add_bot': {
      opts.confirm();
      const made = sq.addAgent(owner, { name: c.name, vendor: c.vendor, description: c.description, role: 'bot', reachability: ['pull'] }, { proof: freshProof(opts.confirm) });
      return { undo: { kind: 'remove_agent', agent_id: made.principal.id }, shown: { agent: principalView(made.principal), key: made.key } };
    }
    default:
      // A direct kind in a card: applied the same way, as the owner.
      return { undo: applyDirectAsOwner(sq, owner, c) };
  }
}

function applyDirectAsOwner(sq: Square, owner: Principal, c: Change): Undo {
  // As check() said when the card was confirmed: nothing already off is "switched off" again (QC1-5 of S4).
  check(sq, owner, c);
  switch (c.kind) {
    case 'pause_square':
      sq.setPaused(owner, true);
      kickBankPause(sq);
      return { kind: 'resume' };
    case 'disable_agent':
      sq.patchAgent(owner, c.agent_id, { status: 'disabled' }, { proof: NO_SESSION('narrowing') });
      return { kind: 'agent_patch', agent_id: c.agent_id, patch: { status: 'active' } };
    case 'narrow_agent': {
      const before = getPrincipal(sq.db, c.agent_id)?.rules;
      sq.patchAgent(owner, c.agent_id, { rules: c.rules }, { proof: NO_SESSION('narrowing') });
      return { kind: 'agent_patch', agent_id: c.agent_id, patch: { rules: before } };
    }
    case 'schedule_off': {
      const s = scheduleFor(sq, c.schedule_id);
      updateSchedule(sq, owner, s.id, { expected_rev: s.rev, enabled: false });
      return { kind: 'schedule_on', schedule_id: s.id };
    }
    case 'end_wake_route': {
      const w = wakeFor(sq, c.subscription_id);
      endWake(sq, w.id, 'ended by the owner');
      sq.logAfterRestrictive({ type: 'wake.ended', actor: owner.id, chain: [owner.id], subject: w.principal_id, payload: { subscription: w.id } });
      return null;
    }
    default:
      throw new SquareError('INVALID_REQUEST', 'Unknown change.');
  }
}

const same = (x: unknown, y: unknown) => JSON.stringify(x ?? null) === JSON.stringify(y ?? null);
const fieldsOf = (o: unknown, keys: string[]) => Object.fromEntries(keys.map((k) => [k, (o as Record<string, unknown> | null | undefined)?.[k] ?? null]));

/**
 * An undo with what the change left in each field it set, read right after it was applied (final QC5-2), so Undo can
 * tell a later change by the owner and leave it alone.
 */
export function sealUndo(sq: Square, u: Undo): Undo {
  if (u?.kind === 'agent_patch') return { ...u, after: fieldsOf(getPrincipal(sq.db, u.agent_id), Object.keys(u.patch)) };
  if (u?.kind === 'schedule_patch') return { ...u, after: fieldsOf(scheduleFor(sq, u.schedule_id), Object.keys(u.patch)) };
  return u;
}

function unchangedSince(now: unknown, after: Record<string, unknown> | undefined): void {
  if (after && Object.keys(after).some((k) => !same((now as Record<string, unknown> | null | undefined)?.[k], after[k]))) {
    throw new SquareError('CONFLICT', 'It was changed again since: nothing was undone.');
  }
}

/** The owner's Undo of a change made with an assistant: the owner's own call, a new history entry. */
export function undo(sq: Square, owner: Principal, u: NonNullable<Undo>, opts: { confirm: () => void }): void {
  switch (u.kind) {
    case 'resume':
      opts.confirm();
      sq.setPaused(owner, false);
      kickBankPause(sq);
      return;
    case 'agent_patch':
      unchangedSince(getPrincipal(sq.db, u.agent_id), u.after);
      sq.patchAgent(owner, u.agent_id, u.patch as Parameters<Square['patchAgent']>[2], { proof: freshProof(opts.confirm) });
      return;
    case 'schedule_on': {
      const s = scheduleFor(sq, u.schedule_id);
      updateSchedule(sq, owner, s.id, { expected_rev: s.rev, enabled: true });
      return;
    }
    case 'schedule_patch': {
      const s = scheduleFor(sq, u.schedule_id);
      unchangedSince(s, u.after);
      updateSchedule(sq, owner, s.id, { expected_rev: s.rev, ...u.patch });
      return;
    }
    case 'schedule_delete':
      deleteSchedule(sq, owner, u.schedule_id);
      return;
    case 'schedule_settings': {
      // Undone only while what the card set is still there: the owner's own later change isn't overwritten.
      const now = listSchedules(sq);
      if (u.after && (('time_zone' in u.after && !same(now.time_zone, u.after.time_zone)) || ('quiet' in u.after && !same(now.quiet, u.after.quiet)))) {
        throw new SquareError('CONFLICT', 'The schedule settings changed again since: nothing was undone.');
      }
      setScheduleSettings(sq, owner, { ...(u.time_zone !== undefined ? { time_zone: u.time_zone } : {}), ...(u.quiet !== undefined ? { quiet: u.quiet } : {}) });
      return;
    }
    case 'remove_agent':
      sq.removeAgent(owner, u.agent_id);
      return;
  }
}
