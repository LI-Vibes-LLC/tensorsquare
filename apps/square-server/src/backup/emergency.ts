import * as z from 'zod';
import { SquareError } from '@tensorsquare/contracts';
import { isHuman } from '@tensorsquare/policy';
import { listPrincipals, stopWork, type Principal } from '../principals.js';
import { setRoadState } from '../roads/roads.js';
import type { Square } from '../square.js';

// Emergency stop (AC-28): everything stops at once, whatever state history or custody is in. Each step
// only takes authority away, is applied first and recorded after (a record that can't be written is counted and shown
// in Activity, never a reason not to stop). Nothing resumes on its own: resuming is the owner's, one thing at a time.
//  - pause: nothing is sent or received;
//  - agents: every agent and guest is disabled, its pending work stopped (remote tasks cancelled where it can be);
//  - keys: every agent key revoked too (reconnecting needs a new key);
//  - roads: every open Road paused on this side, every one still waiting for the other owner closed;
//  - connections: every connection's held changes canceled.

const Emergency = z.object({
  agents: z.boolean().default(true),
  keys: z.boolean().default(false),
  roads: z.boolean().default(true),
  changes: z.boolean().default(true),
});

export interface EmergencyReport {
  paused: true;
  agents_disabled: number;
  keys_revoked: number;
  roads_paused: number;
  changes_canceled: number;
  unrecorded: number;
}

export function emergencyStop(sq: Square, owner: Principal, raw: unknown): EmergencyReport {
  if (!isHuman(owner)) throw new SquareError('FORBIDDEN', 'Only the owner stops everything.');
  const r = Emergency.safeParse(raw ?? {});
  if (!r.success) throw new SquareError('INVALID_REQUEST', 'Invalid request');
  const b = r.data;
  const before = sq.unloggedControls();
  // First the pause: from here nothing is dispatched, whatever follows.
  sq.setPaused(owner, true);
  const iso = new Date(sq.now()).toISOString();
  const out = sq.db
    .transaction(() => {
      let agents = 0;
      if (b.agents) {
        for (const p of listPrincipals(sq.db)) {
          if ((p.kind !== 'agent' && p.kind !== 'guest') || p.status !== 'active') continue;
          sq.db.prepare("UPDATE principals SET status = 'disabled', updated_at = ? WHERE id = ? AND status = 'active'").run(iso, p.id);
          stopWork(sq.db, p.id, iso, 'Emergency stop');
          agents++;
        }
      }
      const keys = b.keys ? sq.db.prepare('UPDATE agent_keys SET revoked_at = ? WHERE revoked_at IS NULL').run(iso).changes : 0;
      const changes = b.changes ? sq.db.prepare("UPDATE effects SET status = 'canceled', note = 'Emergency stop.', updated_at = ? WHERE status = 'held'").run(iso).changes : 0;
      return { agents, keys, changes };
    })
    .immediate();
  // Roads through their own restrictive transition (QC22-15): an open one is paused (its work with the other Square
  // stopped, the other side told, in order); one still waiting for the other owner is closed, so a late acceptance
  // finds nothing to open. Each applied first and recorded after, like the rest.
  let roads = 0;
  if (b.roads) {
    for (const road of sq.db.prepare("SELECT id, state FROM roads WHERE state IN ('open', 'pending')").all() as { id: string; state: string }[]) {
      try {
        setRoadState(sq, owner, road.id, road.state === 'open' ? 'paused' : 'closed');
        roads++;
      } catch (e) {
        console.error(JSON.stringify({ level: 'error', msg: 'emergency stop: a Road', road: road.id, error: e instanceof Error ? e.message : 'unknown' }));
      }
    }
  }
  sq.logAfterRestrictive({ type: 'square.emergency_stop', actor: owner.id, chain: [owner.id], subject: null, payload: { ...out, roads, options: b } });
  return { paused: true, agents_disabled: out.agents, keys_revoked: out.keys, roads_paused: roads, changes_canceled: out.changes, unrecorded: sq.unloggedControls() - before };
}
