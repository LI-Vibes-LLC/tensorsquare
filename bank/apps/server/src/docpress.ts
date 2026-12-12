// Doc Press: documents kept up to date with a code repository. The owner gives a starting document (a file in the
// repository, or pasted Markdown); for each new release (or tag, or when the owner presses), TensorBank reads what
// changed since the version in use (GitHub's compare: commits, files, patches), keeps it as a release record, and queues
// the work (task doc-press): the AI worker proposes section-by-section edits to the document, each grounded in the
// commits or pull requests it rests on, and writes a change brief. TensorBank applies the edits itself, so the new
// version is exactly the old one with those sections changed, and keeps it as a proposal. The owner reads the brief and
// the differences and accepts it (the old version stays, superseded: shown stale) or rejects it.
import MarkdownIt from 'markdown-it';
import type Token from 'markdown-it/lib/token.mjs';
import type { DB } from './db/db.js';
import type { GitHubApi } from './github.js';
import { GitHubError, validRepo } from './github.js';
import { synthesisReadSql } from './agents.js';
import { addEdge, canonicalProject, getRecord, ingestSourceItem, insertRecord, recordIdsIn, setLifecycle, setReviewState, supersedeRecord, syncCitations } from './records.js';
import { findSecrets, findSecretsAcross, redactSecrets, safeErrorText, TooManyToCheck } from './secrets.js';
import { collectionPaused } from './settings.js';
import { admitItem, sourceRule } from './sources.js';
import { newId, nowIso } from './util.js';
import { createWorkItem, currentWorkId, withdrawInvalidPending } from './work.js';

export const DOC_TASK = 'doc-press';
export const DOC_SOURCE = 'doc-press';

export const DOCPRESS_LIMITS = {
  presses: 20,
  nameMax: 80,
  pathMax: 300,
  branchMax: 200,
  /** The largest document kept (characters). */
  docMax: 300_000,
  globs: 40,
  globMax: 200,
  /** A release record: the most of one file's changes shown, and of the whole record. */
  patchMax: 6_000,
  releaseMax: 150_000,
  commitMessageMax: 1_500,
  edits: 60,
  editTextMax: 20_000,
  /** A new heading an edit writes. */
  headingMax: 300,
  /**
   * The longest heading a document may hold, and so the longest name an edit can give a section by (QC382-4): every
   * section of a document kept can be named. Occurrences go as far as a document's sections can.
   */
  sectionMax: 2_000,
  basisMax: 20,
  /** How often a release or tag watch asks GitHub (minutes). */
  checkEveryMin: 15,
  /** A release check reads at most this many pages of releases, and tries this many candidates on the branch. */
  refScanPages: 5,
  refCandidates: 10,
  /** The largest difference worked out (lines changed before x after, once the common start and end are set aside). */
  diffCells: 4_000_000,
};

/** What a press leaves out by default: tests, lockfiles, built and generated files, binaries. */
export const DEFAULT_EXCLUDE = [
  '**/test/**',
  '**/tests/**',
  '**/__tests__/**',
  '*.test.*',
  '*.spec.*',
  '*.snap',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  '*.lock',
  '**/dist/**',
  '**/build/**',
  '**/node_modules/**',
  '**/vendor/**',
  '*.min.*',
  '*.map',
  '*.png',
  '*.jpg',
  '*.jpeg',
  '*.gif',
  '*.ico',
  '*.svg',
  '*.pdf',
  '*.zip',
  '*.woff',
  '*.woff2',
];

export class DocPressError extends Error {
  constructor(
    message: string,
    readonly code: 'not_found' | 'invalid' | 'conflict' | 'upstream' = 'invalid',
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Paths

/**
 * A glob as a test of a repository path: `**` any folders, `*` any characters within one name, `?` one. A glob without
 * a slash matches a file's name in any folder (as .gitignore reads it). Matched by a table over the pattern's parts and
 * the path's characters, never by backtracking: a pattern costs at most its parts times the path's length, whatever it
 * is (QC373-5).
 */
type GlobPart = { kind: 'lit'; ch: string } | { kind: 'one' } | { kind: 'star' } | { kind: 'any' } | { kind: 'dirs' };

function globParts(g: string): GlobPart[] {
  const parts: GlobPart[] = [];
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === '*' && g[i + 1] === '*') {
      i++;
      if (g[i + 1] === '/') {
        i++;
        parts.push({ kind: 'dirs' }); // `**/`: no folder, or any folders
      } else parts.push({ kind: 'any' }); // `**`: anything, slashes included
    } else if (c === '*') parts.push({ kind: 'star' });
    else if (c === '?') parts.push({ kind: 'one' });
    else parts.push({ kind: 'lit', ch: c });
  }
  return parts;
}

/** Whether the parts match the whole text: dp[j] says the parts from i on match text from j on, built from the end. */
function partsMatch(parts: GlobPart[], text: string): boolean {
  const n = text.length;
  let next = new Uint8Array(n + 1);
  next[n] = 1; // no parts left: only the empty rest matches
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]!;
    const cur = new Uint8Array(n + 1);
    if (p.kind === 'lit' || p.kind === 'one') {
      for (let j = 0; j < n; j++) cur[j] = next[j + 1]! && (p.kind === 'one' ? text[j] !== '/' : text[j] === p.ch) ? 1 : 0;
    } else if (p.kind === 'star' || p.kind === 'any') {
      cur[n] = next[n]!;
      for (let j = n - 1; j >= 0; j--) cur[j] = next[j]! || ((p.kind === 'any' || text[j] !== '/') && cur[j + 1]!) ? 1 : 0;
    } else {
      // `**/`: nothing, or up to and including some later slash.
      let afterSlash = 0;
      cur[n] = next[n]!;
      for (let j = n - 1; j >= 0; j--) {
        if (text[j] === '/' && next[j + 1]) afterSlash = 1;
        cur[j] = next[j]! || afterSlash ? 1 : 0;
      }
    }
    next = cur;
  }
  return next[0] === 1;
}

export function globMatcher(globs: string[]): (path: string) => boolean {
  const compiled = globs.map((g) => ({ parts: globParts(g), anywhere: !g.includes('/') }));
  return (path) => compiled.some((c) => partsMatch(c.parts, c.anywhere ? path.slice(path.lastIndexOf('/') + 1) : path));
}

function cleanGlobs(v: unknown, what: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > DOCPRESS_LIMITS.globs) throw new DocPressError(`${what}: at most ${DOCPRESS_LIMITS.globs} patterns.`);
  const out: string[] = [];
  for (const raw of v) {
    if (typeof raw !== 'string') throw new DocPressError(`${what}: each pattern is text.`);
    const g = raw.trim().replace(/^\/+/, '');
    if (!g) continue;
    if (g.length > DOCPRESS_LIMITS.globMax || /[\0-\x1f]/.test(g)) throw new DocPressError(`${what}: a pattern is too long or has control characters.`);
    if ((g.match(/\*/g) ?? []).length > 8) throw new DocPressError(`${what}: a pattern has too many wildcards.`);
    if (findSecrets(g).length) throw new DocPressError(`${what} must not contain a credential.`);
    out.push(g);
  }
  return [...new Set(out)];
}

/** A file path in a repository, as GitHub names them. */
function validPath(p: string): boolean {
  // (Never one spelling a credential: paths are stored and shown, QC373-3.)
  if (findSecrets(p).length) return false;
  return p.length > 0 && p.length <= DOCPRESS_LIMITS.pathMax && !/[\0-\x1f\\]/.test(p) && !p.startsWith('/') && !p.split('/').some((s) => s === '' || s === '.' || s === '..');
}

/** A branch or tag name as git allows them (the common subset). */
function validRef(r: string): boolean {
  if (findSecrets(r).length) return false;
  return r.length > 0 && r.length <= DOCPRESS_LIMITS.branchMax && /^[A-Za-z0-9._/-]+$/.test(r) && !r.includes('..') && !r.startsWith('/') && !r.endsWith('/') && !r.endsWith('.lock');
}

/** The GitHub calls Doc Press makes, through guarded(). */
type Reader = Pick<GitHubApi, 'get' | 'sealed'>;

/**
 * A GitHub client that makes each request only while collection, the doc-press source and the token it was made with
 * still allow it (collectStop), checked just before every request: one answered after a pause, the source turned off or
 * GitHub disconnected makes no further one (QC374-4). The transactions that store what came back check again.
 */
function guarded(db: DB, api: GitHubApi): Reader {
  return {
    sealed: api.sealed,
    get: <T,>(path: string) => {
      const stop = collectStop(db, api);
      return stop ? Promise.reject(new DocPressError(stop, 'conflict')) : api.get<T>(path);
    },
  };
}

const SHA = /^[0-9a-f]{40}$/;
const enc = encodeURIComponent;

// ---------------------------------------------------------------------------------------------------------------
// GitHub

async function defaultBranch(api: Reader, repo: string): Promise<string> {
  const { data } = await api.get<{ default_branch?: unknown }>(`/repos/${repo}`);
  if (typeof data.default_branch !== 'string' || !validRef(data.default_branch)) throw new DocPressError('GitHub gave no default branch for that repository.', 'upstream');
  return data.default_branch;
}

/** The commit a branch or tag points at now. */
async function commitOf(api: Reader, repo: string, ref: string): Promise<string> {
  const { data } = await api.get<{ sha?: unknown }>(`/repos/${repo}/commits/${enc(ref)}`);
  if (typeof data.sha !== 'string' || !SHA.test(data.sha)) throw new DocPressError(`GitHub gave no commit for ${ref}.`, 'upstream');
  return data.sha;
}

