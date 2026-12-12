import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

// Crockford base32, lowercase. IDs are time-sortable: 10 chars of ms timestamp + 16 random.
const ID_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
export const ID_PATTERN = '[0-9a-hjkmnp-tv-z]{26}';

export function newId(prefix: string): string {
  let t = Date.now();
  let ts = '';
  for (let i = 0; i < 10; i++) {
    ts = ID_ALPHABET[t % 32] + ts;
    t = Math.floor(t / 32);
  }
  let rnd = '';
  let bits = 0;
  let acc = 0;
  for (const byte of randomBytes(10)) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      rnd += ID_ALPHABET[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  return `${prefix}_${ts}${rnd}`;
}

export function sha256hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** High-entropy bearer secret. Store only its sha256. */
export function randomSecret(prefix: string, bytes = 32): string {
  return `${prefix}_${randomBytes(bytes).toString('base64url')}`;
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * A JSON body's strings without NUL characters (U+0000), read so before anything checks them (express.json reviver):
 * what is stored is what was checked, credentials and citations a NUL had split included (records.ts withoutNul).
 */
export function nulFreeJson(_key: string, value: unknown): unknown {
  return typeof value === 'string' && value.includes('\u0000') ? value.replace(/\u0000/g, '') : value;
}

/**
 * Text as a quote is compared with its source: curly quotes as straight ones, any run of whitespace as one space, ends
 * trimmed. One rule for every quote check (work results, People, commitments: CQ341-3).
 */
export function normalizeQuote(s: string): string {
  return s
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}