import { foldCase, type DB } from './db/db.js';
import { findSecrets } from './secrets.js';
import { nowIso } from './util.js';
import { collectionPaused } from './settings.js';

// Sources (the Sources screen): one rule per source of records, enforced on the server as items arrive,
// whoever sends them (the PC collectors, the Google syncs, uploads, imports, saves by apps and bots).
// A rule says whether the source is collected (or paused, or off), which projects it takes (include and
// exclude patterns), the smallest item worth keeping, the defaults a new record gets (project, tags,
// privacy, review state), and for scheduled sources how often they run.

export const SOURCE_MODES = ['collect', 'paused', 'off'] as const;
export type SourceMode = (typeof SOURCE_MODES)[number];
export const SOURCE_PRIVACY = ['normal', 'sensitive', 'owner-only'] as const;
export type SourcePrivacy = (typeof SOURCE_PRIVACY)[number];

/** Sources that run on a schedule: how often by default, and how often at most. */
export const SCHEDULED_SOURCES: Record<string, { defaultMinutes: number; minMinutes: number }> = {
  'claude-code': { defaultMinutes: 15, minMinutes: 5 },
  codex: { defaultMinutes: 15, minMinutes: 5 },
  gmail: { defaultMinutes: 15, minMinutes: 5 },
  gdrive: { defaultMinutes: 15, minMinutes: 5 },
  gcal: { defaultMinutes: 15, minMinutes: 5 },
  github: { defaultMinutes: 30, minMinutes: 10 },
};

/** Names shown for the sources TensorBank itself knows (others are apps and bots saving, by their name). */
export const SOURCE_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code (this PC)',
  codex: 'Codex (this PC)',
  gmail: 'Gmail',
  gdrive: 'Google Drive',
  gcal: 'Google Calendar',
  github: 'GitHub',
  'chatgpt-export': 'ChatGPT export uploads',
  'claude-export': 'Claude.ai export uploads',
  'chatgpt-memory': 'ChatGPT memory imports',
  upload: 'Uploads',
  manual: 'Your notes (and quick capture: My note)',
  // Pages, conversations, meetings and documents saved with Quick capture (capture.ts): its own rules (QC399-5).
  capture: 'Quick capture (pages, conversations, meetings, documents)',
};

export const SOURCE_LIMITS = { patterns: 50, patternMax: 120, tags: 10, intervalMaxMinutes: 7 * 24 * 60, minCharsMax: 100_000 };

export interface SourceRule {
  source: string;
  mode: SourceMode;
  interval_minutes: number | null;
  include: string[];
  exclude: string[];
  default_project: string | null;
  tags: string[];
  privacy: SourcePrivacy;
  review: 'unreviewed' | 'confirmed';
  min_chars: number;
  /** The freshness class its records get unless the owner sets one per record (freshness.ts); null: the default. */
  decay_class: 'transient' | 'ordinary' | 'durable' | null;
  last_run_at: string | null;
  updated_at: string | null;
}

interface RuleRow extends Omit<SourceRule, 'include' | 'exclude' | 'tags'> {
  include: string;
  exclude: string;
  tags: string;
}

export class SourceRuleError extends Error {}

