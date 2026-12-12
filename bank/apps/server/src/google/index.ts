import type { Config } from '../config.js';
import type { DB } from '../db/db.js';
import { audit } from '../audit.js';
import { safeErrorText } from '../secrets.js';
import { listCalendars, syncCalendar, type CalendarSyncResult } from './calendar.js';
import { connection, GoogleApi, GoogleError, grantedScopes, SCOPE_CALENDAR, SCOPE_DRIVE, SCOPE_GMAIL, setSyncResult } from './client.js';
import { syncDrive, listFolders, type DriveSyncResult } from './drive.js';
import { listLabels, syncGmail, type GmailSyncResult } from './gmail.js';
import { loadSealKey, SealError } from './seal.js';
import { claimRun } from '../sources.js';
import { squareGoogleNeedsNoClient } from '../square/google.js'; // TensorSquare fork (docs/fork-ledger.md)

// The Google connector's entry points: its status for the admin GUI, and the sync the schedule runs
// every 15 minutes (DEC-01) once Google is connected. One sync at a time.

/** How often the sync looks for parts that are due: each (Gmail, Drive, Calendar) runs on its own schedule in Sources. */
export const GOOGLE_SYNC_MS = 5 * 60_000;

export function sealKey(config: Pick<Config, 'connectorsKeyFile'>): Buffer {
  return loadSealKey(config.connectorsKeyFile);
}

let running: Promise<unknown> | null = null;
let lastResult: { gmail: GmailSyncResult | null; drive: DriveSyncResult | null; calendar: CalendarSyncResult | null; at: string } | null = null;

export function googleStatus(db: DB, config: Pick<Config, 'connectorsKeyFile' | 'googleRedirectUri'>) {
  let keyError: string | null = null;
  try {
    sealKey(config);
  } catch (err) {
    keyError = err instanceof SealError ? err.message : 'The connector key could not be read.';
  }
  const c = connection(db);
  const scopes = grantedScopes(db);
  return {
    key_error: keyError,
    redirect_uri: config.googleRedirectUri,
    client: c?.client_id ? { client_id: c.client_id } : null,
    account: c?.token_sealed ? { email: c.account_email, connected_at: c.connected_at, gmail: scopes.has(SCOPE_GMAIL), drive: scopes.has(SCOPE_DRIVE), calendar: scopes.has(SCOPE_CALENDAR) } : null,
    last_sync_at: c?.last_sync_at ?? null,
    last_error: c?.last_error ?? null,
    syncing: running !== null,
    last_result: lastResult,
    labels: listLabels(db),
    folders: listFolders(db),
    calendars: listCalendars(db),
  };
}

/** One sync of Gmail, Drive and Calendar (whichever the sign-in allows); null when not connected or already running. */
export function googleSync(db: DB, config: Pick<Config, 'connectorsKeyFile' | 'artifactsDir'>, fetchImpl: typeof fetch = fetch, opts: { force?: boolean } = {}): Promise<unknown> | null {
  if (running) return null;
  const c = connection(db);
  if (!c?.token_sealed || (!c.client_sealed && !squareGoogleNeedsNoClient())) return null; // TensorSquare fork (docs/fork-ledger.md)
  running = (async () => {
    let gmail: GmailSyncResult | null = null;
    let drive: DriveSyncResult | null = null;
    let calendar: CalendarSyncResult | null = null;
    const errors: string[] = [];
    const describe = (err: unknown) => {
      if (!(err instanceof GoogleError || err instanceof SealError)) console.error(JSON.stringify({ level: 'error', msg: 'google sync failed', error: safeErrorText(err) }));
      return err instanceof GoogleError || err instanceof SealError ? err.message : 'Google sync failed; see the server log.';
    };
    try {
      // Inside the guard: a missing connector key is a sync error like any other.
      const api = new GoogleApi(db, sealKey(config), fetchImpl);
      const scopes = grantedScopes(db);
      // Gmail and Drive each on their own: a failure in one doesn't stop the other (unless the
      // sign-in itself went: a revoked or changed sign-in stops both).
      const stop = (err: unknown) => err instanceof SealError || (err instanceof GoogleError && (err.status === 401 || err.status === 409));
      // Each part when its schedule in Sources says so (and it isn't paused or off); Sync now runs all.
      const due = (source: string) => claimRun(db, source, Date.now(), !!opts.force);
      if (scopes.has(SCOPE_GMAIL) && due('gmail')) {
        try {
          gmail = await syncGmail(db, api);
        } catch (err) {
          if (stop(err)) throw err;
          errors.push(`Gmail: ${describe(err)}`);
        }
      }
      if (scopes.has(SCOPE_DRIVE) && due('gdrive')) {
        try {
          drive = await syncDrive(db, config, api);
        } catch (err) {
          if (stop(err)) throw err;
          errors.push(`Drive: ${describe(err)}`);
        }
      }
      if (scopes.has(SCOPE_CALENDAR) && due('gcal')) {
        try {
          calendar = await syncCalendar(db, api);
        } catch (err) {
          if (stop(err)) throw err;
          errors.push(`Calendar: ${describe(err)}`);
        }
      }
      // Items that failed are retried on later syncs; until then the card and an alert say so.
      const failed = (gmail?.failed ?? 0) + (drive?.failed ?? 0) + (calendar?.failed ?? 0);
      if (failed) errors.push(`${failed} item${failed === 1 ? '' : 's'} could not be synced; they are retried on the next syncs.`);
      setSyncResult(db, errors.length ? errors.join(' ').slice(0, 300) : null);
    } catch (err) {
      const msg = describe(err);
      // A revoked sign-in has already been cleared with its own message.
      if (connection(db)?.token_sealed) setSyncResult(db, msg.slice(0, 300));
    }
    const failedAny = () => !!(gmail?.failed || drive?.failed || calendar?.failed);
    lastResult = { gmail, drive, calendar, at: new Date().toISOString() };
    const changed = (gmail?.created ?? 0) + (gmail?.updated ?? 0) + (drive?.created ?? 0) + (drive?.updated ?? 0) + (calendar?.created ?? 0) + (calendar?.updated ?? 0) + (calendar?.cancelled ?? 0);
    if (changed || failedAny()) audit(db, { actor: 'system', action: 'google.sync', outcome: failedAny() ? 'error' : 'ok', detail: { gmail, drive, calendar } });
  })()
    .catch((err: unknown) => console.error(JSON.stringify({ level: 'error', msg: 'google sync failed', error: safeErrorText(err) })))
    .finally(() => {
      running = null;
    });
  return running;
}
