import { AgentPolicySchema } from './agents.js';
import { moveReview, retireProposal } from './briefstate.js';
import { moveJobProject } from './jobs.js';
import { foldCase, type DB } from './db/db.js';
import { refuseRecordCredential, supersedeLink } from './records.js';
import { projectMatches } from './sources.js';
import { nowIso } from './util.js';

// Project names. Collectors name projects after folders, which is often wrong (System32 is where a
// session started, not a project) or old (a dated folder for a project that has a real name). The
// project_aliases table maps a name as it arrives to the project it means; the owner adds aliases
// by renaming or merging a project (Projects screen), and new records arrive under the right name.

const MAX_PROJECT = 80;

/** canonicalProject lives in records.ts (every new record goes through it). */
export { canonicalProject } from './records.js';

export interface ProjectAlias {
  alias: string;
  canonical: string | null;
  created_at: string;
}

export function listAliases(db: DB): ProjectAlias[] {
  return db.prepare('SELECT alias, canonical, created_at FROM project_aliases ORDER BY alias_folded').all() as ProjectAlias[];
}

/**
 * Forgets an earlier name: records arriving under it keep that name instead of going to the project it
 * pointed at. Refused while that would take them out from under the project's collection rules or the
 * deny rules of the owner's apps and bots (a rule naming the project, not the name).
 */
export function removeAlias(db: DB, alias: string): boolean {
  const row = db.prepare('SELECT alias, canonical FROM project_aliases WHERE alias_folded = ?').get(foldCase(alias.trim())) as { alias: string; canonical: string | null } | undefined;
  if (!row) return false;
  const why = protectionChange(db, row.canonical, row.alias);
  if (why) throw new Error(`Records arriving as "${row.alias}" would leave ${row.canonical === null ? 'no project' : `project "${row.canonical}"`}: ${why} Change that first.`);
  return db.prepare('DELETE FROM project_aliases WHERE alias_folded = ?').run(foldCase(row.alias)).changes > 0;
}

/** Why an arrival moving from project `from` to project `to` would be collected or read differently (null if not). */
function protectionChange(db: DB, from: string | null, to: string | null): string | null {
  const parse = (s: string): unknown => {
    try {
      return JSON.parse(s) as unknown;
    } catch {
      return null;
    }
  };
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  for (const r of db.prepare('SELECT source, include, exclude FROM source_rules').all() as { source: string; include: string; exclude: string }[]) {
    const include = strings(parse(r.include));
    const exclude = strings(parse(r.exclude));
    const decide = (p: string | null) => (!include.length || include.some((x) => projectMatches(x, p))) && !exclude.some((x) => projectMatches(x, p));
    if (decide(from) !== decide(to)) return `the ${r.source} source's rule in Sources treats them differently.`;
  }
  const denies = (rules: unknown, p: string | null) =>
    Array.isArray(rules) && rules.some((r: { field?: unknown; value?: unknown }) => r?.field === 'project' && typeof r.value === 'string' && p !== null && foldCase(r.value) === foldCase(p));
  for (const p of db.prepare('SELECT name, read_limits FROM principals WHERE read_limits IS NOT NULL').all() as { name: string; read_limits: string }[]) {
    const rules = parse(p.read_limits);
    if (denies(rules, from) && !denies(rules, to)) return `${p.name}'s limits deny one and not the other.`;
  }
  for (const p of db.prepare('SELECT name, policy FROM principals WHERE policy IS NOT NULL').all() as { name: string; policy: string }[]) {
    const parsed = AgentPolicySchema.safeParse(parse(p.policy));
    if (parsed.success && denies(parsed.data.read.deny, from) && !denies(parsed.data.read.deny, to)) return `${p.name}'s policy denies one and not the other.`;
  }
  return null;
}

/**
 * A renamed project keeps its brief (the next one supersedes it as usual). Merged into a project
 * that has its own, or moved to no project, the old brief is no longer anyone's current brief: it
 * is superseded by the target's, or archived. Brief work queued for the old name is withdrawn (the
 * schedule queues the target's from its records).
 */
