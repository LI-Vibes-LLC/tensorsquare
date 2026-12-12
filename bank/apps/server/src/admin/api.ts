import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import fs from 'node:fs';
import * as z from 'zod';
import { getArtifact, readArtifact } from '../artifacts.js';
import { audit } from '../audit.js';
import { RULE_FIELDS } from '../agents.js';
import { hasOwner, MAX_PASSWORD_LENGTH, ownerGeneration, ownerUsername, unusedRecoveryCodes, verifyOwnerLogin } from '../auth/owner.js';
import type { AppDeps } from '../deps.js';
import { fixturesPresent } from '../fixtures.js';
import { listPlaybookTasks, loadPlaybook } from '../playbooks.js';
import { decideProjectName, listAliases, markProjectKept, newProjectNames, removeAlias, renameProject } from '../projects.js';
import { getProfile, indexStatus, removeBot } from '../botindex.js';
import { mergeInto, REVIEW_LANES, reviewCounts, reviewQueue, type ReviewLane } from '../review.js';
import { getPrincipal, listAllPrincipals, listPrincipals, removePrincipal, renamePrincipal, RenameError, setPrincipalStatus, setReadLimits } from '../principals.js';
import {
  getRecord,
  getTags,
  insertRecord,
  syncCitations,
  ownerEditRecord,
  RecordError,
  RECORD_LIMITS,
  refuseCredentials,
  setLifecycle,
  setPinned,
  setReviewState,
  type RecordRow,
} from '../records.js';
import { runSearchEval } from '../search/eval.js';
import { latestEvalReport, saveEvalReport } from '../search/eval-store.js';
import { searchRecords, searchTuning } from '../search/search.js';
import { schemaVersion } from '../db/db.js';
import { backupStatus } from '../backup.js';
import { redactSecrets, safeErrorText } from '../secrets.js';
import { SERVER_VERSION } from '../version.js';
import { agentRoutes } from './agents.js';
import { askRoutes } from './ask.js';
import { graphRoutes } from './graph.js';
import { createSession, revokeSession, touchSession } from './sessions.js';
import { uploadRoutes } from './uploads.js';
import { opsAlerts, opsStatus } from '../ops.js';
import { nudges } from '../nudges.js';
import { googleRoutes } from './google.js';
import { voiceRoutes } from './voice.js';
import { evalRoutes } from './evals.js';
import { evaluableTasks } from '../evals.js';
import { writeExport } from '../exporter.js';
import { todayData } from '../today.js';
import { judgeSpot, spotCheckToday, workYield } from '../yield.js';
import { toolsStatus } from '../toolsrev.js';
import { commitmentRoutes } from './commitments.js';
import { peopleRoutes } from './people.js';
import { watchRoutes } from './watches.js';
import { hubRoutes } from './hub.js';
import { retentionRoutes } from './retention.js';
import { sourceRoutes } from './sources.js';
import { sourceRule } from '../sources.js';
import { workerRoutes } from './workers.js';
import { openRouterRoutes } from './openrouter.js';
import { labRoutes } from './lab.js';
import { docPressRoutes } from './docpress.js';
import { triggerRoutes } from './triggers.js';
import { scheduleRoutes } from './schedules.js';
import { providedRoutes } from './provided.js';
import { handoffRoutes } from './handoffs.js';
import { upkeepRoutes } from './upkeep.js';
import { lessonRoutes } from './lessons.js';
import { jobRoutes } from './jobs.js';
import { captureRoutes } from './capture.js';
import { packageRoutes } from './packages.js';
import { firstRunRoutes } from './firstrun.js';
import { githubRoutes } from './github.js';
import { libraryRoutes } from './library.js';
import { settingsRoutes } from './settings.js';
import { restoreRoutes } from './restore.js';
import { deviceRoutes } from './devices.js';
import { freshness, halfLives, type FreshnessInput } from '../freshness.js';
import { dismissDuplicate, duplicateCount, duplicatePairs } from '../duplicates.js';
import { accessReport, recordReaders } from '../access.js';
import { nowIso, nulFreeJson } from '../util.js';
import { returnWork } from '../work.js';
import { squareRoutes } from '../square/routes.js';
import { squareAdminBodyGate } from '../square/gate.js'; // TensorSquare fork (docs/fork-ledger.md)
import { setupMcpResource, setupPublicUrl } from '../square/mode.js'; // TensorSquare fork (docs/fork-ledger.md)

const OVERDUE_HOURS = 24;
/** One search evaluation at a time (it embeds a small corpus with the loaded model). */
let evalRunning = false;

function bearer(req: Request): string | undefined {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7).trim() : undefined;
}

/** Connection names by principal id, plus OAuth client names by client_id (OAuth events are logged by client). */
function principalNames(deps: AppDeps): Map<string, string> {
  const clients = deps.db.prepare('SELECT client_id, client_name FROM oauth_clients WHERE client_name IS NOT NULL').all() as { client_id: string; client_name: string }[];
  return new Map([...clients.map((c) => [c.client_id, c.client_name] as const), ...listAllPrincipals(deps.db).map((p) => [p.id, p.name] as const)]);
}

function actorName(names: Map<string, string>, actor: string): string {
  return names.get(actor) ?? actor;
}

const LoginBody = z.object({ password: z.string().min(1).max(MAX_PASSWORD_LENGTH), code: z.string().min(1).max(64) });
const NewNoteBody = z.object({
  title: z.string().min(1).max(RECORD_LIMITS.titleMax),
  body_md: z.string().max(RECORD_LIMITS.bodyMax),
  project: z.string().max(RECORD_LIMITS.projectMax).nullable().optional(),
  type: z.string().min(1).max(RECORD_LIMITS.typeMax).optional(),
  tags: z.array(z.string().max(100)).max(RECORD_LIMITS.tagsMax).optional(),
});
const EditBody = z.object({
  title: z.string().min(1).max(RECORD_LIMITS.titleMax).optional(),
  body_md: z.string().max(RECORD_LIMITS.bodyMax).optional(),
  project: z.string().max(RECORD_LIMITS.projectMax).nullable().optional(),
  type: z.string().min(1).max(RECORD_LIMITS.typeMax).optional(),
  tags: z.array(z.string().max(100)).max(RECORD_LIMITS.tagsMax).optional(),
  note: z.string().max(500).nullable().optional(),
  /** The revision the editor loaded; a newer one means someone else changed it (409). */
  expected_revision_id: z.string().max(40).nullable().optional(),
  /** The record's updated_at when the editor loaded it (catches metadata-only changes too). */
  expected_updated_at: z.string().max(40).nullable().optional(),
});
const ReviewBody = z.object({ state: z.enum(['unreviewed', 'confirmed', 'disputed', 'rejected']), expected_revision_id: z.string().max(40).optional() });
const LifecycleBody = z.object({ state: z.enum(['active', 'archived']) });
const PinBody = z.object({ pinned: z.boolean() });
const StatusBody = z.object({ status: z.enum(['active', 'disabled']) });
const LimitsBody = z.object({
  deny: z.array(z.object({ field: z.enum(RULE_FIELDS), value: z.string().trim().min(1).max(100) })).max(50),
  /** The limits as the editor loaded them (stored text, or null): a save over a change made since is refused (QC387-2). */
  expected: z.string().max(20000).nullable().optional(),
});
const MergeBody = z.object({
  into: z.string().regex(/^rec_[0-9a-z]{26}$/),
  /** The versions shown of the record merged and the one kept (refused if either has moved on). */
  expected_revision_id: z.string().max(40).optional(),
  expected_into_revision_id: z.string().max(40).optional(),
});
const RenameProjectBody = z.object({ from: z.string().trim().min(1).max(80), to: z.string().trim().min(1).max(80).nullable().optional() });
const DecideNameBody = z.object({ name: z.string().trim().min(1).max(80), decision: z.enum(['keep', 'alias']), into: z.string().trim().min(1).max(80).optional() });

