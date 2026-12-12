import { SEE_TABLES } from './see/schema.js';
import { HEALTH_TABLES } from './health/schema.js';
import { IMPROVE_TABLES } from './improve/schema.js';

// TensorHall's tables (H0: migration 56 in db.ts). Numbers and ids only: no Hall telemetry table holds any
// message text, title, reason or note (hard requirement H-5). Every free-text column a later round adds is screened.
//
// Where the traffic numbers come from (H0): every state change of a delivery, a request
// and a hand-off already sets its row's time with the Square's own clock, so three AFTER UPDATE OF state triggers write
// one numbers-only mark (ids, old state, new state, time) in the same transaction as the change, on every code path. The
// `hall` worker loop folds the marks into `hall_hops` (one row per message and recipient) and the day rollups, and
// deletes them. History (and its retention) plays no part. A delivery held as it is sent is inserted held, not updated,
// so the send path writes nothing new: its hold began at its message's created_ms, and its release is its first mark.

/** A TEXT time the Square wrote (ISO 8601, its own clock) as ms; the system clock only if it can't be read (never null). */
const ms = (col: string) => `COALESCE(CAST(ROUND((julianday(${col}) - 2440587.5) * 86400000.0) AS INTEGER), CAST(ROUND((julianday('now') - 2440587.5) * 86400000.0) AS INTEGER))`;

