// TensorHall's test bench (H4: migration 60 in db.ts). Tasks and task sets, runs, the threads a run or a
// judging is contained to and their members, grades, the failure list, the owner's marks on real threads, and "good at"
// notes. Every free-text column (a task's words, a note, a category, a judge's reason) is screened with findSecrets and
// redacted before it is stored (H-5); the run's own words stay in the Square's messages, where they always were.
//
// The send path reads only hall_bench_threads and hall_bench_members (hall/bench/sendcheck.ts), by primary key or index.

export const HALL_BENCH_MIGRATION = `
  CREATE TABLE hall_task_sets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    -- The agent that grades this set's runs against each task's "good result" (never the agent under test).
    judge_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE hall_tasks (
    id TEXT PRIMARY KEY,
    set_id TEXT NOT NULL REFERENCES hall_task_sets(id),
    title TEXT NOT NULL,
    instruction TEXT NOT NULL,
    entry_id TEXT,
    -- Other agents that may take part in a run (JSON array of ids): the run's members besides the owner and the entry.
    others TEXT NOT NULL DEFAULT '[]',
    -- TensorBank record ids named in the question (JSON array).
    records TEXT NOT NULL DEFAULT '[]',
    good_result TEXT NOT NULL DEFAULT '',
    -- State checks (JSON array of { kind, ... }: hall/bench/checks.ts).
    checks TEXT NOT NULL DEFAULT '[]',
    skill TEXT,
    held_out INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL CHECK (state IN ('draft','ready','archived')),
    source_kind TEXT NOT NULL CHECK (source_kind IN ('owner','thread','handoff','work')),
    source_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX hall_tasks_set ON hall_tasks (set_id, state);

  -- One run of one task. version: what was under test ('current' until H5's comparisons name versions).
  CREATE TABLE hall_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES hall_tasks(id),
    version TEXT NOT NULL DEFAULT 'current',
    comparison_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('queued','running','ended','canceled')),
    entry_id TEXT NOT NULL,
    vendor TEXT NOT NULL,
    thread_id TEXT,
    ask_message_id TEXT,
    request_id TEXT,
    budget_entry_id TEXT,
    queued_ms INTEGER NOT NULL,
    started_ms INTEGER,
    ended_ms INTEGER,
    turns INTEGER NOT NULL DEFAULT 0,
    -- How it ended: answered, declined, cut_off_turns, cut_off_time, not_picked_up, failed (couldn't start), canceled.
    end_reason TEXT,
    -- The run's verdict as it stands (the owner's over the checks', the checks' over the judge's): pass, fail or null.
    verdict TEXT CHECK (verdict IN ('pass','fail')),
    -- The task as it was when the run was queued (JSON: title, instruction, records, others, good result, checks, skill):
    -- a run starts, is checked, judged and counted by this, never by later edits (QC-h4-10).
    task_json TEXT,
    -- Set with a run's end, in the same transaction; cleared once its checks, verdict and judging are done (QC-h7-12).
    finalize_pending INTEGER NOT NULL DEFAULT 0,
    queued_by TEXT NOT NULL
  );
  CREATE INDEX hall_runs_state ON hall_runs (state, queued_ms);
  CREATE INDEX hall_runs_task ON hall_runs (task_id, queued_ms);
  CREATE UNIQUE INDEX hall_runs_thread ON hall_runs (thread_id) WHERE thread_id IS NOT NULL;

  -- A judge's grading of one run: a question in a thread of its own, contained like a run.
  CREATE TABLE hall_judgings (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES hall_runs(id),
    judge_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued','asked','graded','unreadable','ended','failed')),
    -- Why it couldn't be asked, when it couldn't (QC-h4-17).
    note TEXT,
    thread_id TEXT,
    ask_message_id TEXT,
    request_id TEXT,
    budget_entry_id TEXT,
    created_ms INTEGER NOT NULL,
    started_ms INTEGER,
    ended_ms INTEGER
  );
  CREATE UNIQUE INDEX hall_judgings_run ON hall_judgings (run_id);
  CREATE INDEX hall_judgings_state ON hall_judgings (state);

  -- The threads the bench contains (a run's, a judging's) and who is in each. open: 1 while its run or judging is under
  -- way; once closed, no agent's message in it is accepted.
  CREATE TABLE hall_bench_threads (
    thread_id TEXT PRIMARY KEY,
    role TEXT NOT NULL CHECK (role IN ('run','judging')),
    ref_id TEXT NOT NULL,
    open INTEGER NOT NULL,
    max_turns INTEGER NOT NULL,
    -- No agent's message is accepted after this (QC-h4-3), checked in the send transaction.
    deadline_ms INTEGER NOT NULL,
    -- After it closes, its members stay contained until this (QC-h4-4): work they were already given can't act outside.
    contain_until_ms INTEGER
  );
  CREATE TABLE hall_bench_members (
    thread_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    PRIMARY KEY (thread_id, principal_id)
  ) WITHOUT ROWID;
  CREATE INDEX hall_bench_members_principal ON hall_bench_members (principal_id);

  -- A push to an agent in bench work answered HTTP 429 (QC-h4-8, QC-h4-9): noted once, so its vendor is held once and a
  -- run is refunded only if nothing was delivered.
  CREATE TABLE hall_rate_signals (
    message_id TEXT NOT NULL,
    recipient_id TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    PRIMARY KEY (message_id, recipient_id)
  ) WITHOUT ROWID;

  -- Effects a member asked for during its run: recorded ended, never carried out.
  CREATE TABLE hall_run_effects (
    effect_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    at_ms INTEGER NOT NULL
  );
  CREATE INDEX hall_run_effects_thread ON hall_run_effects (thread_id);

  CREATE TABLE hall_grades (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES hall_runs(id),
    grader TEXT NOT NULL CHECK (grader IN ('owner','check','judge')),
    grader_id TEXT,
    verdict TEXT NOT NULL CHECK (verdict IN ('pass','fail')),
    -- owner: their note; check: which check (its words, built here); judge: its reason (untrusted, cut, screened).
    note TEXT NOT NULL DEFAULT '',
    category TEXT,
    created_ms INTEGER NOT NULL,
    superseded_ms INTEGER
  );
  CREATE INDEX hall_grades_run ON hall_grades (run_id, grader);

  -- The owner's marks on real threads: "this went well" or "this went wrong", for an agent (and optionally a skill).
  CREATE TABLE hall_thread_marks (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    went TEXT NOT NULL CHECK (went IN ('well','wrong')),
    note TEXT NOT NULL DEFAULT '',
    skill TEXT,
    created_ms INTEGER NOT NULL,
    removed_ms INTEGER
  );
  CREATE INDEX hall_thread_marks_agent ON hall_thread_marks (agent_id, skill);

  -- The failure list: a failed run, or a real thread the owner marked as gone wrong. Where it began: an agent (to_id null)
  -- or an edge (from agent_id to to_id). The category is the owner's own words.
  CREATE TABLE hall_failures (
    id TEXT PRIMARY KEY,
    run_id TEXT,
    mark_id TEXT,
    thread_id TEXT,
    agent_id TEXT NOT NULL,
    to_id TEXT,
    category TEXT,
    note TEXT NOT NULL DEFAULT '',
    created_ms INTEGER NOT NULL,
    removed_ms INTEGER
  );
  CREATE UNIQUE INDEX hall_failures_run ON hall_failures (run_id) WHERE run_id IS NOT NULL;
  CREATE INDEX hall_failures_created ON hall_failures (created_ms);

  -- "Good at" notes the owner keeps. source 'owner': their own word (tries and passes as they set them). source 'bench' or
  -- 'real': a row exists only once the owner removed that line; it then counts from since_ms on.
  CREATE TABLE hall_agent_notes (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    skill TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('bench','real','owner')),
    tries INTEGER NOT NULL DEFAULT 0,
    passes INTEGER NOT NULL DEFAULT 0,
    since_ms INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    UNIQUE (agent_id, skill, source)
  );
`;

/** The bench's tables, in the order a restore inserts them (backup/export.ts TABLES and backup/restore.ts ORDER). */
export const HALL_BENCH_TABLES = [
  'hall_task_sets',
  'hall_tasks',
  'hall_runs',
  'hall_judgings',
  'hall_bench_threads',
  'hall_bench_members',
  'hall_run_effects',
  'hall_grades',
  'hall_thread_marks',
  'hall_failures',
  'hall_agent_notes',
  'hall_rate_signals',
] as const;
