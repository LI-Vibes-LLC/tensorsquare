import { reconcileRecoveryKey } from './backup/recovery.js';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, type Config } from './config.js';
import { sealOwnerTotp } from './auth/owner.js';
import { BankLink } from './bank/link.js';
import { loadBankKey } from './bank/tokens.js';
import { loadIdentity } from './roads/identity.js';
import { getSetting, openDb, setSetting, type DB } from './db.js';
import type { Journal } from '@tensorsquare/history';
import { openJournal } from './history.js';
import { loadSealer } from './sealed.js';
import { loadVaultKey, Vault } from './vault/vault.js';
import { Square } from './square.js';

/** Opens one Square from its configuration: square.db, history.db, keys. Shared by the server, worker and CLI. */
export function openSquare(config: Config = loadConfig(), opts: { clock?: () => number } = {}): Square {
  if (config.keysPrepared) requirePreparedKeys(config.secretsDir);
  const db = openDb(path.join(config.dataDir, 'square.db'), { mustExist: config.databasesMustExist });
  const journal = openJournal(db, config, { clock: opts.clock });
  const sealer = loadSealer(config.secretsDir, sealedDependents(db));
  // The Bank's key is written here on first start; the Bank reads it (TB_SQUARE_KEY_FILE) and refuses everything until then.
  const bank = config.bank ? new BankLink(config.bank, loadBankKey(config.secretsDir), opts.clock, db) : null;
  const roads = (db.prepare('SELECT COUNT(*) AS n FROM roads').get() as { n: number }).n;
  // Who knows this Square by its key: its Roads, and the directory, which holds its handle for that key (QC44-4, listed
  // or not since): a new key would make it a stranger to both.
  const listedEver = db.prepare("SELECT 1 FROM settings WHERE k = 'commons_state'").get() !== undefined;
  const dependents = [roads > 0 ? `${roads} Road(s)` : null, listedEver ? 'the TensorSquare directory (its handle)' : null].filter((s): s is string => s !== null);
  const identity = loadIdentity(config.secretsDir, config.publicUrl, dependents.length ? dependents.join(' and ') : null);
  // An authenticator seed stored before QC14-5 is sealed now.
  sealOwnerTotp(db, sealer);
  // Owner releases from before migration 31 marked reviewed, from history (QC37-5); once.
  backfillReviewed(db, journal);
  // Directory impressions from before migration 34 are this Square's own, read for its handle (QC49-3); once.
  ownImpressions(db, config.handle);
  // The vault's master key is read on first use only (vault/vault.ts): the worker and the CLI never load it.
  const vault = new Vault(db, () => loadVaultKey(config.secretsDir, db));
  const sq = new Square({ db, journal, config, sealer, bank, identity, vault, ...(opts.clock ? { clock: opts.clock } : {}) });
  reconcileRecoveryKey(sq); // a downloaded recovery key's copy that came back (a power loss) goes at once (rc-15)
  return sq;
}

/**
 * TS_KEYS=prepared (the container, A2): every key was made before any database was opened, so a missing one is never
 * made here (QC-a2-5..8). Checked before square.db opens, by the server, the worker and the CLI alike; a fixed message
 * that names the file. The vault and Bank keys come from CREDENTIALS_DIRECTORY (config.ts requires it).
 */
export const PREPARED_KEYS = ['seal.key', 'square-identity.pem', 'history-keys.json'] as const;
function requirePreparedKeys(secretsDir: string): void {
  for (const f of PREPARED_KEYS) {
    let ok = false;
    try {
      const st = fs.lstatSync(path.join(secretsDir, f));
      ok = st.isFile() && st.size > 0;
    } catch {
      ok = false;
    }
    if (!ok) throw new Error(`A key this Square needs is missing (secrets/${f}): in a container, keys are made only at the first start on an empty volume. Restore it from your copy.`);
  }
}

