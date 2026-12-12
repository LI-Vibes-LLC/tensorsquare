import type { DB } from './db/db.js';
import { dropFromRoutes } from './routing.js';
import { findSecrets } from './secrets.js';
import { newId, nowIso } from './util.js';

/** chatgpt: the ChatGPT plugin. assistant: another app the owner connects (Codex, ...). agent: a bot. */
export type PrincipalKind = 'chatgpt' | 'assistant' | 'agent';

export interface Principal {
  id: string;
  kind: PrincipalKind;
  name: string;
  team: string | null;
  status: 'active' | 'disabled';
  /** Agent read/write policy as JSON (see agents.ts); null means the default. */
  policy?: string | null;
  /** The owner's own apps (ChatGPT, Codex): deny rules capping what the connection may read (JSON). */
  read_limits?: string | null;
  /** In memory only: a ChatGPT dot named through a connection is also bound by that connection's limits. */
  ceiling?: Principal;
  created_at: string;
  /** On the approval page only: the bot the owner is onboarding right now. */
  waiting?: boolean;
  /** Set when the owner removed the connection (removePrincipal). */
  removed_at?: string | null;
  /** The source its saves are filed under, fixed from its first name (a rename doesn't move them: sourceLabel). */
  source_label?: string | null;
  /**
   * A sub-bot: the primary bot it works under (its team in Agents). It has no sign-in of its own: it acts through its
   * primary's connection, naming itself (mcp/server.ts), and is always bound by its primary too (getPrincipal sets that
   * as its ceiling; agents.ts readFilter reads nothing for one without it).
   */
  parent_id?: string | null;
}

/** Every scope TensorBank understands, with the description shown on the consent page. */
export const SCOPES: Record<string, string> = {
  'work:read': 'Read pending AI work items, their source records and playbooks',
  'work:write': 'Submit results for work items (saved as unreviewed derived records)',
  'memory:read': 'Search and read your records',
  'memory:write': 'Save new memories (saved as unreviewed records you can confirm or reject)',
};

/** Scopes each principal kind may be granted. Bots read and save memories under their policy; no AI work. */
export function grantableScopes(kind: PrincipalKind): string[] {
  if (kind === 'agent') return ['memory:read', 'memory:write'];
  return Object.keys(SCOPES);
}

/**
 * The connection kind for an OAuth client. ChatGPT signs in with a metadata document on chatgpt.com;
 * Codex uses one there too, under /oauth/codex/, so it counts as a separate app, like registered clients and
 * metadata documents on any other host (Claude Code's on claude.ai).
 */
/**
 * Who a shared read is for: a connection (its policy applies), or 'owner', the owner's own admin GUI and TensorBank's
 * own reports, which see everything. Required, never defaulted, so a new caller can't read as the owner by leaving it out.
 */
export type Reader = Principal | 'owner';

/** The connection a read is limited to, or undefined for the owner. */
export function readerPrincipal(reader: Reader): Principal | undefined {
  return reader === 'owner' ? undefined : reader;
}

export function principalKindForClient(clientId: string): PrincipalKind {
  if (!clientId.startsWith('https://')) return 'assistant';
  try {
    const u = new URL(clientId);
    return u.hostname === 'chatgpt.com' && !u.pathname.startsWith('/oauth/codex/') ? 'chatgpt' : 'assistant';
  } catch {
    return 'assistant';
  }
}

/**
 * The existing connections an app may sign in as: ChatGPT as a ChatGPT connection, as one of the owner's other app
 * connections (one Codex made, say: ChatGPT's desktop app and Codex share a connection the owner keeps for both), or as
 * a bot (a ChatGPT dot such as Juno connects through a ChatGPT app of its own); any other app as an assistant
 * connection or as a bot the owner created under Agents. A connection keeps its kind whichever app signs in as it, so
 * no other app ever becomes a ChatGPT connection (which alone may do memory imports: work.ts mayDoTask).
 */
export function attachableKinds(clientKind: PrincipalKind): PrincipalKind[] {
  return clientKind === 'chatgpt' ? ['chatgpt', 'assistant', 'agent'] : ['assistant', 'agent'];
}

/** Short source label for records a connection saves, from its name: "ChatGPT" -> "chatgpt". */
export function sourceLabel(p: Principal): string {
  // Fixed when the connection is made (migration 151 for older ones): renaming it keeps its saves under one source, and
  // the Sources rules, retention rules and searches naming that source keep applying.
  return p.source_label || nameSlug(p.name) || p.kind;
}

/** A name as a source label: lowercase letters and digits, dashes between. */
export function nameSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

export const PRINCIPAL_LIMITS = { nameMax: 60 };

/** A name refused, with why as a code: callers map the code to a status, never the message's words (CQ340-3). */
export class RenameError extends Error {
  constructor(
    message: string,
    readonly code: 'invalid' | 'conflict' | 'not_found' = 'invalid',
  ) {
    super(message);
  }
}

