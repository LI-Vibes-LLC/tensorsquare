import { audit } from './audit.js';
import type { DB } from './db/db.js';
import { seal } from './google/seal.js';
import { listPlaybookTasks } from './playbooks.js';
import { currentPrincipal, getPrincipal } from './principals.js';
import { checkOutboundUrl, defaultPoster, posterFromFetch } from './safefetch.js';
import { findSecrets } from './secrets.js';
import { newId, nowIso } from './util.js';
import { pendingCount } from './work.js';
import { aiPaused } from './settings.js';
import { deliverWake, HANDOFF_EVENT, newWake, prepareDelivery, sendPrepared, TRIGGER_AAD_SECRET, TRIGGER_AAD_URL, type WakeOutcome, type WakeReason } from './wake.js';

// Work triggers: a webhook TensorBank calls when work waits for a connection, so a worker that runs
// on request (a T3 Code scheduled task with a webhook trigger, or anything similar) starts only when
// there is something to do. Checked every 5 minutes; a trigger fires when its connection may take
// pending work now (routing and limits counted) and it hasn't fired within its cooldown.
//
// The request carries counts only, never record content:
//   POST <url>  {"event":"tensorbank.work_pending","connection":"Claude Code","pending":3,"by_task":{"digest":3},"at":"…"}
// With a signing secret, it is signed as GitHub signs webhooks: X-Hub-Signature-256: sha256=<HMAC-SHA256 of the body>.
// The URL (which often is itself the credential, its host included) and the secret are sealed and never shown
// again; the trigger is shown and logged by its name. Calls go through the webhook wake route (wake.ts): each is in the
// delivery log, a failed one is tried again, and an address on a private network is never called (save a tailnet
// machine the server's configuration lists, for a webhook: safefetch.ts).
//
// A trigger may instead fire when something is handed to its connection (fires_on 'handoffs': handoffs.ts), each open
// handoff once, from a checkpoint:
//   POST <url>  {"event":"tensorbank.handoff_ready","connection":"Claude Code","handoffs":[{"handoff_id":"hnd_…","from":"ChatGPT"}],"at":"…"}
// A wake whose handoffs were all taken or closed before it went is not sent (wake.ts).

const AAD_URL = TRIGGER_AAD_URL;
const AAD_SECRET = TRIGGER_AAD_SECRET;

export const TRIGGER_LIMITS = { max: 10, cooldownMin: 5, cooldownMax: 1440, nameMax: 60, handoffsPerWake: 20 };

export class TriggerError extends Error {}

interface Row {
  id: string;
  name: string;
  url_sealed: string;
  url_host: string;
  secret_sealed: string | null;
  principal_id: string;
  cooldown_minutes: number;
  enabled: number;
  last_fired_at: string | null;
  last_status: string | null;
  last_error: string | null;
  created_at: string;
  kind: TriggerKind;
  signing: Signing;
  config: string;
  verified_at: string | null;
  fires_on: FiresOn;
  handoff_since: string | null;
  handoff_since_rid: number | null;
}

/** When a trigger fires: work waits for its connection, or something was handed to it. */
export type FiresOn = 'work' | 'handoffs';

/** What a trigger wakes: a webhook (signed one of several ways), a ChatGPT workspace agent, a Claude Code routine. */
export type TriggerKind = 'webhook' | 'workspace-agent' | 'claude-routine';
export type Signing = 'github' | 'standard' | 'hermes' | 'none';

export const TRIGGER_KINDS: Record<TriggerKind, { label: string; note: string }> = {
  webhook: { label: 'Webhook', note: 'An https address that starts an agent (a T3 Code scheduled task, Hermes Agent, anything similar).' },
  'workspace-agent': { label: 'ChatGPT workspace agent', note: 'A workspace agent’s API trigger (ChatGPT Business and Enterprise): its agtch_ trigger id and a Workspace Agents access token.' },
  'claude-routine': { label: 'Claude Code routine', note: 'A Claude Code cloud scheduled task with an API trigger: its trig_ id and that trigger’s token.' },
};

export interface TriggerView {
  id: string;
  name: string;
  kind: TriggerKind;
  fires_on: FiresOn;
  signing: Signing;
  signed: boolean;
  principal_id: string;
  connection: string | null;
  cooldown_minutes: number;
  enabled: boolean;
  last_fired_at: string | null;
  last_status: string | null;
  last_error: string | null;
  /** live-verified once its receiver answered 2xx (a test or a wake), else contract-tested. */
  qualification: 'live-verified' | 'contract-tested';
  verified_at: string | null;
  conversation_key: string | null;
}

