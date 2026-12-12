import { decodeEntities } from './html-entities.js';
import { mergeSpans, secretAssignmentSpans } from './secretscan.js';
import { memoized } from './textmemo.js';
// Credential detection and redaction, shared by every path that stores or echoes app input:
// memory saves, AI work submissions, collector ingestion and audit entries. The collector applies
// the same rules on the PC (collectors/claudecode/redact.go); keep the two in step.

// High-precision credential patterns. Names describe the kind, never the value.
const PATTERNS: [string, RegExp][] = [
  ['a private key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/],
  ['an API key (sk-...)', /\bsk-(?:proj-|ant-|svcacct-)?[A-Za-z0-9_-]{20,}/],
  ['an AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['a GitHub token', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{40,}/],
  ['a Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ['a Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['a Stripe key', /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}/],
  ['a web token (JWT)', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['a TensorBank credential', /\btb(?:at|rt|ac|cs|dv|s)_[A-Za-z0-9_-]{20,}/],
  // Standard Webhooks signing secrets (MCP Events subscriptions, Standard-signed work triggers: QC387-1).
  ['a webhook signing secret', /\bwhsec_[A-Za-z0-9+/]{32,}={0,2}/],
  ['a TensorSquare credential', /\bts(?:ak|ses|csrf|svc|dl|sq|iv|cr|ri|se|at|rt|ac|wk|bk|su|sr|hp|i)_[A-Za-z0-9_.-]{20,}/], // TensorSquare fork (docs/fork-ledger.md)
];

const SLUGS = ['private-key', 'api-key', 'aws-key', 'github-token', 'slack-token', 'google-key', 'stripe-key', 'jwt', 'tensorbank-credential', 'webhook-secret'];
SLUGS.push('tensorsquare-credential'); // TensorSquare fork (docs/fork-ledger.md): the slug for the pattern above (QC54-2)

// `password = ...` style assignments whose value looks like a credential (12+ characters mixing
// letters and digits), so code such as `token: string` or `password = await ask()` survives.
// Quotes may be JSON-escaped (\"), as in tool inputs copied from a transcript. The name may end a
// longer one (DATABASE_PASSWORD=…, GOOGLE_CLIENT_SECRET=…). The value is matched once (no lookaheads, which rescanned the rest of a long run at every
// candidate) and checked for a digit and a letter afterwards (assignmentValue), as the collector does.
const ASSIGNMENT = /((?:api[_-]?key|secret|password|passwd|token|client[_-]?secret|auth[_-]?token)\\?["']?\s*(?:&&=|\|\|=|\?\?=|[?:!+.|]?=|:)\s*\\?["']?)([^\s"'`,;()\\]{12,})/gi;

// A quoted literal assigned to a secret-named setting (DB_PASSWORD='Lemon42!', password: "correcthorsebattery",
// $cfg.Password = @'…'@, const apiKey = `…`) is taken whatever its length or mix, in any quoting style and at any depth
// of JSON encoding: secretscan.ts (secretAssignmentSpans). Variables, placeholders and markers are left (quotedValue).

// AWS credential settings (AWS_SECRET_ACCESS_KEY=…, aws_session_token = … in ~/.aws/credentials,
// secretAccessKey: "…"), inside longer names too (no word boundary: MY_AWS_SESSION_TOKEN).
const AWS_ASSIGNMENT = /((?:secret[_-]?access[_-]?key|session[_-]?token|security[_-]?token)\\?["']?\s*[:=]\s*\\?["']?)([^\s"'`,;()\\]{8,})/gi;

/** An AWS setting's value is a credential if it is key-like (16+ base64 characters) or mixes letters and digits. */
function awsValue(v: string): boolean {
  if (v.startsWith('[REDACTED:') || v.startsWith('$')) return false;
  return (v.length >= 16 && /^[A-Za-z0-9/+=]+$/.test(v)) || assignmentValue(v);
}
// A password in a URL's user info (postgresql://user:password@host, https://user:p%40ss@host): the
// password goes, the scheme, user and host stay. Lengths are bounded; a shell variable is left.
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]{1,30}:\/\/[^\s:/?#@"'<>[\]]{0,256}:)([^\s/?#@"'<>]{1,512})@/gi;
// Left alone: only a whole environment variable ($DB_PASS, ${db_pass}) or a whole redaction marker;
// $tr0ngPass123 is a password that happens to start with $.
const urlPassword = (v: string) => !/^(?:\$(?:\{\w+\}|[A-Z_][A-Z0-9_]*)|\[REDACTED:[\w-]+\]|%5[Bb]REDACTED(?::|%3[Aa])[\w-]+%5[Dd])$/.test(v);
// Cookies: a Cookie or Set-Cookie header carries session credentials, as does curl's -b / --cookie
// argument. The whole value goes: for a header inside a quoted argument (curl -H "Cookie: …", also
// JSON-escaped), up to that quote; otherwise to the end of the line (a raw header's value may hold
// quotes: sid="…"). curl's argument goes to its closing quote when quoted, else to the next space.
// Only values with name=value pairs count ("cookie: chocolate chip" is prose). One forward scan.
// A Cookie or Set-Cookie header (any case); or curl's option, matched case-sensitively as curl parses it:
// --cookie, then a gap or =; or -b, alone or ending a cluster of curl's argument-less short options
// (-sSb, -sSpb, -ab), then a gap or its value attached (-bsid=…, -sSb"sid=…"). Options taking an argument
// can't come before b (-obar=1 is an output file; -Dbar=1 no curl option).
const COOKIE_START = /\b(?:[Ss][Ee][Tt]-)?[Cc][Oo][Oo][Kk][Ii][Ee]\s*:|(?:^|\s)(?:--cookie(?:(?:[ \t]|[\\`^]\r?\n)+|=)|-[0-9#:aBfgGhiIjJklLMnNOpqRsSvVZ]*b(?:[ \t]|[\\`^]\r?\n)*)/g;

/** The quote (with the backslashes escaping it) an argument opened with just before `at`, if any. */
function openingQuote(text: string, at: number): string | null {
  let i = at - 1;
  if (text[i] !== '"' && text[i] !== "'") return null;
  let j = i;
  while (j > 0 && text[j - 1] === '\\') j--;
  return text.slice(j, i + 1);
}

/**
 * How far a cookie value may run: at least this many characters, and always to the end of its
 * (continued) line, so a value is never cut short with its tail left in place.
 */
const COOKIE_MAX = 8192;

/** Where quote q (exactly that escaped) next closes, from i; -1 if not within the cap. */
function closingQuote(text: string, i: number, q: string, cap: number): number {
  for (let j = i; j < text.length && j < cap; j++) {
    // Inside PowerShell double quotes, ` escapes the next character (`" doesn't close them), at any
    // JSON-escaping depth too (`\" inside a JSON string).
    if (q.endsWith('"') && text[j] === '`') {
      j++;
      while (j < cap && text[j] === '\\') j++;
      continue;
    }
    if (text[j] !== q[q.length - 1]) continue;
    let k = 0;
    while (j - k - 1 >= i && text[j - k - 1] === '\\') k++;
    if (k === q.length - 1) return j - k;
  }
  return -1;
}

/** Spaces, tabs and line continuations (\, ` or ^ before a break) from i: what separates -b from its argument. */
function skipGap(text: string, i: number): number {
  for (;;) {
    if (text[i] === ' ' || text[i] === '\t') i++;
    else if (continuationAt(text, i)) i += continuationAt(text, i);
    else return i;
  }
}

/**
 * Where the shell word starting at i ends: at unquoted whitespace or a line break, taking in quoted
 * pieces (also JSON-escaped, \"…\"), escaped characters and line continuations (with the indentation
 * after them: PowerShell's ` and cmd's ^ too). Bounded by cap.
 */
function shellWordEnd(text: string, i: number, cap: number): number {
  let j = i;
  while (j < cap) {
    const ch = text[j]!;
    if (continuationAt(text, j)) {
      j = skipGap(text, j);
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') return j;
    // PowerShell's ` and cmd's ^ escape the next character (an escaped space doesn't end the word).
    if ((ch === '`' || ch === '^') && j + 1 < cap) {
      j += 2;
      continue;
    }
    let k = j;
    while (k < cap && text[k] === '\\') k++;
    if (k < cap && (text[k] === '"' || text[k] === "'")) {
      const q = text.slice(j, k + 1);
      const close = closingQuote(text, k + 1, q, cap);
      if (close < 0) return cap;
      j = close + q.length;
    } else if (k > j) j = k + 1; // escaped characters
    else j++;
  }
  return cap;
}

/** The end of the line at i, continued lines included (\, ` or ^ before the break). */
function logicalLineEnd(text: string, i: number): number {
  for (let j = i; j < text.length; j++) {
    if (continuationAt(text, j)) {
      j += continuationAt(text, j) - 1;
      continue;
    }
    if (text[j] === '\r' || text[j] === '\n') return j;
  }
  return text.length;
}

/** A cookie value that is only a redaction marker or a single shell variable, quotes and spaces aside. */
const COOKIE_PLACEHOLDER = /^[\s\\"']*(?:\[REDACTED:[\w-]+\]|\$(?:\{\w+\}|\w+))[\s\\"']*$/;

function redactCookies(text: string): { text: string; count: number } {
  let out = '';
  let at = 0;
  let count = 0;
  // The scan runs forward, so the end of the current logical line is found once per line.
  let lineEnd = -1;
  const capAt = (i: number) => Math.max(Math.min(text.length, i + COOKIE_MAX), i < lineEnd ? lineEnd : (lineEnd = logicalLineEnd(text, i)));
  COOKIE_START.lastIndex = 0;
  for (let m = COOKIE_START.exec(text); m; m = COOKIE_START.exec(text)) {
    const header = /cookie\s*:$/i.test(m[0]);
    let i = skipGap(text, m.index + m[0].length);
    let end: number;
    if (header) {
      const q = openingQuote(text, m.index);
      if (q) {
        // Inside a quoted argument (curl -H "Cookie: …"): to its closing quote, and on through any
        // piece joined to it ("Cookie: a=1; ""sid=…"), all one argument to the shell. Unclosed: to
        // the cap (the end of the line at least).
        const cap = capAt(i);
        const close = closingQuote(text, i, q, cap);
        if (close < 0) end = cap;
        else {
          const word = shellWordEnd(text, close + q.length, capAt(close + q.length));
          end = word === close + q.length ? close : word;
        }
      } else end = logicalLineEnd(text, i); // a raw header: the rest of the (continued) line
    } else end = shellWordEnd(text, i, capAt(i)); // curl -b / --cookie: the whole argument
    COOKIE_START.lastIndex = Math.max(COOKIE_START.lastIndex, end);
    const value = text.slice(i, end);
    // Left alone: no name=value pair, or nothing but a redaction marker or one variable ($COOKIE).
    if (!value.includes('=') || COOKIE_PLACEHOLDER.test(value)) continue;
    out += `${text.slice(at, i)}[REDACTED:cookie]`;
    at = end;
    count++;
  }
  COOKIE_START.lastIndex = 0;
  return count ? { text: out + text.slice(at), count } : { text, count: 0 };
}
// curl's -u / --user and -U / --proxy-user take user:password: the password goes, the user stays. Only
// on a line that runs curl (docker -u 1000:1000 is a user and group), with the same option forms as
// curl's -b (attached, spaced, ending a cluster of argument-less options), and nothing after a single
// variable ($PASS) or a marker.
const CURL_USER = /(?:^|\s)(?:--user|--proxy-user)(?:(?:[ \t]|[\\`^]\r?\n)+|=)|(?:^|\s)-[0-9#:aBfgGhiIjJklLMnNOpqRsSvVZ]*[uU](?:[ \t]|[\\`^]\r?\n)*/g;
// The executable name in any case (Windows runs CURL.EXE and Curl.exe); options stay case-sensitive.
const CURL_LINE = /\r\n|[\r\n]|\b[Cc][Uu][Rr][Ll](?:\.[Ee][Xx][Ee])?\b/g;

function redactCurlUser(text: string): { text: string; count: number } {
  if (!/curl/i.test(text)) return { text, count: 0 };
  let out = '';
  let at = 0;
  let count = 0;
  // Whether curl has appeared on the current logical line by a position: the line breaks and curls are
  // found in one pass, then walked with the matches (each once: linear). A break right after a
  // continuation (\, ` or ^) doesn't start a new line.
  const marks: { at: number; curl: boolean }[] = [];
  CURL_LINE.lastIndex = 0;
  for (let m = CURL_LINE.exec(text); m; m = CURL_LINE.exec(text)) {
    const curl = m[0][0] === 'c' || m[0][0] === 'C';
    if (!curl && '\\`^'.includes(text[m.index - 1] ?? '')) continue; // a continued line
    marks.push({ at: m.index, curl });
  }
  CURL_LINE.lastIndex = 0;
  let mi = 0;
  let curlOnLine = false;
  const curlBefore = (pos: number) => {
    for (; mi < marks.length && marks[mi]!.at < pos; mi++) curlOnLine = marks[mi]!.curl;
    return curlOnLine;
  };
  let lineEnd = -1;
  const capAt = (i: number) => Math.max(Math.min(text.length, i + COOKIE_MAX), i < lineEnd ? lineEnd : (lineEnd = logicalLineEnd(text, i)));
  CURL_USER.lastIndex = 0;
  for (let m = CURL_USER.exec(text); m; m = CURL_USER.exec(text)) {
    // At the option itself (the match may begin with the line break before it).
    if (!curlBefore(m.index + m[0].indexOf('-'))) continue;
    const i = skipGap(text, m.index + m[0].length);
    const end = shellWordEnd(text, i, capAt(i));
    CURL_USER.lastIndex = Math.max(CURL_USER.lastIndex, end);
    const value = text.slice(i, end);
    const lead = /^\\*["']?/.exec(value)![0].length;
    const colon = value.indexOf(':', lead);
    if (colon < 0) continue; // no password given: curl asks for it
    // A closing quote and the backslashes escaping it, scanned back from the end (a regex anchored at the
    // end would retry from every backslash of a long run).
    let tail = 0;
    const last = value[value.length - 1];
    if (value.length > colon + 1 && (last === '"' || last === "'")) {
      tail = 1;
      while (value.length - tail - 1 > colon && value[value.length - tail - 1] === '\\') tail++;
    }
    const pass = value.slice(colon + 1, value.length - tail);
    if (!pass || pass.startsWith('[REDACTED') || /^\$(?:\{\w+\}|[A-Za-z_]\w*)$/.test(pass)) continue;
    out += `${text.slice(at, i + colon + 1)}[REDACTED:password]`;
    at = i + colon + 1 + pass.length;
    count++;
  }
  CURL_USER.lastIndex = 0;
  return count ? { text: out + text.slice(at), count } : { text, count: 0 };
}
// curl's --oauth2-bearer takes an access token: the whole argument goes (any token, opaque or not).
const BEARER_ARG = /(?:^|\s)--oauth2-bearer(?:(?:[ \t]|[\\`^]\r?\n)+|=)/g;

function redactBearerArg(text: string): { text: string; count: number } {
  if (!text.includes('--oauth2-bearer')) return { text, count: 0 };
  let out = '';
  let at = 0;
  let count = 0;
  let lineEnd = -1;
  const capAt = (i: number) => Math.max(Math.min(text.length, i + COOKIE_MAX), i < lineEnd ? lineEnd : (lineEnd = logicalLineEnd(text, i)));
  BEARER_ARG.lastIndex = 0;
  for (let m = BEARER_ARG.exec(text); m; m = BEARER_ARG.exec(text)) {
    const i = skipGap(text, m.index + m[0].length);
    const end = shellWordEnd(text, i, capAt(i));
    BEARER_ARG.lastIndex = Math.max(BEARER_ARG.lastIndex, end);
    // The token inside any quotes (and the backslashes escaping them).
    let s = i;
    while (s < end && (text[s] === '\\' || text[s] === '"' || text[s] === "'")) s++;
    let e = end;
    while (e > s && (text[e - 1] === '\\' || text[e - 1] === '"' || text[e - 1] === "'")) e--;
    const token = text.slice(s, e);
    if (!token || token.startsWith('[REDACTED') || /^\$(?:\{\w+\}|[A-Za-z_]\w*)$/.test(token)) continue;
    out += `${text.slice(at, s)}[REDACTED:authorization]`;
    at = e;
    count++;
  }
  BEARER_ARG.lastIndex = 0;
  return count ? { text: out + text.slice(at), count } : { text, count: 0 };
}
/** Whether an assignment's value looks like a credential: letters and digits mixed. */
function assignmentValue(v: string): boolean {
  return /\d/.test(v) && /[A-Za-z]/.test(v);
}

// HTTP credentials in request headers, raw or inside a command (curl -H "Authorization: Basic …",
// a JSON-escaped -H \"Authorization: Bearer …\"): group 2 is the header's value up to the end of
// the line or a quote, and authCredential decides what in it is a credential. A shell line
// continuation (\, PowerShell ` or cmd ^ before a line break) is a gap inside the value, not its
// end: curl -H "Authorization: Bearer \⏎ token" still sends the token. Mirrored in the collector
// (redact.go).
const CONT = '[\\\\`^]\\r?\\n';
const GAP = `(?:[ \\t]|${CONT})`;
const SPACE = `(?:\\s|${CONT})`;
const OPEN_QUOTE = `(?:\\\\*["']${GAP}*)?`;
const AUTH_HEADER = new RegExp(`\\b((?:proxy-)?authorization\\s*:${GAP}*${OPEN_QUOTE})((?:${CONT}|[^\\r\\n"'\`\\\\])*)`, 'gi');
const HEADER_START = /\b(?:proxy-)?authorization\s*:/gi;

/** The length of a shell line continuation at j (\, ` or ^ before LF or CRLF), or 0. */
function continuationAt(s: string, j: number): number {
  if (s[j] !== '\\' && s[j] !== '`' && s[j] !== '^') return 0;
  if (s[j + 1] === '\n') return 2;
  return s[j + 1] === '\r' && s[j + 2] === '\n' ? 3 : 0;
}

/**
 * Authorization headers whose value a shell line continuation breaks (Bearer abc\⏎def, Bea\⏎rer …,
 * "Bearer "\⏎"token", Dig\⏎est username=…): the shell joins the pieces, so a scheme or credential
 * can be split anywhere. Everything after the colon goes, through the end of the continued line
 * (fail closed). A value ends at a line break or at a quote followed by a space or the line's end
 * (curl -H "Authorization: Bearer $TOKEN" \⏎ is not split); a quote followed by anything else
 * joins the next piece ("Bearer ""token", on one line too) and counts as a split. One forward
 * scan (each character is passed a bounded number of times). Applied before the other header patterns. Mirrored in the collector (redact.go).
 */
function redactSplitHeaders(text: string): { text: string; count: number } {
  const n = text.length;
  let out = '';
  let at = 0;
  let count = 0;
  HEADER_START.lastIndex = 0;
  for (let m = HEADER_START.exec(text); m; m = HEADER_START.exec(text)) {
    let i = m.index + m[0].length;
    while (i < n && (text[i] === ' ' || text[i] === '\t')) i++;
    let q = i;
    while (q < n && text[q] === '\\') q++;
    if (text[q] === '"' || text[q] === "'") i = q + 1; // an opening quote, escaped or not, stays
    let j = i;
    let split = false;
    for (; j < n; j++) {
      if (continuationAt(text, j)) {
        split = true;
        break;
      }
      const ch = text[j];
      if (ch === '\r' || ch === '\n') break;
      // A shell-escaped space or tab (bash Authorization:\ Bearer\ token, PowerShell ` , cmd ^) joins
      // words into one argument too.
      if ((ch === '\\' || ch === '`' || ch === '^') && (text[j + 1] === ' ' || text[j + 1] === '\t')) {
        split = true;
        break;
      }
      if (ch === '"' || ch === "'") {
        if (j + 1 === n || ' \t\r\n'.includes(text[j + 1]!)) break; // the value's end
        split = true; // a quote joined to more text: pieces the shell concatenates ("Bearer ""token")
        break;
      }
    }
    if (!split) {
      HEADER_START.lastIndex = Math.max(HEADER_START.lastIndex, j);
      continue;
    }
    let k = j;
    while (k < n) {
      const c = continuationAt(text, k);
      if (c) k += c;
      else if (text[k] === '\r' || text[k] === '\n') break;
      else k++;
    }
    out += `${text.slice(at, i)}[REDACTED:authorization]`;
    at = k;
    count++;
    HEADER_START.lastIndex = k;
  }
  HEADER_START.lastIndex = 0;
  return count ? { text: out + text.slice(at), count } : { text, count: 0 };
}const GAP_RUN = new RegExp(`${GAP}+`);
const LEAD = new RegExp(`^\\S+?${GAP}+`);
/** Schemes whose credential is the one value that follows them. */
const AUTH_SCHEMES = new Set(['basic', 'bearer', 'token', 'digest', 'negotiate', 'ntlm', 'apikey', 'api-key', 'apitoken', 'api-token', 'ssws', 'hoba', 'mutual', 'vapid', 'dpop', 'gnap', 'mac', 'privatetoken', 'scram-sha-1', 'scram-sha-256', 'aws4-hmac-sha256']);
const MARKER_START = '[REDACTED:';
/** Whether a word after an unknown scheme looks like a credential rather than prose. */
const credentialLike = (t: string) => t.length >= 16 || (t.length >= 6 && /[\d+/=_.~-]/.test(t));

/** s without the spaces, tabs and line continuations it ends with (by hand: a regex is quadratic here). */
function trimGap(s: string): string {
  let end = s.length;
  for (;;) {
    if (end > 0 && (s[end - 1] === ' ' || s[end - 1] === '\t')) end--;
    else if (end > 0 && s[end - 1] === '\n') {
      const k = end >= 2 && s[end - 2] === '\r' ? 2 : 1;
      if (end - k > 0 && '\\`^'.includes(s[end - k - 1]!)) end -= k + 1;
      else break;
    } else break;
  }
  return s.slice(0, end);
}

/**
 * An Authorization header's value with its credential replaced, or null if it holds none (empty, a
 * shell variable such as $TOKEN, already a marker, or a scheme alone). After a known scheme the
 * next value goes, however short (Basic YTp4 is a:x). Otherwise a single value goes whole, and so
 * does the rest of the header when its second word looks like a credential (SSWS 00Ab…, ApiToken
 * …); "authorization: ask Tom" is prose.
 */
function authCredential(value: string): string | null {
  const v = trimGap(value);
  const tail = value.slice(v.length);
  const mark = '[REDACTED:authorization]';
  if (!v || v.startsWith('$') || v.startsWith(MARKER_START)) return null;
  const words = v.split(GAP_RUN);
  if (AUTH_SCHEMES.has(words[0]!.toLowerCase())) {
    const lead = LEAD.exec(v);
    if (!lead) return null; // the scheme alone
    const rest = v.slice(lead[0].length);
    const cred = /^[^\s,;\\]+/.exec(rest)?.[0];
    if (!cred || cred.startsWith('$') || cred.startsWith(MARKER_START)) return null;
    return `${lead[0]}${mark}${rest.slice(cred.length)}${tail}`;
  }
  if (words.length === 1) return `${mark}${tail}`;
  if (words[1]!.startsWith(MARKER_START) || words[1]!.startsWith('$')) return null;
  return credentialLike(words[1]!) ? `${mark}${tail}` : null;
}
// A scheme with parameters (Digest username="…", nonce="…", response="…"; AWS4-HMAC-SHA256
// Credential=…, Signature=…): every parameter is credential material, quoted and comma-separated,
// so the rest of the line goes (fail closed), continued lines included. Parameter names are HTTP
// tokens (username*=UTF-8''… included); Digest goes whatever follows it. Applied before AUTH_HEADER.
const AUTH_PARAMS = new RegExp(`\\b((?:proxy-)?authorization\\s*:${SPACE}*${OPEN_QUOTE}[a-z][\\w-]*${SPACE}+)([a-z][\\w!#$%&'*+.^|~-]*\\s*=(?:${CONT}|[^\\r\\n])*)`, 'gi');
const AUTH_DIGEST = new RegExp(`\\b((?:proxy-)?authorization\\s*:${SPACE}*${OPEN_QUOTE}digest${SPACE}+)((?!\\[REDACTED:)(?:${CONT}|[^\\r\\n])+)`, 'gi');
/** Exactly one redaction marker, as these redactors write them. */
const REDACTION_MARKER_RE = /^\[REDACTED:[a-z0-9-]{1,40}\]$/;

/** Field names whose values are credentials whatever they look like ({"password": "..."}). */
const SECRET_NAMES =
  'password|passwd|pass|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|api[_-]?key|apikey|(?:proxy[_-]?)?authorization|private[_-]?key|credentials?|cookie|set[_-]?cookie|(?:aws[_-]?)?secret[_-]?access[_-]?key|(?:aws[_-]?)?session[_-]?token|(?:aws[_-]?)?security[_-]?token';
// A credential setting ends the name, whatever comes before it (DATABASE_PASSWORD, GOOGLE_CLIENT_SECRET,
// dbPassword, MY_AWS_SECRET_ACCESS_KEY), as in ASSIGNMENT and AWS_ASSIGNMENT.
const SECRET_SUFFIXES = 'secret[_-]?access[_-]?key|session[_-]?token|security[_-]?token|password|passwd|secret|token|api[_-]?key|apikey|private[_-]?key|cookie';
export const SECRET_KEY_RE = new RegExp(`^(?:${SECRET_NAMES})$|(?:${SECRET_SUFFIXES})$`, 'i');

// A quoted secret-named field inside text: JSON or a dict printed in a tool result or message
// ({"password": "hunter2"}, {'token': 123456}), also JSON-escaped once or more inside another
// string ({\"password\":\"hunter2\"}). Every quoted field name is found by this pattern (group 1:
// the backslashes before its quotes, group 2: the quote, group 3: the name as written, which may hold
// dots, colons and spaces: spring.datasource.password, "Database Password"), decoded
// (JSON escapes such as w included: {"password": ...} is a password) and then checked
// against SECRET_KEY_RE; the value is scanned by secretFieldValues.
// Names may be fully \u-escaped at every supported depth (up to 68 characters per letter at 63
// backslashes: 4,500 holds a 64-letter name), so the raw bound is generous; the decoded name must still be exactly a secret name. Whitespace around the
// colon may be real or escaped (\n, \t, \r inside JSON that sits in a string).
const FIELD_KEY = /(\\{0,63})(["'])([\w\\.: -]{1,4500}?)\1\2(?:\s|\\+[nrt])*:(?:\s|\\+[nrt])*/g;

/** Whether n backslashes before a quote is a JSON-escaping level: 0, 1, 3, 7, 15, 31 or 63 (2^d - 1). */
function escapeLevel(n: number): boolean {
  return n <= 63 && ((n + 1) & n) === 0;
}

/** A field name as written in (possibly escaped) JSON text, decoded: w -> w, \\x -> x. */
function decodeFieldName(raw: string): string {
  return raw.replace(/\\+u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16))).replace(/\\+(.)/g, '$1');
}
/** A value's opening delimiter: its own backslashes and quote, independent of the key's ({"password": 'x'}). */
const VALUE_OPEN = /(\\{0,63})(["'])/y;
/** A whole number value, matched in place (sticky) so its end is checked against the real text. */
const FIELD_NUMBER = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\w.])/y;

interface FieldValue {
  /** The span to replace: a string's contents (between its delimiters), a number, or (fail closed) a whole value and what follows. */
  start: number;
  end: number;
  /**
   * Written before and after the marker so the text stays well formed: a number or a failed value
   * becomes a string quoted like its key ("[REDACTED:field]", which later passes, and JSON decoding
   * and re-encoding, read as a redacted string), an unterminated string gets its closing delimiter.
   * Both empty for a string's contents, which are left alone if they already are a marker.
   */
  open: string;
  close: string;
}

/**
 * Values of secret-named fields in text, any length. Each nesting level of JSON-escaping doubles
 * the backslashes before quotes (0, 1, 3, 7, 15, 31, 63: six levels deep; escapeLevel): at a level with L of them, a quote preceded by k
 * backslashes ends the string when k % (2L + 2) === L; any other count is an escaped character.
 * An unterminated string runs to the end of the line (fail closed).
 */
function secretFieldValues(text: string): FieldValue[] {
  const out: FieldValue[] = [];
  FIELD_KEY.lastIndex = 0;
  for (let m = FIELD_KEY.exec(text); m; m = FIELD_KEY.exec(text)) {
    if (!escapeLevel(m[1]!.length) || !SECRET_KEY_RE.test(decodeFieldName(m[3]!))) continue;
    const at = m.index + m[0].length;
    const wrap = m[1]! + m[2]!;
    const mark = out.length;
    let end = scanFieldValue(text, at, wrap, out, 0);
    if (end === -1 || !endsValue(text, end, m[1]!.length, m[2]!)) {
      // A value that can't be read (a variable, an unknown form) or that runs on past what was read
      // (null-secret, 123/abc): it and the rest of its line go.
      out.length = mark;
      end = lineEnd(text, end === -1 ? at : end);
      if (end > at) out.push({ start: at, end, open: wrap, close: wrap });
    }
    if (end > at) FIELD_KEY.lastIndex = end; // keys inside the value were part of it
  }
  return out;
}

/**
 * Whether a field's value really ends at i, in text whose keys have L backslashes before their
 * quote q: at the end of the line or text, at a separator or closing bracket, at whitespace escaped
 * for this level (\n inside a string), or at the end of the string this JSON sits in. That string
 * is delimited by the key's own quote (that is why the key's quote is escaped) at a lower level,
 * and the outer text must carry on after it: a different quote, or another literal, is not its end
 * ({\"password\": '' 'hunter2'}).
 */
function endsValue(text: string, i: number, L: number, q: string): boolean {
  while (text[i] === ' ' || text[i] === '\t') i++;
  if (i >= text.length || '\r\n,}]);`'.includes(text[i]!)) return true;
  let k = 0;
  while (text[i + k] === '\\') k++;
  const c = text[i + k];
  if (c === undefined) return false;
  const n = (L + 1) / 2; // backslashes that escape a character at this level
  if (L > 0 && k > 0 && 'nrt'.includes(c) && k % (2 * n) === n) return true;
  if (c !== q || k >= L || ![0, 1, 3].includes(k)) return false;
  let j = i + k + 1;
  while (text[j] === ' ' || text[j] === '\t') j++;
  return j >= text.length || '\r\n,}]);`'.includes(text[j]!);
}

const FIELD_LITERAL = /(?:null|true|false)(?![\w])/y;
const ESCAPED_SPACE = /\\+[nrt]/y;
const BARE_MARKER = /\[REDACTED:[a-z0-9-]{1,40}\]/y;
const lineEnd = (text: string, i: number) => {
  const n = text.indexOf('\n', i);
  return n === -1 ? text.length : n;
};

/**
 * A quoted string at `at` with its own delimiter (0/1/3/7 backslashes and a quote, independent of
 * the key's: {"password": 'x'}): its contents' span and the index after it, or null if none starts
 * there. Unterminated (closed false): the contents run to the end of the line, and so does `next`.
 */
function scanString(text: string, at: number): { start: number; stop: number; next: number; closed: boolean } | null {
  VALUE_OPEN.lastIndex = at;
  const open = VALUE_OPEN.exec(text);
  if (!open || !escapeLevel(open[1]!.length)) return null;
  const q = open[2]!;
  const L = open[1]!.length;
  const start = at + L + 1;
  for (let j = start; j < text.length && text[j] !== '\n'; j++) {
    if (text[j] !== q) continue;
    let k = 0;
    while (j - 1 - k >= start && text[j - 1 - k] === '\\') k++;
    if (k % (2 * L + 2) === L) return { start, stop: j - L, next: j + 1, closed: true };
  }
  const stop = lineEnd(text, start);
  return { start, stop, next: stop, closed: false };
}

/**
 * Scans one value of a secret field at `at` and pushes the spans to redact; returns the index just
 * after the value, or -1 if no value starts there. Strings and numbers are redacted; null, true and
 * false hold nothing; inside an array or object (up to 8 deep) every value is secret too
 * ({"Authorization": ["Basic ..."]}, {"password": [null, "x"]}, {"token": {"value": "x"}}). A
 * container that is too deep or not well formed is redacted from its start to the end of the text
 * (fail closed).
 */
function scanFieldValue(text: string, at: number, keyWrap: string, out: FieldValue[], depth: number): number {
  const str = scanString(text, at);
  if (str) {
    // Inside a container an unfinished string means its end can't be found: the container fails closed.
    if (!str.closed && depth > 0) return -1;
    if (!str.closed) {
      // Unterminated: its contents (to the end of the line) go, and the string is closed with its own delimiter.
      out.push({ start: str.start, end: str.stop, open: '', close: text.slice(at, str.start) });
    } else if (str.stop > str.start) out.push({ start: str.start, end: str.stop, open: '', close: '' });
    return str.next;
  }
  FIELD_NUMBER.lastIndex = at;
  const num = FIELD_NUMBER.exec(text);
  if (num) {
    out.push({ start: at, end: at + num[0].length, open: keyWrap, close: keyWrap }); // quoted like its key
    return at + num[0].length;
  }
  FIELD_LITERAL.lastIndex = at;
  const lit = FIELD_LITERAL.exec(text);
  if (lit) return at + lit[0].length;
  // A marker left unquoted by an earlier version of this redactor holds nothing (and isn't a broken
  // array, which would fail closed again, to the end of the text). What follows it is still checked.
  BARE_MARKER.lastIndex = at;
  const marker = BARE_MARKER.exec(text);
  if (marker) return at + marker[0].length;
  const open = text[at];
  if (open !== '[' && open !== '{') return -1;
  const mark = out.length;
  // Where a container that couldn't be parsed ends can't be known safely (brackets inside its
  // strings would fool any count), so the rest of the text goes.
  const failClosed = () => {
    out.length = mark; // one span replaces what was found inside
    out.push({ start: at, end: text.length, open: keyWrap, close: keyWrap });
    return text.length;
  };
  if (depth >= 8) return failClosed();
  // Pretty-printed JSON spans lines; inside a string its whitespace is escaped (\n, \t).
  const space = (i: number) => {
    for (;;) {
      if (i < text.length && ' \t\r\n'.includes(text[i]!)) i++;
      else {
        ESCAPED_SPACE.lastIndex = i;
        const esc = ESCAPED_SPACE.exec(text);
        if (!esc) return i;
        i += esc[0].length;
      }
    }
  };
  const close = open === '[' ? ']' : '}';
  let i = space(at + 1);
  if (text[i] === close) return i + 1;
  for (;;) {
    if (open === '{') {
      const key = scanString(text, i); // member names are kept; their values are secret
      if (!key || !key.closed) return failClosed();
      i = space(key.next);
      if (text[i] !== ':') return failClosed();
      i = space(i + 1);
    }
    const next = scanFieldValue(text, i, keyWrap, out, depth + 1);
    if (next === -1) return failClosed();
    i = space(next);
    if (text[i] === ',') {
      i = space(i + 1);
      continue;
    }
    if (text[i] === close) return i + 1;
    return failClosed();
  }
}

/** Redacts secret-field values; complete markers are left alone (no double counting). */
function redactSecretFields(text: string): { text: string; count: number } {
  let count = 0;
  let out = '';
  let last = 0;
  for (const v of secretFieldValues(text)) {
    if (!v.open && !v.close && REDACTION_MARKER_RE.test(text.slice(v.start, v.end))) continue;
    out += `${text.slice(last, v.start)}${v.open}[REDACTED:field]${v.close}`;
    last = v.end;
    count++;
  }
  return { text: out + text.slice(last), count };
}

/**
 * The credentials across the fields of one stored thing (an entry's name, note and aliases; a commitment's text, who,
 * reason and quote; a voice item's text and note): all of them joined, and each field with each other one either way
 * round, since screens show them side by side in more than one order. A name in one field and its value in another is
 * a credential as one in either is. Meant for a handful of short fields (pairs grow with the square of their number).
 */
export function findSecretsAcross(fields: (string | null | undefined)[], maxPairs = BETWEEN_MAX_PAIRS): string[] {
  const f = [...new Set(fields.filter((x): x is string => !!x))];
  // Bounded as findSecretsBetween is, and stopping at the first found (QC342-2): too many is refused, never passed.
  if (f.length * (f.length - 1) > maxPairs) throw new TooManyToCheck(`${f.length} fields are too many to check against each other at once.`);
  const joined = findSecrets(f.join('\n'));
  if (joined.length) return joined;
  for (let i = 0; i < f.length; i++) {
    for (let j = 0; j < f.length; j++) {
      if (i === j) continue;
      const found = findSecrets(`${f[i]}\n${f[j]}`);
      if (found.length) return found;
    }
  }
  return [];
}

/** A comparison too large to finish on the serving thread: the change it guards is refused, never let through unchecked. */
export class TooManyToCheck extends Error {}

/** Pairs findSecretsBetween compares at most (each about 5 µs: about two seconds). */
export const BETWEEN_MAX_PAIRS = 400_000;

/**
 * The credential formed by a field of one set followed by a field of the other, either way round (an entry's fields and
 * its mentions; two entries' mentions when merged), every pair compared exactly (QC341-1: a shortcut guessing which
 * fields could start one missed forms it didn't know). Stops at the first credential found (QC341-2): enough to refuse.
 * More than maxPairs throws TooManyToCheck rather than block the serving thread or pass unchecked.
 */
export function findSecretsBetween(a: string[], b: string[], maxPairs = BETWEEN_MAX_PAIRS): string[] {
  if (!a.length || !b.length) return [];
  if (a.length * b.length * 2 > maxPairs) throw new TooManyToCheck(`${a.length} and ${b.length} fields are too many to check against each other at once.`);
  for (const x of a) {
    for (const y of b) {
      if (x === y) continue;
      const found = findSecrets(`${x}\n${y}`);
      if (found.length) return found;
      const back = findSecrets(`${y}\n${x}`);
      if (back.length) return back;
    }
  }
  return [];
}

/** Names of the credential kinds found in the text (assignments and secret fields count too). */
/** The credentials found in a text, also spelled with character references (ghp&lowbar;…: Markdown shows them decoded). */
export function findSecrets(text: string): string[] {
  // A large text's answer is kept by its hash (textmemo.ts): the same text checked again (a long conversation's
  // index copy, after prewarm.ts checked it on a worker thread) costs nothing.
  return memoized('findSecrets', text, () => findSecretsUncached(text));
}

function findSecretsUncached(text: string): string[] {
  // As stored: text is kept without NUL characters (records.ts withoutNul), which may join a credential they split.
  if (text.includes('\u0000')) {
    const joined = findSecrets(text.replace(/\u0000/g, ''));
    if (joined.length) return joined;
  }
  const found = findSecretsRaw(text);
  if (found.length) return found;
  // As shown: at every decoding depth (&amp;lowbar; is &lowbar; once rendered, then _), and with
  // Markdown's inline markup gone (ghp_abc**def**… shows as one token).
  for (const level of [text, ...(mayRender(text) ? decodingLevels(text) : [])]) {
    const more = findSecretsRaw(level);
    if (more.length) return more;
    const plain = MARKUP.test(level) ? findSecretsRaw(markupless(level).text) : [];
    if (plain.length) return plain;
  }
  return found;
}

/**
 * One step of what a renderer may do to text before showing it: Markdown's backslash escapes removed
 * (ghp\_… shows as ghp_…; \" and \\ are left, being JSON's own) and character references decoded
 * (ghp&lowbar;…).
 */
function renderStep(s: string): string {
  // Not \" or \\: JSON escapes those (a transcript's tool input), and they can't join a token.
  return decodeEntities(s.replace(/\\([!#-/:-@[\]^_`{-~])/g, '$1'));
}

/** Whether rendering could change the text at all (cheap test before any decoding). */
const mayRender = (s: string) => s.includes('&') || /\\[!#-/:-@[\]^_`{-~]/.test(s);

/** The text rendered once, twice, … until nothing changes (at most DECODE_DEPTH times). */
const DECODE_DEPTH = 8;
function decodingLevels(text: string): string[] {
  const out: string[] = [];
  for (let cur = text, i = 0; i < DECODE_DEPTH; i++) {
    const next = renderStep(cur);
    if (next === cur) break;
    out.push((cur = next));
  }
  return out;
}

function findSecretsRaw(text: string): string[] {
  const found = PATTERNS.filter(([, re]) => re.test(text)).map(([name]) => name);
  ASSIGNMENT.lastIndex = 0;
  for (let m = ASSIGNMENT.exec(text); m; m = ASSIGNMENT.exec(text)) {
    if (assignmentValue(m[2]!)) {
      found.push('a password or secret assignment');
      break;
    }
  }
  ASSIGNMENT.lastIndex = 0;
  if (secretAssignmentSpans(text).length) found.push('a password or secret assignment');
  AWS_ASSIGNMENT.lastIndex = 0;
  for (let m = AWS_ASSIGNMENT.exec(text); m; m = AWS_ASSIGNMENT.exec(text)) {
    if (awsValue(m[2]!)) {
      found.push('an AWS credential');
      break;
    }
  }
  AWS_ASSIGNMENT.lastIndex = 0;
  URL_PASSWORD.lastIndex = 0;
  for (let m = URL_PASSWORD.exec(text); m; m = URL_PASSWORD.exec(text)) {
    if (urlPassword(m[2]!)) {
      found.push('a password in a URL');
      break;
    }
  }
  URL_PASSWORD.lastIndex = 0;
  if (redactCookies(text).count) found.push('a cookie');
  if (redactCurlUser(text).count) found.push('a password in a curl command');
  if (redactBearerArg(text).count) found.push('a bearer token in a curl command');
  AUTH_HEADER.lastIndex = 0;
  AUTH_PARAMS.lastIndex = 0;
  AUTH_DIGEST.lastIndex = 0;
  let header = redactSplitHeaders(text).count > 0;
  for (let m = AUTH_HEADER.exec(text); m && !header; m = AUTH_HEADER.exec(text)) header = authCredential(m[2]!) !== null;
  if (header || AUTH_PARAMS.test(text) || AUTH_DIGEST.test(text)) found.push('an HTTP Authorization header');
  AUTH_HEADER.lastIndex = 0;
  AUTH_PARAMS.lastIndex = 0;
  AUTH_DIGEST.lastIndex = 0;
  if (redactSecretFields(text).count) found.push('a password or secret field');
  return found;
}

/** Replaces credentials with [REDACTED:kind] and counts them. */
/**
 * A text with its credentials redacted. One spelled with character references (ghp&lowbar;…, which the
 * GUI's Markdown would show decoded) is found in the decoded text: then the decoded text, redacted, is
 * what is kept.
 */
/**
 * A title and a text, each already redacted, read together (joined by a line break, as records.ts reads them, the whole
 * text: what separates a name from its value can be long): a credential begun in the title and ended in the text
 * ("DB_PASSWORD =" then the value) is redacted too. Where the redaction stays within the text, the title is kept; where
 * it takes in the title, the title is replaced and what is left of it kept at the start of the text. (A large text's
 * answer is kept by its hash, textmemo.ts: a batch's are worked out on prewarm.ts's worker.)
 */
export function redactJoined(title: string, body: string): { title: string; body: string; count: number } {
  const joined = `${title}\n${body}`;
  if (!findSecrets(joined).length) return { title, body, count: 0 };
  const r = redactSecrets(joined);
  if (r.text.startsWith(`${title}\n`)) return { title, body: r.text.slice(title.length + 1), count: r.count };
  return { title: 'Untitled (its title held part of a credential)', body: r.text, count: r.count + 1 };
}

/** A title and a text redacted each on its own, then together (redactJoined). */
export function redactTitleAndBody(rawTitle: string, rawBody: string): { title: { text: string; count: number }; body: { text: string; count: number } } {
  const title = redactSecrets(rawTitle);
  const body = redactSecrets(rawBody);
  const j = redactJoined(title.text, body.text);
  if (!j.count) return { title, body };
  return { title: { text: j.title, count: title.count + (j.title === title.text ? 0 : 1) }, body: { text: j.body, count: body.count + j.count } };
}

export function redactSecrets(text: string): { text: string; count: number } {
  // Redacted as it will be stored: without NUL characters, so none can hide a credential it splits. A large text's
  // result is kept by its hash (textmemo.ts), as findSecrets's is.
  return memoized('redactSecrets', text, () => redactRendered(text.includes('\u0000') ? text.replace(/\u0000/g, '') : text));
}

/**
 * One representation redacted as text and as shown with its Markdown markup gone. Tokens are found in
 * the markupless view of the original first (so a credential split after a prefix the plain patterns
 * already match, sk-…**…**, is replaced whole), then the plain rules run, then the markup view again.
 */
function redactLevel(text: string): { text: string; count: number } {
  const first = MARKUP.test(text) ? markupTokens(text) : { text, count: 0 };
  const r = redactSecretsRaw(first.text);
  const m = redactMarkup(r.text);
  return { text: m.text, count: first.count + r.count + m.count };
}

/** Markdown inline markup: emphasis and strike (*, ~), inline code (`), link and image syntax. */
const MARKUP = /[*~`[<]/;

/**
 * The text with Markdown's inline markup removed as a renderer would show it run together
 * (ghp_abc**def** is one token on screen and in the search index), with each kept character's
 * position in the source. Link targets (](…)) go with their brackets.
 */
function markupless(s: string): { text: string; at: number[] } {
  const out: string[] = [];
  const at: number[] = [];
  // Lookups built once each, when first needed (one pass over the text), so every delimiter is found in
  // constant time however malformed the markup: no rescan from each bracket.
  const memo = new Map<string, Int32Array>();
  const next = (ch: string): Int32Array => {
    let arr = memo.get(ch);
    if (!arr) {
      arr = new Int32Array(s.length + 1).fill(s.length);
      for (let k = s.length - 1; k >= 0; k--) arr[k] = s[k] === ch ? k : arr[k + 1]!;
      memo.set(ch, arr);
    }
    return arr;
  };
  // Each '(' with its matching ')' (escaped ones, \( and \), don't count), or -1.
  let match: Int32Array | null = null;
  const matching = (): Int32Array => {
    if (match) return match;
    match = new Int32Array(s.length).fill(-1);
    const stack: number[] = [];
    for (let k = 0; k < s.length; k++) {
      if (s[k] === '\\') {
        k++;
        continue;
      }
      if (s[k] === '(') stack.push(k);
      else if (s[k] === ')' && stack.length) match[stack.pop()!] = k;
    }
    return match;
  };
  // Where the next "-->" starts, from each position.
  let commentEnd: Int32Array | null = null;
  const commentEnds = (): Int32Array => {
    if (commentEnd) return commentEnd;
    commentEnd = new Int32Array(s.length + 1).fill(s.length);
    for (let k = s.length - 3; k >= 0; k--) commentEnd[k] = s[k] === '-' && s[k + 1] === '-' && s[k + 2] === '>' ? k : commentEnd[k + 1]!;
    return commentEnd;
  };
  // Where the next unescaped quote of each kind is (an even number of backslashes before it), from each
  // position: a link title may hold \" and \'.
  const unescapedMemo = new Map<string, Int32Array>();
  const nextUnescaped = (q: string): Int32Array => {
    let arr = unescapedMemo.get(q);
    if (!arr) {
      const escaped = new Uint8Array(s.length);
      for (let k = 0, run = 0; k < s.length; k++) {
        escaped[k] = run % 2;
        run = s[k] === '\\' ? run + 1 : 0;
      }
      arr = new Int32Array(s.length + 1).fill(s.length);
      for (let k = s.length - 1; k >= 0; k--) arr[k] = s[k] === q && !escaped[k] ? k : arr[k + 1]!;
      unescapedMemo.set(q, arr);
    }
    return arr;
  };
  /**
   * The '>' ending an HTML tag opening at '<' p, or -1: a name, then any number of attributes whose quoted
   * values may hold '>' and '<' (each value's end found in constant time), as an HTML parser reads them.
   */
  const tagEnd = (p: number): number => {
    const isName = (ch: string | undefined) => !!ch && /[A-Za-z0-9-]/.test(ch);
    const isSpace = (ch: string | undefined) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
    let j = p + 1;
    if (s[j] === '/') j++;
    if (!s[j] || !/[A-Za-z]/.test(s[j]!)) return -1;
    while (isName(s[j])) j++;
    // No limit on attributes or length: quoted values are constant-time jumps and an unquoted '<' ends a
    // failed attempt, so each character is scanned once (a limit would leave a long valid tag in place).
    for (;;) {
      if (s[j] === '>') return j;
      if (s[j] === '/' && s[j + 1] === '>') return j + 1;
      if (!isSpace(s[j])) return -1;
      while (isSpace(s[j])) j++;
      if (s[j] === '>') return j;
      if (s[j] === '/' && s[j + 1] === '>') return j + 1;
      const nameStart = j;
      while (j < s.length && !isSpace(s[j]) && !'"\'=<>`/'.includes(s[j]!)) j++;
      if (j === nameStart) return -1;
      let k = j;
      while (isSpace(s[k])) k++;
      if (s[k] !== '=') continue;
      j = k + 1;
      while (isSpace(s[j])) j++;
      const q = s[j];
      if (q === '"' || q === "'") {
        const end = next(q)[j + 1]!;
        if (end >= s.length) return -1;
        j = end + 1;
      } else {
        const valueStart = j;
        while (j < s.length && !isSpace(s[j]) && !'"\'=<>`'.includes(s[j]!)) j++;
        if (j === valueStart) return -1;
      }
    }
  };
  /** The end (its ')') of an inline link's destination and title opening at '(' p, or -1. */
  // Where each run of spaces and tabs ends, from each position (built once): failed links that share
  // a long run of whitespace don't each rescan it.
  let blankEnd: Int32Array | null = null;
  const blanks = (j: number): number => {
    if (!blankEnd) {
      blankEnd = new Int32Array(s.length + 1).fill(s.length);
      for (let k = s.length - 1; k >= 0; k--) blankEnd[k] = s[k] === ' ' || s[k] === '\t' ? blankEnd[k + 1]! : k;
    }
    return blankEnd[Math.min(j, s.length)]!;
  };
  /** Past spaces and tabs from j, with at most one line ending (LF, CRLF or CR) among them: constant time. */
  const skipLinkSpace = (from: number): number => {
    let j = blanks(from);
    if (s[j] === '\r' || s[j] === '\n') j = blanks(j + (s[j] === '\r' && s[j + 1] === '\n' ? 2 : 1));
    return j;
  };
  const destinationEnd = (p: number): number => {
    let j = p + 1;
    // Whitespace (one line break, LF, CRLF or CR, included) may come before the destination.
    j = skipLinkSpace(j);
    if (s[j] === '<') {
      // <destination>: anything but an unescaped '>' (parentheses and \> included), then an optional title.
      const gt = nextUnescaped('>')[j + 1]!;
      if (gt >= s.length) return -1;
      j = gt + 1;
    } else {
      // A bare destination: balanced parentheses; its end is the ')' matching p unless a title follows.
      const close = matching()[p]!;
      const space = Math.min(next(' ')[j]!, next('\t')[j]!, next('\n')[j]!, next('\r')[j]!);
      if (close >= 0 && close < space) return close;
      if (space >= s.length) return close;
      j = space;
    }
    // Whitespace before a title, however long the destination was.
    j = skipLinkSpace(j);
    // A title ("…", '…' or (…)) may hold ')': the link ends at the ')' after it.
    const q = s[j];
    if (q === '"' || q === "'") {
      const end = nextUnescaped(q)[j + 1]!;
      if (end < s.length) j = end + 1;
    } else if (q === '(') {
      const end = matching()[j]!;
      if (end >= 0) j = end + 1;
    }
    const close = next(')')[j]!;
    return close < s.length ? close : -1;
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    // A redaction marker stays whole (it is what a placeholder check recognises); its end is looked for
    // within the marker's longest form only.
    if (ch === '[' && s.startsWith('[REDACTED:', i)) {
      let close = -1;
      for (let k = i + 10; k < Math.min(s.length, i + 64); k++) {
        if (s[k] === ']') {
          close = k;
          break;
        }
      }
      if (close >= 0) {
        for (let k = i; k <= close; k++) (out.push(s[k]!), at.push(k));
        i = close;
        continue;
      }
    }
    // Inline HTML the renderer leaves out (it shows no HTML): comments and tags.
    if (ch === '<') {
      if (s.startsWith('<!--', i)) {
        const end = commentEnds()[i + 4]!;
        if (end < s.length) {
          i = end + 2;
          continue;
        }
      }
      const end = tagEnd(i);
      if (end >= 0) {
        i = end;
        continue;
      }
    }
    if (ch === '*' || ch === '~' || ch === '`' || ch === '[') continue;
    if (ch === '!' && s[i + 1] === '[') continue;
    if (ch === ']') {
      // An inline link's destination and title (](…)) or a reference link's label (][…]) go with the bracket.
      if (s[i + 1] === '(') {
        const close = destinationEnd(i + 1);
        if (close >= 0) i = close;
      } else if (s[i + 1] === '[') {
        const close = next(']')[i + 2]!;
        if (close < s.length) i = close;
      }
      continue;
    }
    out.push(ch);
    at.push(i);
  }
  return { text: out.join(''), at };
}
/**
 * Credentials only Markdown's markup splits: each token found in the markupless view is replaced in the
 * source over the span it covers there (markup inside it included). Anything still found after that
 * (an assignment split by markup, say) leaves the text as its markupless view, redacted.
 */
function redactMarkup(text: string): { text: string; count: number } {
  if (!MARKUP.test(text)) return { text, count: 0 };
  const r = markupTokens(text);
  if (findSecretsRaw(markupless(r.text).text).length) {
    const whole = redactSecretsRaw(markupless(r.text).text);
    return { text: whole.text, count: r.count + whole.count };
  }
  return r;
}

/** The tokens and assignment values found in the markupless view, replaced over their source spans. */
function markupTokens(text: string): { text: string; count: number } {
  const view = markupless(text);
  if (!findSecretsRaw(view.text).length) return { text, count: 0 };
  const spans: { start: number; end: number; slug: string }[] = [];
  PATTERNS.forEach(([, re], i) => {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    for (let m = g.exec(view.text); m; m = g.exec(view.text)) {
      if (!m[0].length) {
        g.lastIndex++;
        continue;
      }
      spans.push({ start: view.at[m.index]!, end: view.at[m.index + m[0].length - 1]! + 1, slug: SLUGS[i]! });
    }
  });
  // Assignments (password = …): the value's span.
  // Quoted settings found as redactSecretsRaw finds them (secretscan.ts).
  for (const s of secretAssignmentSpans(view.text)) spans.push({ start: view.at[s.start]!, end: view.at[s.end - 1]! + 1, slug: 'secret-assignment' });
  // …and as written: a backtick the view drops as markup may be an escape that carries the value on ("a`" hunter2Q").
  for (const s of secretAssignmentSpans(text)) spans.push({ ...s, slug: 'secret-assignment' });
  for (const [re, ok, slug] of [
    [ASSIGNMENT, assignmentValue, 'secret-assignment'],
    [AWS_ASSIGNMENT, awsValue, 'secret-assignment'],
  ] as const) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    for (let m = g.exec(view.text); m; m = g.exec(view.text)) {
      if (!ok(m[2]!)) continue;
      const from = m.index + m[1]!.length;
      spans.push({ start: view.at[from]!, end: view.at[from + m[2]!.length - 1]! + 1, slug });
    }
  }
  spans.sort((a, b) => a.start - b.start);
  let out = '';
  let pos = 0;
  let count = 0;
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i]!;
    if (s.start < pos) continue; // inside one already replaced
    // Overlapping spans go as one, to the furthest end (a token inside a quoted password takes the whole password).
    let end = s.end;
    while (i + 1 < spans.length && spans[i + 1]!.start < end) end = Math.max(end, spans[++i]!.end);
    out += `${text.slice(pos, s.start)}[REDACTED:${s.slug}]`;
    pos = end;
    count++;
  }
  out += text.slice(pos);
  return { text: out, count };
}

function redactRendered(text: string): { text: string; count: number } {
  const r = redactLevel(text);
  if (!mayRender(r.text)) return r;
  // Each decoding level is redacted before it is decoded further (a later level can change a token's
  // boundaries: ghp&lowbar;…&amp;#97;). If any level held a credential, the text is kept decoded as far
  // as it goes (nothing left for a renderer to decode into another one), every level redacted; still
  // decoding after DECODE_DEPTH levels, every & is escaped so nothing in it is decoded when shown.
  let cur = r.text;
  let found = 0;
  for (let i = 0; i < DECODE_DEPTH; i++) {
    const next = renderStep(cur);
    if (next === cur) break;
    const red = redactLevel(next);
    found += red.count;
    cur = red.text;
  }
  if (!found) return r;
  if (renderStep(cur) !== cur) {
    cur = cur.replace(/&/g, '&amp;').replace(/\\/g, '\\\\');
    found++;
  }
  return { text: cur, count: r.count + found };
}
/** The quoted secret settings' values (secretscan.ts), each merged run replaced once. */
function redactQuotedAssignments(text: string): { text: string; count: number } {
  const spans = mergeSpans(secretAssignmentSpans(text));
  if (!spans.length) return { text, count: 0 };
  let out = '';
  let at = 0;
  for (const { start, end } of spans) {
    out += `${text.slice(at, start)}[REDACTED:secret-assignment]`;
    at = end;
  }
  return { text: out + text.slice(at), count: spans.length };
}
function redactSecretsRaw(text: string): { text: string; count: number } {
  let count = 0;
  // Quoted secret settings first and whole: a narrower match inside one (a token, an assignment) would leave the rest.
  const quoted = redactQuotedAssignments(text);
  let out = quoted.text;
  count += quoted.count;
  PATTERNS.forEach(([, re], i) => {
    out = out.replace(new RegExp(re.source, 'g'), () => {
      count++;
      return `[REDACTED:${SLUGS[i]}]`;
    });
  });
  out = out.replace(ASSIGNMENT, (m, key: string, value: string) => {
    if (!assignmentValue(value)) return m;
    count++;
    return `${key}[REDACTED:secret-assignment]`;
  });
  const cookies = redactCookies(out);
  out = cookies.text;
  count += cookies.count;
  const users = redactCurlUser(out);
  out = users.text;
  count += users.count;
  const bearers = redactBearerArg(out);
  out = bearers.text;
  count += bearers.count;
  out = out.replace(URL_PASSWORD, (m, head: string, pass: string) => {
    if (!urlPassword(pass)) return m;
    count++;
    return `${head}[REDACTED:url-password]@`;
  });
  out = out.replace(AWS_ASSIGNMENT, (m, key: string, value: string) => {
    if (!awsValue(value)) return m;
    count++;
    return `${key}[REDACTED:secret-assignment]`;
  });
  const split = redactSplitHeaders(out);
  out = split.text;
  count += split.count;
  out = out.replace(AUTH_PARAMS, (_m, key: string) => {
    count++;
    return `${key}[REDACTED:authorization]`;
  });
  out = out.replace(AUTH_DIGEST, (_m, key: string) => {
    count++;
    return `${key}[REDACTED:authorization]`;
  });
  out = out.replace(AUTH_HEADER, (m, key: string, value: string) => {
    const red = authCredential(value);
    if (red === null) return m;
    count++;
    return key + red;
  });
  const fields = redactSecretFields(out);
  return { text: fields.text, count: count + fields.count };
}

/**
 * Request header text (e.g. User-Agent) fit to log or store: "(redacted)" if it holds a credential,
 * plain or percent-encoded, else shortened to max. Every valid %XX escape is decoded byte by byte
 * (credentials are ASCII), so a malformed escape elsewhere can't stop the check.
 */
export function safeHeaderText(s: string, max: number): string {
  const decoded = s.replace(/%([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return findSecrets(s).length || findSecrets(decoded).length ? '(redacted)' : s.slice(0, max);
}

/**
 * Text for logging an unexpected error. Request-parsing errors (which quote the request body) are
 * reduced to their type; anything else is redacted. Never log raw request input.
 */
export function safeErrorText(err: unknown): string {
  if (err && typeof err === 'object' && ('body' in err || (err as { type?: string }).type === 'entity.parse.failed')) {
    return `${(err as Error).name ?? 'Error'}: request body could not be parsed`;
  }
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  // Redact the whole text before shortening it: a cut through a credential leaves a fragment no
  // pattern recognises.
  return redactSecrets(text).text.slice(0, 2000);
}

const RawJSON = JSON as unknown as { rawJSON(text: string): unknown; isRawJSON(v: unknown): boolean };

/**
 * JSON.parse that keeps every number's exact source text (as JSON.rawJSON), so re-encoding after
 * redaction changes only the redacted strings: 9007199254740993 stays 9007199254740993.
 */
export function parseJsonLossless(text: string): unknown {
  const reviver = (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === 'number' && context?.source !== undefined ? RawJSON.rawJSON(context.source) : value;
  return JSON.parse(text, reviver as (key: string, value: unknown) => unknown);
}

/**
 * Whether any object in a (valid) JSON text repeats a member name. JSON.parse keeps only the last
 * one, so the others would never be seen by redaction: {"password": 123456, "password": null}.
 */
export function hasDuplicateKeys(text: string): boolean {
  const stack: (Set<string> | null)[] = []; // a Set per open object, null per open array
  let expectKey = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      const top = stack.at(-1);
      if (top && expectKey) {
        const key = JSON.parse(text.slice(i, j + 1)) as string; // escapes decoded: "a" and "a" are one name
        if (top.has(key)) return true;
        top.add(key);
        expectKey = false;
      }
      i = j;
    } else if (ch === '{') {
      stack.push(new Set());
      expectKey = true;
    } else if (ch === '[') {
      stack.push(null);
      expectKey = false;
    } else if (ch === '}' || ch === ']') {
      stack.pop();
      expectKey = false;
    } else if (ch === ',') {
      expectKey = stack.at(-1) instanceof Set;
    }
  }
  return false;
}

/**
 * Redacts a decoded JSON value: credential patterns in strings, and every string and number under a
 * secret-named key, however deeply nested in arrays and objects ({"token": {"value": "..."}}).
 */
export function redactJsonValue(v: unknown, count: { n: number }, key?: string, inherited = false): unknown {
  const secret = inherited || (key !== undefined && SECRET_KEY_RE.test(key));
  // Under a secret-named field a number is a credential too ({"password": 123456}).
  if (secret && (typeof v === 'number' || RawJSON.isRawJSON(v))) {
    count.n++;
    return '[REDACTED:field]';
  }
  if (RawJSON.isRawJSON(v)) return v; // an exact number from parseJsonLossless
  if (typeof v === 'string') {
    // Only a complete marker is left alone: "[REDACTED]hunter2" is still a password.
    if (secret && v && !REDACTION_MARKER_RE.test(v)) {
      count.n++;
      return '[REDACTED:field]';
    }
    const r = redactSecrets(v);
    count.n += r.count;
    return r.text;
  }
  // Elements keep their field's name: {"Authorization": ["Bearer ..."]} is still a secret field.
  if (Array.isArray(v)) return v.map((x) => redactJsonValue(x, count, key, secret));
  if (v && typeof v === 'object') {
    // Keys can be credentials too ({"sk-...": {...}}): each becomes a numbered placeholder that no
    // other key uses (existing keys are reserved first), so entries never merge. The value is still
    // redacted under its original key's rules.
    const taken = new Set(Object.keys(v));
    let n = 0;
    const placeholder = () => {
      let name: string;
      do name = `[REDACTED:key-${++n}]`;
      while (taken.has(name));
      taken.add(name);
      return name;
    };
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => {
        const value = redactJsonValue(x, count, k, secret); // inside a secret field, every member is secret
        if (!findSecrets(k).length) return [k, value];
        count.n++;
        return [placeholder(), value];
      }),
    );
  }
  return v;
}