/** The rule for a source; the defaults (collect everything, as before) when none was set. */
export function sourceRule(db: DB, source: string): SourceRule {
  const row = db.prepare('SELECT * FROM source_rules WHERE source = ?').get(source) as RuleRow | undefined;
  if (!row) {
    return { source, mode: 'collect', interval_minutes: null, include: [], exclude: [], default_project: null, tags: [], privacy: 'normal', review: 'unreviewed', min_chars: 0, decay_class: null, last_run_at: null, updated_at: null };
  }
  const list = (s: string) => {
    try {
      const v = JSON.parse(s) as unknown;
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  };
  return { ...row, include: list(row.include), exclude: list(row.exclude), tags: list(row.tags) };
}

export function listSourceRules(db: DB): SourceRule[] {
  return (db.prepare('SELECT source FROM source_rules ORDER BY source').all() as { source: string }[]).map((r) => sourceRule(db, r.source));
}

export interface SourceRulePatch {
  mode?: SourceMode | undefined;
  interval_minutes?: number | null | undefined;
  include?: string[] | undefined;
  exclude?: string[] | undefined;
  default_project?: string | null | undefined;
  /** Already normalized by the caller (records.ts normalizeTags). */
  tags?: string[] | undefined;
  privacy?: SourcePrivacy | undefined;
  review?: 'unreviewed' | 'confirmed' | undefined;
  min_chars?: number | undefined;
  decay_class?: 'transient' | 'ordinary' | 'durable' | null | undefined;
}

export function saveSourceRule(db: DB, source: string, patch: SourceRulePatch): SourceRule {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(source)) throw new SourceRuleError('Not a source name.');
  const cur = sourceRule(db, source);
  const next = { ...cur, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) } as SourceRule;
  const patterns = [...next.include, ...next.exclude];
  if (next.include.length > SOURCE_LIMITS.patterns || next.exclude.length > SOURCE_LIMITS.patterns) throw new SourceRuleError(`At most ${SOURCE_LIMITS.patterns} patterns each.`);
  if (patterns.some((p) => !p.trim() || p.length > SOURCE_LIMITS.patternMax)) throw new SourceRuleError(`Patterns are 1-${SOURCE_LIMITS.patternMax} characters.`);
  if (next.tags.length > SOURCE_LIMITS.tags) throw new SourceRuleError(`At most ${SOURCE_LIMITS.tags} tags.`);
  if (findSecrets([...patterns, ...next.tags, next.default_project ?? ''].join('\n')).length) throw new SourceRuleError('A rule appears to contain a credential.');
  if (next.interval_minutes !== null) {
    const sched = SCHEDULED_SOURCES[source];
    if (!sched) throw new SourceRuleError('This source does not run on a schedule.');
    if (!Number.isInteger(next.interval_minutes) || next.interval_minutes < sched.minMinutes || next.interval_minutes > SOURCE_LIMITS.intervalMaxMinutes) {
      throw new SourceRuleError(`Every ${sched.minMinutes} minutes at most, once a week at least.`);
    }
  }
  if (!Number.isInteger(next.min_chars) || next.min_chars < 0 || next.min_chars > SOURCE_LIMITS.minCharsMax) throw new SourceRuleError('The minimum size must be 0-100,000 characters.');
  const project = next.default_project?.trim() || null;
  if (project && project.length > 80) throw new SourceRuleError('Projects are at most 80 characters.');
  db.prepare(
    `INSERT INTO source_rules (source, mode, interval_minutes, include, exclude, default_project, tags, privacy, review, min_chars, decay_class, last_run_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (source) DO UPDATE SET mode = excluded.mode, interval_minutes = excluded.interval_minutes, include = excluded.include, exclude = excluded.exclude,
       default_project = excluded.default_project, tags = excluded.tags, privacy = excluded.privacy, review = excluded.review, min_chars = excluded.min_chars,
       decay_class = excluded.decay_class, updated_at = excluded.updated_at`,
  ).run(
    source,
    next.mode,
    next.interval_minutes,
    JSON.stringify(next.include.map((p) => p.trim())),
    JSON.stringify(next.exclude.map((p) => p.trim())),
    project,
    JSON.stringify(next.tags),
    next.privacy,
    next.review,
    next.min_chars,
    next.decay_class ?? null,
    cur.last_run_at,
    nowIso(),
  );
  return sourceRule(db, source);
}

/** A project pattern (case-insensitive; * any run of characters, ? one) against a project name ("" for none). */
export function projectMatches(pattern: string, project: string | null): boolean {
  const p = foldCase(pattern.trim());
  const v = foldCase(project ?? '');
  if (p === '(none)') return v === '';
  return globMatch(Array.from(p), Array.from(v));
}

/**
 * Whether a glob (* any run, ? one character) matches a whole name. Two pointers, going back only to the
 * last star: at most pattern length × name length steps, whatever the pattern (no regular expression, so no
 * backtracking blow-up on a name it doesn't match).
 */