function view(db: DB, r: Row): TriggerView {
  const p = getPrincipal(db, r.principal_id);
  const config = JSON.parse(r.config || '{}') as { conversation_key?: string };
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    fires_on: r.fires_on,
    signing: r.signing,
    signed: !!r.secret_sealed,
    principal_id: r.principal_id,
    connection: p && !p.removed_at ? p.name : null,
    cooldown_minutes: r.cooldown_minutes,
    enabled: r.enabled === 1,
    last_fired_at: r.last_fired_at,
    last_status: r.last_status,
    last_error: r.last_error,
    qualification: r.verified_at ? 'live-verified' : 'contract-tested',
    verified_at: r.verified_at,
    conversation_key: config.conversation_key ?? null,
  };
}

export function listTriggers(db: DB): TriggerView[] {
  return (db.prepare('SELECT * FROM work_triggers ORDER BY created_at').all() as Row[]).map((r) => view(db, r));
}

/**
 * An https URL TensorBank may call (no credentials in its user part, not on a private network, save a listed tailnet
 * machine: safefetch.ts).
 */
export function parseTriggerUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new TriggerError('That is not a URL.');
  }
  if (u.protocol !== 'https:') throw new TriggerError('The webhook URL must start with https://.');
  if (u.username || u.password) throw new TriggerError('Put no user name or password in the URL; use the signing secret.');
  if (raw.length > 2000) throw new TriggerError('That URL is too long.');
  try {
    checkOutboundUrl(u.toString(), { tailnet: true });
  } catch (err) {
    throw new TriggerError(err instanceof Error ? err.message : String(err));
  }
  return u;
}

function checkFields(db: DB, f: { name?: string | undefined; principal_id?: string | undefined; cooldown_minutes?: number | undefined }): void {
  if (f.name !== undefined) {
    if (!f.name.trim() || f.name.length > TRIGGER_LIMITS.nameMax) throw new TriggerError(`Give it a name of up to ${TRIGGER_LIMITS.nameMax} characters.`);
    if (findSecrets(f.name).length) throw new TriggerError('Names must not contain credentials.');
  }
  if (f.principal_id !== undefined) {
    const p = getPrincipal(db, f.principal_id);
    if (!p || p.removed_at || p.kind === 'agent') throw new TriggerError('Choose one of your app connections (bots do no AI work).');
  }
  if (f.cooldown_minutes !== undefined) {
    const c = f.cooldown_minutes;
    if (!Number.isInteger(c) || c < TRIGGER_LIMITS.cooldownMin || c > TRIGGER_LIMITS.cooldownMax) throw new TriggerError(`The wait between calls is ${TRIGGER_LIMITS.cooldownMin} minutes to a day.`);
  }
}

export interface TriggerInput {
  name: string;
  kind?: TriggerKind | undefined;
  /** When it fires (work, by default); set when it is made. */
  fires_on?: FiresOn | undefined;
  principal_id: string;
  cooldown_minutes?: number | undefined;
  /** webhook: the address and how it is signed. */
  url?: string | undefined;
  signing?: Signing | undefined;
  /** webhook: the signing secret; the API kinds: the access token. */
  secret?: string | undefined;
  /** workspace-agent: the agtch_ trigger id; claude-routine: the trig_ id. */
  trigger_id?: string | undefined;
  /** workspace-agent: continues one conversation (optional). */
  conversation_key?: string | undefined;
}

const ID_RE = /^[A-Za-z0-9_-]{1,120}$/;

