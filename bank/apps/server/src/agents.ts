import * as z from 'zod';
import { foldCase, type DB } from './db/db.js';
import type { Principal } from './principals.js';
import { squareAgentReadSql } from './square/mode.js';
import { normalizeTag } from './records.js';

// Read and write policy for agent bots (DEC-12). A bot reads its own team's writes plus whatever
// its allow rules match, minus anything a deny rule matches (deny wins). Everything it saves goes
// to its inbox project as an unreviewed, agent-written record. Other connection kinds (ChatGPT,
// assistant apps) act for the owner and have no policy.

export const RULE_FIELDS = ['project', 'tag', 'source', 'type', 'record'] as const;

const Rule = z.object({ field: z.enum(RULE_FIELDS), value: z.string().trim().min(1).max(100) });
export const AgentPolicySchema = z.object({
  read: z.object({
    /** Every record bots may reach (deny rules still apply): for the owner's personal agent. */
    everything: z.boolean().optional(),
    /** Records written by connections in the same team. */
    team: z.boolean(),
    allow: z.array(Rule).max(50),
    deny: z.array(Rule).max(50),
  }),
  write: z.object({
    project: z.string().trim().min(1).max(80),
    perHour: z.number().int().min(0).max(1000),
    /** Other projects the bot may save into when it names one (else its saves go to project, its inbox). */
    projects: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  }),
});
export type AgentPolicy = z.infer<typeof AgentPolicySchema>;
export type PolicyRule = z.infer<typeof Rule>;

export const DEFAULT_AGENT_POLICY: AgentPolicy = {
  read: { everything: false, team: true, allow: [], deny: [] },
  write: { project: 'Agent inbox', perHour: 60 },
};

/**
 * Starting policies offered by the onboarding wizard. personal: everything bots may reach (the
 * owner's own agent). outreach: the same minus records tagged sensitive, for bots that talk to the
 * outside world. team: its team's saves only (the default).
 */
export const POLICY_PRESETS = ['personal', 'outreach', 'team'] as const;
export type PolicyPreset = (typeof POLICY_PRESETS)[number];

export function presetPolicy(preset: PolicyPreset, inbox: string, canSave: boolean, extraDenyTags: string[] = []): AgentPolicy {
  const deny = [...(preset === 'outreach' ? ['sensitive'] : []), ...extraDenyTags]
    .map((t) => normalizeTag(t))
    .filter((t, i, all): t is string => !!t && all.indexOf(t) === i)
    .map((value) => ({ field: 'tag' as const, value }));
  return {
    read: { everything: preset !== 'team', team: true, allow: [], deny },
    write: { project: inbox, perHour: canSave ? 60 : 0 },
  };
}

export function agentPolicy(p: Pick<Principal, 'policy'>): AgentPolicy {
  // A copy of the default each time: a caller changing its policy never changes every other bot's (QC386-2).
  if (!p.policy) return structuredClone(DEFAULT_AGENT_POLICY);
  const parsed = AgentPolicySchema.safeParse(JSON.parse(p.policy));
  return parsed.success ? parsed.data : structuredClone(DEFAULT_AGENT_POLICY);
}

// Rules use IS, never =, so a NULL column (e.g. a record with no project) gives false, not NULL:
// NOT (NULL) would otherwise hide records that no deny rule actually matches. Matching ignores
// case on both sides, since stored values keep the case they arrived with.
export function ruleSql(rule: PolicyRule, a = 'r'): { sql: string; arg: string } {
  switch (rule.field) {
    // tb_fold is Unicode-aware (db.ts); SQLite's lower() would leave 'É' alone and a deny rule unmatched.
    case 'project':
      return { sql: `tb_fold(${a}.project) IS ?`, arg: foldCase(rule.value) };
    case 'type':
      return { sql: `tb_fold(${a}.type) IS ?`, arg: foldCase(rule.value) };
    case 'source':
      return { sql: `tb_fold(${a}.source) IS ?`, arg: foldCase(rule.value) };
    case 'tag':
      return { sql: `EXISTS (SELECT 1 FROM record_tags pt WHERE pt.record_id = ${a}.id AND pt.tag = ?)`, arg: normalizeTag(rule.value) ?? '' };
    // One record (Access → What was provided → Stop sharing): what is built on it follows by lineage.
    case 'record':
      return { sql: `${a}.id IS ?`, arg: rule.value.trim() };
  }
}

