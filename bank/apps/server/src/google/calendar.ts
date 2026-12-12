import type { DB } from '../db/db.js';
import { ingestSourceItem, OWNER_ONLY_TAG, provenanceOf, syncCitations } from '../records.js';
import { sourceRule } from '../sources.js';
import { collectionPaused } from '../settings.js';
import { findSecrets, redactSecrets } from '../secrets.js';
import { decodeEntities, htmlToMarkdown } from '../uploads/extract.js';
import { nowIso } from '../util.js';
import { markQueuedInputChanged } from '../work.js';
import { GOOGLE, GoogleError, type GoogleApi } from './client.js';
import { logCollectionError } from '../diagnostics.js';

// Google Calendar: the owner picks calendars; each event from a week ago to two months ahead becomes
// a record (source gcal, type event: when, where, who, the description), updated when the event
// changes and archived when it is cancelled. The record's date is the event's start, so retention
// rules by age apply to past events. Events are for the owner's own apps unless the owner lets bots
// read a calendar (they are tagged owner-only otherwise). Every 15 minutes, events changed since the
// last look; once a day, the whole window (events that slid into it unchanged).

export const CALENDAR_SOURCE = 'gcal';

/** source_began_at of an event stored before when it was written was kept (migration 135): replaced at its next sync. */
const UNKNOWN_BEGAN = '0000-01-01T00:00:00.000Z';

export const CALENDAR_LIMITS = {
  pastDays: 7,
  aheadDays: 60,
  /** Events read per calendar per sync run; the rest wait for the next run. */
  eventsPerRun: 500,
  fullEveryMs: 24 * 3600_000,
  /** Known events a full look didn't return, fetched by ID per run. */
  reconcilePerRun: 100,
  descriptionChars: 8000,
  attendees: 50,
};

export interface CalendarRow {
  calendar_id: string;
  name: string;
  project: string | null;
  collect: number;
  bots: number;
  events: number;
  synced_at: string | null;
  full_at: string | null;
  last_error: string | null;
  cursor?: string | null;
  time_zone?: string | null;
}

/** Where an interrupted look at a calendar resumes. */
interface Cursor {
  params: Record<string, string>;
  token: string | null;
  started: string;
  full: boolean;
  /** The listing is done; known events it didn't return are being fetched by ID. */
  reconcile?: boolean;
}

interface GEvent {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  created?: string;
  updated?: string;
  start?: { date?: string; dateTime?: string; timeZone?: string };
  end?: { date?: string; dateTime?: string; timeZone?: string };
  organizer?: { email?: string; displayName?: string; self?: boolean };
  attendees?: { email?: string; displayName?: string; responseStatus?: string; self?: boolean; resource?: boolean }[];
  hangoutLink?: string;
}

/**
 * A calendar or event field as stored and shown: character references decoded (Markdown would show
 * &#45; as -, so a credential spelled that way must be seen as one), credentials redacted, then cut.
 */
function safe(text: string | undefined, max: number): string {
  return redactSecrets(redactSecrets(decodeEntities(String(text ?? ''))).text.slice(0, max)).text.trim();
}

export function listCalendars(db: DB): CalendarRow[] {
  return db.prepare('SELECT * FROM calendars ORDER BY name COLLATE NOCASE').all() as CalendarRow[];
}

/** The account's calendars it can read, for the picker. */
export async function availableCalendars(api: GoogleApi): Promise<{ id: string; name: string; primary: boolean }[]> {
  const j = await api.json<{ items?: { id: string; summary?: string; summaryOverride?: string; primary?: boolean }[] }>(
    `${GOOGLE.calendar}/users/me/calendarList?${new URLSearchParams({ minAccessRole: 'reader', maxResults: '250', fields: 'items(id,summary,summaryOverride,primary)' })}`,
  );
  return (j.items ?? []).map((c) => ({ id: c.id, name: safe(c.summaryOverride || c.summary, 200) || c.id, primary: c.primary === true }));
}

/**
 * Saves the owner's choice for a calendar. Changing whether bots may read it re-tags its events at
 * once (owner-only added or removed).
 */
