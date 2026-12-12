import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureDurable, refuseKeyCreation, writeDurableOnce } from '@tensorsquare/history';
import { newId, nowIso, randomSecret, sha256hex, SquareError } from '@tensorsquare/contracts';
import type { DB } from '../db.js';
import { sealerFromKey } from '../sealed.js';

// The credential vault. Envelope encryption: each secret has its own data key, and the data key is
// wrapped by the instance's master key. The master key comes from a systemd credential (LoadCredential=vault-key, a
// root-only file the process can't read itself) under systemd, otherwise from secrets/vault.key (development and
// tests). Later: a KMS.
//
// Nothing here is reachable from an API that returns the value: the routes list names and dates only, and adapters
// read a secret server-side for the one call that needs it. A secret a person enters goes through a one-time link
// (URL-mode entry), never through chat or a model's context.

const KEY_FILE = 'vault.key';
const CREDENTIAL = 'vault-key';

/**
 * The master key. Under systemd it is a credential (LoadCredential=vault-key, from a root-only file outside the
 * instance's data), and then it must be there. Otherwise (development, tests) the instance's secrets/vault.key, made
 * on first use, but never made afresh while the vault holds secrets: those were sealed under another key.
 */
export function loadVaultKey(secretsDir: string, db: DB, env: NodeJS.ProcessEnv = process.env): Buffer {
  const credDir = env.CREDENTIALS_DIRECTORY;
  if (credDir) {
    const f = path.join(credDir, CREDENTIAL);
    if (!fs.existsSync(f)) throw new Error('The vault key credential (vault-key) is missing.');
    return decodeKey(fs.readFileSync(f, 'utf8'));
  }
  const file = path.join(secretsDir, KEY_FILE);
  if (!fs.existsSync(file)) {
    // Sealed under it: connections' secrets, and feeds' website-update tokens (feeds/dispatch.ts, in settings).
    const held = (db.prepare("SELECT (SELECT COUNT(*) FROM vault_secrets) + (SELECT COUNT(*) FROM settings WHERE k LIKE 'feed_dispatch_token:%') + (SELECT COUNT(*) FROM plan_attempts WHERE verifier_sealed IS NOT NULL OR device_sealed IS NOT NULL) + (SELECT COUNT(*) FROM plan_calls WHERE reply_sealed IS NOT NULL) AS n").get() as { n: number }).n + (fs.existsSync(path.join(secretsDir, 'plan')) && fs.readdirSync(path.join(secretsDir, 'plan')).some((f) => f === 'tokens.v1' || f.startsWith('incoming-') || f.startsWith('device-')) ? 1 : 0); // + the ChatGPT plan's sealed data (QC-b2-29)
    if (held > 0) throw new Error('The vault key is missing, and the vault holds secrets sealed under it.');
    refuseKeyCreation(file, env);
    writeDurableOnce(file, randomBytes(32).toString('base64')); // flushed and published once (QC21-6)
  }
  ensureDurable(file); // on disk before it is used, even one found already there (QC22-1)
  return decodeKey(fs.readFileSync(file, 'utf8'));
}

function decodeKey(text: string): Buffer {
  const key = Buffer.from(text.trim(), 'base64');
  if (key.length !== 32) throw new Error('the vault key must be 32 bytes (base64)');
  return key;
}

export interface SecretMeta {
  name: string;
  updated_at: string;
  last_used_at: string | null;
}

interface SecretRow {
  id: string;
  connection_id: string;
  name: string;
  wrapped_key: string;
  ciphertext: string;
  updated_at: string;
  last_used_at: string | null;
}

export const SECRET_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_SECRET = 16 * 1024;

export class Vault {
  readonly #db: DB;
  readonly #load: () => Buffer;
  #sealer: ReturnType<typeof sealerFromKey> | null = null;

  /** The master key is read on first use only: processes that never touch a secret (the worker, the CLI) never load it. */
  constructor(db: DB, masterKey: Buffer | (() => Buffer)) {
    this.#db = db;
    this.#load = typeof masterKey === 'function' ? masterKey : () => masterKey;
  }

