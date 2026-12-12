import type { DB } from '../db/db.js';
import { ingestSourceItem, provenanceOf, RECORD_LIMITS, syncCitations } from '../records.js';
import { sourceRule } from '../sources.js';
import { collectionPaused } from '../settings.js';
import { findSecrets, redactSecrets } from '../secrets.js';
import { decodeEntities, htmlToMarkdown } from '../uploads/extract.js';
import { nowIso, sha256hex } from '../util.js';
import { connection, GOOGLE, GoogleError, type GoogleApi } from './client.js';
import { logCollectionError } from '../diagnostics.js';

// Gmail (DEC-10): nothing is collected until the owner turns a label on, and collected threads
// stay private to the owner (apps and bots can't read them) unless their label is also shared with
// apps. One record per thread (source gmail, type email-thread), tagged with its labels as
// gmail/<label>; the newest threads first, then older ones a page per run up to a cap.

export const GMAIL_SOURCE = 'gmail';

export const GMAIL_LIMITS = {
  pageSize: 50,
  /** Threads fetched per sync run (all labels together); the rest wait for the next run. */
  threadsPerRun: 150,
  /** How far back a label is collected. */
  threadsPerLabel: 3000,
  bodyChars: 1_500_000,
  /** Known threads re-checked per run (their labels: what sharing grants). */
  recheckPerRun: 50,
  /** Of those, at most this many marked as changed; the rest are the longest unchecked. */
  recheckMarked: 35,
  /** Label tags a thread record carries (for finding mail; sharing goes by label ID). */
  labelTags: 20,
  /** Pages of Gmail history read per run. */
  historyPages: 10,
};

/** System labels worth offering; the rest (spam, trash, drafts, categories, unread) are not. */
const SYSTEM_LABELS: Record<string, string> = { INBOX: 'Inbox', SENT: 'Sent', STARRED: 'Starred', IMPORTANT: 'Important' };

/** The record tag for a label: gmail/<name>, made to fit the tag limit (a hash keeps long names apart). */
export function labelTag(name: string): string {
  const full = `gmail/${name}`
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}\-_./]/gu, '');
  return full.length <= RECORD_LIMITS.tagMax ? full : `${full.slice(0, RECORD_LIMITS.tagMax - 7)}-${sha256hex(full).slice(0, 6)}`;
}

export interface GmailLabelRow {
  label_id: string;
  name: string;
  tag: string;
  kind: string;
  collect: number;
  share_apps: number;
  backfill_token: string | null;
  backfill_done: number;
  sweep: number;
  threads: number;
  synced_at: string | null;
}

export function listLabels(db: DB): GmailLabelRow[] {
  return db.prepare("SELECT * FROM gmail_labels ORDER BY kind = 'user', name COLLATE NOCASE").all() as GmailLabelRow[];
}

/** Reads the account's labels and keeps the list current (new labels start off). */
export async function refreshLabels(db: DB, api: GoogleApi): Promise<GmailLabelRow[]> {
  const j = await api.json<{ labels?: { id: string; name: string; type?: string }[] }>(`${GOOGLE.gmail}/labels`);
  // Names are shown, stored and made into tags: redacted in full first (IDs are kept as Gmail's).
  const labels = (j.labels ?? []).flatMap((l) =>
    l.type === 'system' ? (SYSTEM_LABELS[l.id] ? [{ id: l.id, name: SYSTEM_LABELS[l.id]!, kind: 'system' }] : []) : [{ id: l.id, name: redactSecrets(String(l.name ?? '')).text.trim() || 'Unnamed label', kind: 'user' }],
  );
  const now = nowIso();
  // Labels whose names normalise alike ("Customer Updates", "Customer-Updates") get distinct tags.
  // (Tags are for finding mail; what is shared is decided by label ID.)
  const byTag = new Map<string, number>();
  for (const l of labels) byTag.set(labelTag(l.name), (byTag.get(labelTag(l.name)) ?? 0) + 1);
  const tagFor = (l: { id: string; name: string }) => {
    const t = labelTag(l.name);
    const tag = byTag.get(t)! > 1 ? `${t.slice(0, RECORD_LIMITS.tagMax - 5)}-${sha256hex(l.id).slice(0, 4)}` : t;
    // Checked as stored: normalizing (backslashes, spaces dropped) can assemble a credential from a name
    // that held none; such a label's tag is named from its ID instead.
    return findSecrets(tag).length ? `gmail/label-${sha256hex(l.id).slice(0, 12)}` : tag;
  };
  db.transaction(() => {
    // A tag the stored-credential sweep replaced (maintenance.ts: a 'redacted-' stand-in, which the owner's tag rules were
    // remapped to) is kept, so new mail lands under the tag those rules match (QC350-2).
    const up = db.prepare(
      `INSERT INTO gmail_labels (label_id, name, tag, kind, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (label_id) DO UPDATE SET name = excluded.name, tag = CASE WHEN gmail_labels.tag LIKE 'redacted-%' THEN gmail_labels.tag ELSE excluded.tag END, kind = excluded.kind, updated_at = excluded.updated_at`,
    );
    for (const l of labels) up.run(l.id, l.name.slice(0, 200), tagFor(l), l.kind, now);
    // A label deleted in Gmail is gone for good: not collected, not shared, and no thread is a member
    // of it any more (memberships are what sharing grants), whatever it was set to.
    const ids = JSON.stringify(labels.map((l) => l.id));
    for (const { label_id } of db.prepare('SELECT label_id FROM gmail_labels WHERE label_id NOT IN (SELECT value FROM json_each(?))').all(ids) as { label_id: string }[]) labelGone(db, label_id);
  })();
  return listLabels(db);
}

