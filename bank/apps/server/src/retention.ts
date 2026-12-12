import { ruleSql, type PolicyRule } from './agents.js';
import type { DB } from './db/db.js';
import { indexRecord } from './search/indexer.js';
import { findSecrets } from './secrets.js';
import { newId, nowIso } from './util.js';

// Retention rules: records matching a field (tag, source, type or project) and older than a number of
// days are archived (out of search and Today, still readable) or retired (archived, and out of reach
// of every app and bot: agents.ts appBaseSql). Hourly, a few hundred at a time; pinned records are
// never touched. Everything a rule did is listed (Retention), and restoring a record brings it
// back and exempts it from rules from then on. Nothing is deleted.

export const RETENTION_ACTIONS = ['archive', 'retire'] as const;
export type RetentionAction = (typeof RETENTION_ACTIONS)[number];
export const RETIRED_TAG = 'retired';
const PER_RUN = 500;

export interface RetentionRule {
  id: string;
  field: PolicyRule['field'];
  value: string;
  days: number;
  action: RetentionAction;
  active: 0 | 1;
  created_at: string;
}

export class RetentionError extends Error {}

export function createRule(db: DB, r: { field: PolicyRule['field']; value: string; days: number; action: RetentionAction }): RetentionRule {
  const value = r.value.trim();
  if (!value || value.length > 100) throw new RetentionError('Give a value of 1-100 characters.');
  if (!Number.isInteger(r.days) || r.days < 1 || r.days > 3650) throw new RetentionError('Days must be a whole number from 1 to 3650.');
  if (findSecrets(value).length) throw new RetentionError('The value appears to contain a credential.');
  const id = newId('ret');
  db.prepare('INSERT INTO retention_rules (id, field, value, days, action, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)').run(id, r.field, value, r.days, r.action, nowIso());
  return db.prepare('SELECT * FROM retention_rules WHERE id = ?').get(id) as RetentionRule;
}

export function removeRule(db: DB, id: string): boolean {
  return db.prepare('UPDATE retention_rules SET active = 0 WHERE id = ? AND active = 1').run(id).changes > 0;
}

function matchSql(rule: RetentionRule, now: number): { sql: string; args: unknown[] } {
  const m = ruleSql({ field: rule.field, value: rule.value }, 'r');
  const cutoff = new Date(now - rule.days * 86400_000).toISOString();
  return {
    // Retiring also takes records already archived (by another rule or the owner), not already retired, and superseded
    // ones, which apps can still fetch by id (QC414-1): they keep their state and gain the tag.
    sql: `${rule.action === 'retire' ? `r.lifecycle_state IN ('active', 'archived', 'superseded') AND NOT EXISTS (SELECT 1 FROM record_tags rt WHERE rt.record_id = r.id AND rt.tag = '${RETIRED_TAG}')` : `r.lifecycle_state = 'active'`} AND r.pinned = 0 AND COALESCE(r.source_created_at, r.created_at) < ? AND COALESCE(${m.sql}, 0)
      AND NOT EXISTS (SELECT 1 FROM retention_exempt x WHERE x.record_id = r.id)`,
    args: [cutoff, m.arg],
  };
}

/** Applies every active rule (a few hundred records per run); returns how many records it changed. */
export function applyRetention(db: DB, now = Date.now()): number {
  const rules = db.prepare('SELECT * FROM retention_rules WHERE active = 1 ORDER BY created_at').all() as RetentionRule[];
  let changed = 0;
  for (const listed of rules) {
    // The rule as it is now, the records it matches now and the changes, in one write transaction: a record another
    // process moves out of the rule's reach (another project, say) is never archived or retired by it.
    const n = db
      .transaction((): number => {
        const rule = db.prepare('SELECT * FROM retention_rules WHERE id = ? AND active = 1').get(listed.id) as RetentionRule | undefined;
        if (!rule) return 0;
        const m = matchSql(rule, now);
        const ids = (db.prepare(`SELECT r.id FROM records r WHERE ${m.sql} LIMIT ?`).all(...m.args, PER_RUN - changed) as { id: string }[]).map((r) => r.id);
        const at = nowIso();
        for (const id of ids) {
          db.prepare("UPDATE records SET lifecycle_state = 'archived', updated_at = ? WHERE id = ? AND lifecycle_state = 'active'").run(at, id);
          if (rule.action === 'retire') {
            // A record already archived changes too (it gains the tag): its version moves, so an editor opened before can't
            // save a tag list without 'retired' over it (records.ts ownerEditRecord checks updated_at).
            const added = db.prepare("INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, 'rule', ?)").run(id, RETIRED_TAG, at).changes > 0;
            // Its tags are in the keyword index too (QC416-5).
            if (added) (db.prepare('UPDATE records SET updated_at = ? WHERE id = ?').run(at, id), indexRecord(db, id));
          }
          db.prepare('INSERT INTO retention_actions (rule_id, record_id, action, at) VALUES (?, ?, ?, ?)').run(rule.id, id, rule.action, at);
        }
        return ids.length;
      })
      .immediate();
    changed += n;
    if (changed >= PER_RUN) break;
  }
  return changed;
}

/** Undoes what a rule did to a record: active again, not retired, and exempt from rules from now on. */
export function restoreRecord(db: DB, id: string): boolean {
  return db.transaction(() => {
    const acted = db.prepare('SELECT 1 FROM retention_actions WHERE record_id = ? AND undone_at IS NULL').get(id);
    if (!acted) return false;
    const at = nowIso();
    db.prepare("UPDATE records SET lifecycle_state = 'active', updated_at = ? WHERE id = ? AND lifecycle_state = 'archived'").run(at, id);
    // Its tags changed (a superseded one stays superseded): its version moves, so an editor opened before can't save the
    // old tag list, `retired` in it, back over it (QC415-3).
    if (db.prepare("DELETE FROM record_tags WHERE record_id = ? AND tag = ? AND origin = 'rule'").run(id, RETIRED_TAG).changes) {
      db.prepare('UPDATE records SET updated_at = ? WHERE id = ?').run(at, id);
      indexRecord(db, id); // and in the keyword index (QC416-5)
    }
    db.prepare('UPDATE retention_actions SET undone_at = ? WHERE record_id = ? AND undone_at IS NULL').run(at, id);
    db.prepare('INSERT OR IGNORE INTO retention_exempt (record_id, created_at) VALUES (?, ?)').run(id, at);
    return true;
  })();
}

/** The rules with what each would touch now and has done; and the records rules have archived or retired. */
export function retentionView(db: DB, now = Date.now()) {
  const rules = (db.prepare('SELECT * FROM retention_rules WHERE active = 1 ORDER BY created_at').all() as RetentionRule[]).map((rule) => {
    const m = matchSql(rule, now);
    return {
      ...rule,
      due: (db.prepare(`SELECT COUNT(*) AS n FROM records r WHERE ${m.sql}`).get(...m.args) as { n: number }).n,
      applied: (db.prepare('SELECT COUNT(*) AS n FROM retention_actions WHERE rule_id = ? AND undone_at IS NULL').get(rule.id) as { n: number }).n,
    };
  });
  const recent = db
    .prepare(
      `SELECT a.record_id, a.action, a.at, r.title, r.type, r.project, ru.field, ru.value, ru.days FROM retention_actions a
       JOIN records r ON r.id = a.record_id JOIN retention_rules ru ON ru.id = a.rule_id
       WHERE a.undone_at IS NULL ORDER BY a.at DESC LIMIT 200`,
    )
    .all();
  return { rules, recent };
}