export function globMatch(p: string[], v: string[]): boolean {
  let i = 0;
  let j = 0;
  let star = -1;
  let mark = 0;
  while (j < v.length) {
    // A star in the pattern is always a wildcard, even against a star in the name.
    if (i < p.length && p[i] === '*') {
      star = i++;
      mark = j;
    } else if (i < p.length && (p[i] === '?' || p[i] === v[j])) {
      i++;
      j++;
    } else if (star >= 0) {
      i = star + 1;
      j = ++mark;
    } else return false;
  }
  while (i < p.length && p[i] === '*') i++;
  return i === p.length;
}

export type Admission = { ok: true } | { ok: false; status: 'skipped' | 'deferred'; reason: string };

/**
 * Whether an arriving item of a source is taken: off or outside its projects or too small is skipped
 * (the sender doesn't store it; collectors ask again later, so a changed rule takes effect), paused is
 * deferred (sent again once the source is collected again).
 */
export function admitItem(rule: SourceRule, item: { project: string | null; chars: number }): Admission {
  if (rule.mode === 'off') return { ok: false, status: 'skipped', reason: 'This source is turned off in Sources.' };
  if (rule.mode === 'paused') return { ok: false, status: 'deferred', reason: 'This source is paused in Sources.' };
  if (rule.include.length && !rule.include.some((p) => projectMatches(p, item.project))) return { ok: false, status: 'skipped', reason: 'Its project is not one this source collects.' };
  if (rule.exclude.some((p) => projectMatches(p, item.project))) return { ok: false, status: 'skipped', reason: 'Its project is excluded for this source.' };
  if (item.chars < rule.min_chars) return { ok: false, status: 'skipped', reason: `Smaller than this source's minimum (${rule.min_chars} characters).` };
  return { ok: true };
}

/** The tags a new record of this source gets from its rule (its own and its privacy). */
export function ruleTags(rule: SourceRule): string[] {
  return [...rule.tags, ...(rule.privacy === 'sensitive' ? ['sensitive'] : rule.privacy === 'owner-only' ? ['owner-only'] : [])];
}

/** How often a scheduled source runs (its rule's interval, else its default), in minutes. */
export function sourceInterval(rule: SourceRule): number | null {
  const sched = SCHEDULED_SOURCES[rule.source];
  return sched ? (rule.interval_minutes ?? sched.defaultMinutes) : null;
}

/**
 * Whether a scheduled source is due to run now: collected (not paused or off) and its interval passed
 * since its last run. When it is, the run is recorded (so two askers don't both run it).
 */
export function claimRun(db: DB, source: string, nowMs = Date.now(), force = false, deviceId?: string): boolean {
  return db.transaction(() => {
    // Everything automatic is paused (Settings, or after a restore until the owner resumes).
    if (collectionPaused(db)) return false;
    const rule = sourceRule(db, source);
    if (rule.mode !== 'collect') return false;
    const minutes = sourceInterval(rule);
    if (minutes === null) return false;
    const at = new Date(nowMs).toISOString();
    // A device keeps its own schedule for the source (devices.last_runs): two machines sending one source don't take
    // each other's turn.
    if (deviceId) {
      const row = db.prepare('SELECT last_runs FROM devices WHERE id = ?').get(deviceId) as { last_runs: string } | undefined;
      if (!row) return false;
      let runs: Record<string, string> = {};
      try {
        runs = JSON.parse(row.last_runs) as Record<string, string>;
      } catch {
        runs = {};
      }
      const last = runs[source];
      if (!force && last && nowMs - Date.parse(last) < minutes * 60_000 - 60_000) return false;
      db.prepare('UPDATE devices SET last_runs = ? WHERE id = ?').run(JSON.stringify({ ...runs, [source]: at }), deviceId);
      return true;
    }
    // A minute's slack: a run asked for just before its time isn't put off a whole tick.
    if (!force && rule.last_run_at && nowMs - Date.parse(rule.last_run_at) < minutes * 60_000 - 60_000) return false;
    db.prepare(
      `INSERT INTO source_rules (source, mode, interval_minutes, include, exclude, default_project, tags, privacy, review, min_chars, last_run_at, updated_at)
       VALUES (?, 'collect', NULL, '[]', '[]', NULL, '[]', 'normal', 'unreviewed', 0, ?, ?) ON CONFLICT (source) DO UPDATE SET last_run_at = excluded.last_run_at`,
    ).run(source, at, at);
    return true;
  })();
}
