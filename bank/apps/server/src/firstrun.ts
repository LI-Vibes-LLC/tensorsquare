import { audit } from './audit.js';
import { queueQuestion } from './askq.js';
import { capture, type CaptureOutcome } from './capture.js';
import type { DB } from './db/db.js';
import { foldCase } from './db/db.js';
import { DIGEST_LIMITS, refreshBriefWork, type BriefPlan } from './digests.js';
import { listSubscriptions } from './events.js';
import { getPrincipal, listPrincipals } from './principals.js';

import { canonicalProject, RecordError, refuseCredentials, setReviewState, syncCitations } from './records.js';
import { SafeFetchError, safeGet, type PageResponse } from './safefetch.js';
import { aiPaused, getSetting, setSetting, SETTING_KEYS } from './settings.js';
import { redactSecrets } from './secrets.js';
import { htmlToMarkdown } from './uploads/extract.js';
import { newId, nowIso } from './util.js';
import type { VectorIndex } from './vectors/index.js';
import { currentWorkId, workOfferedTo } from './work.js';

// The guided first useful workflow (B, docs/first-workflow.md): a new owner connects one app, gives a project its first
// sources (pages by address, files uploaded: no Google needed), asks for research or a brief, and reviews and accepts
// the result, saved as a record, without copying anything between chats (the connected app is woken, or told in one
// line to do its TensorBank work). How long that took, from starting to the first accepted result, is measured.
//
// Its own module, built on what each step already is (connections, capture, uploads, Ask, briefs, review), so
// TensorSquare's onboarding can wrap it: what is remembered is one setting (where it started and what was asked); every
// step's state is read from the bank itself, so a step done elsewhere (a file imported, an answer confirmed in Review)
// counts here too.

export const FIRST_RUN_LIMITS = {
  /** A page read for a source: its size, the redirects followed, and how long it may take. */
  pageBytes: 2 * 1024 * 1024,
  redirects: 3,
  timeoutMs: 15_000,
  /** Sources listed on the screen. */
  listed: 20,
};

interface State {
  /** This run of the guide: a step asked for under another (started again, in another tab) is refused (QC402-2/8). */
  run_id?: string;
  started_at: string;
  project: string;
  kind?: 'ask' | 'brief';
  question?: string;
  work_id?: string;
  asked_at?: string;
  /** Set once, when the first result is accepted: what the time to it was. */
  accepted_record_id?: string;
  accepted_at?: string;
  accepted_ms?: number;
  dismissed_at?: string;
}

function readState(db: DB): State | null {
  const raw = getSetting(db, SETTING_KEYS.firstRun);
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as State;
    if (!s || typeof s.started_at !== 'string' || typeof s.project !== 'string') return null;
    // A run from before runs had ids (QC403-8) is given one, kept with everything it recorded (QC404-6).
    if (!s.run_id) {
      s.run_id = newId('frn');
      writeState(db, s);
    }
    return s;
  } catch {
    return null;
  }
}

const writeState = (db: DB, s: State | null) => setSetting(db, SETTING_KEYS.firstRun, s ? JSON.stringify(s) : null);

/** The project's sources: the owner's records in it, as they came in (not demo ones, nor ones being deleted). */
const SOURCES_IN = `FROM records WHERE kind = 'source' AND is_fixture = 0 AND lifecycle_state NOT IN ('deleted', 'deletion_pending') AND tb_fold(project) = ?`;
const sourceCount = (db: DB, project: string) => (db.prepare(`SELECT COUNT(*) AS n ${SOURCES_IN}`).get(foldCase(project)) as { n: number }).n;

export interface FirstRunView {
  run_id: string | null;
  started: boolean;
  dismissed: boolean;
  project: string | null;
  started_at: string | null;
  mcp_url: string;
  connect: { done: boolean; connections: { id: string; name: string; kind: string; created_at: string }[] };
  sources: { done: boolean; count: number; needed: number; records: { id: string; title: string; source: string; created_at: string }[] };
  ask: {
    done: boolean;
    kind: 'ask' | 'brief' | null;
    question: string | null;
    asked_at: string | null;
    work_id: string | null;
    status: 'pending' | 'done' | 'cancelled' | null;
    cancel_reason: string | null;
  };
  /**
   * How the connected app learns of this work: woken (a work.pending subscription or a trigger whose connection would be
   * given it), or told in one line, which is shown in any case.
   */
  wake: { woken: boolean; by: string[]; prompt: string | null };
  /** The record and the version shown: accepting names both, so only what the owner saw is accepted (QC402-2). */
  result: { done: boolean; record: { id: string; title: string; body_md: string; review_state: string; created_at: string; revision_id: string | null } | null };
  accepted: { done: boolean; at: string | null; record_id: string | null; elapsed_ms: number | null };
}