/** A label Gmail no longer has: not collected, not shared, and its thread memberships removed. */
function labelGone(db: DB, labelId: string): void {
  db.prepare('UPDATE gmail_labels SET collect = 0, share_apps = 0, updated_at = ? WHERE label_id = ?').run(nowIso(), labelId);
  db.prepare('DELETE FROM gmail_thread_labels WHERE label_id = ?').run(labelId);
}

export function setLabel(db: DB, labelId: string, patch: { collect?: boolean; share_apps?: boolean }): GmailLabelRow | null {
  const cur = db.prepare('SELECT * FROM gmail_labels WHERE label_id = ?').get(labelId) as GmailLabelRow | undefined;
  if (!cur) return null;
  db.prepare('UPDATE gmail_labels SET collect = ?, share_apps = ?, updated_at = ? WHERE label_id = ?').run(
    patch.collect === undefined ? cur.collect : patch.collect ? 1 : 0,
    patch.share_apps === undefined ? cur.share_apps : patch.share_apps ? 1 : 0,
    nowIso(),
    labelId,
  );
  return db.prepare('SELECT * FROM gmail_labels WHERE label_id = ?').get(labelId) as GmailLabelRow;
}

// ------------------------------------------------------------------ rendering

interface Part {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { size?: number; data?: string; attachmentId?: string };
  parts?: Part[];
}

export interface GmailMessage {
  id: string;
  threadId?: string;
  labelIds?: string[];
  internalDate?: string;
  payload?: Part;
}

export interface GmailThread {
  id: string;
  historyId?: string;
  messages?: GmailMessage[];
}

const header = (p: Part | undefined, name: string) => p?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value?.trim() ?? '';

const decode = (data: string) => Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

/** The message's text (plain preferred, else HTML converted) and its attachments' names. */
function messageText(p: Part | undefined): { text: string; attachments: string[] } {
  const attachments: string[] = [];
  let plain = '';
  let html = '';
  const walk = (x: Part | undefined) => {
    if (!x) return;
    // A part with a file name is an attachment (its content isn't fetched), whatever its type.
    if (x.filename) {
      attachments.push(x.filename);
      return;
    }
    const mt = (x.mimeType ?? '').toLowerCase();
    if (mt === 'text/plain' && x.body?.data && !plain) plain = decode(x.body.data);
    else if (mt === 'text/html' && x.body?.data && !html) html = decode(x.body.data);
    for (const c of x.parts ?? []) walk(c);
  };
  walk(p);
  const text = plain.trim() ? plain : html ? htmlToMarkdown(html).body : '';
  return { text: trimQuoted(text), attachments };
}

/** Drops the quoted earlier messages a reply carries (the thread has them already). */
export function trimQuoted(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    // "On Tue, 3 Mar 2026 at 10:00, Ana <ana@x> wrote:" (sometimes wrapped over two lines), or Outlook's separator.
    if (/^\s*On\b.{4,200}\bwrote:\s*$/.test(l) || (/^\s*On\b.{4,200}$/.test(l) && /^.{0,120}\bwrote:\s*$/.test(lines[i + 1] ?? '') && (lines[i + 2] ?? '').startsWith('>'))) break;
    if (/^\s*-{2,}\s*(Original Message|Forwarded message)\s*-{2,}\s*$/i.test(l) && /original/i.test(l)) break;
    if (/^\s*>/.test(l)) continue;
    out.push(l);
  }
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * What every message of a thread names that bounds its record (records.ts provenanceOf): every header and every text
 * part (plain and HTML, entities decoded, quoted replies and messages past the kept length included), each decoded
 * and read on its own, so nothing the body leaves out or cuts drops a citation and no more than one part is held.
 */
