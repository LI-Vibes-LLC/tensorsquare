// Takes out of a text what says who somebody is, what they work on, where, and every key. For a report that strangers will read, so it takes out rather too much than too little.
// Everything is looked for in the text as it was written, and all that was found goes in one step. So nothing that was put there is taken for something private, and no half of a longer name stays behind.
import net from 'node:net';
import { KEYS } from './bank/redact.ts';
import { ACTS, ALONE, ALONE_READS, LOOKS } from './catalog.ts';

/** `name`: a word or some words, found as whole words, however they are joined ("Garden shop", "garden-shop"). `text`: a sentence, found as it stands, whatever the spaces and the full stop. */
export interface Private { say: string; by: string; kind: 'name' | 'text'; /** Only as it is written, or all in small letters where that is no word in a sentence: in an address, a folder, a login. */ exact?: true }
export interface Masked { text: string; n: number }
/** What the owner wrote on that list is meant everywhere, whatever else it is a name of. */
export const ALWAYS = '[on your never-say list]';

/** The addresses inside this app, by their names. Any other program on this machine may have a client's name in its own. */
const INSIDE = new Set([...[ACTS, LOOKS, ALONE, ALONE_READS].flatMap((l) => Object.keys(l)).map((x) => `/api/${x}`), ...['me', 'pair', 'logout', 'events', 'several', 'upload'].map((x) => `/api/${x}`), '/', '/healthz', '/mcp', '/copy', '/connect/done', '/connect/t3', '/memory.md', '/tensorbank.mjs']);
const ours = (path: string) => INSIDE.has(path) || /^\/w\/[0-9a-f]{12}\/[\w-]+\.\w+$/.test(path);
/** Sites that stand for nobody, and what of their addresses may stay. Everything else of an address says too much: a conversation, a ticket, a search, the name of a package that only one company has. */
const REPOS = '(?:LI-Vibes-LLC\\/tensorsquare|pingdotgg\\/(?:t3code|t3os))(?:\\/[\\w./-]*)?$';
const PUBLIC: [host: RegExp, path: (p: string) => boolean][] = [
  [/^(?:www\.)?github\.com$/, (p) => p === '/' || new RegExp(`^\\/${REPOS}`, 'i').test(p)],
  [/^(?:raw\.githubusercontent\.com|api\.github\.com)$/, (p) => p === '/' || new RegExp(`^\\/(?:repos\\/)?${REPOS}`, 'i').test(p)],
  [/^nodejs\.org$/, (p) => /^\/[\w./-]*$/.test(p)],
  [/^(?:registry\.npmjs\.org|(?:www\.)?npmjs\.com)$/, (p) => /^\/(?:package\/)?(?:(?:@anthropic-ai|@openai)(?:\/|%2f)[\w.-]+|t3|npm|typescript|node)?(?:\/[\w.-]*)*$/i.test(p) && !/^\/(?!(?:package\/)?(?:@anthropic-ai|@openai|t3|npm|typescript|node)(?:\/|%2f|$))./i.test(p)],
  [/^(?:api\.anthropic\.com|api\.openai\.com)$/, (p) => /^\/(?:v1(?:\/(?:messages(?:\/count_tokens)?|responses|chat\/completions|completions|models|embeddings))?)?$/.test(p)],
  [/^(?:(?:www\.|pkgs\.)?tailscale\.com|(?:www\.)?ubuntu\.com|t3os\.dev|t3\.codes|livibesllc\.com)$/, (p) => p === '/' || p === '/download'],
  [/^(?:127\.0\.0\.1|localhost|\[::1\])$/, ours],
];
const HERE = /^(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)$/;
/** Our own folder is known to the last file. Of the ones of other programs, and of the system's, the first part says enough. */
const MINE = /^\.tensorsquare(?:[\\/](?:app|data|releases|runtime|node|updates|downloads|backups)(?:[\\/][\w.+-]+)*|[\\/][\w.-]+)?$|^\.local[\\/]bin[\\/][\w.-]+$/, THEIRS = /^(?:\.tensorbank|\.t3|\.claude|\.codex|\.gemini|\.local|\.config|\.cache|\.npm)(?=[\\/]|$)/, SYSTEM = /^\/(?:usr|etc|proc|sys|dev|bin|sbin|lib|lib64|boot|var\/log)(?:\/|$)/;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), EDGE = '[\\p{L}\\p{N}]';
/** Placeholders and words of code are no passwords. */
const NOTHING = /^["'`]?(?:null|undefined|none|true|false|missing|empty|unset|wrong|refused|required|expired|invalid|include|omit|same-origin|\*{3,}|x{4,}|\.{3})["'`]?[.,;)]?$/i;

/** What one says about a password without saying it. */
const SAID = /^(?:not|no|wrong|right|correct|incorrect|accepted|rejected|refused|missing|empty|required|invalid|valid|expired|set|unset|unknown|known|gone|lost|stored|saved|sent|shown|hidden|typed|asked|there|here|again|fine|ok|okay|same|different|new|old|short|long|too|still|never|always|in|on|the|an?|[a-z]+ed)$/i;

type Span = [from: number, to: number, by: string];
/** Every key, password and code, with all of its value. Wider than what the memory keeps out (bank/redact.ts), whose shapes it takes over: here a word too many does no harm. */
function secrets(t: string): Span[] {
  const out: Span[] = [], add = (from: number, to: number, by: string) => void out.push([from, to, by]);
  const all = (re: RegExp, by: string, group = 0, but?: (m: RegExpExecArray, v: string, end: number) => boolean) => { for (const m of t.matchAll(re)) { const v = m[group]; if (!v || (group && NOTHING.test(v))) continue; const at = group ? m.index + m[0].length - v.length : m.index; if (!but?.(m, v, at + v.length)) add(at, at + v.length, by); } };
  for (const [, re] of KEYS) all(re, '[a key]');
  all(/\b(?:proxy-)?authorization\s*\\*["']?\s*[:=]\s*([^\r\n]+)/gi, '[a key]', 1);
  all(/\b(?:set-)?cookie\s*\\*["']?\s*[:=]\s*([^\r\n]+)/gi, '[a key]', 1);
  all(/\bbearer\s+(\S{6,})/gi, '[a key]', 1);
  // A named value: with its quotes, also those of a text inside a text, and the spaces and commas between them, or to the end of its word.
  const VALUE = '(\\\\+"[^"\\r\\n]*"?|"(?:[^"\\\\\\r\\n]|\\\\.)*"?|\'(?:[^\'\\\\\\r\\n]|\\\\.)*\'?|`[^`\\r\\n]*`?|[^\\s"\'`;]*[^\\s"\'`;,.)}\\]])', NAMES = 'pass(?:word|phrase|code|wd)?|pwd|pw|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|backup[_-]?key|credentials?|pairing code|pin|auth';
  /** How much a model read is no secret, and a sentence is none either: "unexpected token: the service went away". A password is never taken for one. */
  const harmless = (name: string, sep: string, v: string, end: number) => (/^(?:OLD)?PWD$/.test(name) && v.startsWith('/')) || (/tokens?$/i.test(name) && /^\d{1,9}$/.test(v)) || (/^(?:tokens?|secrets?|credentials?|pins?|auth)$/i.test(name) && sep === ': ' && /^[a-z]{1,12}$/.test(v) && /^\s+[a-z]/.test(t.slice(end)));
  for (const m of t.matchAll(new RegExp(`((?:[\\w-]{0,60}[_-])?(?:${NAMES})s?|[\\w-]{0,60}[_-](?:key|pat))\\\\*["']?(\\s*(?:=|:)\\s*)${VALUE}`, 'gi'))) { const end = m.index + m[0].length, v = m[3]!; if (!NOTHING.test(v) && !harmless(m[1]!, m[2]!, v, end)) add(end - v.length, end, '[a key]'); }
  // A password of several words, in a line of its own.
  all(/\bpass(?:word|phrase|code)\s*[:=]\s*([a-z]+(?: [a-z]+){2,7})(?=\s*(?:$|[\r\n]))/gi, '[a key]', 1);
  // Options: --token X, -p X behind a program that takes one, -u name:password.
  all(new RegExp(`(?<![\\w-])--?(?:[\\w-]{0,40}-)?(?:${NAMES}|key)s?[ =]${VALUE}`, 'gi'), '[a key]', 1, (_, v) => v.startsWith('-'));
  all(/\b(?:sshpass|mysql|mysqldump|mariadb)\b[^\r\n]*?\s-p\s?([^\s"'`-]\S*)/gi, '[a key]', 1);
  all(/\s(?:-u|--user)[ =]?["']?([^\s:"']+:[^\s"']+)/g, '[a key]', 1);
  // "The password is hunter2", "my password Winter2026 worked". What reads like a word goes on being a sentence.
  all(new RegExp(`\\b(?:password|passphrase|passcode|api key|secret key|backup key|recovery key|token|pin)\\s+(?:(?:is|was)\\s+)?(?![=:])${VALUE}`, 'gi'), '[a key]', 1, (_, v, end) => !/^\\*["'`]/.test(v) && (/^[A-Za-z]?[a-z’']*$/.test(v) ? !(/\b(?:is|was)\s+$/.test(t.slice(0, end - v.length)) && /^\s*[.!]?\s*(?:$|[\r\n])/.test(t.slice(end)) && !SAID.test(v)) : !/[\d!@#$%^&*+=_-]|[a-z][A-Z]/.test(v) || /^\d{1,2}(?::\d\d)?$/.test(v)));
  // Long runs that mean nothing to a reader. The name of a commit or a checksum is public, when it is called that.
  for (const m of t.matchAll(/(?<![\w-])[A-Za-z0-9+_=-]{32,}(?![\w-])/g)) if (/\d/.test(m[0]) && /[A-Za-z]/.test(m[0]) && !(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(m[0]) && /\b(?:commit|sha-?(?:1|256)|sha256sum|checksum|digest|HEAD)\W{0,3}$/i.test(t.slice(Math.max(0, m.index - 14), m.index)))) add(m.index, m.index + m[0].length, '[a key]');
  // The code that lets a browser in: in its own letters, or in any when it is called a code.
  all(/(?<![\w-])[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}(?![\w-])/g, '[a code]');
  all(/\b(?:pair(?:ing)?|code)\b[^\w\r\n]{0,3}(?:is\s+|=\s*)?([a-z0-9]{5}-[a-z0-9]{5}|(?=[A-Z0-9]{10}\b)[A-Z0-9]{10})(?![\w-])/gi, '[a code]', 1, (_, v) => !v.includes('-') && v !== v.toUpperCase());
  return out;
}
function addresses(t: string): Span[] {
  const out: Span[] = [];
  /** One address: `from` is where its host begins, `whole` where the address does. */
  const one = (whole: number, from: number, end: number, scheme: string) => {
    const rest = t.slice(from, end), user = /^[^/?#@]*@/.exec(rest)?.[0] ?? '', host = /^(?:\[[^\]]*\]|[^/:?#]*)/.exec(rest.slice(user.length))![0].toLowerCase(), head = user.length + host.length + (/^:\d+/.exec(rest.slice(user.length + host.length))?.[0].length ?? 0), path = /^[^?#]*/.exec(rest.slice(head))![0], ok = !user && /^(?:https?|wss?|)$/i.test(scheme) && PUBLIC.some(([h, p]) => h.test(host) && p(path || '/'));
    if (ok) { if (head + path.length < rest.length) out.push([from + head + path.length, end, '[…]']); } // behind the ? and the # stand codes, searches and names
    else if (HERE.test(host) && !user) out.push([from + head, end, '/[…]']); // the port still helps
    else out.push([whole, end, '[an address]']);
  };
  const till = (at: number, s: string) => at + s.replace(/[.,;:!?)\]]+$/, '').length;
  for (const m of t.matchAll(/\b([a-z][a-z0-9+.-]{1,20}):\/\/([^\s"'<>`]+)/gi)) if (m[1]!.toLowerCase() !== 'file') one(m.index, m.index + m[0].length - m[2]!.length, till(m.index, m[0]), m[1]!);
  // Without https:// in front, as people write it.
  for (const m of t.matchAll(/(?<![\w.@/:\\-])(?:[a-z0-9][a-z0-9-]{0,62}\.){1,12}(?:com|net|org|io|dev|app|ai|co|uk|de|fr|nl|eu|us|ca|au|ch|at|info|biz|me|tv|xyz|cloud|tech|shop|online|site|codes|local|lan|internal|home|onion|se|es|it|be|pt|cz|dk|no|fi|ie|nz|jp|kr|cn|tw|br|mx|ar|cl|za|sg|hk|gr|hu|ro|sk|si|lt|lv|ee|lu|is|il|ua|tr|th|vn|ph|id|company|studio|agency|design|store|blog|news|page|link|live|world|space|zone|team|works|gg|fm|gmbh|group|global|media|digital|solutions|systems|software|consulting|finance|legal|health|law|email|network|host|pro)(?![\w-]|\.\w)(?::\d+)?(?:[/?#][^\s"'<>`]*)?/gi)) one(m.index, m.index, till(m.index, m[0]), '');
  // git@github.com:owner/name, as git writes it.
  for (const m of t.matchAll(/(?<![\w.-])[\w.-]+@[\w.-]+:(?!\d+(?:[/\s]|$))~?[\w./~-]*[\w/~-]/g)) if (m[0].includes('/')) out.push([m.index, m.index + m[0].length, '[an address]']);
  // The name of a machine where a program says that it is one.
  for (const m of t.matchAll(/\b(?:hostname|host|ENOTFOUND|EAI_AGAIN|resolve)\b["']?\s*[:=]?\s*["']?((?=[\w-]*\.)[a-z0-9][\w.-]*[a-z0-9])/gi)) if (!HERE.test(m[1]!) && !PUBLIC.some(([h]) => h.test(m[1]!.toLowerCase())) && !net.isIPv4(m[1]!)) out.push([m.index + m[0].length - m[1]!.length, m.index + m[0].length, '[an address]']);
  // An at sign before a number is a version (t3@0.1.17), before four numbers it is a machine.
  for (const m of t.matchAll(/(?<![^\s@<>"'`(),:;[\]/\\])[^\s@<>"'`(),:;[\]/\\]+@(?!(?:\d+(?:\.\d+){0,2}(?:[-+][\w.+-]+)?|latest|next|lts|beta|alpha|canary)(?![\w-]|\.\w))[^\s@<>"'`(),:;[\]/\\]+/gu)) { const v = m[0].replace(/[.!?]+$/, ''); out.push([m.index, m.index + v.length, v.includes('.', v.indexOf('@')) && !net.isIPv4(v.slice(v.indexOf('@') + 1)) ? '[e-mail]' : '[a login]']); }
  // 1.9.0.22 may be a version. It is one when it says so.
  for (const m of t.matchAll(/(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.]*\d)/g)) if (net.isIPv4(m[0]) && !/^(?:127\.|0\.0\.0\.0$)/.test(m[0]) && !/(?:\bversion[\s:=]*|\bv|@|[a-z]\/)$/i.test(t.slice(Math.max(0, m.index - 12), m.index))) out.push([m.index, m.index + m[0].length, '[an address]']);
  for (const m of t.matchAll(/(?<![\w:.])[0-9a-f:]*:[0-9a-f:]*:[0-9a-f:.]*(?:%\w+)?/gi)) { const v = m[0].replace(/[.:]+$/, (x) => (x === '::' ? x : '')); if (net.isIPv6(v) && !/^(?:::1?|0:0:0:0:0:0:0:1)$/.test(v)) out.push([m.index, m.index + v.length, '[an address]']); }
  return out;
}
/** Folders of a person and of a project. The home folder becomes ~, what lies in our own folder stays, and of the rest only a file is named. In JSON every backslash stands twice. */
function paths(t: string, home: string): Span[] {
  const out: Span[] = [], S = '[\\\\/]', ONE = '(?:/|\\\\{1,2})', name = '[^\\\\/\\s"\'`<>|:]+', begins = `(?:${home.length > 3 ? `${esc(home)}(?=${S}|(?![\\p{L}\\p{N}-]))|` : ''}(?:[A-Za-z]:)?${ONE}(?:home|Users)${ONE}(?:${name}(?: ${name}){0,2}(?=${S})|${name})|(?<![\\p{L}\\p{N}.~])~(?=${S}))`;
  /** What follows a folder. In quotes to their end. Else a space belongs to it only when what comes next looks like a name and a folder ends there. */
  const follows = (at: number, quote: string) => (quote ? /^[^"'`\r\n<>|]*/ : /^(?:[\\/]{1,2}[^\\/\s"'`<>|:()]*(?: [\p{Lu}\d][^\\/\s"'`<>|:()]*){0,3}(?=[\\/]))*(?:[\\/]{1,2}[^\\/\s"'`<>|:()]*)?/u).exec(t.slice(at))![0].replace(quote ? '' : /[.,;!?]+$/, '');
  /** The last part says something only when it is a file. */
  const file = (x: string) => /^[^\\/]*\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(x);
  for (const m of t.matchAll(new RegExp(begins, 'giu'))) {
    const at = m.index + m[0].length, before = t[m.index - 1] ?? '', q = /["'`]/.test(before) && t.indexOf(before, at) > 0 ? before : '', r = follows(at, q).split(/:\d/)[0]!.replace(/[\\/]+$/, ''), lead = /^[\\/]*/.exec(r)![0].length, inside = r.slice(lead).replace(/\\\\/g, '\\'), last = /[\\/]+[^\\/]*$/.exec(r)?.index ?? 0, name1 = r.slice(last).replace(/^[\\/]+/, ''), keep = THEIRS.exec(r.slice(lead))?.[0].length ?? 0, from = lead + (keep ? keep + (/^[\\/]*/.exec(r.slice(lead + keep))![0].length || 0) : 0), to = file(name1) ? last : r.length;
    if (m[0] !== '~') out.push([m.index, at, '~']);
    if (!MINE.test(inside) && to > from && r.length > lead) out.push([at + from, at + to, '…']);
  }
  const rest = (whole: string, at: number) => { const last = whole.lastIndexOf('/'); out.push([at + 1, at + (file(whole.slice(last + 1)) ? last : whole.length), '…']); };
  for (const m of t.matchAll(/(?<![\w.~:/\\\]…-]|file:\/)(?:\/[\w.@+-]+){2,}|(?<=file:\/\/)(?:\/[\w.@+-]+){2,}/g)) if (!SYSTEM.test(m[0]) && !ours(m[0]) && !/^\/(?:home|Users)\//i.test(m[0])) rest(m[0].replace(/[.]+$/, ''), m.index);
  for (const m of t.matchAll(/(?<![\w])[A-Za-z]:[\\/]{1,2}((?:[^\\/\r\n"'`<>|:]+[\\/]{1,2})+)([^\\/\s"'`<>|:]*)/g)) if (!/^[A-Za-z]:[\\/]+(?:Windows|Program Files|Users)/i.test(m[0])) { const from = m.index + m[0].length - m[2]!.length - m[1]!.length, tail = /[\\/]+$/.exec(m[1]!)![0].length; out.push([from, file(m[2]!) ? from + m[1]!.length - tail : m.index + m[0].length, '…']); }
  return out;
}
/** Where our own routes and folders stand. A project called "api" is not meant there. */
const fixed = (t: string): Span[] => [...t.matchAll(/\/(?:api|w)\/[\w./-]+|\/healthz|\/mcp|\.tensorsquare(?:[\\/][\w.+-]+)*/g)].filter((m) => m[0].startsWith('.') || ours(m[0])).map((m) => [m.index, m.index + m[0].length, '']);
function literal(t: string, l: Private[]): Span[] {
  const out: Span[] = [], stays = fixed(t);
  const low = t.toLowerCase();
  for (const { say, by, kind, exact } of l) {
    const w = kind === 'text' ? say.toWellFormed().trim().replace(/[.!?]+$/, '') : say.toWellFormed().trim();
    // Most of what a memory holds is not in this text. A look at its first word is much quicker than the search.
    if (!w || !low.includes(w.split(/[\s_-]+/).find(Boolean)?.toLowerCase() ?? w.toLowerCase())) continue;
    const re = kind === 'text' ? esc(w).replace(/\s+/g, '\\s+') : w.split(/[\s_-]+/).filter(Boolean).map(esc).join('[\\s_-]*');
    if (re) for (const m of t.matchAll(new RegExp(`(?<!${EDGE})${re}(?!${EDGE})`, 'giu'))) if (exact && m[0] !== w && !(m[0] === w.toLowerCase() && /[/\\@._-]/.test((t[m.index - 1] ?? '') + (t[m.index + m[0].length] ?? '')))) continue; else if (by === ALWAYS || !stays.some(([a, b]) => m.index >= a && m.index + m[0].length <= b)) out.push([m.index, m.index + m[0].length, by]);
  }
  return out;
}
/** `home`: the folder of the user it runs as. */
export function mask(input: string, known: Private[], home = ''): Masked {
  const t = input.toWellFormed(), spans = [...secrets(t), ...literal(t, known), ...addresses(t), ...paths(t, home)].filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let text = '', at = 0, n = 0;
  for (let i = 0; i < spans.length;) {
    // What lies over one another goes as one, under the name of the longest.
    let [from, to, by] = spans[i]!, most = to - from;
    for (i++; i < spans.length && spans[i]![0] < to; i++) { const [a, b, w] = spans[i]!; if (b - a > most) { most = b - a; by = w; } to = Math.max(to, b); }
    text += t.slice(at, from) + by;
    at = to;
    n++;
  }
  return { text: text + t.slice(at), n };
}
