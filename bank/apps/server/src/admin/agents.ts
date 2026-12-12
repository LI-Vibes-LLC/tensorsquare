import type { Router } from 'express';
import * as z from 'zod';
import { agentPolicy, AgentPolicySchema, DEFAULT_AGENT_POLICY, POLICY_PRESETS, presetPolicy, previewPolicy } from '../agents.js';
import { audit } from '../audit.js';
import { getProfile, INDEX_LIMITS, indexStatus, PLATFORMS, queueIndex, removeBot, saveProfile, setConnectWindow } from '../botindex.js';
import type { AppDeps } from '../deps.js';
import { cancelImport, IMPORT_LIMITS, listImports, startImport } from '../imports.js';
import { LibrarianError, ownerRequests, setLibrarian } from '../librarian.js';
import { createPrincipal, createSubBot, getPrincipal, listPrincipals, RenameError, setPrincipalPolicy, type Principal } from '../principals.js';
import { RecordError, refuseCredentials } from '../records.js';
import { sha256hex } from '../util.js';
import { setupMcpResource } from '../square/mode.js'; // TensorSquare fork (docs/fork-ledger.md)

/**
 * A bot's access as stored (its team and policy together, both of which a save writes), by hash: a save names the one
 * it was edited from, so a stale editor can't undo a change made since (QC387-2, QC388-5).
 */
function accessRev(p: Pick<Principal, 'team' | 'policy'>): string {
  return sha256hex(`${p.team ?? ''}\n${p.policy ?? ''}`).slice(0, 16);
}

// Agents screen: the owner onboards each bot (a ChatGPT dot, a Grok Bot, the Hermes research and
// outreach bots, another MCP app) with a wizard: where it runs, what it's for, what it
// may read, a brief for its index, then connecting and a first test. A bot connects with OAuth;
// while its connect window is open, the approval page offers it first. A ChatGPT dot can't: it uses
// the owner's ChatGPT connection and names itself (bot) on each call, which then runs as the dot
// (mcp/server.ts); via_chatgpt_at is when it last did.

/** How long the approval page offers a bot first after the owner starts connecting it. */
const CONNECT_WINDOW_MIN = 30;

const Team = z.string().trim().min(1).max(40).regex(/^[\p{L}\p{N} ._-]+$/u, 'letters, digits, spaces, ".", "_" or "-"');
const Name = z.string().trim().min(1).max(60);
const Purpose = z.string().trim().max(INDEX_LIMITS.purposeMax);
const Brief = z.string().trim().max(INDEX_LIMITS.briefMax);
const CreateBody = z.object({
  name: Name,
  team: Team.nullable().optional(),
});
const PolicyBody = z.object({
  expected_rev: z.string().max(40).optional(),
  team: Team.nullable().optional(),
  policy: AgentPolicySchema,
});
const OnboardBody = z.object({
  platform: z.enum(PLATFORMS),
  name: Name,
  team: Team.nullable().optional(),
  purpose: Purpose.optional(),
  preset: z.enum(POLICY_PRESETS),
  deny_tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  can_save: z.boolean(),
  index_brief: Brief.optional(),
});
const ProfileBody = z.object({
  platform: z.enum(PLATFORMS),
  purpose: Purpose.nullable(),
  index_brief: Brief.nullable(),
});
const SubBotBody = z.object({
  name: Name,
  team: Team.nullable().optional(),
  purpose: Purpose.optional(),
});
const ImportBody = z.object({
  project: z.string().trim().max(IMPORT_LIMITS.projectMax).nullable().optional(),
  guidance: z.string().trim().max(IMPORT_LIMITS.guidanceMax).nullable().optional(),
});