/** SQL condition on `r` (or alias `a`) for the records a policy lets this principal read. */
export function policyFilter(policy: AgentPolicy, who: { id: string; team: string | null }, a = 'r'): { sql: string; args: unknown[] } {
  const allow: string[] = [];
  const args: unknown[] = [];
  if (policy.read.everything) allow.push('1');
  if (policy.read.team) {
    // Its own writes count, and its sub-bots' (a primary bot reads what its team of sub-bots saves).
    const own = `${a}.origin_principal_id = ? OR ${a}.origin_principal_id IN (SELECT id FROM principals WHERE parent_id = ?)`;
    if (who.team) {
      // Its own writes count explicitly: when previewing a move to another team, the principals
      // table still holds the old team.
      allow.push(`${own} OR ${a}.origin_principal_id IN (SELECT id FROM principals WHERE kind = 'agent' AND team = ?)`);
      args.push(who.id, who.id, who.team);
    } else {
      allow.push(own);
      args.push(who.id, who.id);
    }
  }
  for (const rule of policy.read.allow) {
    const s = ruleSql(rule, a);
    allow.push(s.sql);
    args.push(s.arg);
  }
  let sql = allow.length ? `COALESCE(${allow.join(' OR ')}, 0)` : '0';
  if (policy.read.deny.length) {
    const deny = policy.read.deny.map((d) => ruleSql(d, a));
    sql += ` AND NOT (${deny.map((d) => d.sql).join(' OR ')})`;
    args.push(...deny.map((d) => d.arg));
  }
  return { sql, args };
}

type Cond = { sql: string; args: unknown[] };
const and = (...c: Cond[]): Cond => ({ sql: c.map((x) => `(${x.sql})`).join(' AND '), args: c.flatMap((x) => x.args) });

/**
 * Records any app may reach: not being deleted, not from a source apps may not read, and not built
 * on a record that has since been removed (lineage_blocked, set by the records_removed trigger).
 */
function appBaseSql(a: string): Cond {
  return {
    // Records retired by a retention rule (retention.ts), or whose dependencies may be unrecorded
    // (records.ts LINEAGE_INCOMPLETE_TAG), are out of reach of every app and bot.
    sql: `${a}.lifecycle_state NOT IN ('deleted', 'deletion_pending') AND ${a}.lineage_blocked = 0
      AND NOT EXISTS (SELECT 1 FROM record_tags rt_x WHERE rt_x.record_id = ${a}.id AND rt_x.tag IN ('retired', 'lineage-incomplete'))
      AND NOT EXISTS (SELECT 1 FROM lineage_pending lp_x WHERE lp_x.record_id = ${a}.id)
      AND (${a}.source NOT IN (${APP_EXCLUDED_SOURCES.map(() => '?').join(', ')}) OR ${sharedGmailSql(a)})`,
    args: [...APP_EXCLUDED_SOURCES],
  };
}

/**
 * DEC-10: Gmail reaches the owner's apps only from labels the owner shares with them (Import →
 * Google, label by label). A thread's labels are recorded by ID (gmail_thread_labels); it is readable
 * while one of them belongs to a shared label. Bots never read Gmail (agentEligibleSql).
 */
function sharedGmailSql(a: string): string {
  // By Gmail's own label IDs (gmail_thread_labels), never by tag name: two labels can share a tag.
  // And only while its stored record shows the thread as Gmail has it, unedited by the owner (gmail.ts
  // content_current): sharing a label (or a held or uncollected update) never exposes older or
  // owner-written text.
  return `(${a}.source = 'gmail' AND ${a}.owner_override = 0
    AND EXISTS (SELECT 1 FROM gmail_threads gt_g WHERE gt_g.thread_id = ${a}.source_ref AND gt_g.content_current = 1)
    AND EXISTS (SELECT 1 FROM gmail_thread_labels tl_g JOIN gmail_labels gl ON gl.label_id = tl_g.label_id WHERE tl_g.thread_id = ${a}.source_ref AND gl.share_apps = 1))`;
}

