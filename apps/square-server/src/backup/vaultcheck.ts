import Database from 'better-sqlite3';
import { Vault } from '../vault/vault.js';

/**
 * Whether a vault key opens what a Square's database holds sealed under it (QC-ab4-4): every connection credential in
 * the vault (up to 20) and every feed's website-update token (up to 20), each in its production context, read-only.
 * The recovery drill runs it (CLI backup:verify-vault) on a bundle's own vault key and Square backup: a key that was
 * replaced on disk while the Square ran on the original would otherwise be certified with credentials it can't open.
 * Says which kind failed and how many, never anything opened.
 */
export function vaultKeyProblems(dbFile: string, key: Buffer): string[] {
  if (key.length !== 32) return ['keys/vault.key: not a vault key (32 bytes, base64)'];
  const db = new Database(dbFile, { readonly: true, fileMustExist: true });
  try {
    const vault = new Vault(db, key);
    const has = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    const out: string[] = [];
    if (has('vault_secrets')) {
      const rows = db.prepare('SELECT connection_id, name FROM vault_secrets ORDER BY id LIMIT 20').all() as { connection_id: string; name: string }[];
      const bad = rows.filter((r) => {
        try {
          vault.reveal(r.connection_id, r.name, { touch: false });
          return false;
        } catch {
          return true;
        }
      }).length;
      if (bad) out.push(`keys/vault.key: the vault key doesn't open ${bad} of the ${rows.length} connection credentials sealed in square.db (not the key they were sealed with)`);
    }
    if (has('settings')) {
      const rows = db.prepare("SELECT k, v FROM settings WHERE k LIKE 'feed_dispatch_token:%' ORDER BY k LIMIT 20").all() as { k: string; v: string }[];
      const bad = rows.filter((r) => {
        try {
          const sealed = (JSON.parse(r.v) as { sealed?: unknown }).sealed;
          if (typeof sealed !== 'string') return true;
          vault.openDetached(`feed-dispatch:${r.k.slice('feed_dispatch_token:'.length)}`, sealed);
          return false;
        } catch {
          return true;
        }
      }).length;
      if (bad) out.push(`keys/vault.key: the vault key doesn't open ${bad} of the ${rows.length} feed website-update tokens sealed in square.db (not the key they were sealed with)`);
    }
    return out;
  } finally {
    db.close();
  }
}