const str = z.string().max(200).optional();
const SearchQuery = z.object({
  q: z.string().max(500).optional(),
  project: str,
  type: str,
  source: str,
  kind: z.enum(['source', 'derived']).optional(),
  origin: z.enum(['ai', 'owner', 'source', 'system']).optional(),
  review: str,
  // Records being deleted or deleted are never listed: no filter names them.
  lifecycle: z.enum(['active', 'superseded', 'archived', 'all']).optional(),
  tag: str,
  stale: z.enum(['1', '0']).optional(),
  pinned: z.enum(['1', '0']).optional(),
  held: z.enum(['1', '0']).optional(),
  fixtures: z.enum(['include', 'exclude', 'only']).optional(),
  sort: z.enum(['relevance', 'newest', 'oldest', 'updated']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).max(10_000_000).optional(),
  prefix: z.enum(['1', '0']).optional(),
  /** 0 turns off meaning-based matches (keyword only). */
  semantic: z.enum(['1', '0']).optional(),
  /** As of a past date: what existed then (search.ts asOf). */
  as_of: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** Only what this device sent (devices.ts). */
  device: z.string().regex(/^dev_[0-9a-z]{26}$/).optional(),
});

function recordDetail(deps: AppDeps, r: RecordRow) {
  const { db } = deps;
  const names = principalNames(deps);
  const revisions = (
    db
      .prepare('SELECT id, seq, title, origin_kind, actor, note, applied, body_sha256, length(body_md) AS chars, created_at FROM revisions WHERE record_id = ? ORDER BY seq DESC')
      .all(r.id) as { id: string; actor: string; [k: string]: unknown }[]
  ).map((v) => ({ ...v, actor_name: actorName(names, v.actor), current: v.id === r.current_revision_id }));
  const edgeRows = (dir: 'out' | 'in') =>
    db
      .prepare(
        dir === 'out'
          ? "SELECT e.rel, r.id, r.title, r.kind, r.type, r.lifecycle_state, e.id AS edge_id, e.origin, e.principal_id, e.confidence, e.evidence, e.resolved_at, e.created_at AS linked_at FROM edges e JOIN records r ON r.id = e.dst_id WHERE e.src_id = ? AND r.lifecycle_state NOT IN ('deleted', 'deletion_pending') ORDER BY e.rel, r.title"
          : "SELECT e.rel, r.id, r.title, r.kind, r.type, r.lifecycle_state, e.id AS edge_id, e.origin, e.principal_id, e.confidence, e.evidence, e.resolved_at, e.created_at AS linked_at FROM edges e JOIN records r ON r.id = e.src_id WHERE e.dst_id = ? AND r.lifecycle_state NOT IN ('deleted', 'deletion_pending') ORDER BY e.rel, r.title",
      )
      .all(r.id)
      .map((e) => {
        const p = (e as { principal_id: string | null }).principal_id;
        return { ...(e as object), principal_name: p ? actorName(names, p) : null };
      });
  const enrichment = db.prepare('SELECT * FROM enrichments WHERE record_id = ? ORDER BY created_at DESC LIMIT 1').get(r.id) as
    | { principal_id: string; [k: string]: unknown }
    | undefined;
  const origin = r.origin_principal_id ? getPrincipal(db, r.origin_principal_id) : undefined;
  const index = db.prepare('SELECT indexed_at, indexed_sha256 FROM search_docs WHERE record_id = ?').get(r.id) as
    | { indexed_at: string; indexed_sha256: string }
    | undefined;
  const workItems = (
    db.prepare("SELECT id, task, status, input_record_ids, result_record_id, created_at FROM work_items WHERE input_record_ids LIKE ? OR result_record_id = ?").all(`%"${r.id}"%`, r.id) as {
      id: string;
      task: string;
      status: string;
      result_record_id: string | null;
      created_at: string;
    }[]
  ).map(({ id, task, status, result_record_id, created_at }) => ({ id, task, status, result_record_id, created_at }));
  return {
    record: r,
    tags: getTags(db, r.id),
    revisions,
    edges: { out: edgeRows('out'), in: edgeRows('in') },
    enrichment: enrichment ? { ...enrichment, principal_name: actorName(names, enrichment.principal_id) } : null,
    origin_principal: origin ? { id: origin.id, name: origin.name, kind: origin.kind } : null,
    artifact: r.original_sha256 ? (getArtifact(db, r.original_sha256) ?? null) : null,
    index: index ? { ...index, current: index.indexed_sha256 === r.body_sha256 } : null,
    work_items: workItems,
    // How current it is now (freshness.ts), with the class it falls in and why it can't be told.
    freshness: (() => {
      const rule = (db.prepare('SELECT decay_class FROM source_rules WHERE source = ?').get(r.source) as { decay_class: string | null } | undefined)?.decay_class ?? null;
      return freshness({ ...(r as unknown as FreshnessInput), rule_class: rule }, Date.now(), halfLives(db));
    })(),
    deletion: (db.prepare('SELECT status, requested_at, completed_at FROM deletions WHERE record_id = ?').get(r.id) as Record<string, string> | undefined) ?? null,
  };
}

