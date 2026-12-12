import { createHash } from 'node:crypto';
import * as z from 'zod';
import { canonicalJson, newId, SquareError } from '@tensorsquare/contracts';
import { findSecrets, isHuman } from '@tensorsquare/policy';
import { listConnections } from '../connections/connections.js';
import { getPrincipal, type Principal } from '../principals.js';
import type { Square } from '../square.js';
import { artifactOf, getVersion, versionBytes, type ArtifactVersion } from './artifacts.js';
import { workFor, type WorkItem } from './work.js';

// The Workbench (AC-13, AC-14, AC-15): where an artifact or a website is looked at and worked on, as
// evidence for a review. A session has one controller and any number of observers. Only the controller, with the
// current fencing token, acts; observers can't (the server refuses, whatever the client shows). Handing over control
// or the owner taking over bumps the token, so a stale controller's next action is refused. Every action, refusal
// and observation is an event in the session's trail (and the export).
//
// Renderers inspect an artifact version and report what they checked and what they couldn't. A family with no
// renderer on this host (a browser for websites, LibreOffice for Word, PowerPoint and Excel files) is reported as
// unavailable, never as verified.

export type Mode = 'live' | 'test' | 'evidence';

export interface Session {
  id: string;
  work_id: string;
  mode: Mode;
  renderer: string;
  environment: { test_hosts?: string[]; target_url?: string | null };
  controller_id: string | null;
  fencing: number;
  observers: string[];
  state: 'open' | 'closed';
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface SessionRow extends Omit<Session, 'environment' | 'observers'> {
  environment: string;
  observers: string;
}

const fromRow = (r: SessionRow): Session => ({ ...r, environment: JSON.parse(r.environment) as Session['environment'], observers: JSON.parse(r.observers) as string[] });

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(raw ?? {});
  if (!r.success) throw new SquareError('INVALID_REQUEST', r.error.issues[0]?.message ?? 'Invalid request');
  return r.data;
}

// Renderers

export interface Check {
  name: string;
  status: 'passed' | 'failed' | 'unavailable';
  detail: string;
}

export interface Inspection {
  version_id: string;
  family: 'text' | 'data' | 'image' | 'document' | 'website' | 'other';
  coverage: 'checked' | 'partial' | 'unavailable';
  checks: Check[];
  limitations: string[];
}

function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((x) => x.trim() !== ''));
}

const num = (s: string | undefined) => {
  const t = (s ?? '').replace(/[,$€£\s]/g, '');
  return t !== '' && /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
};

/** CSV: shape (every row as wide as the header) and any "Total" row against the sum of the rows above it. */
function inspectCsv(text: string): Check[] {
  const rows = csvRows(text);
  const checks: Check[] = [];
  if (rows.length < 2) return [{ name: 'rows', status: 'failed', detail: 'No data rows.' }];
  const width = rows[0]!.length;
  const ragged = rows.findIndex((r) => r.length !== width);
  checks.push(ragged < 0 ? { name: 'shape', status: 'passed', detail: `${rows.length - 1} rows × ${width} columns.` } : { name: 'shape', status: 'failed', detail: `Row ${ragged + 1} has ${rows[ragged]!.length} columns, not ${width}.` });
  // One Total row, last, after the rows it sums: checked column by column. Any other arrangement (subtotals, a grand
  // total, rows after the total, a column that isn't all numbers) is said to be unchecked, never silently passed (QC19-20).
  const totals = rows.map((r, i) => (i > 0 && /^\s*(grand\s+|sub\s*)?total\b/i.test(r[0] ?? '') ? i : -1)).filter((i) => i > 0);
  if (totals.length > 1 || (totals.length === 1 && totals[0] !== rows.length - 1)) {
    checks.push({ name: 'totals', status: 'unavailable', detail: 'Several total rows, or rows after the total: subtotals and grand totals aren’t checked.' });
    return checks;
  }
  const totalAt = totals[0] ?? -1;
  if (totalAt > 0) {
    const body = rows.slice(1, totalAt);
    for (let c = 1; c < width; c++) {
      const want = num(rows[totalAt]![c]);
      const vals = body.map((r) => num(r[c]));
      const label = rows[0]![c] ?? `column ${c + 1}`;
      if (want === null && (rows[totalAt]![c] ?? '').trim() === '') continue;
      if (want === null || vals.some((v) => v === null)) {
        checks.push({ name: `total: ${label}`, status: 'unavailable', detail: 'Not all numbers: this total isn’t checked.' });
        continue;
      }
      const sum = vals.reduce((a, b) => a! + b!, 0)!;
      const ok = Math.abs(sum - want) < 1e-6 * Math.max(1, Math.abs(sum));
      checks.push({ name: `total: ${label}`, status: ok ? 'passed' : 'failed', detail: ok ? `Sums to ${want}.` : `The rows sum to ${Math.round(sum * 100) / 100}; the Total row says ${want}.` });
    }
  }
  return checks;
}