function moveBrief(db: DB, src: string, dst: string | null, now: string): void {
  const from = foldCase(src);
  const old = db.prepare('SELECT brief_record_id, pending_record_id FROM briefs WHERE project_folded = ?').get(from) as { brief_record_id: string; pending_record_id: string | null } | undefined;
  db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'project_renamed', updated_at = ? WHERE task = 'brief' AND status = 'pending' AND json_extract(params, '$.project_folded') = ?").run(now, from);
  // Whether its briefs wait for the owner goes with the project (briefstate.ts), with or without a brief yet.
  moveReview(db, from, dst ? foldCase(dst) : null);
  if (!old) return;
  const to = dst ? foldCase(dst) : null;
  if (to === from) {
    db.prepare('UPDATE briefs SET project = ? WHERE project_folded = ?').run(dst, from); // a case-only rename
    return;
  }
  const target = to ? (db.prepare('SELECT brief_record_id FROM briefs WHERE project_folded = ?').get(to) as { brief_record_id: string } | undefined) : undefined;
  if (to && !target) {
    db.prepare('UPDATE briefs SET project_folded = ?, project = ? WHERE project_folded = ?').run(to, dst, from);
    return;
  }
  db.prepare('DELETE FROM briefs WHERE project_folded = ?').run(from);
  // A newer brief that was waiting for the owner is retired: archived, and still held from bots (briefstate.ts).
  retireProposal(db, old.pending_record_id);
  if (old.brief_record_id === target?.brief_record_id) return;
  db.prepare("UPDATE records SET lifecycle_state = ?, updated_at = ? WHERE id = ? AND lifecycle_state = 'active'").run(target ? 'superseded' : 'archived', now, old.brief_record_id);
  if (target) supersedeLink(db, target.brief_record_id, old.brief_record_id);
}

/**
 * Collection rules (Sources include/exclude) keep deciding the same for the renamed project: items still
 * arriving under the old name now resolve to `dst` before the rule is checked, so a pattern naming `src`
 * is renamed with it. Where that can't keep every source's decision (a wildcard, a name with * or ? that
 * a pattern would read as one, a merge into a project
 * the rule treats differently, or no project, which "(none)" would widen), the rename is refused.
 */
