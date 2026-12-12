import fs from 'node:fs';
import path from 'node:path';
import { createHash, hkdfSync, randomUUID } from 'node:crypto';
import { getSetting, setSetting } from '../db.js';
import { sealerFromKey, type Sealer } from '../sealed.js';
import { loadVaultKey } from '../vault/vault.js';
import type { Square } from '../square.js';

// The ChatGPT plan's token store (OS-12, OS-13, OS-14). Tokens live only in <secretsDir>/plan/, sealed
// under a key derived from the vault master key (never seal.key, which sits beside them in every backup), written
// atomically, never in square.db or history. Only the worker opens tokens.v1; the server writes the sealed hand-off
// (incoming.v1) at a callback or an import, and never reads tokens.

export type RouteId = 'official' | 'codex';

export interface TokenSet {
  route: RouteId;
  access_token: string;
  refresh_token: string;
  id_token: string | null;
  /** When the access token stops working (ms). */
  expires_at_ms: number;
  /** Not before this (ms), when OpenAI asks the refresher to wait (earliest_refresh_at). */
  earliest_refresh_ms: number | null;
  scopes: string[];
  /** The issued client id (official route: oaiapp_…); the Codex tool's public id on route 2. */
  client_id: string;
  /** From the ID token: the account's label (email) and the ChatGPT account id and residency (route 2's headers). */
  account_label: string | null;
  account_id: string | null;
  residency: string | null;
  /** The verified ID token's subject (official route): a refresh naming another account stops (QC-b2-6). */
  account_sub?: string | null;
  /**
   * An imported sign-in (QC-b2-6): the attempt whose account the owner must confirm on the card before any work runs.
   * Null once confirmed, and for every other sign-in.
   */
  confirm_attempt?: string | null;
}

const keys = new WeakMap<Square, Sealer>();

/** The plan's sealer: HKDF-SHA256 over the vault key (loaded, never created here beyond what loadVaultKey does). */
export function planSealer(sq: Square): Sealer {
  let s = keys.get(sq);
  if (!s) {
    const vault = loadVaultKey(sq.config.secretsDir, sq.db);
    const key = Buffer.from(hkdfSync('sha256', vault, Buffer.alloc(0), Buffer.from('tensorsquare plan tokens v1'), 32));
    s = sealerFromKey(key);
    keys.set(sq, s);
  }
  return s;
}

export function planDir(sq: Square): string {
  const dir = path.join(sq.config.secretsDir, 'plan');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return dir;
}

/** Written whole or not at all: a temp file (0600), flushed, renamed over the old one, the folder flushed. */
export function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  const dfd = fs.openSync(path.dirname(file), 'r');
  try {
    fs.fsyncSync(dfd);
  } finally {
    fs.closeSync(dfd);
  }
}

export function removeDurable(file: string): void {
  if (!fs.existsSync(file)) return;
  fs.rmSync(file, { force: true });
  const dfd = fs.openSync(path.dirname(file), 'r');
  try {
    fs.fsyncSync(dfd);
  } finally {
    fs.closeSync(dfd);
  }
}

/**
 * What the server hands the worker: an official code to exchange, or an imported credential (only its refresh token and
 * client id are used: the rest comes from OpenAI, QC-b2-6). Sealed, one file per attempt (QC-b2-34): a second hand-off
 * never overwrites the first, and each is kept until its attempt ends.
 */
export type Incoming =
  | { kind: 'code'; attempt: string; code: string; verifier: string; client_id: string; nonce: string; redirect_uri: string }
  | { kind: 'import'; attempt: string; tokens: { refresh_token: string; client_id: string } };

const ATTEMPT_ID = /^pla_[0-9a-z]{26}$/;
const incomingFile = (sq: Square, attempt: string) => {
  if (!ATTEMPT_ID.test(attempt)) throw new Error('not an attempt id');
  return path.join(planDir(sq), `incoming-${attempt}.v1`);
};

/** Staged for its attempt; refused if that attempt already has one (an attempt takes one hand-off). */
export function saveIncoming(sq: Square, inc: Incoming): void {
  const file = incomingFile(sq, inc.attempt);
  if (fs.existsSync(file)) throw new Error('this attempt already has its hand-off');
  writeAtomic(file, planSealer(sq).seal(JSON.stringify(inc), `plan:incoming:${inc.attempt}`));
}

/** An attempt's hand-off, read (worker, under the token lock); it stays until dropIncoming. */
export function readIncoming(sq: Square, attempt: string): Incoming | null {
  const file = incomingFile(sq, attempt);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(planSealer(sq).open(fs.readFileSync(file, 'utf8'), `plan:incoming:${attempt}`)) as Incoming;
}

export function dropIncoming(sq: Square, attempt: string): void {
  removeDurable(incomingFile(sq, attempt));
}

/** Every staged hand-off and device grant removed (sign-out, a route change, a restore). */
export function dropAllIncoming(sq: Square): void {
  for (const f of fs.readdirSync(planDir(sq))) if (/^(incoming|device)-pla_[0-9a-z]{26}\.v1$/.test(f)) removeDurable(path.join(planDir(sq), f));
}

