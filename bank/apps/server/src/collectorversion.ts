import type { DB } from './db/db.js';
import { getSetting, setSetting } from './settings.js';
import { nowIso } from './util.js';

// Whether the owner's collectors are up to date (Build 4). The Claude Code collector is built on the owner's machine
// from this repository, so a fix to it reaches no session until it is rebuilt there. Each batch says which version sent
// it: over SSH as ingest:batch's --collector-version (no flag: a build from before 1.6.25), from a paired device as its
// X-Collector-Version header (devices.collector_version). One older than the current release is pointed out.

/** The Claude Code collector's current release: collectors/claudecode/main.go's version (a test keeps them equal). */
export const COLLECTOR_VERSION = '1.6.29';

/** A version as collectors print it: digits and dots (1.6.25). */
export const VERSION_PATTERN = /^\d{1,4}(?:\.\d{1,4}){1,3}$/;

/** Collectors that send nothing for this long are no longer in use (no notice). */
const IN_USE_DAYS = 30;

/** -1, 0 or 1 as version a is older than, the same as or newer than b (numerically, part by part). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

const settingKey = (collector: string) => `collector.version.${collector}`;

/** A batch arrived over SSH from this collector, saying it is this version (null: it didn't say). */
export function noteCollectorVersion(db: DB, collector: string, version: string | null): void {
  setSetting(db, settingKey(collector), JSON.stringify({ version: version && VERSION_PATTERN.test(version) ? version : null, at: nowIso() }));
}

export interface CollectorStatus {
  /** The collector (its source name) or the paired device it runs on. */
  name: string;
  via: 'ssh' | 'device';
  /** The version it last said it was (null: one too old to say). */
  version: string | null;
  last_seen: string;
  outdated: boolean;
}

/**
 * The Claude Code collectors sending to TensorBank (over SSH, or as paired devices) in the last month, each with the
 * version it last reported and whether that is older than the current release.
 */
export function collectorStatuses(db: DB, now = Date.now()): CollectorStatus[] {
  const since = new Date(now - IN_USE_DAYS * 86_400_000).toISOString();
  const out: CollectorStatus[] = [];
  const outdated = (v: string | null) => v === null || compareVersions(v, COLLECTOR_VERSION) < 0;
  for (const row of db.prepare("SELECT key, value FROM app_settings WHERE key LIKE 'collector.version.%'").all() as { key: string; value: string }[]) {
    let v: { version: string | null; at: string };
    try {
      v = JSON.parse(row.value) as { version: string | null; at: string };
    } catch {
      continue;
    }
    if (typeof v.at !== 'string' || v.at < since) continue;
    const version = typeof v.version === 'string' && VERSION_PATTERN.test(v.version) ? v.version : null;
    out.push({ name: row.key.slice('collector.version.'.length), via: 'ssh', version, last_seen: v.at, outdated: outdated(version) });
  }
  const devices = db.prepare("SELECT name, collector_version, last_seen_at FROM devices WHERE status = 'active' AND last_seen_at >= ?").all(since) as { name: string; collector_version: string | null; last_seen_at: string }[];
  for (const d of devices) {
    const version = d.collector_version && VERSION_PATTERN.test(d.collector_version) ? d.collector_version : null;
    out.push({ name: d.name, via: 'device', version, last_seen: d.last_seen_at, outdated: outdated(version) });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Whether the last version of an SSH collector is known (used by tests and the CLI). */
export function lastCollectorVersion(db: DB, collector: string): { version: string | null; at: string } | null {
  const raw = getSetting(db, settingKey(collector));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as { version: string | null; at: string };
  } catch {
    return null;
  }
}