function moveSourceRules(db: DB, src: string, dst: string | null, exists: boolean): void {
  const rows = db.prepare('SELECT source, include, exclude FROM source_rules').all() as { source: string; include: string; exclude: string }[];
  const list = (s: string): string[] => {
    try {
      const v = JSON.parse(s) as unknown;
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  };
  const decide = (include: string[], exclude: string[], project: string | null) =>
    (!include.length || include.some((p) => projectMatches(p, project))) && !exclude.some((p) => projectMatches(p, project));
  for (const r of rows) {
    const include = list(r.include);
    const exclude = list(r.exclude);
    const before = decide(include, exclude, src);
    const names = (p: string) => foldCase(p.trim()) === foldCase(src);
    if (!dst) {
      if (include.some(names) || exclude.some(names) || before !== decide(include, exclude, null)) {
        throw new Error(`The ${r.source} source's rule names project "${src}"; moving its records to no project would change what it collects. Rename it to another project instead, or change that rule in Sources first.`);
      }
      continue;
    }
    if (before === decide(include, exclude, dst)) continue;
    const nextInclude = include.map((p) => (names(p) ? dst : p));
    const nextExclude = exclude.map((p) => (names(p) ? dst : p));
    // A pattern is a glob: a name with * or ? (or the name "(none)") would change what it matches for other projects too.
    // Checked as projectMatches reads it (NFKC: a fullwidth ＊ or ？ is a wildcard there too).
    const literal = (n: string) => {
      const v = foldCase(n.trim());
      return !/[*?]/.test(v) && v !== '(none)';
    };
    if (exists || !literal(src) || !literal(dst) || before !== decide(nextInclude, nextExclude, dst)) {
      throw new Error(`The ${r.source} source's rule ${before ? 'collects' : 'skips'} project "${src}" but not "${dst}"; the rename would change what it collects. Change that rule in Sources first.`);
    }
    db.prepare('UPDATE source_rules SET include = ?, exclude = ?, updated_at = ? WHERE source = ?').run(JSON.stringify(nextInclude), JSON.stringify(nextExclude), nowIso(), r.source);
  }
}

/**
 * Renames (or, when `to` exists, merges) a project: every record under `from` moves to `to` (or to
 * no project, with `to` null), the name is kept as an alias so records arriving under it land in
 * `to`, aliases that pointed at `from` follow it, and bot policy rules naming `from` (allow, deny,
 * inbox) are updated so each bot keeps reading and writing exactly what it did.
 */
export function renameProject(db: DB, from: string, to: string | null): { records: number; policies: number } {
  const src = from.trim();
  const dst = to?.trim() || null;
  if (!src) throw new Error('Name the project to rename');
  if (src.length > MAX_PROJECT || (dst && dst.length > MAX_PROJECT)) throw new Error(`Project names are at most ${MAX_PROJECT} characters`);
  if (dst && foldCase(dst) === foldCase(src) && dst === src) return { records: 0, policies: 0 };
  return db.transaction(() => {
    const now = nowIso();
    // A target that is an earlier name of another project (or of no project) routes arrivals there; taking it over would
    // move those arrivals out from under that project's collection rules and limits. Renaming back to it is fine.
    if (dst) {
      const alias = db.prepare('SELECT alias, canonical FROM project_aliases WHERE alias_folded = ?').get(foldCase(dst)) as { alias: string; canonical: string | null } | undefined;
      if (alias && (alias.canonical === null || foldCase(alias.canonical) !== foldCase(src))) {
        throw new Error(`"${alias.alias}" is an earlier name of ${alias.canonical === null ? 'no project' : `project "${alias.canonical}"`}: records arriving under it go there. Remove that name in Projects first, or choose another.`);
      }
    }
    // A source that is itself an earlier name (a stale screen, say) re-points its arrivals from the project it
    // means to `to`: refused, as removing that name would be, where they'd leave that project's rules.
    const own = db.prepare('SELECT alias, canonical FROM project_aliases WHERE alias_folded = ?').get(foldCase(src)) as { alias: string; canonical: string | null } | undefined;
    if (own) {
      const why = protectionChange(db, own.canonical, dst);
      if (why) throw new Error(`"${own.alias}" is an earlier name of ${own.canonical === null ? 'no project' : `project "${own.canonical}"`}; records arriving under it would leave it: ${why} Change that first.`);
    }
    // Whether `to` is already a project (a merge), as it was before anything moves.
    const merge = dst !== null && foldCase(dst) !== foldCase(src) && !!(db.prepare('SELECT 1 FROM records WHERE tb_fold(project) IS ? LIMIT 1').get(foldCase(dst)) || db.prepare('SELECT 1 FROM project_aliases WHERE tb_fold(canonical) IS ? LIMIT 1').get(foldCase(dst)));
    const moving = (db.prepare('SELECT id FROM records WHERE tb_fold(project) IS ?').all(foldCase(src)) as { id: string }[]).map((x) => x.id);
    const records = db.prepare('UPDATE records SET project = ?, updated_at = ? WHERE tb_fold(project) IS ?').run(dst, now, foldCase(src)).changes;
    // Each record under its new name, every field together: a name completing a credential one of them begins is refused
    // (QC416-1).
    for (const id of moving) refuseRecordCredential(db, id);
    // What sources last said follows too, so a renamed record isn't taken for one the owner moved.
    db.prepare('UPDATE records SET source_project = ? WHERE tb_fold(source_project) IS ?').run(dst, foldCase(src));
    // Chains collapse: anything that meant `from` now means `to`. A case-only rename keeps no alias.
    db.prepare('UPDATE project_aliases SET canonical = ? WHERE tb_fold(canonical) IS ?').run(dst, foldCase(src));
    if (!dst || foldCase(dst) !== foldCase(src)) {
      db.prepare(
        `INSERT INTO project_aliases (alias_folded, alias, canonical, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (alias_folded) DO UPDATE SET canonical = excluded.canonical`,
      ).run(foldCase(src), src, dst, now);
    }
    // The target must never be an alias of something else (that would hide new records under it).
    if (dst) db.prepare('DELETE FROM project_aliases WHERE alias_folded = ?').run(foldCase(dst));
    // A name the owner chose is decided (newProjectNames doesn't ask about it).
    if (dst) db.prepare("INSERT OR IGNORE INTO project_reviews (name_folded, name, decision, decided_at) VALUES (?, ?, 'kept', ?)").run(foldCase(dst), dst, now);
    moveBrief(db, src, dst, now);
    // Repeatable jobs limited to it follow it (jobs.ts), or are suspended when it goes.
    moveJobProject(db, src, dst);
    // Commitments (their source record's project) and project-scoped watches follow the records. A watch
    // with no project watches every project, so a scoped one can't follow its records to no project.
    db.prepare('UPDATE commitments SET project = ? WHERE tb_fold(project) IS ?').run(dst, foldCase(src));
    if (!dst && db.prepare('SELECT 1 FROM watches WHERE tb_fold(project) IS ? LIMIT 1').get(foldCase(src))) {
      throw new Error(`A watch is limited to project "${src}"; moving its records to no project would make it watch every project. Rename it to another project instead, or change that watch first.`);
    }
    db.prepare('UPDATE watches SET project = ? WHERE tb_fold(project) IS ?').run(dst, foldCase(src));
    moveSourceRules(db, src, dst, merge);
    // Retention rules for the project follow it (a rule left on the old name would match nothing).
    const rules = db.prepare("SELECT id FROM retention_rules WHERE active = 1 AND field = 'project' AND tb_fold(value) IS ?").all(foldCase(src)) as { id: string }[];
    if (rules.length && !dst) throw new Error(`A retention rule applies to project "${src}"; rename it to another project instead, or remove that rule first.`);
    for (const r of rules) db.prepare('UPDATE retention_rules SET value = ? WHERE id = ?').run(dst, r.id);
    let policies = 0;
    // The owner's limits on their own apps (deny rules only) follow too: a rule left naming the old
    // project would match nothing, and the renamed project's records would become readable.
    for (const p of db.prepare('SELECT id, name, read_limits FROM principals WHERE read_limits IS NOT NULL').all() as { id: string; name: string; read_limits: string }[]) {
      let rules: { field: string; value: string }[];
      try {
        rules = JSON.parse(p.read_limits) as { field: string; value: string }[];
      } catch {
        continue; // unreadable limits already read nothing (agents.ts connectionLimits)
      }
      if (!Array.isArray(rules) || !rules.some((r) => r.field === 'project' && foldCase(r.value) === foldCase(src))) continue;
      if (!dst) throw new Error(`${p.name}'s limits deny project "${src}"; moving its records to no project would make them readable. Rename it to another project instead, or change those limits first.`);
      const next = rules.map((r) => (r.field === 'project' && foldCase(r.value) === foldCase(src) ? { ...r, value: dst } : r));
      db.prepare('UPDATE principals SET read_limits = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(next), now, p.id);
      policies++;
    }
    for (const p of db.prepare("SELECT id, name, policy FROM principals WHERE policy IS NOT NULL").all() as { id: string; name: string; policy: string }[]) {
      const parsed = AgentPolicySchema.safeParse(JSON.parse(p.policy));
      if (!parsed.success) continue;
      const pol = parsed.data;
      // Merging into a project that already has records, with a bot allowed one side only: either way it gains records it
      // couldn't read (its rule for the merged project follows to the other one, or the other one's records join the
      // project it may read). Refused: the owner decides.
      const allows = (name: string) => pol.read.allow.some((r) => r.field === 'project' && foldCase(r.value) === foldCase(name));
      // Into a project it may read, from one it may not, the records join what it reads whether or not that project has
      // records yet (and the old name, now an alias, sends later arrivals there too): refused for any rename. The other
      // way round only for a merge: a plain rename carries its rule along to the same records.
      if (dst && !pol.read.everything && (allows(dst) && !allows(src) ? true : merge && allows(src) && !allows(dst))) {
        const [may, mayNot] = allows(src) ? [src, dst] : [dst, src];
        throw new Error(`${p.name} may read project "${may}" but not "${mayNot}"; merging them would let it read what is now in "${mayNot}". Change its policy first, or rename to a new project.`);
      }
      let changed = false;
      const map = (rules: typeof pol.read.allow) =>
        rules.flatMap((r) => {
          if (r.field !== 'project' || foldCase(r.value) !== foldCase(src)) return [r];
          changed = true;
          // A rule for a project that no longer exists matches records with no project only
          // through IS NULL, which rules can't express: the rule goes (deny rules to "no project"
          // are refused below instead).
          return dst ? [{ ...r, value: dst }] : [];
        });
      if (!dst && pol.read.deny.some((r) => r.field === 'project' && foldCase(r.value) === foldCase(src))) {
        throw new Error(`A bot's policy denies project "${src}"; moving its records to no project would make them readable. Rename it to another project instead, or change that policy first.`);
      }
      pol.read.allow = map(pol.read.allow);
      pol.read.deny = map(pol.read.deny);
      if (foldCase(pol.write.project) === foldCase(src)) {
        if (!dst) throw new Error(`Project "${src}" is a bot's inbox; rename it to another project instead.`);
        pol.write.project = dst;
        changed = true;
      }
      // The other projects it may save to follow the name too; moved to no project, that permission goes (it named a project).
      if (pol.write.projects?.some((w) => foldCase(w) === foldCase(src))) {
        const next = pol.write.projects.flatMap((w) => (foldCase(w) === foldCase(src) ? (dst ? [dst] : []) : [w]));
        pol.write.projects = next.filter((w, i) => next.findIndex((x) => foldCase(x) === foldCase(w)) === i);
        changed = true;
      }
      if (changed) {
        db.prepare('UPDATE principals SET policy = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(pol), now, p.id);
        policies++;
      }
    }
    return { records, policies };
  })();
}

// ------------------------------------------------------------------ new project names (Build 4)

export interface NewProjectName {
  name: string;
  records: number;
  first_seen: string;
  sources: string[];
  /** The existing project it may be another name for (a close spelling), if any. */
  suggestion: string | null;
}

/** Edit distance, bounded (names are at most MAX_PROJECT characters). */
function distance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length]!;
}

/** The name, folded and with separators and spaces gone (North-Ridge Builders and northridgebuilders compare equal). */
const squash = (s: string) => foldCase(s).replace(/[\s_\-./]+/g, '');

/** The closest project name already decided on, if close enough to ask about: same letters, one inside the other, or a few edits apart. */
function closest(name: string, known: string[]): string | null {
  const n = squash(name);
  let best: { name: string; score: number } | null = null;
  for (const k of known) {
    const s = squash(k);
    if (!s || s === n) {
      if (s === n) return k;
      continue;
    }
    const d = distance(n, s);
    const score = n.length >= 4 && s.length >= 4 && (n.includes(s) || s.includes(n)) ? 0.1 : d / Math.max(n.length, s.length);
    if (score <= 0.34 && (!best || score < best.score)) best = { name: k, score };
  }
  return best?.name ?? null;
}

/**
 * Project names a source brought that the owner hasn't decided on yet (a new project, or another name for one they
 * have): on collected records whose project the owner didn't set, not a bot's inbox, not an earlier name already mapped.
 * Names in use when this arrived (migration 171) count as decided.
 */
export function newProjectNames(db: DB): NewProjectName[] {
  const inboxes = new Set(
    (db.prepare("SELECT policy FROM principals WHERE kind = 'agent' AND policy IS NOT NULL").all() as { policy: string }[]).flatMap((p) => {
      try {
        const parsed = AgentPolicySchema.safeParse(JSON.parse(p.policy));
        return parsed.success ? [foldCase(parsed.data.write.project)] : [];
      } catch {
        return [];
      }
    }),
  );
  const rows = db
    .prepare(
      `SELECT tb_fold(project) AS folded, MAX(project) AS name, COUNT(*) AS records, MIN(created_at) AS first_seen, group_concat(DISTINCT source) AS sources
         FROM records WHERE project IS NOT NULL AND kind = 'source' AND origin_kind = 'source' AND project_owner_set = 0 AND is_fixture = 0 AND lifecycle_state = 'active'
          AND tb_fold(project) NOT IN (SELECT name_folded FROM project_reviews) AND tb_fold(project) NOT IN (SELECT alias_folded FROM project_aliases)
        GROUP BY tb_fold(project) ORDER BY first_seen DESC LIMIT 50`,
    )
    .all() as { folded: string; name: string; records: number; first_seen: string; sources: string | null }[];
  const known = (db.prepare("SELECT name FROM project_reviews WHERE decision = 'kept'").all() as { name: string }[]).map((r) => r.name);
  return rows
    .filter((r) => !inboxes.has(r.folded))
    .map((r) => ({ name: r.name, records: r.records, first_seen: r.first_seen, sources: (r.sources ?? '').split(',').filter(Boolean), suggestion: closest(r.name, known) }));
}

/** A project name the owner chose themselves (a note or upload filed under it): decided, never asked about (QC331-4). */
export function markProjectKept(db: DB, name: string | null | undefined): void {
  const n = name?.trim();
  if (!n) return;
  db.prepare("INSERT OR IGNORE INTO project_reviews (name_folded, name, decision, decided_at) VALUES (?, ?, 'kept', ?)").run(foldCase(n), n, nowIso());
}

/**
 * The owner's answer for a new project name: keep it as a project of its own, or take it as another name for an
 * existing project (renameProject: its records move there, and later ones arrive there).
 */
export function decideProjectName(db: DB, name: string, decision: 'keep' | 'alias', into?: string): void {
  const folded = foldCase(name.trim());
  if (!folded) throw new Error('Name the project.');
  db.transaction(() => {
    if (decision === 'alias') {
      const target = into?.trim();
      if (!target) throw new Error('Choose the project it is another name for.');
      if (foldCase(target) === folded) throw new Error('Choose a different project.');
      renameProject(db, name.trim(), target);
    }
    db.prepare(
      `INSERT INTO project_reviews (name_folded, name, decision, into_project, decided_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (name_folded) DO UPDATE SET decision = excluded.decision, into_project = excluded.into_project, decided_at = excluded.decided_at`,
    ).run(folded, name.trim(), decision === 'keep' ? 'kept' : 'merged', decision === 'alias' ? into!.trim() : null, nowIso());
  })();
}
