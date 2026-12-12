import { afterEach, describe, expect, it } from 'vitest';
import { getPrincipal } from '../src/principals.js';
import { DAY_CHUNK, DAY_MS, DAY_WRITES_MAX, foldMarks, ingestBehind, INGEST_LIMITS, pruneOld, recomputeDirty, resetAfterRestore, runHallIngest, utcDay, walkMessages } from '../src/hall/ingest.js';
import { countBankCall, flushBankCounts } from '../src/hall/see/counters.js';
import { foldLoops, LOOP_LIMITS, LOOP_WRITES_MAX } from '../src/hall/see/loops.js';
import { applyFindings, FINDINGS_MAX, runDetectors } from '../src/hall/health/findings.js';
import { pruneWakeTries, recordWakeTry } from '../src/hall/health/wake.js';
import { runWeekly } from '../src/hall/health/weekly.js';
import { makeSuggestions, watchApplied } from '../src/hall/improve/suggestions.js';
import { METRICS, pruneScheduleRuns, readMetric, watchEnd } from '../src/hall/improve/measure.js';
import { runBenchPass } from '../src/hall/bench/runs.js';
import { runHallShape } from '../src/hall/shape/loops.js';
import { harness, type Harness } from './helpers.js';

// TensorHall QC round h6: the bound matrix, as a table. Every query and write the Hall's
// background work makes (the ingest, loop folding, rebuild and publish, the detectors' snapshot and their writes, the
// did-it-work watch, the weekly check, pruning, and the restore step; since integration 4 also the plans' sweep
// (hall_shape), the bench's pass with its comparisons, judging and research (hall_bench), and the plan seams H1, H2 and
// H6 read) is a row, with its bound:
//   key     looked up by a key (every index constraint an equality), one row or a few
//   cursor  a keyset cursor that is the index range's own lower bound, with a LIMIT
//   window  an index range over a bounded span of time (a week, 30 days, the quiet window, a watch), never a lifetime
//   limit   at most a fixed number of rows (LIMIT), read by index
//   roster  a table the size of the owner's roster (agents, schedules, pairs, connections, settings), named in `scans`
//   live    the rows in a live state (a queued or running run, an open thread, an asked judging, a running experiment),
//           found by that state's index: the night's budget and one-run-per-agent cap them, and they leave the state when
//           done, so history never counts (integration 4)
// The first test runs the background work over a Square with data and wraps the database's prepare and exec: every
// statement that runs must be a row, and each row's plan must have no whole-table scan but the ones it names (a covering
// index scan is a scan), a range where it says window or cursor, and a LIMIT where it says limit. The third does the
// same for the plans' and the bench's passes (rows marked drive2). The second test runs each write step once (budget 0:
// one transaction) over large data and checks the rows it changed against its bound.

type Bound = 'key' | 'cursor' | 'window' | 'limit' | 'roster' | 'live';
interface Row {
  id: string;
  step: string;
  match: RegExp;
  bound: Bound;
  /** Tables (or aliases) this row may scan whole: roster-sized only, each with why. */
  scans?: string[];
  /** What the statement itself must say for its bound (a cap inside a correlated subquery). */
  also?: RegExp;
  /** A statement not run by the drive below (its path needs an owner action or a state change): checked from this text. */
  sql?: string;
  /** Run by the third test's drive (the plans' and the bench's passes, integration 4), not the first's. */
  drive2?: boolean;
}

