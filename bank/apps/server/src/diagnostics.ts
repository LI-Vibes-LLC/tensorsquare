import { safeErrorText } from './secrets.js';

/**
 * Logs a failure a collector caught and went on from (a folder, calendar, label, file or issue it couldn't read), so
 * "see the server log" finds something there (CQ344-1). One JSON line: the source, what it was doing, a bounded,
 * credential-redacted description of the error (safeErrorText), and whether it is tried again by itself. Never the
 * item's content or a payload.
 */
export function logCollectionError(source: 'gmail' | 'drive' | 'calendar' | 'github', op: string, err: unknown, retried = true): void {
  console.error(JSON.stringify({ level: 'error', msg: 'collection error', source, op, retried, error: safeErrorText(err).slice(0, 300) }));
}
