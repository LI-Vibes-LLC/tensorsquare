// TensorHall H6 (Improve): migration 63, and its QC round h6 migration 64 (db.ts).
//
//  - hall_suggestions: one card per suggestion: its kind, layer, the finding it answers, the card's five parts
//    (`card`: what was seen, what is suggested, the exact change as before and after, why this layer, how it will be
//    measured), its state, and once applied, what was measured before and after ("did it work"). Text in a card is
//    the Hall's own words, setting values the owner already has (a schedule's prompt), or an analyst's screened proposal.
//  - hall_suggestion_nevers: "Never": no more of this kind for this subject.

export const HALL_IMPROVE_MIGRATION = `
  CREATE TABLE hall_suggestions (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL,
    kind TEXT NOT NULL,
    layer INTEGER NOT NULL CHECK (layer BETWEEN 1 AND 8),
    subject_id TEXT NOT NULL,
    finding_id TEXT,
    source TEXT NOT NULL CHECK (source IN ('detector','analyst')),
    tested INTEGER NOT NULL DEFAULT 0,
    card TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('new','applied','measured','undone','snoozed','never','gone')),
    created_ms INTEGER NOT NULL,
    state_ms INTEGER NOT NULL,
    snooze_until_ms INTEGER,
    applied_ms INTEGER,
    baseline TEXT,
    result TEXT CHECK (result IS NULL OR result IN ('better','no_change','worse')),
    measured TEXT,
    undone_ms INTEGER
  );
  CREATE INDEX hall_suggestions_state ON hall_suggestions (state, created_ms);
  CREATE INDEX hall_suggestions_key ON hall_suggestions (key, state);
  CREATE TABLE hall_suggestion_nevers (
    kind TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    PRIMARY KEY (kind, subject_id)
  ) WITHOUT ROWID;

  -- QC round h2 (fixes to H1's and H2's tables, here because migrations 57 and 58 are gated):
  -- QC-h2-5: every query the detectors' snapshot runs is indexed (work results by author and time, failed deliveries by
  -- time, work items by last change, reviews by work item).
  CREATE INDEX hall_qc_work_results_author ON work_results (author_id, created_at);
  CREATE INDEX hall_qc_work_items_updated ON work_items (updated_at);
  CREATE INDEX hall_qc_work_reviews_work ON work_reviews (work_id, verdict);
  CREATE INDEX hall_hops_failed ON hall_hops (ended_ms) WHERE outcome = 'failed';
  CREATE INDEX hall_hops_from ON hall_hops (from_id, created_ms);
  -- QC-h2-6: old loops pruned by index.
  CREATE INDEX hall_loops_end ON hall_loops (end_ms);
  -- QC-h2-6: a day's rollups rebuilt in bounded chunks into these, then published in one go; a generation on the dirty
  -- days, so a change while a day is being rebuilt brings it back after the rebuild is published (QC-h2-7 likewise).
  CREATE TABLE hall_dirty_days_v2 (day TEXT PRIMARY KEY, gen INTEGER NOT NULL DEFAULT 1);
  INSERT INTO hall_dirty_days_v2 (day) SELECT day FROM hall_dirty_days;
  DROP TABLE hall_dirty_days;
  ALTER TABLE hall_dirty_days_v2 RENAME TO hall_dirty_days;
  CREATE TABLE hall_day_build (
    day TEXT PRIMARY KEY,
    gen INTEGER NOT NULL,
    at_ms INTEGER NOT NULL,
    message_id TEXT NOT NULL,
    recipient_id TEXT NOT NULL,
    edges TEXT NOT NULL,
    agents TEXT NOT NULL
  );
  -- QC-h2-7: a conversation's loops rebuilt beside the published ones, swapped in when complete.
  CREATE TABLE hall_loops_build (
    thread_id TEXT NOT NULL,
    a_id TEXT NOT NULL,
    b_id TEXT NOT NULL,
    start_ms INTEGER NOT NULL,
    end_ms INTEGER NOT NULL,
    turns INTEGER NOT NULL,
    rounds INTEGER NOT NULL,
    ended TEXT NOT NULL,
    approx INTEGER NOT NULL,
    PRIMARY KEY (thread_id, a_id, b_id, start_ms)
  ) WITHOUT ROWID;
  -- QC-h2-18: each wake-up try with its own time, as it happens.
  CREATE TABLE hall_wake_tries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    ok INTEGER NOT NULL
  );
  CREATE INDEX hall_wake_tries_at ON hall_wake_tries (at_ms);
  -- QC-h2-2, -3: the deny rules anti-jobs depend on. hall_managed_rules: a rule the Hall added to an agent (and the
  -- agent's revision when it last touched them), so only a rule the Hall added, unchanged since, is ever taken back;
  -- hall_anti_job_rules: which active anti-job needs which rule on which agent, so removing one never defeats another.
  CREATE TABLE hall_managed_rules (
    agent_id TEXT NOT NULL,
    rule TEXT NOT NULL,
    rev TEXT NOT NULL,
    PRIMARY KEY (agent_id, rule)
  ) WITHOUT ROWID;
  CREATE TABLE hall_anti_job_rules (
    anti_job_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    rule TEXT NOT NULL,
    PRIMARY KEY (anti_job_id, agent_id, rule)
  ) WITHOUT ROWID;
  CREATE INDEX hall_anti_job_rules_rule ON hall_anti_job_rules (agent_id, rule);
`;