/**
 * A Codex device sign-in under way (QC-b2-rc-36, rc-20): the redeemable grant and when it may next be polled, sealed in
 * the plan folder (never carried in a backup), not in square.db. Removed when its attempt ends.
 */
export interface DeviceGrant {
  device_auth_id: string;
  user_code: string;
  interval_ms: number;
  verify_url: string;
  next_poll_ms: number;
}
const deviceFile = (sq: Square, attempt: string) => {
  if (!ATTEMPT_ID.test(attempt)) throw new Error('not an attempt id');
  return path.join(planDir(sq), `device-${attempt}.v1`);
};
export function saveDevice(sq: Square, attempt: string, d: DeviceGrant): void {
  writeAtomic(deviceFile(sq, attempt), planSealer(sq).seal(JSON.stringify(d), `plan:device:${attempt}`));
}
export function readDevice(sq: Square, attempt: string): DeviceGrant | null {
  const file = deviceFile(sq, attempt);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(planSealer(sq).open(fs.readFileSync(file, 'utf8'), `plan:device:${attempt}`)) as DeviceGrant;
}
export function dropDevice(sq: Square, attempt: string): void {
  removeDurable(deviceFile(sq, attempt));
}

export function hasIncoming(sq: Square): boolean {
  return fs.readdirSync(planDir(sq)).some((f) => f.startsWith('incoming-'));
}

/** This install's host id (urn:uuid:v4), made on first use; never derived from the owner. Not a secret (OpenAI). */
export function hostId(sq: Square): string {
  const file = path.join(planDir(sq), 'host-id');
  if (fs.existsSync(file)) {
    const v = fs.readFileSync(file, 'utf8').trim();
    if (/^urn:uuid:[0-9a-f-]{36}$/.test(v)) return v;
  }
  const v = `urn:uuid:${randomUUID()}`;
  writeAtomic(file, v);
  return v;
}

/** This process's lock holder name. */
export const LOCK_HOLDER = `${process.pid}:${randomUUID()}`;
const LOCK_TTL_MS = 120_000;

/**
 * Takes (or renews) the named lock for this process; false if another holds it. Its generation grows whenever the holder
 * changes (QC-b2-30), so a holder whose lease lapsed and was taken meanwhile finds out (holds) rather than acting on.
 */
export function takeLock(sq: Square, name: string, holder = LOCK_HOLDER): boolean {
  return lockGen(sq, name, holder) !== null;
}

/** takeLock, returning the lock's generation (null when another holds it). Renewing keeps the generation. */
export function lockGen(sq: Square, name: string, holder = LOCK_HOLDER): number | null {
  return sq.db
    .transaction(() => {
      const now = sq.now();
      const row = sq.db.prepare('SELECT holder, until_ms, gen FROM plan_lock WHERE name = ?').get(name) as { holder: string; until_ms: number; gen: number } | undefined;
      if (row && row.holder !== holder && row.until_ms > now) return null;
      // A renewal keeps the generation only while the lease still holds: one that lapsed is a new holding.
      const gen = row && row.holder === holder && row.until_ms > now ? row.gen : (row?.gen ?? 0) + 1;
      sq.db.prepare('INSERT INTO plan_lock (name, holder, until_ms, gen) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET holder = excluded.holder, until_ms = excluded.until_ms, gen = excluded.gen').run(name, holder, now + LOCK_TTL_MS, gen);
      return gen;
    })
    .immediate();
}

/** Whether this process still holds the lock at that generation, its lease unexpired (checked before each dispatch). */
export function holds(sq: Square, name: string, gen: number, holder = LOCK_HOLDER): boolean {
  const row = sq.db.prepare('SELECT holder, until_ms, gen FROM plan_lock WHERE name = ?').get(name) as { holder: string; until_ms: number; gen: number } | undefined;
  return !!row && row.holder === holder && row.gen === gen && row.until_ms > sq.now();
}

/** Released: expired at once, its generation kept (so the next holder's is a new one). */
export function releaseLock(sq: Square, name: string, holder = LOCK_HOLDER): void {
  sq.db.prepare('UPDATE plan_lock SET until_ms = 0 WHERE name = ? AND holder = ?').run(name, holder);
}

/** Runs `fn` holding the lock, or returns null at once if another process holds it. */
export async function withLock<T>(sq: Square, name: string, fn: () => Promise<T>): Promise<T | null> {
  if (!takeLock(sq, name)) return null;
  try {
    return await fn();
  } finally {
    releaseLock(sq, name);
  }
}

// ---- The model, one answer in one place (B2 consult U) ----

/**
 * Route 2's model unless the owner picks another: the first listed model (priority 1) in OpenAI's public Codex catalog,
 * openai/codex 9302bb55 codex-rs/models-manager/models.json (checked 21 Nov 2026).
 */
