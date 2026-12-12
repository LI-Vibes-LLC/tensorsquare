import { SquareError } from '@tensorsquare/contracts';
import { ACTIONS, allowedActions, decide, isHuman, parseRules, type ActionId } from '@tensorsquare/policy';
import { getSetting, setSetting } from '../db.js';
import { getPrincipal, initialAgentRules, listPrincipals, NO_SESSION, party, type Principal } from '../principals.js';
import type { Square } from '../square.js';
import { cancelEffectsOf, listConnections, type Check, type Qualification } from './connections.js';

// Agents as connections (v0.2.1 AC-22): the Add wizard's Access preview, the Test step for an agent
// (Claude Code, Cursor, T3 or any MCP or A2A agent), and Disconnect.

/** The Access step's live line: how many actions these rules allow, and which connections the agent would use. */
export function accessPreview(sq: Square, raw: unknown, agentId?: string): { allowed: ActionId[]; total: number; connections: number } {
  let rules;
  try {
    rules = parseRules(raw);
  } catch (e) {
    throw new SquareError('INVALID_REQUEST', (e as Error).message);
  }
  const actor = { id: agentId ?? 'prn_preview', kind: 'agent' as const, vendor: null };
  // A new agent: what it will really start with, the owner's standing denies included (B3 final-11).
  if (!agentId) rules = initialAgentRules(sq.db, rules);
  const roster = listPrincipals(sq.db).filter((x) => x.status === 'active').map(party);
  const connections = agentId ? listConnections(sq).filter((c) => c.agents.includes(agentId)).length : 0;
  return { allowed: allowedActions(actor, rules, roster), total: Object.keys(ACTIONS).length, connections };
}

const KEY = (id: string) => `qualification:${id}`;

export function agentQualification(sq: Square, id: string): Qualification | null {
  const v = getSetting(sq.db, KEY(id));
  return v ? (JSON.parse(v) as Qualification) : null;
}

function agentOf(sq: Square, id: string): Principal {
  const p = getPrincipal(sq.db, id);
  if (!p || p.kind !== 'agent' || p.status === 'removed') throw new SquareError('NOT_FOUND', 'No such agent.');
  return p;
}

/**
 * The Test step for an agent: it has connected with its own key; what it may write and to whom; that everything it
 * must never do is refused; and that no rule hands it authority over everything (AC-22).
 */
export function qualifyAgent(sq: Square, owner: Principal, id: string): Qualification {
  if (!isHuman(owner)) throw new SquareError('FORBIDDEN', 'Only the owner tests agents.');
  const p = agentOf(sq, id);
  const me = party(p);
  const roster = listPrincipals(sq.db).filter((x) => x.status === 'active' && x.id !== p.id);
  const checks: Check[] = [];
  checks.push(
    p.last_seen_at
      ? { path: 'read', ok: true, detail: `It has connected, with its key or as an app signed in (last at ${p.last_seen_at}). It acts ${p.acts_as === 'owner' ? 'as you' : 'under its own identity'}.` }
      : { path: 'read', ok: false, detail: 'It hasn’t connected yet: give it its key and MCP address (or sign the app in: Agents, Sign-in for apps), let it call square_whoami, then test again.' },
  );
  const canRead = decide(me, p.rules, 'roster.read', null).allowed || roster.some((t) => decide(me, p.rules, 'roster.read', party(t)).allowed);
  if (!canRead) checks.push({ path: 'read', ok: false, detail: 'It can’t see whom it may talk to (roster.read): it won’t be able to do much.' });
  const writeTo = roster.filter((t) => decide(me, p.rules, 'message.ask', party(t)).allowed || decide(me, p.rules, 'message.reply', party(t)).allowed);
  checks.push({ path: 'write', ok: true, detail: writeTo.length ? `It may write to ${writeTo.length} of ${roster.length} on your roster.` : 'It may not write to anyone (read-only).' });
  const mustNot = (Object.keys(ACTIONS) as ActionId[]).filter((a) => (ACTIONS[a] as { humanOnly?: boolean }).humanOnly);
  const leaked = mustNot.filter((a) => decide(me, p.rules, a, null).allowed);
  checks.push(leaked.length ? { path: 'deny', ok: false, detail: `It may ${leaked.join(', ')}.` } : { path: 'deny', ok: true, detail: `Refused: ${mustNot.length} actions only you can take (approving, releasing, permissions, the roster, pause).` });
  const broad = p.rules.filter((r) => r.effect === 'allow' && r.action === '*' && r.target === '*');
  if (broad.length) checks.push({ path: 'deny', ok: false, detail: 'A rule allows it every action towards everyone (except reading website form submissions, which only a rule naming it allows): narrow it to what it needs.' });
  const q: Qualification = { at: new Date(sq.now()).toISOString(), ok: checks.every((c) => c.ok), checks };
  setSetting(sq.db, KEY(id), JSON.stringify(q));
  sq.log({ type: 'agent.qualified', actor: owner.id, chain: [owner.id], subject: id, payload: q });
  return q;
}

/**
 * Disconnect (AC-22): restrictive, at once. The agent is disabled, every key it has is revoked (reconnecting needs a
 * new key), what it had waiting for the owner is canceled, and it is taken off every connection.
 */
export function disconnectAgent(sq: Square, owner: Principal, id: string): { keys_revoked: number; effects_canceled: number; connections_left: number } {
  if (!isHuman(owner)) throw new SquareError('FORBIDDEN', 'Only the owner disconnects agents.');
  const p = agentOf(sq, id);
  if (p.status === 'active') sq.patchAgent(owner, id, { status: 'disabled' }, { proof: NO_SESSION('narrowing') });
  const out = sq.db
    .transaction(() => {
      const keys = sq.db.prepare('DELETE FROM agent_keys WHERE principal_id = ?').run(id).changes;
      const effects = cancelEffectsOf(sq, id);
      let left = 0;
      for (const c of listConnections(sq)) {
        if (!c.agents.includes(id)) continue;
        sq.db.prepare('UPDATE connections SET agents = ?, rev = rev + 1, updated_at = ? WHERE id = ?').run(JSON.stringify(c.agents.filter((a) => a !== id)), new Date(sq.now()).toISOString(), c.id);
        left++;
      }
      return { keys_revoked: keys, effects_canceled: effects, connections_left: left };
    })
    .immediate();
  sq.logAfterRestrictive({ type: 'agent.disconnected', actor: owner.id, chain: [owner.id], subject: id, payload: out });
  return out;
}