const edgeCols = `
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
    PRIMARY KEY (day, from_id, to_id, kind)`;
const EDGE = 'day, from_id, to_id, kind, hops, answered, returned, read, delivered, waiting, failed, rejected, expired, declined, canceled, held, approx, bytes';
const HIST = 'day, from_id, to_id, kind, measure, bucket, n';
const LOOP = 'thread_id, a_id, b_id, start_ms, end_ms, turns, rounds, ended, approx';
const news = (cols: string) =>
  cols
    .split(', ')
    .map((c) => `NEW.${c}`)
    .join(', ');

/**
 * A table published in two slots (QC-h6-5): readers see the view, which shows each key's live slot (slot 0, "_a", unless
 * the pointer table says 1); a rebuild fills the other slot in bounded transactions and publishes by changing one pointer
 * row. Writes to the view (restore, tests, the demo) go to the key's live slot.
 */
const slotted = (view: string, cols: string, key: string, live: string) => `
  CREATE VIEW ${view} AS
    SELECT ${cols} FROM ${view}_a x WHERE NOT EXISTS (SELECT 1 FROM ${live} l WHERE l.${key} = x.${key} AND l.slot = 1)
    UNION ALL
    SELECT ${cols
      .split(', ')
      .map((c) => `y.${c}`)
      .join(', ')} FROM ${view}_b y JOIN ${live} l ON l.${key} = y.${key} AND l.slot = 1;
  CREATE TRIGGER ${view}_insert INSTEAD OF INSERT ON ${view} BEGIN
    INSERT OR REPLACE INTO ${view}_a (${cols}) SELECT ${news(cols)} WHERE COALESCE((SELECT slot FROM ${live} WHERE ${key} = NEW.${key}), 0) = 0;
    INSERT OR REPLACE INTO ${view}_b (${cols}) SELECT ${news(cols)} WHERE (SELECT slot FROM ${live} WHERE ${key} = NEW.${key}) = 1;
  END;`;