export const CODEX_DEFAULT_MODEL = 'gpt-6.2-sol';

/** Settings the model answer is made of (square.db; never a token). */
export const MODEL_KEYS = { signin: 'plan.signin', model: 'plan.model', models: 'plan.models', refused: 'plan.model_refused' } as const;

/** The sign-in a model choice belongs to: the route, the user and the workspace, hashed. */
export function signinKey(t: Pick<TokenSet, 'route' | 'account_sub' | 'account_id'>): string {
  return createHash('sha256').update(`${t.route}|${t.account_sub ?? ''}|${t.account_id ?? ''}`).digest('hex').slice(0, 16);
}

function keyed<T>(sq: Square, k: string): ({ key: string } & T) | null {
  try {
    const v = JSON.parse(getSetting(sq.db, k) ?? 'null') as unknown;
    return v && typeof v === 'object' && typeof (v as { key?: unknown }).key === 'string' ? (v as { key: string } & T) : null;
  } catch {
    return null;
  }
}

/** The sign-in the worker adopted last: its key and route (written only by the worker). */
export function currentSignin(sq: Square): { key: string; route: RouteId } | null {
  return keyed<{ route: RouteId }>(sq, MODEL_KEYS.signin);
}

export interface EffectiveModel {
  model: string | null;
  /** The owner's choice, the route's default (or the plan's first offered model), or none known yet. */
  source: 'chosen' | 'default' | 'none';
  /** What the card suggests: the models discovered for this sign-in, or route 2's default. */
  choices: string[];
  /** The sign-in this answer is for; a choice or list made under another one is never read. */
  key: string | null;
  /** OpenAI refused this model for this sign-in: no work until the choice changes; and when it did. */
  refused: boolean;
  refusedAt: string | null;
}

/**
 * The owner's model choices, one per sign-in key (rc3-17): choosing under one sign-in never overwrites another's, so
 * signing in the same way again brings its choice back. A value stored before this release ({key, name}) reads as one entry.
 */
export function modelChoices(sq: Square): Record<string, string> {
  try {
    const v = JSON.parse(getSetting(sq.db, MODEL_KEYS.model) ?? 'null') as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const o = v as Record<string, unknown>;
    if (typeof o.key === 'string' && typeof o.name === 'string') return { [o.key]: o.name };
    return Object.fromEntries(Object.entries(o).filter((e): e is [string, string] => typeof e[1] === 'string' && !!e[1]));
  } catch {
    return {};
  }
}

/** The owner's choice for one sign-in, or the default again (null). */
export function chooseModel(sq: Square, key: string, name: string | null): void {
  const all = modelChoices(sq);
  if (name) all[key] = name;
  else delete all[key];
  setSetting(sq.db, MODEL_KEYS.model, JSON.stringify(all));
}

/**
 * The model a call uses and the card shows: one function for both. A choice or a list is stored with the sign-in key it
 * was made under; one made under another sign-in (another account, route or workspace) is ignored, never reset.
 */
export function effectiveModel(sq: Square): EffectiveModel {
  const si = currentSignin(sq);
  if (!si) return { model: null, source: 'none', choices: [], key: null, refused: false, refusedAt: null };
  const listed = keyed<{ list: unknown }>(sq, MODEL_KEYS.models);
  const found = listed?.key === si.key && Array.isArray(listed.list) ? listed.list.filter((x): x is string => typeof x === 'string') : [];
  const choices = found.length ? found : si.route === 'codex' ? [CODEX_DEFAULT_MODEL] : [];
  const chosen = modelChoices(sq)[si.key];
  const refusedRow = keyed<{ name: unknown; at?: unknown }>(sq, MODEL_KEYS.refused);
  const pick = (model: string | null, source: EffectiveModel['source']): EffectiveModel => {
    const refused = !!model && refusedRow?.key === si.key && refusedRow.name === model;
    return { model, source, choices, key: si.key, refused, refusedAt: refused && typeof refusedRow?.at === 'string' ? refusedRow.at : null };
  };
  if (chosen) return pick(chosen, 'chosen');
  const def = si.route === 'codex' ? CODEX_DEFAULT_MODEL : (found[0] ?? null);
  return pick(def, def ? 'default' : 'none');
}

/** Whether a model list is known for the current sign-in. */
export function hasModelList(sq: Square): boolean {
  return effectiveModel(sq).choices.length > 0 && keyed<{ list: unknown }>(sq, MODEL_KEYS.models)?.key === currentSignin(sq)?.key;
}

/**
 * The sign-in the worker holds, written by the worker only (consult U): its key (route, user, workspace) and route. A
 * model choice or list is read only under this key; nothing is reset when it changes.
 */
export function noteSignin(sq: Square, t: TokenSet): void {
  const key = signinKey(t);
  const cur = currentSignin(sq);
  if (cur?.key !== key || cur.route !== t.route) setSetting(sq.db, MODEL_KEYS.signin, JSON.stringify({ key, route: t.route }));
}