/** The address, secret and settings a new trigger is kept with, by kind. */
function targetOf(t: TriggerInput): { url: URL; secret: string | null; signing: Signing; config: Record<string, string> } {
  const kind = t.kind ?? 'webhook';
  const secret = t.secret ? t.secret : null;
  if (kind === 'webhook') {
    const signing: Signing = t.signing ?? (secret ? 'github' : 'none');
    if (!['github', 'standard', 'hermes', 'none'].includes(signing)) throw new TriggerError('Unknown signing style.');
    if (signing === 'none' && secret) throw new TriggerError('Choose how the webhook is signed, or leave the secret out.');
    if (signing !== 'none' && !secret) throw new TriggerError('That signing style needs a secret.');
    if (signing === 'standard') {
      const ok = !!secret && /^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret) && Buffer.from(secret.slice(6), 'base64').length >= 24 && Buffer.from(secret.slice(6), 'base64').length <= 64;
      if (!ok) throw new TriggerError('A Standard Webhooks secret is whsec_ followed by base64 of 24 to 64 bytes.');
    } else if (secret && (secret.length < 16 || secret.length > 200)) throw new TriggerError('The signing secret is 16 to 200 characters.');
    return { url: parseTriggerUrl(t.url ?? ''), secret, signing, config: {} };
  }
  if (!secret || secret.length < 8 || secret.length > 500) throw new TriggerError('Paste the access token (it is stored sealed and not shown again).');
  const id = (t.trigger_id ?? '').trim();
  if (kind === 'workspace-agent') {
    if (!/^agtch_/.test(id) || !ID_RE.test(id)) throw new TriggerError('The workspace agent trigger id starts with agtch_.');
    const ck = t.conversation_key?.trim();
    if (ck !== undefined && ck !== '' && (ck.length > 200 || findSecrets(ck).length)) throw new TriggerError('The conversation key is a short name, without credentials.');
    return { url: new URL(`https://api.chatgpt.com/v1/workspace_agents/${id}/trigger`), secret, signing: 'none', config: ck ? { conversation_key: ck } : {} };
  }
  if (kind === 'claude-routine') {
    if (!/^trig_/.test(id) || !ID_RE.test(id)) throw new TriggerError('The Claude Code routine id starts with trig_.');
    return { url: new URL(`https://api.anthropic.com/v1/claude_code/routines/${id}/fire`), secret, signing: 'none', config: {} };
  }
  throw new TriggerError('Unknown kind of trigger.');
}

export function createTrigger(db: DB, key: Buffer, t: TriggerInput): TriggerView {
  const target = targetOf(t);
  checkFields(db, t);
  const firesOn = t.fires_on ?? 'work';
  if (firesOn !== 'work' && firesOn !== 'handoffs') throw new TriggerError('A trigger fires when work waits or when something is handed over.');
  if ((db.prepare('SELECT COUNT(*) AS n FROM work_triggers').get() as { n: number }).n >= TRIGGER_LIMITS.max) throw new TriggerError(`At most ${TRIGGER_LIMITS.max} triggers.`);
  const id = newId('trg');
  db.prepare(
    'INSERT INTO work_triggers (id, name, url_sealed, url_host, secret_sealed, principal_id, cooldown_minutes, kind, signing, config, created_at, fires_on) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    id,
    t.name.trim(),
    seal(target.url.toString(), key, AAD_URL),
    '',
    target.secret ? seal(target.secret, key, AAD_SECRET) : null,
    t.principal_id,
    t.cooldown_minutes ?? (firesOn === 'handoffs' ? TRIGGER_LIMITS.cooldownMin : 30),
    t.kind ?? 'webhook',
    target.signing,
    JSON.stringify(target.config),
    nowIso(),
    firesOn,
  );
  return view(db, db.prepare('SELECT * FROM work_triggers WHERE id = ?').get(id) as Row);
}

export function updateTrigger(db: DB, id: string, patch: { name?: string | undefined; principal_id?: string | undefined; cooldown_minutes?: number | undefined; enabled?: boolean | undefined }): TriggerView | null {
  const r = db.prepare('SELECT * FROM work_triggers WHERE id = ?').get(id) as Row | undefined;
  if (!r) return null;
  checkFields(db, patch);
  // A webhook a wake schedule uses stays with its connection (QC383-3): moving it would send that connection's wakes
  // (its name and work counts) to another's receiver.
  if (patch.principal_id !== undefined && patch.principal_id !== r.principal_id) {
    const using = db.prepare("SELECT name FROM schedules WHERE kind = 'wake' AND json_extract(route, '$.kind') = 'webhook' AND json_extract(route, '$.ref') = ? LIMIT 1").get(id) as { name: string } | undefined;
    if (using) throw new TriggerError(`The schedule "${using.name}" wakes through this webhook; change or remove it first.`);
  }
  // Given to another connection, a handoff trigger starts that one's handoffs afresh: the checkpoint was the earlier
  // connection's (QC404-4).
  const moved = patch.principal_id !== undefined && patch.principal_id !== r.principal_id;
  db.prepare(
    'UPDATE work_triggers SET name = ?, principal_id = ?, cooldown_minutes = ?, enabled = ?, handoff_since = CASE WHEN ? THEN NULL ELSE handoff_since END, handoff_since_rid = CASE WHEN ? THEN NULL ELSE handoff_since_rid END WHERE id = ?',
  ).run(patch.name?.trim() ?? r.name, patch.principal_id ?? r.principal_id, patch.cooldown_minutes ?? r.cooldown_minutes, patch.enabled === undefined ? r.enabled : patch.enabled ? 1 : 0, moved ? 1 : 0, moved ? 1 : 0, id);
  return view(db, db.prepare('SELECT * FROM work_triggers WHERE id = ?').get(id) as Row);
}

