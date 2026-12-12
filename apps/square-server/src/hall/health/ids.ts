import { randomBytes } from 'node:crypto';

/** An id for a Hall row of H2's (findings, reports, anti-jobs): a prefix, the time, then random; sorts by when it was made. */
export function hallId(prefix: 'hfd' | 'hrp' | 'haj' | 'hsg', now = Date.now()): string {
  return `${prefix}_${now.toString(36).padStart(9, '0')}${randomBytes(8).toString('hex')}`;
}