/**
 * A record holds what it was derived from and what it cites (summaries, topic syntheses, Ask
 * answers): it is readable only if every such record, transitively, is readable under the same
 * rule. An answer quoting a sensitive record is as sensitive as that record, and stays so when the
 * record is tagged, deleted or denied later. One uncorrelated recursive query: the records the
 * rule refuses, then everything built on them.
 */
function withLineage(base: (alias: string) => Cond, a = 'r'): Cond {
  const b = base('tb_b');
  return and(base(a), {
    sql: `${a}.id NOT IN (WITH RECURSIVE tb_blocked(id) AS (
        SELECT tb_b.id FROM records tb_b WHERE NOT COALESCE((${b.sql}), 0)
        UNION SELECT e.src_id FROM edges e JOIN tb_blocked t ON e.dst_id = t.id WHERE e.rel IN ('derived_from', 'cites'))
      SELECT id FROM tb_blocked)`,
    args: b.args,
  });
}

/**
 * A brief written for the owner's review (briefstate.ts) is not for bots until the owner accepts it: they read the
 * accepted one. A waiting one only if the owner lets them read the newest (Settings → briefs.bots_read); one rejected,
 * replaced or retired never. Held by its own record (QC390-1), and through lineage, nor what was built on it.
 */
function notHeldBriefSql(a: string): Cond {
  return {
    sql: `NOT EXISTS (SELECT 1 FROM brief_proposals tb_bp WHERE tb_bp.record_id = ${a}.id AND tb_bp.state <> 'accepted'
            AND (tb_bp.state <> 'waiting' OR COALESCE((SELECT value FROM app_settings WHERE key = 'briefs.bots_read'), 'accepted') <> 'newest'))`,
    args: [],
  };
}

/**
 * A lesson the owner adopted for one bot (lessons.ts adoptProposal) is read by that bot and its sub-bots only, of all
 * bots. Through lineage, nor what was built on it.
 */
function lessonScopeSql(who: { id: string }, a: string): Cond {
  return {
    sql: `NOT EXISTS (SELECT 1 FROM lesson_scopes tb_ls WHERE tb_ls.record_id = ${a}.id
            AND tb_ls.principal_id <> ? AND tb_ls.principal_id IS NOT (SELECT tb_lp.parent_id FROM principals tb_lp WHERE tb_lp.id = ?))`,
    args: [who.id, who.id],
  };
}

/** What a bot with this policy may read (on `r`): eligibility, the policy, and lineage. */
export function botReadSql(policy: AgentPolicy, who: { id: string; team: string | null }, a = 'r'): Cond {
  return withLineage((x) => and(appBaseSql(x), agentEligibleSql(x), policyFilter(policy, who, x), notHeldBriefSql(x), lessonScopeSql(who, x), squareAgentReadSql(who, x)), a); // TensorSquare fork (docs/fork-ledger.md)
}

/**
 * The read condition on `r` for a connection: for the owner's apps, every record not being deleted
 * and not from an excluded source; for bots, their policy too. Either way, with lineage.
 */
export function readFilter(p: Principal, a = 'r'): Cond {
  // A connection disabled or removed (seen fresh: callers re-read it inside their read transaction, as
  // currentPrincipal does) reads nothing, nor does a dot named through one.
  if (p.status !== 'active' || p.removed_at) return { sql: '0', args: [] };
  // A sub-bot is always bound by its primary bot (principals.ts getPrincipal sets it as the ceiling): without it, nothing.
  if (p.parent_id && !p.ceiling) return { sql: '0', args: [] };
  const own = p.kind === 'agent' ? botReadSql(agentPolicy(p), p, a) : withLineage((x) => and(appBaseSql(x), limitsSql(connectionLimits(p), x)), a);
  // A ChatGPT dot named through a connection: both its own policy and that connection's limits.
  return p.ceiling ? and(own, readFilter(p.ceiling, a)) : own;
}

/**
 * Whether a connection may be shown the owner's private context that no citation bounds (what an uncited TensorBank
 * tool returned, pasted into a person's note or a commitment): the owner's own apps without limits, as for records
 * tagged owner-only and uncited-private. Never a bot, a limited app, or a dot named through either.
 */
export function readsPrivateContext(p: Principal): boolean {
  if (p.kind === 'agent' || !!p.read_limits) return false;
  return p.ceiling ? readsPrivateContext(p.ceiling) : true;
}

