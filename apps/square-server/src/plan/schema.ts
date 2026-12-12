// The ChatGPT plan (B2, open-source build): its tables. Appended to db.ts MIGRATIONS as one entry, after the site
// intake's. No token is ever stored here: tokens live sealed in <secretsDir>/plan/ (plan/store.ts).
// Round b2 (unshipped, so amended in place, no new table): a fencing generation on the lock, the sign-in session's
// generation on each attempt, the import attempt's states, and what each call was made under (playbook, inputs).

export const PLAN_MIGRATION = `
  -- One holder at a time across processes (the worker, and a CLI tick): a named lease with an expiry. 'token' guards
  -- every token step (adopting, device polls, refresh, sign-out); 'work' the plan's Bank work. gen grows each time the
  -- holder changes, so a holder that lost its lease can tell (QC-b2-30).
  CREATE TABLE plan_lock (
    name TEXT PRIMARY KEY,
    holder TEXT NOT NULL,
    until_ms INTEGER NOT NULL,
    gen INTEGER NOT NULL DEFAULT 0
  );
  -- A sign-in under way (10 minutes, single use). The PKCE verifier is sealed under the plan key; the state is the id.
  -- official: pending -> code_received (the loopback callback staged the code) -> exchanging -> done | failed.
  -- import (a sign-in made on the owner's computer, QC-b2-5, QC-b2-6): awaiting_upload (the owner started it on the card
  --   with a fresh proof) -> uploaded (one upload, by the helper it is bound to, or the card) -> exchanging ->
  --   awaiting_confirm (refreshed and ID-token verified; the account named) -> done once the owner confirms it.
  -- codex: device_starting -> device_waiting (user_code shown) -> done | failed.
  -- Any of them: cancelled (signed out, another route chosen, the owner cancelled), expired.
  -- gen: the sign-in session it belongs to (plan.gen); a later sign-out or route change makes it stale (QC-b2-23).
  CREATE TABLE plan_attempts (
    id TEXT PRIMARY KEY,
    route TEXT NOT NULL CHECK (route IN ('official', 'codex', 'import')),
    state TEXT NOT NULL CHECK (state IN ('pending', 'code_received', 'awaiting_upload', 'uploaded', 'exchanging', 'awaiting_confirm', 'device_starting', 'device_waiting', 'done', 'failed', 'expired', 'cancelled')),
    gen INTEGER NOT NULL DEFAULT 0,
    helper_id TEXT,
    nonce TEXT,
    verifier_sealed TEXT,
    redirect_uri TEXT,
    client_id TEXT,
    user_code TEXT,
    verify_url TEXT,
    device_sealed TEXT,
    account_label TEXT,
    error TEXT,
    created_ms INTEGER NOT NULL,
    expires_ms INTEGER NOT NULL
  );
  -- The call journal (pay once): written before each model call and committed, so a restart never calls twice for
  -- one item. The reply is sealed under the plan key and dropped once the Bank has decided on it. What the call was
  -- made under (the playbook's version and text, the inputs' fingerprint) is kept with it (QC-b2-21).
  CREATE TABLE plan_calls (
    id TEXT PRIMARY KEY,
    work_id TEXT NOT NULL,
    task TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    route TEXT NOT NULL CHECK (route IN ('official', 'codex')),
    model TEXT,
    state TEXT NOT NULL CHECK (state IN ('calling', 'answered', 'submitted', 'failed', 'uncertain')),
    prompt_sha256 TEXT NOT NULL,
    -- The owner's ask this call serves (B2 consult W): no call without one. The asked id and when it was asked.
    ask_id TEXT NOT NULL,
    ask_at TEXT NOT NULL,
    playbook_version INTEGER,
    playbook_sha256 TEXT,
    input_sha256 TEXT,
    reply_sealed TEXT,
    request_id TEXT,
    error TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX plan_calls_by_work ON plan_calls (work_id, started_at);
  CREATE INDEX plan_calls_by_time ON plan_calls (started_at);
  -- An ask's rows, read for its status on every card view (rc4-19).
  CREATE INDEX plan_calls_by_ask ON plan_calls (ask_id, ask_at);
`;
