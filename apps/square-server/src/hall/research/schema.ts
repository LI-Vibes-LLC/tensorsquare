// TensorHall H7 (migration 62 in db.ts): the analyst's jobs, experiments and their trial log, and the
// suggestion drafts they end in (the seam to H6's suggestion cards). A job's result is the analyst's untrusted words:
// checked against its playbook's schema, screened, stored as text (H-5, H-6).

export const HALL_RESEARCH_MIGRATION = `
  CREATE TABLE hall_jobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('prompt_fix')),
    -- The playbook the job follows, as name@version.
    playbook TEXT NOT NULL,
    -- What the analyst is given (JSON): the owner's own screened words and numbers.
    inputs TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued','taken','done','rejected','canceled')),
    analyst_id TEXT,
    budget_entry_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    lease_until_ms INTEGER,
    -- The validated result (JSON), or why it was refused.
    result TEXT,
    note TEXT,
    subject_kind TEXT NOT NULL CHECK (subject_kind IN ('experiment')),
    subject_id TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    taken_ms INTEGER,
    done_ms INTEGER
  );
  CREATE INDEX hall_jobs_state ON hall_jobs (state, created_ms);
  CREATE INDEX hall_jobs_subject ON hall_jobs (subject_kind, subject_id);

  CREATE TABLE hall_experiments (
    id TEXT PRIMARY KEY,
    goal TEXT NOT NULL,
    -- brief: the words before each task; agent: which agent does the tasks.
    variable TEXT NOT NULL CHECK (variable IN ('brief','agent')),
    -- Visible tasks (trials) and held-out tasks (the final score only), JSON arrays.
    task_ids TEXT NOT NULL,
    held_ids TEXT NOT NULL,
    -- Version specs (JSON { brief } or { entry_id }): where it started and the best so far.
    baseline TEXT NOT NULL,
    best TEXT NOT NULL,
    best_trial_id TEXT,
    max_trials INTEGER NOT NULL,
    trials_run INTEGER NOT NULL DEFAULT 0,
    stall INTEGER NOT NULL DEFAULT 0,
    use_analyst INTEGER NOT NULL DEFAULT 0,
    -- blocked: it couldn't go on (its final score couldn't start); it says why in result (QC-h7-11).
    state TEXT NOT NULL CHECK (state IN ('running','waiting','final','done','stopped','blocked')),
    final_comparison_id TEXT,
    -- The end (JSON): the final score and the label.
    result TEXT,
    created_by TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    ended_ms INTEGER
  );
  CREATE INDEX hall_experiments_state ON hall_experiments (state);

  -- Every candidate and every trial, kept or discarded (the full log). proposed: an analyst's idea the owner hasn't
  -- approved; queued: waiting its turn; running: its comparison is under way; kept, discarded; skipped: the caps came first.
  CREATE TABLE hall_trials (
    id TEXT PRIMARY KEY,
    experiment_id TEXT NOT NULL,
    n INTEGER,
    source TEXT NOT NULL CHECK (source IN ('owner','analyst')),
    spec TEXT NOT NULL,
    -- For an analyst's rewrite: the failures it says it addresses (its words, screened).
    addresses TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL CHECK (state IN ('proposed','queued','running','kept','discarded','skipped','dropped')),
    comparison_id TEXT,
    passes_best INTEGER,
    passes_candidate INTEGER,
    -- Why a candidate wasn't tried (QC-h7-10), in plain words.
    note TEXT,
    created_ms INTEGER NOT NULL,
    ended_ms INTEGER
  );
  CREATE INDEX hall_trials_experiment ON hall_trials (experiment_id, created_ms);
  -- One comparison per trial, and one final evaluation per experiment (QC-h7-6).
  CREATE UNIQUE INDEX hall_trials_comparison ON hall_trials (comparison_id) WHERE comparison_id IS NOT NULL;
  CREATE UNIQUE INDEX hall_experiments_final ON hall_experiments (final_comparison_id) WHERE final_comparison_id IS NOT NULL;

  -- The seam to H6's suggestion cards (lane A): what an experiment found, as an exact change, never applied here.
  CREATE TABLE hall_suggestion_drafts (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL CHECK (source IN ('experiment','analyst')),
    kind TEXT NOT NULL CHECK (kind IN ('prompt_fix','agent_for_tasks')),
    subject_kind TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    title TEXT NOT NULL,
    -- Numbers and ids behind it (JSON).
    evidence TEXT NOT NULL,
    change_before TEXT NOT NULL,
    change_after TEXT NOT NULL,
    label TEXT NOT NULL CHECK (label IN ('tested','untested idea')),
    created_ms INTEGER NOT NULL
  );
  CREATE INDEX hall_suggestion_drafts_subject ON hall_suggestion_drafts (subject_kind, subject_id);
`;

/** H7's tables, in restore order (export TABLES, restore ORDER). */
export const HALL_RESEARCH_TABLES = ['hall_experiments', 'hall_trials', 'hall_jobs', 'hall_suggestion_drafts'] as const;
