// TensorHall H1 (See): migration 57 (db.ts). Numbers and ids only, as every Hall telemetry table (H-5).
//
//  - hall_loops: back-and-forth between two parties in one conversation, one row per run of turns (hall/see/loops.ts).
//  - hall_seen: when the owner first had something that waits for them on screen (the attention beacon, hall/see/seen.ts).
//  - hall_bank_days: each agent's TensorBank reads and saves through the Square, per UTC day (memory traffic).
//  - hall_layout: where the owner put the map's nodes (and, from H3, a plan's).
//  - hall_owner_time, rebuilt: besides held messages, an effect (an action through a connection) and a change card wait
//    for the owner too, so human review time counts them. Their triggers record the decision in the same
//    transaction as it, with INSERT OR IGNORE: nothing they do can fail the decision they record.
//  - hall_agent_days' wake and helper columns (H0 left them 0): triggers on wake_events and helper_runs.
//  - The histogram buckets changed (hall/ingest.ts BUCKETS_MS): every rollup day is marked to be rebuilt.

/** A TEXT time the Square wrote (ISO 8601) as ms, or null. */
const ms = (col: string) => `CAST(ROUND((julianday(${col}) - 2440587.5) * 86400000.0) AS INTEGER)`;
const OWNER = `(SELECT principal_id FROM owner WHERE id = 1)`;
const EFFECT_DECISION = `CASE NEW.status WHEN 'rejected' THEN 'rejected' WHEN 'canceled' THEN 'withdrawn' ELSE 'approved' END`;
const CARD_DECISION = `CASE NEW.status WHEN 'applied' THEN 'approved' WHEN 'declined' THEN 'declined' ELSE 'lapsed' END`;