/** The steps as the bank has them now (and, the first time a result is accepted, the time it took, kept). */
export function firstRunView(db: DB, mcpUrl: string): FirstRunView {
  const s = readState(db);
  const connections = listPrincipals(db)
    .filter((p) => p.kind !== 'agent' && p.status === 'active' && !p.removed_at)
    .map((p) => ({ id: p.id, name: p.name, kind: p.kind, created_at: p.created_at }));
  const project = s ? projectOf(db, s) : null;
  const needed = s?.kind === 'brief' ? DIGEST_LIMITS.briefMinRecords : 1;
  const count = project ? sourceCount(db, project) : 0;
  const records = project
    ? (db.prepare(`SELECT id, title, source, created_at ${SOURCES_IN} ORDER BY created_at DESC LIMIT ?`).all(foldCase(project), FIRST_RUN_LIMITS.listed) as FirstRunView['sources']['records'])
    : [];

  const workId = s ? guideWork(db, s, project) : null;
  const work = workId
    ? (db.prepare('SELECT id, task, status, cancel_reason, result_record_id FROM work_items WHERE id = ?').get(workId) as
        | { id: string; task: string; status: 'pending' | 'done' | 'cancelled'; cancel_reason: string | null; result_record_id: string | null }
        | undefined)
    : undefined;
  const result = work?.result_record_id
    ? (db
        .prepare("SELECT id, title, body_md, review_state, created_at, current_revision_id AS revision_id FROM records WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')")
        .get(work.result_record_id) as FirstRunView['result']['record'] | undefined)
    : undefined;

  // Accepted: the result confirmed (here, in Review, or a brief accepted on its project), when the owner did it.
  let accepted = { done: false, at: null as string | null, record_id: null as string | null, elapsed_ms: null as number | null };
  if (s?.accepted_at) accepted = { done: true, at: s.accepted_at, record_id: s.accepted_record_id ?? null, elapsed_ms: s.accepted_ms ?? null };
  else if (s && result?.review_state === 'confirmed') {
    const at = (db.prepare("SELECT MIN(at) AS at FROM review_events WHERE record_id = ? AND state = 'confirmed'").get(result.id) as { at: string | null }).at ?? nowIso();
    const ms = Math.max(0, Date.parse(at) - Date.parse(s.started_at));
    writeState(db, { ...s, accepted_record_id: result.id, accepted_at: at, accepted_ms: ms });
    audit(db, { actor: 'owner', action: 'firstrun.accepted', target: result.id, outcome: 'ok', detail: { kind: s.kind ?? null, elapsed_ms: ms } });
    accepted = { done: true, at, record_id: result.id, elapsed_ms: ms };
  }

  const by = work?.status === 'pending' ? wakers(db, work.id, work.task) : [];
  return {
    run_id: s?.run_id ?? null,
    started: !!s,
    dismissed: !!s?.dismissed_at,
    project,
    started_at: s?.started_at ?? null,
    mcp_url: mcpUrl,
    connect: { done: connections.length > 0, connections },
    sources: { done: count >= needed, count, needed, records },
    ask: {
      done: !!work,
      kind: s?.kind ?? null,
      question: s?.question ?? null,
      asked_at: s?.asked_at ?? null,
      work_id: work?.id ?? null,
      status: work?.status ?? null,
      cancel_reason: work?.cancel_reason ?? null,
    },
    wake: { woken: by.length > 0, by, prompt: work?.status === 'pending' ? workPrompt(work.id, work.task) : null },
    result: { done: !!result, record: result ?? null },
    accepted,
  };
}

/**
 * The connections that would be woken for this work item and given it (QC402-9, QC403-7): an enabled trigger, or an
 * active work.pending subscription not limited to another task, of a connection nextWork would hand this very item to
 * (its status, routing, holds, inputs and read limits: work.ts workOfferedTo). AI work paused wakes nobody.
 */