/** A text file of the repository at a commit (up to the document limit), as UTF-8. */
async function fileText(api: Reader, repo: string, path: string, sha: string): Promise<string> {
  const { data } = await api.get<{ type?: unknown; encoding?: unknown; content?: unknown; size?: unknown }>(`/repos/${repo}/contents/${path.split('/').map(enc).join('/')}?ref=${sha}`);
  if (data.type !== 'file') throw new DocPressError('That path is not a file in the repository.', 'not_found');
  if (typeof data.size === 'number' && data.size > DOCPRESS_LIMITS.docMax * 4) throw new DocPressError('That file is too large for a document.');
  if (data.encoding !== 'base64' || typeof data.content !== 'string') throw new DocPressError('GitHub did not return that file’s text (it may be too large).', 'upstream');
  const bytes = Buffer.from(data.content, 'base64');
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  if (text.includes('\u0000') || text.includes('�')) throw new DocPressError('That file is not UTF-8 text.');
  if (text.length > DOCPRESS_LIMITS.docMax) throw new DocPressError(`A document is at most ${DOCPRESS_LIMITS.docMax.toLocaleString('en-US')} characters.`);
  // Kept with LF line endings, as a pasted document is (QC376-1).
  return text.replace(/\r\n?/g, '\n');
}

/**
 * A request about one release or tag, null when GitHub has no such thing (404, 422: a tag removed since it was listed);
 * any other failure (the token refused, a rate limit, collection stopped) still ends the scan.
 */
async function missingOk<T>(f: () => Promise<T>): Promise<T | null> {
  try {
    return await f();
  } catch (err) {
    if (err instanceof GitHubError && (err.status === 404 || err.status === 422)) return null;
    throw err;
  }
}

/** Whether a commit is on a branch (the branch's latest commit is it, or comes after it). */
async function onBranch(api: Reader, repo: string, sha: string, branch: string): Promise<boolean> {
  const { data } = await api.get<{ status?: unknown }>(`/repos/${repo}/compare/${sha}...${enc(branch)}`);
  return data.status === 'identical' || data.status === 'ahead';
}

/**
 * The newest release (not a draft or prerelease) or tag on the press's branch, and the commit it names (QC376-2: one
 * made on another branch is passed over for the next). Releases are read a page at a time, past prereleases, up to
 * refScanPages pages (QC376-4); `limit` says the scan stopped there without finding one.
 */
async function latestRef(api: Reader, repo: string, trigger: 'release' | 'tag', branch: string): Promise<{ sha: string; label: string } | { limit: string } | null> {
  let tried = 0;
  let unreadable = 0;
  if (trigger === 'release') {
    let path: string | null = `/repos/${repo}/releases?per_page=30`;
    for (let page = 0; path && page < DOCPRESS_LIMITS.refScanPages; page++) {
      const res: { data: { tag_name?: unknown; draft?: unknown; prerelease?: unknown }[]; next: string | null } = await api.get(path);
      for (const r of res.data) {
        if (r.draft === true || r.prerelease === true || typeof r.tag_name !== 'string' || !validRef(r.tag_name)) continue;
        if (++tried > DOCPRESS_LIMITS.refCandidates) return { limit: `None of the newest ${DOCPRESS_LIMITS.refCandidates} releases is on ${branch}.` };
        // A release whose tag can't be found or compared (removed since) is passed over for the next (QC377-4).
        const sha = await missingOk(() => commitOf(api, repo, r.tag_name as string));
        if (sha === null) {
          unreadable++;
          continue;
        }
        const on = await missingOk(() => onBranch(api, repo, sha, branch));
        if (on === null) unreadable++;
        else if (on) return { sha, label: r.tag_name.slice(0, 100) };
      }
      path = res.next;
    }
    if (path) return { limit: `No release on ${branch} in the newest ${DOCPRESS_LIMITS.refScanPages * 30} releases.` };
    return unreadable ? { limit: `${unreadable} release${unreadable === 1 ? '' : 's'} could not be read (a removed tag?), and no other is on ${branch}.` } : null;
  }
  const { data } = await api.get<{ name?: unknown; commit?: { sha?: unknown } }[]>(`/repos/${repo}/tags?per_page=30`);
  for (const t of data) {
    if (typeof t.name !== 'string' || !validRef(t.name) || typeof t.commit?.sha !== 'string' || !SHA.test(t.commit.sha)) continue;
    if (++tried > DOCPRESS_LIMITS.refCandidates) return { limit: `None of the newest ${DOCPRESS_LIMITS.refCandidates} tags is on ${branch}.` };
    const on = await missingOk(() => onBranch(api, repo, t.commit!.sha as string, branch));
    if (on === null) unreadable++;
    else if (on) return { sha: t.commit.sha, label: t.name.slice(0, 100) };
  }
  return null;
}

export interface CompareFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch: string | null;
}

export interface Compare {
  status: string;
  ahead_by: number;
  behind_by: number;
  commits: { sha: string; date: string | null; author: string | null; message: string }[];
  files: CompareFile[];
}

