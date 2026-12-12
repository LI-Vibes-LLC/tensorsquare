import { audit } from './audit.js';
import type { DB } from './db/db.js';
import { seal, unseal } from './google/seal.js';
import { applySourceProjectTo, canonicalProject, ingestSourceItem, syncCitations, type IngestOutcome } from './records.js';
import { findSecrets, redactSecrets, safeErrorText } from './secrets.js';
import { admitItem, sourceRule } from './sources.js';
import { collectionPaused } from './settings.js';
import { newId, nowIso } from './util.js';
import { logCollectionError } from './diagnostics.js';

// The GitHub source: issues and pull requests (with their conversation) from repositories the owner
// chooses (Import → GitHub), one record each, updated as they change. Read with a token the owner
// creates on GitHub (a fine-grained token with read access to issues, pull requests and metadata of
// those repositories), stored sealed. Runs as often as its rule in Sources says.

export const GITHUB_SOURCE = 'github';
const API = 'https://api.github.com';
const AAD_TOKEN = 'github-token';

export const GITHUB_LIMITS = {
  repos: 50,
  /** Issues and pull requests read per repository per run (the rest next run, oldest change first). */
  itemsPerRun: 100,
  commentsPages: 3,
  commentMax: 4000,
  bodyMax: 200_000,
  /** Issue list pages read per repository per run (confirming passes included); the scan resumes after. */
  pagesPerRun: 40,
  /** A stored version is settled (not read again) once it was read this long after it changed. */
  settleMs: 60_000,
};

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status = 0,
  ) {
    super(message);
  }
}

interface ConnRow {
  token_sealed: string | null;
  login: string | null;
  last_sync_at: string | null;
  last_error: string | null;
}

export interface RepoRow {
  repo: string;
  enabled: number;
  issues: number;
  pulls: number;
  project: string | null;
  cursor: string | null;
  items: number;
  synced_at: string | null;
  last_error: string | null;
  added_at: string;
  generation: number;
  incarnation: string;
  /** A scan in progress: the page it reads next (0: none), the since it uses ('' for none), its newest change. */
  scan_page: number;
  scan_since: string | null;
  scan_top: string | null;
  /** The scan is confirming its window (a pass already completed), and how many new items this pass found. */
  scan_confirm: number;
  scan_new: number;
}

function conn(db: DB): ConnRow {
  db.prepare('INSERT INTO github_connection (id, updated_at) VALUES (1, ?) ON CONFLICT (id) DO NOTHING').run(nowIso());
  return db.prepare('SELECT * FROM github_connection WHERE id = 1').get() as ConnRow;
}

export function githubStatus(db: DB) {
  const c = conn(db);
  return { connected: !!c.token_sealed, login: c.login, last_sync_at: c.last_sync_at, last_error: c.last_error, repos: listRepos(db) };
}

export function listRepos(db: DB): RepoRow[] {
  return db.prepare('SELECT * FROM github_repos ORDER BY repo COLLATE NOCASE').all() as RepoRow[];
}

/** A GitHub token as GitHub issues them (fine-grained or classic). */
export function validToken(t: string): boolean {
  return /^(github_pat_[A-Za-z0-9_]{40,255}|gh[pousr]_[A-Za-z0-9]{30,255})$/.test(t);
}

export function validRepo(r: string): boolean {
  // Never one spelling a credential (a token pasted where the name goes): repository names are stored, audited and shown
  // (QC375-2).
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/.test(r) && !r.endsWith('/.') && !r.endsWith('/..') && !findSecrets(r).length;
}