export const MATRIX: Row[] = [
  // ---- The ingest: messages (rowid cursor), their hops, marks, prune -------------------------------------------------
  { id: 'I1', step: 'walkMessages', match: /^SELECT rowid AS rid, id FROM messages WHERE rowid > \? ORDER BY rowid LIMIT \?$/, bound: 'cursor' },
  { id: 'I2', step: 'walkMessages', match: /^SELECT recipient_id FROM deliveries WHERE message_id = \?$/, bound: 'key' },
  { id: 'I3', step: 'ensureHop', match: /^SELECT 1 FROM hall_hops WHERE message_id = \? AND recipient_id = \?$/, bound: 'key' },
  { id: 'I4', step: 'ensureHop', match: /^SELECT rowid AS rid, thread_id, sender_id, kind, binding, hop, request_id, created_ms FROM messages WHERE id = \?$/, bound: 'key' },
  { id: 'I5', step: 'ensureHop', match: /^SELECT state, mode, updated_at, reviewed_at FROM deliveries WHERE message_id = \? AND recipient_id = \?$/, bound: 'key' },
  { id: 'I6', step: 'ensureHop', match: /^SELECT state, returned_at FROM message_handoffs WHERE message_id = \?$/, bound: 'key' },
  { id: 'I7', step: 'ensureHop', match: /^SELECT id, state, delivered_at, updated_ms, created_at FROM requests WHERE (ask_)?message_id = \? AND recipient_id = \?$/, bound: 'key' },
  { id: 'I8', step: 'ensureHop', match: /^SELECT COALESCE\(length\(CAST\(body AS BLOB\)\), 0\) AS n FROM message_versions WHERE message_id = \? AND kind = 'original'$/, bound: 'key' },
  { id: 'I9', step: 'ensureHop', match: /^SELECT 1 FROM principals WHERE id = \? AND kind IN \('owner','member'\)$/, bound: 'key' },
  { id: 'I10', step: 'ensureHop', match: /^INSERT OR IGNORE INTO hall_hops \(/, bound: 'key' },
  { id: 'I11', step: 'markDirty', match: /^INSERT INTO hall_dirty_days \(day\) VALUES \(\?\) ON CONFLICT\(day\) DO UPDATE SET gen = gen \+ 1$/, bound: 'key' },
  { id: 'I12', step: 'settings', match: /^(SELECT v FROM settings WHERE k = \?|INSERT INTO settings \(k, v, updated_at\) VALUES|DELETE FROM settings WHERE k IN \(\?, \?\)|DELETE FROM settings WHERE k = \?$)/, bound: 'key' },
  { id: 'I13', step: 'sinceRowid', match: /^SELECT (rowid AS rid, id|id) FROM messages (ORDER BY rowid DESC LIMIT 1|WHERE rowid <= \? ORDER BY rowid DESC LIMIT 1|WHERE rowid = \?|WHERE id = \?)$/, bound: 'key', scans: ['messages'], sql: 'SELECT rowid AS rid, id FROM messages ORDER BY rowid DESC LIMIT 1' },
  // In seq order (its rowid), so the scan stops at its LIMIT.
  { id: 'I14', step: 'foldMarks', match: /^SELECT \* FROM hall_marks ORDER BY seq LIMIT \?$/, bound: 'limit', scans: ['hall_marks'] },
  { id: 'I15', step: 'foldMarks', match: /^DELETE FROM hall_marks WHERE seq <= \?$/, bound: 'window' },
  { id: 'I16', step: 'applyMark', match: /^SELECT \* FROM hall_hops WHERE message_id = \? AND recipient_id = \?$/, bound: 'key' },
  { id: 'I17', step: 'applyMark', match: /^UPDATE hall_hops SET held_ms = \?, released_ms = \?/, bound: 'key' },
  { id: 'I18', step: 'applyMark', match: /^SELECT state FROM requests WHERE id = \?$/, bound: 'key', sql: 'SELECT state FROM requests WHERE id = ?' },
  { id: 'I19', step: 'applyMark', match: /^INSERT OR IGNORE INTO hall_owner_time /, bound: 'key', sql: "INSERT OR IGNORE INTO hall_owner_time (message_id, recipient_id, item, from_id, to_id, wait_from_ms, seen_ms, decided_ms, decision) VALUES (?, ?, ?, ?, ?, ?, (SELECT seen_ms FROM hall_seen WHERE kind = 'held_message' AND item_id = ? AND seen_ms <= ?), ?, ?)" },
  { id: 'I20', step: 'applyMark', match: /^INSERT INTO hall_agent_days \(day, agent_id, schedule_runs\)/, bound: 'key', sql: 'INSERT INTO hall_agent_days (day, agent_id, schedule_runs) VALUES (?, ?, 1) ON CONFLICT(day, agent_id) DO UPDATE SET schedule_runs = schedule_runs + 1' },
  { id: 'I21', step: 'pruneOld', match: /^DELETE FROM hall_hops WHERE \(message_id, recipient_id\) IN \(SELECT message_id, recipient_id FROM hall_hops WHERE created_ms < \? LIMIT \?\)$/, bound: 'limit' },
  { id: 'I22', step: 'pruneOld', match: /^DELETE FROM hall_stops WHERE id IN \(SELECT id FROM hall_stops WHERE at_ms < \? LIMIT \?\)$/, bound: 'limit' },
  { id: 'I23', step: 'ingestBehind', match: /^SELECT 1 FROM (messages WHERE rowid > \?|hall_marks|hall_dirty_days|hall_dirty_threads|hall_loop_state|hall_day_build) LIMIT 1$/, bound: 'limit', scans: ['hall_marks', 'hall_dirty_days', 'hall_dirty_threads', 'hall_loop_state', 'hall_day_build'] },
  // ---- Day rollups: the chunked rebuild into the hidden slot, published by a pointer -----------------------------------
  { id: 'D1', step: 'recomputeDirty', match: /^SELECT day, gen FROM hall_dirty_days WHERE day > \? ORDER BY day LIMIT 1$/, bound: 'cursor' },
  { id: 'D2', step: 'rebuildDayChunk', match: /^SELECT gen, slot, phase, at_ms, message_id, recipient_id FROM hall_day_build WHERE day = \?$/, bound: 'key' },
  { id: 'D3', step: 'rebuildDayChunk', match: /^(INSERT INTO hall_day_build|UPDATE hall_day_build SET|DELETE FROM hall_day_build WHERE day = \?)/, bound: 'key' },
  { id: 'D4', step: 'rebuildDayChunk', match: /^SELECT slot FROM hall_day_live WHERE day = \?$/, bound: 'key' },
  { id: 'D5', step: 'rebuildDayChunk', match: /^DELETE FROM hall_edge_(days|hist)_[ab] WHERE \(day, from_id, to_id, kind(, measure, bucket)?\) IN \(SELECT .* WHERE day = \? LIMIT \?\)$/, bound: 'limit' },
  { id: 'D6', step: 'rebuildDayChunk', match: /^SELECT \* FROM hall_hops WHERE \(created_ms, message_id, recipient_id\) > \(\?, \?, \?\) AND created_ms < \? ORDER BY created_ms, message_id, recipient_id LIMIT \?$/, bound: 'cursor' },
  { id: 'D7', step: 'rebuildDayChunk', match: /^INSERT INTO hall_edge_(days|hist)_[ab] \(/, bound: 'key' },
  { id: 'D8', step: 'rebuildDayChunk', match: /^INSERT INTO hall_day_live \(day, slot\)/, bound: 'key' },
  { id: 'D9', step: 'rebuildDayChunk', match: /^DELETE FROM hall_dirty_days WHERE day = \?( AND gen = \?)?$/, bound: 'key' },
  { id: 'D10', step: 'resetAfterRestore', match: /^SELECT 1 FROM hall_edge_days_[ab] LIMIT 1$/, bound: 'limit', scans: ['hall_edge_days_a', 'hall_edge_days_b'] },
  { id: 'D11', step: 'resetAfterRestore', match: /^SELECT (MAX\(created_ms\) AS t FROM hall_hops|1 FROM hall_hops WHERE created_ms >= \? AND created_ms < \? LIMIT 1|COALESCE\(MAX\(rowid\), 0\) AS n FROM messages)$/, bound: 'key', sql: 'SELECT 1 FROM hall_hops WHERE created_ms >= ? AND created_ms < ? LIMIT 1' },
  { id: 'D12', step: 'resetAfterRestore', match: /^EXEC\s+INSERT OR IGNORE INTO hall_rule_needs/, bound: 'limit' },
  // ---- Loops: the chunked rebuild into the hidden slot, a pointer, pruning ---------------------------------------------
  { id: 'L1', step: 'foldLoops', match: /^SELECT thread_id, gen FROM hall_dirty_threads WHERE thread_id > \? ORDER BY thread_id LIMIT 1$/, bound: 'cursor' },
  { id: 'L2', step: 'foldLoops', match: /^SELECT id FROM principals WHERE kind IN \('owner','member'\)$/, bound: 'roster', scans: ['principals'] },
  { id: 'L3', step: 'rebuildChunk', match: /^(SELECT gen, slot, phase, at_ms, message_id, recipient_id, state FROM hall_loop_state WHERE thread_id = \?|INSERT INTO hall_loop_state|UPDATE hall_loop_state SET|DELETE FROM hall_loop_state WHERE thread_id = \?)/, bound: 'key' },
  { id: 'L4', step: 'rebuildChunk', match: /^SELECT slot FROM hall_loop_live WHERE thread_id = \?$/, bound: 'key' },
  { id: 'L5', step: 'rebuildChunk', match: /^DELETE FROM hall_loops_[ab] WHERE \(thread_id, a_id, b_id, start_ms\) IN \(SELECT thread_id, a_id, b_id, start_ms FROM hall_loops_[ab] WHERE thread_id = \? LIMIT \?\)$/, bound: 'limit' },
  { id: 'L6', step: 'rebuildChunk', match: /^SELECT message_id, from_id, recipient_id, created_ms, outcome, approx FROM hall_hops WHERE thread_id = \? AND \(created_ms, message_id, recipient_id\) > \(\?, \?, \?\) ORDER BY created_ms, message_id, recipient_id LIMIT \?$/, bound: 'cursor' },
  { id: 'L7', step: 'rebuildChunk', match: /^SELECT 1 FROM hall_stops WHERE thread_id = \? AND at_ms BETWEEN \? AND \? LIMIT 1$/, bound: 'window' },
  { id: 'L8', step: 'rebuildChunk', match: /^(INSERT OR REPLACE INTO hall_loops_[ab] |INSERT INTO hall_loop_live )/, bound: 'key' },
  { id: 'L9', step: 'rebuildChunk', match: /^DELETE FROM hall_dirty_threads WHERE thread_id = \? AND gen = \?$/, bound: 'key' },
  { id: 'L10', step: 'pruneLoops', match: /^DELETE FROM hall_loops_[ab] WHERE \(thread_id, a_id, b_id, start_ms\) IN \(SELECT thread_id, a_id, b_id, start_ms FROM hall_loops_[ab] WHERE end_ms < \? LIMIT \?\)$/, bound: 'limit' },
  { id: 'L11', step: 'foldLoops', match: /^DELETE FROM hall_seen WHERE \(kind, item_id\) IN \(SELECT kind, item_id FROM hall_seen WHERE seen_ms < \? LIMIT 2000\)$/, bound: 'limit' },
  // ---- Memory traffic, wake tries, routine runs ----------------------------------------------------------------------
  { id: 'C1', step: 'flushBankCounts', match: /^INSERT INTO hall_(bank|agent)_days \(day, agent_id, (reads|bank_calls)/, bound: 'key' },
  { id: 'C2', step: 'recordWakeTry', match: /^INSERT INTO hall_wake_tries \(agent_id, at_ms, ok\) VALUES/, bound: 'key' },
  { id: 'C3', step: 'pruneWakeTries', match: /^DELETE FROM hall_wake_tries WHERE id IN \(SELECT id FROM hall_wake_tries WHERE at_ms < \? ORDER BY at_ms LIMIT 2000\)$/, bound: 'limit' },
  { id: 'C4', step: 'pruneScheduleRuns', match: /^DELETE FROM hall_schedule_runs WHERE id IN \(SELECT id FROM hall_schedule_runs WHERE at_ms < \? ORDER BY at_ms LIMIT \?\)$/, bound: 'limit' },
  // ---- The detectors' snapshot (gather) and their writes ---------------------------------------------------------------
  { id: 'G1', step: 'gather', match: /^SELECT \* FROM principals WHERE workspace_id = \? ORDER BY/, bound: 'roster', scans: ['principals'] },
  { id: 'G2', step: 'gather', match: /^SELECT thread_id, a_id, b_id, start_ms, end_ms, turns, rounds, ended FROM hall_loops WHERE start_ms >= \? ORDER BY start_ms DESC LIMIT 2000$/, bound: 'window' },
  { id: 'G3', step: 'gather', match: /^SELECT 1 FROM hall_hops WHERE thread_id = \? AND kind = 'handoff' AND created_ms BETWEEN \? AND \? LIMIT 1$/, bound: 'window' },
  { id: 'G4', step: 'gather', match: /^SELECT 1 FROM work_results WHERE author_id = \? AND created_at BETWEEN \? AND \? LIMIT 1$/, bound: 'window' },
  { id: 'G5', step: 'gather', match: /^SELECT 1 FROM hall_bank_days WHERE day BETWEEN \? AND \? AND agent_id = \? AND saves > 0 LIMIT 1$/, bound: 'window' },
  { id: 'G6', step: 'gather', match: /^SELECT sender_id, thread_id, reason, at_ms FROM hall_stops WHERE at_ms >= \? ORDER BY at_ms LIMIT 5000$/, bound: 'window' },
  { id: 'G7', step: 'gather', match: /^SELECT recipient_id, ended_ms, thread_id FROM hall_hops WHERE outcome = 'failed' AND ended_ms >= \? ORDER BY ended_ms LIMIT 5000$/, bound: 'window' },
  { id: 'G8', step: 'gather', match: /^SELECT agent_id, at_ms, ok FROM hall_wake_tries WHERE at_ms >= \? ORDER BY at_ms LIMIT 20000$/, bound: 'window' },
  { id: 'G9', step: 'gather', match: /^SELECT id, name, principal_id, enabled, rule, time_zone, updated_at FROM schedules ORDER BY id LIMIT 500$/, bound: 'roster', scans: ['schedules'] },
  { id: 'G10', step: 'gather', match: /^SELECT COALESCE\(MAX\(n\), 0\) AS n FROM schedule_days WHERE schedule_id = \? AND day >= \?$/, bound: 'window' },
  { id: 'G11', step: 'gather', match: /^SELECT r\.at, r\.state, r\.notice_id, n\.read_at FROM schedule_runs r LEFT JOIN notices n ON n\.id = r\.notice_id WHERE r\.schedule_id = \? ORDER BY r\.due_ms DESC LIMIT 50$/, bound: 'limit' },
  { id: 'G12', step: 'gather', match: /^SELECT 1 FROM hall_hops WHERE from_id = \? AND created_ms > \? AND created_ms < \? LIMIT 1$/, bound: 'window' },
  { id: 'G13', step: 'gather', match: /^SELECT w\.id, w\.assignee_id, w\.reviewer_id, w\.state, \(SELECT COUNT\(\*\) FROM \(SELECT 1 FROM work_reviews r WHERE r\.work_id = w\.id AND r\.verdict = 'changes_requested' LIMIT 50\)\) AS cr FROM work_items w WHERE w\.updated_at >= \? ORDER BY w\.updated_at DESC LIMIT 2000$/, bound: 'window', also: /LIMIT 50\)\)/ },
  { id: 'G14', step: 'gather', match: /^SELECT o\.from_id, o\.to_id, COUNT\(\*\) AS items/, bound: 'window' },
  { id: 'G15', step: 'gather', match: /^SELECT to_id, bucket, SUM\(n\) AS n FROM hall_edge_hist WHERE day >= \? AND measure = 'pickup' AND kind != 'answer' GROUP BY to_id, bucket$/, bound: 'window' },
  { id: 'G16', step: 'gather', match: /^SELECT asker_id, COUNT\(\*\) AS n FROM \(SELECT asker_id FROM requests WHERE state IN \('held','queued','delivered','claimed','needs_input'\) LIMIT 5000\) GROUP BY asker_id$/, bound: 'limit' },
  { id: 'G17', step: 'gather', match: /^SELECT id, agent_id, enforce FROM hall_anti_jobs WHERE removed_ms IS NULL LIMIT 500$/, bound: 'limit' },
  { id: 'G18', step: 'gather', match: /^SELECT (from|to)_id AS agent_id, SUM\(hops\) AS n FROM hall_edge_days WHERE day >= \? GROUP BY (from|to)_id$/, bound: 'window' },
  { id: 'G19', step: 'gather', match: /^SELECT from_id, to_id, SUM\(hops\) AS hops FROM hall_edge_days WHERE day >= \? AND kind != 'answer' GROUP BY from_id, to_id$/, bound: 'window' },
  { id: 'G20', step: 'gather', match: /^SELECT from_id, to_id, mode FROM relationships LIMIT 5000$/, bound: 'roster', scans: ['relationships'] },
  { id: 'G21', step: 'gather', match: /^SELECT id, provider, agents, capabilities FROM connections WHERE status = 'connected' LIMIT 200$/, bound: 'roster', scans: ['connections'] },
  { id: 'F1', step: 'applyFindings', match: /^SELECT \* FROM hall_findings WHERE key = \?$/, bound: 'key' },
  { id: 'F2', step: 'applyFindings', match: /^(INSERT INTO hall_findings \(|UPDATE hall_findings SET (evidence|state = 'fixed'|suggestion_id))/, bound: 'key' },
  { id: 'F3', step: 'applyFindings', match: /^SELECT id, key FROM hall_findings WHERE state IN \('open', 'snoozed'\) LIMIT \?$/, bound: 'limit' },
  { id: 'F4', step: 'applyFindings', match: /^DELETE FROM hall_findings WHERE id IN \(SELECT id FROM hall_findings WHERE state IN \('fixed', 'dismissed'\) AND last_ms < \? LIMIT \?\)$/, bound: 'limit' },
  // ---- Suggestions after a detector run, and the did-it-work watch -----------------------------------------------------
  { id: 'S1', step: 'makeSuggestions', match: /^UPDATE hall_suggestions SET state = 'new', snooze_until_ms = NULL, state_ms = \? WHERE id IN \(SELECT id FROM hall_suggestions WHERE state = 'snoozed' AND snooze_until_ms <= \? LIMIT \?\)$/, bound: 'limit' },
  { id: 'S2', step: 'makeSuggestions', match: /^UPDATE hall_suggestions SET state = 'gone', state_ms = \? WHERE id IN \(SELECT s\.id FROM hall_suggestions s/, bound: 'limit' },
  { id: 'S3', step: 'makeSuggestions', match: /^SELECT \* FROM hall_suggestions WHERE state = 'new' AND source = 'detector' ORDER BY created_ms LIMIT \?$/, bound: 'limit' },
  { id: 'S4', step: 'makeSuggestions', match: /^SELECT \* FROM hall_findings WHERE state = 'open' ORDER BY id LIMIT \?$/, bound: 'limit' },
  { id: 'S5', step: 'makeSuggestions', match: /^(SELECT 1 FROM hall_suggestions WHERE id = \?|SELECT 1 FROM hall_suggestion_nevers WHERE kind = \? AND subject_id = \?|SELECT id FROM hall_suggestions WHERE key = \?|UPDATE hall_suggestions SET state = 'gone', state_ms = \? WHERE id = \? AND state = 'new'$|INSERT INTO hall_suggestions \()/, bound: 'key' },
  { id: 'S6', step: 'namesOf', match: /^SELECT (id, name FROM (principals|schedules)|principal_id FROM owner WHERE id = 1)$/, bound: 'roster', scans: ['principals', 'schedules'] },
  { id: 'S7', step: 'cardFor', match: /^SELECT (rev, enabled, runs_per_day, prompt FROM schedules WHERE id = \?|mode FROM relationships WHERE from_id = \? AND to_id = \?)$/, bound: 'key', sql: 'SELECT rev, enabled, runs_per_day, prompt FROM schedules WHERE id = ?' },
  { id: 'W1', step: 'watchApplied', match: /^SELECT \* FROM hall_suggestions WHERE state = 'applied' ORDER BY applied_ms LIMIT 200$/, bound: 'limit' },
  { id: 'W2', step: 'watchApplied', match: /^(UPDATE hall_suggestions SET state = 'measured'|INSERT OR IGNORE INTO bank_outbox )/, bound: 'key', sql: "UPDATE hall_suggestions SET state = 'measured', result = ?, measured = ?, state_ms = ? WHERE id = ? AND state = 'applied'" },
  { id: 'M1', step: 'readMetric', match: /^SELECT COUNT\(\*\) AS n FROM hall_loops WHERE a_id = \? AND b_id = \? AND start_ms >= \? AND start_ms < \?$/, bound: 'window' },
  { id: 'M2', step: 'readMetric', match: /^SELECT COUNT\(\*\) AS n FROM hall_hops WHERE (from_id = \? AND )?recipient_id = \? AND created_ms >= \? AND created_ms < \?( AND outcome = 'failed' AND ended_ms >= \? AND ended_ms < \?)?$/, bound: 'window' },
  { id: 'M3', step: 'readMetric', match: /^SELECT decided_ms - wait_from_ms AS w FROM hall_owner_time WHERE from_id = \? AND to_id = \? AND decided_ms >= \? AND decided_ms < \?/, bound: 'window' },
  { id: 'M4', step: 'readMetric', match: /^SELECT COUNT\(\*\) AS n FROM hall_wake_tries WHERE agent_id = \? AND ok = 0 AND at_ms >= \? AND at_ms < \?$/, bound: 'window' },
  { id: 'M5', step: 'readMetric', match: /^SELECT kind, created_ms, held_ms, released_ms, delivered_ms, read_ms, answered_ms, ended_ms, outcome FROM hall_hops WHERE recipient_id = \? AND created_ms >= \? AND created_ms < \? AND kind != 'answer' LIMIT 5000$/, bound: 'window' },
  { id: 'M6', step: 'readMetric', match: /^SELECT COUNT\(\*\) AS n FROM hall_schedule_runs WHERE schedule_id = \? AND at_ms >= \? AND at_ms < \?$/, bound: 'window' },
  { id: 'M7', step: 'readMetric', match: /^SELECT 1 FROM hall_findings WHERE key = \? AND first_ms <= \? AND \(state IN \('open','snoozed'\) OR state_ms > \?\)$/, bound: 'key' },
  { id: 'M8', step: 'watchEnd', match: /(ORDER BY (created_ms|decided_ms|at_ms|t) LIMIT 1 OFFSET 9)$/, bound: 'window' },
  // ---- The weekly check -----------------------------------------------------------------------------------------------
  { id: 'R1', step: 'runWeekly', match: /^SELECT 1 FROM hall_reports WHERE week = \?$/, bound: 'key' },
  // a4-12: activity inside the week reported, each by its own time index.
  { id: 'R2', step: 'runWeekly', match: /^SELECT 1 FROM (hall_hops WHERE created_ms >= \? AND created_ms < \?|hall_findings WHERE first_ms >= \? AND first_ms < \?|hall_owner_time WHERE decided_ms >= \? AND decided_ms < \?|hall_agent_days WHERE day >= \? AND day <= \?|hall_findings WHERE state IN \('fixed', 'dismissed'\) AND state_ms >= \? AND state_ms < \?|hall_stops WHERE at_ms >= \? AND at_ms < \?) LIMIT 1$/, bound: 'window' },
  { id: 'R3', step: 'weekOf', match: /^SELECT \* FROM hall_hops WHERE created_ms >= \? AND created_ms < \?( AND kind != 'answer')?$/, bound: 'window' },
  { id: 'R4', step: 'weekOf', match: /^SELECT message_id, item, wait_from_ms, seen_ms, decided_ms FROM hall_owner_time WHERE decided_ms >= \? AND decided_ms < \?/, bound: 'window' },
  { id: 'R5', step: 'buildWeekly', match: /^SELECT (id, detector, severity, subject_id|COUNT\(\*\) AS n) FROM hall_findings WHERE (first_ms >= \? AND first_ms < \?|state IN \('fixed', 'dismissed'\) AND state_ms >= \? AND state_ms < \?)/, bound: 'window' },
  { id: 'R6', step: 'buildWeekly', match: /^SELECT (severity, COUNT\(\*\) AS n FROM hall_findings WHERE state = 'open' GROUP BY severity|COUNT\(\*\) AS n FROM hall_suggestions WHERE state = 'new')$/, bound: 'key' },
  // hall_budget_holds: one row per model vendor (a handful).
  { id: 'R7', step: 'budgetMeter', match: /FROM hall_budget_(days|holds) WHERE (night = \?|week = \?|until_ms > \?)/, bound: 'key', scans: ['hall_budget_holds'] },
  // QC-b4-2: a vendor's participations tonight (runs it took part in without leading them), counted in admit() and the
  // meter, and given back with their run: one night's ledger by its index (at most a night's runs × their members).
  {
    id: 'R9',
    step: 'admit/budgetMeter/refund',
    match: /^(SELECT (COUNT\(\*\) AS n|vendor, COUNT\(\*\) AS n) FROM hall_budget_entries WHERE night = \? (AND vendor = \? )?AND kind = 'run' AND ref LIKE 'part:%'( GROUP BY vendor)?|DELETE FROM hall_budget_entries WHERE night = \? AND kind = 'run' AND ref = \?)$/,
    bound: 'key',
    drive2: true,
    sql: "DELETE FROM hall_budget_entries WHERE night = ? AND kind = 'run' AND ref = ?",
  },
  { id: 'R8', step: 'runWeekly', match: /^(INSERT INTO hall_reports |INSERT OR IGNORE INTO bank_outbox \(id, kind, title, body, data, created_at\) VALUES \(\?, 'hall_report')/, bound: 'key' },

  // ---- Integration 4: the plans in force, as H1's map, H2's detectors and H6's cards read them --------------------------
  // hall_plans and hall_plan_loops are the owner's own plans (a roster: made by hand, a handful), read to a LIMIT.
  { id: 'P1', step: 'plansForHealth', match: /^SELECT p\.id, (p\.name, )?v\.doc FROM hall_plans p JOIN hall_plan_versions v ON v\.plan_id = p\.id AND v\.version = p\.active_version WHERE p\.state = 'active' LIMIT 200$/, bound: 'limit', scans: ['p'] },
  { id: 'P2', step: 'plansForHealth', match: /^SELECT id, writer_id, reviewer_id FROM hall_plan_loops LIMIT 500$/, bound: 'limit', scans: ['hall_plan_loops'] },
  // Rung refusals in the last week, per agent on a ladder (hall_ladders: the plans' ladders, a roster).
  { id: 'P3', step: 'plansForHealth', match: /^SELECT r\.agent_id AS node, COUNT\(\*\) AS n FROM hall_ladders l CROSS JOIN hall_refusals r ON r\.kind = 'rung' AND r\.agent_id = l\.agent_id AND r\.at_ms > \? GROUP BY r\.agent_id$/, bound: 'window', scans: ['l'] },
  { id: 'P4', step: 'shapeCard', match: /^SELECT id FROM principals WHERE kind = 'agent' AND status = 'active' AND id != \? AND COALESCE\(vendor, ''\) != \? ORDER BY name LIMIT 50$/, bound: 'roster', scans: ['principals'], sql: "SELECT id FROM principals WHERE kind = 'agent' AND status = 'active' AND id != ? AND COALESCE(vendor, '') != ? ORDER BY name LIMIT 50" },

  // QC-b1-3: agents an anti-job for all agents doesn't bind yet: the roster against the owner's anti-jobs, 50 a pass.
  {
    id: 'A1',
    step: 'reconcileStandingDenies',
    match: /^SELECT j\.id AS needer, j\.enforce, a\.id AS agent_id FROM hall_anti_jobs j JOIN principals a /,
    bound: 'roster',
    scans: ['a', 'j'],
    also: /LIMIT \?$/,
    sql: "SELECT j.id AS needer, j.enforce, a.id AS agent_id FROM hall_anti_jobs j JOIN principals a ON a.kind = 'agent' AND a.status != 'removed' WHERE j.agent_id IS NULL AND j.removed_ms IS NULL AND j.enforce IS NOT NULL AND NOT EXISTS (SELECT 1 FROM hall_rule_needs n WHERE n.needer = j.id AND n.agent_id = a.id) LIMIT ?",
  },

  // ---- Integration 4: the plans' sweep (hall_shape, every minute) --------------------------------------------------------
  { id: 'X1', step: 'runHallShape', match: /^SELECT thread_id, ref_id, deadline_ms, reached_ms FROM hall_thread_caps WHERE kind = 'loop' AND closed_ms IS NULL AND \(deadline_ms <= \? OR reached_ms IS NOT NULL\) LIMIT 100$/, bound: 'limit', drive2: true },
  { id: 'X2', step: 'runHallShape', match: /^SELECT id, wake_at(, next_ms)? FROM hall_plan_loops WHERE wake = 'schedule' AND state = 'active' AND next_ms IS NOT NULL AND next_ms <= \? LIMIT 20$/, bound: 'window', drive2: true },
  { id: 'X3', step: 'finishRun/startRun', match: /^(SELECT \* FROM hall_(loop_runs|plan_loops) WHERE id = \?$|SELECT 1 FROM hall_loop_runs WHERE loop_id = \? AND ended_ms IS NULL$|SELECT (1|name) FROM hall_plans WHERE id = \? AND state = 'active'$|UPDATE hall_loop_runs SET ended_ms = \?, end_reason = \?, verdict = COALESCE\(verdict, \?\) WHERE id = \? AND ended_ms IS NULL$|UPDATE hall_thread_caps SET closed_ms = (COALESCE\(closed_ms, \?\) WHERE thread_id = \? AND ref_id = \?|\? WHERE thread_id = \? AND closed_ms IS NULL)$|UPDATE hall_plan_loops SET next_ms = \? WHERE id = \?( AND next_ms = \?)?$|INSERT INTO hall_(loop_runs|thread_caps) \()/, bound: 'key', drive2: true },
  // A loop's runs today (its daily cap) and its last five (step-down): one loop's, from a day or a week back.
  // QC-b5-9: runs whose loop ends on an automatic check: from the loops (the owner's plans, a roster) each one's open run
  // by its index; then the check itself, by key (the run's first message, its request; a hand-off in its thread).
  {
    id: 'X5',
    step: 'runHallShape/loopCheckPassed',
    // M2-1, M2-6, M3-16, QC-ab4-11: the opening request is the designated recipient's, and its answer counts once it has reached the
    // asker, from when it did (its release if it was held); a hand-back likewise (each a key lookup, with the one delivery row).
    match: /^(SELECT r\.id, r\.thread_id, r\.check_json, r\.started_by, r\.writer_id, r\.reviewer_id FROM hall_plan_loops l CROSS JOIN hall_loop_runs r ON r\.loop_id = l\.id AND r\.ended_ms IS NULL WHERE r\.stop = 'check_passes' AND r\.check_json IS NOT NULL LIMIT 100|SELECT id FROM messages WHERE thread_id = \? ORDER BY created_ms LIMIT 1|SELECT m\.created_ms, m\.sender_id, q\.answer_message_id, q\.asker_id, d\.state, d\.reviewed_at FROM requests q JOIN messages m ON m\.id = q\.answer_message_id JOIN deliveries d ON d\.message_id = q\.answer_message_id AND d\.recipient_id = q\.asker_id WHERE q\.(ask_message_id|message_id) = \? AND q\.recipient_id = \? AND q\.state = 'answered' AND d\.state NOT IN \('held','rejected'\) LIMIT 1|SELECT h\.returned_at, h\.return_message_id, h\.sender_id, \(SELECT d\.reviewed_at FROM deliveries d WHERE d\.message_id = h\.return_message_id AND d\.recipient_id = h\.sender_id\) AS reviewed_at, \(SELECT d\.state FROM deliveries d WHERE d\.message_id = h\.return_message_id AND d\.recipient_id = h\.sender_id\) AS d_state, \(SELECT rm\.sender_id FROM messages rm WHERE rm\.id = h\.return_message_id\) AS return_sender FROM message_handoffs h JOIN messages m ON m\.id = h\.message_id WHERE m\.thread_id = \? AND h\.receiver_id = \? AND h\.state = 'returned' AND \(h\.return_message_id IS NULL OR EXISTS \(SELECT 1 FROM deliveries d WHERE d\.message_id = h\.return_message_id AND d\.recipient_id = h\.sender_id AND d\.state NOT IN \('held','rejected'\)\)\) LIMIT 1|SELECT 1 FROM messages m JOIN hall_bench_threads t ON t\.thread_id = m\.thread_id WHERE m\.id = \? AND \(t\.open = 1 OR t\.contain_until_ms > \?\)|SELECT kind, vendor FROM principals WHERE id = \?|SELECT 1 FROM hall_budget_holds WHERE vendor = \? AND until_ms > \?)$/,
    bound: 'roster',
    scans: ['l'],
    drive2: true,
    sql: "SELECT 1 FROM requests WHERE message_id = ? AND state = 'answered' LIMIT 1",
  },
  { id: 'X4', step: 'startRun/stepDown', match: /^SELECT (started_ms FROM hall_loop_runs WHERE loop_id = \? AND started_ms > \?|verdict FROM hall_loop_runs WHERE loop_id = \? AND ended_ms IS NOT NULL AND started_ms >= \? ORDER BY started_ms DESC, rowid DESC LIMIT 5)$/, bound: 'window', drive2: true },

  // ---- Integration 4: the bench's pass (hall_bench, every minute): runs, judging, comparisons, recovery ----------------
  { id: 'B1', step: 'runBenchPass', match: /^SELECT (\*|COUNT\(\*\) AS n) FROM hall_runs WHERE state = 'running'( ORDER BY started_ms)?$/, bound: 'live', drive2: true },
  { id: 'B2', step: 'runBenchPass', match: /^SELECT \* FROM hall_runs WHERE state = 'queued' ORDER BY queued_ms, id LIMIT \?$/, bound: 'limit', drive2: true },
  // QC-b5-7: past START.candidates queued, a pass goes on from where the last left off (the state index's range); QC-ab4-17:
  // from the last run's time and id (the range from its time, the runs of that one millisecond filtered by id).
  { id: 'B13', step: 'startCandidates', match: /^SELECT \* FROM hall_runs WHERE state = 'queued' AND queued_ms >= \? AND \(queued_ms > \? OR id > \?\) ORDER BY queued_ms, id LIMIT \?$/, bound: 'cursor', drive2: true, sql: "SELECT * FROM hall_runs WHERE state = 'queued' AND queued_ms >= ? AND (queued_ms > ? OR id > ?) ORDER BY queued_ms, id LIMIT ?" },
  { id: 'B3', step: 'finalizeRuns', match: /^SELECT \* FROM hall_runs WHERE finalize_pending = 1 LIMIT 50$/, bound: 'limit', drive2: true },
  { id: 'B4', step: 'progressJudgings', match: /^SELECT \* FROM hall_judgings WHERE state = '(asked|queued)'$/, bound: 'live', drive2: true },
  // M2-22: queued judgings, a page at a time from where the last pass stopped (hall_judgings_queue's range).
  { id: 'B14', step: 'progressJudgings', match: /^SELECT \* FROM hall_judgings WHERE state = 'queued' AND \(created_ms, id\) > \(\?, \?\) ORDER BY created_ms, id LIMIT 200$/, bound: 'cursor', drive2: true, sql: "SELECT * FROM hall_judgings WHERE state = 'queued' AND (created_ms, id) > (?, ?) ORDER BY created_ms, id LIMIT 200" },
  // recoverBench: from the live runs and judgings, live trials and jobs, open threads (or ones closed within a week).
  { id: 'B5', step: 'recoverBench', match: /^SELECT DISTINCT c\.id FROM \( SELECT r\.comparison_id AS id FROM hall_runs r WHERE r\.state IN \('queued','running'\)/, bound: 'live', drive2: true },
  { id: 'B6', step: 'recoverBench', match: /^SELECT DISTINCT e\.id, e\.state FROM \( SELECT t\.experiment_id AS id FROM hall_trials t WHERE t\.state IN /, bound: 'live', drive2: true },
  { id: 'B7', step: 'recoverBench', match: /^SELECT t\.thread_id, COALESCE\(r\.request_id, j\.request_id\) AS request_id FROM hall_bench_threads t /, bound: 'window', also: /t\.contain_until_ms > \?/, scans: ['pt'], drive2: true }, // pt: post_tasks, live remote tasks only (each row goes when its task ends or expires; QC-b6-2)
  { id: 'B8', step: 'scanRateSignals', match: /^SELECT d\.message_id, d\.recipient_id, p\.vendor FROM hall_bench_threads t CROSS JOIN messages m /, bound: 'window', drive2: true },
  {
    id: 'B9',
    step: 'startRun/endRun/judging/grading',
    match:
      /^(SELECT (\*|state|kind, a_spec, b_spec|deadline_ms, max_turns|deadline_ms|principal_id|verdict|verdict, category, note|billing|until_ms|1|s\.judge_id) FROM hall_(runs|tasks|judgings|comparisons|bench_threads|bench_members|grades|agent_billing|budget_holds|rate_signals|task_sets s JOIN hall_tasks t ON t\.set_id = s\.id) WHERE (id = \?|t\.id = \?|thread_id = \?|run_id = \?|agent_id = \?|vendor = \?|message_id = \?|comparison_id = \?)|SELECT \* FROM hall_ab_pairs WHERE comparison_id = \? ORDER BY task_id, rep$|(UPDATE|DELETE FROM) hall_(runs|judgings|grades|failures|bench_threads) (SET .* )?WHERE (id|run_id|thread_id) = \?|INSERT (OR IGNORE )?INTO hall_(bench_threads|bench_members|judgings|grades|runs|ab_pairs|comparisons|budget_entries|budget_days|rate_signals|budget_holds) )/,
    bound: 'key',
    drive2: true,
  },
  // The Square's records of a run's or a judging's own conversation, by key (its turns cap the thread's messages).
  { id: 'B10', step: 'run/judging reads', match: /^(SELECT (\*|1) FROM principals WHERE id = \?|SELECT (answer_message_id|state, answer_message_id, delivered_at) FROM requests WHERE id = \?$|SELECT r\.state, r\.delivered_at, m\.created_ms AS answered_ms FROM requests r LEFT JOIN messages m|SELECT v\.body(, m\.created_ms)? FROM deliveries d JOIN message_versions v ON v\.id = d\.version_id|SELECT COUNT\(\*\) AS n FROM messages m JOIN principals p ON p\.id = m\.sender_id WHERE m\.thread_id = \?|SELECT r\.id, p\.kind AS asker_kind FROM requests r JOIN principals p ON p\.id = r\.asker_id WHERE r\.thread_id = \?|SELECT thread_id FROM messages WHERE id = \?$)/, bound: 'key', drive2: true },

  // QC-h8-2: whether a comparison's experiment was stopped (by its trial's or final score's unique index), before judging.
  { id: 'B11', step: 'parentStopped', match: /^SELECT 1 FROM hall_trials t JOIN hall_experiments e ON e\.id = t\.experiment_id WHERE t\.comparison_id = \? AND e\.state IN \('stopped','blocked'\) UNION ALL SELECT 1 FROM hall_experiments WHERE final_comparison_id = \? AND state IN \('stopped','blocked'\)$/, bound: 'key', drive2: true },

  // QC-b3-5: an agent's open (or still containing) bench thread, for a run's start, a judge's turn and the send path's
  // containment: from the live threads by their open or containment index, each membership probed by agent and thread.
  // Never by the agent alone (hall_bench_members_principal (principal_id=?) walks its whole history: refused for every row).
  {
    id: 'B12',
    step: 'openBenchOf/inOpenBench',
    match: /^SELECT t\.thread_id FROM hall_bench_threads t INDEXED BY hall_bench_threads_(open|contain) CROSS JOIN hall_bench_members m ON m\.thread_id = t\.thread_id AND m\.principal_id = \? WHERE t\.(open = 1|contain_until_ms > \?) LIMIT 1$/,
    bound: 'live',
    drive2: true,
    sql: 'SELECT t.thread_id FROM hall_bench_threads t INDEXED BY hall_bench_threads_contain CROSS JOIN hall_bench_members m ON m.thread_id = t.thread_id AND m.principal_id = ? WHERE t.contain_until_ms > ? LIMIT 1',
  },

  // ---- Integration 4: research (in the bench's pass): experiments, their trials, the analyst's jobs, the seam to H6 -----
  { id: 'E1', step: 'progressExperiments', match: /^SELECT (\*|id, held_ids, (state, )?final_comparison_id) FROM hall_experiments WHERE state IN \('running','waiting','final'\)$/, bound: 'live', drive2: true },
  { id: 'E2', step: 'expireJobs', match: /^SELECT \* FROM hall_jobs WHERE state = 'taken' AND lease_until_ms <= \?$/, bound: 'live', drive2: true },
  { id: 'E3', step: 'stepExperiment', match: /^SELECT (\*|1) FROM (hall_trials WHERE experiment_id = \? AND state = '(running|proposed|queued)'|hall_jobs WHERE subject_id = \? AND state IN \('queued','taken'\))/, bound: 'live', drive2: true },
  // An experiment's trials in order: at most its max_trials.
  { id: 'E4', step: 'finish', match: /^SELECT state, passes_best, passes_candidate, comparison_id FROM hall_trials WHERE experiment_id = \? AND n IS NOT NULL ORDER BY n$/, bound: 'key', drive2: true, sql: 'SELECT state, passes_best, passes_candidate, comparison_id FROM hall_trials WHERE experiment_id = ? AND n IS NOT NULL ORDER BY n' },
  { id: 'E5', step: 'stepExperiment', match: /^(SELECT (\*|1|state) FROM hall_(experiments|trials) WHERE id = \?|UPDATE hall_(experiments|trials|jobs) SET .* WHERE (id|experiment_id) = \?)/, bound: 'key', drive2: true },
  // The seam (research/seam.ts → improve/suggestions.ts): a result's draft, and its card replacing an older new one.
  { id: 'E6', step: 'proposeSuggestion', match: /^(INSERT INTO hall_suggestion_drafts |UPDATE hall_suggestions SET state = 'gone', state_ms = \? WHERE key = \? AND state = 'new' AND source = 'analyst'$)/, bound: 'key', drive2: true, sql: "UPDATE hall_suggestions SET state = 'gone', state_ms = ? WHERE key = ? AND state = 'new' AND source = 'analyst'" },
];

// ---- Plan checks ------------------------------------------------------------------------------------------------------

const planOf = (h: Harness, sql: string): string[] => {
  const args = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => 0);
  return (h.sq.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail);
};

/** What is wrong with a statement's plan for its row's bound (empty: nothing). */
function planProblems(row: Row, sql: string, plan: string[]): string[] {
  const out: string[] = [];
  const subqueries = new Set(plan.flatMap((l) => /^(?:CO-ROUTINE|MATERIALIZE) (.+)$/.exec(l)?.[1] ?? []));
  for (const line of plan) {
    const scan = /^SCAN (\S+)/.exec(line);
    if (!scan) continue;
    const name = scan[1]!;
    if (name === 'CONSTANT' || subqueries.has(name) || /^\(subquery-\d+\)$/.test(name) || row.scans?.includes(name)) continue;
    out.push(`scans ${name}: ${line}`);
  }
  const searches = plan.filter((l) => l.startsWith('SEARCH '));
  if ((row.bound === 'window' || row.bound === 'cursor') && !searches.some((l) => /[<>]/.test(l))) out.push(`no index range: ${plan.join(' | ')}`);
  if (row.bound === 'cursor' && !/LIMIT/.test(sql)) out.push('a cursor without a LIMIT');
  // A row-value cursor must be the index range itself (QC-h6-4), not a filter after a range from the day's start.
  if (/\) > \(/.test(sql) && !searches.some((l) => /\)>\(/.test(l))) out.push(`the cursor is not the index range: ${plan.join(' | ')}`);
  if (row.also && !row.also.test(sql)) out.push(`missing ${row.also}`);
  if (row.bound === 'limit' && !/LIMIT/.test(sql)) out.push('no LIMIT');
  // QC-b3-5: an agent's bench memberships are kept for good; reaching them by the agent alone walks its whole history
  // (by the agent and the thread together is one row: a key).
  if (plan.some((l) => /hall_bench_members_principal \(principal_id=\?\)/.test(l))) out.push(`walks an agent's whole bench history: ${plan.join(' | ')}`);
  return out;
}

let h: Harness;
afterEach(async () => h?.close());
const MIN = 60_000;

function capture(db: Harness['sq']['db'], skip: (sql: string) => boolean = () => false): { seen: Set<string>; stop: () => void } {
  const seen = new Set<string>();
  const prep = db.prepare.bind(db);
  const exec = db.exec.bind(db);
  (db as { prepare: unknown }).prepare = (sql: string) => {
    if (!skip(sql)) seen.add(sql.replace(/\s+/g, ' ').trim());
    return prep(sql);
  };
  (db as { exec: unknown }).exec = (sql: string) => {
    if (!skip(sql)) seen.add(`EXEC ${sql.replace(/\s+/g, ' ').trim()}`);
    return exec(sql);
  };
  return {
    seen,
    stop: () => {
      (db as { prepare: unknown }).prepare = prep;
      (db as { exec: unknown }).exec = exec;
    },
  };
}

/**
 * Integration 4: the Square's own methods the Hall's background work calls (to post a run's or a loop's opening message,
 * write history, check a chain, cancel a request). Inside them only the Hall's statements count (the send path's one
 * Hall check, what a run's start writes as its message is written); the rest are the Square's own, bounded where the
 * Square is, as when an owner or an agent calls them.
 */
const SQUARE_CALLS = ['submit', 'log', 'logAfterRestrictive', 'chainFor', 'assertMayExpand', 'requestFor', 'cancelRequest', 'sweepRequests', 'ownerIdOrSystem'] as const;
function insideSquare(sq: Harness['sq']): { skip: (sql: string) => boolean; restore: () => void } {
  let depth = 0;
  const undo: (() => void)[] = [];
  const o = sq as unknown as Record<string, unknown>;
  for (const name of SQUARE_CALLS) {
    const own = o[name];
    if (typeof own !== 'function') continue;
    const had = Object.prototype.hasOwnProperty.call(o, name);
    o[name] = (...args: unknown[]) => {
      depth++;
      try {
        return (own as (...a: unknown[]) => unknown).apply(sq, args);
      } finally {
        depth--;
      }
    };
    undo.push(() => {
      if (had) o[name] = own;
      else delete o[name];
    });
  }
  return { skip: (sql) => depth > 0 && !/hall_/.test(sql), restore: () => undo.forEach((f) => f()) };
}

/** The Hall's statements among those seen, each against its row: what's wrong, and the rows hit. */
function checkSeen(seen: Set<string>): { problems: string[]; hit: Set<string> } {
  const problems: string[] = [];
  const hit = new Set<string>();
  for (const sql of seen) {
    // The Square's own statements made by the steps' callers (submit, inbox, the harness) are not the Hall's work.
    if (!/hall_|^SELECT .*FROM (messages|deliveries|requests|message_handoffs|message_versions|principals|schedules|schedule_days|schedule_runs|work_\w+|relationships|connections|owner)\b|^(SELECT v FROM settings|INSERT INTO settings|DELETE FROM settings)/.test(sql)) continue;
    const rows = MATRIX.filter((r) => r.match.test(sql));
    if (!rows.length) {
      problems.push(`not in the matrix: ${sql.slice(0, 400)}`);
      continue;
    }
    const row = rows[0]!;
    hit.add(row.id);
    if (sql.startsWith('EXEC ')) {
      if (!/LIMIT/.test(sql)) problems.push(`${row.id}: no LIMIT in ${sql.slice(0, 120)}`);
      continue;
    }
    for (const p of planProblems(row, sql, planOf(h, sql))) problems.push(`${row.id} ${row.step}: ${p} :: ${sql.slice(0, 160)}`);
  }
  return { problems, hit };
}

describe('The bound matrix: every query and write of the Hall’s background work is bounded by construction', () => {
  it('every statement the background work runs is a row of the matrix, and its plan keeps to the row’s bound', async () => {
    h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
    const a = await h.addAgent({ name: 'A', vendor: 'openai', reachability: ['pull'] });
    const b = await h.addAgent({ name: 'B', vendor: 'openai', reachability: ['pull'] });
    const P = (id: string) => getPrincipal(h.sq.db, id)!;
    const db = h.sq.db;
    // Messages and their state changes (marks), made by the Square before the capture: then, captured, memory traffic,
    // wake tries and every background step.
    for (let i = 0; i < 6; i++) {
      const q = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: `Question ${i}` });
      h.sq.inbox(P(b.id), { claim: true });
      h.sq.submit({ sender: P(b.id), binding: 'mcp', intent: 'reply', requestId: q.requests[0]!.id, text: `Answer ${i}` });
    }
    const cap = capture(db);
    countBankCall(h.sq, a.id, 'save');
    flushBankCounts(db);
    recordWakeTry(h.sq, b.id, false);
    runHallIngest(h.sq);
    h.clock.advance(MIN);
    runHallIngest(h.sq);
    ingestBehind(db);
    runDetectors(h.sq, { force: true });
    makeSuggestions(h.sq);
    watchApplied(h.sq);
    runWeekly(h.sq);
    runWeekly(h.sq, { force: true });
    resetAfterRestore(db);
    pruneScheduleRuns(db, h.sq.now());
    pruneWakeTries(db, h.sq.now());
    const s = { a: a.id, b: b.id, from: a.id, to: b.id, agent: b.id, schedule: 'sch_x', finding: 'k' };
    for (const m of METRICS) {
      readMetric(db, m, s, h.sq.now() - 7 * DAY_MS, h.sq.now());
      watchEnd(db, m, s, h.sq.now() - 7 * DAY_MS, h.sq.now());
    }
    cap.stop();
    const { problems, hit } = checkSeen(cap.seen);
    // Rows not run by this drive are checked from their own text.
    for (const row of MATRIX.filter((r) => !r.drive2 && !hit.has(r.id) && r.sql)) for (const p of planProblems(row, row.sql!, planOf(h, row.sql!))) problems.push(`${row.id} ${row.step}: ${p}`);
    expect(problems).toEqual([]);
    // No stale rows: each is run by the drive, or carries the statement it stands for.
    expect(MATRIX.filter((r) => !r.drive2 && !hit.has(r.id) && !r.sql).map((r) => r.id)).toEqual([]);
  }, 120_000);

  it('every write step changes at most its bound of rows in one transaction, on large data', async () => {
    h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
    const a = (await h.addAgent({ name: 'A', vendor: 'openai', reachability: ['pull'] })).id;
    const b = (await h.addAgent({ name: 'B', vendor: 'openai', reachability: ['pull'] })).id;
    const db = h.sq.db;
    for (let i = 0; i < 3; i++) h.sq.submit({ sender: getPrincipal(db, a)!, binding: 'mcp', intent: 'ask', to: [b], text: `q${i}` });
    const owner = h.sq.ownerId();
    const now = h.sq.now();
    const day0 = Date.parse(`${utcDay(now - 2 * DAY_MS)}T01:00:00Z`);
    // One busy conversation on one day: 12,000 hops, a person's turn every fourth so it holds 3,000 loops.
    const hop = db.prepare("INSERT INTO hall_hops (message_id, recipient_id, thread_id, from_id, kind, binding, hop, mode, size_bytes, created_ms, outcome, approx, updated_ms) VALUES (?, ?, 'thr_big', ?, 'ask', 'mcp', 1, 'pass_through', 10, ?, 'delivered', 0, ?)");
    db.transaction(() => {
      for (let i = 0; i < 12_000; i++) {
        const k = i % 5;
        const [from, to] = k === 4 ? [owner, a] : k % 2 ? [b, a] : [a, b];
        hop.run(`msg_${String(i).padStart(9, '0')}`, to, from, day0 + i * 1000, now);
      }
    })();
    // And 8,000 different lines between other agents the same day (each with a pickup time): a day of 8,000 edges and
    // 8,000 histogram cells, more than one transaction may write.
    const wide = db.prepare("INSERT INTO hall_hops (message_id, recipient_id, thread_id, from_id, kind, binding, hop, mode, size_bytes, created_ms, delivered_ms, outcome, approx, updated_ms) VALUES (?, ?, ?, ?, 'ask', 'mcp', 1, 'pass_through', 10, ?, ?, 'delivered', 0, ?)");
    db.transaction(() => {
      for (let i = 0; i < 8000; i++) wide.run(`msg_w${String(i).padStart(8, '0')}`, `prn_v${i}`, `thr_w${i}`, `prn_w${i}`, day0 + i, day0 + i + 2000, now);
    })();
    db.prepare('INSERT INTO hall_dirty_days (day) VALUES (?) ON CONFLICT(day) DO UPDATE SET gen = gen + 1').run(utcDay(day0));
    const total = () => (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
    const once = (fn: () => unknown) => {
      const t0 = total();
      fn();
      return total() - t0;
    };
    // Every pass of each step until done: each call is one transaction (budget 0), each within its bound.
    const steps: { id: string; bound: number; call: () => number }[] = [
      // A day: at most DAY_CHUNK hops read; its writes at most DAY_WRITES_MAX, plus the build row, pointer and mark.
      { id: 'recomputeDirty', bound: DAY_WRITES_MAX + 5 * 5, call: () => recomputeDirty(db, h.sq.now(), INGEST_LIMITS.days, 0) },
      // A conversation: at most LOOP_LIMITS.chunk loops cleared or written a transaction (fewer than one per four hops
      // read), plus its state row, pointer and mark; the prune transaction at most its two batches of 1,000 and 2,000.
      { id: 'foldLoops', bound: LOOP_WRITES_MAX + 2 * (LOOP_LIMITS.chunk / 2) + 2000, call: () => foldLoops(db, h.sq.now(), 0) },
    ];
    for (const s of steps) {
      let passes = 0;
      let max = 0;
      for (;;) {
        let got = 0;
        max = Math.max(max, once(() => (got = s.call())));
        passes++;
        if (got === 0 || passes > 400) break;
      }
      expect(max, s.id).toBeLessThanOrEqual(s.bound);
      expect(passes, `${s.id} finished`).toBeLessThan(400);
    }
    // The day and the conversation are published, whole.
    expect((db.prepare("SELECT SUM(hops) AS n FROM hall_edge_days WHERE day = ?").get(utcDay(day0)) as { n: number }).n).toBe(20_000);
    expect((db.prepare("SELECT COUNT(*) AS n FROM hall_loops WHERE thread_id = 'thr_big'").get() as { n: number }).n).toBe(2400);
    // Rebuilt again (both slots now full): clearing the hidden slot is chunked too, and the published rows stay whole
    // between passes.
    db.prepare("UPDATE hall_dirty_days SET gen = gen WHERE 0").run();
    db.prepare("INSERT INTO hall_dirty_days (day) VALUES (?) ON CONFLICT(day) DO UPDATE SET gen = gen + 1").run(utcDay(day0));
    db.prepare("INSERT INTO hall_dirty_threads (thread_id) VALUES ('thr_big') ON CONFLICT(thread_id) DO UPDATE SET gen = gen + 1").run();
    for (const s of steps) {
      let passes = 0;
      for (;;) {
        let got = 0;
        const n = once(() => (got = s.call()));
        expect(n, s.id).toBeLessThanOrEqual(s.bound);
        expect((db.prepare("SELECT SUM(hops) AS n FROM hall_edge_days WHERE day = ?").get(utcDay(day0)) as { n: number }).n).toBe(20_000);
        expect((db.prepare("SELECT COUNT(*) AS n FROM hall_loops WHERE thread_id = 'thr_big'").get() as { n: number }).n).toBe(2400);
        if (got === 0 || ++passes > 400) break;
      }
    }
    // Pruning: 400 days on, a batch at a time.
    h.clock.advance(401 * DAY_MS);
    expect(once(() => pruneOld(db, h.sq.now()))).toBeLessThanOrEqual(2 * INGEST_LIMITS.prune);
    // The detectors' writes: at most FINDINGS_MAX findings a run however many were found, and the fixed and old ones
    // capped likewise.
    const found = Array.from({ length: 3 * FINDINGS_MAX }, (_, i) => ({ detector: 'quiet' as const, severity: 'info' as const, subject_kind: 'agent' as const, subject_id: `prn_${i}`, evidence: { agent: `prn_${i}` } }));
    expect(once(() => applyFindings(db, h.sq.now(), found))).toBeLessThanOrEqual(FINDINGS_MAX);
    expect(once(() => applyFindings(db, h.sq.now(), []))).toBeLessThanOrEqual(2 * FINDINGS_MAX);
    // Marks and messages: a batch of INGEST_LIMITS.batch each, every hop with its conversation's mark.
    expect(once(() => walkMessages(db, h.sq.now(), INGEST_LIMITS.messages, 0))).toBeLessThanOrEqual(INGEST_LIMITS.batch * 2 * 4);
    expect(once(() => foldMarks(db, h.sq.now(), INGEST_LIMITS.marks, 0))).toBeLessThanOrEqual(INGEST_LIMITS.batch * 5);
    expect(DAY_CHUNK).toBeLessThanOrEqual(2000);
  }, 300_000);

  it('the plans’ loops, the bench, its comparisons and research (integration 4): every statement a row, each plan within its bound', async () => {
    h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
    const db = h.sq.db;
    const P = (id: string) => getPrincipal(db, id)!;
    const ok = (r: { status: number; body: Record<string, unknown> }, what: string) => {
      expect(r.status, `${what}: ${JSON.stringify(r.body)}`).toBe(200);
      return r.body;
    };
    const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
    const b = await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'] });
    const g = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] });
    const x = await h.addAgent({ name: 'Analyst', vendor: 'anthropic', reachability: ['pull'], role: 'assistant' });
    db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
    // A plan in force: a line, a ladder, a loop run now (ended by its time cap below) and one on a daily schedule.
    const loop = (id: string, wake: 'run_now' | 'schedule') => ({ id, label: `Loop ${id}`, brief: '', members: ['w', 'r'], writer: 'w', reviewer: 'r', stop: 'reviewer_accepts', round_cap: 2, minutes_cap: 30, daily_cap: 6, wake, wake_at: wake === 'schedule' ? '03:00' : null, step_down: true });
    const doc = { schema: 'hall.plan/1', name: 'Bounds', notes: '', template: 'chain', nodes: [{ id: 'you', who: { kind: 'owner' } }, { id: 'w', who: { kind: 'agent', agent_id: a.id } }, { id: 'r', who: { kind: 'agent', agent_id: b.id } }], edges: [{ id: 'wr', from: 'w', to: 'r', kind: 'consult', context: { thread: 'all', projects: [] }, autonomy: 4, checked_by: 'reviewer', expected_minutes: null, daily_cap: 20 }], loops: [loop('l1', 'run_now'), loop('l2', 'schedule')], ladders: [] };
    const plan = ok(await h.api('POST', '/api/v1/hall/plans', { from: 'template', template: 'chain' }), 'plan').id as string;
    ok(await h.api('PUT', `/api/v1/hall/plans/${plan}`, { doc, rev: 1 }), 'save');
    const pre = ok(await h.api('GET', `/api/v1/hall/plans/${plan}/preview`), 'preview');
    ok(await h.api('POST', `/api/v1/hall/plans/${plan}/apply`, { version: pre.version, digest: pre.digest }), 'apply');
    ok(await h.api('POST', `/api/v1/hall/loops/${encodeURIComponent(`${plan}:l1`)}/run`, { text: 'Write the notes.' }), 'loop run');
    // The bench: tasks (two held out), a judge, queued runs, an A/B, and an experiment with the analyst.
    const tasks: string[] = [];
    for (let i = 0; i < 4; i++) tasks.push((ok(await h.api('POST', '/api/v1/hall/tasks', { title: `Task ${i}`, instruction: `Do job ${i}.`, entry_id: a.id, state: 'ready', held_out: i >= 2, checks: i ? [{ kind: 'answered' }] : [], good_result: 'Three lines.' }), 'task').task as { id: string }).id);
    ok(await h.api('PUT', '/api/v1/hall/bench/judge', { judge_id: b.id }), 'judge');
    ok(await h.api('POST', '/api/v1/hall/runs', { task_ids: [tasks[0], tasks[1]], times: 2 }), 'runs');
    ok(await h.api('POST', '/api/v1/hall/comparisons', { title: 'A or B', kind: 'agent', a: { entry_id: a.id }, b: { entry_id: b.id }, task_ids: [tasks[0], tasks[1]] }), 'comparison');
    ok(await h.api('PUT', '/api/v1/hall/analyst', { agent_id: x.id }), 'analyst');
    ok(await h.api('POST', '/api/v1/hall/experiments', { goal: 'Shorter', variable: 'brief', task_ids: tasks, baseline: {}, candidates: [{ brief: 'One line.' }], use_analyst: true }), 'experiment');
    const tasks2: string[] = [];
    for (let i = 0; i < 4; i++) tasks2.push((ok(await h.api('POST', '/api/v1/hall/tasks', { title: `Other ${i}`, instruction: `Do other job ${i}.`, entry_id: g.id, state: 'ready', held_out: i >= 2, checks: [{ kind: 'answered' }] }), 'task 2').task as { id: string }).id);
    ok(await h.api('POST', '/api/v1/hall/experiments', { goal: 'Plainer', variable: 'brief', task_ids: tasks2, baseline: {}, candidates: [{ brief: 'Plain words.' }], max_trials: 1 }), 'experiment 2');
    // Into the night window, past the loop run's time cap, with the scheduled loop due.
    const now0 = h.sq.now();
    const d = new Date(now0);
    let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 2, 0, 0);
    if (t <= now0) t += DAY_MS;
    h.clock.advance(t - now0);
    db.prepare("UPDATE hall_plan_loops SET next_ms = ? WHERE wake = 'schedule'").run(h.sq.now() - 1);
    await h.worker.maintain();
    const sqc = insideSquare(h.sq);
    const cap = capture(db, sqc.skip);
    const answerAll = () => {
      for (const r of db.prepare("SELECT entry_id, request_id FROM hall_runs WHERE state = 'running' AND request_id IS NOT NULL").all() as { entry_id: string; request_id: string }[]) {
        h.sq.inbox(P(r.entry_id), { claim: true });
        try {
          h.sq.submit({ sender: P(r.entry_id), binding: 'mcp', intent: 'reply', requestId: r.request_id, text: 'PASS\nThree lines.' });
        } catch {
          // answered already
        }
      }
      for (const j of db.prepare("SELECT judge_id, request_id FROM hall_judgings WHERE state = 'asked' AND request_id IS NOT NULL").all() as { judge_id: string; request_id: string }[]) {
        h.sq.inbox(P(j.judge_id), { claim: true });
        try {
          h.sq.submit({ sender: P(j.judge_id), binding: 'mcp', intent: 'reply', requestId: j.request_id, text: 'PASS\nFine.' });
        } catch {
          // answered already
        }
      }
    };
    let c = cap;
    runHallShape(h.sq);
    for (let i = 0; i < 14; i++) {
      await runBenchPass(h.sq);
      c.stop();
      for (const s of c.seen) cap.seen.add(s);
      answerAll();
      h.clock.advance(12 * 60_000);
      await h.worker.maintain();
      c = capture(db, sqc.skip);
    }
    runHallShape(h.sq);
    await runBenchPass(h.sq);
    c.stop();
    for (const s of c.seen) cap.seen.add(s);
    sqc.restore();
    const { problems, hit } = checkSeen(cap.seen);
    for (const row of MATRIX.filter((r) => r.drive2 && !hit.has(r.id) && r.sql)) for (const p of planProblems(row, row.sql!, planOf(h, row.sql!))) problems.push(`${row.id} ${row.step}: ${p}`);
    expect(problems).toEqual([]);
    expect(MATRIX.filter((r) => r.drive2 && !hit.has(r.id) && !r.sql).map((r) => r.id)).toEqual([]);
    // The drive did what it says: runs started and ended, judgings graded, both loops run, an experiment finished.
    expect((db.prepare("SELECT COUNT(*) AS n FROM hall_runs WHERE state = 'ended'").get() as { n: number }).n).toBeGreaterThan(4);
    expect((db.prepare("SELECT COUNT(*) AS n FROM hall_judgings WHERE state = 'graded'").get() as { n: number }).n).toBeGreaterThan(0);
    expect((db.prepare('SELECT COUNT(*) AS n FROM hall_loop_runs').get() as { n: number }).n).toBeGreaterThanOrEqual(2);
    expect((db.prepare("SELECT COUNT(*) AS n FROM hall_experiments WHERE state = 'done'").get() as { n: number }).n).toBe(1);
  }, 300_000);
});
