import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyEdits,
  checkPresses,
  createPress,
  decideRun,
  deletePress,
  DOC_TASK,
  DOCPRESS_LIMITS,
  globMatcher,
  lineDiff,
  pressNow,
  pressView,
  renderRelease,
  restartPress,
  runDiff,
  splitSections,
  updatePress,
  type Compare,
} from '../src/docpress.js';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { GitHubApi, validRepo } from '../src/github.js';
import { reconcileDocPresses } from '../src/restore.js';
import { redactStored } from '../src/maintenance.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, type Principal } from '../src/principals.js';
import { getRecord, insertRecord, ownerEditRecord, setReviewState } from '../src/records.js';
import { renameProject } from '../src/projects.js';
import { MIGRATIONS, repairDocPressNames } from '../src/db/migrations.js';
import { saveSourceRule } from '../src/sources.js';
import { createWorkItem, nextWork, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const BASE = 'a'.repeat(40);
const HEAD = 'b1c2d3e4'.repeat(5);
const C1 = 'c0ffee11'.repeat(5);
const C2 = 'deadbeef'.repeat(5);
const GUIDE = ['# User guide', '', 'TensorBank keeps your memory.', '', '## Export', '', 'Export writes a zip of Markdown.', '', '## Limits', '', 'Uploads are at most 50 MB.', ''].join('\n');

/** A stand-in GitHub for one repository (acme/bank), answering the calls Doc Press makes. */
function fakeGitHub(opts: { head?: string; compare?: Partial<Compare> & Record<string, unknown>; releases?: unknown[]; file?: string; offBranch?: string[]; refs?: Record<string, string> } = {}) {
  const seen: string[] = [];
  const impl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const p = url.pathname + url.search;
    seen.push(p);
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
    if (p === '/repos/acme/bank') return json({ default_branch: 'main' });
    if (p === '/repos/acme/bank/commits/main') return json({ sha: opts.head ?? BASE });
    if (p === '/repos/acme/bank/commits/v1.1') return json({ sha: HEAD });
    if (p.startsWith('/repos/acme/bank/contents/docs/guide.md')) return json({ type: 'file', encoding: 'base64', size: 100, content: Buffer.from(opts.file ?? GUIDE).toString('base64') });
    if (p.startsWith('/repos/acme/bank/releases')) return json(opts.releases ?? [{ tag_name: 'v1.1', draft: false, prerelease: false }]);
    // Whether a commit is on main (onBranch): yes, unless named in offBranch.
    if (p.startsWith('/repos/acme/bank/compare/') && p.endsWith('...main')) return json({ status: (opts.offBranch ?? []).some((s) => p.includes(s)) ? 'diverged' : 'ahead' });
    const ref = /\/repos\/acme\/bank\/commits\/([^?]+)$/.exec(p);
    if (ref && opts.refs?.[ref[1]!]) return json({ sha: opts.refs[ref[1]!] });
    if (p.startsWith('/repos/acme/bank/compare/')) {
      return json({
        status: 'ahead',
        ahead_by: 2,
        behind_by: 0,
        commits: [
          { sha: C1, author: { login: 'tom' }, commit: { message: 'Export: add a JSON format (#12)\n\nThe zip now has records.json too.', author: { date: '2026-10-28T10:00:00Z' } } },
          { sha: C2, author: { login: 'tom' }, commit: { message: 'Raise the upload limit to 100 MB', author: { date: '2026-10-29T10:00:00Z' } } },
        ],
        files: [
          { filename: 'src/export.ts', status: 'modified', additions: 10, deletions: 2, patch: '@@ -1 +1 @@\n-zip of Markdown\n+zip of Markdown and JSON\n```not a fence end' },
          { filename: 'src/export.test.ts', status: 'modified', additions: 30, deletions: 0, patch: '@@ test @@' },
          { filename: 'pnpm-lock.yaml', status: 'modified', additions: 900, deletions: 800, patch: 'lock' },
        ],
        ...(opts.compare ?? {}),
      });
    }
    return json({ message: 'Not Found' }, 404);
  }) as typeof fetch;
  return { api: new GitHubApi('github_pat_' + 'x'.repeat(40), impl), seen };
}

function setup() {
  const { db } = makeDeps();
  const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  // A GitHub connection (Doc Press reads only while one is kept).
  db.prepare("INSERT INTO github_connection (id, token_sealed, updated_at) VALUES (1, 'sealed-token', ?) ON CONFLICT (id) DO UPDATE SET token_sealed = 'sealed-token'").run(new Date().toISOString());
  return { db, chat };
}

type DB = ReturnType<typeof makeDeps>['db'];

/** The pending doc-press item, done by `who` with these edits. */
function submit(db: DB, who: Principal, edits: unknown, summary?: (release: string) => string) {
  const pb = loadPlaybook(PLAYBOOKS_DIR, DOC_TASK);
  const item = nextWork(db, pb, 1, { principal: who }).items[0]!;
  const release = (item.params as { release: { record_id: string } }).release.record_id;
  return submitResult(db, pb, who, {
    work_id: item.work_id,
    playbook_version: pb.version,
    playbook_sha256: pb.sha256,
    model: 'gpt-6.1-sol',
    title: 'User guide: main@aaaaaaa → v1.1',
    summary_md: summary ? summary(release) : `- Export now writes JSON too; the upload limit is 100 MB. [${release}]`,
    edits,
  } as Parameters<typeof submitResult>[3]);
}