function wakers(db: DB, workId: string, task: string): string[] {
  if (aiPaused(db)) return [];
  const gets = new Map<string, boolean>();
  const given = (principalId: string) => {
    if (!gets.has(principalId)) {
      const p = getPrincipal(db, principalId);
      gets.set(principalId, !!p && !p.removed_at && workOfferedTo(db, workId, p));
    }
    return gets.get(principalId)!;
  };
  const names = new Set<string>();
  // Triggers that fire when work waits (one firing on handoffs never wakes for this: QC404-5).
  for (const t of db.prepare("SELECT principal_id FROM work_triggers WHERE enabled = 1 AND fires_on = 'work'").all() as { principal_id: string }[]) {
    if (given(t.principal_id)) names.add(getPrincipal(db, t.principal_id)?.name ?? 'a connection');
  }
  const active = new Set(listSubscriptions(db).filter((x) => x.name === 'work.pending' && x.active).map((x) => x.id));
  for (const sub of db.prepare("SELECT id, principal_id, args FROM event_subscriptions WHERE name = 'work.pending'").all() as { id: string; principal_id: string; args: string }[]) {
    if (!active.has(sub.id)) continue;
    const only = (JSON.parse(sub.args) as { task?: unknown }).task;
    if (typeof only === 'string' && only !== task) continue;
    if (given(sub.principal_id)) names.add(getPrincipal(db, sub.principal_id)?.name ?? 'a connection');
  }
  return [...names];
}

/** The one line to say to the connected app when nothing wakes it: it fetches the work itself (nothing is copied). */
export function workPrompt(workId: string, task: string): string {
  return `Do my TensorBank work: call tensorbank_next_work with work_id "${workId}" (a ${task === 'answer' ? 'question' : task} I queued), follow the playbook it returns using only that item's records, and save the result with tensorbank_submit_result.`;
}

/** Starts (or starts again) with a project for the first sources and question: a new run of the guide. */
export function beginFirstRun(db: DB, project: string): void {
  const name = project.trim().slice(0, 80);
  if (!name) throw new RecordError('Name the project your first sources go in.');
  refuseCredentials([name]);
  writeState(db, { run_id: newId('frn'), started_at: nowIso(), project: canonicalProject(db, name) ?? name });
  audit(db, { actor: 'owner', action: 'firstrun.begin', outcome: 'ok' });
}

/** Hides the guide: the run the screen showed (QC403-8: a tab showing an earlier run can't hide a newer one). */
export function dismissFirstRun(db: DB, runId: string | null): void {
  const s = readState(db);
  if (s?.run_id && s.run_id !== runId) throw new RecordError('The guide was started again meanwhile: reload it.', 'conflict');
  writeState(db, s ? { ...s, dismissed_at: nowIso() } : { started_at: nowIso(), project: '', dismissed_at: nowIso() });
}

/**
 * The guide's project as it is called now (QC403-6): renamed or merged meanwhile, it is followed through its alias;
 * null when it was merged into no project.
 */
function projectOf(db: DB, s: State): string | null {
  return s.project ? canonicalProject(db, s.project) : null;
}

/**
 * The work the guide asked for, followed as it is replaced: through replaced_by (currentWorkId), and for a brief, which
 * the schedule queues afresh when what it is written from changes (work.ts, no link kept), the project's newest brief
 * since it was asked (QC403-5).
 */
function guideWork(db: DB, s: State, project: string | null): string | null {
  if (!s.work_id) return null;
  const id = currentWorkId(db, s.work_id);
  if (s.kind !== 'brief' || !project) return id;
  if ((db.prepare('SELECT status FROM work_items WHERE id = ?').get(id) as { status: string } | undefined)?.status !== 'cancelled') return id;
  return latestBrief(db, project, s.asked_at ?? s.started_at) ?? id;
}