export function saveCalendar(db: DB, c: { calendar_id: string; name: string; project: string | null; collect: boolean; bots: boolean }): void {
  if (findSecrets(c.calendar_id).length) throw new GoogleError('That is not a calendar ID.', 400);
  db.transaction(() => {
    const before = db.prepare('SELECT bots FROM calendars WHERE calendar_id = ?').get(c.calendar_id) as { bots: number } | undefined;
    db.prepare(
      `INSERT INTO calendars (calendar_id, name, project, collect, bots, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (calendar_id) DO UPDATE SET name = excluded.name, project = excluded.project, collect = excluded.collect, bots = excluded.bots, updated_at = excluded.updated_at`,
    ).run(c.calendar_id, safe(c.name, 200) || 'Calendar', c.project, c.collect ? 1 : 0, c.bots ? 1 : 0, nowIso());
    // Only when bot sharing itself changes, and only the tag the calendar set (origin source): an event the
    // owner (or a rule) made owner-only stays so.
    if (before && (before.bots === 1) === c.bots) return;
    retagCalendarEvents(db, c.calendar_id, c.bots);
  })();
}

/**
 * A calendar's events tagged as its bot sharing says: owner-only added (bots not allowed) or the calendar's own
 * owner-only tag removed (allowed; one the owner or a rule set stays). Inside the caller's transaction.
 */
export function retagCalendarEvents(db: DB, calendarId: string, bots: boolean): void {
  const ids = (db.prepare('SELECT record_id FROM calendar_events WHERE calendar_id = ? AND record_id IS NOT NULL').all(calendarId) as { record_id: string }[]).map((r) => r.record_id);
  for (const id of ids) {
    const changed = bots
      ? db.prepare("DELETE FROM record_tags WHERE record_id = ? AND tag = ? AND origin = 'source'").run(id, OWNER_ONLY_TAG).changes > 0
      : db.prepare("INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, 'source', ?)").run(id, OWNER_ONLY_TAG, nowIso()).changes > 0;
    // Its tags changed: so does its version, so an editor opened before can't save a tag list over this (records.ts
    // ownerEditRecord checks updated_at), putting back or taking away owner-only.
    if (changed) db.prepare('UPDATE records SET updated_at = ? WHERE id = ?').run(nowIso(), id);
  }
}

/** Stops collecting a calendar. Its events already collected stay (owner-only unless bots were allowed). */
export function removeCalendar(db: DB, id: string): boolean {
  return db.prepare('DELETE FROM calendars WHERE calendar_id = ?').run(id).changes > 0;
}

/** The event's times as shown, and as stored for ordering: UTC for timed events, the date for all-day ones. */
function when(e: GEvent): { start: string | null; end: string | null; allDay: boolean; text: string } {
  const allDay = !!e.start?.date && !e.start?.dateTime;
  const start = e.start?.dateTime ?? e.start?.date ?? null;
  const end = e.end?.dateTime ?? e.end?.date ?? null;
  const tz = e.start?.timeZone ? ` (${safe(e.start.timeZone, 60)})` : '';
  const text = allDay ? `${start ?? '?'}${end && end !== start ? ` to ${end} (all day, end exclusive)` : ' (all day)'}` : `${start ?? '?'} to ${end ?? '?'}${tz}`;
  const norm = (v: string | null) => (v && !allDay && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : v);
  return { start: norm(start), end: norm(end), allDay, text };
}

/**
 * Google's descriptions are HTML: as Markdown through the same converter as imported HTML, which
 * decodes every character reference (&#45;, &#x2d;, named ones) before anything is redacted.
 */
function plain(html: string): string {
  return htmlToMarkdown(html).body;
}

function person(p: { email?: string; displayName?: string }): string {
  const name = safe(p.displayName, 120);
  const email = safe(p.email, 200);
  return name && email ? `${name} <${email}>` : name || email || 'someone';
}