function overview(deps: AppDeps) {
  const { db, config } = deps;
  const one = <T>(sql: string, ...args: unknown[]) => db.prepare(sql).get(...args) as T;
  const records = one<Record<string, number>>(`SELECT
      COUNT(*) AS total,
      COALESCE(SUM(kind = 'source'), 0) AS source,
      COALESCE(SUM(kind = 'derived'), 0) AS derived,
      COALESCE(SUM(origin_kind IN ('ai', 'agent') AND review_state IN ('unreviewed', 'suggested') AND lifecycle_state = 'active'), 0) AS needs_review,
      COALESCE(SUM(stale = 1 AND lifecycle_state = 'active'), 0) AS stale,
      COALESCE(SUM(is_fixture = 1), 0) AS fixtures,
      COALESCE(SUM(lifecycle_state = 'archived'), 0) AS archived,
      COALESCE(SUM(owner_override = 1), 0) AS owner_edited
    FROM records WHERE lifecycle_state <> 'deleted'`);
  const heldUpdates = one<{ n: number }>('SELECT COUNT(DISTINCT record_id) AS n FROM revisions WHERE applied = 0').n;
  const bySource = db
    .prepare("SELECT source, COUNT(*) AS count, MAX(created_at) AS last_ingested_at, MAX(observed_at) AS last_observed_at FROM records WHERE lifecycle_state <> 'deleted' GROUP BY source ORDER BY count DESC")
    .all();
  const work = one<{ pending: number; done: number; oldest_pending_at: string | null }>(
    "SELECT COALESCE(SUM(status = 'pending'), 0) AS pending, COALESCE(SUM(status = 'done'), 0) AS done, MIN(CASE WHEN status = 'pending' THEN created_at END) AS oldest_pending_at FROM work_items",
  );
  const weekAgo = new Date(Date.now() - 7 * 86400_000).toISOString();
  const rejected7d = one<{ n: number }>("SELECT COUNT(*) AS n FROM work_submissions WHERE outcome = 'rejected' AND created_at >= ?", weekAgo).n;
  const accepted7d = one<{ n: number }>("SELECT COUNT(*) AS n FROM work_submissions WHERE outcome = 'accepted' AND created_at >= ?", weekAgo).n;
  const principals = listPrincipals(db);
  const lastUsed = one<{ at: string | null }>(
    `SELECT MAX(at) AS at FROM audit_log WHERE actor IN (SELECT id FROM principals) AND outcome = 'ok'`,
  ).at;
  let dbBytes = 0;
  for (const suffix of ['', '-wal']) {
    try {
      dbBytes += fs.statSync(config.dbFile + suffix).size;
    } catch {
      /* in-memory or not yet created */
    }
  }
  const artifacts = one<{ n: number; bytes: number }>('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM artifacts');
  const recoveryLeft = unusedRecoveryCodes(db);

  const attention: { level: 'error' | 'warn' | 'info'; title: string; detail: string; href: string }[] = [];
  const overdueCutoff = new Date(Date.now() - OVERDUE_HOURS * 3600_000).toISOString();
  // A memory import waits for the owner to run it in a chat, not for the scheduled task. A long
  // queue (digests of big sessions) takes several runs, so work is overdue only while nothing has
  // been submitted for a day: then the scheduled task has most likely stopped.
  const progressing = one<{ n: number }>("SELECT COUNT(*) AS n FROM work_submissions WHERE outcome = 'accepted' AND created_at >= ?", overdueCutoff).n > 0;
  const overdue = progressing
    ? 0
    : one<{ n: number }>("SELECT COUNT(*) AS n FROM work_items WHERE status = 'pending' AND task <> 'memory-import' AND created_at < ?", overdueCutoff).n;
  if (overdue) {
    attention.push({
      level: 'error',
      title: `${overdue} AI work item${overdue === 1 ? ' is' : 's are'} overdue`,
      detail: `Pending for more than ${OVERDUE_HOURS} hours. ChatGPT does not report failed scheduled runs, so check the task in ChatGPT.`,
      href: '/operations?tab=queue',
    });
  }
  // Bot health: never connected, index withheld or long out of date, saves piling up.
  for (const bot of listPrincipals(db).filter((p) => p.kind === 'agent' && p.status === 'active')) {
    const ageH = (Date.now() - Date.parse(bot.created_at)) / 3600_000;
    const grants = one<{ n: number }>("SELECT COUNT(*) AS n FROM oauth_tokens WHERE principal_id = ? AND kind = 'refresh' AND revoked_at IS NULL AND expires_at > unixepoch()", bot.id).n;
    const used = one<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE actor = ? AND action LIKE 'memory.%'", bot.id).n;
    if (!grants && !used && ageH > 24) {
      const dot = getProfile(db, bot.id)?.platform === 'chatgpt-dot';
      attention.push(
        dot
          ? { level: 'info', title: `${bot.name} isn't set up in ChatGPT yet`, detail: 'Open its card and use Set up in ChatGPT: it names itself through your ChatGPT connection.', href: '/agents' }
          : { level: 'info', title: `${bot.name} has never connected`, detail: 'Open its card and use Connect to finish setting it up, or remove it.', href: '/agents' },
      );
    }
    const idx = indexStatus(db, bot);
    if (idx.state === 'withheld') {
      attention.push({ level: 'warn', title: `${bot.name}'s index is withheld`, detail: 'It can no longer read a record its index was written from; a new index is queued for ChatGPT.', href: '/agents' });
    } else if (idx.state === 'stale' && idx.built_at && Date.now() - Date.parse(idx.built_at) > 8 * 86400_000) {
      attention.push({ level: 'warn', title: `${bot.name}'s index is over a week old`, detail: 'Check that the scheduled ChatGPT task is still running.', href: '/agents' });
    }
    const piling = one<{ n: number }>("SELECT COUNT(*) AS n FROM records WHERE origin_principal_id = ? AND review_state IN ('unreviewed', 'suggested') AND lifecycle_state = 'active'", bot.id).n;
    if (piling >= 20) {
      attention.push({ level: 'info', title: `${piling} saves from ${bot.name} to review`, detail: 'They stay unreviewed until you confirm them.', href: `/review?lane=bots&by=${bot.id}` });
    }
  }
  if (rejected7d) {
    attention.push({
      level: 'warn',
      title: `${rejected7d} rejected submission${rejected7d === 1 ? '' : 's'} this week`,
      detail: 'TensorBank refused results that failed citation, quote or playbook checks.',
      href: '/operations?tab=submissions',
    });
  }
  // Counted as the Review lane it opens counts them (AI-written, not bot saves: those have their own lane and nudge).
  const aiToReview = reviewCounts(db).ai;
  if (aiToReview) {
    attention.push({
      level: 'warn',
      title: `${aiToReview} AI-written record${aiToReview === 1 ? '' : 's'} to review`,
      detail: 'Summaries and other results written by apps stay unreviewed until you confirm, dispute or reject them.',
      href: '/review?lane=ai',
    });
  }
  if (records.stale) {
    attention.push({
      level: 'warn',
      title: `${records.stale} stale result${records.stale === 1 ? '' : 's'}`,
      detail: 'A record they were built from or cite changed after they were written.',
      href: '/library?stale=1',
    });
  }
  if (heldUpdates) {
    attention.push({
      level: 'info',
      title: `${heldUpdates} source update${heldUpdates === 1 ? '' : 's'} held`,
      detail: 'The source changed after you edited the record. Your edit was kept; compare the revisions.',
      href: '/library?held=1',
    });
  }
  if (recoveryLeft <= 3) {
    attention.push({ level: 'warn', title: `${recoveryLeft} recovery codes left`, detail: 'Make a new set before you run out.', href: '/settings?show=Account' });
  }
  if (principals.length === 0) {
    attention.push({
      level: 'info',
      title: 'ChatGPT is not connected yet',
      detail: 'Add the TensorBank app in ChatGPT developer mode (see docs/plugin-test.md).',
      href: '/connections',
    });
  }
  if (records.fixtures) {
    attention.push({
      level: 'info',
      title: 'Test fixtures are loaded',
      detail: 'Fictional [FIXTURE] records. Remove them with "tensorbank fixtures:clear".',
      href: '/library?fixtures=only',
    });
  }
  const backups = backupStatus(db);
  const hoursSince = (iso: string | null | undefined) => (iso ? (Date.now() - Date.parse(iso)) / 3600_000 : Infinity);
  if (backups.last_error && (!backups.last_ok || backups.last_error.finished_at > backups.last_ok.finished_at)) {
    attention.push({ level: 'error', title: 'The last backup failed', detail: backups.last_error.error, href: '/operations?tab=restore&show=Backups' });
  } else if (!backups.last_ok) {
    attention.push({ level: 'info', title: 'No backup yet', detail: 'The nightly backup runs at 08:30 UTC. Run "tensorbank backup:run" for one now.', href: '/operations?tab=restore&show=Backups' });
  } else if (hoursSince(backups.last_ok.finished_at) > 36) {
    attention.push({ level: 'error', title: 'Backups are overdue', detail: `The last good backup finished ${backups.last_ok.finished_at}.`, href: '/operations?tab=restore&show=Backups' });
  }
  if (backups.last_ok && hoursSince(backups.last_pulled_at) > 72) {
    attention.push({
      level: 'warn',
      title: backups.last_pulled_at ? 'No backup copy reported for 3 days' : 'No backup copy reported yet',
      detail: 'Only a copy tool that reports its copies (packaging/unix/tb-pull-backups.sh) is seen here. If you copy backups another way, check those copies yourself.',
      href: '/operations?tab=restore&show=Backups',
    });
  }
  // Integrity check, restore drill, disk space, Google, the PC collector (ops.ts).
  attention.push(...opsAlerts(db, config, Date.now(), !!backups.last_ok));
  // Steps that would help: refresh ChatGPT's tools, a trigger, new project names, duplicates, collectors (nudges.ts).
  attention.push(...nudges(db));
  const vectorStatus = deps.vectors?.status();
  if (vectorStatus?.state === 'error') {
    attention.push({ level: 'warn', title: 'Search by meaning is unavailable', detail: `Keyword search still works. ${vectorStatus.error ?? ''}`, href: '/operations?tab=system&show=Search' });
  }

  const names = principalNames(deps);
  const recent = (db.prepare('SELECT id, at, actor, action, target, outcome FROM audit_log ORDER BY id DESC LIMIT 12').all() as { actor: string }[]).map((a) => ({
    ...a,
    actor_name: actorName(names, a.actor),
  }));

  return {
    owner: { username: ownerUsername(db) ?? null, recovery_codes_left: recoveryLeft },
    records: { ...records, held_updates: heldUpdates },
    by_source: bySource,
    work: { ...work, overdue, accepted_7d: accepted7d, rejected_7d: rejected7d },
    connections: {
      active: principals.filter((p) => p.status === 'active').length,
      disabled: principals.filter((p) => p.status === 'disabled').length,
      last_used_at: lastUsed,
    },
    storage: { db_bytes: dbBytes, artifacts: artifacts.n, artifact_bytes: artifacts.bytes },
    backups: {
      configured: true,
      last_at: backups.last_ok?.finished_at ?? null,
      last_bytes: backups.last_ok?.bytes ?? null,
      pulled_at: backups.last_pulled_at,
    },
    vectors: vectorStatus ?? null,
    attention,
    recent,
    fixtures_present: fixturesPresent(db),
  };
}

