// TensorHall H2 (Health): migration 58 (db.ts).
//
//  - hall_findings: what the detectors found (hall/health/detectors.ts), one row per detector and subject. Evidence is
//    numbers and ids only (H-5); the words are the web app's.
//  - hall_reports: the weekly health check, as data and the sentences sent to TensorBank (names of the owner's own
//    agents, screened like any text the Square files).
//  - hall_anti_jobs: the owner's "never" for an agent or all of them, in their words (screened with findSecrets), with the
//    deny rules it added to the agents' grants, if any.
//  - hall_wake_fails: failed wake-up tries per agent and time, for the retry storm detector (a day is too coarse).

export const HALL_HEALTH_MIGRATION = `
  CREATE TABLE hall_findings (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    detector TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('info','watch','act')),
    subject_kind TEXT NOT NULL CHECK (subject_kind IN ('edge','agent','schedule','loop','plan','work','pair','anti_job')),
    subject_id TEXT NOT NULL,
    evidence TEXT NOT NULL,
    first_ms INTEGER NOT NULL,
    last_ms INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open','snoozed','dismissed','fixed')),
    snooze_until_ms INTEGER,
    state_ms INTEGER NOT NULL,
    suggestion_id TEXT
  );
  CREATE INDEX hall_findings_state ON hall_findings (state, severity);

  CREATE TABLE hall_reports (
    id TEXT PRIMARY KEY,
    week TEXT NOT NULL UNIQUE,
    from_ms INTEGER NOT NULL,
    to_ms INTEGER NOT NULL,
    data TEXT NOT NULL,
    body TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    seen_ms INTEGER
  );

  CREATE TABLE hall_anti_jobs (
    id TEXT PRIMARY KEY,
    agent_id TEXT,
    words TEXT NOT NULL,
    enforce TEXT,
    rules_added TEXT NOT NULL DEFAULT '[]',
    created_ms INTEGER NOT NULL,
    removed_ms INTEGER
  );
  CREATE INDEX hall_anti_jobs_agent ON hall_anti_jobs (agent_id, removed_ms);

  CREATE TABLE hall_wake_fails (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    n INTEGER NOT NULL
  );
  CREATE INDEX hall_wake_fails_agent ON hall_wake_fails (agent_id, at_ms);
  CREATE TRIGGER hall_wake_failed AFTER UPDATE OF state ON wake_events WHEN OLD.state = 'pending' AND NEW.state IN ('sent','dropped') AND NEW.attempts > (CASE WHEN NEW.state = 'sent' THEN 1 ELSE 0 END) BEGIN
    INSERT INTO hall_wake_fails (agent_id, at_ms, n)
      SELECT s.principal_id, NEW.next_ms, CASE WHEN NEW.state = 'sent' THEN NEW.attempts - 1 ELSE NEW.attempts END FROM wake_subscriptions s WHERE s.id = NEW.subscription_id;
  END;

  -- QC round h1 (fixes to H1's tables, here because migration 57 is gated):
  -- QC-h1-1: a conversation's stops found by index, never by a scan.
  CREATE INDEX hall_stops_thread ON hall_stops (thread_id, at_ms);
  -- QC-h1-2, -3: the conversations to recheck carry a generation (a change while one is being rebuilt starts it over), and
  -- a stop marks its conversation too; a long conversation is rebuilt in chunks from a saved position (hall_loop_state).
  DROP TRIGGER hall_hop_new;
  DROP TRIGGER hall_hop_changed;
  CREATE TABLE hall_dirty_threads_v2 (thread_id TEXT PRIMARY KEY, gen INTEGER NOT NULL DEFAULT 1);
  INSERT INTO hall_dirty_threads_v2 (thread_id) SELECT thread_id FROM hall_dirty_threads;
  DROP TABLE hall_dirty_threads;
  ALTER TABLE hall_dirty_threads_v2 RENAME TO hall_dirty_threads;
  CREATE TRIGGER hall_hop_new AFTER INSERT ON hall_hops BEGIN
    INSERT INTO hall_dirty_threads (thread_id) VALUES (NEW.thread_id) ON CONFLICT(thread_id) DO UPDATE SET gen = gen + 1;
  END;
  CREATE TRIGGER hall_hop_changed AFTER UPDATE ON hall_hops BEGIN
    INSERT INTO hall_dirty_threads (thread_id) VALUES (NEW.thread_id) ON CONFLICT(thread_id) DO UPDATE SET gen = gen + 1;
  END;
  CREATE TRIGGER hall_stop_new AFTER INSERT ON hall_stops WHEN NEW.thread_id IS NOT NULL BEGIN
    INSERT INTO hall_dirty_threads (thread_id) VALUES (NEW.thread_id) ON CONFLICT(thread_id) DO UPDATE SET gen = gen + 1;
  END;
  CREATE TABLE hall_loop_state (
    thread_id TEXT PRIMARY KEY,
    gen INTEGER NOT NULL,
    at_ms INTEGER NOT NULL,
    message_id TEXT NOT NULL,
    recipient_id TEXT NOT NULL,
    state TEXT NOT NULL
  );
  -- QC-h1-9: an effect held again (its approval rolled back) is a new wait: its own decision row, its own seen time.
  CREATE TABLE hall_effect_held (effect_id TEXT PRIMARY KEY, since_ms INTEGER NOT NULL);
  CREATE TRIGGER hall_effect_reheld AFTER UPDATE OF status ON effects WHEN NEW.status = 'held' AND OLD.status != 'held' BEGIN
    INSERT OR REPLACE INTO hall_effect_held (effect_id, since_ms) VALUES (NEW.id, CAST(ROUND((julianday(NEW.updated_at) - 2440587.5) * 86400000.0) AS INTEGER));
    DELETE FROM hall_seen WHERE kind = 'effect' AND item_id = NEW.id;
  END;
  DROP TRIGGER hall_owner_effect;
  CREATE TRIGGER hall_owner_effect AFTER UPDATE OF status ON effects WHEN OLD.status = 'held' AND NEW.status != 'held' BEGIN
    INSERT OR IGNORE INTO hall_owner_time (message_id, recipient_id, item, from_id, to_id, wait_from_ms, seen_ms, decided_ms, decision)
    VALUES (NEW.id,
      CASE WHEN EXISTS (SELECT 1 FROM hall_effect_held WHERE effect_id = NEW.id) THEN CAST(CAST(ROUND((julianday(COALESCE(NEW.decided_at, NEW.updated_at)) - 2440587.5) * 86400000.0) AS INTEGER) AS TEXT) ELSE '' END,
      'effect', NEW.actor_id, COALESCE((SELECT principal_id FROM owner WHERE id = 1), ''),
      COALESCE((SELECT since_ms FROM hall_effect_held WHERE effect_id = NEW.id), CAST(ROUND((julianday(NEW.created_at) - 2440587.5) * 86400000.0) AS INTEGER)),
      (SELECT seen_ms FROM hall_seen WHERE kind = 'effect' AND item_id = NEW.id),
      CAST(ROUND((julianday(COALESCE(NEW.decided_at, NEW.updated_at)) - 2440587.5) * 86400000.0) AS INTEGER),
      CASE NEW.status WHEN 'rejected' THEN 'rejected' WHEN 'canceled' THEN 'withdrawn' ELSE 'approved' END);
  END;
  -- QC-h1-12: each helper's runs per agent and day, the Hall's own (helper_runs and helpers aren't exported): the map's
  -- helper lines survive an export and restore. Ids and counts only (no helper name: it is shown from the Square's row).
  CREATE TABLE hall_helper_days (
    day TEXT NOT NULL,
    helper_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    runs INTEGER NOT NULL,
    PRIMARY KEY (day, helper_id, agent_id)
  ) WITHOUT ROWID;
  CREATE TRIGGER hall_helper_day AFTER INSERT ON helper_runs BEGIN
    INSERT INTO hall_helper_days (day, helper_id, agent_id, runs) VALUES (substr(NEW.started_at, 1, 10), NEW.helper_id, NEW.agent_id, 1)
      ON CONFLICT(day, helper_id, agent_id) DO UPDATE SET runs = runs + 1;
  END;
  INSERT INTO hall_helper_days (day, helper_id, agent_id, runs)
    SELECT substr(started_at, 1, 10), helper_id, agent_id, COUNT(*) FROM helper_runs WHERE true GROUP BY 1, 2, 3
    ON CONFLICT(day, helper_id, agent_id) DO UPDATE SET runs = excluded.runs;
`;

/** H2's tables, for export and restore (appended to HALL_TABLES). */
// hall_effect_held goes too (QC-b3-3): an effect held again after its approval failed is a new wait, told apart from the
// earlier decision only by it; restore cancels held effects after every table is in.
export const HEALTH_TABLES = ['hall_findings', 'hall_reports', 'hall_anti_jobs', 'hall_wake_fails', 'hall_helper_days', 'hall_effect_held'] as const;