function threadProvenance(msgs: GmailMessage[]): string {
  const found = new Set<string>();
  const add = (text: string) => {
    for (const t of provenanceOf(text).split(' ')) if (t) found.add(t);
  };
  const walk = (x: Part | undefined) => {
    if (!x) return;
    for (const h of x.headers ?? []) add(h.value ?? '');
    if (x.filename) add(x.filename);
    if (x.body?.data) {
      const text = decode(x.body.data);
      add(text);
      if ((x.mimeType ?? '').toLowerCase() === 'text/html') add(decodeEntities(text));
    }
    for (const c of x.parts ?? []) walk(c);
  };
  for (const m of msgs) walk(m.payload);
  return [...found].join(' ');
}

export interface RenderedThread {
  title: string;
  body: string;
  /** What the whole thread names (threadProvenance), for its citations. */
  cites: string;
  created: string | null;
  modified: string | null;
  labelIds: string[];
  messages: number;
  redactions: number;
}

/** A thread as Markdown: each message with its sender, recipients and date, oldest first. */
export function renderThread(t: GmailThread): RenderedThread | null {
  const msgs = [...(t.messages ?? [])].sort((a, b) => Number(a.internalDate ?? 0) - Number(b.internalDate ?? 0));
  if (msgs.length === 0) return null;
  let redactions = 0;
  const red = (s: string) => {
    const r = redactSecrets(s);
    redactions += r.count;
    return r.text;
  };
  const subject = header(msgs[0]!.payload, 'Subject') || '(no subject)';
  const parts: string[] = [];
  const labelIds = new Set<string>();
  // Decoded text is budgeted as it is built: once past what is kept, later messages aren't decoded at
  // all (their labels still count), so one huge thread can't exhaust memory before the cut below.
  let used = 0;
  let over = false;
  for (const m of msgs) {
    for (const l of m.labelIds ?? []) labelIds.add(l);
    if (over) continue;
    if (used > GMAIL_LIMITS.bodyChars) {
      over = true;
      continue;
    }
    const at = m.internalDate ? new Date(Number(m.internalDate)).toISOString() : null;
    const from = header(m.payload, 'From');
    const to = header(m.payload, 'To');
    const cc = header(m.payload, 'Cc');
    const { text, attachments } = messageText(m.payload);
    used += text.length;
    const meta = [`**From:** ${from || 'unknown'}`, to ? `**To:** ${to}` : '', cc ? `**Cc:** ${cc}` : ''].filter(Boolean).join(' · ');
    parts.push(
      `### ${at ? `${at.slice(0, 16).replace('T', ' ')} UTC` : 'Message'}`,
      '',
      red(meta),
      '',
      text ? red(text) : '*[no text]*',
      ...(attachments.length ? ['', `*Attachments: ${red(attachments.join(', '))}*`] : []),
      '',
    );
  }
  const title = red(subject).slice(0, 200);
  let body = red(`# ${title}\n\n*Gmail thread · ${msgs.length} message${msgs.length === 1 ? '' : 's'}*\n\n`) + parts.join('\n');
  // Cut after redacting, then redacted again on its own (closing anything the cut opened).
  if (body.length > GMAIL_LIMITS.bodyChars) body = `${red(body.slice(0, GMAIL_LIMITS.bodyChars))}\n\n*[… the rest of this long thread is not kept …]*`;
  const first = msgs[0]!.internalDate;
  const last = msgs.at(-1)!.internalDate;
  return {
    title,
    body,
    cites: threadProvenance(msgs),
    created: first ? new Date(Number(first)).toISOString() : null,
    modified: last ? new Date(Number(last)).toISOString() : null,
    labelIds: [...labelIds],
    messages: msgs.length,
    redactions,
  };
}

// ------------------------------------------------------------------ sync

export interface GmailSyncResult {
  labels: number;
  fetched: number;
  rechecked: number;
  created: number;
  updated: number;
  unchanged: number;
  failed: number;
  more: boolean;
}

interface MinimalThread {
  id: string;
  historyId?: string;
  messages?: { labelIds?: string[] }[];
}

