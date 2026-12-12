import { findSecrets as fullFind, redactSecrets as fullRedact } from './detector/secrets.js';

/** A parsed JSON value with every credential in it redacted, by key as well as by value (the full detector's). */
export { redactJsonValue } from './detector/secrets.js';
/** A title and a text together (QC57-4): a credential split between them is found, and redacted in both. */
export { findSecretsAcross, redactTitleAndBody } from './detector/secrets.js';

// Credential detection for mediation (auto-redact, and the hold that pass-through falls back to).
// The high-precision patterns are TensorBank's (apps/server/src/secrets.ts), with the Square's own markers. Since B17
// the Bank fork's full detector runs after them (./detector, an exact copy of bank/apps/server/src's, checked by
// test/detector.test.ts): assignments in every quoting style, URL passwords, cookies, credentials split by markup. What
// only it finds, and a looser assignment match, is "uncertain", so the message is held rather than trusted to a
// redaction.

const PATTERNS: [string, RegExp][] = [
  ['private key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g],
  ['API key', /\bsk-(?:proj-|ant-|svcacct-)?[A-Za-z0-9_-]{20,}/g],
  ['AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['GitHub token', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{40,}/g],
  ['Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/g],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['Stripe key', /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}/g],
  ['web token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
  ['TensorBank credential', /\btb(?:at|rt|ac|cs|dv|s)_[A-Za-z0-9_-]{20,}/g],
  // Standard Webhooks signing secrets (the full detector's QC387-1 pattern; QC-b2-1: the span finder lacked it).
  ['webhook signing secret', /\bwhsec_[A-Za-z0-9+/]{32,}={0,2}/g],
  // Every credential prefix the Square issues: agent keys, sessions, CSRF tokens, service tokens, delivery credentials, the
  // Bank's callback tokens (B16, QC56-5), owner setup links (QC57-5) and reset links (S1),
  // and (B9, QC25-3) app sign-in access and refresh tokens and codes, wake secrets, and (B3) website form intake keys.
  ['TensorSquare credential', /\bts(?:ak|ses|csrf|svc|dl|sq|iv|cr|ri|se|at|rt|ac|wk|bk|su|sr|hp|i)_[A-Za-z0-9_.-]{20,}/g],
  // An owner setup link issued before its tokens were prefixed (QC57-5): the link's form.
  ['setup link', /\/setup#[A-Za-z0-9_-]{30,}/g],
];

// `password = …` style settings whose value mixes letters and digits (12+ characters).
const ASSIGNMENT = /\b(?:api[_-]?key|secret|password|passwd|token|client[_-]?secret|auth[_-]?token)\\?["']?\s*[:=]\s*\\?["']?([^\s"'`,;()\\]{12,})/gi;

function credentialLike(v: string): boolean {
  return /[A-Za-z]/.test(v) && /\d/.test(v) && !v.startsWith('[REDACTED');
}

/**
 * Where text holds a real key or token shape (the high-precision patterns above only: no assignments, no looser
 * detector), as [start, end) spans, merged. For outside text kept as typed (the site intake, B3 final-2): only these
 * spans are removed, never the words around them.
 */
export function tokenSpans(text: string): [number, number][] {
  const spans: [number, number][] = [];
  for (const [, re] of PATTERNS) for (const m of text.matchAll(re)) spans.push([m.index, m.index + m[0].length]);
  spans.sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
    else out.push([s[0], s[1]]);
  }
  return out;
}

/** The kinds of credential found (one entry per occurrence). Never the values. */
export function findSecrets(text: string): string[] {
  const out: string[] = [];
  for (const [kind, re] of PATTERNS) {
    for (const _ of text.matchAll(re)) out.push(kind);
  }
  for (const m of text.matchAll(ASSIGNMENT)) if (credentialLike(m[1]!)) out.push('password or secret');
  // What the full detector finds besides (B17): counted, never described by its value.
  if (out.length === 0) for (const _ of fullFind(text)) out.push('credential');
  return out;
}

export interface Redaction {
  body: string;
  count: number;
  /** True when a looser rule matched: the redaction may have missed part of the credential, or a second one. */
  uncertain: boolean;
}

/**
 * The full detector's markers for the high-precision kinds, as the Square writes them (PATTERNS' kinds). Every kind here
 * is in PATTERNS too (QC-b2-1: the span finder uses only PATTERNS); `highPrecisionKinds` lets a test hold them together.
 */
export const highPrecisionKinds = () => ({ patterns: PATTERNS.map(([k]) => k), detector: Object.values(KIND_OF_SLUG) });
const KIND_OF_SLUG: Record<string, string> = {
  'private-key': 'private key',
  'api-key': 'API key',
  'aws-key': 'AWS access key',
  'github-token': 'GitHub token',
  'slack-token': 'Slack token',
  'google-key': 'Google API key',
  'stripe-key': 'Stripe key',
  jwt: 'web token',
  'tensorbank-credential': 'TensorBank credential',
  'tensorsquare-credential': 'TensorSquare credential',
  // TensorBank 0.7: Standard Webhooks signing secrets (MCP Events subscriptions, Standard-signed triggers).
  'webhook-secret': 'webhook signing secret',
};

/**
 * Redacts every credential found. The full detector (B17) runs first, on the original text (QC54-2: run after the
 * Square's own patterns, a credential split by markup could keep its tail past a narrower match): its markers for the
 * high-precision kinds become the Square's own, and anything else it found (an assignment, a cookie, a URL password)
 * makes the redaction uncertain, so the message is held. Then the Square's own patterns over what is left.
 */
export function redactSecrets(text: string): Redaction {
  const full = fullRedact(text);
  let uncertain = false;
  let body = text;
  let count = 0;
  if (full.count > 0) {
    count = full.count;
    body = full.text.replace(/\[REDACTED:([a-z0-9-]{1,40})\]/g, (whole, slug: string) => {
      const kind = KIND_OF_SLUG[slug];
      if (kind) return `[REDACTED: ${kind}]`;
      uncertain = true;
      return whole;
    });
  }
  for (const [kind, re] of PATTERNS) {
    body = body.replace(re, () => {
      count++;
      return `[REDACTED: ${kind}]`;
    });
  }
  body = body.replace(ASSIGNMENT, (whole, value: string) => {
    if (!credentialLike(value)) return whole;
    count++;
    uncertain = true;
    return whole.slice(0, whole.length - value.length) + '[REDACTED: password or secret]';
  });
  // An unterminated private key block runs to the end: whatever followed it went too, so a person should look.
  if (/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(text) && !/-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(text)) uncertain = true;
  return { body, count, uncertain };
}