describe('Doc Press: documents and edits', () => {
  it('matches paths with ** and * as .gitignore reads them', () => {
    const m = globMatcher(['**/test/**', '*.lock', 'docs/*.md', 'pnpm-lock.yaml']);
    expect(m('apps/server/test/a.ts')).toBe(true);
    expect(m('test/a.ts')).toBe(true);
    expect(m('yarn.lock')).toBe(true);
    expect(m('deep/dir/Cargo.lock')).toBe(true);
    expect(m('docs/guide.md')).toBe(true);
    expect(m('docs/sub/guide.md')).toBe(false);
    expect(m('apps/pnpm-lock.yaml')).toBe(true);
    expect(m('src/testing.ts')).toBe(false);
    // Regular-expression characters are literal.
    expect(globMatcher(['a+b.(x)'])('a+b.(x)')).toBe(true);
    expect(globMatcher(['a+b.(x)'])('aab.(x)')).toBe(false);
  });

  it('splits a document into sections at headings outside code', () => {
    const doc = 'Intro.\n\n# A\n\nText.\n\n```\n# not a heading\n```\n\n## B\n\nMore.\n';
    expect(splitSections(doc).map((s) => [s.name, s.level])).toEqual([
      ['', 0],
      ['A', 1],
      ['B', 2],
    ]);
  });

  it('applies replace, insert_after and delete edits to their sections only, each resting on the release', () => {
    const rel = { shas: [C1, C2], numbers: [12] };
    const out = applyEdits(
      GUIDE,
      [
        { section: '## Export', action: 'replace', text: 'Export writes a zip of Markdown and a records.json file.', basis: ['c0ffee1', '#12'] },
        { section: 'Limits', action: 'replace', heading: '## Limits and sizes', text: 'Uploads are at most 100 MB.', basis: [C2] },
        { section: 'Export', action: 'insert_after', heading: '### JSON format', text: 'One object per record.', basis: ['#12'] },
      ],
      rel,
    );
    expect(out.errors).toEqual([]);
    expect(out.text).toContain('# User guide\n\nTensorBank keeps your memory.');
    expect(out.text).toContain('## Export\n\nExport writes a zip of Markdown and a records.json file.\n\n### JSON format\n\nOne object per record.');
    expect(out.text).toContain('## Limits and sizes\n\nUploads are at most 100 MB.');
    expect(out.text).not.toContain('50 MB');
    expect(applyEdits(GUIDE, [{ section: 'Limits', action: 'delete', basis: [C2] }], rel).text).not.toContain('## Limits');
    // What is refused, and why.
    const bad = (edits: unknown) => applyEdits(GUIDE, edits, rel).errors.join(' ');
    expect(bad([{ section: 'Pricing', action: 'replace', text: 'x', basis: [C1] }])).toMatch(/no section with that heading/);
    expect(bad([{ section: 'Export', action: 'replace', text: 'x', basis: ['1234567'] }])).toMatch(/is not a commit \(7 or more characters of its id\) or #number of this release/);
    expect(bad([{ section: 'Export', action: 'replace', text: 'x', basis: ['#99'] }])).toMatch(/not a commit/);
    expect(bad([{ section: 'Export', action: 'replace', text: 'x', basis: [] }])).toMatch(/basis must list/);
    expect(bad([{ section: 'Export', action: 'replace', text: 'x', basis: [C1] }, { section: 'Export', action: 'delete', basis: [C1] }])).toMatch(/already changed/);
    expect(bad([{ section: 'Export', action: 'insert_after', text: 'x', basis: [C1] }])).toMatch(/needs the new section's heading/);
    expect(bad([{ section: 'Export', action: 'replace', heading: 'Not a heading', text: 'x', basis: [C1] }])).toMatch(/one Markdown heading line/);
    expect(bad('nope')).toMatch(/must be a list/);
    const twice = '# A\n\nx\n\n## Setup\n\none\n\n## Setup\n\ntwo\n';
    expect(applyEdits(twice, [{ section: 'Setup', action: 'replace', text: 'y', basis: [C1] }], rel).errors.join(' ')).toMatch(/occurrence/);
    expect(applyEdits(twice, [{ section: 'Setup', occurrence: 2, action: 'replace', text: 'y', basis: [C1] }], rel).text).toContain('## Setup\n\none\n\n## Setup\n\ny');
  });

  it('shows the differences line by line', () => {
    expect(lineDiff('a\nb\nc', 'a\nB\nc\nd')).toEqual([
      { op: ' ', line: 'a' },
      { op: '-', line: 'b' },
      { op: '+', line: 'B' },
      { op: ' ', line: 'c' },
      { op: '+', line: 'd' },
    ]);
    expect(lineDiff('same', 'same')).toEqual([{ op: ' ', line: 'same' }]);
  });

  it('keeps a release as Markdown: commits, named numbers, files, and the changes of files read (fenced safely)', () => {
    const c: Compare = {
      status: 'ahead',
      ahead_by: 1,
      behind_by: 0,
      commits: [{ sha: C1, date: '2026-10-28', author: 'tom', message: 'Fix (#7)' }],
      files: [
        { filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, patch: '+a\n```\n+b' },
        { filename: 'src/a.test.ts', status: 'added', additions: 5, deletions: 0, patch: '+t' },
      ],
    };
    const r = renderRelease('acme/bank', 'v1.0', 'v1.1', c, (p) => !p.includes('.test.'));
    expect(r.title).toBe('acme/bank: v1.0 → v1.1');
    expect(r.body).toContain('`c0ffee1` 2026-10-28 @tom: Fix (#7)');
    expect(r.body).toContain('#7');
    expect(r.body).toContain('src/a.test.ts (left out)');
    expect(r.body).toContain('````diff\n+a\n```\n+b\n````');
    expect(r.body).not.toContain('+t');
  });
});

describe('Doc Press: presses', () => {
  it('presses a release: the worker proposes edits, TensorBank applies them, the owner accepts (the old version stale)', async () => {
    const { db, chat } = setup();
    const gh = fakeGitHub();
    const p = await createPress(db, gh.api, { name: 'User guide', repo: 'acme/bank', path: 'docs/guide.md', trigger: 'release' });
    expect(p).toMatchObject({ current_version: 1, base_ref: BASE, branch: 'main' });
    const v1 = getRecord(db, p.current_record_id!)!;
    expect(v1.body_md).toBe(GUIDE);
    // The release is pressed when it appears.
    expect(await checkPresses(db, gh.api)).toBe(1);
    expect(await checkPresses(db, gh.api, Date.now() + 3_600_000)).toBe(0); // already waiting on it
    const run = pressView(db, p.id).runs[0]!;
    expect(run).toMatchObject({ status: 'pending', to: 'v1.1', commits: 2 });
    const release = getRecord(db, run.release_record_id!)!;
    expect(release.body_md).toContain('Export: add a JSON format (#12)');
    expect(release.body_md).toContain('pnpm-lock.yaml (left out)');
    expect(release.body_md).not.toContain('@@ test @@');
    // The worker's edits; TensorBank refuses bad ones with what to fix.
    expect(submit(db, chat, [{ section: 'Export', action: 'replace', text: 'x', basis: ['1234567'] }])).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/not a commit/)] });
    expect(submit(db, chat, [{ section: 'Export', action: 'replace', text: `See [${v1.id}].`, basis: [C1] }])).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/must not name TensorBank records/)] });
    expect(submit(db, chat, [{ section: 'Export', action: 'replace', text: 'api_key = "sk-live-abcdefghijklmnopqrstuvwx123456"', basis: [C1] }])).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/contain/)] });
    const ok = submit(db, chat, [
      { section: 'Export', action: 'replace', text: 'Export writes a zip of Markdown and a records.json file.', basis: ['c0ffee1', '#12'] },
      { section: 'Limits', action: 'replace', text: 'Uploads are at most 100 MB.', basis: ['deadbee'] },
    ]);
    expect(ok.status).toBe('accepted');
    const proposed = pressView(db, p.id).runs[0]!;
    expect(proposed).toMatchObject({ status: 'proposed', version: 2, changes: ['changed Export', 'changed Limits'] });
    const v2 = getRecord(db, proposed.version_record_id!)!;
    expect(v2.body_md).toContain('records.json');
    expect(v2.body_md).toContain('# User guide\n\nTensorBank keeps your memory.'); // untouched sections exactly as they were
    expect(v2).toMatchObject({ kind: 'derived', type: 'document', review_state: 'unreviewed', lifecycle_state: 'active' });
    const d = runDiff(db, proposed.id);
    expect(d.diff!.some((x) => x.op === '-' && x.line === 'Uploads are at most 50 MB.')).toBe(true);
    expect(d.brief!.body_md).toContain('100 MB');
    // Accepted: it is the version in use, the old one superseded (stale), the press up to date with the release.
    decideRun(db, proposed.id, 'accept', runDiff(db, proposed.id).after_revision_id);
    const after = pressView(db, p.id);
    expect(after.press).toMatchObject({ current_version: 2, current_record_id: v2.id, base_ref: HEAD, base_label: 'v1.1' });
    expect(getRecord(db, v1.id)!.lifecycle_state).toBe('superseded');
    expect(getRecord(db, v2.id)!.review_state).toBe('confirmed');
    expect(after.versions.map((v) => [v.title, v.in_use])).toEqual([
      ['User guide v2', true],
      ['User guide v1', false],
    ]);
    expect(() => decideRun(db, proposed.id, 'reject')).toThrow(/Only a proposed version/);
    // Nothing newer: nothing pressed.
    const again = await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id);
    expect(again.why).toMatch(/up to date/);
  });

  it('a release that changes nothing for the reader moves the press on; a rejected proposal leaves it where it was', async () => {
    const { db, chat } = setup();
    const gh = fakeGitHub({ head: HEAD });
    const p = await createPress(db, fakeGitHub().api, { name: 'Guide', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    expect(await checkPresses(db, gh.api)).toBe(0); // a manual press is never pressed by itself
    expect((await pressNow(db, gh.api, p.id)).run).toBeTruthy();
    expect((await pressNow(db, gh.api, p.id)).why).toMatch(/already waiting/);
    expect(submit(db, chat, [], (r) => `- Internal changes only; nothing for the reader. [${r}]`).status).toBe('accepted');
    expect(pressView(db, p.id)).toMatchObject({ press: { current_version: 1, base_ref: HEAD }, runs: [{ status: 'nochange' }] });
    // A rejected proposal: archived, the press unchanged.
    const p2 = await createPress(db, fakeGitHub().api, { name: 'Guide 2', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    await pressNow(db, gh.api, p2.id);
    submit(db, chat, [{ section: 'Limits', action: 'delete', basis: [C2] }]);
    const run = pressView(db, p2.id).runs[0]!;
    decideRun(db, run.id, 'reject', runDiff(db, run.id).after_revision_id);
    expect(getRecord(db, run.version_record_id!)!.lifecycle_state).toBe('archived');
    expect(pressView(db, p2.id).press).toMatchObject({ current_version: 1, base_ref: BASE });
  });

  it('withdraws the run when the version in use is deleted, and asks for a new start', async () => {
    const { db } = setup();
    const gh = fakeGitHub({ head: HEAD });
    const p = await createPress(db, fakeGitHub().api, { name: 'Guide', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    await pressNow(db, gh.api, p.id);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-dp-'));
    requestDeletion(db, [p.current_record_id!]);
    purgeDeletions(db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') });
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'Other' });
    expect(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, DOC_TASK), 1, { principal: chat }).items).toHaveLength(0);
    expect(pressView(db, p.id)).toMatchObject({ current_title: null, runs: [{ status: 'withdrawn' }] });
    expect((await pressNow(db, gh.api, p.id)).why).toMatch(/deleted/);
  });

  it('checks what it is given: names, paths, patterns, and a release that is not newer', async () => {
    const { db } = setup();
    const gh = fakeGitHub();
    await expect(createPress(db, gh.api, { name: '', repo: 'acme/bank', text: 'x', trigger: 'manual' })).rejects.toThrow(/name/);
    await expect(createPress(db, gh.api, { name: 'G', repo: 'not a repo', text: 'x', trigger: 'manual' })).rejects.toThrow(/owner\/name/);
    await expect(createPress(db, gh.api, { name: 'G', repo: 'acme/bank', path: '../etc/passwd', trigger: 'manual' })).rejects.toThrow(/file path/);
    await expect(createPress(db, gh.api, { name: 'G', repo: 'acme/bank', path: 'docs/guide.md', text: 'x', trigger: 'manual' })).rejects.toThrow(/not both/);
    await expect(createPress(db, gh.api, { name: 'G', repo: 'acme/bank', text: 'x', trigger: 'manual', exclude: ['****/**/*/*/*/*/*/*/*'] })).rejects.toThrow(/wildcards/);
    const p = await createPress(db, gh.api, { name: 'G', repo: 'acme/bank', text: GUIDE, trigger: 'release' });
    expect(() => updatePress(db, p.id, { trigger: 'weekly' })).toThrow(/release, a tag/);
    const behind = fakeGitHub({ head: HEAD, compare: { status: 'behind', ahead_by: 0, behind_by: 3 } });
    expect((await pressNow(db, behind.api, p.id)).why).toMatch(/not newer/);
    const paused = updatePress(db, p.id, { status: 'paused' });
    expect(paused.status).toBe('paused');
    expect(await checkPresses(db, gh.api)).toBe(0);
  });
});

describe('Doc Press QC373', () => {
  it('never repeats what an edit sent in its errors, and refuses a credential before reading anything else (QC373-1)', () => {
    const rel = { shas: [C1, C2], numbers: [12] };
    const key = 'AKIA' + 'ABCDEFGHIJKLMNOP';
    const out = applyEdits(GUIDE, [{ section: 'Export', action: 'replace', text: 'x', basis: [key] }], rel).errors.join(' ');
    expect(out).toMatch(/contain/);
    expect(out).not.toContain(key);
    const odd = applyEdits(GUIDE, [{ section: 'Section zqxw7', action: 'replace', text: 'x', basis: ['zqxw777'] }], rel).errors.join(' ');
    expect(odd).not.toContain('zqxw');
  });

  it('redacts a credential in a patch before cutting it short, so no fragment of it is kept (QC373-2)', () => {
    const token = 'ghp_' + 'A1b2C3d4E5'.repeat(4).slice(0, 36);
    const c: Compare = {
      status: 'ahead',
      ahead_by: 1,
      behind_by: 0,
      commits: [{ sha: C1, date: null, author: null, message: `Fix\n\n${'m'.repeat(1490)}${token}` }],
      files: [{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0, patch: `${'x'.repeat(5990)}${token}` }],
    };
    const r = renderRelease('acme/bank', 'v1', 'v2', c, () => true);
    expect(r.body).not.toContain(token.slice(0, 12));
  });

  it('refuses credential-shaped paths and branch names, and skips such tags (QC373-3)', async () => {
    const { db } = setup();
    const gh = fakeGitHub();
    const token = 'ghp_' + 'A1b2C3d4E5'.repeat(4).slice(0, 36);
    await expect(createPress(db, gh.api, { name: 'G', repo: 'acme/bank', text: GUIDE, branch: token, trigger: 'manual' })).rejects.toThrow(/branch/);
    await expect(createPress(db, gh.api, { name: 'G', repo: 'acme/bank', path: `docs/${token}.md`, trigger: 'manual' })).rejects.toThrow(/file path/);
    const p = await createPress(db, gh.api, { name: 'G', repo: 'acme/bank', text: GUIDE, trigger: 'release' });
    expect(await checkPresses(db, fakeGitHub({ releases: [{ tag_name: token, draft: false, prerelease: false }] }).api)).toBe(0);
    expect(pressView(db, p.id).runs).toHaveLength(0);
  });

  it('stores nothing from a check answered after the press changed, collection paused, or GitHub disconnected (QC373-4, QC373-8)', async () => {
    const { db } = setup();
    const p = await createPress(db, fakeGitHub().api, { name: 'G', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    // GitHub answers the compare only after the owner changes the press's patterns.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const slow = fakeGitHub({ head: HEAD });
    const api = new GitHubApi('github_pat_' + 'x'.repeat(40), (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes('/compare/')) await held;
      return (slow.api as unknown as { fetchImpl: typeof fetch }).fetchImpl(input, init);
    }) as typeof fetch);
    const pending = pressNow(db, api, p.id);
    await new Promise((r) => setTimeout(r, 20));
    updatePress(db, p.id, { exclude: ['**/secret/**'] });
    release();
    expect((await pending).why).toMatch(/changed meanwhile/);
    expect(pressView(db, p.id).runs).toHaveLength(0);
    // The source turned off in Sources.
    saveSourceRule(db, 'doc-press', { mode: 'off' });
    expect((await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id)).why).toMatch(/turned off in Sources/);
    saveSourceRule(db, 'doc-press', { mode: 'collect' });
    // GitHub disconnected.
    db.prepare('UPDATE github_connection SET token_sealed = NULL').run();
    expect((await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id)).why).toMatch(/token was removed/);
  });

  it('matches globs in time linear in the path, whatever the pattern (QC373-5)', () => {
    const m = globMatcher(['*a*a*a*a*a*a*a*b']);
    const start = Date.now();
    expect(m('a'.repeat(300))).toBe(false);
    expect(Date.now() - start).toBeLessThan(50);
    expect(globMatcher(['**/a/**/b.ts'])('x/a/y/z/b.ts')).toBe(true);
    expect(globMatcher(['**/a/**/b.ts'])('a/b.ts')).toBe(true);
    expect(globMatcher(['src/*.ts'])('src/x/y.ts')).toBe(false);
  });

  it('keeps every section it does not edit byte for byte (QC373-6)', () => {
    const doc = '# Guide\n\nIntro.\n\n## Example\n\n```\nline one\n\n\n\nline five\n```\n\n## Limits\n\nUploads are at most 50 MB.\n';
    const out = applyEdits(doc, [{ section: 'Limits', action: 'replace', text: 'Uploads are at most 100 MB.', basis: [C2] }], { shas: [C2], numbers: [] });
    expect(out.errors).toEqual([]);
    expect(out.text.startsWith('# Guide\n\nIntro.\n\n## Example\n\n```\nline one\n\n\n\nline five\n```\n\n')).toBe(true);
    expect(out.text.endsWith('## Limits\n\nUploads are at most 100 MB.\n')).toBe(true);
  });

  it('refuses to accept a proposal once the version in use or the proposal changed since (QC373-7)', async () => {
    const { db, chat } = setup();
    const p = await createPress(db, fakeGitHub().api, { name: 'Guide', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id);
    submit(db, chat, [{ section: 'Limits', action: 'replace', text: 'Uploads are at most 100 MB.', basis: [C2] }]);
    const run = pressView(db, p.id).runs[0]!;
    const shown = runDiff(db, run.id).after_revision_id;
    // The proposal edited after it was shown: the decision names what was shown.
    ownerEditRecord(db, run.version_record_id!, { bodyMd: '# User guide\n\nEdited by the owner.\n' });
    expect(() => decideRun(db, run.id, 'accept', shown)).toThrow(/changed since you opened it/);
    // The version in use edited after the proposal was written.
    ownerEditRecord(db, p.current_record_id!, { bodyMd: `${GUIDE}\n## Support\n\nWrite to us.\n` });
    expect(() => decideRun(db, run.id, 'accept', runDiff(db, run.id).after_revision_id)).toThrow(/edited after this was proposed/);
  });

  it('keeps the whole release within its limit, commits and file list in their shares, the code changes in the rest (QC373-9)', () => {
    const c: Compare = {
      status: 'ahead',
      ahead_by: 110,
      behind_by: 0,
      commits: Array.from({ length: 110 }, (_, i) => ({ sha: (i.toString(16).padStart(8, '0')).repeat(5), date: null, author: null, message: `Change ${i}\n\n${'b'.repeat(1490)}` })),
      files: [{ filename: 'src/limits.ts', status: 'modified', additions: 1, deletions: 1, patch: '-const UPLOAD_MB = 50;\n+const UPLOAD_MB = 100;' }],
    };
    const r = renderRelease('acme/bank', 'v1', 'v2', c, () => true);
    expect(r.body.length).toBeLessThanOrEqual(DOCPRESS_LIMITS.releaseMax);
    expect(r.body).toContain('+const UPLOAD_MB = 100;');
    expect(r.body).toMatch(/more commits? not listed|Change 109/);
  });
});