/**
 * Renames a connection (Access): only what it is called changes. Its source label (sourceLabel) stays, so its saves
 * keep their source; its sign-ins, records and history are untouched. A ChatGPT dot is named by its name in tool calls
 * (mcp/server.ts dot), so its instructions must use the new one.
 */
export function renamePrincipal(db: DB, id: string, name: string): Principal {
  const next = name.trim();
  if (!next || next.length > PRINCIPAL_LIMITS.nameMax) throw new RenameError(`A name is 1 to ${PRINCIPAL_LIMITS.nameMax} characters.`);
  if (findSecrets(next).length) throw new RenameError('A connection name must not contain a password, key or token.');
  return db.transaction(() => {
    const p = getPrincipal(db, id);
    if (!p || p.removed_at) throw new RenameError('Connection not found.', 'not_found');
    const taken = (db.prepare('SELECT id, name FROM principals WHERE id <> ?').all(id) as { id: string; name: string }[]).some((o) => o.name.toLowerCase() === next.toLowerCase());
    if (taken) throw new RenameError(`A connection named "${next}" already exists.`, 'conflict');
    // Pinned before the name moves (one made before migration 151 always has it; this is the backstop).
    db.prepare('UPDATE principals SET source_label = COALESCE(source_label, ?), name = ?, updated_at = ? WHERE id = ?').run(sourceLabel(p), next, nowIso(), id);
    return getPrincipal(db, id)!;
  })();
}

export function getPrincipal(db: DB, id: string): Principal | undefined {
  const p = db.prepare('SELECT * FROM principals WHERE id = ?').get(id) as Principal | undefined;
  // A sub-bot always carries its primary bot as its ceiling, however it is loaded.
  if (p?.parent_id) {
    const parent = db.prepare('SELECT * FROM principals WHERE id = ?').get(p.parent_id) as Principal | undefined;
    return parent ? { ...p, ceiling: parent } : { ...p, status: 'disabled' };
  }
  return p;
}

/** A primary bot's sub-bots in use (each with the primary as its ceiling), oldest first. */
export function listSubBots(db: DB, parentId: string): Principal[] {
  return (db.prepare('SELECT id FROM principals WHERE parent_id = ? AND removed_at IS NULL ORDER BY created_at').all(parentId) as { id: string }[]).map((r) => getPrincipal(db, r.id)!);
}

export const SUB_BOT_LIMITS = { perParent: 20 };

/**
 * Adds a sub-bot under a primary bot (Agents → Add sub-bot): no sign-in of its own, so nothing to authorize. It starts
 * with its primary's policy and team (the team can differ), and can never read or save beyond its primary (the
 * ceiling). Returns it.
 */
export function createSubBot(db: DB, parentId: string, input: { name: string; team?: string | null }): Principal {
  const name = input.name.trim();
  if (!name || name.length > PRINCIPAL_LIMITS.nameMax) throw new RenameError(`A name is 1 to ${PRINCIPAL_LIMITS.nameMax} characters.`);
  if (findSecrets(`${name}\n${input.team ?? ''}`).length) throw new RenameError('A name or team must not contain a password, key or token.');
  return db.transaction(() => {
    const parent = getPrincipal(db, parentId);
    if (!parent || parent.removed_at || parent.kind !== 'agent') throw new RenameError('Sub-bots go under one of your bots.');
    if (parent.parent_id) throw new RenameError('A sub-bot goes under a primary bot, not under another sub-bot.');
    if ((db.prepare('SELECT COUNT(*) AS n FROM principals WHERE parent_id = ? AND removed_at IS NULL').get(parentId) as { n: number }).n >= SUB_BOT_LIMITS.perParent) {
      throw new RenameError(`A bot has at most ${SUB_BOT_LIMITS.perParent} sub-bots.`);
    }
    if ((db.prepare('SELECT name FROM principals').all() as { name: string }[]).some((o) => o.name.toLowerCase() === name.toLowerCase())) throw new RenameError(`A connection named "${name}" already exists.`, 'conflict');
    const team = input.team === undefined ? parent.team : input.team?.trim() || null;
    const id = newId('prn');
    const now = nowIso();
    db.prepare('INSERT INTO principals (id, kind, name, team, status, policy, created_at, updated_at, source_label, parent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      id,
      'agent',
      name,
      team,
      'active',
      parent.policy ?? null,
      now,
      now,
      nameSlug(name) || null,
      parentId,
    );
    return getPrincipal(db, id)!;
  })();
}

/** Connections in use (removed ones are left out: they exist only so their saved records keep a name). */
export function listPrincipals(db: DB): Principal[] {
  return db.prepare('SELECT * FROM principals WHERE removed_at IS NULL ORDER BY created_at').all() as Principal[];
}

/** Every connection, removed ones included: for showing who did what in history. */
export function listAllPrincipals(db: DB): Principal[] {
  return db.prepare('SELECT * FROM principals ORDER BY created_at').all() as Principal[];
}