const LimitsSchema = z.array(Rule).max(50);

/** The deny rules the owner set on one of their own apps ([] for none); null if unreadable. */
export function connectionLimits(p: Pick<Principal, 'kind' | 'read_limits'>): PolicyRule[] | null {
  if (p.kind === 'agent' || !p.read_limits) return [];
  try {
    const parsed = LimitsSchema.safeParse(JSON.parse(p.read_limits));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Records the limits leave readable: all with none, nothing if the limits can't be read (fail closed). */
function limitsSql(rules: PolicyRule[] | null, a: string): Cond {
  if (rules === null) return { sql: '0', args: [] };
  if (!rules.length) return { sql: '1', args: [] };
  const deny = rules.map((d) => ruleSql(d, a));
  // And never the owner's private context bounded by no citation (records.ts markPrivateContext: a session that called a
  // tool answering about projects, people or watches): what it holds can't be checked against these limits.
  return {
    sql: `NOT COALESCE(${deny.map((d) => d.sql).join(' OR ')}, 0) AND NOT EXISTS (SELECT 1 FROM record_tags pc WHERE pc.record_id = ${a}.id AND pc.tag = 'uncited-private')`,
    args: deny.map((d) => d.arg),
  };
}

/**
 * What a scheduled synthesis (a digest, a brief, a contradiction check) may be written from, on
 * `a`: what the owner's apps may read, not rejected by the owner, and not built (transitively)
 * on anything rejected: a digest of a rejected session is as wrong as the session.
 */
export function synthesisReadSql(a = 'r'): Cond {
  return withLineage((x) => and(appBaseSql(x), { sql: `${x}.review_state <> 'rejected'`, args: [] }), a);
}

/**
 * Sources apps may not read, except where a shared Gmail label allows a thread (DEC-10,
 * sharedGmailSql). Bots never read them.
 */
export const APP_EXCLUDED_SOURCES = ['gmail'];

/**
 * Records a bot can reach at all, before its policy: not being deleted, not rejected, not from an
 * excluded source. Archived and superseded records count: a bot can still fetch them by ID. Used
 * by memory.ts readable() and by the policy preview, so the two always agree.
 */
export function agentEligibleSql(a = 'r'): { sql: string; args: unknown[] } {
  return {
    // Owner-only records (records.ts markOwnerOnly: watch answers, briefings) are never a bot's; through
    // lineage, neither is anything derived from or citing one.
    sql: `${a}.lifecycle_state NOT IN ('deleted', 'deletion_pending') AND ${a}.review_state <> 'rejected' AND ${a}.source NOT IN (${APP_EXCLUDED_SOURCES.map(() => '?').join(', ')})
      AND NOT EXISTS (SELECT 1 FROM record_tags oo_x WHERE oo_x.record_id = ${a}.id AND oo_x.tag = 'owner-only')`,
    args: [...APP_EXCLUDED_SOURCES],
  };
}

/** Counts and a sample of what a policy would let a bot read, for the GUI preview. */
export function previewPolicy(
  db: DB,
  policy: AgentPolicy,
  who: { id: string; team: string | null; ceiling?: Principal | undefined },
): { readable: number; total: number; sample: { id: string; title: string }[] } {
  // Exactly what readable() applies: a sub-bot's within its primary bot (its ceiling) too.
  const own = botReadSql(policy, who);
  const f = who.ceiling ? and(own, readFilter(who.ceiling)) : own;
  const base = agentEligibleSql();
  const readable = (db.prepare(`SELECT COUNT(*) AS n FROM records r WHERE ${f.sql}`).get(...f.args) as { n: number }).n;
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM records r WHERE ${base.sql}`).get(...base.args) as { n: number }).n;
  const sample = db.prepare(`SELECT r.id, r.title FROM records r WHERE ${f.sql} ORDER BY r.updated_at DESC LIMIT 8`).all(...f.args) as { id: string; title: string }[];
  return { readable, total, sample };
}

/** The project a bot's save goes to: the one it named, if its policy lets it save there, else its inbox. */
export function saveProject(policy: AgentPolicy, requested: string | undefined | null): string {
  const want = requested?.trim().toLowerCase();
  if (!want) return policy.write.project;
  return policy.write.projects?.find((p) => p.toLowerCase() === want) ?? policy.write.project;
}