describe('Doc Press QC374', () => {
  it("applies Sources' project exclusions to a press whose project was renamed since (QC374-1)", async () => {
    const { db } = setup();
    insertRecord(db, { kind: 'source', type: 'note', title: 'Alpha note', source: 'manual', bodyMd: 'In Alpha.', originKind: 'owner', project: 'Alpha' });
    const p = await createPress(db, fakeGitHub().api, { name: 'G', repo: 'acme/bank', text: GUIDE, trigger: 'manual', project: 'Alpha' });
    renameProject(db, 'Alpha', 'Beta');
    saveSourceRule(db, 'doc-press', { exclude: ['Beta'] });
    expect((await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id)).why).toMatch(/Sources \(doc-press\) leaves this release out/);
  });

  it('never accepts a proposal whose starting revision is unknown, and migration 179 withdraws such proposals (QC374-2)', async () => {
    const { db, chat } = setup();
    const p = await createPress(db, fakeGitHub().api, { name: 'Guide', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id);
    submit(db, chat, [{ section: 'Limits', action: 'replace', text: 'Uploads are at most 100 MB.', basis: [C2] }]);
    const run = pressView(db, p.id).runs[0]!;
    db.prepare('UPDATE doc_press_runs SET from_revision_id = NULL WHERE id = ?').run(run.id);
    expect(() => decideRun(db, run.id, 'accept', runDiff(db, run.id).after_revision_id)).toThrow(/edited after this was proposed/);
    db.exec(MIGRATIONS.find((m) => m.version === 179)!.sql);
    expect(pressView(db, p.id).runs[0]!.status).toBe('withdrawn');
    expect(getRecord(db, run.version_record_id!)!.lifecycle_state).toBe('archived');
  });

  it('refuses a result that leaves out its edits; only an empty list says nothing changed (QC374-3)', async () => {
    const { db, chat } = setup();
    const p = await createPress(db, fakeGitHub().api, { name: 'Guide', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id);
    expect(submit(db, chat, undefined)).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/edits is required/)] });
    expect(pressView(db, p.id).press.base_ref).toBe(BASE);
  });

  it('makes no further GitHub request once the source is turned off while one is answered (QC374-4)', async () => {
    const { db } = setup();
    const gh = fakeGitHub();
    const inner = (gh.api as unknown as { fetchImpl: typeof fetch }).fetchImpl;
    const api = new GitHubApi('github_pat_' + 'x'.repeat(40), (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await inner(input, init);
      if (String(input).includes('/commits/main')) saveSourceRule(db, 'doc-press', { mode: 'off' });
      return res;
    }) as typeof fetch);
    await expect(createPress(db, api, { name: 'G', repo: 'acme/bank', path: 'docs/guide.md', trigger: 'manual' })).rejects.toThrow(/turned off in Sources/);
    expect(gh.seen.some((s) => s.includes('/contents/'))).toBe(false);
  });

  it('reads headings indented up to three spaces, so an edit never swallows the next section (QC374-5)', () => {
    const doc = '# Guide\n\nIntro.\n\n  ## Installation\n\nRun the installer.\n\n## Limits\n\nUploads are at most 50 MB.\n';
    expect(splitSections(doc).map((s) => s.name)).toEqual(['Guide', 'Installation', 'Limits']);
    const out = applyEdits(doc, [{ section: 'Guide', action: 'replace', text: 'TensorBank keeps your memory.', basis: [C1] }], { shas: [C1], numbers: [] });
    expect(out.text).toContain('  ## Installation\n\nRun the installer.\n');
  });
});