export function deleteTrigger(db: DB, id: string): boolean {
  return db.prepare('DELETE FROM work_triggers WHERE id = ?').run(id).changes > 0;
}

/**
 * What a connection may take now, by task (as `work:pending` reports it): the one snapshot every wake is built from
 * (work triggers, wake schedules), so who may be woken and what a wake says stay the same everywhere (CQ383-3).
 */
export function pendingFor(db: DB, playbooksDir: string, principalId: string): { pending: number; by_task: Record<string, number>; name: string } | null {
  const stored = getPrincipal(db, principalId);
  if (!stored || stored.removed_at) return null;
  const who = currentPrincipal(db, stored);
  if (who.status !== 'active') return null;
  const counts = listPlaybookTasks(playbooksDir)
    .map((t) => [t, pendingCount(db, t, who)] as const)
    .filter(([, n]) => n > 0);
  return { pending: counts.reduce((a, [, n]) => a + n, 0), by_task: Object.fromEntries(counts), name: who.name };
}

/** Records what a trigger's latest call came to, as its row shows it (after a retry too: scheduler.ts). */
export function noteTriggerOutcome(db: DB, id: string, out: WakeOutcome, atMs = Date.now()): void {
  const at = new Date(atMs).toISOString();
  // Answered 2xx by its own receiver (a test or a real wake): live-verified from then on.
  db.prepare('UPDATE work_triggers SET last_fired_at = ?, last_status = ?, last_error = ?, verified_at = CASE WHEN ? THEN ? ELSE verified_at END WHERE id = ?').run(at, out.status, out.error, out.outcome === 'delivered' ? 1 : 0, at, id);
}

/** Wakes the trigger's connection through the webhook route (wake.ts). The error text never holds the URL or its host. */
async function call(
  db: DB,
  key: Buffer,
  r: Row,
  reason: WakeReason,
  p: { pending: number; by_task: Record<string, number>; name: string | null },
  fetchImpl: typeof fetch | undefined,
  nowMs: number,
): Promise<{ ok: boolean; status: string }> {
  const wake = newWake({ principal_id: r.principal_id, connection: p.name ?? '', reason, schedule_id: null, run_id: null, pending: p.pending, by_task: p.by_task, at: new Date(nowMs).toISOString() });
  const out = await deliverWake(db, wake, { route: 'webhook', ref: r.id }, { sealKey: () => key, poster: fetchImpl ? posterFromFetch(fetchImpl) : defaultPoster, nowMs });
  noteTriggerOutcome(db, r.id, out, nowMs);
  return { ok: out.outcome === 'delivered', status: out.status };
}

/**
 * The open handoffs to a trigger's connection it hasn't woken for (after its checkpoint), oldest first, with who they
 * came from: pointers only.
 */
function handoffsWaiting(db: DB, r: Row): { handoffs: { handoff_id: string; from: string }[]; since: string; rid: number } | null {
  const rows = db
    .prepare(
      `SELECT id, from_principal_id, created_at, rowid AS rid FROM handoffs WHERE to_principal_id = ? AND status = 'open'
         AND (? IS NULL OR created_at > ? OR (created_at = ? AND rowid > ?)) ORDER BY created_at, rowid LIMIT ?`,
    )
    .all(r.principal_id, r.handoff_since, r.handoff_since, r.handoff_since, r.handoff_since_rid ?? 0, TRIGGER_LIMITS.handoffsPerWake) as { id: string; from_principal_id: string | null; created_at: string; rid: number }[];
  if (!rows.length) return null;
  const from = (pid: string | null) => (pid ? (getPrincipal(db, pid)?.name ?? 'a removed connection') : 'the owner');
  const last = rows.at(-1)!;
  return { handoffs: rows.map((h) => ({ handoff_id: h.id, from: from(h.from_principal_id) })), since: last.created_at, rid: last.rid };
}

