import type { DB } from './db/db.js';
import { isTombstone } from './deletion.js';
import { zonedDate } from './cron.js';
import { canonicalProject, ingestSourceItem, RecordError } from './records.js';
import { bankTimeZone } from './scheduler.js';
import { findSecrets, findSecretsAcross } from './secrets.js';
import { admitItem, sourceRule } from './sources.js';
import { sha256hex } from './util.js';

// Fast capture with its evidence kept (H, docs/capture.md): a web page (the clipper, the phone's share sheet), a
// conversation or a meeting (pasted, with when it happened), or a document's text, saved in a few steps as a source
// record of its own: the original, kept apart from the summaries and memories written from it later (the
// source/derived model: a long one is digested by the schedule). Where it came from (a page's address) and when it was
// captured are kept with it. The same page captured again is the same record (a new version if its text changed);
// text already in the bank, from any source, isn't saved twice. Captures go through the same path as every collected
// item (records.ts ingestSourceItem: credentials redacted, the Sources screen's rules for the "capture" source applied).
// Reachable only where the admin GUI is (the tailnet); email forwarding is not built.

export const CAPTURE_SOURCE = 'capture';
export const CAPTURE_KINDS = ['page', 'conversation', 'meeting', 'document'] as const;
export type CaptureKind = (typeof CAPTURE_KINDS)[number];
const TYPE: Record<CaptureKind, string> = { page: 'webpage', conversation: 'conversation', meeting: 'meeting', document: 'document' };

export const CAPTURE_LIMITS = { titleMax: 300, textMax: 1_000_000, urlMax: 2000, tags: 10 };

/** Query parameters that only say how a link was shared, not what it is: dropped, so the same page is one record. */
const TRACKING = /^(utm_[a-z]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|ref_src|si)$/i;

/**
 * A page's address as its record knows it: http(s) only, without its #fragment or tracking parameters. A fragment that
 * routes an app (#/documents/one, #!/…) is part of which page it is, and stays (QC398-8).
 */
export function normalizeUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  // No user name or password in an address kept with a record.
  u.username = '';
  u.password = '';
  if (!/^#!?\//.test(u.hash)) u.hash = '';
  for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
  u.hostname = u.hostname.toLowerCase();
  const s = u.toString();
  return s.length > CAPTURE_LIMITS.urlMax ? null : s;
}

export interface CaptureInput {
  kind: CaptureKind;
  title: string;
  text: string;
  url?: string | null | undefined;
  project?: string | null | undefined;
  tags?: string[] | undefined;
  /** When a conversation or meeting happened (YYYY-MM-DD or a full time). */
  occurred_at?: string | null | undefined;
  /** Save even if the same text is in the bank already (from another source). */
  keep_duplicate?: boolean | undefined;
}

export type CaptureOutcome =
  | { status: 'created' | 'updated' | 'unchanged'; record_id: string }
  | { status: 'duplicate'; record_id: string; title: string };

/** Line endings made \n and each line's trailing spaces taken off: linear (QC398-2: no pattern that backtracks). */
const squashed = (s: string) =>
  s
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .trim();

