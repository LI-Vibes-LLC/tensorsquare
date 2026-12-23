import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const id = (prefix: string) => `${prefix}_${randomBytes(9).toString('base64url')}`;
export const secret = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
export const same = (a: string, b: string) => {
  const x = Buffer.from(sha(a)), y = Buffer.from(sha(b));
  return timingSafeEqual(x, y);
};

/** The time zone of this machine. Asked the first time it is needed, and once: that question makes Node read its whole table of time zones. */
let zone = '';
export const hostZone = () => (zone ||= Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');

/** A mistake the person or agent can fix. Its message is shown as written. */
export class UserError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** Trimmed text within limits, or a UserError that names the field. */
export function str(v: unknown, field: string, max: number, opts: { optional?: boolean; multiline?: boolean } = {}): string {
  if (v === undefined || v === null || v === '') {
    if (opts.optional) return '';
    throw new UserError(`${field} is missing.`);
  }
  if (typeof v !== 'string') throw new UserError(`${field} must be text.`);
  const t = v.replace(/\r\n/g, '\n').replace(opts.multiline ? /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g : /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, opts.multiline ? '' : ' ').trim();
  if (!t && !opts.optional) throw new UserError(`${field} is empty.`);
  if (t.length > max) throw new UserError(`${field} is too long (${t.length} characters, limit ${max}).`);
  return t;
}
export function oneOf<T extends string>(v: unknown, field: string, choices: readonly T[]): T {
  if (typeof v === 'string' && (choices as readonly string[]).includes(v)) return v as T;
  throw new UserError(`${field} must be one of: ${choices.join(', ')}.`);
}
export function num(v: unknown, field: string, min: number, max: number): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max) throw new UserError(`${field} must be a number from ${min} to ${max}.`);
  return n;
}
