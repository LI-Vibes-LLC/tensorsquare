import { collectorStatuses, COLLECTOR_VERSION } from './collectorversion.js';
import type { DB } from './db/db.js';
import { duplicateCandidates } from './people.js';
import { newProjectNames } from './projects.js';
import { toolsStatus } from './toolsrev.js';

// Today's nudges (Build 4): things that work but would work better with a step only the owner can take. Each is a
// suggestion with where to take it, after the alerts (api.ts attention); none is raised for what is already alerted.

export interface Nudge {
  level: 'warn' | 'info';
  title: string;
  detail: string;
  href: string;
}

/** Work this old, with no trigger to call a worker when work arrives, suggests setting one up. */
const WAITING_HOURS = 6;

/**
 * How many People entries look like duplicates, kept per database while People hasn't changed (a merge, a dismissal, a
 * new entry or mention, an edit), and for at most ten minutes (a record deleted or rejected since changes what counts):
 * Today and Overview ask on every load, and the comparison reads every live entry (CQ336-4).
 */
const dupeCache = new WeakMap<DB, { sig: string; at: number; n: number }>();
const DUPE_CACHE_MS = 10 * 60_000;
function duplicateCount(db: DB, now: number): number {
  const sig = (
    db
      .prepare(
        "SELECT (SELECT COUNT(*) FROM entities) || ':' || COALESCE((SELECT MAX(updated_at) FROM entities), '') || ':' || (SELECT COUNT(*) FROM entity_mentions) || ':' || (SELECT COUNT(*) FROM entity_aliases) || ':' || (SELECT COUNT(*) FROM entity_not_duplicates) AS sig",
      )
      .get() as { sig: string }
  ).sig;
  const hit = dupeCache.get(db);
  if (hit && hit.sig === sig && now - hit.at < DUPE_CACHE_MS && now >= hit.at) return hit.n;
  const n = duplicateCandidates(db, 100).length;
  dupeCache.set(db, { sig, at: now, n });
  return n;
}

export function nudges(db: DB, now = Date.now()): Nudge[] {
  const out: Nudge[] = [];

  // ChatGPT connections that haven't read the tools since they changed (toolsrev.ts).
  const chatgpt = db.prepare("SELECT id, kind, name FROM principals WHERE kind = 'chatgpt' AND status = 'active' AND removed_at IS NULL").all() as { id: string; kind: string; name: string }[];
  const stale = chatgpt.filter((p) => toolsStatus(db, p).outdated);
  if (stale.length) {
    out.push({
      level: 'warn',
      title: stale.length === 1 ? `${stale[0]!.name} has an old list of TensorBank's tools` : `${stale.length} ChatGPT connections have an old list of TensorBank's tools`,
      detail: "TensorBank's tools changed after ChatGPT last read them. In ChatGPT, open Settings › Apps & Connectors › TensorBank and use Refresh.",
      href: '/connections',
    });
  }

  // Work waiting with no trigger to call a worker as it arrives: it is done only when a scheduled task runs.
  // Only triggers that fire when work waits (a handoff trigger never wakes for it: QC404-5).
  const triggers = (db.prepare("SELECT COUNT(*) AS n FROM work_triggers WHERE enabled = 1 AND fires_on = 'work'").get() as { n: number }).n;
  const openrouter = (db.prepare('SELECT enabled FROM openrouter WHERE id = 1').get() as { enabled: number } | undefined)?.enabled === 1;
  if (!triggers && !openrouter) {
    const cutoff = new Date(now - WAITING_HOURS * 3600_000).toISOString();
    const waiting = (db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE status = 'pending' AND task <> 'memory-import' AND created_at < ?").get(cutoff) as { n: number }).n;
    if (waiting) {
      out.push({
        level: 'info',
        title: `${waiting} work item${waiting === 1 ? ' has' : 's have'} waited over ${WAITING_HOURS} hours`,
        detail: 'Work is done when a worker next runs. A trigger can wake one (a T3 Code task, say) as soon as work arrives.',
        href: '/operations?tab=workers',
      });
    }
  }

  // Project names a source brought that the owner hasn't decided on.
  const names = newProjectNames(db);
  if (names.length) {
    const close = names.filter((n) => n.suggestion).length;
    out.push({
      level: 'info',
      title: names.length === 1 ? `New project name: ${names[0]!.name}` : `${names.length} new project names`,
      detail: `Keep each as a project, or make it another name for one you have${close ? ` (${close} look${close === 1 ? 's' : ''} like one already)` : ''}.`,
      href: '/projects',
    });
  }

  // People or organizations listed twice under different spellings.
  const dupes = duplicateCount(db, now);
  if (dupes) {
    out.push({
      level: 'info',
      title: `${dupes === 100 ? '100+' : dupes} possible duplicate${dupes === 1 ? '' : 's'} in People`,
      detail: 'Entries that look like the same person or organization: merge them, or say they are different.',
      href: '/people',
    });
  }

  // Collectors older than the current release.
  const old = collectorStatuses(db, now).filter((c) => c.outdated);
  if (old.length) {
    out.push({
      level: 'info',
      title: old.length === 1 ? `The ${old[0]!.name} collector is out of date` : `${old.length} collectors are out of date`,
      detail: `The current release is ${COLLECTOR_VERSION}; ${old.map((c) => `${c.name} is ${c.version ?? 'older than 1.6.25'}`).join(', ')}. Rebuild it on that computer (docs/collectors.md).`,
      href: '/sources',
    });
  }
  return out;
}
