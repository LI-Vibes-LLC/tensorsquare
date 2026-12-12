// The site intake (B3, open-source build): its tables. Appended to db.ts MIGRATIONS as one entry.

export const INTAKE_MIGRATION = `
  -- An intake the owner made for a website's forms: a write-only key (its sha256 and last four characters only), how long
  -- its submissions are kept. key_hash NULL: no key (revoked, or voided by a restore).
  CREATE TABLE intakes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    key_hash TEXT UNIQUE,
    key_hint TEXT,
    retention_days INTEGER NOT NULL DEFAULT 90 CHECK (retention_days BETWEEN 1 AND 3650),
    created_at TEXT NOT NULL,
    key_made_at TEXT,
    revoked_at TEXT,
    removed_at TEXT
  );
  -- What a website sent: the fields as sent (JSON, outside text), which intake, when, and a digest of the sender's id
  -- (retries). Kept in the Square only. Deleted, it stays as a content-free receipt (fields NULL, deleted_at set): a
  -- retry of it stores nothing, and the minute and day limits still count it. Receipts go once no retry can reach them.
  -- held_since_restore: set by a restore on every submission it brought back; agents never read a held one, and the
  -- owner releases or deletes it.
  CREATE TABLE intake_submissions (
    id TEXT PRIMARY KEY,
    intake_id TEXT NOT NULL REFERENCES intakes(id),
    sender_digest TEXT NOT NULL,
    received_at TEXT NOT NULL,
    fields TEXT,
    bytes INTEGER NOT NULL DEFAULT 0,
    deleted_at TEXT,
    held_since_restore TEXT,
    UNIQUE (intake_id, sender_digest)
  );
  CREATE INDEX intake_submissions_by_intake ON intake_submissions (intake_id, received_at, id);
`;