/** What square.db already holds sealed under seal.key, named for the refusal if the key has gone (QC21-6). */
function sealedDependents(db: DB): string | null {
  const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  const held = [
    count('SELECT COUNT(*) AS n FROM owner') > 0 ? "the owner's authenticator" : null,
    count('SELECT COUNT(*) AS n FROM delivery_credentials') > 0 ? 'agent delivery credentials' : null,
    count('SELECT COUNT(*) AS n FROM remote_cancellations') > 0 ? 'pending remote cancellations' : null,
    count('SELECT COUNT(*) AS n FROM connect_requests WHERE invite_sealed IS NOT NULL') > 0 ? 'approved guest invites' : null,
    count('SELECT COUNT(*) AS n FROM oauth_states') > 0 ? 'Google sign-ins in progress' : null,
  ].filter((s): s is string => s !== null);
  return held.length ? `square.db holds ${held.join(', ')}` : null;
}

export function closeSquare(sq: Square): void {
  sq.journal.close();
  sq.db.close();
}

/**
 * Migration 31 added deliveries.reviewed_at for releases from then on (QC36-7). A release from before is in history: each
 * mediation.released event names its message, recipients and the version released. Those deliveries, still carrying that
 * version, are marked reviewed (an aborted release left its deliveries held, with no version, so it marks nothing). Runs
 * once; history older than retention is gone, and so, long since, are the deliveries it released.
 */
/**
 * Counts from before migration 34 were read for this Square's own handle (ordinary B15 operation, before QC48-3): theirs
 * becomes its handle, once, so a read replaces them rather than adding to them. Marked done on every Square (a new one
 * too), so counts restored later from an export made before 34 (under '', or the bundle's handle) are never claimed.
 */
export function ownImpressions(db: DB, handle: string): void {
  if (getSetting(db, 'impressions_owned') === '1') return;
  db.transaction(() => {
    db.prepare("INSERT INTO directory_impressions (handle, day, kind, n) SELECT ?, day, kind, n FROM directory_impressions WHERE handle = '' ON CONFLICT(handle, day, kind) DO UPDATE SET n = excluded.n").run(handle);
    db.prepare("DELETE FROM directory_impressions WHERE handle = ''").run();
    setSetting(db, 'impressions_owned', '1');
  })();
}

export function backfillReviewed(db: DB, journal: Journal): void {
  // Whatever history still holds (QC38-3, QC38-4): a delivery carrying an owner's edit was released by the owner (only a
  // release makes that version). Cheap, and run on every start, so it covers releases whose events retention has
  // condensed and Squares restored from a bundle made before reviewed_at was exported.
  db.prepare("UPDATE deliveries SET reviewed_at = updated_at WHERE reviewed_at IS NULL AND state != 'held' AND version_id IN (SELECT id FROM message_versions WHERE kind = 'owner_edit')").run();
  if (db.prepare("SELECT 1 FROM settings WHERE k = 'reviewed_backfill'").get()) return;
  const mark = db.prepare("UPDATE deliveries SET reviewed_at = COALESCE(reviewed_at, ?) WHERE message_id = ? AND recipient_id = ? AND version_id = ? AND state != 'held'");
  db.transaction(() => {
    let before: number | undefined;
    for (;;) {
      const page = journal.list({ type: 'mediation.released', limit: 200, ...(before === undefined ? {} : { beforeSeq: before }) });
      for (const e of page) {
        if (e.type !== 'mediation.released') continue;
        const p = e.payload as { message_id?: unknown; recipients?: unknown; version_id?: unknown } | null;
        if (!p || typeof p.message_id !== 'string' || typeof p.version_id !== 'string' || !Array.isArray(p.recipients)) continue;
        for (const r of p.recipients) if (typeof r === 'string') mark.run(e.ts, p.message_id, r, p.version_id);
      }
      if (page.length < 200) break;
      before = page[page.length - 1]!.seq;
    }
    db.prepare("INSERT INTO settings (k, v, updated_at) VALUES ('reviewed_backfill', ?, ?)").run(new Date().toISOString(), new Date().toISOString());
  })();
}
