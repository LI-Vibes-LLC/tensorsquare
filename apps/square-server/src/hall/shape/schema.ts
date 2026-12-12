// TensorHall H3 (Shape): floor plans, their contracts and what enforces them (migration 59 in db.ts).
//
// The send path reads only hall_thread_caps, hall_edge_caps and hall_ladders (hall/shape/gate.ts).
// Text held here is the owner's own words (a plan's name and notes, a role's label, a loop's label and brief, project
// names), each screened with findSecrets before it is stored (H-5); no message text.

export const SHAPE_MIGRATION = `
  -- A plan: its name and state; its versions hold the document (hall.plan/1). active_version: the version applied now.
  CREATE TABLE hall_plans (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    template TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('draft','active','retired')),
    latest_version INTEGER NOT NULL,
    -- Every save adds one (QC-h3-10): a save names the revision its edits began from.
    rev INTEGER NOT NULL DEFAULT 1,
    active_version INTEGER,
    created_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL
  );
  -- A version: the document; once applied, the exact settings it changed with their earlier values (changes), and the
  -- version that was active before it (replaced_version), which Undo makes active again.
  CREATE TABLE hall_plan_versions (
    plan_id TEXT NOT NULL REFERENCES hall_plans(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    doc TEXT NOT NULL,
    saved_ms INTEGER NOT NULL,
    applied_ms INTEGER,
    undone_ms INTEGER,
    replaced_version INTEGER,
    changes TEXT,
    PRIMARY KEY (plan_id, version)
  );
  -- A loop contract in force (a loop of an active plan): who writes, who reviews, its stop condition, caps and wake.
  CREATE TABLE hall_plan_loops (
    id TEXT PRIMARY KEY,
    plan_id TEXT NOT NULL,
    label TEXT NOT NULL,
    brief TEXT NOT NULL,
    writer_id TEXT NOT NULL,
    reviewer_id TEXT NOT NULL,
    members TEXT NOT NULL,
    stop TEXT NOT NULL CHECK (stop IN ('reviewer_accepts','check_passes','owner_done','round_cap')),
    round_cap INTEGER NOT NULL CHECK (round_cap BETWEEN 1 AND 20),
    minutes_cap INTEGER NOT NULL CHECK (minutes_cap BETWEEN 5 AND 240),
    daily_cap INTEGER NOT NULL CHECK (daily_cap BETWEEN 1 AND 24),
    wake TEXT NOT NULL CHECK (wake IN ('run_now','schedule','event')),
    wake_at TEXT,
    step_down INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active','paused')),
    paused_ms INTEGER,
    next_ms INTEGER,
    noted_ms INTEGER
  );
  CREATE INDEX hall_plan_loops_plan ON hall_plan_loops (plan_id);
  CREATE INDEX hall_plan_loops_due ON hall_plan_loops (wake, next_ms);
  -- Every run of a loop (the run log, always on): its conversation, start, end and why it ended.
  CREATE TABLE hall_loop_runs (
    id TEXT PRIMARY KEY,
    loop_id TEXT NOT NULL,
    plan_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    -- Who wrote, reviewed and took part, and what ends it, as they were when the run began (QC-h3-2): a later version of
    -- the loop never changes who may accept or read this run.
    writer_id TEXT NOT NULL,
    reviewer_id TEXT NOT NULL,
    members TEXT NOT NULL,
    stop TEXT NOT NULL,
    started_by TEXT NOT NULL CHECK (started_by IN ('owner','schedule','event')),
    started_ms INTEGER NOT NULL,
    ended_ms INTEGER,
    end_reason TEXT CHECK (end_reason IN ('accepted','check','owner_done','owner_stopped','round_cap','time_cap','plan_changed')),
    verdict TEXT CHECK (verdict IN ('good','failed')),
    noted_ms INTEGER
  );
  CREATE INDEX hall_loop_runs_loop ON hall_loop_runs (loop_id, started_ms);
  CREATE INDEX hall_loop_runs_thread ON hall_loop_runs (thread_id);
  -- The run going now, if any (QC-h3-13): found without reading the loop's history.
  CREATE INDEX hall_loop_runs_open ON hall_loop_runs (loop_id) WHERE ended_ms IS NULL;
  -- A capped conversation (a loop run; a bench run, H4): turns allowed and used, its deadline; for a bench run, its
  -- members (a delivery to anyone else is held). Read by the gate by its thread id.
  CREATE TABLE hall_thread_caps (
    thread_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('loop','bench')),
    ref_id TEXT NOT NULL,
    turns_allowed INTEGER NOT NULL,
    turns_used INTEGER NOT NULL DEFAULT 0,
    deadline_ms INTEGER NOT NULL,
    members TEXT,
    reached_ms INTEGER,
    closed_ms INTEGER
  ) WITHOUT ROWID;
  CREATE INDEX hall_thread_caps_open ON hall_thread_caps (closed_ms, deadline_ms);
  -- A pair's daily cap under an active plan (one plan per pair), today's count, and the event-woken loop it opens.
  CREATE TABLE hall_edge_caps (
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    plan_id TEXT NOT NULL,
    daily_cap INTEGER,
    day TEXT,
    count INTEGER NOT NULL DEFAULT 0,
    opens_loop TEXT,
    PRIMARY KEY (from_id, to_id)
  ) WITHOUT ROWID;
  CREATE INDEX hall_edge_caps_plan ON hall_edge_caps (plan_id);
  -- A fan-out node's trust ladder: rung 1 (one question open at a time), 2 (three), 3 (ten).
  CREATE TABLE hall_ladders (
    agent_id TEXT PRIMARY KEY,
    plan_id TEXT NOT NULL,
    rung INTEGER NOT NULL CHECK (rung BETWEEN 1 AND 3),
    since_ms INTEGER NOT NULL,
    stepped_ms INTEGER,
    noted_ms INTEGER
  );
  CREATE INDEX hall_ladders_plan ON hall_ladders (plan_id);
  -- The runs a ladder counts: verified (the owner marked it good, a reviewer accepted, a check passed) or failed.
  CREATE TABLE hall_ladder_runs (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    rung INTEGER NOT NULL,
    ref TEXT NOT NULL,
    verified INTEGER NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('owner','loop','bench')),
    at_ms INTEGER NOT NULL,
    UNIQUE (agent_id, ref)
  );
  CREATE INDEX hall_ladder_runs_agent ON hall_ladder_runs (agent_id, at_ms);
  -- The gate's refusals, counted after the send's transaction has rolled back (integration 1: H2's detector 12 reads the
  -- rung refusals). Who was refused, what refused them, when; never the message.
  CREATE TABLE hall_refusals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('rung','thread_cap','edge_cap','loop','bench')),
    at_ms INTEGER NOT NULL
  );
  CREATE INDEX hall_refusals_agent ON hall_refusals (kind, agent_id, at_ms);
`;

/** H3's tables, in the order a restore inserts them (backup/export.ts TABLES, backup/restore.ts ORDER). */
export const SHAPE_TABLES = ['hall_plans', 'hall_plan_versions', 'hall_plan_loops', 'hall_loop_runs', 'hall_thread_caps', 'hall_edge_caps', 'hall_ladders', 'hall_ladder_runs', 'hall_refusals'] as const;
