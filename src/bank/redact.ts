// Secrets are removed before anything is stored, indexed, searched or returned.
// Carried over in spirit from TensorBank Classic (apps/server/src/secrets.ts): the same well-known key shapes,
// secret-named assignments that look like credentials, passwords inside URLs, and cookie and auth headers.
// It is a net, not a proof: an unusual secret in plain prose can still get through.

export const KEYS: [string, RegExp][] = [
  ['private-key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g],
  ['api-key', /\bsk-(?:proj-|ant-(?:api\d\d-)?|svcacct-|or-v1-)?[A-Za-z0-9_-]{20,}/g],
  ['aws-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['github-token', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}/g],
  ['gitlab-token', /\bglpat-[A-Za-z0-9_-]{20,}/g],
  ['slack-token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/g],
  ['google-key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['stripe-key', /\b(?:sk|rk|pk)_(?:live|test)_[0-9A-Za-z]{16,}/g],
  ['npm-token', /\bnpm_[A-Za-z0-9]{36}\b/g],
  ['hf-token', /\bhf_[A-Za-z0-9]{30,}\b/g],
  ['xai-key', /\bxai-[A-Za-z0-9]{20,}/g],
  ['tailscale-key', /\btskey-[a-z]+-[A-Za-z0-9-]{10,}/g],
  ['webhook-secret', /\bwhsec_[A-Za-z0-9+/]{24,}={0,2}/g],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
  // TensorSquare and TensorBank's own tokens (connections.ts makes tsak_ and tsbk_).
  ['tensor-token', /\b(?:ts|tb)[a-z]{1,4}_[A-Za-z0-9_-]{20,}/g],
];

// Authorization headers: the scheme stays, the credential goes.
const AUTH = /\b(Authorization\s*[:=]\s*["']?(?:Bearer|Basic|Token|Bot)\s+)([A-Za-z0-9._~+/=-]{8,})/gi;
const BEARER = /\b(Bearer\s+)([A-Za-z0-9._~+/-]{16,}=*)/g;
// A whole Cookie or Set-Cookie header value, to the end of its line, when it holds name=value pairs.
const COOKIE = /\b((?:Set-)?Cookie\s*:\s*)([^\r\n]*=[^\r\n]*)/gi;
// postgres://user:password@host: the password goes, user and host stay.
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]{1,30}:\/\/[^\s:/?#@"'<>]{1,256}:)([^\s/?#@"'<>]{1,512})@/gi;
// password = "...", API_KEY: ..., "client_secret": "..." (the name may end a longer one: DB_PASSWORD).
const ASSIGN = /([A-Za-z0-9_.-]*(?:api[_-]?key|secret|password|passwd|pwd|token|access[_-]?key|private[_-]?key|credential)s?\\?["']?\s*(?:=|:)\s*)(\\?["'`]?)([^\s"'`,;()\\]{4,})/gi;
// "the password is hunter2hunter" in prose.
const PROSE = /\b((?:password|passphrase|passcode|api key|secret key|token)\s+(?:is|was|=)\s+["']?)([^\s"']{6,})/gi;

const PLACEHOLDER = /^(?:\$|\{\{|<|%|\[REDACTED|process\.env|env\.|os\.environ|x{4,}|\*{3,}|\.\.\.|your[_-]|changeme$|example|placeholder|null$|undefined$|none$|true$|false$|string$|number$)/i;

function credentialLike(v: string, quoted: boolean): boolean {
  if (PLACEHOLDER.test(v)) return false;
  if (quoted) return v.length >= 6;
  // Unquoted code such as `token: string` or `password = await ask()` survives: a credential mixes letters with digits or symbols.
  return v.length >= 8 && /[A-Za-z]/.test(v) && /[0-9!@#$%^&*+=/_-]/.test(v);
}

/** Text with secrets replaced by [REDACTED:kind], and how many were replaced. */
export function redact(input: string): { text: string; count: number } {
  let count = 0;
  let text = input;
  for (const [kind, re] of KEYS) {
    text = text.replace(re, () => {
      count++;
      return `[REDACTED:${kind}]`;
    });
  }
  const keep = (kind: string) => (_m: string, head: string, v: string) => {
    if (v.startsWith('[REDACTED') || PLACEHOLDER.test(v)) return head + v;
    count++;
    return `${head}[REDACTED:${kind}]`;
  };
  text = text.replace(AUTH, keep('auth-header'));
  text = text.replace(BEARER, keep('bearer-token'));
  text = text.replace(COOKIE, keep('cookie'));
  text = text.replace(URL_PASSWORD, (_m, head: string, v: string) => (v.startsWith('$') || v.startsWith('[REDACTED') ? `${head}${v}@` : (count++, `${head}[REDACTED:password]@`)));
  text = text.replace(ASSIGN, (m, head: string, q: string, v: string) => {
    if (!credentialLike(v, q !== '')) return m;
    count++;
    return `${head}${q}[REDACTED:secret]`;
  });
  text = text.replace(PROSE, (m, head: string, v: string) => {
    if (PLACEHOLDER.test(v) || !(v.length >= 10 || /[0-9!@#$%^&*]/.test(v))) return m;
    count++;
    return `${head}[REDACTED:secret]`;
  });
  return { text, count };
}