/** PNG, JPEG, WebP: the header is the format it says, and it has a size. */
function inspectImage(bytes: Buffer, media: string): Check[] {
  let w = 0;
  let h = 0;
  let ok = false;
  if (media === 'image/png' && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && bytes.length >= 24) {
    ok = true;
    w = bytes.readUInt32BE(16);
    h = bytes.readUInt32BE(20);
  } else if (media === 'image/jpeg' && bytes[0] === 0xff && bytes[1] === 0xd8) {
    ok = true;
    for (let i = 2; i + 9 < bytes.length; ) {
      if (bytes[i] !== 0xff) break;
      const marker = bytes[i + 1]!;
      const len = bytes.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xc3) {
        h = bytes.readUInt16BE(i + 5);
        w = bytes.readUInt16BE(i + 7);
        break;
      }
      i += 2 + len;
    }
  } else if (media === 'image/webp' && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') ok = true;
  const checks: Check[] = [{ name: 'format', status: ok ? 'passed' : 'failed', detail: ok ? `A valid ${media} header.` : `Not a ${media} file.` }];
  if (ok && media !== 'image/webp') checks.push({ name: 'size', status: w > 0 && h > 0 ? 'passed' : 'failed', detail: w > 0 && h > 0 ? `${w} × ${h} pixels.` : 'It has no size.' });
  return checks;
}

