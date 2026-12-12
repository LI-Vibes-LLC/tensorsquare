// TensorHall H5 (migration 61 in db.ts): A/B comparisons and their blind pairs, the agents' own usage
// reports, and each agent's billing type. Free text (a comparison's title, a version's brief and label, a report's model
// and effort) is screened with findSecrets before it is stored (H-5); a report is the agent's claim and is shown as one.

export const HALL_COMPARE_MIGRATION = `
  -- The version a run tests, beyond its agent (entry_id): a brief put before the task's instruction (H5 "the words").
  ALTER TABLE hall_runs ADD COLUMN brief TEXT;

  CREATE TABLE hall_comparisons (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    -- agent: A and B are two agents; words: A and B are two briefs (either may be empty).
    kind TEXT NOT NULL CHECK (kind IN ('agent','words')),
    a_label TEXT NOT NULL,
    b_label TEXT NOT NULL,
    -- JSON { entry_id } or { brief }.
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
  CREATE INDEX hall_comparisons_created ON hall_comparisons (created_ms);
  CREATE INDEX hall_runs_comparison ON hall_runs (comparison_id) WHERE comparison_id IS NOT NULL;

  -- One task's repeat in a comparison: its two runs, and which side is shown on the left (drawn at random, kept).
  CREATE TABLE hall_ab_pairs (
    comparison_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    rep INTEGER NOT NULL,
    a_run TEXT NOT NULL,
    b_run TEXT NOT NULL,
    left_side TEXT NOT NULL CHECK (left_side IN ('a','b')),
    PRIMARY KEY (comparison_id, task_id, rep)
  ) WITHOUT ROWID;
  CREATE INDEX hall_ab_pairs_a ON hall_ab_pairs (a_run);
  CREATE INDEX hall_ab_pairs_b ON hall_ab_pairs (b_run);

  -- What an agent says it used (hall_report_usage): its claim, bounded, never trusted as measured.
  CREATE TABLE hall_usage_reports (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    request_id TEXT,
    thread_id TEXT,
    model TEXT,
    effort TEXT,
    tokens_in INTEGER,
    tokens_out INTEGER,
    minutes REAL,
    created_ms INTEGER NOT NULL
  );
  CREATE INDEX hall_usage_reports_agent ON hall_usage_reports (agent_id, created_ms);
  CREATE INDEX hall_usage_reports_thread ON hall_usage_reports (thread_id) WHERE thread_id IS NOT NULL;
  CREATE INDEX hall_usage_reports_request ON hall_usage_reports (request_id) WHERE request_id IS NOT NULL;

  -- How an agent is paid for, as the owner says (no row: subscription for an assistant, not known for a bot).
  CREATE TABLE hall_agent_billing (
    agent_id TEXT PRIMARY KEY,
    billing TEXT NOT NULL CHECK (billing IN ('subscription','api','unknown')),
    updated_at TEXT NOT NULL
  );
`;

/** H5's tables, in restore order (appended to HALL_BENCH_TABLES' list in export and restore). */
export const HALL_COMPARE_TABLES = ['hall_comparisons', 'hall_ab_pairs', 'hall_usage_reports', 'hall_agent_billing'] as const;