/** The needs of anti-jobs that have none recorded (an H2 anti-job, at upgrade or after restoring an H2 export): bounded. */
export const LEGACY_NEEDS = `
  INSERT OR IGNORE INTO hall_rule_needs (needer, agent_id, rule)
    SELECT j.id, json_extract(e.value, '$.agent_id'),
           json_array(json_extract(e.value, '$.rule.effect'), json_extract(e.value, '$.rule.action'), json_extract(e.value, '$.rule.target'))
    FROM (SELECT id, rules_added FROM hall_anti_jobs WHERE removed_ms IS NULL AND json_valid(rules_added) AND rules_added != '[]'
            AND NOT EXISTS (SELECT 1 FROM hall_rule_needs n WHERE n.needer = hall_anti_jobs.id) LIMIT 500) j, json_each(j.rules_added) e
    WHERE json_extract(e.value, '$.agent_id') IS NOT NULL AND json_extract(e.value, '$.rule.effect') = 'deny';`;

// QC round h6, appended after H6's migration (not renumbered): every write the Hall's background work makes is bounded
// by construction, and denies know who needs them. hall-bounds.test.ts checks each query and write against its bound.
export const HALL_IMPROVE_QC_MIGRATION = `
  -- QC-h6-4: the keyset cursors are index ranges (the cursor is the lower bound, never the day's or the thread's start).
  CREATE INDEX hall_hops_keyset ON hall_hops (created_ms, message_id, recipient_id);
  DROP INDEX hall_hops_created;
  CREATE INDEX hall_hops_thread_keyset ON hall_hops (thread_id, created_ms, message_id, recipient_id);
  DROP INDEX hall_hops_thread;
  -- What the did-it-work watch and the weekly check read, by index (QC-h6-13, -15; the bound matrix).
  CREATE INDEX hall_hops_to ON hall_hops (recipient_id, created_ms);
  CREATE INDEX hall_owner_time_pair ON hall_owner_time (from_id, to_id, decided_ms);
  CREATE INDEX hall_findings_first ON hall_findings (first_ms);
  CREATE INDEX hall_findings_state_ms ON hall_findings (state, state_ms);
  CREATE INDEX hall_findings_last ON hall_findings (state, last_ms);
  CREATE INDEX hall_wake_tries_agent ON hall_wake_tries (agent_id, ok, at_ms);
  CREATE INDEX hall_anti_jobs_active ON hall_anti_jobs (removed_ms);

  -- QC-h6-5: day rollups and loops in two slots each, published by a pointer. The existing tables become slot 0 as they
  -- are (a rename: nothing copied).
  ALTER TABLE hall_edge_days RENAME TO hall_edge_days_a;
  CREATE TABLE hall_edge_days_b (${edgeCols}
  ) WITHOUT ROWID;
  ALTER TABLE hall_edge_hist RENAME TO hall_edge_hist_a;
  CREATE TABLE hall_edge_hist_b (
    day TEXT NOT NULL,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    measure TEXT NOT NULL CHECK (measure IN ('pickup','answer','owner_wait','round_trip')),
    bucket INTEGER NOT NULL,
    n INTEGER NOT NULL,
    PRIMARY KEY (day, from_id, to_id, kind, measure, bucket)
  ) WITHOUT ROWID;
  CREATE TABLE hall_day_live (day TEXT PRIMARY KEY, slot INTEGER NOT NULL CHECK (slot IN (0, 1))) WITHOUT ROWID;
  ${slotted('hall_edge_days', EDGE, 'day', 'hall_day_live')}
  ${slotted('hall_edge_hist', HIST, 'day', 'hall_day_live')}
  ALTER TABLE hall_loops RENAME TO hall_loops_a;
  CREATE TABLE hall_loops_b (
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
  CREATE INDEX hall_loops_b_start ON hall_loops_b (start_ms);
  CREATE INDEX hall_loops_b_pair ON hall_loops_b (a_id, b_id, start_ms);
  CREATE INDEX hall_loops_b_end ON hall_loops_b (end_ms);
  CREATE TABLE hall_loop_live (thread_id TEXT PRIMARY KEY, slot INTEGER NOT NULL CHECK (slot IN (0, 1))) WITHOUT ROWID;
  ${slotted('hall_loops', LOOP, 'thread_id', 'hall_loop_live')}
  -- A rebuild's place: which slot it fills, whether it is still clearing that slot, and its cursor. (A rebuild under way
  -- when this runs starts again: its dirty mark is still there.)
  DROP TABLE hall_loops_build;
  DROP TABLE hall_day_build;
  CREATE TABLE hall_day_build (
    day TEXT PRIMARY KEY,
    gen INTEGER NOT NULL,
    slot INTEGER NOT NULL CHECK (slot IN (0, 1)),
    phase TEXT NOT NULL CHECK (phase IN ('clear','build')),
    at_ms INTEGER NOT NULL,
    message_id TEXT NOT NULL,
    recipient_id TEXT NOT NULL
  ) WITHOUT ROWID;
  DROP TABLE hall_loop_state;
  CREATE TABLE hall_loop_state (
    thread_id TEXT PRIMARY KEY,
    gen INTEGER NOT NULL,
    slot INTEGER NOT NULL CHECK (slot IN (0, 1)),
    phase TEXT NOT NULL CHECK (phase IN ('clear','build')),
    at_ms INTEGER NOT NULL,
    message_id TEXT NOT NULL,
    recipient_id TEXT NOT NULL,
    state TEXT NOT NULL
  ) WITHOUT ROWID;

  -- QC-h6-2, -3, -9: who needs each deny the Hall manages. A needer is an anti-job (haj_) or an applied suggestion (hsg_);
  -- a deny is taken back only when nobody needs it, the Hall added it, and the agent is as the Hall left it.
  CREATE TABLE hall_rule_needs (
    needer TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    rule TEXT NOT NULL,
    PRIMARY KEY (needer, agent_id, rule)
  ) WITHOUT ROWID;
  CREATE INDEX hall_rule_needs_rule ON hall_rule_needs (agent_id, rule);
  INSERT OR IGNORE INTO hall_rule_needs (needer, agent_id, rule)
    SELECT r.anti_job_id, r.agent_id, r.rule FROM hall_anti_job_rules r JOIN hall_anti_jobs j ON j.id = r.anti_job_id WHERE j.removed_ms IS NULL;
  DROP TABLE hall_anti_job_rules;
  -- QC-h6-9: anti-jobs made on H2 kept the denies they added in rules_added: each is needed (and, with no record of
  -- whether the agent changed since, never taken back by the Hall: removing the anti-job leaves it and says so).
  ${LEGACY_NEEDS}

  -- QC-h6-10: each routine's runs kept with their times (schedule_runs keeps only its last 50), 60 days.
  CREATE TABLE hall_schedule_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    schedule_id TEXT NOT NULL,
    at_ms INTEGER NOT NULL
  );
  CREATE INDEX hall_schedule_runs_of ON hall_schedule_runs (schedule_id, at_ms);
  CREATE INDEX hall_schedule_runs_at ON hall_schedule_runs (at_ms);
  CREATE TRIGGER hall_schedule_run_kept AFTER INSERT ON schedule_runs WHEN NEW.state = 'sent' BEGIN
    INSERT INTO hall_schedule_runs (schedule_id, at_ms) VALUES (NEW.schedule_id, CAST(ROUND((julianday(NEW.at) - 2440587.5) * 86400000) AS INTEGER));
  END;
  INSERT INTO hall_schedule_runs (schedule_id, at_ms)
    SELECT schedule_id, CAST(ROUND((julianday(at) - 2440587.5) * 86400000) AS INTEGER) FROM schedule_runs WHERE state = 'sent' AND at IS NOT NULL;
`;

/** H6's tables, for export and restore (appended to HALL_TABLES). The slotted views export their live rows. */
export const IMPROVE_TABLES = ['hall_suggestions', 'hall_suggestion_nevers', 'hall_wake_tries', 'hall_managed_rules', 'hall_rule_needs', 'hall_schedule_runs'] as const;