/** HTML or Markdown: links that point inside the page resolve to an anchor that exists. */
function inspectLinks(text: string, media: string): Check[] {
  const ids = new Set([...text.matchAll(/\sid=["']([^"']+)["']/g)].map((m) => m[1]!));
  if (media === 'text/markdown') for (const m of text.matchAll(/^#{1,6}\s+(.+)$/gm)) ids.add(m[1]!.trim().toLowerCase().replace(/[^\w\s-]/g, '').replace(/\s+/g, '-'));
  const anchors = [...text.matchAll(/(?:href=["']#|\]\(#)([^"')]+)/g)].map((m) => m[1]!);
  const broken = anchors.filter((a) => !ids.has(a));
  return [{ name: 'in-page links', status: broken.length ? 'failed' : 'passed', detail: broken.length ? `Links to #${broken.slice(0, 5).join(', #')} go nowhere.` : `${anchors.length} in-page links resolve.` }];
}

const OFFICE: Record<string, string> = {
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'Word document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'PowerPoint deck',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'Excel workbook',
};

/** What this host can check of a version, and what it can't (said as unavailable, never as verified). */
export function inspect(sq: Square, _reader: Principal, v: ArtifactVersion): Inspection {
  // The renderer reads the bytes; that is not the reviewer reading them (QC19-4): only square_artifact_get counts.
  const bytes = versionBytes(sq, v);
  const m = v.media_type;
  const out = (family: Inspection['family'], all: Check[], limitations: string[]): Inspection => {
    const checks = boundChecks(all);
    return {
    version_id: v.id,
    family,
    coverage: checks.every((c) => c.status === 'unavailable') ? 'unavailable' : checks.some((c) => c.status === 'unavailable') || limitations.length ? 'partial' : 'checked',
    checks,
    limitations,
    };
  };
  if (m === 'text/csv') return out('data', inspectCsv(bytes.toString('utf8')), ['Formulas aren’t part of CSV: only the values are checked.']);
  if (m === 'application/json') {
    try {
      JSON.parse(bytes.toString('utf8'));
      return out('data', [{ name: 'parses', status: 'passed', detail: 'Valid JSON.' }], []);
    } catch (e) {
      return out('data', [{ name: 'parses', status: 'failed', detail: `Not valid JSON: ${(e as Error).message.slice(0, 120)}` }], []);
    }
  }
  if (m.startsWith('image/')) return out('image', inspectImage(bytes, m), ['Whether it looks right, and its placement, is for a person to judge.']);
  if (m === 'text/html') {
    return out('website', [...inspectLinks(bytes.toString('utf8'), m), { name: 'rendered', status: 'unavailable', detail: 'No browser on this host yet: the page isn’t rendered or its journeys run.' }], ['Static checks only.']);
  }
  if (m === 'text/markdown' || m === 'text/plain') return out('text', m === 'text/markdown' ? inspectLinks(bytes.toString('utf8'), m) : [{ name: 'readable', status: 'passed', detail: `${bytes.length} bytes of text.` }], []);
  if (OFFICE[m]) {
    const zip = bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    return out('document', [{ name: 'container', status: zip ? 'passed' : 'failed', detail: zip ? `An Office Open XML container.` : 'Not an Office file.' }, { name: 'rendered', status: 'unavailable', detail: `No renderer for a ${OFFICE[m]} on this host yet (LibreOffice): its layout, formulas and links aren’t checked.` }], []);
  }
  if (m === 'application/pdf') return out('document', [{ name: 'header', status: bytes.subarray(0, 5).toString('latin1') === '%PDF-' ? 'passed' : 'failed', detail: 'PDF header.' }, { name: 'rendered', status: 'unavailable', detail: 'No PDF renderer on this host yet.' }], []);
  return out('other', [{ name: 'inspected', status: 'unavailable', detail: 'No renderer for this kind of file.' }], []);
}

// Sessions

export function getSession(sq: Square, id: string): Session | null {
  if (typeof id !== 'string' || !/^wbs_[0-9a-z]{26}$/.test(id)) return null;
  const r = sq.db.prepare('SELECT * FROM workbench_sessions WHERE id = ?').get(id) as SessionRow | undefined;
  return r ? fromRow(r) : null;
}

/**
 * An event in a session's trail, in the hash-chained history first (QC19-13: the trail is evidence, so it is
 * tamper-evident), with its detail's digest; then the row the screens read. Refusals, hand-overs, take-overs and
 * closes only take authority away, so a history failure doesn't undo them (recorded after, the gap counted).
 */
const RESTRICTIVE = new Set(['denied', 'handover', 'takeover', 'closed']);
/** A host as compared for isolation: lowercase, without a default port. */
function canonHost(h: string): string {
  return h.toLowerCase().replace(/:(443|80)$/, '');
}

function liveHosts(sq: Square): Set<string> {
  const live = new Set<string>([canonHost(new URL(sq.config.publicUrl).host)]);
  for (const c of listConnections(sq)) {
    const base = (c.config.url ?? c.config.base_url) as string | undefined;
    if (base) live.add(canonHost(new URL(base).host));
  }
  return live;
}

function checkTargetUrl(raw: string): void {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new SquareError('INVALID_REQUEST', 'That is not a web address.');
  }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || findSecrets(raw).length) throw new SquareError('INVALID_REQUEST', 'A target is an http(s) address with no user name, password or token in it.');
}

/** Only the trail's row (its history entry was written already, before the change it records). */
/**
 * At most MAX_CHECKS listed (QC65-4: a CSV of 80,000 columns gave a check each, megabytes kept in every event): failures
 * first, then what couldn't be checked, then what passed; the rest said in one summary that is failed if any of them
 * failed, so nothing is hidden by the cut.
 */
const MAX_CHECKS = 100;

/** A check's name and detail cut to a bounded size (QC66-6: a 600 KB column header was a 3 MB check), the cut marked. */
const cut = (t: string, max: number) => (t.length > max ? `${t.slice(0, max)}…` : t);

function boundChecks(all: Check[]): Check[] {
  const checks = all.map((c) => ({ ...c, name: cut(c.name, 200), detail: cut(c.detail, 1000) }));
  if (checks.length <= MAX_CHECKS) return checks;
  const rank = (c: Check) => (c.status === 'failed' ? 0 : c.status === 'unavailable' ? 1 : 2);
  const sorted = [...checks].sort((a, b) => rank(a) - rank(b));
  const shown = sorted.slice(0, MAX_CHECKS - 1);
  const rest = sorted.slice(MAX_CHECKS - 1);
  const n = (st: Check['status']) => rest.filter((c) => c.status === st).length;
  const failed = n('failed');
  const unavailable = n('unavailable');
  shown.push({ name: `${rest.length} more`, status: failed ? 'failed' : unavailable ? 'unavailable' : 'passed', detail: `${rest.length} more checks not listed: ${failed} failed, ${unavailable} couldn’t be checked, ${n('passed')} passed.` });
  return shown;
}

function eventRow(sq: Square, s: Session, actorId: string, kind: string, detail: Record<string, unknown>): void {
  sq.db.prepare('INSERT INTO workbench_events (session_id, actor_id, fencing, kind, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(s.id, actorId, s.fencing, kind, JSON.stringify(detail), new Date(sq.now()).toISOString());
}

function event(sq: Square, s: Session, actorId: string, kind: string, detail: Record<string, unknown>): void {
  const p = getPrincipal(sq.db, actorId);
  const entry = { type: `workbench.${kind}`, actor: actorId, chain: p ? sq.chainFor(p) : [actorId], subject: s.id, payload: { work: s.work_id, fencing: s.fencing, detail_sha256: createHash('sha256').update(canonicalJson(detail)).digest('hex') } };
  if (RESTRICTIVE.has(kind)) sq.logAfterRestrictive(entry);
  else sq.log(entry);
  sq.db.prepare('INSERT INTO workbench_events (session_id, actor_id, fencing, kind, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(s.id, actorId, s.fencing, kind, JSON.stringify(detail), new Date(sq.now()).toISOString());
}

const Start = z.object({
  mode: z.enum(['live', 'test', 'evidence']).default('evidence'),
  renderer: z.enum(['artifact', 'browser']).default('artifact'),
  test_hosts: z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+(:\d+)?$/)).max(20).default([]),
  target_url: z.string().url().max(500).nullable().default(null),
  observers: z.array(z.string().regex(/^prn_[0-9a-z]{26}$/)).max(10).default([]),
});

/**
 * Opens a session on a work item (its assignee, reviewer or the owner; the opener controls it). Test mode is for
 * isolated test resources only (AC-14): its hosts must be named, and none may be a host a live connection of this
 * Square reaches, or the Square itself.
 */
export function startSession(sq: Square, p: Principal, workId: string, raw: unknown): Session {
  const w = workFor(sq, p, workId);
  if (!isHuman(p)) sq.assertNotPaused(p);
  if (w.state === 'canceled' || w.state === 'accepted') throw new SquareError('CONFLICT', `It is ${w.state}.`);
  // Every test host named is screened as it was sent, before anything lowercases it (QC21-12, QC22-4).
  const sentHosts = (raw as { test_hosts?: unknown } | null)?.test_hosts;
  if (Array.isArray(sentHosts) && sentHosts.some((x) => typeof x === 'string' && findSecrets(x).length)) throw new SquareError('INVALID_REQUEST', 'A test host contains a password, key or token.');
  const b = parse(Start, raw);
  // A target is a web address with nothing secret in it (QC20-4).
  if (b.test_hosts.some((x) => findSecrets(x).length)) throw new SquareError('INVALID_REQUEST', 'A test host contains a password, key or token.');
  if (b.target_url) checkTargetUrl(b.target_url);
  if (b.mode === 'test') {
    if (b.test_hosts.length === 0) throw new SquareError('INVALID_REQUEST', 'A test session names the test hosts it uses (isolated from your live accounts).');
    // Compared canonically (no default port) against everything live, and the target must be one of them (QC20-10).
    const declared = b.test_hosts.map(canonHost);
    const live = liveHosts(sq);
    const shared = declared.filter((h) => live.has(h));
    if (shared.length) throw new SquareError('CONFLICT', `Not isolated: ${shared.join(', ')} is also used by a live connection or this Square. Use separate test resources.`);
    if (b.target_url && !declared.includes(canonHost(new URL(b.target_url).host))) throw new SquareError('CONFLICT', 'The target isn’t one of the test hosts named.');
    b.test_hosts = declared;
  }
  if (b.mode === 'live' && !isHuman(p)) throw new SquareError('FORBIDDEN', 'A live session (real effects) is opened by the owner.');
  for (const o of b.observers) if (!participatesById(w, o)) throw new SquareError('INVALID_REQUEST', 'Observers take part in the work item.');
  // Opening a session gives its controller and observers access: within the custody bound, admitted first (QC21-1).
  sq.assertMayExpand();
  const id = newId('workbench');
  const iso = new Date(sq.now()).toISOString();
  sq.log({ type: 'workbench.started', actor: p.id, chain: sq.chainFor(p), subject: w.id, payload: { session: id, mode: b.mode, renderer: b.renderer, test_hosts: b.test_hosts } });
  sq.db
    .prepare("INSERT INTO workbench_sessions (id, work_id, mode, renderer, environment, controller_id, fencing, observers, state, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'open', ?, ?, ?)")
    .run(id, w.id, b.mode, b.renderer, JSON.stringify({ test_hosts: b.test_hosts, target_url: b.target_url }), p.id, JSON.stringify([...new Set(b.observers)]), p.id, iso, iso);
  const s = getSession(sq, id)!;
  event(sq, s, p.id, 'started', { mode: b.mode, renderer: b.renderer });
  return s;
}

function participatesById(w: WorkItem, id: string): boolean {
  return w.created_by === id || w.assignee_id === id || w.reviewer_id === id;
}

function sessionFor(sq: Square, p: Principal, id: string): { s: Session; w: WorkItem } {
  // One answer for absent and not yours (QC19-16).
  const s = getSession(sq, id);
  if (!s) throw new SquareError('NOT_FOUND', 'No such session.');
  let w: WorkItem;
  try {
    w = workFor(sq, p, s.work_id);
  } catch {
    throw new SquareError('NOT_FOUND', 'No such session.');
  }
  if (!isHuman(p) && s.controller_id !== p.id && !s.observers.includes(p.id)) throw new SquareError('NOT_FOUND', 'No such session.');
  // Agents: not while paused, nor while history is behind its custody bound (QC19-7, QC19-8).
  if (!isHuman(p)) {
    sq.assertNotPaused(p);
    sq.journal.assertLagWithinBounds();
  }
  return { s, w };
}

const Action = z.object({
  fencing: z.number().int().positive(),
  action: z.enum(['inspect', 'open', 'note']),
  version_id: z.string().optional(),
  url: z.string().max(500).optional(),
  text: z.string().max(2000).optional(),
});

/**
 * An action in a session: only its controller, with the current fencing token (AC-13). An observer, a former
 * controller or a stale token is refused, and the refusal is in the trail.
 */
export function act(sq: Square, p: Principal, id: string, raw: unknown): { event: string; fencing: number; inspection?: Inspection; observation?: Record<string, unknown> } {
  const { s, w } = sessionFor(sq, p, id);
  const b = parse(Action, raw);
  if (s.state !== 'open') throw new SquareError('CONFLICT', 'The session is closed.');
  if (!isHuman(p)) sq.assertNotPaused(p);
  if (s.controller_id !== p.id || b.fencing !== s.fencing) {
    event(sq, s, p.id, 'denied', { action: b.action, reason: s.controller_id !== p.id ? 'not the controller' : 'stale fencing token', presented: b.fencing });
    throw new SquareError('FORBIDDEN', s.controller_id !== p.id ? 'Only the session’s controller acts in it.' : 'Control moved on: your fencing token is stale.');
  }
  // Nothing kept in the trail carries a credential (QC19-6).
  if (findSecrets(`${b.text ?? ''}\n${b.url ?? ''}`).length) throw new SquareError('INVALID_REQUEST', 'That contains a password, key or token.');
  if (b.action === 'inspect') {
    const v = b.version_id ? getVersion(sq, b.version_id) : null;
    const a = v ? artifactOf(sq, v.artifact_id) : null;
    if (!v || !a || a.work_id !== w.id) throw new SquareError('NOT_FOUND', 'No such version.');
    const inspection = inspect(sq, p, v);
    event(sq, s, p.id, 'inspected', { version: v.id, coverage: inspection.coverage, checks: inspection.checks });
    return { event: 'inspected', fencing: s.fencing, inspection };
  }
  if (b.action === 'open') {
    // A website journey needs a browser; none is installed on this host yet. Said so, never pretended.
    const url = b.url ?? s.environment.target_url ?? null;
    if (url) checkTargetUrl(url);
    // In a test session, only its test hosts (QC20-10).
    if (url && s.mode === 'test' && !(s.environment.test_hosts ?? []).includes(canonHost(new URL(url).host))) throw new SquareError('FORBIDDEN', 'A test session opens only its test hosts.');
    const observation = { status: 'unavailable', detail: 'No browser on this host yet: the page can’t be opened or its journey run.', url };
    event(sq, s, p.id, 'observation', observation);
    return { event: 'observation', fencing: s.fencing, observation };
  }
  event(sq, s, p.id, 'note', { text: (b.text ?? '').slice(0, 2000) });
  return { event: 'note', fencing: s.fencing };
}

const OBSERVE_BYTES = 1024 * 1024;

/** A list of check outcomes (an inspection's checks), as boundChecks makes them. */
function isChecks(v: unknown[]): v is Check[] {
  return v.length > 0 && v.every((c) => !!c && typeof c === 'object' && typeof (c as Check).name === 'string' && typeof (c as Check).detail === 'string' && ['passed', 'failed', 'unavailable'].includes((c as Check).status));
}

/**
 * A stored detail with every string past 1,000 characters cut (marked), and long lists cut to 200 (said so). A list of
 * checks is bounded as new ones are (boundChecks, QC67-4): failures first, the rest counted by outcome, so none is lost.
 */
export function shrink(v: unknown): unknown {
  if (typeof v === 'string') return cut(v, 1000);
  if (Array.isArray(v) && isChecks(v)) return boundChecks(v);
  if (Array.isArray(v)) return v.length > 200 ? [...v.slice(0, 200).map(shrink), `… ${v.length - 200} more`] : v.map(shrink);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [cut(k, 200), shrink(x)]));
  return v;
}

/** What happened in a session, for its controller, observers and the owner. */
export function observe(sq: Square, p: Principal, id: string, after = 0) {
  const { s } = sessionFor(sq, p, id);
  // A disclosure to an agent: recorded before it is made (QC19-8).
  if (!isHuman(p)) sq.log({ type: 'workbench.observed', actor: p.id, chain: sq.chainFor(p), subject: s.id, payload: { after } });
  // A page within OBSERVE_BYTES of event details as stored (QC65-4), at least one; ask again from the last seq for more.
  const events: { seq: number; actor_id: string; fencing: number; kind: string; detail: unknown; created_at: string }[] = [];
  let bytes = 0;
  let more = false;
  for (const e of sq.db.prepare('SELECT seq, actor_id, fencing, kind, detail, created_at FROM workbench_events WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT 200').iterate(s.id, after) as IterableIterator<{ seq: number; actor_id: string; fencing: number; kind: string; detail: string; created_at: string }>) {
    bytes += Buffer.byteLength(e.detail);
    if (events.length > 0 && bytes > OBSERVE_BYTES) {
      more = true;
      break;
    }
    // One stored before details were bounded, too large alone (QC66-6): its long strings cut, its outcomes kept.
    const detail = JSON.parse(e.detail) as unknown;
    events.push({ ...e, detail: Buffer.byteLength(e.detail) > OBSERVE_BYTES ? shrink(detail) : detail });
  }
  return { session: sessionView(sq, s), events, ...(more ? { more: true } : {}) };
}

/**
 * Hands control to another participant (the controller), or the owner takes over (always; AC-13). Either way the
 * fencing token goes up: whatever the former controller still had in flight is refused.
 */
export function transferControl(sq: Square, p: Principal, id: string, toId: string, expectedFencing?: number): Session {
  const { s, w } = sessionFor(sq, p, id);
  if (s.state !== 'open') throw new SquareError('CONFLICT', 'The session is closed.');
  const takeover = isHuman(p) && toId === p.id;
  if (!takeover && s.controller_id !== p.id && !isHuman(p)) throw new SquareError('FORBIDDEN', 'Only the controller (or the owner) hands over control.');
  // An agent hands over only the tenure it holds: its token, current (QC19-12). The owner's take-over needs none.
  if (!isHuman(p) && expectedFencing !== s.fencing) throw new SquareError('FORBIDDEN', 'Control moved on: your fencing token is stale.');
  const to = getPrincipal(sq.db, toId);
  if (!to || !(isHuman(to) || participatesById(w, toId))) throw new SquareError('INVALID_REQUEST', 'Control goes to someone taking part in the work item.');
  // Giving control is giving authority (QC20-7): admitted to history first, within the custody bound. Only the owner's
  // take-over (taking it away from an agent) is applied first and recorded after.
  if (!takeover) {
    sq.assertMayExpand();
    sq.log({ type: 'workbench.handover', actor: p.id, chain: sq.chainFor(p), subject: s.id, payload: { work: s.work_id, from: s.controller_id, to: to.id, fencing: s.fencing } });
  }
  const changed = sq.db.prepare('UPDATE workbench_sessions SET controller_id = ?, fencing = fencing + 1, observers = ?, updated_at = ? WHERE id = ? AND fencing = ?').run(to.id, JSON.stringify([...new Set([...s.observers.filter((o) => o !== to.id), ...(s.controller_id && s.controller_id !== to.id ? [s.controller_id] : [])])]), new Date(sq.now()).toISOString(), s.id, s.fencing).changes;
  if (changed !== 1) throw new SquareError('CONFLICT', 'Control changed meanwhile.');
  const after = getSession(sq, s.id)!;
  if (takeover) event(sq, after, p.id, 'takeover', { from: s.controller_id, to: to.id });
  else eventRow(sq, after, p.id, 'handover', { from: s.controller_id, to: to.id });
  return after;
}

export function closeSession(sq: Square, p: Principal, id: string): Session {
  const { s } = sessionFor(sq, p, id);
  if (!isHuman(p) && s.controller_id !== p.id) throw new SquareError('FORBIDDEN', 'Only the controller (or the owner) closes it.');
  sq.db.prepare("UPDATE workbench_sessions SET state = 'closed', fencing = fencing + 1, updated_at = ? WHERE id = ?").run(new Date(sq.now()).toISOString(), s.id);
  const after = getSession(sq, s.id)!;
  event(sq, after, p.id, 'closed', {});
  return after;
}

export function sessionView(sq: Square, s: Session) {
  return { ...s, controller_name: s.controller_id ? (getPrincipal(sq.db, s.controller_id)?.name ?? null) : null };
}

export function sessionsOf(sq: Square, workId: string) {
  return (sq.db.prepare('SELECT * FROM workbench_sessions WHERE work_id = ? ORDER BY created_at DESC').all(workId) as SessionRow[]).map((r) => sessionView(sq, fromRow(r)));
}