/**
 * Removes a connection (a bot) the owner no longer wants: its sign-ins are revoked and its pending
 * codes deleted, and it is disabled, renamed out of the way ("Name (removed …)") and left out of
 * every list. The row stays because records it saved still refer to it; they are kept.
 */
export function removePrincipal(db: DB, id: string, out?: { revoked: number }): boolean {
  // Immediate: the write lock is taken before the first read, so no other writer can make it fail half-way (design-7).
  return db.transaction(() => {
    const p = getPrincipal(db, id);
    if (!p || p.removed_at) return false;
    const revoked = db.prepare('UPDATE oauth_tokens SET revoked_at = unixepoch() WHERE principal_id = ? AND revoked_at IS NULL').run(id).changes;
    if (out) out.revoked += revoked;
    db.prepare('DELETE FROM oauth_codes WHERE principal_id = ?').run(id);
    db.prepare("UPDATE principals SET status = 'disabled', removed_at = ?, name = ?, updated_at = ? WHERE id = ?").run(nowIso(), `${p.name} (removed ${id.slice(-6)})`, nowIso(), id);
    // Work routed to it alone would wait for it for ever: it leaves every route.
    dropFromRoutes(db, id);
    endHolds(db, id);
    return true;
  }).immediate();
}

/**
 * A connection disabled or removed: every item it holds (work.ts WORK_LEASE) is free again at once, so enabling it later
 * never brings an old hold back.
 */
function endHolds(db: DB, id: string): void {
  db.prepare('UPDATE work_items SET lease_by = NULL, lease_until = NULL WHERE lease_by = ?').run(id);
}

export function createPrincipal(db: DB, p: { kind: PrincipalKind; name: string; team?: string | null }): Principal {
  // Names are copied into revision notes, audit entries and pages; callers check first, this is the backstop.
  if (findSecrets(`${p.name}\n${p.team ?? ''}`).length) throw new Error('Connection names must not contain credentials');
  const id = newId('prn');
  const now = nowIso();
  db.prepare('INSERT INTO principals (id, kind, name, team, status, created_at, updated_at, source_label) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    p.kind,
    p.name,
    p.team ?? null,
    'active',
    now,
    now,
    nameSlug(p.name) || null,
  );
  return getPrincipal(db, id)!;
}

export function setPrincipalPolicy(db: DB, id: string, team: string | null, policy: string | null): boolean {
  if (findSecrets(`${team ?? ''}\n${policy ?? ''}`).length) throw new Error('Team names and policy rules must not contain credentials');
  return db.prepare('UPDATE principals SET team = ?, policy = ?, updated_at = ? WHERE id = ?').run(team, policy, nowIso(), id).changes > 0;
}

/** `out.revoked`: how many sign-ins this disable revoked, counted in its own transaction (verify-7). */
export function setPrincipalStatus(db: DB, id: string, status: 'active' | 'disabled', out?: { revoked: number }): boolean {
  // A removed connection can't be enabled again.
  // One immediate transaction (design-6, rc2-13): disabling commits the status, the end of its holds, its revoked tokens
  // and its unused sign-in codes together, so a re-enable can never revive an old credential. Admin and CLI both use it.
  return db.transaction(() => {
    const was = (db.prepare('SELECT status FROM principals WHERE id = ?').get(id) as { status: string } | undefined)?.status;
    const changed = db.prepare('UPDATE principals SET status = ?, updated_at = ? WHERE id = ? AND removed_at IS NULL').run(status, nowIso(), id).changes > 0;
    if (changed && status === 'disabled') {
      db.prepare('DELETE FROM oauth_codes WHERE principal_id = ?').run(id);
      const revoked = db.prepare('UPDATE oauth_tokens SET revoked_at = unixepoch() WHERE principal_id = ? AND revoked_at IS NULL').run(id).changes;
      if (out) out.revoked = revoked;
    }
    // Only an actual disable ends its holds; saving the same status, or enabling, changes nothing held.
    if (changed && was === 'active' && status === 'disabled') endHolds(db, id);
    return changed;
  }).immediate();
}

/** Sets the deny rules capping what one of the owner's apps may read (null: no limits). */
export function setReadLimits(db: DB, id: string, limits: string | null): void {
  db.prepare('UPDATE principals SET read_limits = ? WHERE id = ?').run(limits, id);
}

/**
 * A connection as it is now (its policy and limits re-read), keeping the ceiling a ChatGPT dot named
 * through a connection carries (also re-read): reads go through this, never a bare re-read.
 */
export function currentPrincipal(db: DB, p: Principal): Principal {
  const fresh = getPrincipal(db, p.id) ?? p;
  // getPrincipal gives a sub-bot its primary as ceiling; a ceiling the caller named (a dot's connection) is re-read too.
  return p.ceiling ? { ...fresh, ceiling: currentPrincipal(db, p.ceiling) } : fresh;
}