/** Saves a capture (see above). */
export function capture(db: DB, c: CaptureInput, nowMs = Date.now()): CaptureOutcome {
  if (!(CAPTURE_KINDS as readonly string[]).includes(c.kind)) throw new RecordError('Capture a page, a conversation, a meeting or a document.');
  // The bound before any work on it.
  if ((c.text ?? '').length > CAPTURE_LIMITS.textMax) throw new RecordError(`At most ${CAPTURE_LIMITS.textMax.toLocaleString('en-US')} characters at a time.`);
  const text = squashed(c.text ?? '');
  if (!text) throw new RecordError('There is nothing to save: paste or select its text.');
  const url = c.url ? normalizeUrl(c.url) : null;
  if (c.url && !url) throw new RecordError('The address must be a web page (http or https).');
  if (c.kind === 'page' && !url) throw new RecordError('A page is saved with its address.');
  const given = c.project?.trim() || null;
  // What is kept beside the text (its address, as it decodes too; the project; tags; title) holds no credential, alone
  // or across them (QC398-1): the text itself is redacted on the way in, these are refused.
  // Its address as it reads with its percent escapes undone, each on its own (QC399-2: one malformed escape, %FF, must
  // not hide an escaped credential beside it, as decodeURIComponent's all-or-nothing would), up to three times for
  // escapes of escapes. Only ASCII is decoded: that is what a credential is spelled in.
  let decoded = url ?? '';
  for (let i = 0; i < 3 && /%[0-7][0-9a-fA-F]/.test(decoded); i++) decoded = decoded.replace(/%([0-7][0-9a-fA-F])/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
  const meta = [c.title ?? '', decoded, given ?? '', ...(c.tags ?? [])];
  if (findSecretsAcross(meta).length || (url && findSecrets(url).length)) throw new RecordError('Its address, title, project or tags hold a credential: remove it and capture again.');
  let occurred: string | null = null;
  if (c.occurred_at) {
    // Never later than now (QC398-11): a date no later than today in the bank's time zone, a time no later than now.
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(c.occurred_at);
    const t = Date.parse(dateOnly ? `${c.occurred_at}T12:00:00Z` : c.occurred_at);
    const future = dateOnly ? c.occurred_at > zonedDate(nowMs, bankTimeZone(db)) : t > nowMs;
    // A real calendar date (QC399-7: 2026-02-31 isn't one, and would roll into March).
    if (dateOnly && Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) !== c.occurred_at) throw new RecordError('That isn’t a date on the calendar.');
    if (!Number.isFinite(t) || future) throw new RecordError('When it happened is a date, not in the future.');
    occurred = new Date(t).toISOString();
  }
  // The Sources screen's rules for captures (QC398-3): off, paused, a project left out, too small.
  const rule = sourceRule(db, CAPTURE_SOURCE);
  // Its default only when no project was given: one given that its alias files under no project is no project (QC399-4).
  const admitted = admitItem(rule, { project: given ? canonicalProject(db, given) : canonicalProject(db, rule.default_project), chars: text.length });
  if (!admitted.ok) throw new RecordError(`Not saved: ${admitted.reason}`, 'conflict');
  const title = (c.title ?? '').trim().slice(0, CAPTURE_LIMITS.titleMax) || (url ? new URL(url).hostname : text.split('\n')[0]!.slice(0, 80));
  // A page is its address; anything else, its text (the same paste twice is one record).
  const sourceRef = url ? `url:${url}` : `sha:${sha256hex(text).slice(0, 32)}`;
  // Already in the bank from somewhere else (a collector, an upload, an earlier paste): not saved again, unless asked.
  if (!c.keep_duplicate) {
    const same = db
      .prepare("SELECT id, title FROM records WHERE body_sha256 = ? AND lifecycle_state = 'active' AND NOT (source = ? AND source_ref = ?) LIMIT 1")
      .get(sha256hex(text), CAPTURE_SOURCE, sourceRef) as { id: string; title: string } | undefined;
    if (same) return { status: 'duplicate', record_id: same.id, title: same.title };
  }
  // A page the owner deleted isn't brought back by capturing it again (deletion.ts: its tombstone), unless they allowed
  // it to come back (Library → the deleted record).
  if (isTombstone(db, CAPTURE_SOURCE, sourceRef)) throw new RecordError('You deleted this capture: allow it back from its deleted record first.', 'conflict');
  const now = new Date(nowMs).toISOString();
  // Every tag given, and capture (QC399-1: none dropped to fit, a privacy tag least of all).
  const tags = [...new Set(['capture', ...(c.tags ?? []).map((t) => t.trim()).filter(Boolean)])];
  const out = ingestSourceItem(db, {
    source: CAPTURE_SOURCE,
    sourceRef,
    type: TYPE[c.kind],
    title,
    bodyMd: text,
    project: given,
    tags,
    sourceCreatedAt: occurred,
    observedAt: now,
  });
  // Changed since the owner edited it: the new text is kept as a version of its own, theirs left as it is.
  return { status: out.status === 'held' ? 'updated' : out.status, record_id: out.recordId };
}