/** A small GitHub REST client over a token. */
export class GitHubApi {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    /** The sealed token it was made from: a run stops once the stored one differs (removed or replaced). */
    readonly sealed: string | null = null,
  ) {}

  async get<T>(path: string): Promise<{ data: T; next: string | null }> {
    const res = await this.fetchImpl(path.startsWith('https://') ? path : `${API}${path}`, {
      headers: { authorization: `Bearer ${this.token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'TensorBank' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const why: Record<number, string> = { 401: 'GitHub refused the token', 403: 'GitHub refused access (rate limit, or the token lacks access)', 404: 'Not found, or the token has no access to it' };
      throw new GitHubError(`${why[res.status] ?? 'GitHub failed'} (HTTP ${res.status})`, res.status);
    }
    const link = res.headers.get('link') ?? '';
    const next = /<(https:\/\/api\.github\.com\/[^>]+)>;\s*rel="next"/.exec(link)?.[1] ?? null;
    return { data: (await res.json()) as T, next };
  }
}

/** Checks a token with GitHub and stores it sealed; returns the account it belongs to. */
export async function saveToken(db: DB, key: Buffer, token: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  if (!validToken(token)) throw new GitHubError('That does not look like a GitHub token (github_pat_… or ghp_…).');
  // The token as it stands before the check: removed or replaced while GitHub answers, this save is dropped (it must
  // not bring back a token the owner removed, or an older one over a newer).
  const gen = (conn(db) as ConnRow & { token_gen: number }).token_gen;
  const { data } = await new GitHubApi(token, fetchImpl).get<{ login?: unknown }>('/user');
  const login = typeof data.login === 'string' && /^[A-Za-z0-9-]{1,39}$/.test(data.login) ? data.login : null;
  const saved = db
    .prepare('UPDATE github_connection SET token_sealed = ?, login = ?, last_error = NULL, token_gen = token_gen + 1, updated_at = ? WHERE id = 1 AND token_gen = ?')
    .run(seal(token, key, AAD_TOKEN), login, nowIso(), gen).changes;
  if (!saved) throw new GitHubError('The token was changed or removed while it was being checked; this one was not saved.');
  return login ?? '';
}

export function clearToken(db: DB): void {
  conn(db);
  db.prepare('UPDATE github_connection SET token_sealed = NULL, login = NULL, token_gen = token_gen + 1, updated_at = ? WHERE id = 1').run(nowIso());
}

export function apiFor(db: DB, key: Buffer, fetchImpl: typeof fetch = fetch): GitHubApi | null {
  const c = conn(db);
  return c.token_sealed ? new GitHubApi(unseal(c.token_sealed, key, AAD_TOKEN), fetchImpl, c.token_sealed) : null;
}

/** Repositories the token can read, most recently updated first (for the picker). */
export async function accessibleRepos(api: GitHubApi): Promise<{ repo: string; private: boolean; description: string | null }[]> {
  const out: { repo: string; private: boolean; description: string | null }[] = [];
  let path: string | null = '/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member';
  for (let page = 0; path && page < 3; page++) {
    const r: { data: { full_name?: unknown; private?: unknown; description?: unknown }[]; next: string | null } = await api.get(path);
    for (const x of r.data) {
      if (typeof x.full_name !== 'string' || !validRepo(x.full_name)) continue;
      // Redacted whole before it is shortened (a credential cut in half no longer looks like one), then again.
      out.push({ repo: x.full_name, private: x.private === true, description: typeof x.description === 'string' ? redactSecrets(redactSecrets(x.description).text.slice(0, 200)).text : null });
    }
    path = r.next;
  }
  return out;
}

export function saveRepo(db: DB, repo: string, opts: { enabled?: boolean | undefined; issues?: boolean | undefined; pulls?: boolean | undefined; project?: string | null | undefined }): RepoRow {
  if (!validRepo(repo)) throw new GitHubError('A repository is owner/name.');
  const exists = db.prepare('SELECT issues, pulls FROM github_repos WHERE repo = ?').get(repo) as { issues: number; pulls: number } | undefined;
  if (!exists && (db.prepare('SELECT COUNT(*) AS n FROM github_repos').get() as { n: number }).n >= GITHUB_LIMITS.repos) throw new GitHubError(`At most ${GITHUB_LIMITS.repos} repositories.`);
  if (opts.project && (opts.project.length > 80 || findSecrets(opts.project).length)) throw new GitHubError('That project name is not allowed.');
  const b = (v: boolean | undefined) => (v === undefined ? null : v ? 1 : 0);
  db.prepare(
    `INSERT INTO github_repos (repo, enabled, issues, pulls, project, added_at, incarnation) VALUES (@repo, COALESCE(@enabled, 1), COALESCE(@issues, 1), COALESCE(@pulls, 1), @project, @now, @incarnation)
     ON CONFLICT (repo) DO UPDATE SET enabled = COALESCE(@enabled, enabled), issues = COALESCE(@issues, issues), pulls = COALESCE(@pulls, pulls),
       project = CASE WHEN @setProject THEN @project ELSE project END`,
  ).run({ repo, enabled: b(opts.enabled), issues: b(opts.issues), pulls: b(opts.pulls), project: opts.project?.trim() || null, setProject: opts.project === undefined ? 0 : 1, now: nowIso(), incarnation: newId('ghr') });
  // Issues or pull requests turned on: read the repository from the start again, so the ones left out so
  // far are collected (those already stored come back unchanged).
  if (exists && ((opts.issues && !exists.issues) || (opts.pulls && !exists.pulls))) resetRepos(db, repo);
  // A new project may be one the rule takes: the repository is read from the start again.
  else if (exists && opts.project !== undefined) resetRepos(db, repo);
  return db.prepare('SELECT * FROM github_repos WHERE repo = ?').get(repo) as RepoRow;
}

/** Reads a repository (or every one) from the start again; a run under the old settings stops (generation). */
export function resetRepos(db: DB, repo?: string): void {
  db.prepare('UPDATE github_repos SET cursor = NULL, scan_page = 0, scan_since = NULL, scan_top = NULL, scan_confirm = 0, scan_new = 0, generation = generation + 1 WHERE (? IS NULL OR repo = ?)').run(repo ?? null, repo ?? null);
  db.prepare('DELETE FROM github_skipped WHERE (? IS NULL OR repo = ?)').run(repo ?? null, repo ?? null);
}

/** A repository's project when none is set: its name, within a project name's limit. */
export function defaultProject(repo: string): string {
  return repo.split('/')[1]!.slice(0, 80);
}

/** Stops collecting a repository; its records stay. */
export function removeRepo(db: DB, repo: string): boolean {
  return db.transaction(() => {
    db.prepare('DELETE FROM github_skipped WHERE repo = ?').run(repo);
    return db.prepare('DELETE FROM github_repos WHERE repo = ?').run(repo).changes > 0;
  })();
}

interface Issue {
  number: number;
  title?: string;
  state?: string;
  body?: string | null;
  html_url?: string;
  user?: { login?: string } | null;
  labels?: ({ name?: string } | string)[];
  comments?: number;
  created_at?: string;
  updated_at?: string;
  closed_at?: string | null;
  pull_request?: { merged_at?: string | null } | null;
}

interface Comment {
  user?: { login?: string } | null;
  body?: string | null;
  created_at?: string;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)} … [${s.length - n} more characters]` : s);

/** One issue or pull request as Markdown: what it is, its description, then its comments in order. */
export function renderIssue(repo: string, it: Issue, comments: Comment[]): { title: string; body: string; full: string } {
  const pr = !!it.pull_request;
  const state = pr && it.pull_request?.merged_at ? 'merged' : (it.state ?? 'open');
  const labels = (it.labels ?? []).map((l) => (typeof l === 'string' ? l : (l.name ?? ''))).filter(Boolean);
  const who = (u: { login?: string } | null | undefined) => (u?.login && /^[A-Za-z0-9-[\]]{1,60}$/.test(u.login) ? `@${u.login}` : 'someone');
  const lines = [
    `# ${repo}#${it.number}: ${it.title ?? ''}`,
    '',
    `*${pr ? 'Pull request' : 'Issue'} · ${state} · opened by ${who(it.user)}${it.created_at ? ` on ${it.created_at.slice(0, 10)}` : ''}${labels.length ? ` · ${labels.join(', ')}` : ''}*`,
    it.html_url && /^https:\/\/github\.com\//.test(it.html_url) ? `<${it.html_url}>` : '',
    '',
    (it.body ?? '').trim() || '*No description.*',
  ];
  const full: string[] = [it.body ?? ''];
  for (const c of comments) {
    full.push(c.body ?? '');
    // Each comment redacted whole before it is cut (a credential cut in half no longer looks like one).
    lines.push('', `### ${who(c.user)}${c.created_at ? ` · ${c.created_at.slice(0, 16).replace('T', ' ')} UTC` : ''}`, '', clip(redactSecrets((c.body ?? '').trim()).text, GITHUB_LIMITS.commentMax));
  }
  let body = redactSecrets(lines.join('\n')).text;
  if (body.length > GITHUB_LIMITS.bodyMax) body = `${redactSecrets(body.slice(0, GITHUB_LIMITS.bodyMax)).text}\n\n*[… the rest of a very long thread omitted …]*`;
  const title = redactSecrets(redactSecrets(`${repo}#${it.number}: ${it.title ?? ''}`).text.slice(0, 200)).text;
  // (Read together with the title as it is stored: records.ts ingestSourceItem, redactJoined.)
  // full: everything the thread says, as GitHub has it, for the records it names only (never stored; ids aren't secrets).
  return { title, body, full: [it.title ?? '', ...full].join('\n') };
}

export interface GitHubSyncResult {
  repos: number;
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  failed: number;
}

let running = false;

/** Reads what changed in each chosen repository since its last complete scan, newest change first. */
export async function githubSync(db: DB, api: GitHubApi): Promise<GitHubSyncResult | null> {
  if (running) return null;
  running = true;
  const out: GitHubSyncResult = { repos: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 };
  let fatal: string | null = null;
  // The repository as the owner has it now, under the token this run started with: stopped, turned off or
  // the token removed or replaced since, and nothing more is fetched or stored for it.
  // And its settings unchanged (generation): a re-read the owner asked for meanwhile (a category turned
  // on, a broader rule) isn't overwritten by this run's older checkpoint.
  const repoNow = db.prepare('SELECT * FROM github_repos WHERE repo = ?');
  let gen = 0;
  // Which insertion of the repository this run is reading: stopped and collected again, it is another one.
  let incarnation = '';
  const live = (repo: string): RepoRow | null => {
    if (conn(db).token_sealed !== api.sealed) return null;
    if (collectionPaused(db) || sourceRule(db, GITHUB_SOURCE).mode !== 'collect') return null; // paused or off meanwhile
    const row = repoNow.get(repo) as RepoRow | undefined;
    return row && row.enabled && row.generation === gen && row.incarnation === incarnation ? row : null;
  };
  const storedVersion = db.prepare("SELECT source_modified_at, observed_at FROM records WHERE source = 'github' AND source_ref = ? AND kind = 'source'");
  const skippedVersion = db.prepare('SELECT updated_at, seen_at FROM github_skipped WHERE repo = ? AND number = ?');
  // A version is settled once it was read a while after it changed: GitHub's times are to the second, so an edit
  // in the same second as the copy kept would show the same time. Until then it is read again in full.
  const settled = (version: string, seenAt: string | null | undefined, updatedAt: string) =>
    !!seenAt && Date.parse(version) === Date.parse(updatedAt) && Date.parse(seenAt) - Date.parse(updatedAt) >= GITHUB_LIMITS.settleMs;
  const recordOf = db.prepare("SELECT id FROM records WHERE source = 'github' AND source_ref = ? AND kind = 'source'");
  try {
    for (const r of listRepos(db).filter((x) => x.enabled)) {
      out.repos++;
      gen = r.generation;
      incarnation = r.incarnation;
      let items = 0;
      let error: string | null = null;
      try {
        // Newest change first, down to a second before the checkpoint. An issue edited while the scan runs moves to
        // the front (before the pages still to read), so pages yet to come lose nothing; it is caught by the next
        // scan, whose checkpoint is this scan's newest change. The checkpoint moves only once a scan is complete;
        // one cut short by the run's limit, a failure or a stop resumes at its page (repeats come back as known).
        const resuming = r.scan_page > 0;
        const since = resuming ? r.scan_since || null : r.cursor ? new Date(Date.parse(r.cursor) - 1000).toISOString() : null;
        let page = resuming ? r.scan_page : 1;
        let top: string | null = resuming ? r.scan_top : null;
        // A completed pass over the window is read again (confirm) until a pass finds nothing new; only then does the
        // checkpoint move. An issue an earlier pass missed (it shifted a page when one ahead of it was deleted or
        // transferred) is read by a later one.
        let confirm = resuming ? r.scan_confirm : 0;
        let newInPass = resuming ? r.scan_new : 0;
        let pages = 0;
        const saveScanRow = db.prepare('UPDATE github_repos SET scan_page = ?, scan_since = ?, scan_top = ?, scan_confirm = ?, scan_new = ? WHERE repo = ? AND generation = ? AND incarnation = ?');
        const saveScan = { run: (pg: number, sn: string, tp: string | null, repo: string, g: number, inc: string) => saveScanRow.run(pg, sn, tp, confirm, newInPass, repo, g, inc) };
        repo: for (;;) {
          if (!live(r.repo)) break;
          if (++pages > GITHUB_LIMITS.pagesPerRun) {
            saveScan.run(page, since ?? '', top, r.repo, gen, incarnation);
            break;
          }
          const path = `/repos/${r.repo}/issues?${new URLSearchParams({ state: 'all', sort: 'updated', direction: 'desc', per_page: '50', page: String(page), ...(since ? { since } : {}) })}`;
          // When this page was asked for: what it shows was current then (never later), the time a version is settled by.
          const listedAt = nowIso();
          const res: { data: Issue[]; next: string | null } = await api.get<Issue[]>(path);
          for (const it of res.data) {
            const pr = !!it.pull_request;
            const before = live(r.repo);
            if (!before) break repo;
            if (it.updated_at && (!top || it.updated_at > top)) top = it.updated_at;
            const wanted = typeof it.number === 'number' && (pr ? before.pulls : before.issues) === 1;
            // Already stored at this version, or already left out by the rule at it: nothing to fetch, and it
            // doesn't count toward the run's limit.
            const known = wanted ? (storedVersion.get(`${r.repo}#${it.number}`) as { source_modified_at: string | null; observed_at: string | null } | undefined) : undefined;
            const passed = wanted ? (skippedVersion.get(r.repo, it.number) as { updated_at: string; seen_at: string } | undefined) : undefined;
            const already =
              !!it.updated_at &&
              ((!!known?.source_modified_at && settled(known.source_modified_at, known.observed_at, it.updated_at)) || (!!passed && settled(passed.updated_at, passed.seen_at, it.updated_at)));
            if (wanted && !already) {
              if (items >= GITHUB_LIMITS.itemsPerRun) {
                saveScan.run(page, since ?? '', top, r.repo, gen, incarnation); // this page again next run
                break repo;
              }
              items++;
            }
            const comments: Comment[] = [];
            if (wanted && !already && it.comments) {
              let cp: string | null = `/repos/${r.repo}/issues/${it.number}/comments?per_page=100`;
              for (let i = 0; cp && i < GITHUB_LIMITS.commentsPages; i++) {
                if (!live(r.repo)) break repo;
                const c: { data: Comment[]; next: string | null } = await api.get<Comment[]>(cp);
                comments.push(...c.data);
                cp = c.next;
              }
            }
            let outcome: 'gone' | 'excluded' | 'skipped' | IngestOutcome['status'];
            try {
              outcome = db
                .transaction(() => {
                  const now = live(r.repo);
                  if (!now) return 'gone' as const;
                  if (typeof it.number !== 'number' || (pr ? now.pulls : now.issues) !== 1) return 'excluded' as const;
                  if (already) {
                    // Unchanged on GitHub, but the repository's project may have changed: applied as a source's
                    // project is (never over the owner's own choice).
                    const stored = known ? (recordOf.get(`${r.repo}#${it.number}`) as { id: string } | undefined) : undefined;
                    if (stored) applySourceProjectTo(db, stored.id, now.project ?? defaultProject(r.repo));
                    return passed && !known ? ('skipped' as const) : ('unchanged' as const);
                  }
                  const doc = renderIssue(r.repo, it, comments);
                  const project = now.project ?? defaultProject(r.repo);
                  if (!admitItem(sourceRule(db, GITHUB_SOURCE), { project: canonicalProject(db, project), chars: doc.body.length }).ok) {
                    if (it.updated_at) db.prepare('INSERT OR REPLACE INTO github_skipped (repo, number, updated_at, seen_at) VALUES (?, ?, ?, ?)').run(r.repo, it.number, it.updated_at, listedAt);
                    return 'skipped' as const;
                  }
                  const stored = ingestSourceItem(db, {
                    source: GITHUB_SOURCE,
                    sourceRef: `${r.repo}#${it.number}`,
                    type: pr ? 'pull_request' : 'issue',
                    title: doc.title,
                    bodyMd: doc.body,
                    project,
                    tags: [GITHUB_SOURCE, pr ? 'pull-request' : 'issue'],
                    sourceCreatedAt: it.created_at ?? null,
                    sourceModifiedAt: it.updated_at ?? null,
                    observedAt: listedAt,
                  });
                  syncCitations(db, stored.recordId, '', doc.full);
                  return stored.status;
                })
                .immediate();
            } catch (err) {
              out.failed++;
              logCollectionError('github', 'store issue', err);
              error = 'An issue could not be stored; it is tried again next run.';
              saveScan.run(page, since ?? '', top, r.repo, gen, incarnation);
              break repo;
            }
            if (outcome === 'gone') break repo;
            if (outcome === 'excluded') continue;
            if (outcome === 'skipped') out.skipped++;
            else out[outcome === 'held' ? 'updated' : outcome]++;
            if (outcome === 'created' || outcome === 'updated' || outcome === 'held') newInPass++;
          }
          if (res.data.length < 50 || !res.next) {
            if (confirm && newInPass === 0) {
              // Confirmed: a whole pass found nothing new. The checkpoint moves to the scan's newest change.
              db.prepare(
                'UPDATE github_repos SET cursor = COALESCE(?, cursor), scan_page = 0, scan_since = NULL, scan_top = NULL, scan_confirm = 0, scan_new = 0 WHERE repo = ? AND generation = ? AND incarnation = ?',
              ).run(top, r.repo, gen, incarnation);
              break;
            }
            // The window is read again from its first page, to confirm it.
            confirm = 1;
            newInPass = 0;
            page = 1;
            saveScan.run(page, since ?? '', top, r.repo, gen, incarnation);
            continue;
          }
          page++;
          saveScan.run(page, since ?? '', top, r.repo, gen, incarnation);
        }      } catch (err) {
        error = err instanceof GitHubError ? err.message : `Sync failed: ${safeErrorText(err).slice(0, 160)}`;
        if (!(err instanceof GitHubError)) logCollectionError('github', 'sync repository', err);
        if (err instanceof GitHubError && err.status === 401) fatal = error;
      }
      db.prepare('UPDATE github_repos SET items = items + ?, synced_at = ?, last_error = ? WHERE repo = ? AND incarnation = ?').run(items, nowIso(), error, r.repo, incarnation);
      if (fatal) break;
    }
    db.prepare('UPDATE github_connection SET last_sync_at = ?, last_error = ? WHERE id = 1').run(nowIso(), fatal);
    audit(db, { actor: 'system', action: 'github.sync', outcome: fatal ? 'error' : 'ok', detail: { ...out } });
    return out;
  } finally {
    running = false;
  }
}