/** Fires each enabled trigger whose connection has work (or a handoff, for one that fires on them) and whose cooldown has passed. */
let checking = false;

export async function checkTriggers(db: DB, opts: { sealKey: () => Buffer; playbooksDir: string; fetchImpl?: typeof fetch; nowMs?: number }): Promise<number> {
  // One check at a time (the scheduled ones can overlap while webhooks are slow to answer).
  if (checking || aiPaused(db)) return 0; // AI work paused: no worker is woken
  checking = true;
  let fired = 0;
  try {
    for (const { id } of db.prepare('SELECT id FROM work_triggers WHERE enabled = 1').all() as { id: string }[]) {
      const now = opts.nowMs ?? Date.now();
      // Read again and claimed just before each call, in one transaction: one removed, turned off or fired since the
      // scan began isn't called, and the claim (its cooldown) stands whatever the call's outcome. The wake's first
      // attempt is recorded in the same transaction (prepareDelivery), so a handoff checkpoint never moves past a wake
      // that a stop before sending would lose: once committed, it is sent now or found again by the retries (QC404-1).
      const target = { route: 'webhook', ref: id };
      const claimed = db
        .transaction(() => {
          const r = db.prepare('SELECT * FROM work_triggers WHERE id = ? AND enabled = 1').get(id) as Row | undefined;
          if (!r) return null;
          if (r.last_fired_at && now - Date.parse(r.last_fired_at) < r.cooldown_minutes * 60_000) return null;
          const at = new Date(now).toISOString();
          if (r.fires_on === 'handoffs') {
            // Each open handoff once: the checkpoint moves past the ones this wake names, with its claim.
            const stored = getPrincipal(db, r.principal_id);
            const who = stored && !stored.removed_at ? currentPrincipal(db, stored) : null;
            if (!who || who.status !== 'active') return null;
            const h = handoffsWaiting(db, r);
            if (!h) return null;
            db.prepare('UPDATE work_triggers SET last_fired_at = ?, handoff_since = ?, handoff_since_rid = ? WHERE id = ?').run(at, h.since, h.rid, id);
            const wake = newWake({ principal_id: r.principal_id, connection: who.name, reason: 'event', schedule_id: null, run_id: null, pending: 0, by_task: {}, at, event: { name: HANDOFF_EVENT, data: { handoffs: h.handoffs } } });
            return { r, wake, prepared: prepareDelivery(db, wake, target, now), detail: { handoffs: h.handoffs.length } };
          }
          const p = pendingFor(db, opts.playbooksDir, r.principal_id);
          if (!p || p.pending === 0) return null;
          db.prepare('UPDATE work_triggers SET last_fired_at = ? WHERE id = ?').run(at, id);
          const wake = newWake({ principal_id: r.principal_id, connection: p.name, reason: 'work-pending', schedule_id: null, run_id: null, pending: p.pending, by_task: p.by_task, at });
          return { r, wake, prepared: prepareDelivery(db, wake, target, now), detail: { pending: p.pending } };
        })
        .immediate();
      if (!claimed) continue;
      const { r, wake, prepared, detail } = claimed;
      const key = opts.sealKey();
      const out = prepared.id ? await sendPrepared(db, prepared.id, wake, target, { sealKey: () => key, poster: opts.fetchImpl ? posterFromFetch(opts.fetchImpl) : defaultPoster, nowMs: now }) : prepared.out!;
      noteTriggerOutcome(db, r.id, out, now);
      audit(db, { actor: 'system', action: 'trigger.fire', target: r.id, outcome: out.outcome === 'delivered' ? 'ok' : 'error', detail: { status: out.status, ...detail } });
      fired++;
    }
  } finally {
    checking = false;
  }
  return fired;
}

/** Sends a test event now (counts as a call for the cooldown). */
export async function testTrigger(db: DB, id: string, opts: { sealKey: () => Buffer; playbooksDir: string; fetchImpl?: typeof fetch }): Promise<{ ok: boolean; status: string } | null> {
  const r = db.prepare('SELECT * FROM work_triggers WHERE id = ?').get(id) as Row | undefined;
  if (!r) return null;
  const p = pendingFor(db, opts.playbooksDir, r.principal_id);
  return call(db, opts.sealKey(), r, 'test', { pending: p?.pending ?? 0, by_task: p?.by_task ?? {}, name: p?.name ?? null }, opts.fetchImpl, Date.now());
}