/** The event as a record body. */
export function eventBody(e: GEvent, calendarName: string): string {
  const w = when(e);
  const lines = [`**When:** ${w.text}`];
  if (e.location) lines.push(`**Where:** ${safe(e.location, 500)}`);
  lines.push(`**Calendar:** ${calendarName}`);
  if (e.organizer && !e.organizer.self) lines.push(`**Organizer:** ${person(e.organizer)}`);
  const people = (e.attendees ?? []).filter((a) => !a.resource);
  if (people.length) {
    const shown = people.slice(0, CALENDAR_LIMITS.attendees).map((a) => `${person(a)}${a.self ? ' (you)' : ''}${a.responseStatus && a.responseStatus !== 'needsAction' ? `: ${a.responseStatus}` : ''}`);
    lines.push(`**Attendees:** ${shown.join('; ')}${people.length > shown.length ? `; and ${people.length - shown.length} more` : ''}`);
  }
  if (e.hangoutLink && /^https:\/\/meet\.google\.com\/[\w-]+$/.test(e.hangoutLink)) lines.push(`**Video call:** ${e.hangoutLink}`);
  if (e.htmlLink && /^https:\/\/www\.google\.com\/calendar\/event\?eid=[\w%-]+(&[\w=%-]+)*$/.test(e.htmlLink)) lines.push(`*[Open in Google Calendar](${e.htmlLink})*`);
  const desc = e.description ? safe(plain(e.description), CALENDAR_LIMITS.descriptionChars) : '';
  return `${lines.join('\n')}${desc ? `\n\n${desc}` : ''}\n`;
}

/** The line a cancelled event's record starts with. */
export const CANCELLED_LINE = '**Status:** Cancelled';

/** Derived records built on a record, directly or through source records citing it (as the change triggers mark them). */
export const MARK_DEPENDENTS_STALE = `UPDATE records SET stale = 1 WHERE stale = 0 AND kind = 'derived' AND id IN (
  WITH RECURSIVE tb_dep(id) AS (
    SELECT src_id FROM edges WHERE dst_id = ? AND rel IN ('derived_from', 'cites')
    UNION
    SELECT e.src_id FROM edges e JOIN tb_dep d ON e.dst_id = d.id JOIN records s ON s.id = d.id WHERE s.kind = 'source' AND e.rel IN ('derived_from', 'cites'))
  SELECT id FROM tb_dep)`;

/**
 * A cancelled event's record: the cancellation is part of its text (a status line before the event as last seen), so what
 * apps read says so, and its fingerprint changes: an answer or brief queued before is accepted stale, or withdrawn and
 * planned afresh. What was already written from it is stale (also when an owner edit is shown and the cancellation waits
 * behind it as an update). A reinstated event's next version has no status line: changed again.
 */
function markCancelled(db: DB, key: string, recordId: string, updated: string | null): void {
  const rec = db.prepare('SELECT type, title, body_md, source_created_at, lifecycle_state FROM records WHERE id = ?').get(recordId) as
    | { type: string; title: string; body_md: string; source_created_at: string | null; lifecycle_state: string }
    | undefined;
  if (!rec || rec.lifecycle_state === 'deleted' || rec.lifecycle_state === 'deletion_pending') return;
  // As Google last had it (a held update included), not the owner's edit.
  const src = (db.prepare("SELECT title, body_md FROM revisions WHERE record_id = ? AND origin_kind = 'source' ORDER BY seq DESC LIMIT 1").get(recordId) as { title: string; body_md: string } | undefined) ?? rec;
  if (!src.body_md.startsWith(CANCELLED_LINE)) {
    ingestSourceItem(db, {
      source: CALENDAR_SOURCE,
      sourceRef: key,
      type: rec.type,
      title: src.title,
      bodyMd: `${CANCELLED_LINE}\n${src.body_md}`,
      sourceCreatedAt: rec.source_created_at,
      sourceModifiedAt: updated,
      statusOnly: true,
    });
  }
  statusChanged(db, recordId);
}

/**
 * An event's cancellation or reinstatement, whatever text the record shows (an owner edit keeps Google's change as a held
 * update, and the fingerprinted fields as they were): what was written from it is stale, and work queued from it sees a
 * changed input (accepted stale, or withdrawn and planned afresh).
 */
function statusChanged(db: DB, recordId: string): void {
  db.prepare(MARK_DEPENDENTS_STALE).run(recordId);
  markQueuedInputChanged(db, recordId);
}

/**
 * Events cancelled before a cancellation was written into the record (migration 137 marked them marked = 0): marked now,
 * from what is stored (Google isn't asked; it needn't be connected). Run hourly before work is scheduled.
 */