export const HALL_MIGRATION = `
  -- Marks: one per state change, folded and deleted by the hall loop. No constraint that could fail the change it records.
  CREATE TABLE hall_marks (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    src TEXT NOT NULL,
    message_id TEXT NOT NULL,
    recipient_id TEXT NOT NULL,
    request_id TEXT,
    old_state TEXT NOT NULL,
    new_state TEXT NOT NULL,
    at_ms INTEGER NOT NULL
  );
  CREATE TRIGGER hall_mark_delivery AFTER UPDATE OF state ON deliveries WHEN OLD.state IS NOT NEW.state BEGIN
    INSERT INTO hall_marks (src, message_id, recipient_id, request_id, old_state, new_state, at_ms)
    VALUES ('delivery', NEW.message_id, NEW.recipient_id, NULL, OLD.state, NEW.state, ${ms('NEW.updated_at')});
  END;
  CREATE TRIGGER hall_mark_request AFTER UPDATE OF state ON requests WHEN OLD.state IS NOT NEW.state BEGIN
    INSERT INTO hall_marks (src, message_id, recipient_id, request_id, old_state, new_state, at_ms)
    VALUES ('request', NEW.message_id, NEW.recipient_id, NEW.id, OLD.state, NEW.state, COALESCE(NEW.updated_ms, ${ms('NEW.updated_at')}));
  END;
  CREATE TRIGGER hall_mark_handoff AFTER UPDATE OF state ON message_handoffs WHEN OLD.state IS NOT NEW.state BEGIN
    INSERT INTO hall_marks (src, message_id, recipient_id, request_id, old_state, new_state, at_ms)
    VALUES ('handoff', NEW.message_id, COALESCE(NEW.receiver_id, ''), NULL, OLD.state, NEW.state, ${ms('NEW.returned_at')});
  END;
  -- A schedule's run given (QC-h0-4): marked as it is written, so it is counted once whatever happens to the run's row
  -- later (only the last 50 per schedule are kept, rows are deleted with their schedule, and rowids are reused).
  -- message_id holds the schedule's id, recipient_id its agent.
  CREATE TRIGGER hall_mark_schedule_run AFTER INSERT ON schedule_runs WHEN NEW.state = 'sent' BEGIN
    INSERT INTO hall_marks (src, message_id, recipient_id, request_id, old_state, new_state, at_ms)
    VALUES ('schedule', NEW.schedule_id, COALESCE((SELECT principal_id FROM schedules WHERE id = NEW.schedule_id), ''), NULL, '', 'sent', ${ms('NEW.at')});
  END;
  -- The runs given before the Hall began, counted once now.
  INSERT INTO hall_marks (src, message_id, recipient_id, request_id, old_state, new_state, at_ms)
    SELECT 'schedule', r.schedule_id, s.principal_id, NULL, '', 'sent', ${ms('r.at')} FROM schedule_runs r JOIN schedules s ON s.id = r.schedule_id WHERE r.state = 'sent' ORDER BY r.rowid;
  -- The request a message is the current prompt of, by message (QC-h0-2: the ingest looks it up for each hop; the ask's
  -- own is requests_ask).
  CREATE INDEX requests_message ON requests (message_id, recipient_id);

  -- One row per message and recipient. Times in ms (null: not reached). released_ms is the owner's release of a held copy;
  -- ended_ms when it ended without an answer (failed, rejected, expired, cancelled). approx: rebuilt from the rows as they
  -- were when the Hall began (their times are the rows' last change), not recorded as it happened.
  CREATE TABLE hall_hops (
    message_id TEXT NOT NULL,
    recipient_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    from_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    binding TEXT NOT NULL,
    hop INTEGER NOT NULL,
    request_id TEXT,
    mode TEXT,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    created_ms INTEGER NOT NULL,
    held_ms INTEGER,
    released_ms INTEGER,
    delivered_ms INTEGER,
    read_ms INTEGER,
    answered_ms INTEGER,
    ended_ms INTEGER,
    outcome TEXT NOT NULL,
    bench_run_id TEXT,
    plan_edge_id TEXT,
    approx INTEGER NOT NULL DEFAULT 0,
    updated_ms INTEGER NOT NULL,
    PRIMARY KEY (message_id, recipient_id)
  ) WITHOUT ROWID;
  CREATE INDEX hall_hops_created ON hall_hops (created_ms);
  CREATE INDEX hall_hops_edge ON hall_hops (from_id, recipient_id, created_ms);
  CREATE INDEX hall_hops_thread ON hall_hops (thread_id, created_ms);

  -- Sends the Square's own limits stopped (thrown inside Square.submit, so no message exists): counted after the failed
  -- transaction, never inside it.
  CREATE TABLE hall_stops (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender_id TEXT NOT NULL,
    thread_id TEXT,
    reason TEXT NOT NULL CHECK (reason IN ('hop_limit','loop','rate')),
    at_ms INTEGER NOT NULL
  );
  CREATE INDEX hall_stops_at ON hall_stops (at_ms);
  CREATE INDEX hall_stops_sender ON hall_stops (sender_id, at_ms);

  -- Per UTC day, sender, recipient and kind: counts by outcome, and fixed-bucket histograms of the durations (hall_edge_hist,
  -- buckets in hall/ingest.ts BUCKETS_MS). Kept for the life of the Square; recomputed from hall_hops while those are kept.
  CREATE TABLE hall_edge_days (
    day TEXT NOT NULL,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    hops INTEGER NOT NULL,
    answered INTEGER NOT NULL,
    returned INTEGER NOT NULL,
    read INTEGER NOT NULL,
    delivered INTEGER NOT NULL,
    waiting INTEGER NOT NULL,
    failed INTEGER NOT NULL,
    rejected INTEGER NOT NULL,
    expired INTEGER NOT NULL,
    declined INTEGER NOT NULL,
    canceled INTEGER NOT NULL,
    held INTEGER NOT NULL,
    approx INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    PRIMARY KEY (day, from_id, to_id, kind)
  ) WITHOUT ROWID;
  CREATE TABLE hall_edge_hist (
    day TEXT NOT NULL,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    measure TEXT NOT NULL CHECK (measure IN ('pickup','answer','owner_wait','round_trip')),
    bucket INTEGER NOT NULL,
    n INTEGER NOT NULL,
    PRIMARY KEY (day, from_id, to_id, kind, measure, bucket)
  ) WITHOUT ROWID;
  -- Per UTC day and agent. H0 fills what traffic and schedules give; wake, helper, TensorBank and model-call columns are
  -- filled by later rounds (H1), and stay 0 until then.
  CREATE TABLE hall_agent_days (
    day TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    sent INTEGER NOT NULL DEFAULT 0,
    received INTEGER NOT NULL DEFAULT 0,
    answered INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    schedule_runs INTEGER NOT NULL DEFAULT 0,
    wake_attempts INTEGER NOT NULL DEFAULT 0,
    wake_failures INTEGER NOT NULL DEFAULT 0,
    helper_runs INTEGER NOT NULL DEFAULT 0,
    helper_minutes INTEGER NOT NULL DEFAULT 0,
    bank_calls INTEGER NOT NULL DEFAULT 0,
    model_calls INTEGER NOT NULL DEFAULT 0,
    model_tokens INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, agent_id)
  ) WITHOUT ROWID;
  -- Days whose rollups need recomputing (a hop on them changed).
  CREATE TABLE hall_dirty_days (day TEXT PRIMARY KEY);

  -- One row per owner decision on something that waited for them (H0: a held copy released or rejected). seen_ms comes
  -- with the attention beacon (H1).
  CREATE TABLE hall_owner_time (
    message_id TEXT NOT NULL,
    recipient_id TEXT NOT NULL,
    item TEXT NOT NULL CHECK (item IN ('held_message')),
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    wait_from_ms INTEGER NOT NULL,
    seen_ms INTEGER,
    decided_ms INTEGER NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('released','rejected','withdrawn')),
    PRIMARY KEY (message_id, recipient_id)
  ) WITHOUT ROWID;
  CREATE INDEX hall_owner_time_decided ON hall_owner_time (decided_ms);

  -- The test budget: per night (the local date of the 01:00-06:00 window, in the owner's time zone) and vendor;
  -- one entry per admission, committed with the admission (H-8); and a vendor paused until a time.
  CREATE TABLE hall_budget_days (
    night TEXT NOT NULL,
    vendor TEXT NOT NULL,
    week TEXT NOT NULL,
    runs INTEGER NOT NULL DEFAULT 0,
    analyst_jobs INTEGER NOT NULL DEFAULT 0,
    judge_calls INTEGER NOT NULL DEFAULT 0,
    minutes INTEGER NOT NULL DEFAULT 0,
    cents INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (night, vendor)
  ) WITHOUT ROWID;
  CREATE INDEX hall_budget_days_week ON hall_budget_days (week);
  CREATE TABLE hall_budget_entries (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('run','analyst','judge')),
    vendor TEXT NOT NULL,
    night TEXT NOT NULL,
    week TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    minutes INTEGER NOT NULL DEFAULT 0,
    cents INTEGER NOT NULL DEFAULT 0,
    ref TEXT
  );
  CREATE INDEX hall_budget_entries_night ON hall_budget_entries (night);
  CREATE TABLE hall_budget_holds (
    vendor TEXT PRIMARY KEY,
    until_ms INTEGER NOT NULL,
    reason TEXT NOT NULL CHECK (reason IN ('rate_limit','usage_limit')),
    set_ms INTEGER NOT NULL
  );

  -- Where the Hall's own record begins: messages up to this row are rebuilt (approx); later ones are recorded as they happen.
  -- The row number is this database's own; the last message before the Hall, by id ('' when there was none), goes with an
  -- export, so a restore keeps which messages were recorded and which rebuilt (QC-h0-5).
  INSERT OR REPLACE INTO settings (k, v, updated_at) VALUES ('hall_since_rowid', CAST(COALESCE((SELECT MAX(rowid) FROM messages), 0) AS TEXT), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
  INSERT OR REPLACE INTO settings (k, v, updated_at) VALUES ('hall_since_message', COALESCE((SELECT id FROM messages ORDER BY rowid DESC LIMIT 1), ''), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
`;

/** Every Hall table, in the order a restore inserts them (backup/export.ts TABLES and backup/restore.ts ORDER). */
export const HALL_TABLES = [
  'hall_hops',
  'hall_stops',
  // The day rollups' two slots and which one each day shows (QC-h6-5: the hall_edge_days and hall_edge_hist views read them).
  'hall_day_live',
  'hall_edge_days_a',
  'hall_edge_days_b',
  'hall_edge_hist_a',
  'hall_edge_hist_b',
  'hall_agent_days',
  'hall_owner_time',
  'hall_budget_days',
  'hall_budget_entries',
  'hall_budget_holds',
  'hall_marks',
  'hall_dirty_days',
  // H1 (See): hall/see/schema.ts.
  ...SEE_TABLES,
  // H2 (Health): hall/health/schema.ts.
  ...HEALTH_TABLES,
  // H6 (Improve): hall/improve/schema.ts.
  ...IMPROVE_TABLES,
] as const;
