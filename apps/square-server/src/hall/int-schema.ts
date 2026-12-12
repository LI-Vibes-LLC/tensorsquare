// TensorHall integration 4: migration 65 (db.ts). Indexes that keep the plans', the bench's and research's
// background work bounded (hall-bounds.test.ts): each minute's recovery and rate-limit checks start
// from what is live (an open or contained bench thread, a live trial, a run waiting to finish), never from history.
export const HALL_INT_MIGRATION = `
  CREATE INDEX hall_runs_finalize ON hall_runs (finalize_pending) WHERE finalize_pending = 1;
  CREATE INDEX hall_bench_threads_open ON hall_bench_threads (open);
  CREATE INDEX hall_bench_threads_contain ON hall_bench_threads (contain_until_ms);
  CREATE INDEX hall_trials_state ON hall_trials (state);
`;

// TensorHall H8 (plans as an A/B kind, "stricter-or-equal only"): migration 66 (db.ts). A comparison
// may be of two plan versions ('plan'); each run keeps the rules its version adds inside its own thread
// (hall_runs.plan_rules), and its bench thread carries them for the one send check (hall_bench_threads.rules). The kind's
// CHECK changes, so hall_comparisons is rebuilt as it was with 'plan' added (nothing references it by key).
export const HALL_PLAN_AB_MIGRATION = `
  CREATE TABLE hall_comparisons_v66 (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    -- agent: two agents; words: two briefs (either may be empty); plan: two plan versions (either may be the Square as
    -- it is), each at least as strict as the Square's settings now.
    kind TEXT NOT NULL CHECK (kind IN ('agent','words','plan')),
    a_label TEXT NOT NULL,
    b_label TEXT NOT NULL,
    -- JSON { entry_id }, { brief } or { plan_id, version }.
    a_spec TEXT NOT NULL,
    b_spec TEXT NOT NULL,
    task_ids TEXT NOT NULL,
    repeats INTEGER NOT NULL CHECK (repeats IN (1, 3)),
    state TEXT NOT NULL CHECK (state IN ('open','canceled')),
    parent_id TEXT,
    created_by TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    canceled_ms INTEGER
  );
  INSERT INTO hall_comparisons_v66 (id, title, kind, a_label, b_label, a_spec, b_spec, task_ids, repeats, state, parent_id, created_by, created_ms, canceled_ms)
    SELECT id, title, kind, a_label, b_label, a_spec, b_spec, task_ids, repeats, state, parent_id, created_by, created_ms, canceled_ms FROM hall_comparisons;
  DROP TABLE hall_comparisons;
  ALTER TABLE hall_comparisons_v66 RENAME TO hall_comparisons;
  CREATE INDEX hall_comparisons_created ON hall_comparisons (created_ms);
  ALTER TABLE hall_runs ADD COLUMN plan_rules TEXT;
  ALTER TABLE hall_bench_threads ADD COLUMN rules TEXT;
`;

/**
 * Migration 67 (TensorHall broad QC round 5, QC-b5-9): a loop that ends "when an automatic check passes" says which check
 * (JSON, resolved to the Square's agents: { kind: 'answered' } or { kind: 'handoff_returned', agent_id }), kept with the
 * loop in force and with each run as it began (one snapshot, QC-b5-3). Null for every other way a loop ends.
 */
export const HALL_LOOP_CHECK_MIGRATION = `
  ALTER TABLE hall_plan_loops ADD COLUMN check_json TEXT;
  ALTER TABLE hall_loop_runs ADD COLUMN check_json TEXT;
`;

/**
 * Migration 68 (end-to-end QC round 1).
 * - M1-12: each helper's finished runs and their minutes per agent and day, in the Hall's own rollup (helper_runs isn't
 *   exported): the costs page's helper minutes survive an export and restore. Counted when a run ends (or is recorded
 *   ended), on the day it started; what is already there is counted once now.
 * - M1-10: artifact files a restore knowingly couldn't bring back (the export left them out: a picture not screened, a
 *   file holding a credential, one unavailable when it was made). Named by the restored Square but absent by design, so
 *   a later backup isn't refused for them; any other missing file still is. A file put back later is checked as usual.
 */
export const RESTORE_ABSENT_MIGRATION = `
  ALTER TABLE hall_helper_days ADD COLUMN ended_runs INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE hall_helper_days ADD COLUMN ended_ms INTEGER NOT NULL DEFAULT 0;
  DROP TRIGGER hall_helper_day;
  CREATE TRIGGER hall_helper_day AFTER INSERT ON helper_runs BEGIN
    INSERT INTO hall_helper_days (day, helper_id, agent_id, runs, ended_runs, ended_ms)
      VALUES (substr(NEW.started_at, 1, 10), NEW.helper_id, NEW.agent_id, 1,
        CASE WHEN NEW.ended_at IS NULL THEN 0 ELSE 1 END,
        CASE WHEN NEW.ended_at IS NULL THEN 0 ELSE MAX(0, CAST(ROUND((julianday(NEW.ended_at) - julianday(NEW.started_at)) * 86400000.0) AS INTEGER)) END)
      ON CONFLICT(day, helper_id, agent_id) DO UPDATE SET runs = runs + 1, ended_runs = ended_runs + excluded.ended_runs, ended_ms = ended_ms + excluded.ended_ms;
  END;
  CREATE TRIGGER hall_helper_day_ended AFTER UPDATE OF ended_at ON helper_runs WHEN OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL BEGIN
    INSERT INTO hall_helper_days (day, helper_id, agent_id, runs, ended_runs, ended_ms)
      VALUES (substr(NEW.started_at, 1, 10), NEW.helper_id, NEW.agent_id, 0, 1, MAX(0, CAST(ROUND((julianday(NEW.ended_at) - julianday(NEW.started_at)) * 86400000.0) AS INTEGER)))
      ON CONFLICT(day, helper_id, agent_id) DO UPDATE SET ended_runs = ended_runs + 1, ended_ms = ended_ms + excluded.ended_ms;
  END;
  UPDATE hall_helper_days SET
    ended_runs = (SELECT COUNT(*) FROM helper_runs r WHERE substr(r.started_at, 1, 10) = hall_helper_days.day AND r.helper_id = hall_helper_days.helper_id AND r.agent_id = hall_helper_days.agent_id AND r.ended_at IS NOT NULL),
    ended_ms = (SELECT COALESCE(SUM(MAX(0, CAST(ROUND((julianday(r.ended_at) - julianday(r.started_at)) * 86400000.0) AS INTEGER))), 0) FROM helper_runs r WHERE substr(r.started_at, 1, 10) = hall_helper_days.day AND r.helper_id = hall_helper_days.helper_id AND r.agent_id = hall_helper_days.agent_id AND r.ended_at IS NOT NULL);
  CREATE TABLE restore_absent_artifacts (
    sha256 TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    recorded_at TEXT NOT NULL
  ) WITHOUT ROWID;
`;