export function markEarlierCancellations(db: DB): number {
  const keys = (db.prepare('SELECT event_key FROM calendar_events WHERE marked = 0').all() as { event_key: string }[]).map((r) => r.event_key);
  let n = 0;
  for (const key of keys) {
    db.transaction(() => {
      // Still cancelled now (a sync since may have brought the event back: then there is nothing to write).
      const c = db.prepare('SELECT record_id, status FROM calendar_events WHERE event_key = ? AND marked = 0').get(key) as { record_id: string | null; status: string } | undefined;
      if (!c) return;
      if (c.status === 'cancelled' && c.record_id) (markCancelled(db, key, c.record_id, null), n++);
      db.prepare('UPDATE calendar_events SET marked = 1 WHERE event_key = ?').run(key);
    })();
  }
  return n;
}

export interface CalendarSyncResult {
  calendars: number;
  fetched: number;
  created: number;
  updated: number;
  cancelled: number;
  failed: number;
  more: boolean;
}

type StoreOutcome = 'stopped' | 'created' | 'updated' | 'unchanged' | 'held' | 'cancelled';

/** One sync pass over the chosen calendars, the least recently synced first. */
export async function syncCalendar(db: DB, api: GoogleApi, now = new Date()): Promise<CalendarSyncResult> {
  const out: CalendarSyncResult = { calendars: 0, fetched: 0, created: 0, updated: 0, cancelled: 0, failed: 0, more: false };
  const roots = listCalendars(db)
    .filter((c) => c.collect === 1)
    .sort((a, b) => (a.synced_at ?? '').localeCompare(b.synced_at ?? ''));
  const known = db.prepare('SELECT record_id, status FROM calendar_events WHERE event_key = ?');
  const remember = db.prepare(
    `INSERT INTO calendar_events (event_key, calendar_id, record_id, start_at, end_at, all_day, status, updated_at, seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (event_key) DO UPDATE SET record_id = COALESCE(excluded.record_id, calendar_events.record_id), start_at = excluded.start_at, end_at = excluded.end_at,
       all_day = excluded.all_day, status = excluded.status, updated_at = excluded.updated_at, seen = COALESCE(excluded.seen, calendar_events.seen),
       -- An earlier cancellation still to be written (markEarlierCancellations) is no longer one once the event is back.
       marked = CASE WHEN excluded.status = 'cancelled' THEN calendar_events.marked ELSE 1 END`,
  );
  /** The calendar as the owner has it set now (re-read in each write: settings may change during a request). */
  const current = db.prepare('SELECT * FROM calendars WHERE calendar_id = ?');
  const saveCursor = db.prepare('UPDATE calendars SET cursor = ?, updated_at = ? WHERE calendar_id = ?');
  const fields = 'id,status,summary,description,location,htmlLink,created,updated,start,end,organizer,attendees,hangoutLink';

  /** Stores one event as Google has it now; `seen` marks it as seen by a full look. */
  const store = (calendarId: string, e: GEvent, seen: string | null): StoreOutcome =>
    db.transaction((): StoreOutcome => {
      api.assertCurrent();
      const cal = current.get(calendarId) as CalendarRow | undefined;
      if (!cal || cal.collect !== 1) return 'stopped'; // removed or turned off meanwhile
      if (sourceRule(db, CALENDAR_SOURCE).mode !== 'collect' || collectionPaused(db)) return 'stopped'; // Calendar paused or off in Sources, or all collection paused
      const key = `${calendarId}/${e.id}`;
      const w = when(e);
      const prev = known.get(key) as { record_id: string | null; status: string } | undefined;
      if (e.status === 'cancelled') {
        // Cancelled: its record says so and is archived (still there, out of search and Today).
        if (prev?.record_id && prev.status !== 'cancelled') markCancelled(db, key, prev.record_id, e.updated ?? null);
        if (prev?.record_id) db.prepare("UPDATE records SET lifecycle_state = 'archived', updated_at = ? WHERE id = ? AND lifecycle_state = 'active'").run(nowIso(), prev.record_id);
        remember.run(key, calendarId, null, w.start ?? null, w.end ?? null, w.allDay ? 1 : 0, 'cancelled', nowIso(), seen);
        return prev?.record_id && prev.status !== 'cancelled' ? 'cancelled' : 'unchanged';
      }
      const date = w.start ? (w.allDay ? `${w.start}T00:00:00.000Z` : w.start) : (e.created ?? null);
      const r = ingestSourceItem(db, {
        source: CALENDAR_SOURCE,
        sourceRef: key,
        type: 'event',
        title: safe(e.summary, 200) || '(No title)',
        bodyMd: eventBody(e, cal.name),
        project: cal.project,
        tags: ['calendar', ...(cal.bots ? [] : [OWNER_ONLY_TAG])],
        sourceCreatedAt: date,
        sourceModifiedAt: e.updated ?? null,
      });
      // What the whole event names, as Google sent it (the description before conversion, redaction and the cut; its
      // entities decoded too), bounds the record: an HTML comment or the far end of a long description included.
      // When the event was written (Google's created), kept apart from its date (source_created_at is when it happens): what
      // it quotes is dated by that (records.ts holdOlderCitations), the earliest seen.
      if (e.created) db.prepare('UPDATE records SET source_began_at = ? WHERE id = ? AND (source_began_at IS NULL OR source_began_at > ? OR source_began_at = ?)').run(e.created, r.recordId, e.created, UNKNOWN_BEGAN);
      syncCitations(db, r.recordId, '', provenanceOf(`${JSON.stringify(e)}\n${decodeEntities(e.description ?? '')}`));
      // The record's date is the event's start, also after a reschedule (retention by age uses it).
      // Changed, it counts as a change to the record (updated_at): a contradiction check, say, looks at it again.
      // Only while the record shows Google's version: an update held behind the owner's edit (or any observation while the
      // edit is shown) leaves the date the shown text goes with; the next look after the edit is undone sets it.
      if (date && r.status !== 'held') db.prepare('UPDATE records SET source_created_at = ?, updated_at = ? WHERE id = ? AND source_created_at IS NOT ? AND owner_override IS NOT 1').run(date, nowIso(), r.recordId, date);
      // Bots not allowed: owner-only even if the record was already tagged otherwise.
      if (!cal.bots) db.prepare("INSERT OR IGNORE INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, 'source', ?)").run(r.recordId, OWNER_ONLY_TAG, nowIso());
      // Reinstated after a cancellation: active again.
      if (prev?.status === 'cancelled') {
        db.prepare("UPDATE records SET lifecycle_state = 'active', updated_at = ? WHERE id = ? AND lifecycle_state = 'archived'").run(nowIso(), r.recordId);
        statusChanged(db, r.recordId);
      }
      remember.run(key, calendarId, r.recordId, w.start, w.end, w.allDay ? 1 : 0, e.status ?? 'confirmed', nowIso(), seen);
      return r.status;
    })();
  /** One event as Google has it now, by ID; one gone from the calendar comes back cancelled. */
  const byId = async (calendarId: string, id: string): Promise<GEvent> => {
    try {
      return await api.json<GEvent>(`${GOOGLE.calendar}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(id)}?${new URLSearchParams({ fields })}`);
    } catch (err) {
      if (!(err instanceof GoogleError && (err.status === 404 || err.status === 410))) throw err;
      return { id, status: 'cancelled' }; // gone from the calendar
    }
  };
  const count = (res: StoreOutcome) => {
    if (res === 'created') out.created++;
    else if (res === 'cancelled') out.cancelled++;
    else if (res === 'updated' || res === 'held') out.updated++;
  };

  for (const cal of roots) {
    out.calendars++;
    // A look cut short by the per-run cap resumes where it stopped, with the same query (window,
    // changed-since) and page token, and the checkpoint moves only once every page has been read.
    let cursor: Cursor | null = null;
    try {
      cursor = cal.cursor ? (JSON.parse(cal.cursor) as Cursor) : null;
    } catch {
      cursor = null;
    }
    if (!cursor) {
      // Incremental unless a day has passed since the last full look (events that slid into the window).
      const full = !cal.full_at || now.getTime() - Date.parse(cal.full_at) >= CALENDAR_LIMITS.fullEveryMs || !cal.synced_at;
      const params: Record<string, string> = {
        singleEvents: 'true',
        showDeleted: 'true',
        maxResults: '250',
        timeMin: new Date(now.getTime() - CALENDAR_LIMITS.pastDays * 86400_000).toISOString(),
        timeMax: new Date(now.getTime() + CALENDAR_LIMITS.aheadDays * 86400_000).toISOString(),
        fields: `nextPageToken,timeZone,items(${fields})`,
      };
      // A few minutes' overlap: an event saved while the last look ran isn't missed.
      if (!full) params.updatedMin = new Date(Date.parse(cal.synced_at!) - 5 * 60_000).toISOString();
      cursor = { params, token: null, started: now.toISOString(), full };
    }
    const look = cursor;
    const seen = look.full ? look.started : null;
    let read = 0;
    let stopped = false;
    try {
      while (!look.reconcile) {
        const j = await api.json<{ items?: GEvent[]; nextPageToken?: string; timeZone?: string }>(
          `${GOOGLE.calendar}/calendars/${encodeURIComponent(cal.calendar_id)}/events?${new URLSearchParams({ ...look.params, ...(look.token ? { pageToken: look.token } : {}) })}`,
        );
        // The calendar's own time zone: where its all-day events begin and end.
        if (j.timeZone && /^[\w+/-]{1,60}$/.test(j.timeZone)) db.prepare('UPDATE calendars SET time_zone = ? WHERE calendar_id = ? AND time_zone IS NOT ?').run(j.timeZone, cal.calendar_id, j.timeZone);
        for (const e of j.items ?? []) {
          read++;
          out.fetched++;
          const res = store(cal.calendar_id, e, seen);
          if (res === 'stopped') {
            stopped = true;
            break;
          }
          count(res);
        }
        if (stopped) break;
        look.token = j.nextPageToken ?? null;
        if (!look.token) break;
        if (read >= CALENDAR_LIMITS.eventsPerRun) {
          out.more = true;
          break;
        }
      }
      if (stopped) continue;
      // A completed full look didn't return events that it should have if they still overlapped the
      // window (ending after its start, starting before its end): they moved out of it or were deleted. Each is fetched by ID, a few a run; the look stays
      // open (its cursor saved, its window fixed) until none is left.
      if (!look.token && look.full) {
        const missingSql = db.prepare(
          `SELECT event_key FROM calendar_events WHERE calendar_id = ? AND status <> 'cancelled' AND (seen IS NULL OR seen < ?)
             AND COALESCE(end_at, start_at) >= ? AND start_at <= ? ORDER BY start_at LIMIT ?`,
        );
        const missingNow = (n: number) => missingSql.all(cal.calendar_id, look.started, look.params.timeMin!.slice(0, 10), look.params.timeMax!, n) as { event_key: string }[];
        const missing = missingNow(CALENDAR_LIMITS.reconcilePerRun);
        for (const m of missing) {
          const id = m.event_key.slice(cal.calendar_id.length + 1);
          const e = await byId(cal.calendar_id, id);
          out.fetched++;
          const res = store(cal.calendar_id, { ...e, id }, look.started);
          if (res === 'stopped') {
            stopped = true;
            break;
          }
          count(res);
        }
        if (stopped) continue;
        if (missingNow(1).length) {
          look.reconcile = true;
          out.more = true;
        } else look.reconcile = false;
      }
      // Events held since before their whole source was read (migration 117: a 'legacy' reason) are fetched by ID, a few
      // a run, whatever their dates: storing one reads all of it and answers the reason (records.ts ingestSourceItem).
      const held = db
        .prepare(
          // Not one showing the owner's edit: no fetch answers that (records.ts ingestSourceItem), so it isn't fetched every run.
          `SELECT ce.event_key FROM calendar_events ce JOIN lineage_pending p ON p.record_id = ce.record_id AND p.reason = 'legacy' AND p.sha256 = ''
             JOIN records r ON r.id = ce.record_id
           WHERE ce.calendar_id = ? AND ce.status <> 'cancelled' AND r.owner_override IS NOT 1 ORDER BY ce.event_key LIMIT ?`,
        )
        .all(cal.calendar_id, CALENDAR_LIMITS.reconcilePerRun) as { event_key: string }[];
      for (const h of held) {
        const id = h.event_key.slice(cal.calendar_id.length + 1);
        const e = await byId(cal.calendar_id, id);
        out.fetched++;
        const res = store(cal.calendar_id, { ...e, id }, null);
        if (res === 'stopped') {
          stopped = true;
          break;
        }
        count(res);
      }
      if (stopped) continue;
      const events = (db.prepare("SELECT COUNT(*) AS n FROM calendar_events WHERE calendar_id = ? AND status <> 'cancelled'").get(cal.calendar_id) as { n: number }).n;
      if (!look.token && !look.reconcile) {
        db.prepare('UPDATE calendars SET events = ?, synced_at = ?, full_at = CASE WHEN ? THEN ? ELSE full_at END, cursor = NULL, last_error = NULL, updated_at = ? WHERE calendar_id = ?').run(
          events,
          look.started,
          look.full ? 1 : 0,
          look.started,
          nowIso(),
          cal.calendar_id,
        );
      } else {
        db.prepare('UPDATE calendars SET events = ?, updated_at = ? WHERE calendar_id = ?').run(events, nowIso(), cal.calendar_id);
        saveCursor.run(JSON.stringify(look), nowIso(), cal.calendar_id);
      }
    } catch (err) {
      const msg = err instanceof GoogleError ? err.message : 'Sync failed; see the server log.';
      if (!(err instanceof GoogleError)) logCollectionError('calendar', 'sync calendar', err);
      // A failed look starts over next time (a stale page token would fail again).
      db.prepare('UPDATE calendars SET last_error = ?, cursor = NULL, updated_at = ? WHERE calendar_id = ?').run(msg.slice(0, 300), nowIso(), cal.calendar_id);
      out.failed++;
      if (err instanceof GoogleError && (err.status === 401 || err.status === 409)) throw err;
    }
  }
  return out;
}