  get #master(): ReturnType<typeof sealerFromKey> {
    this.#sealer ??= sealerFromKey(this.#load());
    return this.#sealer;
  }

  /** Stores (or replaces) a secret for a connection under a fresh data key. */
  put(connectionId: string, name: string, plain: string): void {
    if (!SECRET_NAME.test(name)) throw new SquareError('INVALID_REQUEST', 'Unknown credential name.');
    if (plain.length === 0 || plain.length > MAX_SECRET) throw new SquareError('INVALID_REQUEST', 'A credential is 1 to 16,384 characters.');
    const have = this.#db.prepare('SELECT id FROM vault_secrets WHERE connection_id = ? AND name = ?').get(connectionId, name) as { id: string } | undefined;
    const id = have?.id ?? newId('secret');
    const dek = randomBytes(32);
    const wrapped = this.#master.seal(dek.toString('base64'), `vault-dek:${id}`);
    const ciphertext = sealerFromKey(dek).seal(plain, `vault:${id}:${connectionId}:${name}`);
    dek.fill(0);
    const now = nowIso();
    this.#db
      .prepare(
        'INSERT INTO vault_secrets (id, connection_id, name, wrapped_key, ciphertext, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(connection_id, name) DO UPDATE SET wrapped_key = excluded.wrapped_key, ciphertext = excluded.ciphertext, updated_at = excluded.updated_at',
      )
      .run(id, connectionId, name, wrapped, ciphertext, now, now);
  }

  has(connectionId: string, name: string): boolean {
    return this.#db.prepare('SELECT 1 FROM vault_secrets WHERE connection_id = ? AND name = ?').get(connectionId, name) !== undefined;
  }

  /** Names and dates only: what the API may show. */
  list(connectionId: string): SecretMeta[] {
    return this.#db.prepare('SELECT name, updated_at, last_used_at FROM vault_secrets WHERE connection_id = ? ORDER BY name').all(connectionId) as SecretMeta[];
  }

  /** The value, for an adapter's server-side call only. Null if it was never set. */
  reveal(connectionId: string, name: string, opts: { touch?: boolean } = {}): string | null {
    const r = this.#db.prepare('SELECT * FROM vault_secrets WHERE connection_id = ? AND name = ?').get(connectionId, name) as SecretRow | undefined;
    if (!r) return null;
    const dek = Buffer.from(this.#master.open(r.wrapped_key, `vault-dek:${r.id}`), 'base64');
    try {
      const plain = sealerFromKey(dek).open(r.ciphertext, `vault:${r.id}:${r.connection_id}:${r.name}`);
      if (opts.touch !== false) this.#db.prepare('UPDATE vault_secrets SET last_used_at = ? WHERE id = ?').run(nowIso(), r.id);
      return plain;
    } finally {
      dek.fill(0);
    }
  }

  /**
   * A secret kept outside vault_secrets (a feed's website-update token, feeds/dispatch.ts, in a `settings` value): the
   * same envelope as put (its own data key, wrapped by the master key), bound by its associated data to `context` (e.g.
   * `feed-dispatch:<feed id>`), so a sealed value moved to another key or feed doesn't open. Returns the sealed text.
   */
  sealDetached(context: string, plain: string): string {
    if (!/^[a-z][a-z0-9-]{0,39}:[A-Za-z0-9_-]{1,80}$/.test(context)) throw new Error('bad vault context');
    if (plain.length === 0 || plain.length > MAX_SECRET) throw new SquareError('INVALID_REQUEST', 'A credential is 1 to 16,384 characters.');
    const dek = randomBytes(32);
    try {
      const wrapped = this.#master.seal(dek.toString('base64'), `vault-dek:${context}`);
      const ciphertext = sealerFromKey(dek).seal(plain, `vault:${context}`);
      return JSON.stringify({ v: 1, wrapped, ciphertext });
    } finally {
      dek.fill(0);
    }
  }

  /** The value sealDetached sealed for `context`; throws if it can't be opened (another master key, another context). */
  openDetached(context: string, sealed: string): string {
    const s = JSON.parse(sealed) as { v?: unknown; wrapped?: unknown; ciphertext?: unknown };
    if (s.v !== 1 || typeof s.wrapped !== 'string' || typeof s.ciphertext !== 'string') throw new Error('unknown sealed format');
    const dek = Buffer.from(this.#master.open(s.wrapped, `vault-dek:${context}`), 'base64');
    try {
      return sealerFromKey(dek).open(s.ciphertext, `vault:${context}`);
    } finally {
      dek.fill(0);
    }
  }

  /** Destroys a connection's secrets (all of them, or one). */
  remove(connectionId: string, name?: string): number {
    return name === undefined
      ? this.#db.prepare('DELETE FROM vault_secrets WHERE connection_id = ?').run(connectionId).changes
      : this.#db.prepare('DELETE FROM vault_secrets WHERE connection_id = ? AND name = ?').run(connectionId, name).changes;
  }
}

// URL-mode entry: a one-time link the owner opens in their own browser, signed in. The token travels in the
// link's fragment (never sent to a server log or a Referer); the value goes from the page straight into the vault.

export const SECRET_REQUEST_TTL_MS = 30 * 60 * 1000;

export interface SecretRequestView {
  id: string;
  connection_id: string;
  name: string;
  label: string;
  why: string;
  requested_by: string;
  status: 'pending' | 'done' | 'canceled';
  expires_at: string;
  created_at: string;
}

export function createSecretRequest(db: DB, input: { connectionId: string; name: string; label: string; why: string; requestedBy: string; nowMs: number; ttlMs?: number }): { request: SecretRequestView; token: string } {
  const pending = (db.prepare("SELECT COUNT(*) AS n FROM secret_requests WHERE connection_id = ? AND status = 'pending' AND expires_at > ?").get(input.connectionId, new Date(input.nowMs).toISOString()) as { n: number }).n;
  if (pending >= 5) throw new SquareError('RATE_LIMITED', 'Five credential requests are already waiting for this connection.');
  const id = newId('secretRequest');
  const token = randomSecret('tsse');
  const created = new Date(input.nowMs).toISOString();
  const expires = new Date(input.nowMs + (input.ttlMs ?? SECRET_REQUEST_TTL_MS)).toISOString();
  db.prepare("INSERT INTO secret_requests (id, connection_id, name, label, why, requested_by, token_hash, status, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)").run(
    id,
    input.connectionId,
    input.name,
    input.label,
    input.why,
    input.requestedBy,
    sha256hex(token),
    expires,
    created,
  );
  return { request: secretRequestById(db, id)!, token };
}

export function secretRequestById(db: DB, id: string): SecretRequestView | null {
  return (db.prepare('SELECT id, connection_id, name, label, why, requested_by, status, expires_at, created_at FROM secret_requests WHERE id = ?').get(id) as SecretRequestView | undefined) ?? null;
}

/** The pending, unexpired request a link's token names; null for anything else (one answer for every failure). */
export function secretRequestByToken(db: DB, token: string, nowMs: number): SecretRequestView | null {
  if (typeof token !== 'string' || !/^tsse_[A-Za-z0-9_-]{20,}$/.test(token)) return null;
  const r = db.prepare('SELECT id, connection_id, name, label, why, requested_by, status, expires_at, created_at FROM secret_requests WHERE token_hash = ?').get(sha256hex(token)) as SecretRequestView | undefined;
  if (!r || r.status !== 'pending' || Date.parse(r.expires_at) <= nowMs) return null;
  return r;
}

/**
 * A fresh link for a pending request (the owner opening one an agent asked for, or opening it again): the old link
 * stops working, and the request's life is renewed.
 */
export function reissueSecretRequest(db: DB, id: string, nowMs: number): string | null {
  const token = randomSecret('tsse');
  const changed = db
    .prepare("UPDATE secret_requests SET token_hash = ?, expires_at = ? WHERE id = ? AND status = 'pending'")
    .run(sha256hex(token), new Date(nowMs + SECRET_REQUEST_TTL_MS).toISOString(), id).changes;
  return changed === 1 ? token : null;
}

/** Marks a request answered, exactly once (a second submit of the same link loses). */
export function completeSecretRequest(db: DB, id: string, nowMs: number): boolean {
  return db.prepare("UPDATE secret_requests SET status = 'done', done_at = ? WHERE id = ? AND status = 'pending' AND expires_at > ?").run(new Date(nowMs).toISOString(), id, new Date(nowMs).toISOString()).changes === 1;
}

export function pendingSecretRequests(db: DB, nowMs: number, connectionId?: string): SecretRequestView[] {
  const iso = new Date(nowMs).toISOString();
  return (
    connectionId
      ? db.prepare("SELECT id, connection_id, name, label, why, requested_by, status, expires_at, created_at FROM secret_requests WHERE status = 'pending' AND expires_at > ? AND connection_id = ? ORDER BY created_at").all(iso, connectionId)
      : db.prepare("SELECT id, connection_id, name, label, why, requested_by, status, expires_at, created_at FROM secret_requests WHERE status = 'pending' AND expires_at > ? ORDER BY created_at").all(iso)
  ) as SecretRequestView[];
}

export function cancelSecretRequests(db: DB, connectionId: string): number {
  return db.prepare("UPDATE secret_requests SET status = 'canceled' WHERE connection_id = ? AND status = 'pending'").run(connectionId).changes;
}