export const HALL_SEE_MIGRATION = `
  CREATE TABLE hall_loops (
    thread_id TEXT NOT NULL,
    a_id TEXT NOT NULL,
    b_id TEXT NOT NULL,
    start_ms INTEGER NOT NULL,
    end_ms INTEGER NOT NULL,
    turns INTEGER NOT NULL,
    rounds INTEGER NOT NULL,
    ended TEXT NOT NULL CHECK (ended IN ('stopped','answered','open')),
    approx INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (thread_id, a_id, b_id, start_ms)
  ) WITHOUT ROWID;
  CREATE INDEX hall_loops_start ON hall_loops (start_ms);
  CREATE INDEX hall_loops_pair ON hall_loops (a_id, b_id, start_ms);
  -- Conversations whose hops changed (written by these triggers on every path that writes a hop), for loops to rebuild.
  CREATE TABLE hall_dirty_threads (thread_id TEXT PRIMARY KEY);
  CREATE TRIGGER hall_hop_new AFTER INSERT ON hall_hops BEGIN
    INSERT OR IGNORE INTO hall_dirty_threads (thread_id) VALUES (NEW.thread_id);
  END;
  CREATE TRIGGER hall_hop_changed AFTER UPDATE ON hall_hops BEGIN
    INSERT OR IGNORE INTO hall_dirty_threads (thread_id) VALUES (NEW.thread_id);
  END;
  INSERT OR IGNORE INTO hall_dirty_threads (thread_id) SELECT DISTINCT thread_id FROM hall_hops;

  CREATE TABLE hall_seen (
    kind TEXT NOT NULL CHECK (kind IN ('held_message','effect','change_card')),
    item_id TEXT NOT NULL,
    seen_ms INTEGER NOT NULL,
    PRIMARY KEY (kind, item_id)
  ) WITHOUT ROWID;
  CREATE INDEX hall_seen_at ON hall_seen (seen_ms);

  CREATE TABLE hall_bank_days (
    day TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    reads INTEGER NOT NULL DEFAULT 0,
    saves INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, agent_id)
  ) WITHOUT ROWID;

  CREATE TABLE hall_layout (
    view TEXT NOT NULL,
    node_id TEXT NOT NULL,
    x REAL NOT NULL,
    y REAL NOT NULL,
    updated_ms INTEGER NOT NULL,
    PRIMARY KEY (view, node_id)
  ) WITHOUT ROWID;

  CREATE TABLE hall_owner_time_v2 (
    message_id TEXT NOT NULL,
    recipient_id TEXT NOT NULL,
    item TEXT NOT NULL CHECK (item IN ('held_message','effect','change_card')),
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    wait_from_ms INTEGER NOT NULL,
    seen_ms INTEGER,
    decided_ms INTEGER NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('released','rejected','withdrawn','approved','declined','lapsed')),
    PRIMARY KEY (message_id, recipient_id)
  ) WITHOUT ROWID;
  INSERT INTO hall_owner_time_v2 SELECT message_id, recipient_id, item, from_id, to_id, wait_from_ms, seen_ms, decided_ms, decision FROM hall_owner_time;
  DROP TABLE hall_owner_time;
  ALTER TABLE hall_owner_time_v2 RENAME TO hall_owner_time;
  CREATE INDEX hall_owner_time_decided ON hall_owner_time (decided_ms);

  -- An effect decided (held, then anything else) and a change card decided (open, then anything else).
  CREATE TRIGGER hall_owner_effect AFTER UPDATE OF status ON effects WHEN OLD.status = 'held' AND NEW.status != 'held' BEGIN
    INSERT OR IGNORE INTO hall_owner_time (message_id, recipient_id, item, from_id, to_id, wait_from_ms, seen_ms, decided_ms, decision)
    VALUES (NEW.id, '', 'effect', NEW.actor_id, COALESCE(${OWNER}, ''), ${ms('NEW.created_at')},
      (SELECT seen_ms FROM hall_seen WHERE kind = 'effect' AND item_id = NEW.id), ${ms('COALESCE(NEW.decided_at, NEW.updated_at)')}, ${EFFECT_DECISION});
  END;
  CREATE TRIGGER hall_owner_card AFTER UPDATE OF status ON change_cards WHEN OLD.status = 'open' AND NEW.status != 'open' BEGIN
    INSERT OR IGNORE INTO hall_owner_time (message_id, recipient_id, item, from_id, to_id, wait_from_ms, seen_ms, decided_ms, decision)
    VALUES (NEW.id, '', 'change_card', NEW.principal_id, COALESCE(${OWNER}, ''), ${ms('NEW.created_at')},
      (SELECT seen_ms FROM hall_seen WHERE kind = 'change_card' AND item_id = NEW.id), ${ms(`COALESCE(NEW.decided_at, CASE WHEN NEW.status = 'expired' THEN NEW.expires_at END, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`)}, ${CARD_DECISION});
  END;

  -- Wake-ups that ended after at least one try (sent: the last try worked; dropped: none did), on the day of the last try.
  CREATE TRIGGER hall_wake_done AFTER UPDATE OF state ON wake_events WHEN OLD.state = 'pending' AND NEW.state IN ('sent','dropped') AND NEW.attempts > 0 BEGIN
    INSERT INTO hall_agent_days (day, agent_id, wake_attempts, wake_failures)
      SELECT strftime('%Y-%m-%d', NEW.next_ms / 1000, 'unixepoch'), s.principal_id, NEW.attempts, CASE WHEN NEW.state = 'sent' THEN NEW.attempts - 1 ELSE NEW.attempts END
      FROM wake_subscriptions s WHERE s.id = NEW.subscription_id
      ON CONFLICT(day, agent_id) DO UPDATE SET wake_attempts = wake_attempts + excluded.wake_attempts, wake_failures = wake_failures + excluded.wake_failures;
  END;
  -- Desktop helper runs: counted as they start, their minutes as they end, on the day they started.
  CREATE TRIGGER hall_helper_start AFTER INSERT ON helper_runs BEGIN
    INSERT INTO hall_agent_days (day, agent_id, helper_runs) VALUES (substr(NEW.started_at, 1, 10), NEW.agent_id, 1)
      ON CONFLICT(day, agent_id) DO UPDATE SET helper_runs = helper_runs + 1;
  END;
  CREATE TRIGGER hall_helper_end AFTER UPDATE OF ended_at ON helper_runs WHEN OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL BEGIN
    INSERT INTO hall_agent_days (day, agent_id, helper_minutes) VALUES (substr(NEW.started_at, 1, 10), NEW.agent_id, MAX(0, CAST((julianday(NEW.ended_at) - julianday(NEW.started_at)) * 1440 + 0.5 AS INTEGER)))
      ON CONFLICT(day, agent_id) DO UPDATE SET helper_minutes = helper_minutes + excluded.helper_minutes;
  END;

  -- What is already there: helper runs, wake-ups that ended (kept 7 days), effects and cards already decided.
  INSERT INTO hall_agent_days (day, agent_id, helper_runs, helper_minutes)
    SELECT substr(started_at, 1, 10), agent_id, COUNT(*), SUM(CASE WHEN ended_at IS NULL THEN 0 ELSE MAX(0, CAST((julianday(ended_at) - julianday(started_at)) * 1440 + 0.5 AS INTEGER)) END)
    FROM helper_runs WHERE true GROUP BY 1, 2
    ON CONFLICT(day, agent_id) DO UPDATE SET helper_runs = helper_runs + excluded.helper_runs, helper_minutes = helper_minutes + excluded.helper_minutes;
  INSERT INTO hall_agent_days (day, agent_id, wake_attempts, wake_failures)
    SELECT strftime('%Y-%m-%d', e.next_ms / 1000, 'unixepoch'), s.principal_id, SUM(e.attempts), SUM(CASE WHEN e.state = 'sent' THEN e.attempts - 1 ELSE e.attempts END)
    FROM wake_events e JOIN wake_subscriptions s ON s.id = e.subscription_id WHERE e.state IN ('sent','dropped') AND e.attempts > 0 GROUP BY 1, 2
    ON CONFLICT(day, agent_id) DO UPDATE SET wake_attempts = wake_attempts + excluded.wake_attempts, wake_failures = wake_failures + excluded.wake_failures;
  INSERT OR IGNORE INTO hall_owner_time (message_id, recipient_id, item, from_id, to_id, wait_from_ms, seen_ms, decided_ms, decision)
    SELECT id, '', 'effect', actor_id, COALESCE(${OWNER}, ''), ${ms('created_at')}, NULL, ${ms('COALESCE(decided_at, updated_at)')},
      CASE status WHEN 'rejected' THEN 'rejected' WHEN 'canceled' THEN 'withdrawn' ELSE 'approved' END
    FROM effects WHERE status != 'held' AND decided_at IS NOT NULL;
  INSERT OR IGNORE INTO hall_owner_time (message_id, recipient_id, item, from_id, to_id, wait_from_ms, seen_ms, decided_ms, decision)
    SELECT id, '', 'change_card', principal_id, COALESCE(${OWNER}, ''), ${ms('created_at')}, NULL, ${ms('COALESCE(decided_at, expires_at)')},
      CASE status WHEN 'applied' THEN 'approved' WHEN 'declined' THEN 'declined' ELSE 'lapsed' END
    FROM change_cards WHERE status != 'open';

  INSERT OR IGNORE INTO hall_dirty_days (day) SELECT DISTINCT day FROM hall_edge_days;
`;

/**
 * H1's tables, for export and restore (appended to HALL_TABLES). Not hall_dirty_threads: a working list the hop triggers
 * fill again as a restore writes the hops (exporting it would collide with what they write).
 */
/** H1's tables for export and restore: loops as their two slots and pointer (QC-h6-5; the hall_loops view reads them). */
export const SEE_TABLES = ['hall_loop_live', 'hall_loops_a', 'hall_loops_b', 'hall_seen', 'hall_bank_days', 'hall_layout'] as const;