/** The date (YYYY-MM-DD) it is at `at` in a time zone (UTC if the zone is unknown). */
function dateIn(at: Date, timeZone: string | null): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timeZone ?? 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  } catch {
    return at.toISOString().slice(0, 10);
  }
}

/** Events from now to `hours` ahead (and ones under way), for Today; all-day ones by their calendar's own day. */
export function upcomingEvents(db: DB, now = new Date(), hours = 36): { record_id: string; title: string; start_at: string; end_at: string | null; all_day: number; calendar: string }[] {
  type Row = { record_id: string; title: string; start_at: string; end_at: string | null; all_day: number; calendar: string; time_zone: string | null };
  const from = now.toISOString();
  const later = new Date(now.getTime() + hours * 3600_000);
  const base = `SELECT e.record_id, r.title, e.start_at, e.end_at, e.all_day, c.name AS calendar, c.time_zone FROM calendar_events e
       JOIN records r ON r.id = e.record_id JOIN calendars c ON c.calendar_id = e.calendar_id
       WHERE e.status <> 'cancelled' AND r.lifecycle_state = 'active'`;
  const timed = db.prepare(`${base} AND e.all_day = 0 AND e.start_at < ? AND COALESCE(e.end_at, e.start_at) >= ? ORDER BY e.start_at LIMIT 30`).all(later.toISOString(), from) as Row[];
  // All-day events: candidates by a day either side (zones differ), then each judged by its
  // calendar's own date before any limit, so expired ones can't crowd out the rest.
  const dayBefore = new Date(now.getTime() - 86400_000).toISOString().slice(0, 10);
  const dayAfter = new Date(later.getTime() + 86400_000).toISOString().slice(0, 10);
  const allDay = (db.prepare(`${base} AND e.all_day = 1 AND e.start_at <= ? AND COALESCE(e.end_at, e.start_at) >= ? ORDER BY e.start_at`).all(dayAfter, dayBefore) as Row[]).filter((e) => {
    // An all-day event runs from its start date to its (exclusive) end date in its calendar's zone.
    const today = dateIn(now, e.time_zone);
    const last = dateIn(later, e.time_zone);
    return e.start_at <= last && (e.end_at ? e.end_at > today : e.start_at >= today);
  });
  return [...allDay.slice(0, 10), ...timed]
    .slice(0, 30)
    .map((e) => ({ record_id: e.record_id, title: e.title, start_at: e.start_at, end_at: e.end_at, all_day: e.all_day, calendar: e.calendar }));
}