/**
 * Migration 69 (end-to-end QC round 2).
 * - M2-12: a helper run's own time (elapsed_ms: what the helper measured, bounded by its lease), which its Hall minutes
 *   are counted from; a run recorded before has none, and counts from its start to its end as before.
 * - M2-22: an index for the judgings' queue, read from where the last pass stopped.
 * - M2-6: the message a hand-off was handed back with, so a loop's check counts the return only once it has reached the
 *   hand-off's sender (not while it is held).
 */
export const ROUND2_MIGRATION = `
  ALTER TABLE helper_runs ADD COLUMN elapsed_ms INTEGER;
  ALTER TABLE message_handoffs ADD COLUMN return_message_id TEXT;
  -- M2-22: the judgings' queue, read a page at a time from where the last pass stopped.
  CREATE INDEX hall_judgings_queue ON hall_judgings (state, created_ms, id);
  DROP TRIGGER hall_helper_day;
  DROP TRIGGER hall_helper_day_ended;
  CREATE TRIGGER hall_helper_day AFTER INSERT ON helper_runs BEGIN
    INSERT INTO hall_helper_days (day, helper_id, agent_id, runs, ended_runs, ended_ms)
      VALUES (substr(NEW.started_at, 1, 10), NEW.helper_id, NEW.agent_id, 1,
        CASE WHEN NEW.ended_at IS NULL THEN 0 ELSE 1 END,
        CASE WHEN NEW.ended_at IS NULL THEN 0 ELSE COALESCE(NEW.elapsed_ms, MAX(0, CAST(ROUND((julianday(NEW.ended_at) - julianday(NEW.started_at)) * 86400000.0) AS INTEGER))) END)
      ON CONFLICT(day, helper_id, agent_id) DO UPDATE SET runs = runs + 1, ended_runs = ended_runs + excluded.ended_runs, ended_ms = ended_ms + excluded.ended_ms;
  END;
  CREATE TRIGGER hall_helper_day_ended AFTER UPDATE OF ended_at ON helper_runs WHEN OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL BEGIN
    INSERT INTO hall_helper_days (day, helper_id, agent_id, runs, ended_runs, ended_ms)
      VALUES (substr(NEW.started_at, 1, 10), NEW.helper_id, NEW.agent_id, 0, 1, COALESCE(NEW.elapsed_ms, MAX(0, CAST(ROUND((julianday(NEW.ended_at) - julianday(NEW.started_at)) * 86400000.0) AS INTEGER))))
      ON CONFLICT(day, helper_id, agent_id) DO UPDATE SET ended_runs = ended_runs + 1, ended_ms = ended_ms + excluded.ended_ms;
  END;
`;

/**
 * Migration 70 (end-to-end QC round 3).
 * - M3-15: the Hall map's helper minutes (hall_agent_days, hall/see/schema.ts) count a run's own time, as Costs does
 *   (elapsed_ms, migration 69), not its end's arrival; days whose runs carry that time are counted again from them.
 */
export const ROUND3_MIGRATION = `
  DROP TRIGGER hall_helper_end;
  CREATE TRIGGER hall_helper_end AFTER UPDATE OF ended_at ON helper_runs WHEN OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL BEGIN
    INSERT INTO hall_agent_days (day, agent_id, helper_minutes)
      VALUES (substr(NEW.started_at, 1, 10), NEW.agent_id, COALESCE(CAST(NEW.elapsed_ms / 60000.0 + 0.5 AS INTEGER), MAX(0, CAST((julianday(NEW.ended_at) - julianday(NEW.started_at)) * 1440 + 0.5 AS INTEGER))))
      ON CONFLICT(day, agent_id) DO UPDATE SET helper_minutes = helper_minutes + excluded.helper_minutes;
  END;
  UPDATE hall_agent_days SET helper_minutes = (
      SELECT COALESCE(SUM(CASE WHEN r.ended_at IS NULL THEN 0 ELSE COALESCE(CAST(r.elapsed_ms / 60000.0 + 0.5 AS INTEGER), MAX(0, CAST((julianday(r.ended_at) - julianday(r.started_at)) * 1440 + 0.5 AS INTEGER))) END), 0)
      FROM helper_runs r WHERE substr(r.started_at, 1, 10) = hall_agent_days.day AND r.agent_id = hall_agent_days.agent_id)
    WHERE EXISTS (SELECT 1 FROM helper_runs r WHERE r.elapsed_ms IS NOT NULL AND substr(r.started_at, 1, 10) = hall_agent_days.day AND r.agent_id = hall_agent_days.agent_id);
`;
