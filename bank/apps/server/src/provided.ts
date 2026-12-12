import { agentPolicy, connectionLimits } from './agents.js';
import type { DB } from './db/db.js';
import { getPrincipal, setPrincipalPolicy, setReadLimits, type Principal } from './principals.js';
import { redactSecrets } from './secrets.js';
import { newId, nowIso } from './util.js';

// What each app or bot was given (Access → What was provided): every search, fetch and context pack, with the records
// it returned, in order. It says what was provided, not what influenced an answer: TensorBank can't see what a model
// did with what it read. Kept for PROVIDED_LIMITS.keepDays; a deleted record leaves the calls it was in (deletion.ts).

export const PROVIDED_LIMITS = { keepDays: 90, idsPerCall: 60, askMax: 200 };

export type ProvidedTool = 'search' | 'fetch' | 'context' | 'work';

/** Notes one call and the records it returned. A call that returned nothing is not kept. */
export function noteProvided(db: DB, p: { principal: Pick<Principal, 'id'>; via?: string | null | undefined; tool: ProvidedTool; ask?: string | null | undefined; ids: string[] }): void {
  const ids = [...new Set(p.ids)].slice(0, PROVIDED_LIMITS.idsPerCall);
  if (!ids.length) return;
  const id = newId('pvd');
  db.transaction(() => {
    db.prepare('INSERT INTO provided_calls (id, at, principal_id, via, tool, ask, items) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      id,
      nowIso(),
      p.principal.id,
      p.via ?? null,
      p.tool,
      // As the audit log keeps it: redacted first, then shortened.
      p.ask ? redactSecrets(p.ask).text.slice(0, PROVIDED_LIMITS.askMax) : null,
      ids.length,
    );
    const add = db.prepare('INSERT OR IGNORE INTO provided_items (call_id, record_id, rank) VALUES (?, ?, ?)');
    ids.forEach((r, i) => add.run(id, r, i + 1));
  })();
}

/** Calls older than the keeping period go (hourly). */
export function pruneProvided(db: DB, nowMs = Date.now()): number {
  return db.prepare('DELETE FROM provided_calls WHERE at < ?').run(new Date(nowMs - PROVIDED_LIMITS.keepDays * 86400_000).toISOString()).changes;
}

export class ProvidedError extends Error {}

/**
 * Stops sharing one record with one app or bot: a deny rule for that record, in the bot's policy or the app's limits
 * (Agents and Connections show it, and it can be removed there). Returns where it went.
 */
export function stopSharing(db: DB, principalId: string, recordId: string): { where: 'policy' | 'limits'; rules: number } {
  const p = getPrincipal(db, principalId);
  if (!p || p.removed_at) throw new ProvidedError('No such connection.');
  if (!/^rec_[0-9a-z]{26}$/.test(recordId)) throw new ProvidedError('Not a record id.');
  const rule = { field: 'record' as const, value: recordId };
  if (p.kind === 'agent') {
    const policy = agentPolicy(p);
    if (!policy.read.deny.some((r) => r.field === 'record' && r.value === recordId)) {
      if (policy.read.deny.length >= 50) throw new ProvidedError('This bot already has 50 deny rules; remove some under Agents first.');
      policy.read.deny.push(rule);
    }
    setPrincipalPolicy(db, p.id, p.team ?? null, JSON.stringify(policy));
    return { where: 'policy', rules: policy.read.deny.length };
  }
  const limits = connectionLimits(p);
  if (limits === null) throw new ProvidedError('This connection’s limits could not be read; set them again under Connections.');
  if (!limits.some((r) => r.field === 'record' && r.value === recordId)) {
    if (limits.length >= 50) throw new ProvidedError('This connection already has 50 limits; remove some under Connections first.');
    limits.push(rule);
  }
  setReadLimits(db, p.id, JSON.stringify(limits));
  return { where: 'limits', rules: limits.length };
}