async function compare(api: Reader, repo: string, base: string, head: string): Promise<Compare> {
  const { data } = await api.get<{
    status?: unknown;
    ahead_by?: unknown;
    behind_by?: unknown;
    commits?: { sha?: unknown; author?: { login?: unknown } | null; commit?: { message?: unknown; author?: { date?: unknown } | null } }[];
    files?: { filename?: unknown; status?: unknown; additions?: unknown; deletions?: unknown; patch?: unknown }[];
  }>(`/repos/${repo}/compare/${base}...${head}`);
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  return {
    status: typeof data.status === 'string' ? data.status : 'unknown',
    ahead_by: n(data.ahead_by),
    behind_by: n(data.behind_by),
    commits: (data.commits ?? [])
      .filter((c) => typeof c.sha === 'string' && SHA.test(c.sha))
      .map((c) => ({
        sha: c.sha as string,
        date: typeof c.commit?.author?.date === 'string' ? c.commit.author.date.slice(0, 10) : null,
        author: typeof c.author?.login === 'string' && /^[A-Za-z0-9-]{1,39}$/.test(c.author.login) ? c.author.login : null,
        message: typeof c.commit?.message === 'string' ? c.commit.message : '',
      })),
    files: (data.files ?? [])
      .filter((f) => typeof f.filename === 'string' && validPath(f.filename))
      .map((f) => ({ filename: f.filename as string, status: typeof f.status === 'string' ? f.status.slice(0, 20) : 'changed', additions: n(f.additions), deletions: n(f.deletions), patch: typeof f.patch === 'string' ? f.patch : null })),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The release record

/** A fence longer than any run of backticks in the text, so a patch can't end its block early. */
function fenceFor(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  return '`'.repeat(longest + 1);
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n… [${(s.length - n).toLocaleString('en-US')} more characters not shown]` : s);

/** Issue and pull request numbers commit messages name (#12). */
export function namedNumbers(messages: string[]): number[] {
  const out = new Set<number>();
  for (const m of messages) for (const x of m.matchAll(/(?:^|[\s(,[])#(\d{1,7})\b/g)) out.add(Number(x[1]));
  return [...out].sort((a, b) => a - b);
}

/**
 * What changed between two commits, as Markdown: the commits (short id, date, author, message), the issues and pull
 * requests they name, every file changed, and the changes themselves for files the press reads (its include and exclude
 * patterns). Every text from GitHub is redacted whole before it is cut short (a credential cut in half no longer looks
 * like one, QC373-2), and the record is kept within its limit as a whole: the commits and the file list each have a
 * share, so the code changes always keep the rest (QC373-9); what doesn't fit is named.
 */
export function renderRelease(repo: string, from: string, to: string, c: Compare, reads: (path: string) => boolean): { title: string; body: string } {
  const clean = (s: string) => redactSecrets(s).text;
  const max = DOCPRESS_LIMITS.releaseMax;
  // Each file's patterns tested once (CQ374-2).
  const read = new Map(c.files.map((f) => [f.filename, reads(f.filename)]));
  const shown = c.files.filter((f) => read.get(f.filename));
  const head = [
    `# ${repo}: ${from} → ${to}`,
    '',
    `*${c.commits.length} commit${c.commits.length === 1 ? '' : 's'}, ${c.files.length} file${c.files.length === 1 ? '' : 's'} changed; ${shown.length} read for the document, ${c.files.length - shown.length} left out by its patterns.*`,
  ].join('\n');
  // The commits: each subject, and its message's body while their share lasts; past it, subjects alone; past that, a count.
  const commitBudget = Math.floor(max * 0.35);
  const commits: string[] = ['', '## Commits', ''];
  let used = 0;
  let unlisted = 0;
  for (const k of c.commits) {
    const [first, ...rest] = clean(k.message.trim()).split('\n');
    const line = `- \`${k.sha.slice(0, 7)}\`${k.date ? ` ${k.date}` : ''}${k.author ? ` @${k.author}` : ''}: ${(first ?? '').slice(0, 300)}`;
    const more = rest.join('\n').trim();
    const body = more ? clip(more, DOCPRESS_LIMITS.commitMessageMax).split('\n').map((l) => `  ${l}`) : [];
    const full = [line, ...body].join('\n').length + 1;
    if (used + full <= commitBudget) {
      commits.push(line, ...body);
      used += full;
    } else if (used + line.length + 1 <= commitBudget) {
      commits.push(line);
      used += line.length + 1;
    } else unlisted++;
  }
  if (unlisted) commits.push(`- *…and ${unlisted} more commit${unlisted === 1 ? '' : 's'} not listed (the record's limit).*`);
  const named = namedNumbers(c.commits.map((k) => k.message));
  if (named.length) commits.push('', '## Issues and pull requests named', '', named.map((n) => `#${n}`).join(', ').slice(0, 4000));
  // The file list, within its share.
  const fileBudget = Math.floor(max * 0.15);
  const files: string[] = ['', '## Files changed', '', '| Status | File | + | − |', '| --- | --- | --- | --- |'];
  let fileSize = 0;
  let filesUnlisted = 0;
  for (const f of c.files) {
    const row = `| ${f.status} | ${f.filename.replace(/\|/g, '\\|')}${read.get(f.filename) ? '' : ' (left out)'} | ${f.additions} | ${f.deletions} |`;
    if (fileSize + row.length + 1 > fileBudget) {
      filesUnlisted++;
      continue;
    }
    files.push(row);
    fileSize += row.length + 1;
  }
  if (filesUnlisted) files.push('', `*…and ${filesUnlisted} more file${filesUnlisted === 1 ? '' : 's'} not listed.*`);
  // The changes: whatever is left of the limit, less room for saying what doesn't fit.
  const lines = [head, ...commits, ...files, '', '## Changes'];
  let size = lines.join('\n').length;
  const room = max - 4_500;
  const notShown: string[] = [];
  for (const f of shown) {
    if (!f.patch) {
      notShown.push(`${f.filename} (no text changes: binary, renamed or too large for GitHub to show)`);
      continue;
    }
    const patch = clip(clean(f.patch), DOCPRESS_LIMITS.patchMax);
    const fence = fenceFor(patch);
    const block = `\n### ${f.filename} (${f.status}, +${f.additions} −${f.deletions})\n\n${fence}diff\n${patch}\n${fence}`;
    if (size + block.length > room) {
      notShown.push(f.filename);
      continue;
    }
    lines.push(block);
    size += block.length;
  }
  if (notShown.length) lines.push('', `*Changes not shown (the record's limit): ${notShown.join(', ').slice(0, 4000)}*`);
  return { title: clean(`${repo}: ${from} → ${to}`).slice(0, 200), body: lines.join('\n') };
}

// ---------------------------------------------------------------------------------------------------------------
// Sections and edits

export interface Section {
  /** The heading line as written ("## Exports"), or null for what comes before the first heading. */
  heading: string | null;
  /** Its text without the #s ("Exports"); '' for the preamble. */
  name: string;
  level: number;
  /** Where it starts (its heading line) and ends (the next heading, or the end), as offsets. */
  start: number;
  end: number;
}

/** CommonMark with tables (markdown-it's default preset); raw HTML is parsed as HTML blocks, as the screens do. */
const markdown = new MarkdownIt({ html: true });

/**
 * A document's sections, found by a CommonMark parser (markdown-it): every heading at the top level of the document
 * (`#` or underlined, any spelling CommonMark allows; not one inside a quote, a list or an HTML block, which belongs
 * to that block) starts a section that runs to the next one. Sections are spans of the document's own text, from the
 * start of the heading's first line, so what isn't edited is kept byte for byte. Parsing is linear in the document.
 */
export function splitSections(md: string): Section[] {
  // Where each line starts. markdown-it counts lines after turning \r\n and \r into \n, so split the same way.
  const lineStarts = [0];
  const lineEnds: number[] = [];
  const newline = /\r\n|\r|\n/g;
  for (let m = newline.exec(md); m; m = newline.exec(md)) {
    lineEnds.push(m.index);
    lineStarts.push(m.index + m[0].length);
  }
  lineEnds.push(md.length);
  const tokens = markdown.parse(md, {});
  const heads: { start: number; end: number; level: number; name: string }[] = [];
  tokens.forEach((t, i) => {
    if (t.type !== 'heading_open' || t.level !== 0 || !t.map) return;
    const [first, after] = t.map;
    heads.push({
      start: lineStarts[first] ?? md.length,
      end: lineEnds[Math.max(first, after - 1)] ?? md.length,
      level: Number(t.tag.slice(1)),
      name: plainText(tokens[i + 1]?.children ?? []).replace(/\s+/g, ' ').trim(),
    });
  });
  const out: Section[] = [];
  const first = heads[0]?.start ?? md.length;
  // The text before the first heading, when there is any; an empty document is all preamble, so an edit can still give
  // it text or add a section (QC381-3).
  if (first > 0 || md.length === 0) out.push({ heading: null, name: '', level: 0, start: 0, end: first });
  heads.forEach((h, i) => {
    // trimEnd, not a pattern: /\s+$/ retries from every space of a long run inside the line (QC378-1).
    out.push({ heading: md.slice(h.start, h.end).trimEnd(), name: h.name, level: h.level, start: h.start, end: heads[i + 1]?.start ?? md.length });
  });
  return out;
}

/** Inline tokens' text as a reader sees it (a heading's words, its code, link text and image descriptions included). */
function plainText(tokens: readonly Token[]): string {
  return tokens
    .map((t) => {
      if (t.type === 'text' || t.type === 'text_special' || t.type === 'code_inline') return t.content;
      if (t.type === 'softbreak' || t.type === 'hardbreak') return ' ';
      if (t.type === 'image') return plainText(t.children ?? []);
      return '';
    })
    .join('');
}

export interface EditInput {
  section: string;
  occurrence?: number | undefined;
  action: 'replace' | 'insert_after' | 'delete';
  heading?: string | undefined;
  text?: string | undefined;
  basis: string[];
}

const HEADING = /^#{1,6}[ \t]+\S.*$/;

/**
 * The section an edit names: by its name as the screen shows it ("API #"), or by its heading text exactly as the
 * document has it, with or without its #s ("## API \#", "API \#"; runs of spaces as one), compared with the
 * document's own heading, never read apart from the document (a reference link means something only there: QC379-1). A name that means one section read
 * one way and another read the other is refused, not guessed (QC378-3). Errors never repeat what was sent (it could be
 * anything, a credential included: QC373-1).
 */
function findSection(index: SectionIndex, name: string, occurrence: number | undefined): { section?: Section; error?: string } {
  const said = oneLine(name);
  if (said === '') return index.preamble ? { section: index.preamble } : { error: 'the document has no text before its first heading.' };
  // Read three ways: the name as shown, the heading line as written, and its text as written without the #s.
  const readings = [index.byName.get(said), index.byLine.get(said), index.byText.get(said)].filter((r): r is Section[] => !!r?.length);
  const hits = readings[0] ?? [];
  // Each reading keeps the document's order, so the same sections means the same list, compared in one pass (QC380-1).
  if (readings.some((r) => r.length !== hits.length || r.some((s, k) => s !== hits[k]))) {
    return { error: 'that names one section read one way and another read another way: give the heading line exactly as the document has it.' };
  }
  if (!hits.length) return { error: 'there is no section with that heading (copy it exactly as the document has it).' };
  if (hits.length > 1 && occurrence === undefined) return { error: `${hits.length} sections have that heading: say which with occurrence (1 is the first).` };
  const s = hits[(occurrence ?? 1) - 1];
  return s ? { section: s } : { error: `only ${hits.length} section${hits.length === 1 ? ' has' : 's have'} that heading.` };
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** A document's heading sections under each of their three readings, in document order, built once per edit list (QC380-1). */
interface SectionIndex {
  preamble: Section | undefined;
  byName: Map<string, Section[]>;
  byLine: Map<string, Section[]>;
  byText: Map<string, Section[]>;
}

function indexSections(sections: Section[]): SectionIndex {
  const index: SectionIndex = { preamble: sections.find((s) => s.heading === null), byName: new Map(), byLine: new Map(), byText: new Map() };
  const put = (m: Map<string, Section[]>, k: string, s: Section) => {
    const list = m.get(k);
    if (list) list.push(s);
    else m.set(k, [s]);
  };
  for (const s of sections) {
    if (s.heading === null) continue;
    put(index.byName, s.name, s);
    put(index.byLine, oneLine(s.heading), s);
    put(index.byText, headingText(s.heading), s);
  }
  return index;
}

/** A heading's text as written, without its #s (and closing #s) or its underline. Scanned, not matched by a pattern that could backtrack. */
function headingText(heading: string): string {
  const lines = heading.split(/\r\n|\r|\n/);
  if (lines.length > 1) return oneLine(lines.slice(0, -1).join(' '));
  const t = heading.trimEnd().replace(/^ {0,3}#{1,6}/, '');
  let e = t.length;
  while (e > 0 && t[e - 1] === '#') e--;
  return oneLine(e === 0 || (e < t.length && (t[e - 1] === ' ' || t[e - 1] === '\t')) ? t.slice(0, e) : t);
}

/**
 * An edit's text as written, set in its section: blank lines before and whitespace after dropped, but never a line's
 * own indentation (an indented code block stays one: QC379-3).
 */
function bodyText(text: string): string {
  return text.replace(/^(?:[ \t]*\n)+/, '').trimEnd();
}

/** Every string an edit list holds, for checking it for credentials before anything else reads it. */
function editStrings(raw: unknown[]): string[] {
  const out: string[] = [];
  for (const e of raw) {
    if (!e || typeof e !== 'object') continue;
    const x = e as Record<string, unknown>;
    for (const k of ['section', 'heading', 'text', 'action'] as const) if (typeof x[k] === 'string') out.push(x[k] as string);
    if (Array.isArray(x.basis)) for (const b of x.basis) if (typeof b === 'string') out.push(b);
  }
  return out;
}

/**
 * The worker's edits checked against the document and the release, and the new document they make: TensorBank applies
 * them, so nothing else in the document changes: every section not edited is kept byte for byte, only the edited ones
 * (and the blank line around them) written anew (QC373-6). Each names an existing section, says what it does, and
 * rests on at least one commit (its id, 7 characters or more) or issue/pull request number (#12) of the release. A
 * credential anywhere refuses the list before any of it is read, and no error repeats what was sent (QC373-1).
 */
export function applyEdits(doc: string, raw: unknown, release: { shas: string[]; numbers: number[] }): { text: string; changed: string[]; errors: string[]; texts: string[] } {
  const errors: string[] = [];
  const texts: string[] = [];
  if (!Array.isArray(raw)) return { text: doc, changed: [], errors: ['edits must be a list (an empty list when the document needs no change).'], texts };
  if (raw.length > DOCPRESS_LIMITS.edits) return { text: doc, changed: [], errors: [`At most ${DOCPRESS_LIMITS.edits} edits.`], texts };
  const strings = editStrings(raw);
  const found = findSecrets(strings.join('\n'));
  if (found.length) return { text: doc, changed: [], errors: [`The edits contain ${[...new Set(found)].join(' and ')}. Remove it and submit again.`], texts };
  const sections = splitSections(doc);
  const index = indexSections(sections);
  // Per section: what replaces it (or null when deleted), and what goes after it, in order.
  const replaced = new Map<Section, string | null>();
  const after = new Map<Section, string[]>();
  const changed: string[] = [];
  raw.forEach((e: unknown, i) => {
    const at = `edits[${i}]`;
    if (!e || typeof e !== 'object') return void errors.push(`${at} must be an object.`);
    const x = e as Partial<EditInput>;
    if (typeof x.section !== 'string' || x.section.length > DOCPRESS_LIMITS.sectionMax) return void errors.push(`${at}.section must name a section (its heading's text).`);
    if (x.occurrence !== undefined && (!Number.isInteger(x.occurrence) || x.occurrence < 1 || x.occurrence > DOCPRESS_LIMITS.docMax)) return void errors.push(`${at}.occurrence must be 1 or more.`);
    if (x.action !== 'replace' && x.action !== 'insert_after' && x.action !== 'delete') return void errors.push(`${at}.action must be replace, insert_after or delete.`);
    if (!Array.isArray(x.basis) || x.basis.length < 1 || x.basis.length > DOCPRESS_LIMITS.basisMax) return void errors.push(`${at}.basis must list 1-${DOCPRESS_LIMITS.basisMax} commits (their ids) or #numbers of this release that the change rests on.`);
    x.basis.forEach((b, j) => {
      const s = typeof b === 'string' ? b.trim() : '';
      const num = /^#(\d{1,7})$/.exec(s);
      const ok = num ? release.numbers.includes(Number(num[1])) : /^[0-9a-f]{7,40}$/i.test(s) && release.shas.some((sha) => sha.startsWith(s.toLowerCase()));
      if (!ok) errors.push(`${at}.basis[${j}] is not a commit (7 or more characters of its id) or #number of this release.`);
    });
    const hit = findSection(index, x.section, x.occurrence);
    if (!hit.section) return void errors.push(`${at}: ${hit.error}`);
    const s = hit.section;
    const text = typeof x.text === 'string' ? x.text.replace(/\r\n?/g, '\n') : undefined;
    if (text !== undefined && text.length > DOCPRESS_LIMITS.editTextMax) return void errors.push(`${at}.text must be at most ${DOCPRESS_LIMITS.editTextMax} characters.`);
    const heading = typeof x.heading === 'string' ? x.heading.trim() : undefined;
    if (heading !== undefined && (heading.length > DOCPRESS_LIMITS.headingMax || !HEADING.test(heading))) return void errors.push(`${at}.heading must be one Markdown heading line (## Name).`);
    if (text !== undefined) texts.push(text);
    if (heading !== undefined) texts.push(heading);
    if (x.action === 'insert_after') {
      if (!heading || text === undefined) return void errors.push(`${at}: insert_after needs the new section's heading and text.`);
      after.set(s, [...(after.get(s) ?? []), `${heading}\n\n${bodyText(text)}\n`]);
      changed.push(`added ${heading.replace(/^#+\s*/, '')}`);
      return;
    }
    if (replaced.has(s)) return void errors.push(`${at}: that section is already changed by another edit; make it one edit.`);
    if (x.action === 'delete') {
      if (text !== undefined || heading !== undefined) return void errors.push(`${at}: delete takes no text or heading.`);
      replaced.set(s, null);
      changed.push(`removed ${s.name || '(the start)'}`);
      return;
    }
    if (text === undefined) return void errors.push(`${at}: replace needs the section's new text.`);
    if (s.heading === null && heading !== undefined) return void errors.push(`${at}: the text before the first heading has no heading to change.`);
    const head = s.heading === null ? '' : `${heading ?? s.heading}\n\n`;
    replaced.set(s, `${head}${bodyText(text)}\n`);
    changed.push(`changed ${s.name || '(the start)'}`);
  });
  if (errors.length) return { text: doc, changed: [], errors, texts };
  // Untouched sections go in exactly as they are; a written one is set off by a blank line from what it follows and
  // what follows it.
  let out = '';
  let lastWritten = false;
  const put = (piece: string, written: boolean) => {
    if (!piece) return;
    if (out && (written || lastWritten)) out = out.endsWith('\n\n') ? out : out.endsWith('\n') ? `${out}\n` : `${out}\n\n`;
    out += piece;
    lastWritten = written;
  };
  for (const s of sections) {
    const r = replaced.get(s);
    if (r === undefined) put(doc.slice(s.start, s.end), false);
    else if (r !== null) put(r, true);
    for (const a of after.get(s) ?? []) put(a, true);
  }
  if (out.length > DOCPRESS_LIMITS.docMax) return { text: doc, changed: [], errors: [`The new document would be over ${DOCPRESS_LIMITS.docMax.toLocaleString('en-US')} characters.`], texts };
  return { text: out, changed, errors: [], texts };
}

// ---------------------------------------------------------------------------------------------------------------
// Presses

export interface PressRow {
  id: string;
  name: string;
  repo: string;
  doc_path: string | null;
  branch: string;
  trigger: 'release' | 'tag' | 'manual';
  include: string;
  exclude: string;
  project: string | null;
  status: 'active' | 'paused';
  current_record_id: string | null;
  current_version: number;
  base_ref: string;
  base_label: string;
  last_checked_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface RunRow {
  id: string;
  press_id: string;
  from_record_id: string;
  /** The version in use's revision the proposal was written from (QC373-7). */
  from_revision_id: string | null;
  base_ref: string;
  base_label: string;
  head_ref: string;
  head_label: string;
  commits: string;
  numbers: string;
  release_record_id: string | null;
  work_id: string | null;
  status: 'pending' | 'proposed' | 'accepted' | 'rejected' | 'nochange' | 'withdrawn';
  version: number | null;
  version_record_id: string | null;
  brief_record_id: string | null;
  changes: string | null;
  created_at: string;
  decided_at: string | null;
}

export function getPress(db: DB, id: string): PressRow {
  const p = db.prepare('SELECT * FROM doc_presses WHERE id = ?').get(id) as PressRow | undefined;
  if (!p) throw new DocPressError('No such press.', 'not_found');
  return p;
}

export function getRun(db: DB, id: string): RunRow {
  const r = db.prepare('SELECT * FROM doc_press_runs WHERE id = ?').get(id) as RunRow | undefined;
  if (!r) throw new DocPressError('No such run.', 'not_found');
  return r;
}

function cleanName(v: unknown): string {
  if (typeof v !== 'string' || !v.trim() || v.trim().length > DOCPRESS_LIMITS.nameMax) throw new DocPressError(`The name is 1-${DOCPRESS_LIMITS.nameMax} characters.`);
  if (findSecrets(v).length) throw new DocPressError('The name must not contain a credential.');
  // It goes to the AI worker and into each version's title, where a record id would pass on what it names (QC381-1).
  if (recordIdsIn(v).length) throw new DocPressError('The name must not name a TensorBank record.');
  return v.trim();
}

function cleanProject(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.trim().length > 80 || findSecrets(v).length) throw new DocPressError('That project name is not allowed.');
  return v.trim() || null;
}

/**
 * Why a document can't be pressed as it is, or null: every section must be nameable by an edit (QC382-4), whether the
 * document is a starting one, a proposal assembled from edits, or a proposal the owner edited (QC383-15).
 */
export function docHeadingError(text: string): string | null {
  return splitSections(text).some((s) => s.heading !== null && s.heading.length > DOCPRESS_LIMITS.sectionMax)
    ? `A heading in the document is over ${DOCPRESS_LIMITS.sectionMax.toLocaleString('en-US')} characters; shorten it first.`
    : null;
}

/** The document as a press keeps it: version 1 (or a new start) as a source record of its own. */
function storeDoc(db: DB, press: { id: string; name: string; project: string | null }, version: number, text: string, observedAt: string): string {
  const tooLong = docHeadingError(text);
  if (tooLong) throw new DocPressError(tooLong);
  const out = ingestSourceItem(db, {
    source: DOC_SOURCE,
    sourceRef: `docpress:${press.id}:v${version}`,
    type: 'document',
    title: `${press.name} v${version}`,
    bodyMd: text,
    project: press.project,
    tags: ['doc-press'],
    observedAt,
  });
  return out.recordId;
}

export interface PressInput {
  name: string;
  repo: string;
  path?: string | null | undefined;
  text?: string | null | undefined;
  branch?: string | null | undefined;
  trigger: 'release' | 'tag' | 'manual';
  include?: string[] | null | undefined;
  exclude?: string[] | null | undefined;
  project?: string | null | undefined;
}

/**
 * A new press: the starting document (the file at the branch's latest commit, or the Markdown given) kept as version 1,
 * up to date with that commit; releases after it are pressed.
 */
export async function createPress(db: DB, raw: GitHubApi, input: PressInput): Promise<PressRow> {
  const api = guarded(db, raw);
  const name = cleanName(input.name);
  if (!validRepo(input.repo)) throw new DocPressError('A repository is owner/name.');
  if (!['release', 'tag', 'manual'].includes(input.trigger)) throw new DocPressError('Press on a release, a tag, or only when you ask.');
  const path = input.path ? input.path.trim().replace(/^\/+/, '') : null;
  if (path && !validPath(path)) throw new DocPressError('That is not a file path in the repository.');
  if (!path && !input.text?.trim()) throw new DocPressError('Give the document: a file in the repository, or its Markdown.');
  if (path && input.text?.trim()) throw new DocPressError('Give the document as a file or as Markdown, not both.');
  if (input.text && input.text.length > DOCPRESS_LIMITS.docMax) throw new DocPressError(`A document is at most ${DOCPRESS_LIMITS.docMax.toLocaleString('en-US')} characters.`);
  const include = cleanGlobs(input.include, 'Read only');
  const exclude = input.exclude === undefined || input.exclude === null ? DEFAULT_EXCLUDE : cleanGlobs(input.exclude, 'Leave out');
  const project = cleanProject(input.project);
  if ((db.prepare('SELECT COUNT(*) AS n FROM doc_presses').get() as { n: number }).n >= DOCPRESS_LIMITS.presses) throw new DocPressError(`At most ${DOCPRESS_LIMITS.presses} presses.`, 'conflict');
  if (input.branch?.trim() && !validRef(input.branch.trim())) throw new DocPressError('That is not a branch name.');
  const stop = collectStop(db, api);
  if (stop) throw new DocPressError(stop, 'conflict');
  const branch = input.branch?.trim() || (await defaultBranch(api, input.repo));
  if (!validRef(branch)) throw new DocPressError('That is not a branch name.');
  const head = await commitOf(api, input.repo, branch);
  const text = path ? await fileText(api, input.repo, path, head) : input.text!.replace(/\r\n?/g, '\n');
  return db.transaction(() => {
    // As things are after GitHub answered (QC373-4, QC373-8).
    const after = collectStop(db, api);
    if (after) throw new DocPressError(after, 'conflict');
    const refused = admitted(db, project, text.length);
    if (refused) throw new DocPressError(`Sources (doc-press) leaves this document out: ${refused}`, 'conflict');
    if ((db.prepare('SELECT COUNT(*) AS n FROM doc_presses').get() as { n: number }).n >= DOCPRESS_LIMITS.presses) throw new DocPressError(`At most ${DOCPRESS_LIMITS.presses} presses.`, 'conflict');
    const id = newId('dpr');
    const now = nowIso();
    const recordId = storeDoc(db, { id, name, project }, 1, text, now);
    db.prepare(
      `INSERT INTO doc_presses (id, name, repo, doc_path, branch, trigger, include, exclude, project, status, current_record_id, current_version, base_ref, base_label, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, 1, ?, ?, ?, ?)`,
    ).run(id, name, input.repo, path, branch, input.trigger, JSON.stringify(include), JSON.stringify(exclude), project, recordId, head, head.slice(0, 7), now, now);
    return getPress(db, id);
  })();
}

export function updatePress(db: DB, id: string, patch: { name?: string; trigger?: string; include?: string[] | null; exclude?: string[] | null; project?: string | null; status?: string }): PressRow {
  const p = getPress(db, id);
  const name = patch.name !== undefined ? cleanName(patch.name) : p.name;
  const trigger = patch.trigger ?? p.trigger;
  if (!['release', 'tag', 'manual'].includes(trigger)) throw new DocPressError('Press on a release, a tag, or only when you ask.');
  const status = patch.status ?? p.status;
  if (status !== 'active' && status !== 'paused') throw new DocPressError('A press is active or paused.');
  const include = patch.include !== undefined ? JSON.stringify(cleanGlobs(patch.include, 'Read only')) : p.include;
  const exclude = patch.exclude !== undefined ? JSON.stringify(patch.exclude === null ? DEFAULT_EXCLUDE : cleanGlobs(patch.exclude, 'Leave out')) : p.exclude;
  const project = patch.project !== undefined ? cleanProject(patch.project) : p.project;
  db.prepare('UPDATE doc_presses SET name = ?, trigger = ?, include = ?, exclude = ?, project = ?, status = ?, updated_at = ? WHERE id = ?').run(name, trigger, include, exclude, project, status, nowIso(), id);
  return getPress(db, id);
}

/** Stops a press; its records (every version, brief and release) stay, as the owner's records. */
export function deletePress(db: DB, id: string): void {
  db.transaction(() => {
    getPress(db, id);
    // Every pending item of the press, a replacement made since the run was queued included (it keeps the press's id in
    // its parameters, QC375-4).
    db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'invalid', updated_at = ? WHERE task = 'doc-press' AND status = 'pending' AND json_extract(params, '$.press_id') = ?").run(nowIso(), id);
    db.prepare('DELETE FROM doc_presses WHERE id = ?').run(id);
  })();
}

/**
 * Whether a doc-press item's run is gone or no longer waiting for it (the press removed, the run withdrawn or decided):
 * such an item is withdrawn, never handed out (work.ts), since no result for it could be kept (QC375-4).
 */
export function docRunGone(db: DB, params: Record<string, unknown>): boolean {
  const id = typeof params.run_id === 'string' ? params.run_id : null;
  // Nor is one whose stored press name names a record (queued before QC381-1 refused such names: QC382-1).
  const doc = params.document as { name?: unknown } | undefined;
  if (recordIdsIn(String(doc?.name ?? '')).length) return true;
  return !id || !db.prepare("SELECT 1 FROM doc_press_runs WHERE id = ? AND status = 'pending'").get(id);
}

/** A press's runs brought up to date: one whose work was withdrawn (its records deleted, the press stopped) says so. */
export function settleRuns(db: DB, pressId: string, judged = false): void {
  const pending = db.prepare("SELECT id, work_id FROM doc_press_runs WHERE press_id = ? AND status = 'pending'").all(pressId) as { id: string; work_id: string | null }[];
  // Its work judged now, not only when a worker next asks (QC381-2): an input deleted or made unreadable since withdraws
  // it here, so the press is never left waiting on work no one will be given. (Already done when `judged`.)
  if (!judged && pending.some((r) => r.work_id)) withdrawInvalidPending(db, DOC_TASK);
  for (const r of pending) {
    if (!r.work_id) continue;
    const cur = currentWorkId(db, r.work_id);
    if (cur !== r.work_id) db.prepare('UPDATE doc_press_runs SET work_id = ? WHERE id = ?').run(cur, r.id);
    const w = db.prepare('SELECT status FROM work_items WHERE id = ?').get(cur) as { status: string } | undefined;
    if (!w || w.status === 'cancelled') db.prepare("UPDATE doc_press_runs SET status = 'withdrawn', decided_at = ? WHERE id = ?").run(nowIso(), r.id);
  }
}

/** The run a press is waiting on (pending work, or a proposal to decide), if any. */
function openRun(db: DB, pressId: string): RunRow | undefined {
  settleRuns(db, pressId);
  return db.prepare("SELECT * FROM doc_press_runs WHERE press_id = ? AND status IN ('pending', 'proposed') ORDER BY created_at DESC LIMIT 1").get(pressId) as RunRow | undefined;
}

/**
 * Why Doc Press may not read from GitHub or store what it read now, or null: collection paused, its source turned off
 * or paused in Sources (QC373-8), or the GitHub token it read with removed or replaced since (QC373-4). Checked before
 * each request and again inside the transaction that stores what came back.
 */
function collectStop(db: DB, api: Reader): string | null {
  if (collectionPaused(db)) return 'Collection is paused (Settings).';
  const rule = sourceRule(db, DOC_SOURCE);
  if (rule.mode !== 'collect') return `The doc-press source is ${rule.mode === 'off' ? 'turned off' : 'paused'} in Sources.`;
  const token = (db.prepare('SELECT token_sealed FROM github_connection WHERE id = 1').get() as { token_sealed: string | null } | undefined)?.token_sealed ?? null;
  if (!token || (api.sealed !== null && token !== api.sealed)) return 'The GitHub token was removed or replaced; try again.';
  return null;
}

/** Whether the source's rule takes a record of this project and size (Sources: projects, minimum size). */
function admitted(db: DB, project: string | null, chars: number): string | null {
  // The project as the record will be stored under it (an old name resolved to the current one, as insertRecord does:
  // QC374-1).
  const a = admitItem(sourceRule(db, DOC_SOURCE), { project: project ? canonicalProject(db, project) : null, chars });
  return a.ok ? null : a.reason;
}

/** A name GitHub gave (a tag, a branch with its commit), as kept and shown: no credential in it, ever (QC373-3). */
function cleanLabel(label: string): string {
  return redactSecrets(label).text.slice(0, 100);
}

function noteError(db: DB, id: string, message: string | null): void {
  db.prepare('UPDATE doc_presses SET last_checked_at = ?, last_error = ? WHERE id = ?').run(nowIso(), message ? safeErrorText(message).slice(0, 300) : null, id);
}

/**
 * Presses a release: what changed from the version in use's commit to `head`, kept as a release record, and the work
 * queued. Returns the run, or why there is none.
 */
async function pressTo(db: DB, api: Reader, press: PressRow, given: { sha: string; label: string }, auto = false): Promise<{ run?: RunRow; why?: string; blocked?: boolean }> {
  const head = { sha: given.sha, label: cleanLabel(given.label) };
  if (head.sha === press.base_ref) return { why: `Nothing new: v${press.current_version} is up to date with ${press.base_label}.` };
  const before = collectStop(db, api);
  if (before) return { why: before };
  const c = await compare(api, press.repo, press.base_ref, head.sha);
  if (c.status === 'behind' || c.status === 'identical' || c.ahead_by === 0) return { why: `${head.label} is not newer than ${press.base_label}.` };
  if (c.status === 'diverged') return { why: `${head.label} doesn't follow ${press.base_label} (the history diverged); press from the branch instead, or start again from a new document.`, blocked: true };
  const include = JSON.parse(press.include) as string[];
  const exclude = JSON.parse(press.exclude) as string[];
  const inc = globMatcher(include);
  const exc = globMatcher(exclude);
  const reads = (p: string) => (!include.length || inc(p)) && !exc(p);
  const rel = renderRelease(press.repo, press.base_label, head.label, c, reads);
  return db.transaction(() => {
    // As things are now, after GitHub answered (QC373-4): collection or the source stopped, the token changed, the press
    // removed, changed in any way (its patterns, status, version: updated_at), paused (for a check it started itself),
    // or already pressing: nothing is stored or queued.
    const stop = collectStop(db, api);
    if (stop) return { why: stop };
    const now = db.prepare('SELECT * FROM doc_presses WHERE id = ?').get(press.id) as PressRow | undefined;
    if (!now || now.updated_at !== press.updated_at || now.base_ref !== press.base_ref || now.current_record_id !== press.current_record_id) return { why: 'The press changed meanwhile; try again.' };
    if (auto && now.status !== 'active') return { why: 'The press is paused.' };
    if (openRun(db, press.id)) return { why: 'A run of this press is already waiting (for the AI worker, or for you to decide).' };
    const doc = now.current_record_id ? getRecord(db, now.current_record_id) : undefined;
    if (!doc || doc.lifecycle_state === 'deleted' || doc.lifecycle_state === 'deletion_pending') return { why: 'The version in use was deleted; start the press again from a document.', blocked: true };
    const refused = admitted(db, now.project, rel.body.length);
    if (refused) return { why: `Sources (doc-press) leaves this release out: ${refused}`, blocked: true };
    // A name kept from before record ids were refused in it (QC381-1) is never sent.
    if (recordIdsIn(now.name).length) return { why: 'Rename the press: its name names a TensorBank record.', blocked: true };
    const runId = newId('dpu');
    const at = nowIso();
    const release = ingestSourceItem(db, {
      source: DOC_SOURCE,
      sourceRef: `docpress:${press.id}:${press.base_ref.slice(0, 12)}..${head.sha.slice(0, 12)}`,
      type: 'release-notes',
      title: rel.title,
      bodyMd: rel.body,
      project: now.project,
      tags: ['doc-press', 'release'],
      observedAt: at,
    }).recordId;
    // Both as the work will read them (QC382-2, QC382-3): a release deleted from TensorBank comes back as its tombstone
    // (re-pressing it would queue work no one can do, again and again), and nothing rejected, or built on something
    // rejected, is pressed.
    const rel2 = getRecord(db, release);
    if (!rel2 || rel2.lifecycle_state === 'deleted' || rel2.lifecycle_state === 'deletion_pending') {
      return { why: `The release ${head.label} was deleted from TensorBank: allow it back in (Library) or press a newer one.`, blocked: true };
    }
    const f = synthesisReadSql('r');
    const ok = db.prepare(`SELECT COUNT(*) AS n FROM records r WHERE r.id IN (?, ?) AND ${f.sql}`).get(doc.id, release, ...f.args) as { n: number };
    if (ok.n !== 2) return { why: 'The version in use or this release was rejected (or is built on something rejected); start the press again from a document.', blocked: true };
    const numbers = namedNumbers(c.commits.map((k) => k.message));
    const work = createWorkItem(db, DOC_TASK, [doc.id, release], false, {
      press_id: press.id,
      run_id: runId,
      document: { name: now.name, version: now.current_version, record_id: doc.id },
      release: { record_id: release, from: press.base_label, to: head.label },
    });
    db.prepare(
      `INSERT INTO doc_press_runs (id, press_id, from_record_id, from_revision_id, base_ref, base_label, head_ref, head_label, commits, numbers, release_record_id, work_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    ).run(runId, press.id, doc.id, doc.current_revision_id, press.base_ref, press.base_label, head.sha, head.label, JSON.stringify(c.commits.map((k) => k.sha)), JSON.stringify(numbers), release, work, at);
    db.prepare('UPDATE doc_presses SET last_checked_at = ?, last_error = NULL WHERE id = ?').run(at, press.id);
    return { run: getRun(db, runId) };
  })();
}

/** The owner presses now: everything on the press's branch since the version in use. */
export async function pressNow(db: DB, raw: GitHubApi, id: string): Promise<{ run?: RunRow; why?: string }> {
  const api = guarded(db, raw);
  const press = getPress(db, id);
  if (openRun(db, id)) return { why: 'A run of this press is already waiting (for the AI worker, or for you to decide).' };
  const stop = collectStop(db, api);
  if (stop) return { why: stop };
  try {
    const head = await commitOf(api, press.repo, press.branch);
    const out = await pressTo(db, api, press, { sha: head, label: `${press.branch}@${head.slice(0, 7)}` });
    noteError(db, id, out.blocked ? out.why! : null);
    return out;
  } catch (err) {
    const msg = err instanceof GitHubError || err instanceof DocPressError ? err.message : `GitHub could not be read: ${safeErrorText(err).slice(0, 160)}`;
    noteError(db, id, err instanceof GitHubError && (err.status === 403 || err.status === 404) ? `${msg}. The token needs Contents: read for this repository.` : msg);
    throw err instanceof DocPressError ? err : new DocPressError(msg, 'upstream');
  }
}

let checking = false;

/**
 * Presses that watch releases or tags (every few minutes, main.ts): each active one not waiting on a run, at most every
 * checkEveryMin minutes, pressed when its newest release or tag is ahead of the version in use. Not while collection is
 * paused. Returns how many runs it queued.
 */
export async function checkPresses(db: DB, raw: GitHubApi, nowMs = Date.now()): Promise<number> {
  const api = guarded(db, raw);
  if (checking || collectionPaused(db)) return 0;
  checking = true;
  let queued = 0;
  try {
    const due = new Date(nowMs - DOCPRESS_LIMITS.checkEveryMin * 60_000).toISOString();
    const presses = db.prepare("SELECT * FROM doc_presses WHERE status = 'active' AND trigger IN ('release', 'tag') AND (last_checked_at IS NULL OR last_checked_at <= ?)").all(due) as PressRow[];
    for (const listed of presses) {
      // Each as it is now, and only while collection, the source and the token still allow it (QC373-4).
      if (collectStop(db, api)) break;
      const p = db.prepare("SELECT * FROM doc_presses WHERE id = ? AND status = 'active'").get(listed.id) as PressRow | undefined;
      if (!p) continue;
      if (openRun(db, p.id)) {
        noteError(db, p.id, null);
        continue;
      }
      try {
        const head = await latestRef(api, p.repo, p.trigger as 'release' | 'tag', p.branch);
        if (!head || 'limit' in head) {
          noteError(db, p.id, head ? head.limit : null);
          continue;
        }
        // A release whose proposal the owner rejected (for this version, from this base) isn't pressed again by itself:
        // only a newer release, or Press now (QC376-3).
        if (db.prepare("SELECT 1 FROM doc_press_runs WHERE press_id = ? AND status = 'rejected' AND from_record_id = ? AND base_ref = ? AND head_ref = ?").get(p.id, p.current_record_id, p.base_ref, head.sha)) {
          noteError(db, p.id, null);
          continue;
        }
        const out = await pressTo(db, api, p, head, true);
        if (out.run) queued++;
        // Kept when it needs the owner (a rewritten history, the document deleted, Sources leaving it out), so the screen
        // says why nothing is pressed; cleared when there was simply nothing new (QC381-4).
        else noteError(db, p.id, out.blocked ? out.why! : null);
      } catch (err) {
        const msg = err instanceof GitHubError || err instanceof DocPressError ? err.message : `GitHub could not be read: ${safeErrorText(err).slice(0, 160)}`;
        noteError(db, p.id, err instanceof GitHubError && (err.status === 403 || err.status === 404) ? `${msg}. The token needs Contents: read for this repository.` : msg);
        if (err instanceof GitHubError && err.status === 401) break;
      }
    }
    return queued;
  } finally {
    checking = false;
  }
}

/**
 * A doc-press result checked (work.ts, inside the submission's transaction): the edits against the document as it was
 * given and the release's commits, credentials anywhere refused. Returns the new document, or what to fix.
 */
export function planDocResult(db: DB, params: Record<string, unknown>, docText: string | undefined, edits: unknown, others: string[]): { errors: string[]; text?: string; changed?: string[] } {
  const run = typeof params.run_id === 'string' ? (db.prepare('SELECT * FROM doc_press_runs WHERE id = ?').get(params.run_id) as RunRow | undefined) : undefined;
  if (!run || run.status !== 'pending') return { errors: ['This press run was withdrawn or already decided. Call tensorbank_next_work for current work.'] };
  if (docText === undefined) return { errors: ['The document this run was given is no longer readable. Call tensorbank_next_work for current work.'] };
  // Required: a list, empty only when the document needs no change. Left out, the release would pass unreviewed (QC374-3).
  if (edits === undefined || edits === null) return { errors: ['edits is required: the section edits, or an empty list when the document needs no change.'] };
  const plan = applyEdits(docText, edits, { shas: JSON.parse(run.commits) as string[], numbers: JSON.parse(run.numbers) as number[] });
  if (plan.errors.length) return { errors: plan.errors };
  // A heading an edit's text brings in is held to the same limit as any other (QC383-15).
  const tooLong = docHeadingError(plan.text);
  if (tooLong) return { errors: [`${tooLong.replace('; shorten it first.', '')} after these edits; keep each heading within the limit.`] };
  if (plan.texts.some((t) => recordIdsIn(t).length)) return { errors: ['The document must not name TensorBank records: say what changed in its own words, and give the commits in basis.'] };
  try {
    const found = [...findSecretsAcross([...others, ...plan.texts]), ...findSecrets(plan.text)];
    if (found.length) return { errors: [`The edits contain ${[...new Set(found)].join(' and ')}. Remove it and submit again.`] };
  } catch (err) {
    if (err instanceof TooManyToCheck) return { errors: ['The result has too many edits to check for credentials at once; send fewer.'] };
    throw err;
  }
  return { errors: [], text: plan.text, changed: plan.changed };
}

/**
 * An accepted doc-press result (work.ts, after its change brief was stored as a record): the new version kept as a
 * proposal (a derived record from the version it changes and the release), or, with no edits, the press moved on to
 * the release (nothing to decide).
 */
export function afterDocPress(db: DB, params: Record<string, unknown>, briefId: string, plan: { text: string; changed: string[] }, who: { id: string; kind: string }, model: string, playbook: { version: number; sha256: string }, workId: string): void {
  const run = getRun(db, String(params.run_id));
  const press = db.prepare('SELECT * FROM doc_presses WHERE id = ?').get(run.press_id) as PressRow | undefined;
  const now = nowIso();
  if (!plan.changed.length || !press) {
    db.prepare("UPDATE doc_press_runs SET status = ?, brief_record_id = ?, decided_at = ? WHERE id = ?").run(press ? 'nochange' : 'withdrawn', briefId, now, run.id);
    if (press && press.current_record_id === run.from_record_id) db.prepare('UPDATE doc_presses SET base_ref = ?, base_label = ?, updated_at = ? WHERE id = ?').run(run.head_ref, run.head_label, now, press.id);
    return;
  }
  const version = press.current_version + 1;
  const id = insertRecord(db, {
    kind: 'derived',
    type: 'document',
    title: `${press.name} v${version}`,
    project: press.project,
    source: DOC_SOURCE,
    bodyMd: plan.text,
    originKind: who.kind === 'agent' ? 'agent' : 'ai',
    originPrincipalId: who.id,
    actor: who.id,
    reviewState: 'unreviewed',
  });
  addEdge(db, id, run.from_record_id, 'derived_from', { origin: 'system' });
  if (run.release_record_id) addEdge(db, id, run.release_record_id, 'derived_from', { origin: 'system' });
  // Whatever its title and text name are its dependencies too, so it is read only by those who may read them (QC381-1).
  syncCitations(db, id, `${press.name} v${version}`, plan.text);
  db.prepare('INSERT INTO enrichments (id, record_id, task, playbook_version, playbook_sha256, model_reported, principal_id, work_item_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    newId('enr'),
    id,
    DOC_TASK,
    playbook.version,
    playbook.sha256,
    model,
    who.id,
    workId,
    now,
  );
  // Written from the version in use as it is now (the submission was refused had it changed since the item was queued):
  // its revision, which acceptance requires unchanged (QC373-7).
  const from = getRecord(db, run.from_record_id);
  db.prepare("UPDATE doc_press_runs SET status = 'proposed', version = ?, version_record_id = ?, brief_record_id = ?, changes = ?, from_revision_id = ? WHERE id = ?").run(
    version,
    id,
    briefId,
    JSON.stringify(plan.changed.slice(0, 100)),
    from?.current_revision_id ?? run.from_revision_id,
    run.id,
  );
}

/**
 * The owner's decision on a proposed version. Accepted: it becomes the version in use (reviewed by the owner), the one
 * it changes is kept, superseded by it (shown stale), and the press is up to date with the release. Rejected: it is
 * archived, and the press stays where it was (pressing again redoes the release).
 */
export function decideRun(db: DB, runId: string, decision: 'accept' | 'reject', reviewed?: string | null): RunRow {
  return db.transaction(() => {
    const run = getRun(db, runId);
    if (run.status !== 'proposed' || !run.version_record_id) throw new DocPressError('Only a proposed version can be accepted or rejected.', 'conflict');
    const press = getPress(db, run.press_id);
    const now = nowIso();
    if (decision === 'reject') {
      const r = getRecord(db, run.version_record_id);
      // The proposal the owner was shown, as for accepting (QC378-4): a screen still showing another, or this one before
      // an edit, rejects nothing unseen. One deleted since has nothing to show and is rejected as it is.
      if (r && r.lifecycle_state !== 'deleted' && r.lifecycle_state !== 'deletion_pending' && (!reviewed || reviewed !== r.current_revision_id)) {
        throw new DocPressError('The proposed version changed since you opened it; look at it again.', 'conflict');
      }
      // The proposal and its change brief as the owner judged them: rejected, so neither is found in search nor written
      // into briefs, and what was built on them goes stale (QC377-3); the proposal archived too.
      for (const id of [run.version_record_id, run.brief_record_id]) {
        const x = id ? getRecord(db, id) : undefined;
        if (x && x.lifecycle_state !== 'deleted' && x.lifecycle_state !== 'deletion_pending') setReviewState(db, x.id, 'rejected');
      }
      if (r && r.lifecycle_state === 'active') setLifecycle(db, r.id, 'archived');
      db.prepare("UPDATE doc_press_runs SET status = 'rejected', decided_at = ? WHERE id = ?").run(now, runId);
      return getRun(db, runId);
    }
    if (press.current_record_id !== run.from_record_id) throw new DocPressError('The version in use changed since this was written; press again.', 'conflict');
    const r = getRecord(db, run.version_record_id);
    if (!r || r.lifecycle_state !== 'active') throw new DocPressError('The proposed version was deleted or archived; press again.', 'conflict');
    // As the owner may have edited it (QC383-15): the version in use must stay pressable.
    const tooLong = docHeadingError(r.body_md);
    if (tooLong) throw new DocPressError(tooLong, 'conflict');
    const old = getRecord(db, run.from_record_id);
    // What it was written from still kept (QC379-2): a deleted version in use (its revision id survives the purge)
    // or release would leave the new version resting on nothing the work rules can read.
    const gone = (id: string | null) => {
      const x = id ? getRecord(db, id) : undefined;
      return !x || x.lifecycle_state === 'deleted' || x.lifecycle_state === 'deletion_pending';
    };
    // And everything before it, by the rule Doc Press work reads with (an earlier version deleted, or anything on the way
    // rejected, leaves every later one built on it unusable: QC380-2, QC382-3).
    const f = synthesisReadSql('r');
    const readable = !!db.prepare(`SELECT 1 FROM records r WHERE r.id = ? AND ${f.sql}`).get(r.id, ...f.args);
    if (gone(run.from_record_id) || (run.release_record_id && gone(run.release_record_id)) || !readable) {
      throw new DocPressError('What this proposal was written from was deleted or rejected: reject it, then start the press again from a document.', 'conflict');
    }
    // The version in use as it was written from, and the proposal as the owner read it (QC373-7): an edit to either since
    // (the owner's correction in the Library) is never lost or taken unseen.
    // Unknown (a proposal made before the revision was kept: migration 179 withdraws those) is never taken as unchanged (QC374-2).
    if (!run.from_revision_id || old?.current_revision_id !== run.from_revision_id) {
      throw new DocPressError('The version in use was edited after this was proposed, so accepting it would lose that edit: reject this proposal and press again.', 'conflict');
    }
    if (!reviewed || reviewed !== r.current_revision_id) throw new DocPressError('The proposed version changed since you opened it; look at it again.', 'conflict');
    if (old && old.lifecycle_state === 'active') supersedeRecord(db, old.id, r.id, { origin: 'owner' });
    setReviewState(db, r.id, 'confirmed');
    db.prepare('UPDATE doc_presses SET current_record_id = ?, current_version = ?, base_ref = ?, base_label = ?, updated_at = ? WHERE id = ?').run(r.id, run.version, run.head_ref, run.head_label, now, press.id);
    db.prepare("UPDATE doc_press_runs SET status = 'accepted', decided_at = ? WHERE id = ?").run(now, runId);
    return getRun(db, runId);
  })();
}

/** Starts a press again from a new document (the version in use was deleted, say): kept as the next version, up to date with the branch now. */
export async function restartPress(db: DB, raw: GitHubApi, id: string, input: { path?: string | null; text?: string | null }): Promise<PressRow> {
  const api = guarded(db, raw);
  const press = getPress(db, id);
  const path = input.path ? input.path.trim().replace(/^\/+/, '') : null;
  if (path && !validPath(path)) throw new DocPressError('That is not a file path in the repository.');
  if (!path && !input.text?.trim()) throw new DocPressError('Give the document: a file in the repository, or its Markdown.');
  if (input.text && input.text.length > DOCPRESS_LIMITS.docMax) throw new DocPressError(`A document is at most ${DOCPRESS_LIMITS.docMax.toLocaleString('en-US')} characters.`);
  const stop = collectStop(db, api);
  if (stop) throw new DocPressError(stop, 'conflict');
  const head = await commitOf(api, press.repo, press.branch);
  const text = path ? await fileText(api, press.repo, path, head) : input.text!.replace(/\r\n?/g, '\n');
  return db.transaction(() => {
    // As things are after GitHub answered (QC373-4, QC373-8): the press unchanged meanwhile, collection still allowed.
    const after = collectStop(db, api);
    if (after) throw new DocPressError(after, 'conflict');
    const now = getPress(db, id);
    if (now.updated_at !== press.updated_at) throw new DocPressError('The press changed meanwhile; try again.', 'conflict');
    const refused = admitted(db, now.project, text.length);
    if (refused) throw new DocPressError(`Sources (doc-press) leaves this document out: ${refused}`, 'conflict');
    if (openRun(db, id)) throw new DocPressError('A run of this press is waiting; decide it (or let it be withdrawn) first.', 'conflict');
    const version = now.current_version + 1;
    const recordId = storeDoc(db, now, version, text, nowIso());
    const old = now.current_record_id ? getRecord(db, now.current_record_id) : undefined;
    if (old && old.lifecycle_state === 'active' && old.id !== recordId) supersedeRecord(db, old.id, recordId, { origin: 'owner' });
    db.prepare('UPDATE doc_presses SET current_record_id = ?, current_version = ?, doc_path = ?, base_ref = ?, base_label = ?, last_error = NULL, updated_at = ? WHERE id = ?').run(
      recordId,
      version,
      path ?? now.doc_path,
      head,
      head.slice(0, 7),
      nowIso(),
      id,
    );
    return getPress(db, id);
  })();
}

// ---------------------------------------------------------------------------------------------------------------
// What the owner sees

export function listPresses(db: DB) {
  // The queue judged once for the whole list, not once per press (CQ382-1).
  withdrawInvalidPending(db, DOC_TASK);
  return (db.prepare('SELECT * FROM doc_presses ORDER BY name COLLATE NOCASE').all() as PressRow[]).map((p) => {
    settleRuns(db, p.id, true);
    const open = db.prepare("SELECT status FROM doc_press_runs WHERE press_id = ? AND status IN ('pending', 'proposed') ORDER BY created_at DESC LIMIT 1").get(p.id) as { status: string } | undefined;
    return { ...pressOut(p), waiting: open?.status ?? null };
  });
}

function pressOut(p: PressRow) {
  return { ...p, include: JSON.parse(p.include) as string[], exclude: JSON.parse(p.exclude) as string[] };
}

export function pressView(db: DB, id: string) {
  settleRuns(db, id);
  const p = getPress(db, id);
  const runs = db.prepare('SELECT * FROM doc_press_runs WHERE press_id = ? ORDER BY created_at DESC LIMIT 50').all(id) as RunRow[];
  // Every version the press has kept (its own source records and accepted proposals), newest first, with whether it is the one in use.
  const versions = db
    .prepare(
      `SELECT id, title, lifecycle_state, review_state, created_at FROM records
       WHERE lifecycle_state NOT IN ('deleted', 'deletion_pending') AND (
         (source = ? AND source_ref LIKE ? ESCAPE '\\') OR id IN (SELECT version_record_id FROM doc_press_runs WHERE press_id = ? AND status = 'accepted'))
       ORDER BY created_at DESC LIMIT 100`,
    )
    .all(DOC_SOURCE, `docpress:${id.replace(/[\\%_]/g, '\\$&')}:v%`, id) as { id: string; title: string; lifecycle_state: string; review_state: string; created_at: string }[];
  const title = (rid: string | null) => (rid ? ((db.prepare("SELECT title FROM records WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')").get(rid) as { title: string } | undefined)?.title ?? null) : null);
  return {
    press: pressOut(p),
    current_title: title(p.current_record_id),
    versions: versions.map((v) => ({ ...v, in_use: v.id === p.current_record_id })),
    runs: runs.map((r) => ({
      id: r.id,
      status: r.status,
      from: r.base_label,
      to: r.head_label,
      commits: (JSON.parse(r.commits) as string[]).length,
      version: r.version,
      version_record_id: r.version_record_id,
      brief_record_id: r.brief_record_id,
      release_record_id: r.release_record_id,
      brief_title: title(r.brief_record_id),
      changes: r.changes ? (JSON.parse(r.changes) as string[]) : [],
      created_at: r.created_at,
      decided_at: r.decided_at,
    })),
  };
}

/**
 * A line-by-line difference: the common start and end set aside, the rest by longest common subsequence. Null when what
 * is left is too large to compare (DOCPRESS_LIMITS.diffCells), as for a document rewritten throughout.
 */
export function lineDiff(a: string, b: string): { op: ' ' | '-' | '+'; line: string }[] | null {
  const x = a.split('\n');
  const y = b.split('\n');
  let pre = 0;
  while (pre < x.length && pre < y.length && x[pre] === y[pre]) pre++;
  let suf = 0;
  while (suf < x.length - pre && suf < y.length - pre && x[x.length - 1 - suf] === y[y.length - 1 - suf]) suf++;
  const xs = x.slice(pre, x.length - suf);
  const ys = y.slice(pre, y.length - suf);
  const n = xs.length;
  const m = ys.length;
  if ((n + 1) * (m + 1) > DOCPRESS_LIMITS.diffCells) return null;
  // lcs[i][j]: the longest common subsequence of xs[i..] and ys[j..], one row of m + 1 cells per line of xs.
  const w = m + 1;
  const lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) lcs[i * w + j] = xs[i] === ys[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
  }
  const out: { op: ' ' | '-' | '+'; line: string }[] = x.slice(0, pre).map((line) => ({ op: ' ' as const, line }));
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (xs[i] === ys[j]) out.push({ op: ' ', line: xs[i++]! }), j++;
    else if (lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!) out.push({ op: '-', line: xs[i++]! });
    else out.push({ op: '+', line: ys[j++]! });
  }
  while (i < n) out.push({ op: '-', line: xs[i++]! });
  while (j < m) out.push({ op: '+', line: ys[j++]! });
  for (const line of x.slice(x.length - suf)) out.push({ op: ' ', line });
  return out;
}

/** A proposed version beside the one it changes: the differences, line by line (context trimmed), and its brief. */
export function runDiff(db: DB, runId: string) {
  const run = getRun(db, runId);
  const before = getRecord(db, run.from_record_id);
  const after = run.version_record_id ? getRecord(db, run.version_record_id) : undefined;
  const live = (r: typeof before) => (r && r.lifecycle_state !== 'deleted' && r.lifecycle_state !== 'deletion_pending' ? r : undefined);
  const a = live(before);
  const b = live(after);
  const brief = run.brief_record_id ? live(getRecord(db, run.brief_record_id)) : undefined;
  const diff = a && b ? lineDiff(a.body_md, b.body_md) : null;
  // Unchanged stretches cut to three lines either side of a change.
  const hunks: { op: ' ' | '-' | '+' | '…'; line: string }[] = [];
  if (diff) {
    const near = diff.map((_, i) => diff.slice(Math.max(0, i - 3), i + 4).some((d) => d.op !== ' '));
    let skipped = false;
    diff.forEach((d, i) => {
      if (d.op !== ' ' || near[i]) {
        hunks.push(d);
        skipped = false;
      } else if (!skipped) {
        hunks.push({ op: '…', line: '' });
        skipped = true;
      }
    });
  }
  return {
    run: { id: run.id, status: run.status, from: run.base_label, to: run.head_label, version: run.version, changes: run.changes ? (JSON.parse(run.changes) as string[]) : [] },
    brief: brief ? { id: brief.id, title: brief.title, body_md: brief.body_md } : null,
    diff: diff ? hunks : null,
    too_large: !!(a && b) && !diff,
    before_id: a?.id ?? null,
    after_id: b?.id ?? null,
    // The proposal as shown: accepting names it, so an edit made to it since is never accepted unseen (QC373-7).
    after_revision_id: b?.current_revision_id ?? null,
  };
}