interface HistoryPage {
  history?: {
    messages?: { threadId?: string }[];
    messagesAdded?: { message?: { threadId?: string; labelIds?: string[] } }[];
    messagesDeleted?: { message?: { threadId?: string } }[];
    labelsAdded?: { labelIds?: string[]; message?: { threadId?: string; labelIds?: string[] } }[];
    labelsRemoved?: { labelIds?: string[]; message?: { threadId?: string } }[];
  }[];
  historyId?: string;
  nextPageToken?: string;
}

function setHistoryCheckpoint(db: DB, historyId: string | null): void {
  db.prepare('UPDATE google_connection SET gmail_history_id = ?, updated_at = ? WHERE id = 1').run(historyId, nowIso());
}

/**
 * Marks known threads that changed since the last sync (new or deleted messages, labels added or
 * removed) for a re-check, from the account's Gmail history. A checkpoint too old for Gmail to
 * answer marks every known thread instead.
 */
async function applyHistory(db: DB, api: GoogleApi, collected: Set<string>): Promise<void> {
  const checkpoint = connection(db)?.gmail_history_id ?? null;
  const profile = async () => (await api.json<{ historyId?: string }>(`${GOOGLE.gmail}/profile`)).historyId ?? null;
  if (!checkpoint) return setHistoryCheckpoint(db, await profile());
  let latest = checkpoint;
  let token: string | undefined;
  for (let page = 0; page < GMAIL_LIMITS.historyPages; page++) {
    const q = new URLSearchParams({ startHistoryId: checkpoint, maxResults: '500', ...(token ? { pageToken: token } : {}) });
    for (const t of ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved']) q.append('historyTypes', t);
    let h: HistoryPage;
    try {
      h = await api.json<HistoryPage>(`${GOOGLE.gmail}/history?${q}`);
    } catch (err) {
      if (err instanceof GoogleError && err.status === 404) {
        // Withdrawn first: asking for a new checkpoint is another request, which can fail too.
        db.transaction(() => (api.assertCurrent(), restartSweep(db), withdrawAll(db)))();
        const restart = await profile();
        db.transaction(() => (api.assertCurrent(), setHistoryCheckpoint(db, restart)))();
        return;
      }
      throw err;
    }
    const changed = new Set<string>();
    const incoming = new Set<string>();
    // Possible revocations: labels removed from a thread's messages, or messages deleted (which may
    // have carried a label). Withdrawn at once; the re-check restores what still holds.
    const removed = new Map<string, Set<string>>();
    const emptied = new Set<string>();
    for (const e of h.history ?? []) {
      for (const m of e.messages ?? []) if (m.threadId) changed.add(m.threadId);
      for (const list of [e.messagesAdded, e.messagesDeleted, e.labelsAdded, e.labelsRemoved]) for (const x of list ?? []) if (x.message?.threadId) changed.add(x.message.threadId);
      for (const x of e.labelsRemoved ?? []) {
        const t = x.message?.threadId;
        if (!t) continue;
        const set = removed.get(t) ?? new Set<string>();
        for (const id of x.labelIds ?? []) set.add(id);
        removed.set(t, set);
      }
      for (const x of e.messagesDeleted ?? []) if (x.message?.threadId) emptied.add(x.message.threadId);
      // New mail or a label added in a collected label: a thread to collect, known or not.
      for (const x of [...(e.messagesAdded ?? []), ...(e.labelsAdded ?? [])]) {
        const ids = [...((x as { labelIds?: string[] }).labelIds ?? []), ...(x.message?.labelIds ?? [])];
        if (x.message?.threadId && ids.some((id) => collected.has(id))) incoming.add(x.message.threadId);
      }
    }
    // Each page is applied as it arrives (the checkpoint moves only once all are read), so a later
    // page failing can't leave a revocation an earlier one reported in place. Reading a page again
    // next time applies the same changes again, harmlessly.
    db.transaction(() => {
      api.assertCurrent();
      if (changed.size) db.prepare("UPDATE gmail_threads SET history_id = '' WHERE thread_id IN (SELECT value FROM json_each(?))").run(JSON.stringify([...changed]));
      const drop = db.prepare('DELETE FROM gmail_thread_labels WHERE thread_id = ? AND label_id = ?');
      for (const [t, ids] of removed) for (const id of ids) drop.run(t, id);
      const dropAll = db.prepare('DELETE FROM gmail_thread_labels WHERE thread_id = ?');
      for (const t of emptied) dropAll.run(t);
      queueIncoming(db, incoming);
    })();
    if (h.historyId) latest = h.historyId;
    token = h.nextPageToken;
    if (!token) break;
  }
  // More changed than a sync reads: every known thread is re-checked instead (in turn), and the
  // checkpoint starts again from now, so the same pages aren't read (and marked) over and over.
  db.transaction(() => {
    api.assertCurrent();
    if (token) (restartSweep(db), withdrawAll(db));
    setHistoryCheckpoint(db, latest);
  })();
}

/**
 * History can't say what changed: every thread's label memberships are withdrawn (fail closed:
 * sharing a label later can't grant access through one that may be stale), and the re-check of
 * every known thread restores the ones that still hold.
 */
function withdrawAll(db: DB): void {
  db.prepare('DELETE FROM gmail_thread_labels').run();
}
/** Threads not seen before are queued for the re-check, so a burst of new mail isn't lost past the newest page. */
function queueIncoming(db: DB, ids: Set<string>): void {
  const queue = db.prepare("INSERT INTO gmail_threads (thread_id, history_id, record_id, updated_at) VALUES (?, '', NULL, ?) ON CONFLICT (thread_id) DO NOTHING");
  for (const id of ids) queue.run(id, nowIso());
}

/**
 * History can't say what changed (too much, or a checkpoint too old): every known thread is marked
 * for a re-check, and each collected label is listed again from its newest page back (the backfill
 * sweep restarts), so no thread is missed.
 */
function restartSweep(db: DB): void {
  db.prepare("UPDATE gmail_threads SET history_id = '' WHERE history_id <> 'deleted'").run();
  // A sweep already under way carries on (restarting it would keep it from ever finishing), and is
  // followed by another from the newest page (sweep 2), for what arrived behind its position.
  db.prepare('UPDATE gmail_labels SET sweep = 2 WHERE collect = 1 AND sweep = 1').run();
  db.prepare('UPDATE gmail_labels SET backfill_done = 0, backfill_token = NULL, sweep = 1 WHERE collect = 1 AND sweep = 0').run();
}

/** A thread too large to read is remembered as this plus the history ID it had. */
const OVERSIZE = 'oversize:';

/** One sync pass: changes since the last, a rotating re-check of known threads, then the labels being collected. */
export async function syncGmail(db: DB, api: GoogleApi): Promise<GmailSyncResult> {
  const out: GmailSyncResult = { labels: 0, fetched: 0, rechecked: 0, created: 0, updated: 0, unchanged: 0, failed: 0, more: false };
  // The labels collected now: re-read before each fetch and inside each write, since the owner may turn
  // a label off while a request is in flight (setLabel doesn't change the sign-in generation).
  const collectedNow = () => new Set(listLabels(db).filter((l) => l.collect === 1).map((l) => l.label_id));
  const collected = collectedNow();
  // 1. What changed since the last sync (this can restart a label's sweep, so labels are read after).
  await applyHistory(db, api, collected);
  const all = listLabels(db);
  // The least recently synced first, so a budget spent on some labels leaves the others first next time.
  const labels = all.filter((l) => l.collect === 1).sort((a, b) => (a.synced_at ?? '').localeCompare(b.synced_at ?? ''));
  const tagOf = new Map(all.map((l) => [l.label_id, l.tag]));
  const known = db.prepare('SELECT history_id, content_current FROM gmail_threads WHERE thread_id = ?');
  const remember = db.prepare(
    `INSERT INTO gmail_threads (thread_id, history_id, record_id, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (thread_id) DO UPDATE SET history_id = excluded.history_id, record_id = COALESCE(excluded.record_id, gmail_threads.record_id), updated_at = excluded.updated_at`,
  );
  // A thread that couldn't be fetched is re-checked first on later syncs, not skipped for good.
  const retryLater = db.prepare(
    `INSERT INTO gmail_threads (thread_id, history_id, record_id, updated_at) VALUES (?, '', NULL, ?)
     ON CONFLICT (thread_id) DO UPDATE SET history_id = '', updated_at = excluded.updated_at`,
  );
  const unlabel = db.prepare('DELETE FROM gmail_thread_labels WHERE thread_id = ?');
  const addLabel = db.prepare('INSERT OR IGNORE INTO gmail_thread_labels (thread_id, label_id) VALUES (?, ?)');
  const setLabels = (threadId: string, ids: Iterable<string>) => {
    unlabel.run(threadId);
    for (const id of ids) addLabel.run(threadId, id);
  };
  // Labels a thread no longer has: withdrawn at once, whatever happens to its content. Labels it
  // gained are granted only with its current content (setLabels in the transaction storing it), so a
  // new grant never shows content from before the change (a removed message, say).
  const dropLabels = db.prepare('DELETE FROM gmail_thread_labels WHERE thread_id = ? AND label_id NOT IN (SELECT value FROM json_each(?))');
  const revokeLabels = (threadId: string, ids: Iterable<string>) => dropLabels.run(threadId, JSON.stringify([...ids]));
  // Whether the stored record shows the thread as Gmail has it (content_current: not an update that
  // was held, or seen while the thread wasn't collected) and the owner hasn't edited it: only then may
  // the labels it has now share it.
  const setCurrent = db.prepare('UPDATE gmail_threads SET content_current = ? WHERE thread_id = ?');
  const contentCurrent = (threadId: string) => !!db.prepare('SELECT 1 FROM gmail_threads WHERE thread_id = ? AND content_current = 1').get(threadId);
  const grantable = (threadId: string) =>
    !!db
      .prepare("SELECT 1 FROM gmail_threads t WHERE t.thread_id = ? AND t.content_current = 1 AND NOT EXISTS (SELECT 1 FROM records r WHERE r.source = 'gmail' AND r.source_ref = t.thread_id AND r.kind = 'source' AND r.owner_override = 1)")
      .get(threadId);
  let budget = GMAIL_LIMITS.threadsPerRun;
  const seen = new Set<string>();

  /**
   * Fetches, renders and stores a thread (if one of its labels is collected); its label IDs either way.
   * False when Gmail was paused or turned off (nothing fetched or stored): the pass stops there, its
   * checkpoints unchanged.
   */
  // Gmail paused or turned off in Sources during the pass: nothing more is fetched or stored (nor checkpointed).
  // Gmail paused or off in Sources, or all collection paused (Settings): nothing more is fetched or stored.
  const gmailOn = () => sourceRule(db, GMAIL_SOURCE).mode === 'collect' && !collectionPaused(db);
  const fetchThread = async (threadId: string, listedHistoryId?: string): Promise<boolean> => {
    // Asked for because it changed (or its record isn't current): until its new content is stored, what is stored isn't
    // the thread as Gmail has it, so no label shares it meanwhile, even if the fetch fails or collection was paused
    // just now (QC359-1, QC360-1). Storing it sets content_current again.
    db.transaction(() => {
      api.assertCurrent();
      db.prepare('UPDATE gmail_threads SET content_current = 0 WHERE thread_id = ? AND (? IS NULL OR history_id IS NOT ?)').run(threadId, listedHistoryId ?? null, listedHistoryId ?? null);
    })();
    if (!gmailOn()) return false;
    budget--;
    out.fetched++;
    try {
      const full = await api.json<GmailThread>(`${GOOGLE.gmail}/threads/${encodeURIComponent(threadId)}?format=full`);
      const r = renderThread(full);
      const historyId = full.historyId ?? listedHistoryId ?? '';
      const labelIds = new Set((full.messages ?? []).flatMap((m) => m.labelIds ?? []));
      // Labels it lost (by ID: what sharing a label with apps grants, agents.ts sharedGmailSql) first,
      // committed on their own: a failure storing the content can't keep an old grant in place.
      db.transaction(() => {
        api.assertCurrent();
        revokeLabels(threadId, labelIds);
      })();
      const notCollected = () => {
        const live = collectedNow();
        return !r || !r.labelIds.some((id) => live.has(id));
      };
      // Not stored: nothing it has is current, so once one of its labels is collected (again) the thread is
      // fetched even if Gmail's history ID hasn't moved.
      const skip = () => (remember.run(threadId, historyId, null, nowIso()), setCurrent.run(0, threadId));
      if (!r || notCollected()) {
        // Nothing said, or no longer in a collected label: the stored record stays as it was.
        return (db.transaction(() => (api.assertCurrent(), skip()))(), true);
      }
      // Tags are for finding mail (at most a few labels' worth); permissions don't depend on them.
      const tags = ['gmail', ...r.labelIds.flatMap((id) => (tagOf.has(id) ? [tagOf.get(id)!] : [])).slice(0, GMAIL_LIMITS.labelTags)];
      const res = db.transaction(() => {
        api.assertCurrent();
        if (!gmailOn()) return 'paused' as const; // paused meanwhile: not stored, not checkpointed
        // Turned off while the thread was fetched: not stored, as if it weren't in a collected label.
        if (notCollected()) return (skip(), null);
        // No modification time: Gmail threads are synced one at a time, newest content wins (the
        // newest message's date can go back when a message is deleted). Message dates are in the body.
        const res = ingestSourceItem(db, { source: GMAIL_SOURCE, sourceRef: threadId, type: 'email-thread', title: r.title, bodyMd: r.body, tags, sourceCreatedAt: r.created, sourceModifiedAt: null });
        remember.run(threadId, historyId, res.recordId, nowIso());
        // What the whole thread names, beyond what the body keeps (quoted replies, HTML comments, past the cut).
        syncCitations(db, res.recordId, '', r.cites);
        // Granted with the content it now has; held behind an owner edit (or 'unchanged' against a held
        // version), the record shows other text than this version, so it gains nothing.
        setCurrent.run(res.status === 'held' ? 0 : 1, threadId);
        if (grantable(threadId)) setLabels(threadId, labelIds);
        return res;
      })();
      if (res === 'paused') return false;
      if (!res) return true;
      if (res.status === 'created') out.created++;
      else if (res.status === 'unchanged') out.unchanged++;
      else out.updated++;
    } catch (err) {
      if (err instanceof GoogleError && err.status === 404) {
        // Deleted in Gmail: the record is kept (DEC-01); it no longer has labels, so nothing shares it.
        db.transaction(() => (api.assertCurrent(), remember.run(threadId, 'deleted', null, nowIso()), setLabels(threadId, [])))();
        return true;
      }
      if (err instanceof GoogleError && (err.status === 401 || err.status === 409)) throw err;
      out.failed++;
      if (err instanceof GoogleError && err.status === 413) {
        // Too large to read: marked with the history it had, so it isn't fetched again until it changes;
        // nothing shares it meanwhile (its labels are withdrawn, its stored record isn't current).
        // With no history ID to go by (a listing may omit it), a known marker is kept as it was.
        const prev = (known.get(threadId) as { history_id: string } | undefined)?.history_id;
        const marker = listedHistoryId ? `${OVERSIZE}${listedHistoryId}` : prev?.startsWith(OVERSIZE) ? prev : OVERSIZE;
        if (api.current()) db.transaction(() => (remember.run(threadId, marker, null, nowIso()), setCurrent.run(0, threadId), setLabels(threadId, [])))();
        return true;
      }
      if (api.current()) retryLater.run(threadId, nowIso());
    }
    return true;
  };


  // 2. Threads marked changed (or that failed before) first, then the longest unchecked: their
  // labels are read cheaply and the thread fetched again only if it changed.
  // Marked threads get most of the re-checks, the longest unchecked the rest, so neither starves.
  const marked = db.prepare("SELECT thread_id, history_id FROM gmail_threads WHERE history_id = '' ORDER BY updated_at LIMIT ?").all(GMAIL_LIMITS.recheckMarked) as { thread_id: string; history_id: string }[];
  const routine = db
    .prepare("SELECT thread_id, history_id FROM gmail_threads WHERE history_id NOT IN ('', 'deleted') ORDER BY updated_at LIMIT ?")
    .all(GMAIL_LIMITS.recheckPerRun - marked.length) as { thread_id: string; history_id: string }[];
  const recheck = [...marked, ...routine];
  for (const t of recheck) {
    if (budget <= 0) {
      out.more = true;
      break;
    }
    seen.add(t.thread_id);
    out.rechecked++;
    try {
      const m = await api.json<MinimalThread>(`${GOOGLE.gmail}/threads/${encodeURIComponent(t.thread_id)}?format=minimal`);
      // Too large to read, and unchanged since: left as it is (not shared), not fetched again.
      if (t.history_id === `${OVERSIZE}${m.historyId ?? ''}`) {
        db.transaction(() => (api.assertCurrent(), setLabels(t.thread_id, []), remember.run(t.thread_id, t.history_id, null, nowIso())))();
        continue;
      }
      // Its labels as Gmail has them now: what sharing with apps follows.
      const ids = new Set((m.messages ?? []).flatMap((x) => x.labelIds ?? []));
      const unchanged = !!t.history_id && m.historyId === t.history_id;
      // Unchanged and its stored record current, its labels apply as they are (unless the owner has
      // edited it: then only what it lost). Changed, or stored while it wasn't collected and now in a
      // collected label, it is fetched, and fetchThread grants the rest with the new content.
      const stale = unchanged && !contentCurrent(t.thread_id);
      const live = collectedNow();
      const settled = unchanged && (!stale || ![...ids].some((id) => live.has(id)));
      db.transaction(() => {
        api.assertCurrent();
        if (settled && grantable(t.thread_id)) setLabels(t.thread_id, ids);
        else revokeLabels(t.thread_id, ids);
        if (settled) remember.run(t.thread_id, t.history_id, null, nowIso());
      })();
      if (settled) continue;
      if (!(await fetchThread(t.thread_id, m.historyId))) break;
    } catch (err) {
      if (err instanceof GoogleError && err.status === 404) {
        db.transaction(() => (api.assertCurrent(), remember.run(t.thread_id, 'deleted', null, nowIso()), setLabels(t.thread_id, [])))();
        continue;
      }
      if (err instanceof GoogleError && (err.status === 401 || err.status === 409)) throw err;
      out.failed++;
      if (api.current()) retryLater.run(t.thread_id, nowIso());
    }
  }

  // 3. Each collected label's newest page (new mail), then one older page while backfilling.
  for (const label of out.more ? [] : labels) {
    out.labels++;
    const pages: (string | null)[] = [null];
    if (!label.backfill_done && label.backfill_token) pages.push(label.backfill_token);
    let backfillNext: string | null | undefined;
    let listed = true;
    for (const token of pages) {
      const url = `${GOOGLE.gmail}/threads?${new URLSearchParams({ labelIds: label.label_id, maxResults: String(GMAIL_LIMITS.pageSize), ...(token ? { pageToken: token } : {}) })}`;
      let page: { threads?: { id: string; historyId?: string }[]; nextPageToken?: string };
      try {
        page = await api.json<{ threads?: { id: string; historyId?: string }[]; nextPageToken?: string }>(url);
      } catch (err) {
        if (err instanceof GoogleError && (err.status === 401 || err.status === 409)) throw err;
        // A label deleted in Gmail stops being collected; any other failure is retried next sync.
        // Either way the other labels go on.
        if (err instanceof GoogleError && err.status === 404) db.transaction(() => (api.assertCurrent(), labelGone(db, label.label_id)))();
        else {
          out.failed++;
          logCollectionError('gmail', 'list label', err);
        }
        listed = false;
        break;
      }
      if (token === pages.at(-1)) backfillNext = page.nextPageToken ?? null;
      for (const th of page.threads ?? []) {
        if (seen.has(th.id)) continue;
        seen.add(th.id);
        const prev = known.get(th.id) as { history_id: string; content_current: number } | undefined;
        // A known thread is fetched here only when its listing says it changed; otherwise (no
        // historyId in the listing, or already queued) the re-check covers it, without using the
        // fetch budget again and again.
        // A thread whose stored record isn't its current version (seen while not collected) is fetched.
        // A thread too large to read: left to the re-check (which has its history ID) unless this listing
        // shows a newer one.
        if (prev && (prev.history_id === '' || (prev.history_id.startsWith(OVERSIZE) && (!th.historyId || prev.history_id === `${OVERSIZE}${th.historyId}`)) || (prev.content_current === 1 && (!th.historyId || prev.history_id === th.historyId)))) continue;
        if (budget <= 0) {
          out.more = true;
          break;
        }
        // Turned off meanwhile: the rest of this label waits (its checkpoint unchanged).
        if (!collectedNow().has(label.label_id)) {
          listed = false;
          break;
        }
        if (!(await fetchThread(th.id, th.historyId))) {
          listed = false;
          break;
        }
      }
      if (out.more || !listed) break;
    }
    // Paused meanwhile: the label's checkpoint isn't moved past threads that weren't stored.
    if (!listed || !gmailOn()) continue;
    const count = (db.prepare("SELECT COUNT(*) AS n FROM gmail_thread_labels tl JOIN records r ON r.source = 'gmail' AND r.source_ref = tl.thread_id WHERE tl.label_id = ?").get(label.label_id) as { n: number }).n;
    // A sweep (after history couldn't say what changed) goes to the end of the label; an ordinary
    // backfill stops at the collection cap.
    const done = !out.more && (backfillNext === null || (!label.sweep && count >= GMAIL_LIMITS.threadsPerLabel));
    // A sweep that history loss interrupted (2) starts over from the newest page once it is done.
    const again = done && label.sweep === 2;
    db.prepare('UPDATE gmail_labels SET backfill_token = ?, backfill_done = ?, sweep = ?, threads = ?, synced_at = ?, updated_at = ? WHERE label_id = ?').run(
      again ? null : out.more ? label.backfill_token : (backfillNext ?? null),
      again ? 0 : done ? 1 : label.backfill_done,
      again ? 1 : done ? 0 : label.sweep,
      count,
      nowIso(),
      nowIso(),
      label.label_id,
    );
    if (out.more) break;
  }
  return out;
}