export function adminApi(deps: AppDeps): Router {
  const { db, config } = deps;
  const r = express.Router();
  r.use(squareAdminBodyGate); // TensorSquare fork (docs/fork-ledger.md)
  r.use(express.json({ limit: '8mb', reviver: nulFreeJson }));
  r.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  // Mutations must be same-origin JSON. Browsers can't send a cross-origin bearer header or
  // JSON body without a CORS preflight, and this API never answers preflights.
  const allowedOrigins = new Set([
    `http://127.0.0.1:${config.adminPort}`,
    `http://localhost:${config.adminPort}`,
    ...config.adminExtraOrigins,
    ...(config.adminTailnetHost ? [`https://${config.adminTailnetHost}`] : []),
  ]);
  r.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(origin)) return res.status(403).json({ error: 'bad_origin' });
    // Uploads send raw bytes: application/octet-stream also needs a preflight cross-origin.
    const upload = req.method === 'POST' && (req.path.startsWith('/uploads/') || req.path === '/restore/upload') && req.is('application/octet-stream');
    if (req.method !== 'DELETE' && !upload && !req.is('application/json')) return res.status(415).json({ error: 'json_required' });
    next();
  });

  // Keyed by the whole address: tailnet devices (admin/app.ts tailnetClient) each have their own, IPv6 ones too (the
  // library's default /56 grouping would put a tailnet's devices in one bucket).
  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    ipv6Subnet: false,
    message: { error: 'rate_limited' },
  });

  r.get('/session', (req, res) => {
    const token = bearer(req);
    const s = token ? touchSession(db, token) : null;
    res.json({ authenticated: !!s, owner_exists: hasOwner(db), username: s ? ownerUsername(db) : null, expires_at: s?.expiresAt ?? null, version: SERVER_VERSION });
  });

  r.post('/session', loginLimiter, async (req, res) => {
    const body = LoginBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'invalid_request', message: 'Enter your password and authenticator code.' });
    const out = await verifyOwnerLogin(db, body.data.password, body.data.code);
    if (!out.ok) {
      audit(db, { actor: 'anonymous', action: 'admin.login', outcome: 'denied', detail: { reason: out.reason }, ip: req.ip ?? null });
      const message =
        out.reason === 'locked'
          ? 'Too many failed attempts. Sign-in is locked for 15 minutes.'
          : out.reason === 'no_owner'
            ? 'No owner account exists yet. Run "tensorbank owner:create" on the server.'
            : 'Password or code is incorrect.';
      return res.status(out.reason === 'locked' ? 429 : 401).json({ error: out.reason, message });
    }
    // Created only if the credentials that signed in are still the owner's (an owner reset
    // committed since then voids the sign-in), checked and written under one write lock.
    const s = db.transaction(() => (ownerGeneration(db) === out.generation ? createSession(db, { ip: req.ip, userAgent: req.headers['user-agent'] }) : null)).immediate();
    if (!s) return res.status(401).json({ error: 'invalid', message: 'The owner account changed while signing in. Sign in again.' });
    audit(db, { actor: 'owner', action: 'admin.login', outcome: 'ok', detail: { recovery_code: out.usedRecoveryCode }, ip: req.ip ?? null });
    res.json({ token: s.token, expires_at: s.expiresAt, username: ownerUsername(db), used_recovery_code: out.usedRecoveryCode });
  });

  // Everything below requires a session.
  r.use((req, res, next) => {
    const token = bearer(req);
    if (!token || !touchSession(db, token)) return res.status(401).json({ error: 'unauthenticated' });
    res.locals.adminToken = token;
    next();
  });
  squareRoutes(r, deps); // TensorSquare fork (docs/fork-ledger.md)

  r.delete('/session', (req, res) => {
    revokeSession(db, res.locals.adminToken as string);
    audit(db, { actor: 'owner', action: 'admin.logout', outcome: 'ok', ip: req.ip ?? null });
    res.json({ ok: true });
  });

  r.get('/overview', (_req, res) => {
    res.json(overview(deps));
  });

  /** The Today page: what changed since `since` (default a day ago) and what is waiting. */
  r.get('/today', (req, res) => {
    const raw = typeof req.query.since === 'string' ? Date.parse(req.query.since) : NaN;
    const since = new Date(Number.isNaN(raw) ? Date.now() - 86400_000 : Math.max(raw, Date.now() - 90 * 86400_000)).toISOString();
    const o = overview(deps);
    res.json({ ...todayData(db, since), attention: o.attention, work: o.work, owner: o.owner });
  });

  /** The whole bank as a zip (exporter.ts), streamed; with originals=1, the stored originals too. */
  r.get('/export', async (req, res) => {
    const originals = req.query.originals === '1';
    const day = new Date().toISOString().slice(0, 10);
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="tensorbank-export-${day}.zip"` });
    try {
      const out = await writeExport(db, config, res, { originals });
      audit(db, { actor: 'owner', action: 'export.download', outcome: 'ok', detail: { ...out, originals }, ip: req.ip ?? null });
      res.end();
    } catch (err) {
      audit(db, { actor: 'owner', action: 'export.download', outcome: 'error', detail: { error: safeErrorText(err).slice(0, 200) }, ip: req.ip ?? null });
      res.destroy(err instanceof Error ? err : new Error(String(err))); // a half-written zip must not look complete
    }
  });

  r.get('/records', async (req, res) => {
    const q = SearchQuery.parse(req.query);
    // Meaning-based matches join keyword matches when ranking by relevance.
    const wantsSemantic = !!q.q && (q.sort ?? 'relevance') === 'relevance' && q.semantic !== '0';
    const semantic = wantsSemantic ? await deps.vectors?.nearest(q.q!) : undefined;
    res.json(
      searchRecords(db, {
        semantic,
        q: q.q,
        project: q.project,
        type: q.type,
        source: q.source,
        kind: q.kind,
        origin: q.origin,
        review: q.review,
        lifecycle: q.lifecycle,
        tag: q.tag,
        stale: q.stale === undefined ? undefined : q.stale === '1',
        pinned: q.pinned === undefined ? undefined : q.pinned === '1',
        held: q.held === '1',
        fixtures: q.fixtures,
        sort: q.sort,
        limit: q.limit,
        offset: q.offset,
        prefixLast: q.prefix === '1',
        asOf: q.as_of,
        device: q.device,
      }),
    );
  });

  r.post('/records', (req, res) => {
    const b = NewNoteBody.parse(req.body);
    refuseCredentials([b.title, b.body_md, b.project, b.type, ...(b.tags ?? [])]);
    const id = db.transaction(() => {
      // Notes and quick capture follow their source's rule (Sources): paused or off, nothing is stored.
      if (sourceRule(db, 'manual').mode !== 'collect') throw new RecordError('Notes and quick capture are paused or turned off in Sources.', 'invalid');
      const created = insertRecord(db, {
        kind: 'source',
        type: b.type ?? 'note',
        title: b.title,
        project: b.project ?? null,
        source: 'manual',
        bodyMd: b.body_md,
        originKind: 'owner',
        actor: 'owner',
        reviewState: 'confirmed',
        tags: b.tags ?? [],
        tagOrigin: 'owner',
      });
      syncCitations(db, created, b.title, b.body_md, { origin: 'owner' }); // what a note cites bounds who may read it (and is the owner's to say)
      markProjectKept(db, getRecord(db, created)?.project); // a project the owner named (as stored, after any earlier name)
      return created;
    })();
    audit(db, { actor: 'owner', action: 'record.create', target: id, outcome: 'ok', ip: req.ip ?? null });
    deps.vectors?.nudge();
    res.status(201).json(recordDetail(deps, getRecord(db, id)!));
  });

  const load = (req: Request): RecordRow => {
    const rec = getRecord(db, String(req.params.id));
    // Being deleted is as good as deleted: no reader sees it from the request on, the owner's GUI included, also while a
    // purge is retried.
    if (!rec || rec.lifecycle_state === 'deleted' || rec.lifecycle_state === 'deletion_pending') throw new RecordError('Record not found', 'not_found');
    return rec;
  };

  r.get('/records/:id', (req, res) => {
    res.json(recordDetail(deps, load(req)));
  });

  r.patch('/records/:id', (req, res) => {
    const b = EditBody.parse(req.body);
    refuseCredentials([b.title, b.body_md, b.project, b.type, b.note, ...(b.tags ?? [])]);
    const rec = load(req);
    const updated = ownerEditRecord(db, rec.id, {
      ...(b.title !== undefined ? { title: b.title } : {}),
      ...(b.body_md !== undefined ? { bodyMd: b.body_md } : {}),
      ...(b.project !== undefined ? { project: b.project } : {}),
      ...(b.type !== undefined ? { type: b.type } : {}),
      ...(b.tags !== undefined ? { tags: b.tags } : {}),
      ...(b.note !== undefined ? { note: b.note } : {}),
      ...(b.expected_revision_id ? { expectedRevisionId: b.expected_revision_id } : {}),
      ...(b.expected_updated_at ? { expectedUpdatedAt: b.expected_updated_at } : {}),
    });
    audit(db, { actor: 'owner', action: 'record.edit', target: rec.id, outcome: 'ok', detail: { fields: Object.keys(b) }, ip: req.ip ?? null });
    deps.vectors?.nudge();
    res.json(recordDetail(deps, updated));
  });

  r.post('/records/:id/review', (req, res) => {
    const b = ReviewBody.parse(req.body);
    const rec = setReviewState(db, load(req).id, b.state, b.expected_revision_id);
    audit(db, { actor: 'owner', action: 'record.review', target: rec.id, outcome: 'ok', detail: { state: b.state }, ip: req.ip ?? null });
    res.json(recordDetail(deps, rec));
  });

  r.post('/records/:id/lifecycle', (req, res) => {
    const b = LifecycleBody.parse(req.body);
    const rec = setLifecycle(db, load(req).id, b.state);
    audit(db, { actor: 'owner', action: 'record.lifecycle', target: rec.id, outcome: 'ok', detail: { state: b.state }, ip: req.ip ?? null });
    res.json(recordDetail(deps, rec));
  });

  /** The review queue: one lane's unconfirmed records with likely duplicates, and every lane's count. */
  r.get('/review', (req, res) => {
    const lane = REVIEW_LANES.includes(String(req.query.lane) as ReviewLane) ? (String(req.query.lane) as ReviewLane) : 'bots';
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const by = typeof req.query.by === 'string' && /^prn_[0-9a-z]{26}$/.test(req.query.by) ? req.query.by : undefined;
    res.json({ lane, by: by ?? null, counts: reviewCounts(db), ...reviewQueue(db, lane, offset, by) });
  });

  /** Folds a duplicate into another record (superseded by it, tags carried over). */
  r.post('/records/:id/merge', (req, res) => {
    const b = MergeBody.parse(req.body);
    const from = load(req);
    const into = mergeInto(db, from.id, b.into, { from: b.expected_revision_id, into: b.expected_into_revision_id });
    audit(db, { actor: 'owner', action: 'record.merge', target: from.id, outcome: 'ok', detail: { into: into.id }, ip: req.ip ?? null });
    res.json(recordDetail(deps, into));
  });

  r.post('/records/:id/pin', (req, res) => {
    const b = PinBody.parse(req.body);
    const rec = setPinned(db, load(req).id, b.pinned);
    audit(db, { actor: 'owner', action: 'record.pin', target: rec.id, outcome: 'ok', detail: { pinned: b.pinned }, ip: req.ip ?? null });
    res.json(recordDetail(deps, rec));
  });

  r.get('/records/:id/revisions/:rev', (req, res) => {
    const rec = load(req);
    const rev = db.prepare('SELECT * FROM revisions WHERE id = ? AND record_id = ?').get(String(req.params.rev), rec.id);
    if (!rev) return res.status(404).json({ error: 'not_found', message: 'Revision not found' });
    res.json(rev);
  });

  r.get('/records/:id/original', (req, res) => {
    const rec = load(req);
    const a = rec.original_sha256 ? getArtifact(db, rec.original_sha256) : undefined;
    if (!a) return res.status(404).json({ error: 'not_found', message: 'This record has no stored original.' });
    const bytes = readArtifact(config.artifactsDir, a);
    const name = (a.filename ?? `${rec.id}.bin`).replace(/[^\w.\- ]+/g, '_').slice(0, 120);
    audit(db, { actor: 'owner', action: 'record.original', target: rec.id, outcome: 'ok', ip: req.ip ?? null });
    res
      .set({
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${name}"`,
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'X-Original-Mime': a.mime.replace(/[^\w.+\-/;= ]/g, ''),
      })
      .send(bytes);
  });

  /** Names that map to another project (or to none) as records arrive. */
  r.get('/projects/aliases', (_req, res) => {
    res.json({ aliases: listAliases(db) });
  });

  /** Renames or merges a project (to: null moves its records to no project); the old name becomes an alias. */
  r.post('/projects/rename', (req, res) => {
    const b = RenameProjectBody.parse(req.body);
    refuseCredentials([b.from, b.to]);
    let out: { records: number; policies: number };
    try {
      out = renameProject(db, b.from, b.to ?? null);
    } catch (err) {
      throw new RecordError(err instanceof Error ? err.message : String(err), 'invalid');
    }
    audit(db, { actor: 'owner', action: 'project.rename', target: b.from.slice(0, 80), outcome: 'ok', detail: { to: b.to ?? null, records: out.records, policies: out.policies }, ip: req.ip ?? null });
    res.json(out);
  });

  /** Project names sources brought that the owner hasn't decided on (Build 4): a project of its own, or another name. */
  r.get('/projects/new-names', (_req, res) => {
    res.json({ names: newProjectNames(db) });
  });

  r.post('/projects/new-names/decide', (req, res) => {
    const b = DecideNameBody.parse(req.body);
    refuseCredentials([b.name, b.into]);
    try {
      decideProjectName(db, b.name, b.decision, b.into);
    } catch (err) {
      throw new RecordError(err instanceof Error ? err.message : String(err), 'invalid');
    }
    audit(db, { actor: 'owner', action: 'project.name_decided', target: b.name.slice(0, 80), outcome: 'ok', detail: { decision: b.decision, into: b.into ?? null }, ip: req.ip ?? null });
    res.json({ ok: true });
  });

  r.delete('/projects/aliases/:alias', (req, res) => {
    const alias = String(req.params.alias);
    let removed: boolean;
    try {
      removed = removeAlias(db, alias);
    } catch (err) {
      throw new RecordError(err instanceof Error ? err.message : String(err), 'invalid');
    }
    if (!removed) throw new RecordError('No such alias', 'not_found');
    audit(db, { actor: 'owner', action: 'project.alias_remove', target: alias.slice(0, 80), outcome: 'ok', ip: req.ip ?? null });
    res.json({ ok: true });
  });

  r.get('/projects', (_req, res) => {
    const rows = db
      .prepare(
        `SELECT project, COUNT(*) AS records,
           SUM(kind = 'source') AS sources, SUM(kind = 'derived') AS derived,
           SUM(origin_kind IN ('ai', 'agent') AND review_state IN ('unreviewed', 'suggested')) AS needs_review,
           SUM(stale = 1) AS stale, SUM(is_fixture = 1) AS fixtures,
           MAX(COALESCE(source_created_at, created_at)) AS latest_at, MIN(COALESCE(source_created_at, created_at)) AS earliest_at,
           json_group_array(DISTINCT source) AS sources_list
         FROM records WHERE lifecycle_state = 'active' GROUP BY project ORDER BY latest_at DESC`,
      )
      .all() as { project: string | null; sources_list: string }[];
    const recent = db.prepare(
      "SELECT id, title, kind, type, origin_kind, review_state, COALESCE(source_created_at, created_at) AS at FROM records WHERE lifecycle_state = 'active' AND project IS ? ORDER BY at DESC LIMIT 4",
    );
    // Each project's current-state brief (digests.ts), when one has been written.
    const brief = db.prepare(
      "SELECT b.brief_record_id AS id, r.title, r.updated_at FROM briefs b JOIN records r ON r.id = b.brief_record_id WHERE b.project_folded = tb_fold(?) AND r.lifecycle_state = 'active' AND r.review_state <> 'rejected'",
    );
    res.json({
      projects: rows.map(({ sources_list, ...p }) => ({
        ...p,
        source_names: JSON.parse(sources_list) as string[],
        recent: recent.all(p.project),
        brief: p.project ? (brief.get(p.project) ?? null) : null,
      })),
    });
  });

  r.get('/connections', (_req, res) => {
    const principals = listPrincipals(db);
    const grants = db.prepare(
      "SELECT COUNT(*) AS n FROM oauth_tokens WHERE principal_id = ? AND kind = 'refresh' AND revoked_at IS NULL AND expires_at > unixepoch()",
    );
    const clients = db.prepare(
      'SELECT DISTINCT c.client_name, c.client_id, c.registration FROM oauth_tokens t JOIN oauth_clients c ON c.client_id = t.client_id WHERE t.principal_id = ?',
    );
    const lastUsed = db.prepare("SELECT MAX(at) AS at FROM audit_log WHERE actor = ? AND outcome = 'ok'");
    const subs = db.prepare(
      "SELECT COALESCE(SUM(outcome = 'accepted'), 0) AS accepted, COALESCE(SUM(outcome = 'rejected'), 0) AS rejected FROM work_submissions WHERE principal_id = ?",
    );
    const liveScopes = db.prepare("SELECT DISTINCT scopes FROM oauth_tokens WHERE principal_id = ? AND kind = 'refresh' AND revoked_at IS NULL AND expires_at > unixepoch()");
    const saved = db.prepare("SELECT COUNT(*) AS n FROM records WHERE origin_principal_id = ? AND kind = 'source' AND lifecycle_state <> 'deleted'");
    res.json({
      connections: principals.map((p) => ({
        ...p,
        active_grants: (grants.get(p.id) as { n: number }).n,
        clients: clients.all(p.id),
        last_used_at: (lastUsed.get(p.id) as { at: string | null }).at,
        submissions: subs.get(p.id),
        scopes: [...new Set((liveScopes.all(p.id) as { scopes: string }[]).flatMap((s) => s.scopes.split(' ').filter(Boolean)))].sort(),
        memories_saved: (saved.get(p.id) as { n: number }).n,
        // Whether it has read TensorBank's tools since they changed (toolsrev.ts): a ChatGPT connector to refresh.
        tools: toolsStatus(db, p),
      })),
    });
  });

  r.post('/connections/:id/status', (req, res) => {
    const b = StatusBody.parse(req.body);
    const id = String(req.params.id);
    // Disabling revokes its sign-ins in the same transaction, which counts them (principals.ts setPrincipalStatus).
    const counted = { revoked: 0 };
    if (!setPrincipalStatus(db, id, b.status, counted)) return res.status(404).json({ error: 'not_found', message: 'Connection not found' });
    const revoked = counted.revoked;
    audit(db, { actor: 'owner', action: `connection.${b.status === 'disabled' ? 'disable' : 'enable'}`, target: id, outcome: 'ok', detail: { revoked }, ip: req.ip ?? null });
    res.json({ ok: true, revoked_tokens: revoked });
  });

  /**
   * Renames a connection (Access -> Rename): only what it is called. Its saves keep their source (principals.ts
   * sourceLabel), its sign-ins, records and history stay. A ChatGPT dot's instructions must use the new name.
   */
  r.put('/connections/:id/name', (req, res) => {
    const b = z.object({ name: z.string().max(200) }).parse(req.body);
    const before = getPrincipal(db, String(req.params.id));
    try {
      const p = renamePrincipal(db, String(req.params.id), b.name);
      audit(db, { actor: 'owner', action: 'connection.rename', target: p.id, outcome: 'ok', detail: { from: before?.name ?? null, to: p.name }, ip: req.ip ?? null });
      res.json({ id: p.id, name: p.name });
    } catch (e) {
      if (e instanceof RenameError) return res.status(e.code === 'not_found' ? 404 : 400).json({ error: 'invalid', message: e.message });
      throw e;
    }
  });

  /**
   * Removes a connection (Access -> Remove): its sign-ins are revoked at once, it is disabled, renamed out of the way and
   * left out of every list (a bot's profile and index go too). Records it saved and its audit history stay. Connecting
   * the app again makes a new connection.
   */
  r.delete('/connections/:id', (req, res) => {
    const p = getPrincipal(db, String(req.params.id));
    if (!p || p.removed_at) return res.status(404).json({ error: 'not_found', message: 'Connection not found (or already removed)' });
    // The sign-ins the removal itself revoked, counted in its transaction (verify-6).
    const counted = { revoked: 0 };
    const out = p.kind === 'agent' ? removeBot(db, p.id, counted) : { removed: removePrincipal(db, p.id, counted), saves: (db.prepare("SELECT COUNT(*) AS n FROM records WHERE origin_principal_id = ? AND lifecycle_state <> 'deleted'").get(p.id) as { n: number }).n };
    const revoked = counted.revoked;
    audit(db, { actor: 'owner', action: 'connection.remove', target: p.id, outcome: out.removed ? 'ok' : 'rejected', detail: { kind: p.kind, saves_kept: out.saves, revoked }, ip: req.ip ?? null });
    if (!out.removed) return res.status(404).json({ error: 'not_found', message: 'Connection not found (or already removed)' });
    res.json({ removed: true, saves_kept: out.saves });
  });

  /** Deny rules capping what one of the owner's apps (ChatGPT, Codex) may read: a ceiling for any dot using it. */
  r.put('/connections/:id/limits', (req, res) => {
    const b = LimitsBody.parse(req.body);
    const p = getPrincipal(db, String(req.params.id));
    if (!p || p.kind === 'agent') return res.status(404).json({ error: 'not_found', message: 'Not one of your apps (bots have policies instead).' });
    refuseCredentials(b.deny.map((r) => r.value));
    if (b.expected !== undefined && (b.expected ?? null) !== (p.read_limits ?? null)) {
      throw new RecordError('These limits changed since you opened them (perhaps by Stop sharing); reload and make your change again.', 'conflict');
    }
    setReadLimits(db, p.id, b.deny.length ? JSON.stringify(b.deny) : null);
    audit(db, { actor: 'owner', action: 'connection.limits', target: p.id, outcome: 'ok', detail: { deny: b.deny.length }, ip: req.ip ?? null });
    // The limits as stored now: the editor's version for its next save.
    res.json({ ok: true, read_limits: b.deny, stored: getPrincipal(db, p.id)?.read_limits ?? null });
  });
  r.get('/access', (req, res) => {
    const days = Math.min(90, Math.max(1, Number(req.query.days) || 7));
    res.json(accessReport(db, days));
  });

  r.get('/records/:id/readers', (req, res) => {
    res.json({ readers: recordReaders(db, String(req.params.id)) });
  });

  r.get('/review/duplicates', (_req, res) => {
    res.json({ pairs: duplicatePairs(db), count: duplicateCount(db) });
  });

  r.post('/review/duplicates/dismiss', (req, res) => {
    const b = z.object({ a: z.string().regex(/^rec_[0-9a-z]{26}$/), b: z.string().regex(/^rec_[0-9a-z]{26}$/) }).parse(req.body);
    dismissDuplicate(db, b.a, b.b);
    audit(db, { actor: 'owner', action: 'review.not_duplicates', target: b.a, outcome: 'ok', detail: { other: b.b }, ip: req.ip ?? null });
    res.json({ ok: true });
  });
  r.get('/work', (_req, res) => {
    const names = principalNames(deps);
    const items = (
      db
        .prepare(
          `SELECT w.id, w.task, w.status, w.input_record_ids, w.is_fixture, w.result_record_id, w.rejected_submissions, w.created_at, w.completed_at,
             r.title AS result_title
           FROM work_items w LEFT JOIN records r ON r.id = w.result_record_id ORDER BY w.created_at DESC LIMIT 200`,
        )
        .all() as { input_record_ids: string; [k: string]: unknown }[]
    ).map(({ input_record_ids, ...w }) => ({ ...w, input_count: (JSON.parse(input_record_ids) as string[]).length }));
    const submissions = (
      db
        .prepare('SELECT s.id, s.work_item_id, s.principal_id, s.outcome, s.errors, s.created_at FROM work_submissions s ORDER BY s.created_at DESC LIMIT 200')
        .all() as { principal_id: string; errors: string | null; [k: string]: unknown }[]
    ).map((s) => ({ ...s, principal_name: actorName(names, s.principal_id), errors: s.errors ? (JSON.parse(s.errors) as string[]) : [] }));
    // Items workers set aside (work.ts holdWork), however old: why, by whom, how often, and until when (far ahead: until you
    // return it).
    const held = (
      db
        .prepare(`SELECT id, task, created_at, held_until, hold_reason, hold_count, held_by FROM work_items WHERE status = 'pending' AND held_until IS NOT NULL ORDER BY held_until DESC, created_at LIMIT 500`)
        .all() as { held_by: string | null; held_until: string; [k: string]: unknown }[]
    ).map((h) => ({ ...h, held_by_name: h.held_by ? actorName(names, h.held_by) : null, waits_for_owner: h.held_until >= '9999', active: h.held_until > nowIso() }));
    res.json({ items, submissions, held });
  });

  /** Puts an item a worker set aside back in the queue (Operations → Work queue → Return to queue). */
  r.post('/work/:id/return', (req, res) => {
    const id = String(req.params.id);
    if (!returnWork(db, id)) return res.status(404).json({ error: 'not_found', message: 'That item is not set aside (done, withdrawn or already back in the queue).' });
    audit(db, { actor: 'owner', action: 'work.return', target: id, outcome: 'ok', ip: req.ip ?? null });
    res.json({ ok: true });
  });

  /** What the AI work yields (Operations → Yield): per task and connection, screens, runs (yield.ts). */
  r.get('/work/yield', (req, res) => {
    const days = Math.min(Math.max(Number(req.query.days ?? 30) || 30, 1), 365);
    res.json(workYield(db, days));
  });

  /** Today's spot check: up to five AI results to judge (yield.ts). */
  r.get('/review/spot-check', (_req, res) => {
    res.json(spotCheckToday(db));
  });

  r.post('/review/spot-check/:id', (req, res) => {
    const b = z.object({ verdict: z.enum(['right', 'wrong', 'skip']), expected_revision_id: z.string().max(40).nullish(), shown: z.string().max(64).nullish() }).parse(req.body);
    const id = z.string().regex(/^rec_[0-9a-z]{26}$/).parse(String(req.params.id));
    judgeSpot(db, id, b.verdict, b.expected_revision_id ?? null, b.shown ?? null);
    res.json({ ok: true, ...spotCheckToday(db) });
  });

  r.get('/audit', (req, res) => {
    const before = Number(req.query.before ?? 0) || Number.MAX_SAFE_INTEGER;
    const limit = Math.min(Math.max(Number(req.query.limit ?? 100) || 100, 1), 500);
    const names = principalNames(deps);
    const rows = (
      db.prepare('SELECT * FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT ?').all(before, limit) as { actor: string; detail: string | null; [k: string]: unknown }[]
    ).map((a) => ({ ...a, actor_name: actorName(names, a.actor), detail: a.detail ? (JSON.parse(a.detail) as unknown) : null }));
    res.json({ events: rows });
  });

  r.get('/playbooks', (_req, res) => {
    const evaluable = evaluableTasks(config.playbooksDir);
    const playbooks = listPlaybookTasks(config.playbooksDir).map((task) => {
      try {
        const pb = loadPlaybook(config.playbooksDir, task);
        return {
          task,
          ok: true,
          version: pb.version,
          title: pb.title,
          models: pb.models,
          effort: pb.effort,
          token_budget: pb.tokenBudget,
          max_items: pb.maxItems,
          sha256: pb.sha256,
          instructions: pb.instructions,
          // A version promoted from an evaluation (evals.ts) in place of the file.
          promoted: pb.file.startsWith('promoted:'),
          evaluable: evaluable.includes(task),
        };
      } catch (err) {
        return { task, ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    });
    res.json({ playbooks });
  });

  /** Search tuning in use and the latest evaluation (search/eval.ts, a fictional corpus). */
  r.get('/search/eval', (_req, res) => {
    res.json({ tuning: searchTuning(), report: latestEvalReport(db), running: evalRunning });
  });

  /** Runs the evaluation with the loaded model (about ten seconds), in the background. */
  r.post('/search/eval', (req, res) => {
    const e = deps.vectors?.embedderForEval();
    if (!e) throw new RecordError('Search by meaning is not ready yet, so there is nothing to evaluate.', 'invalid');
    if (evalRunning) return res.status(202).json({ running: true });
    evalRunning = true;
    void runSearchEval(e, searchTuning())
      .then((report) => {
        saveEvalReport(db, report);
        audit(db, { actor: 'owner', action: 'search.eval', outcome: 'ok', detail: { model: report.model }, ip: req.ip ?? null });
      })
      .catch((err: unknown) => console.error(JSON.stringify({ level: 'error', msg: 'search evaluation failed', error: safeErrorText(err) })))
      .finally(() => {
        evalRunning = false;
      });
    res.status(202).json({ running: true });
  });

  r.get('/system', (_req, res) => {
    res.json({
      version: SERVER_VERSION,
      schema_version: schemaVersion(db),
      public_url: setupPublicUrl(config), // TensorSquare fork (docs/fork-ledger.md)
      mcp_resource: setupMcpResource(config), // TensorSquare fork (docs/fork-ledger.md)
      admin: `${config.adminHost}:${config.adminPort}`,
      admin_tailnet_url: config.adminTailnetHost ? `https://${config.adminTailnetHost}` : null,
      sqlite: (db.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v,
      node: process.version,
      uptime_sec: Math.round(process.uptime()),
      memory_rss: process.memoryUsage().rss,
      search: { engine: 'sqlite-fts5-bm25 + sqlite-vec (reciprocal-rank fusion)', vectors: deps.vectors?.status() ?? null, min_similarity: config.vectorMinSim },
      backups: { ...backupStatus(db), keep: config.backupKeep, schedule: 'daily 08:30 UTC' },
      checks: opsStatus(db, config),
    });
  });

  askRoutes(r, deps);
  agentRoutes(r, deps);
  commitmentRoutes(r, deps);
  peopleRoutes(r, deps);
  watchRoutes(r, deps);
  hubRoutes(r, deps);
  retentionRoutes(r, deps);
  sourceRoutes(r, deps);
  workerRoutes(r, deps);
  openRouterRoutes(r, deps);
  labRoutes(r, deps);
  docPressRoutes(r, deps);
  triggerRoutes(r, deps);
  scheduleRoutes(r, deps);
  providedRoutes(r, deps);
  handoffRoutes(r, deps);
  upkeepRoutes(r, deps);
  lessonRoutes(r, deps);
  jobRoutes(r, deps);
  captureRoutes(r, deps);
  packageRoutes(r, deps);
  firstRunRoutes(r, deps);
  githubRoutes(r, deps);
  libraryRoutes(r, deps);
  settingsRoutes(r, deps);
  restoreRoutes(r, deps);
  deviceRoutes(r, deps);
  graphRoutes(r, deps);
  uploadRoutes(r, deps);
  googleRoutes(r, deps);
  voiceRoutes(r, deps);
  evalRoutes(r, deps);

  r.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });
  /**
   * A validation error as said back: field names only where they are the schema's own (a map's key is the caller's text,
   * a credential perhaps: anything but a short lowercase name is shown as <key>), and the whole message redacted (a received value may be quoted).
   */
  const zodMessage = (err: z.ZodError): string =>
    redactSecrets(
      err.issues
        // Only the top-level field (the schema's own: unknown body keys are dropped, not reported) and list positions are
        // named; anything deeper may be a caller's map key (revisions: { <anything>: … }) and is shown as <key>.
        .map((i) => `${i.path.map((p, n) => (typeof p === 'number' || (n === 0 && /^[a-z_]{1,40}$/.test(String(p))) ? String(p) : '<key>')).join('.') || 'body'}: ${i.message}`)
        .join('; '),
    ).text;
  r.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof z.ZodError) return res.status(400).json({ error: 'invalid_request', message: zodMessage(err) });
    if (err instanceof RecordError) {
      return res.status(err.code === 'not_found' ? 404 : err.code === 'conflict' ? 409 : 400).json({ error: err.code, message: err.message });
    }
    if (err instanceof SyntaxError && 'body' in err) return res.status(400).json({ error: 'invalid_json' });
    console.error(JSON.stringify({ level: 'error', msg: 'admin api', error: safeErrorText(err) }));
    res.status(500).json({ error: 'server_error', message: 'Something went wrong on the server.' });
  });
  return r;
}