/** The project's newest brief work since `since` that wasn't called off. */
function latestBrief(db: DB, project: string, since: string, pendingOnly = false): string | null {
  const row = db
    .prepare(
      `SELECT id FROM work_items WHERE task = 'brief' AND json_extract(params, '$.project_folded') = ? AND created_at >= ?
         AND status ${pendingOnly ? "= 'pending'" : "<> 'cancelled'"} ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(foldCase(project), since) as { id: string } | undefined;
  return row?.id ?? null;
}

/**
 * The guide as it is, for a step asked for under run `runId` (the one the owner's screen showed): refused when the guide
 * was started again or hidden since (in another tab, say), so nothing is done for, or written over, another run. Its
 * project as it is called now.
 */
function started(db: DB, runId: string): State {
  const s = readState(db);
  if (!s || !s.project) throw new RecordError('Start the guide first: name the project your sources go in.', 'conflict');
  if (s.run_id !== runId || s.dismissed_at) throw new RecordError('The guide was started again or hidden meanwhile: reload it.', 'conflict');
  const project = projectOf(db, s);
  if (!project) throw new RecordError('The guide’s project was merged into no project: start the guide again.', 'conflict');
  return { ...s, project };
}

/** How a page is fetched (safefetch.ts safeGet; tests and TensorSquare give their own). */
export type PageGetter = (url: string, opts: { timeoutMs: number; maxResponseBytes: number }) => Promise<PageResponse>;
const defaultGetter: PageGetter = (url, opts) => safeGet(url, { ...opts, headers: { accept: 'text/html, text/plain, text/markdown;q=0.9, */*;q=0.1', 'accept-encoding': 'identity', 'user-agent': 'TensorBank (page saved by its owner)' } });

const PAGE_TYPES = /^(text\/html|application\/xhtml\+xml|text\/plain|text\/markdown)\b/i;

/**
 * The character set an HTML page's own meta element declares (<meta charset> or <meta http-equiv="Content-Type"
 * content="…; charset=…">), from real elements only. The markup is read in document order, as the HTML encoding
 * prescan reads it: comments, <!…> and <?…> are skipped whole, every tag's attributes are read with their quotes (a
 * tag quoted inside another's attribute is only text), and the text of script, style, title and textarea elements is
 * skipped to its end tag, so a declaration quoted or commented out anywhere doesn't count (QC404-7, QC405-3).
 */
function metaCharset(head: string): string | undefined {
  const s = head;
  const lower = s.toLowerCase();
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt < 0) return undefined;
    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4);
      if (end < 0) return undefined;
      i = end + 3;
      continue;
    }
    const tag = /^<(\/?)([a-z][a-z0-9-]*)/i.exec(s.slice(lt, lt + 64));
    if (!tag) {
      // <!doctype …>, <?…>, a stray '<': to the next '>' (or just past the '<').
      if (s[lt + 1] === '!' || s[lt + 1] === '?') {
        const end = s.indexOf('>', lt);
        if (end < 0) return undefined;
        i = end + 1;
      } else i = lt + 1;
      continue;
    }
    // The tag's attributes, read with their quotes, to the '>' that ends it.
    const attrs = new Map<string, string>();
    let j = lt + tag[0].length;
    for (;;) {
      while (j < s.length && /[\s/]/.test(s[j]!)) j++;
      if (j >= s.length) return undefined;
      if (s[j] === '>') break;
      const name = /^[^\s/>=]+/.exec(s.slice(j, j + 256))?.[0] ?? s[j]!;
      j += name.length;
      while (j < s.length && /\s/.test(s[j]!)) j++;
      let value = '';
      if (s[j] === '=') {
        j++;
        while (j < s.length && /\s/.test(s[j]!)) j++;
        const q = s[j];
        if (q === '"' || q === "'") {
          const end = s.indexOf(q, j + 1);
          if (end < 0) return undefined;
          value = s.slice(j + 1, end);
          j = end + 1;
        } else {
          const v = /^[^\s>]*/.exec(s.slice(j))![0];
          value = v;
          j += v.length;
        }
      }
      const key = name.toLowerCase();
      if (!attrs.has(key)) attrs.set(key, value);
    }
    i = j + 1;
    const tagName = tag[2]!.toLowerCase();
    if (tag[1]) continue; // an end tag
    if (tagName === 'meta') {
      const direct = attrs.get('charset')?.trim();
      if (direct) return direct;
      if (attrs.get('http-equiv')?.trim().toLowerCase() === 'content-type') {
        const inContent = /charset\s*=\s*["']?([\w.:-]+)/i.exec(attrs.get('content') ?? '')?.[1];
        if (inContent) return inContent;
      }
    } else if (tagName === 'script' || tagName === 'style' || tagName === 'title' || tagName === 'textarea') {
      // Raw text: nothing in it is markup, a '<!--' included, up to its end tag: the whole name, then a delimiter
      // (`</scripture>` inside a script is its text: QC406-2), HTML's own whitespace only (QC407-5: not a vertical tab).
      const close = new RegExp(`</${tagName}[ \\t\\n\\r\\f/>]`, 'g');
      close.lastIndex = i;
      const end = close.exec(lower)?.index;
      if (end === undefined) return undefined;
      i = end;
    }
  }
  return undefined;
}

/**
 * A page's text as its site sent it (QC403-3): only as sent (no Content-Encoding but identity: one compressed despite
 * being asked not to is refused), in its character set (the Content-Type's, else an HTML page's own meta tag, else
 * UTF-8), read strictly: a set this server doesn't know, or bytes that aren't valid in it, are refused, never saved as
 * replacement characters.
 */
function pageText(res: PageResponse, type: string): string {
  const enc = (res.contentEncoding ?? '').trim().toLowerCase();
  if (enc && enc !== 'identity') throw new RecordError('That page came compressed in a way TensorBank doesn’t read: save its text with Capture instead.');
  const declared = /;\s*charset\s*=\s*"?([\w.:-]+)"?/i.exec(type)?.[1];
  const meta = /html/i.test(type) ? metaCharset(res.bytes.subarray(0, 4096).toString('latin1')) : undefined;
  const charset = (declared ?? meta ?? 'utf-8').toLowerCase();
  let decoder: InstanceType<typeof TextDecoder>;
  try {
    decoder = new TextDecoder(charset, { fatal: true });
  } catch {
    // The page's own words are never echoed (a credential can sit where a charset name goes: QC407-1).
    throw new RecordError('That page is in a character set TensorBank doesn’t read: save its text with Capture instead.');
  }
  try {
    return decoder.decode(res.bytes);
  } catch {
    throw new RecordError('That page’s text isn’t valid in its own character set: save its text with Capture instead.');
  }
}

/**
 * A page the owner pasted, read and saved as a source of the project (capture.ts, kind page, by its address). Only a
 * public https address is read (safefetch.ts), redirects followed a few times (each address checked again), only a page
 * of text or HTML, whole and of a bounded size; one cut short is refused rather than saved in part.
 */
export async function addPageSource(db: DB, runId: string, rawUrl: string, getter: PageGetter = defaultGetter): Promise<CaptureOutcome> {
  started(db, runId);
  let url = rawUrl.trim();
  if (/^http:\/\//i.test(url)) url = `https://${url.slice(7)}`;
  let res: PageResponse | null = null;
  try {
    for (let hop = 0; ; hop++) {
      res = await getter(url, { timeoutMs: FIRST_RUN_LIMITS.timeoutMs, maxResponseBytes: FIRST_RUN_LIMITS.pageBytes });
      const to = res.status >= 300 && res.status < 400 ? res.location : null;
      if (!to) break;
      if (hop >= FIRST_RUN_LIMITS.redirects) throw new RecordError('That address redirects too many times.');
      url = new URL(to, url).toString();
    }
  } catch (err) {
    if (err instanceof SafeFetchError) throw new RecordError(`That page can’t be read: ${err.message}`);
    throw err;
  }
  if (res.status < 200 || res.status >= 300) throw new RecordError(`That page can’t be read (the site answered ${res.status}). Save its text with Capture instead.`);
  const type = res.contentType ?? '';
  if (!PAGE_TYPES.test(type)) throw new RecordError('That address isn’t a web page of text (a file to download, say): upload the file instead.');
  if (res.truncated) throw new RecordError(`That page is over ${FIRST_RUN_LIMITS.pageBytes / 1024 / 1024} MB: save the part you need with Capture instead.`);
  const raw = pageText(res, type);
  const page = /html/i.test(type) ? htmlToMarkdown(raw) : { title: null, body: raw };
  // Redacted whole, then cut to a title's length (QC403-2: a cut could leave a credential no rule recognises).
  const title = redactSecrets((page.title ?? '').trim() || new URL(url).hostname).text.slice(0, 300);
  // Read again after the wait: the project of the run still going (refused if it was started again meanwhile).
  const s = started(db, runId);
  const out = db.transaction(() => {
    const o = capture(db, { kind: 'page', title, text: page.body, url, project: s.project, tags: ['first-workflow'] });
    // What the whole page names, as it came and before conversion (which drops attributes, and an id with them), bounds
    // who may read the record, as for an uploaded file (uploads/index.ts: QC402-1); in the same transaction.
    if (o.status !== 'duplicate') syncCitations(db, o.record_id, '', raw);
    return o;
  })();
  audit(db, { actor: 'owner', action: 'firstrun.page', target: out.record_id, outcome: 'ok', detail: { status: out.status } });
  return out;
}

export type FirstAsk =
  | { queued: true; work_id: string }
  | { queued: false; message: string; plan?: BriefPlan };

const BRIEF_REFUSED: Partial<Record<BriefPlan, string>> = {
  too_few: `A brief needs at least ${DIGEST_LIMITS.briefMinRecords} sources in the project: add another.`,
  not_a_project: 'That project can’t have a brief (an inbox): start the guide again with another project.',
  current: 'The project’s brief is already up to date: it is in Projects.',
  // Digests of the project's long sources come first (digests.ts planBrief), done by your app like any work (QC402-11).
  waiting: 'Summaries of the project’s longer sources are being written first: ask for the brief again once your app has done them.',
  queued_already: 'A brief of this project is already queued: it is in Projects.',
};

/** Asks for research (a question answered from the project's sources) or the project's brief. */
export async function askFirst(db: DB, vectors: VectorIndex | undefined, playbooksDir: string, runId: string, ask: { kind: 'ask' | 'brief'; question?: string }): Promise<FirstAsk> {
  const s0 = started(db, runId);
  if (ask.kind === 'ask') {
    const question = (ask.question ?? '').trim();
    if (question.length < 3 || question.length > 500) throw new RecordError('Ask a question of 3-500 characters.');
    const q = await queueQuestion(db, vectors, playbooksDir, { question, project: s0.project });
    if (!q.queued) return { queued: false, message: `${q.message} Add a source that answers it, then ask again.` };
    // Written onto the guide as it is now, only if it is still this run (QC402-8): otherwise the question stays in Ask.
    const s = readState(db);
    if (!s || s.run_id !== runId || s.dismissed_at) throw new RecordError('The guide was started again or hidden meanwhile: your question is in Ask.', 'conflict');
    writeState(db, { ...s, kind: 'ask', question, work_id: q.id, asked_at: nowIso() });
    return { queued: true, work_id: q.id };
  }
  // As the hourly schedule would: a brief is of a few sources, not one (refreshing by hand doesn't check it).
  if (sourceCount(db, s0.project) < DIGEST_LIMITS.briefMinRecords) {
    writeState(db, { ...s0, kind: 'brief' });
    return { queued: false, plan: 'too_few', message: BRIEF_REFUSED.too_few! };
  }
  const r = refreshBriefWork(db, s0.project);
  if (r.work_id) {
    writeState(db, { ...s0, kind: 'brief', question: `The brief for ${s0.project}`, work_id: r.work_id, asked_at: nowIso() });
    return { queued: true, work_id: r.work_id };
  }
  // One already queued for the project is the one the guide follows (QC403-5).
  const queued = r.plan === 'queued_already' ? latestBrief(db, s0.project, '0000', true) : null;
  if (queued) {
    writeState(db, { ...s0, kind: 'brief', question: `The brief for ${s0.project}`, work_id: queued, asked_at: nowIso() });
    return { queued: true, work_id: queued };
  }
  // Not this guide's to ask (up to date, waiting for digests), but its kind is remembered for the sources step.
  writeState(db, { ...s0, kind: 'brief' });
  return { queued: false, plan: r.plan, message: BRIEF_REFUSED[r.plan] ?? 'No brief was queued: try again in a moment.' };
}

/**
 * Accepts the result (it is confirmed, so it is saved as the owner's: a brief becomes the project's accepted brief) or
 * rejects it (then ask again), the same as in Review. Only the record and version the owner was shown (QC402-2): a
 * result replaced or edited since is refused, to be reviewed again.
 */
export function decideFirst(db: DB, runId: string, d: { decision: 'accept' | 'reject'; record_id: string; revision_id: string | null }): void {
  const s = started(db, runId);
  const workId = guideWork(db, s, s.project);
  const rec = workId ? (db.prepare('SELECT result_record_id FROM work_items WHERE id = ?').get(workId) as { result_record_id: string | null } | undefined)?.result_record_id : null;
  if (!rec) throw new RecordError('There is no result to review yet.', 'conflict');
  if (rec !== d.record_id) throw new RecordError('The result changed since it was shown: review it again.', 'conflict');
  setReviewState(db, rec, d.decision === 'accept' ? 'confirmed' : 'rejected', d.revision_id ?? '');
  if (d.decision === 'reject') {
    const { work_id: _w, asked_at: _a, ...rest } = s;
    writeState(db, rest);
  }
}