export function agentRoutes(r: Router, deps: AppDeps): void {
  const { db } = deps;

  const view = (p: Principal) => {
    const policy = agentPolicy(p);
    const stats = db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM records WHERE origin_principal_id = ? AND lifecycle_state <> 'deleted') AS writes,
           (SELECT COUNT(*) FROM audit_log WHERE actor = ? AND action = 'memory.search' AND at >= ?) AS searches_7d,
           (SELECT COUNT(*) FROM audit_log WHERE actor = ? AND action = 'memory.fetch' AND at >= ?) AS reads_7d,
           (SELECT MAX(at) FROM audit_log WHERE actor = ? AND outcome = 'ok') AS last_used_at,
           (SELECT COUNT(*) FROM oauth_tokens WHERE principal_id = ? AND kind = 'refresh' AND revoked_at IS NULL AND expires_at > unixepoch()) AS active_grants,
           (SELECT MAX(at) FROM audit_log WHERE actor = ? AND outcome = 'ok' AND json_extract(detail, '$.via') IS NOT NULL) AS via_chatgpt_at`,
      )
      .get(p.id, p.id, weekAgo(), p.id, weekAgo(), p.id, p.id, p.id) as Record<string, number | string | null>;
    const prof = getProfile(db, p.id);
    const idx = indexStatus(db, p);
    return {
      id: p.id,
      name: p.name,
      team: p.team,
      status: p.status,
      /** A sub-bot: the primary bot it works under (it has no sign-in of its own). */
      parent_id: p.parent_id ?? null,
      created_at: p.created_at,
      policy,
      custom_policy: !!p.policy,
      /** The policy as stored, by hash: a save names the one it was edited from, so a stale editor can't undo a change made since (QC387-2). */
      policy_rev: accessRev(p),
      ...stats,
      preview: previewPolicy(db, policy, p),
      profile: prof
        ? {
            platform: prof.platform,
            purpose: prof.purpose,
            index_brief: prof.index_brief,
            connecting_until: prof.connect_until && prof.connect_until * 1000 > Date.now() ? new Date(prof.connect_until * 1000).toISOString() : null,
            connected_at: prof.connected_at,
          }
        : null,
      index: { state: idx.state, pending_work_id: idx.pending_work_id, built_at: idx.built_at, inputs: idx.inputs, model: idx.model },
    };
  };

  const load = (id: string): Principal => {
    const p = getPrincipal(db, id);
    if (!p || p.kind !== 'agent') throw new RecordError('Agent not found', 'not_found');
    return p;
  };

  const nameTaken = (name: string) => listPrincipals(db).some((p) => p.name.toLowerCase() === name.toLowerCase());

  r.get('/agents', (_req, res) => {
    // As each is loaded for use (a sub-bot with its primary as ceiling), so previews and index states are its own.
    const agents = listPrincipals(db).filter((p) => p.kind === 'agent').map((p) => getPrincipal(db, p.id)!);
    const teams = [...new Set(agents.map((a) => a.team).filter((t): t is string => !!t))].sort();
    res.json({
      agents: agents.map(view),
      teams,
      default_policy: DEFAULT_AGENT_POLICY,
      mcp_url: setupMcpResource(deps.config), // TensorSquare fork (docs/fork-ledger.md)
      connect_window_min: CONNECT_WINDOW_MIN,
    });
  });

  r.get('/agents/:id', (req, res) => {
    res.json(view(load(String(req.params.id))));
  });

  r.post('/agents', (req, res) => {
    const b = CreateBody.parse(req.body);
    refuseCredentials([b.name, b.team]);
    if (nameTaken(b.name)) throw new RecordError(`A connection named "${b.name}" already exists`, 'conflict');
    const p = createPrincipal(db, { kind: 'agent', name: b.name, team: b.team ?? null });
    audit(db, { actor: 'owner', action: 'agent.create', target: p.id, outcome: 'ok', detail: { team: p.team }, ip: req.ip ?? null });
    res.status(201).json(view(p));
  });

  /** The wizard's last step before connecting: creates the bot, its policy and profile, and opens its connect window. */
  r.post('/agents/onboard', (req, res) => {
    const b = OnboardBody.parse(req.body);
    refuseCredentials([b.name, b.team, b.purpose, b.index_brief, ...b.deny_tags]);
    if (nameTaken(b.name)) throw new RecordError(`A connection named "${b.name}" already exists`, 'conflict');
    const policy = presetPolicy(b.preset, `${b.name} inbox`, b.can_save, b.deny_tags);
    const p = db.transaction(() => {
      const created = createPrincipal(db, { kind: 'agent', name: b.name, team: b.team ?? null });
      setPrincipalPolicy(db, created.id, created.team, JSON.stringify(policy));
      saveProfile(db, created.id, { platform: b.platform, purpose: b.purpose || null, index_brief: b.index_brief || null });
      setConnectWindow(db, created.id, CONNECT_WINDOW_MIN);
      return getPrincipal(db, created.id)!;
    })();
    const work = queueIndex(db, p, 'first index');
    audit(db, {
      actor: 'owner',
      action: 'agent.onboard',
      target: p.id,
      outcome: 'ok',
      detail: { platform: b.platform, preset: b.preset, team: p.team, deny: policy.read.deny.length, can_save: b.can_save, index_queued: !!work },
      ip: req.ip ?? null,
    });
    res.status(201).json(view(p));
  });

  r.put('/agents/:id/policy', (req, res) => {
    const p = load(String(req.params.id));
    const b = PolicyBody.parse(req.body);
    refuseCredentials([b.team, b.policy.write.project, ...[...b.policy.read.allow, ...b.policy.read.deny].map((r) => r.value)]);
    // Edited from the policy as it is now: one changed since (Stop sharing in Access, another tab) isn't overwritten.
    if (b.expected_rev !== undefined && b.expected_rev !== accessRev(p)) {
      throw new RecordError('This policy changed since you opened it (perhaps by Stop sharing); reload it and make your change again.', 'conflict');
    }
    setPrincipalPolicy(db, p.id, b.team === undefined ? p.team : b.team, JSON.stringify(b.policy));
    audit(db, { actor: 'owner', action: 'agent.policy', target: p.id, outcome: 'ok', detail: { team: b.team ?? p.team, allow: b.policy.read.allow.length, deny: b.policy.read.deny.length }, ip: req.ip ?? null });
    res.json(view(load(p.id)));
  });

  /** Where the bot runs, what it's for, and the brief its index is written to. */
  r.put('/agents/:id/profile', (req, res) => {
    const p = load(String(req.params.id));
    const b = ProfileBody.parse(req.body);
    refuseCredentials([b.purpose, b.index_brief]);
    const before = getProfile(db, p.id);
    saveProfile(db, p.id, { platform: b.platform, purpose: b.purpose || null, index_brief: b.index_brief || null });
    audit(db, { actor: 'owner', action: 'agent.profile', target: p.id, outcome: 'ok', detail: { platform: b.platform, brief_changed: (before?.index_brief ?? null) !== (b.index_brief || null) }, ip: req.ip ?? null });
    res.json(view(load(p.id)));
  });

  /** Removes the bot: revoked, hidden, its profile and index deleted; the records it saved stay. */
  r.delete('/agents/:id', (req, res) => {
    const p = load(String(req.params.id));
    // The sign-ins the removal revoked, counted in its own transaction, as Connections' removal does (final-4).
    const counted = { revoked: 0 };
    const out = removeBot(db, p.id, counted);
    audit(db, { actor: 'owner', action: 'agent.remove', target: p.id, outcome: out.removed ? 'ok' : 'rejected', detail: { saves_kept: out.saves, revoked: counted.revoked }, ip: req.ip ?? null });
    if (!out.removed) throw new RecordError('This bot was already removed', 'not_found');
    res.json({ removed: true, saves_kept: out.saves });
  });

  /**
   * Adds a sub-bot under this bot (Agents → Add sub-bot): nothing to authorize, it acts through this bot's connection by
   * naming itself. It starts with this bot's policy, team and platform, and can never exceed this bot (its ceiling).
   */
  r.post('/agents/:id/sub-bots', (req, res) => {
    const parent = load(String(req.params.id));
    // A ChatGPT dot has no connection of its own (it names itself through the owner's app): nothing to share.
    if (getProfile(db, parent.id)?.platform === 'chatgpt-dot') throw new RecordError('A ChatGPT dot has no connection of its own to share, so it can\'t have sub-bots. Add another dot instead.', 'invalid');
    const b = SubBotBody.parse(req.body);
    refuseCredentials([b.name, b.team, b.purpose]);
    let sub: Principal;
    try {
      sub = db.transaction(() => {
        const s = createSubBot(db, parent.id, { name: b.name, ...(b.team !== undefined ? { team: b.team } : {}) });
        saveProfile(db, s.id, { platform: getProfile(db, parent.id)?.platform ?? 'other', purpose: b.purpose || null, index_brief: null });
        return getPrincipal(db, s.id)!;
      })();
    } catch (e) {
      if (e instanceof RenameError) throw new RecordError(e.message, e.code);
      throw e;
    }
    const work = queueIndex(db, sub, 'first index');
    audit(db, { actor: 'owner', action: 'agent.sub_bot_create', target: sub.id, outcome: 'ok', detail: { parent: parent.id, team: sub.team, index_queued: !!work }, ip: req.ip ?? null });
    res.status(201).json(view(sub));
  });

  /** Opens the connect window again (the approval page offers this bot first for a while). */
  r.post('/agents/:id/connect', (req, res) => {
    const p = load(String(req.params.id));
    if (p.parent_id) throw new RecordError('A sub-bot has no sign-in of its own: it acts through its primary bot\'s connection, naming itself.', 'invalid');
    if (!getProfile(db, p.id)) saveProfile(db, p.id, { platform: 'other', purpose: null, index_brief: null });
    setConnectWindow(db, p.id, CONNECT_WINDOW_MIN);
    audit(db, { actor: 'owner', action: 'agent.connect_window', target: p.id, outcome: 'ok', ip: req.ip ?? null });
    res.json(view(load(p.id)));
  });

  /**
   * For the wizard's test step. The test message asks the bot to search for a one-off marker, so
   * the search carrying it identifies which connection(s) the bot really used (a ChatGPT dot may use
   * the account's main TensorBank plugin, or both); other activity proves nothing. Also counts the
   * bot's own calls since `since`.
   */
  r.get('/agents/:id/test', (req, res) => {
    const p = load(String(req.params.id));
    const since = typeof req.query.since === 'string' && !Number.isNaN(Date.parse(req.query.since)) ? new Date(req.query.since).toISOString() : weekAgo();
    const marker = typeof req.query.marker === 'string' && /^tb-check-[a-z0-9]{6,20}$/.test(req.query.marker) ? req.query.marker : null;
    const own = (
      db
        .prepare("SELECT COUNT(*) AS n FROM audit_log a WHERE a.actor = ? AND a.action IN ('memory.index', 'memory.search', 'memory.fetch', 'memory.save') AND a.outcome = 'ok' AND a.at >= ?")
        .get(p.id, since) as { n: number }
    ).n;
    const marked = marker
      ? (db
          .prepare(
            `SELECT pr.id, pr.name, pr.kind, COUNT(*) AS calls, MAX(a.at) AS last_at FROM audit_log a JOIN principals pr ON pr.id = a.actor
             WHERE a.action = 'memory.search' AND a.at >= ? AND instr(json_extract(a.detail, '$.query'), ?) > 0 GROUP BY pr.id ORDER BY last_at`,
          )
          .all(since, marker) as { id: string; name: string; kind: string; calls: number; last_at: string }[])
      : [];
    res.json({ since, own_calls: own, marked: marked.map((m) => ({ name: m.name, kind: m.kind, is_this_bot: m.id === p.id, calls: m.calls, last_at: m.last_at })) });
  });

  /** What a bot has been doing: calls per day (last 14 days), its latest calls and its saves. */
  r.get('/agents/:id/activity', (req, res) => {
    const p = load(String(req.params.id));
    const since = new Date(Date.now() - 14 * 86400_000).toISOString();
    const daily = db
      .prepare(
        `SELECT substr(at, 1, 10) AS day,
           SUM(action = 'memory.search') AS searches, SUM(action = 'memory.fetch') AS reads,
           SUM(action = 'memory.save') AS saves, SUM(action IN ('memory.index', 'memory.whats_new')) AS index_reads
         FROM audit_log WHERE actor = ? AND at >= ? AND action LIKE 'memory.%' GROUP BY day ORDER BY day`,
      )
      .all(p.id, since);
    // Latest calls: the action, when, how it went, and for a read the record's title (queries are
    // already redacted in the audit log; record titles are shown only for records still active).
    const recent = (
      db
        .prepare(
          `SELECT a.at, a.action, a.outcome, a.target, json_extract(a.detail, '$.query') AS query, json_extract(a.detail, '$.results') AS results, r.title
           FROM audit_log a LEFT JOIN records r ON r.id = a.target AND r.lifecycle_state = 'active'
           WHERE a.actor = ? AND a.action LIKE 'memory.%' ORDER BY a.id DESC LIMIT 30`,
        )
        .all(p.id) as { at: string; action: string; outcome: string; target: string | null; query: string | null; results: number | null; title: string | null }[]
    ).map((x) => ({ ...x, target: x.title ? x.target : null }));
    const saves = db
      .prepare(
        `SELECT id, title, type, review_state, lifecycle_state, created_at FROM records
         WHERE origin_principal_id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending') ORDER BY created_at DESC LIMIT 20`,
      )
      .all(p.id);
    const unreviewed = (
      db.prepare("SELECT COUNT(*) AS n FROM records WHERE origin_principal_id = ? AND review_state IN ('unreviewed', 'suggested') AND lifecycle_state = 'active'").get(p.id) as {
        n: number;
      }
    ).n;
    res.json({ daily, recent, saves, unreviewed });
  });

  /** The bot's current index, as the owner sees it (the bot sees it only while it is safe to serve). */
  r.get('/agents/:id/index', (req, res) => {
    const p = load(String(req.params.id));
    const s = indexStatus(db, p);
    res.json({ state: s.state, built_at: s.built_at, model: s.model, inputs: s.inputs, pending_work_id: s.pending_work_id, title: s.row?.title ?? null, body_md: s.row?.body_md ?? null });
  });

  r.post('/agents/:id/index/rebuild', (req, res) => {
    const p = load(String(req.params.id));
    const work = queueIndex(db, p, 'requested by the owner');
    audit(db, { actor: 'owner', action: 'agent.index_rebuild', target: p.id, outcome: work ? 'ok' : 'rejected', ip: req.ip ?? null });
    if (!work) throw new RecordError('This bot cannot read any records yet, so there is nothing to index.', 'invalid');
    res.json({ work_id: work, agent: view(load(p.id)) });
  });

  // The Librarian (librarian.ts): whether the bot may ask for briefs, and what it asked, with the briefs written.
  r.get('/agents/:id/librarian', (req, res) => {
    const p = load(String(req.params.id));
    res.json(ownerRequests(db, p.id));
  });

  r.put('/agents/:id/librarian', (req, res) => {
    const p = load(String(req.params.id));
    const b = z.object({ enabled: z.boolean() }).parse(req.body);
    try {
      setLibrarian(db, p.id, b.enabled);
    } catch (err) {
      if (err instanceof LibrarianError) throw new RecordError(err.message, err.code === 'not_found' ? 'not_found' : 'invalid');
      throw err;
    }
    audit(db, { actor: 'owner', action: 'agent.librarian', target: p.id, outcome: 'ok', detail: { enabled: b.enabled }, ip: req.ip ?? null });
    res.json(ownerRequests(db, p.id));
  });

  /** What a policy would let the bot read, before saving it. */
  r.post('/agents/:id/preview', (req, res) => {
    const p = load(String(req.params.id));
    const b = PolicyBody.parse(req.body);
    res.json(previewPolicy(db, b.policy, { id: p.id, team: b.team === undefined ? p.team : b.team, ceiling: p.ceiling }));
  });

  /** What a preset would let a new bot read, for the wizard (no bot exists yet). */
  r.post('/agents/preview-preset', (req, res) => {
    const b = OnboardBody.pick({ preset: true, deny_tags: true, team: true }).parse(req.body);
    res.json(previewPolicy(db, presetPolicy(b.preset, 'inbox', true, b.deny_tags), { id: 'prn_new', team: b.team ?? null }));
  });

  // ---------------------------------------------------------------- ChatGPT memory imports

  r.get('/imports', (_req, res) => {
    res.json({ imports: listImports(db), limits: { entries_per_call: IMPORT_LIMITS.entriesPerCall, per_hour: IMPORT_LIMITS.perHour } });
  });

  r.post('/imports', (req, res) => {
    const b = ImportBody.parse(req.body);
    refuseCredentials([b.project, b.guidance]);
    const id = startImport(db, { project: b.project || null, guidance: b.guidance || null });
    audit(db, { actor: 'owner', action: 'import.start', target: id, outcome: 'ok', ip: req.ip ?? null });
    res.status(201).json({ work_id: id });
  });

  r.post('/imports/:id/cancel', (req, res) => {
    const id = String(req.params.id);
    if (!cancelImport(db, id)) throw new RecordError('No pending import with that id', 'not_found');
    audit(db, { actor: 'owner', action: 'import.cancel', target: id, outcome: 'ok', ip: req.ip ?? null });
    res.json({ ok: true });
  });
}

function weekAgo(): string {
  return new Date(Date.now() - 7 * 86400_000).toISOString();
}