describe('Doc Press QC375', () => {
  it('restores presses as the owner has them now: removed ones go, a pause or narrower pattern stands (QC375-1)', async () => {
    const { db } = setup(); // the restored bank
    const kept = await createPress(db, fakeGitHub().api, { name: 'Kept', repo: 'acme/bank', text: GUIDE, trigger: 'release' });
    const gone = await createPress(db, fakeGitHub().api, { name: 'Gone', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    await pressNow(db, fakeGitHub({ head: HEAD }).api, gone.id);
    const earlier = setup().db; // the bank before the restore: Kept paused and narrowed, Gone removed
    earlier.prepare(
      "INSERT INTO doc_presses (id, name, repo, branch, trigger, include, exclude, status, current_version, base_ref, base_label, created_at, updated_at) VALUES (?, 'Kept', 'acme/bank', 'main', 'release', '[]', '[\"**/secret/**\"]', 'paused', 1, ?, 'x', 'x', 'x')",
    ).run(kept.id, BASE);
    reconcileDocPresses(db, earlier);
    expect(db.prepare('SELECT status, exclude FROM doc_presses WHERE id = ?').get(kept.id)).toEqual({ status: 'paused', exclude: '["**/secret/**"]' });
    expect(db.prepare('SELECT 1 FROM doc_presses WHERE id = ?').get(gone.id)).toBeUndefined();
    expect((db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE task = 'doc-press' AND status = 'pending'").get() as { n: number }).n).toBe(0);
  });

  it('refuses repository names that spell a credential (QC375-2)', async () => {
    const token = 'ghp_' + 'A1b2C3d4E5'.repeat(4).slice(0, 36);
    expect(validRepo(`acme/${token}`)).toBe(false);
    expect(validRepo('acme/bank')).toBe(true);
    const { db } = setup();
    await expect(createPress(db, fakeGitHub().api, { name: 'G', repo: `acme/${token}`, text: GUIDE, trigger: 'manual' })).rejects.toThrow(/owner\/name/);
  });

  it('reads underlined (setext) headings as sections, so an edit never swallows one (QC375-3)', () => {
    const doc = '# Intro\n\nWelcome.\n\nInstallation\n------------\n\nRun the installer.\n\n## End\n\nBye.\n';
    expect(splitSections(doc).map((s) => [s.name, s.level])).toEqual([
      ['Intro', 1],
      ['Installation', 2],
      ['End', 2],
    ]);
    const out = applyEdits(doc, [{ section: 'Intro', action: 'replace', text: 'Hello.', basis: [C1] }], { shas: [C1], numbers: [] });
    expect(out.text).toContain('Installation\n------------\n\nRun the installer.\n');
    // A list item or a rule after a blank line is not a heading.
    expect(splitSections('# A\n\n- item\n---\ntext\n\n---\n').map((s) => s.name)).toEqual(['A']);
  });

  it('cancels every pending item of a removed press, replacements too, and never hands out one whose run went (QC375-4)', async () => {
    const { db, chat } = setup();
    const p = await createPress(db, fakeGitHub().api, { name: 'G', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    const run = (await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id)).run!;
    // As if the item were replaced (its document changed): a second pending item for the same press.
    const doc = p.current_record_id!;
    const extra = createWorkItem(db, DOC_TASK, [doc, run.release_record_id!], false, { press_id: p.id, run_id: run.id });
    deletePress(db, p.id);
    expect(db.prepare('SELECT status FROM work_items WHERE id = ?').get(extra)).toEqual({ status: 'cancelled' });
    // An item whose run is gone (left behind some other way) is withdrawn when a worker asks.
    const orphan = createWorkItem(db, DOC_TASK, [doc], false, { press_id: 'dpr_gone', run_id: 'dpu_gone' });
    expect(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, DOC_TASK), 1, { principal: chat }).items).toHaveLength(0);
    expect(db.prepare('SELECT status FROM work_items WHERE id = ?').get(orphan)).toEqual({ status: 'cancelled' });
  });

  it("remaps a press's project with its records' when the redaction rules run (QC375-5)", async () => {
    const { db } = setup();
    const p = await createPress(db, fakeGitHub().api, { name: 'G', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    const bad = 'api_key = "sk-live-abcdefghijklmnopqrstuvwx123456"';
    db.prepare('UPDATE doc_presses SET project = ? WHERE id = ?').run(bad, p.id);
    db.prepare('UPDATE records SET project = ? WHERE id = ?').run(bad, p.current_record_id);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-dp-'));
    redactStored(db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') }, { apply: true });
    const pressProject = (db.prepare('SELECT project FROM doc_presses WHERE id = ?').get(p.id) as { project: string }).project;
    expect(pressProject).not.toContain('sk-live');
    expect(getRecord(db, p.current_record_id!)!.project).toBe(pressProject);
  });
});

describe('Doc Press QC376', () => {
  it('reads headings in CRLF documents, and a rule before an underlined heading as a rule (QC376-1)', () => {
    const crlf = '# Intro\r\n\r\nWelcome.\r\n\r\nInstallation\r\n---\r\n\r\nRun it.\r\n';
    expect(splitSections(crlf).map((s) => s.name)).toEqual(['Intro', 'Installation']);
    const out = applyEdits(crlf, [{ section: 'Intro', action: 'replace', text: 'Hello.', basis: [C1] }], { shas: [C1], numbers: [] });
    expect(out.text).toContain('Installation\r\n---\r\n\r\nRun it.\r\n');
    expect(splitSections('# Intro\n\n---\nInstallation\n---\n\nRun it.\n').map((s) => s.name)).toEqual(['Intro', 'Installation']);
  });

  it('keeps a starting file with LF line endings', async () => {
    const { db } = setup();
    const p = await createPress(db, fakeGitHub({ file: '# Guide\r\n\r\nText.\r\n' }).api, { name: 'G', repo: 'acme/bank', path: 'docs/guide.md', trigger: 'manual' });
    expect(getRecord(db, p.current_record_id!)!.body_md).toBe('# Guide\n\nText.\n');
  });

  it("presses only releases on the press's branch, passing over one made elsewhere (QC376-2)", async () => {
    const { db } = setup();
    const p = await createPress(db, fakeGitHub().api, { name: 'G', repo: 'acme/bank', text: GUIDE, trigger: 'release' });
    const other = 'e'.repeat(40);
    const gh = fakeGitHub({
      releases: [
        { tag_name: 'v2-hotfix', draft: false, prerelease: false },
        { tag_name: 'v1.1', draft: false, prerelease: false },
      ],
      refs: { 'v2-hotfix': other },
      offBranch: [other],
    });
    expect(await checkPresses(db, gh.api)).toBe(1);
    expect(pressView(db, p.id).runs[0]).toMatchObject({ to: 'v1.1' });
  });

  it('does not press a rejected release again by itself; Press now still does (QC376-3)', async () => {
    const { db, chat } = setup();
    const p = await createPress(db, fakeGitHub().api, { name: 'G', repo: 'acme/bank', text: GUIDE, trigger: 'release' });
    expect(await checkPresses(db, fakeGitHub().api)).toBe(1);
    submit(db, chat, [{ section: 'Limits', action: 'delete', basis: [C2] }]);
    const r0 = pressView(db, p.id).runs[0]!.id;
    decideRun(db, r0, 'reject', runDiff(db, r0).after_revision_id);
    expect(await checkPresses(db, fakeGitHub().api, Date.now() + 3_600_000)).toBe(0);
    expect((await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id)).run).toBeTruthy();
  });

  it('finds a stable release behind a page of prereleases (QC376-4)', async () => {
    const { db } = setup();
    const p = await createPress(db, fakeGitHub().api, { name: 'G', repo: 'acme/bank', text: GUIDE, trigger: 'release' });
    const base = fakeGitHub();
    const inner = (base.api as unknown as { fetchImpl: typeof fetch }).fetchImpl;
    const api = new GitHubApi('github_pat_' + 'x'.repeat(40), (async (input: string | URL | Request, init?: RequestInit) => {
      const u = String(input);
      if (u.includes('/releases')) {
        const page2 = u.includes('page=2');
        const body = page2 ? [{ tag_name: 'v1.1', draft: false, prerelease: false }] : Array.from({ length: 30 }, (_, i) => ({ tag_name: `v2.0-rc${i}`, draft: false, prerelease: true }));
        return new Response(JSON.stringify(body), {
          headers: { 'content-type': 'application/json', ...(page2 ? {} : { link: '<https://api.github.com/repos/acme/bank/releases?per_page=30&page=2>; rel="next"' }) },
        });
      }
      return inner(input, init);
    }) as typeof fetch);
    expect(await checkPresses(db, api)).toBe(1);
    expect(pressView(db, p.id).runs[0]).toMatchObject({ to: 'v1.1' });
  });
});

describe('Doc Press QC377', () => {
  it('reads a heading with a long run of spaces at once (QC377-1)', () => {
    const doc = `# Example${' '.repeat(2400)}tail\n\n## Safe\nbody\n`;
    const start = Date.now();
    const s = splitSections(doc);
    expect(Date.now() - start).toBeLessThan(100);
    expect(s.map((x) => x.name)).toEqual(['Example tail', 'Safe']);
    const names = (md: string) => splitSections(md).map((x) => [x.name, x.level]);
    expect(names('## Name ##\n')).toEqual([['Name', 2]]);
    expect(names('#hashtag\n')).toEqual([['', 0]]); // not a heading: the text before any heading
    expect(names('####### seven\n')).toEqual([['', 0]]);
  });

  it('splits a document of the largest size kept in well under a second', () => {
    const part = '## Section\n\nSome text with `code`, *emphasis* and a [link](https://example.com).\n\n- a list item\n- another\n\n';
    const doc = part.repeat(Math.floor(DOCPRESS_LIMITS.docMax / part.length));
    const start = Date.now();
    const s = splitSections(doc);
    expect(Date.now() - start).toBeLessThan(1500);
    expect(s.length).toBe(Math.floor(DOCPRESS_LIMITS.docMax / part.length));
  });

  it('finds sections where the screen shows headings: in the document, not inside quotes, lists or HTML (the parser)', () => {
    const doc = [
      '# Guide',
      '',
      '> ## Quoted heading',
      '> stays in Guide',
      '',
      '- ## In a list',
      '',
      '<div>',
      '# not a heading in HTML',
      '</div>',
      '',
      '| a | b |',
      '| - | - |',
      '| # | x |',
      '',
      'Setext *with* `code`',
      '====================',
      '',
      '## [Linked](https://example.com) **bold**',
      '',
      'end',
    ].join('\n');
    expect(splitSections(doc).map((x) => [x.name, x.level])).toEqual([
      ['Guide', 1],
      ['Setext with code', 1],
      ['Linked bold', 2],
    ]);
    // Editing one keeps the others exactly; a heading named as the reader sees it is found.
    const out = applyEdits(doc, [{ section: 'Setext with code', action: 'replace', text: 'New text.', basis: [C1] }], { shas: [C1], numbers: [] });
    expect(out.errors).toEqual([]);
    expect(out.text.startsWith(doc.slice(0, doc.indexOf('Setext')))).toBe(true);
    expect(out.text).toContain('## [Linked](https://example.com) **bold**\n\nend');
  });

  it('keeps an empty heading as a section boundary, so editing its neighbour keeps it (QC377-2)', () => {
    const doc = '# Intro\n\nOld intro.\n\n#\n\nKEEP THIS SECTION\n\n## End\n\nBye.\n';
    expect(splitSections(doc).map((s) => [s.heading, s.name])).toEqual([
      ['# Intro', 'Intro'],
      ['#', ''],
      ['## End', 'End'],
    ]);
    const out = applyEdits(doc, [{ section: 'Intro', action: 'replace', text: 'New intro.', basis: [C1] }], { shas: [C1], numbers: [] });
    expect(out.text).toContain('#\n\nKEEP THIS SECTION\n');
  });

  it('marks a rejected proposal and its brief rejected, so neither is searched or written into briefs (QC377-3)', async () => {
    const { db, chat } = setup();
    const p = await createPress(db, fakeGitHub().api, { name: 'Guide', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id);
    submit(db, chat, [{ section: 'Limits', action: 'delete', basis: [C2] }]);
    const run = pressView(db, p.id).runs[0]!;
    decideRun(db, run.id, 'reject', runDiff(db, run.id).after_revision_id);
    expect(getRecord(db, run.version_record_id!)!.review_state).toBe('rejected');
    expect(getRecord(db, run.brief_record_id!)!.review_state).toBe('rejected');
  });

  it('passes over a release whose tag is gone and presses the next one (QC377-4)', async () => {
    const { db } = setup();
    const p = await createPress(db, fakeGitHub().api, { name: 'G', repo: 'acme/bank', text: GUIDE, trigger: 'release' });
    const gh = fakeGitHub({
      releases: [
        { tag_name: 'v2-removed', draft: false, prerelease: false },
        { tag_name: 'v1.1', draft: false, prerelease: false },
      ],
    });
    expect(await checkPresses(db, gh.api)).toBe(1); // v2-removed: 404 from the fake
    expect(pressView(db, p.id).runs[0]).toMatchObject({ to: 'v1.1' });
  });
});

describe('Doc Press QC378', () => {
  it('reads a heading with a very long run of spaces at once, editing included (QC378-1)', () => {
    const doc = `# Example${' '.repeat(100_000)}tail\n\nOld.\n\n## Safe\n\nbody\n`;
    const start = Date.now();
    expect(splitSections(doc).map((x) => x.name)).toEqual(['Example tail', 'Safe']);
    const out = applyEdits(doc, [{ section: 'Safe', action: 'replace', text: 'New.', basis: [C1] }], { shas: [C1], numbers: [] });
    expect(Date.now() - start).toBeLessThan(500);
    expect(out.errors).toEqual([]);
    expect(out.text.startsWith(doc.slice(0, doc.indexOf('## Safe')))).toBe(true);
  });

  it('marks proposals rejected before QC377-3, and their briefs, rejected on upgrade (QC378-2)', async () => {
    const { db, chat } = setup();
    const p = await createPress(db, fakeGitHub().api, { name: 'Guide', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id);
    submit(db, chat, [{ section: 'Limits', action: 'delete', basis: [C2] }]);
    const run = pressView(db, p.id).runs[0]!;
    // As a rejection was kept before: the run rejected and its proposal archived, both records still unreviewed.
    db.prepare("UPDATE doc_press_runs SET status = 'rejected', decided_at = '2026-10-29T12:00:00.000Z' WHERE id = ?").run(run.id);
    db.prepare("UPDATE records SET lifecycle_state = 'archived' WHERE id = ?").run(run.version_record_id);
    expect(getRecord(db, run.brief_record_id!)!.review_state).toBe('unreviewed');
    db.exec(MIGRATIONS.find((m) => m.version === 180)!.sql);
    for (const id of [run.version_record_id!, run.brief_record_id!]) {
      expect(getRecord(db, id)!.review_state).toBe('rejected');
      expect(db.prepare("SELECT at FROM review_events WHERE record_id = ? AND state = 'rejected'").all(id)).toEqual([{ at: '2026-10-29T12:00:00.000Z' }]);
    }
    // Run again: nothing more.
    db.exec(MIGRATIONS.find((m) => m.version === 180)!.sql);
    expect(db.prepare("SELECT COUNT(*) AS n FROM review_events WHERE record_id = ? AND state = 'rejected'").get(run.brief_record_id)).toEqual({ n: 1 });
  });

  it('finds a section by its name as shown or its heading line as written, and refuses one that means two (QC378-3)', () => {
    const doc = '## API\n\none\n\n## API \\#\n\ntwo\n';
    expect(splitSections(doc).map((x) => x.name)).toEqual(['API', 'API #']);
    const edit = (section: string, d = doc) => applyEdits(d, [{ section, action: 'replace', text: 'NEW', basis: [C1] }], { shas: [C1], numbers: [] });
    expect(edit('API #').text).toBe('## API\n\none\n\n## API \\#\n\nNEW\n');
    expect(edit('## API \\#').text).toBe('## API\n\none\n\n## API \\#\n\nNEW\n');
    expect(edit('API').text).toBe('## API\n\nNEW\n\n## API \\#\n\ntwo\n');
    expect(edit('## API').text).toBe('## API\n\nNEW\n\n## API \\#\n\ntwo\n');
    expect(edit('API & more', '## API &amp; more\n\nx\n').errors).toEqual([]); // as shown
    expect(edit('## API &amp; more', '## API &amp; more\n\nx\n').errors).toEqual([]); // as written
    expect(edit('API &amp; more', '## API &amp; more\n\nx\n').errors).toEqual([]); // as written, without the #s
    expect(edit('API more', '## API &amp; more\n\nx\n').errors).toEqual([expect.stringMatching(/no section with that heading/)]);
    // "## API" is a section's shown name ("# \## API") and another's heading line ("## API"): not guessed.
    expect(edit('## API', '# \\## API\n\na\n\n## API\n\nb\n').errors).toEqual([expect.stringMatching(/one section read one way and another read another way/)]);
  });

  it('splits every kind of line ending and heading into contiguous spans of the text, kept exactly (CQ378-2)', () => {
    const corpus: [string, string, string[]][] = [
      ['CRLF', 'Intro\r\n\r\n# One\r\n\r\nbody\r\n\r\n## Two\r\ntext\r\n', ['One', 'Two']],
      ['lone CR', 'Intro\r\r# One\r\rbody\r\r## Two\rtext\r', ['One', 'Two']],
      ['mixed', '# One\r\nbody\n\n## Two\r\rtext\n', ['One', 'Two']],
      ['tabs', '#\tOne\tA\n\nbody\n\n ##\tTwo\t##\t\ntext\n', ['One A', 'Two']],
      ['NUL', '# On\0e\n\nbo\0dy\n\n## Two\n', ['On�e', 'Two']],
      ['setext over two lines', 'Intro\n\nOne\nstill one\n===\n\nbody\n\nTwo\r\n---\r\ntext', ['One still one', 'Two']],
      ['indented', '   # One\n\nbody\n\n  Two\n  ---\n', ['One', 'Two']],
      ['front matter', '---\ntitle: x\n---\n\n# One\n\nbody\n', ['title: x', 'One']],
    ];
    for (const [what, doc, names] of corpus) {
      const s = splitSections(doc);
      expect(s.filter((x) => x.heading !== null).map((x) => x.name), what).toEqual(names);
      // Contiguous, covering the whole text, each heading where its section starts.
      expect(s[0]!.start, what).toBe(0);
      s.forEach((x, i) => {
        expect(x.end, what).toBe(s[i + 1]?.start ?? doc.length);
        if (x.heading !== null) expect(doc.slice(x.start).startsWith(x.heading), what).toBe(true);
      });
      expect(applyEdits(doc, [], { shas: [], numbers: [] }).text, what).toBe(doc);
      // Editing the last section keeps everything before it exactly.
      const last = s[s.length - 1]!;
      const out = applyEdits(doc, [{ section: last.name, action: 'replace', text: 'NEW', basis: [C1] }], { shas: [C1], numbers: [] });
      expect(out.errors, what).toEqual([]);
      expect(out.text.startsWith(doc.slice(0, last.start)), what).toBe(true);
    }
  });

  it('rejects only the proposal the owner was shown (QC378-4)', async () => {
    const { db, chat } = setup();
    const p = await createPress(db, fakeGitHub().api, { name: 'Guide', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id);
    submit(db, chat, [{ section: 'Limits', action: 'delete', basis: [C2] }]);
    const run = pressView(db, p.id).runs[0]!;
    expect(() => decideRun(db, run.id, 'reject')).toThrow(/changed since you opened it/);
    expect(() => decideRun(db, run.id, 'reject', 'rev_other')).toThrow(/changed since you opened it/);
    expect(pressView(db, p.id).runs[0]!.status).toBe('proposed');
    decideRun(db, run.id, 'reject', runDiff(db, run.id).after_revision_id);
    expect(pressView(db, p.id).runs[0]!.status).toBe('rejected');
  });
});

describe('Doc Press QC379', () => {
  it('matches a heading line against the document, where its reference links mean something (QC379-1)', () => {
    const doc = '## [API][target]\n\none\n\n## \\[API\\]\\[target\\]\n\ntwo\n\n[target]: https://example.test\n';
    expect(splitSections(doc).map((x) => x.name)).toEqual(['API', '[API][target]']);
    const edit = (section: string) => applyEdits(doc, [{ section, action: 'replace', text: 'NEW', basis: [C1] }], { shas: [C1], numbers: [] });
    expect(edit('## [API][target]').text.startsWith('## [API][target]\n\nNEW\n\n## \\[API')).toBe(true);
    expect(edit('API').text.startsWith('## [API][target]\n\nNEW\n\n## \\[API')).toBe(true);
    // The second's shown name is the first's text as written: not guessed.
    expect(edit('[API][target]').errors).toEqual([expect.stringMatching(/read one way and another read another way/)]);
    expect(edit('## \\[API\\]\\[target\\]').text.startsWith('## [API][target]\n\none\n\n## \\[API\\]\\[target\\]\n\nNEW\n')).toBe(true);
    // Written without the #s, the usual way to name a heading with Markdown in it.
    const bold = '# Guide\n\n## Using **bold** words\n\nold\n';
    expect(applyEdits(bold, [{ section: 'Using **bold** words', action: 'replace', text: 'NEW', basis: [C1] }], { shas: [C1], numbers: [] }).text).toBe('# Guide\n\n## Using **bold** words\n\nNEW\n');
    expect(applyEdits(bold, [{ section: 'Using bold words', action: 'replace', text: 'NEW', basis: [C1] }], { shas: [C1], numbers: [] }).text).toBe('# Guide\n\n## Using **bold** words\n\nNEW\n');
  });

  it('accepts nothing whose version in use was deleted after it was proposed (QC379-2)', async () => {
    const { db, chat } = setup();
    const p = await createPress(db, fakeGitHub().api, { name: 'Guide', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id);
    submit(db, chat, [{ section: 'Limits', action: 'replace', text: 'Uploads are at most 100 MB.', basis: [C2] }]);
    const run = pressView(db, p.id).runs[0]!;
    const shown = runDiff(db, run.id).after_revision_id;
    requestDeletion(db, [p.current_record_id!]);
    expect(() => decideRun(db, run.id, 'accept', shown)).toThrow(/was deleted|Only a proposed version/);
    expect(pressView(db, p.id).press).toMatchObject({ current_version: 1, current_record_id: p.current_record_id });
    expect(getRecord(db, run.version_record_id!)!.review_state).not.toBe('confirmed');
  });

  it('keeps an edit body exactly as written, an indented code block included (QC379-3)', () => {
    const code = '    curl --help\n    echo done';
    const r = applyEdits(GUIDE, [{ section: 'Limits', action: 'replace', text: `\n\n${code}\n\n`, basis: [C1] }], { shas: [C1], numbers: [] });
    expect(r.text).toContain(`## Limits\n\n${code}\n`);
    const a = applyEdits(GUIDE, [{ section: 'Export', action: 'insert_after', heading: '## Usage', text: code, basis: [C1] }], { shas: [C1], numbers: [] });
    expect(a.text).toContain(`## Usage\n\n${code}\n`);
    expect(splitSections(r.text).map((s) => s.name)).toEqual(['User guide', 'Export', 'Limits']);
  });
});

describe('Doc Press QC380', () => {
  it('finds sections among many repeated headings at once, for a full list of edits (QC380-1)', () => {
    const doc = '# A\n'.repeat(Math.floor(240_000 / 4));
    const edits = Array.from({ length: DOCPRESS_LIMITS.edits }, (_, i) => ({ section: '# A', occurrence: i + 1, action: 'replace' as const, text: `N${i}`, basis: [C1] }));
    const start = Date.now();
    const out = applyEdits(doc, edits, { shas: [C1], numbers: [] });
    expect(Date.now() - start).toBeLessThan(1500);
    expect(out.errors).toEqual([]);
    expect(out.text.startsWith('# A\n\nN0\n\n# A\n\nN1\n')).toBe(true);
  });

  it('accepts nothing built on an earlier version deleted since (QC380-2)', async () => {
    const { db, chat } = setup();
    const HEAD2 = 'e5f6a7b8'.repeat(5);
    const p = await createPress(db, fakeGitHub().api, { name: 'Guide', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    const v1 = p.current_record_id!;
    await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id);
    submit(db, chat, [{ section: 'Limits', action: 'replace', text: 'Uploads are at most 100 MB.', basis: [C2] }]);
    const first = pressView(db, p.id).runs[0]!;
    decideRun(db, first.id, 'accept', runDiff(db, first.id).after_revision_id);
    expect(pressView(db, p.id).press.current_version).toBe(2);
    await pressNow(db, fakeGitHub({ head: HEAD2 }).api, p.id);
    submit(db, chat, [{ section: 'Export', action: 'replace', text: 'Export writes JSON too.', basis: [C1] }]);
    const second = pressView(db, p.id).runs.find((r) => r.status === 'proposed')!;
    const shown = runDiff(db, second.id).after_revision_id;
    requestDeletion(db, [v1]);
    expect(() => decideRun(db, second.id, 'accept', shown)).toThrow(/was deleted|Only a proposed version/);
    expect(pressView(db, p.id).press.current_version).toBe(2);
  });
});

describe('Doc Press QC381', () => {
  it('keeps record ids out of press names, and never sends one kept from before (QC381-1)', async () => {
    const { db } = setup();
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Restricted', source: 'manual', bodyMd: 'x', originKind: 'owner' });
    await expect(createPress(db, fakeGitHub().api, { name: `Guide [${secret}]`, repo: 'acme/bank', text: GUIDE, trigger: 'manual' })).rejects.toThrow(/must not name a TensorBank record/);
    const p = await createPress(db, fakeGitHub().api, { name: 'Guide', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    expect(() => updatePress(db, p.id, { name: `Guide ${secret}` })).toThrow(/must not name a TensorBank record/);
    db.prepare('UPDATE doc_presses SET name = ? WHERE id = ?').run(`Guide ${secret}`, p.id);
    expect((await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id)).why).toMatch(/Rename the press/);
    expect(pressView(db, p.id).press.last_error).toMatch(/Rename the press/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE task = 'doc-press'").get()).toEqual({ n: 0 });
  });

  it('withdraws a run whose document was deleted without waiting for a worker, so the press can start again (QC381-2)', async () => {
    const { db } = setup();
    const p = await createPress(db, fakeGitHub().api, { name: 'Guide', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id);
    requestDeletion(db, [p.current_record_id!]);
    expect(pressView(db, p.id).runs[0]!.status).toBe('withdrawn');
    const again = await restartPress(db, fakeGitHub({ head: HEAD }).api, p.id, { text: GUIDE });
    expect(again.current_version).toBe(2);
  });

  it('gives an empty document a place for text (QC381-3)', () => {
    expect(splitSections('')).toEqual([{ heading: null, name: '', level: 0, start: 0, end: 0 }]);
    const r = applyEdits('', [{ section: '', action: 'replace', text: '# Guide\n\nHello.', basis: [C1] }], { shas: [C1], numbers: [] });
    expect(r).toMatchObject({ errors: [], text: '# Guide\n\nHello.\n' });
    const a = applyEdits('', [{ section: '', action: 'insert_after', heading: '## Start', text: 'Begin.', basis: [C1] }], { shas: [C1], numbers: [] });
    expect(a).toMatchObject({ errors: [], text: '## Start\n\nBegin.\n' });
    // Every section deleted: empty, and still editable.
    const gone = applyEdits(GUIDE, ['User guide', 'Export', 'Limits'].map((section) => ({ section, action: 'delete' as const, basis: [C1] })), { shas: [C1], numbers: [] });
    expect(gone.text).toBe('');
    expect(applyEdits(gone.text, [{ section: '', action: 'replace', text: 'Back.', basis: [C1] }], { shas: [C1], numbers: [] }).text).toBe('Back.\n');
  });

  it("keeps the reason an automatic check can't press (QC381-4)", async () => {
    const { db } = setup();
    const p = await createPress(db, fakeGitHub().api, { name: 'Guide', repo: 'acme/bank', text: GUIDE, trigger: 'release' });
    expect(await checkPresses(db, fakeGitHub({ compare: { status: 'diverged' } }).api)).toBe(0);
    expect(pressView(db, p.id).press.last_error).toMatch(/history diverged/);
    // Nothing new is not an error.
    db.prepare('UPDATE doc_presses SET base_ref = ?, last_checked_at = NULL WHERE id = ?').run(HEAD, p.id);
    expect(await checkPresses(db, fakeGitHub().api)).toBe(0);
    expect(pressView(db, p.id).press.last_error).toBeNull();
  });
});

describe('Doc Press QC382', () => {
  it('withdraws work queued with a record id in its press name, and cites what stored versions name (QC382-1)', async () => {
    const { db, chat } = setup();
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Restricted', source: 'manual', bodyMd: 'x', originKind: 'owner' });
    const p = await createPress(db, fakeGitHub().api, { name: 'Guide', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id);
    // As stored before QC381-1: a name naming a record, in the queued work and in a version's title.
    db.prepare("UPDATE work_items SET params = json_set(params, '$.document.name', ?) WHERE task = 'doc-press'").run(`Guide ${secret}`);
    db.prepare('UPDATE revisions SET title = ? WHERE record_id = ?').run(`Guide ${secret} v1`, p.current_record_id);
    expect(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, DOC_TASK), 1, { principal: chat }).items).toHaveLength(0); // never handed out
    const out = repairDocPressNames(db);
    expect(out.edges).toBe(1);
    expect(db.prepare("SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'").get(p.current_record_id, secret)).toBeTruthy();
    expect(pressView(db, p.id).runs[0]!.status).toBe('withdrawn');
  });

  it('does not press a release deleted from TensorBank again and again (QC382-2)', async () => {
    const { db } = setup();
    const p = await createPress(db, fakeGitHub().api, { name: 'Guide', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id);
    requestDeletion(db, [pressView(db, p.id).runs[0]!.release_record_id!]);
    expect(pressView(db, p.id).runs[0]!.status).toBe('withdrawn');
    const again = await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id);
    expect(again).toMatchObject({ why: expect.stringMatching(/was deleted from TensorBank/) });
    expect(pressView(db, p.id).runs).toHaveLength(1);
    expect(pressView(db, p.id).press.last_error).toMatch(/was deleted from TensorBank/);
  });

  it('presses nothing the owner rejected, and withdraws pending work when they do (QC382-3)', async () => {
    const { db } = setup();
    const p = await createPress(db, fakeGitHub().api, { name: 'Guide', repo: 'acme/bank', text: GUIDE, trigger: 'manual' });
    await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id);
    setReviewState(db, p.current_record_id!, 'rejected');
    expect(pressView(db, p.id).runs[0]!.status).toBe('withdrawn');
    expect((await pressNow(db, fakeGitHub({ head: HEAD }).api, p.id)).why).toMatch(/rejected/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE task = 'doc-press' AND status = 'pending'").get()).toEqual({ n: 0 });
  });

  it('lets an edit name every section of a document it keeps (QC382-4)', async () => {
    const { db } = setup();
    const long = `## ${'w'.repeat(400)}`;
    const doc = `${long}\n\nold\n`;
    expect(applyEdits(doc, [{ section: long, action: 'replace', text: 'NEW', basis: [C1] }], { shas: [C1], numbers: [] }).text).toBe(`${long}\n\nNEW\n`);
    const many = '# A\n'.repeat(1001);
    const last = applyEdits(many, [{ section: 'A', occurrence: 1001, action: 'replace', text: 'END', basis: [C1] }], { shas: [C1], numbers: [] });
    expect(last.errors).toEqual([]);
    expect(last.text.endsWith('# A\n\nEND\n')).toBe(true);
    await expect(createPress(db, fakeGitHub().api, { name: 'G', repo: 'acme/bank', text: `# ${'h'.repeat(DOCPRESS_LIMITS.sectionMax)}\n`, trigger: 'manual' })).rejects.toThrow(/heading in the document is over/);
  });
});
