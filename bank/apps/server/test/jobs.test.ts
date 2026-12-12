import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { createJob, deleteJob, exportJob, jobFrom, listJobs, progressJobRuns, runJob, setJobGrant, updateJob } from '../src/jobs.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { recordIdsIn } from '../src/records.js';
import { createPrincipal, setPrincipalStatus } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { reconcileJobs } from '../src/restore.js';
import { runScheduleNow } from '../src/scheduler.js';
import { newId, nowIso } from '../src/util.js';
import { createWorkItem } from '../src/work.js';
import { renameProject } from '../src/projects.js';
import { redactStored } from '../src/maintenance.js';
import type { VectorIndex } from '../src/vectors/index.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

function setup() {
  const deps = makeDeps();
  const { db } = deps;
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const plan = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch plan', project: 'Launch', source: 'manual', bodyMd: 'The launch is in March after the supplier delay.', originKind: 'owner', reviewState: 'confirmed' });
  // A question asked in Ask, answered by ChatGPT (and confirmed by the owner: that never carries over).
  const ask = createWorkItem(db, 'answer', [plan], false, { question: 'When is the launch?', project: 'Launch' });
  const answer = insertRecord(db, { kind: 'derived', type: 'answer', title: 'When is the launch?', project: 'Launch', source: 'tensorbank', bodyMd: 'In March.', originKind: 'ai', reviewState: 'confirmed' });
  db.prepare("UPDATE work_items SET status = 'done', result_record_id = ? WHERE id = ?").run(answer, ask);
  db.prepare("INSERT INTO enrichments (id, record_id, task, playbook_version, playbook_sha256, model_reported, principal_id, work_item_id, created_at) VALUES (?, ?, 'answer', 1, 'x', 'gpt', ?, ?, ?)").run(
    newId('enr'),
    answer,
    chatgpt.id,
    ask,
    nowIso(),
  );
  const until = new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);
  return { ...deps, chatgpt, plan, ask, until };
}

const runs = (db: ReturnType<typeof makeDeps>['db'], job: string) => db.prepare('SELECT state, detail, version, work_id FROM job_runs WHERE job_id = ? ORDER BY started_at, rowid').all(job) as { state: string; detail: string; version: number; work_id: string | null }[];

describe('repeatable jobs (E)', () => {
  it('a question made repeatable runs only within its standing grant, and each run is new, unreviewed work', async () => {
    const { db, ask, chatgpt, until } = setup();
    const from = jobFrom(db, { kind: 'ask', work_id: ask });
    expect(from.definition).toMatchObject({ kind: 'ask', question: 'When is the launch?', project: 'Launch', connections: [chatgpt.id] });
    const job = createJob(db, from);
    // No grant yet: refused.
    expect((await runJob(db, undefined, job)).state).toBe('refused');
    setJobGrant(db, job, { runs: 2, until });
    const r = await runJob(db, undefined, job);
    expect(r.state).toBe('queued');
    const work = runs(db, job).at(-1)!.work_id!;
    expect(db.prepare('SELECT task, status, params FROM work_items WHERE id = ?').get(work)).toMatchObject({ task: 'answer', status: 'pending' });
    // One open run at a time.
    expect((await runJob(db, undefined, job)).state).toBe('skipped');
    // Done in time: met. The grant is a run less.
    db.prepare("UPDATE work_items SET status = 'done', updated_at = ? WHERE id = ?").run(nowIso(), work);
    progressJobRuns(db);
    expect(runs(db, job).find((x) => x.work_id === work)!.state).toBe('met');
    expect(listJobs(db)[0]!.grant!.runs_left).toBe(1);
    await runJob(db, undefined, job);
    // Used up.
    db.prepare("UPDATE work_items SET status = 'done' WHERE task = 'answer'").run();
    progressJobRuns(db);
    expect((await runJob(db, undefined, job)).detail).toMatch(/used up/);
  });

  it('refuses a run past its grant’s day, or with a connection it needs not active; a missed deadline is missed', async () => {
    const { db, ask, chatgpt, until } = setup();
    const job = createJob(db, jobFrom(db, { kind: 'ask', work_id: ask }));
    expect(() => setJobGrant(db, job, { runs: 5, until: '2020-01-01' })).toThrow(/within/);
    setJobGrant(db, job, { runs: 5, until });
    setPrincipalStatus(db, chatgpt.id, 'disabled');
    expect((await runJob(db, undefined, job)).detail).toMatch(/not active/);
    setPrincipalStatus(db, chatgpt.id, 'active');
    expect((await runJob(db, undefined, job)).state).toBe('queued');
    progressJobRuns(db, Date.now() + 25 * 3600_000);
    expect(runs(db, job).at(-1)!.state).toBe('missed');
  });

  it('is parameterised and versioned, and exported without this bank’s grant', async () => {
    const { db, until } = setup();
    expect(() => createJob(db, { name: 'Client check', definition: { kind: 'ask', question: 'What did {client} decide?', parameters: [], connections: [] } })).toThrow(/client/);
    const job = createJob(db, { name: 'Client check', definition: { kind: 'ask', question: 'What did {client} decide about the launch?', parameters: [{ name: 'client', label: 'Client', default: 'the supplier' }], connections: [] } });
    setJobGrant(db, job, { runs: 3, until });
    await runJob(db, undefined, job, { values: { client: 'Acme' } });
    const w = runs(db, job).at(-1)!;
    expect(JSON.parse((db.prepare('SELECT params FROM work_items WHERE id = ?').get(w.work_id) as { params: string }).params).question).toBe('What did Acme decide about the launch?');
    updateJob(db, job, { definition: { question: 'What did {client} decide about the price?' } });
    const e = exportJob(db, job);
    expect(e).toMatchObject({ format: 'tensorbank-job', version: 2 });
    expect((e.versions as unknown[]).length).toBe(2);
    expect(JSON.stringify(e)).not.toContain('grant');
    expect(w.version).toBe(1);
  });

  it('runs from its own schedule', async () => {
    const { db, ask, until } = setup();
    const job = createJob(db, jobFrom(db, { kind: 'ask', work_id: ask }));
    setJobGrant(db, job, { runs: 1, until });
    const s = listJobs(db)[0]!.schedule!;
    expect(await runScheduleNow(db, s.id, { sealKey: () => Buffer.alloc(32), playbooksDir: PLAYBOOKS_DIR })).toMatchObject({ state: 'finished' });
    expect(runs(db, job).at(-1)!.state).toBe('queued');
  });

  it('a brief job refreshes the project’s brief, or says it is up to date', async () => {
    const { db, until } = setup();
    insertRecord(db, { kind: 'source', type: 'note', title: 'Kickoff', project: 'Launch', source: 'manual', bodyMd: 'Kickoff notes.', originKind: 'owner', reviewState: 'confirmed' });
    const job = createJob(db, jobFrom(db, { kind: 'brief', project: 'Launch' }));
    setJobGrant(db, job, { runs: 2, until });
    expect((await runJob(db, undefined, job)).state).toBe('queued');
  });

  it('a restore never gives a job more grant than either bank did; a deleted record takes the question that quoted it', () => {
    const { db, ask, until, plan, config } = setup();
    const job = createJob(db, jobFrom(db, { kind: 'ask', work_id: ask }));
    setJobGrant(db, job, { runs: 5, until });
    const restored = new Database(db.serialize());
    // The owner revoked it since: the restored bank's grant goes too.
    setJobGrant(db, job, null);
    reconcileJobs(restored, db);
    expect((restored.prepare('SELECT grant_runs_left FROM jobs').get() as { grant_runs_left: number | null }).grant_runs_left).toBeNull();
    restored.close();
    updateJob(db, job, { definition: { question: 'Is the launch in March after the supplier delay?' } });
    requestDeletion(db, [plan]);
    purgeDeletions(db, { artifactsDir: config.artifactsDir, backupsDir: config.backupsDir });
    const def = JSON.parse((db.prepare('SELECT definition FROM jobs WHERE id = ?').get(job) as { definition: string }).definition) as { question: string };
    expect(def.question).toBe('');
  });
});

describe('QC396', () => {
  const stub = (during: () => void) => ({ nearest: async () => (during(), []) }) as unknown as VectorIndex;

  it('QC396-1: a Run now value and the project are checked together for credentials', async () => {
    const { db, until } = setup();
    const job = createJob(db, { name: 'Lookup', definition: { kind: 'ask', question: '{term}', project: '"TestOnly42!AB"', parameters: [{ name: 'term', label: 'Term', default: 'the launch' }], connections: [] } });
    setJobGrant(db, job, { runs: 3, until });
    expect((await runJob(db, undefined, job, { values: { term: 'DB_PASSWORD =' } })).detail).toMatch(/credentials/);
  });

  it('QC396-2 and 4: a grant ended, a connection disabled, or a definition scrubbed during the search is refused', async () => {
    const { db, ask, chatgpt, until } = setup();
    const job = createJob(db, jobFrom(db, { kind: 'ask', work_id: ask }));
    setJobGrant(db, job, { runs: 5, until });
    expect((await runJob(db, stub(() => db.prepare('UPDATE jobs SET grant_until = ?').run('2020-01-01T00:00:00.000Z')), job)).state).toBe('refused');
    setJobGrant(db, job, { runs: 5, until });
    expect((await runJob(db, stub(() => setPrincipalStatus(db, chatgpt.id, 'disabled')), job)).state).toBe('refused');
    setPrincipalStatus(db, chatgpt.id, 'active');
    expect((await runJob(db, stub(() => db.prepare("UPDATE jobs SET definition = json_set(definition, '$.question', '')").run()), job)).detail).toMatch(/changed meanwhile/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE task = 'answer' AND status = 'pending'").get()).toEqual({ n: 0 });
  });

  it('QC396-3 and 5: a deleted record taking a job’s project suspends it; its quoting name goes from the job and its schedule', async () => {
    const { db, until, config } = setup();
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Secret Merger Project', source: 'manual', bodyMd: 'About the Secret Merger Project.', originKind: 'owner', reviewState: 'confirmed' });
    const job = createJob(db, { name: 'Secret Merger Project check', definition: { kind: 'ask', question: 'What changed recently?', project: 'Secret Merger Project', parameters: [], connections: [] } });
    setJobGrant(db, job, { runs: 3, until });
    requestDeletion(db, [secret]);
    purgeDeletions(db, { artifactsDir: config.artifactsDir, backupsDir: config.backupsDir });
    const j = db.prepare('SELECT name, definition, grant_runs_left, schedule_id FROM jobs WHERE id = ?').get(job) as { name: string; definition: string; grant_runs_left: number | null; schedule_id: string };
    expect(JSON.parse(j.definition)).toMatchObject({ project: null, scope_removed: true });
    expect(j.grant_runs_left).toBeNull();
    expect(j.name).not.toContain('Secret Merger');
    expect((db.prepare('SELECT name FROM schedules WHERE id = ?').get(j.schedule_id) as { name: string }).name).not.toContain('Secret Merger');
    setJobGrant(db, job, { runs: 3, until });
    expect((await runJob(db, undefined, job)).detail).toMatch(/project was removed/);
  });

  it('QC396-6: a restore withdraws queued work the earlier bank no longer had queued', async () => {
    const { db, ask, until } = setup();
    const job = createJob(db, jobFrom(db, { kind: 'ask', work_id: ask }));
    setJobGrant(db, job, { runs: 5, until });
    await runJob(db, undefined, job);
    const restored = new Database(db.serialize());
    db.prepare("UPDATE job_runs SET state = 'missed'").run();
    reconcileJobs(restored, db);
    expect((restored.prepare("SELECT COUNT(*) AS n FROM work_items WHERE task = 'answer' AND status = 'pending'").get() as { n: number }).n).toBe(0);
    restored.close();
  });

  it('QC396-7: two runs at once queue one', async () => {
    const { db, ask, until } = setup();
    const job = createJob(db, jobFrom(db, { kind: 'ask', work_id: ask }));
    setJobGrant(db, job, { runs: 5, until });
    const both = await Promise.all([runJob(db, stub(() => {}), job), runJob(db, stub(() => {}), job)]);
    expect(both.map((r) => r.state).sort()).toEqual(['queued', 'skipped']);
  });

  it('QC396-9, 10 and 12: a long question makes a job; a rename carries it; record ids are refused', () => {
    const { db } = setup();
    const job = createJob(db, { name: 'Ask: What changed in the launch plan since last Thursday afternoon?', definition: { kind: 'ask', question: 'What changed in the launch plan since last Thursday afternoon?', project: 'Launch', parameters: [], connections: [] } });
    renameProject(db, 'Launch', 'Launch 2027');
    expect(JSON.parse((db.prepare('SELECT definition FROM jobs WHERE id = ?').get(job) as { definition: string }).definition).project).toBe('Launch 2027');
    renameProject(db, 'Launch 2027', null);
    expect(JSON.parse((db.prepare('SELECT definition FROM jobs WHERE id = ?').get(job) as { definition: string }).definition)).toMatchObject({ project: null, scope_removed: true });
    const rid = insertRecord(db, { kind: 'source', type: 'note', title: 'X', source: 'manual', bodyMd: 'X.', originKind: 'owner', reviewState: 'confirmed' });
    expect(() => createJob(db, { name: 'By id', definition: { kind: 'ask', question: `What does ${rid} say?`, parameters: [], connections: [] } })).toThrow(/record ids/);
  });

  it('QC396-13: met by when the work was done, not when it last changed', async () => {
    const { db, ask, until } = setup();
    const job = createJob(db, jobFrom(db, { kind: 'ask', work_id: ask }));
    setJobGrant(db, job, { runs: 5, until });
    await runJob(db, undefined, job);
    const work = runs(db, job).at(-1)!.work_id!;
    db.prepare("UPDATE work_items SET status = 'done', completed_at = ?, updated_at = ? WHERE id = ?").run(nowIso(), new Date(Date.now() + 48 * 3600_000).toISOString(), work);
    progressJobRuns(db, Date.now() + 48 * 3600_000);
    expect(runs(db, job).at(-1)!.state).toBe('met');
  });
});

describe('QC397', () => {
  const stub = (during: () => void) => ({ nearest: async () => (during(), []) }) as unknown as VectorIndex;

  it('QC397-1 and 2: a restore keeps queued work only if it was still pending, following replacements', async () => {
    const { db, ask, until } = setup();
    const job = createJob(db, jobFrom(db, { kind: 'ask', work_id: ask }));
    setJobGrant(db, job, { runs: 5, until });
    await runJob(db, undefined, job);
    const w1 = runs(db, job).at(-1)!.work_id!;
    // The backup: its work replaced (W1 withdrawn for W2), W2 pending.
    const w2 = createWorkItem(db, 'answer', JSON.parse((db.prepare('SELECT input_record_ids FROM work_items WHERE id = ?').get(w1) as { input_record_ids: string }).input_record_ids) as string[], false, { question: 'When is the launch?' });
    db.prepare("UPDATE work_items SET status = 'cancelled', params = json_set(params, '$.replaced_by', ?) WHERE id = ?").run(w2, w1);
    const restored = new Database(db.serialize());
    // Since: W2 done, though the run's status hasn't been brought up to date.
    db.prepare("UPDATE work_items SET status = 'done', completed_at = ? WHERE id = ?").run(nowIso(), w2);
    reconcileJobs(restored, db);
    expect((restored.prepare('SELECT status FROM work_items WHERE id = ?').get(w2) as { status: string }).status).toBe('cancelled');
    // Without the earlier bank, the replacement is withdrawn too.
    const again = new Database(db.serialize());
    again.prepare("UPDATE work_items SET status = 'pending' WHERE id = ?").run(w2);
    again.prepare("UPDATE job_runs SET state = 'queued'").run();
    reconcileJobs(again, null);
    expect((again.prepare('SELECT status FROM work_items WHERE id = ?').get(w2) as { status: string }).status).toBe('cancelled');
    restored.close();
    again.close();
  });

  it('QC397-3: a credential split between a job’s name and question is refused', () => {
    const { db } = setup();
    expect(() => createJob(db, { name: 'DB_PASSWORD =', definition: { kind: 'ask', question: '"TestOnly42!AB"', parameters: [], connections: [] } })).toThrow(/credentials/);
  });

  it('QC397-4: a brief job’s origin quoting a deleted record is cleared', () => {
    const { db, config } = setup();
    for (const t of ['One', 'Two']) insertRecord(db, { kind: 'source', type: 'note', title: t, project: 'Secret Merger Project', source: 'manual', bodyMd: `${t}.`, originKind: 'owner', reviewState: 'confirmed' });
    const job = createJob(db, jobFrom(db, { kind: 'brief', project: 'Secret Merger Project' }));
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Secret Merger Project', source: 'manual', bodyMd: 'About it.', originKind: 'owner', reviewState: 'confirmed' });
    requestDeletion(db, [secret]);
    purgeDeletions(db, { artifactsDir: config.artifactsDir, backupsDir: config.backupsDir });
    expect((db.prepare('SELECT created_from FROM jobs WHERE id = ?').get(job) as { created_from: string | null }).created_from).toBeNull();
  });

  it('QC397-5: an export carries no record id in any spelling', () => {
    const { db, plan } = setup();
    const job = createJob(db, { name: 'Plain', definition: { kind: 'ask', question: 'What changed?', parameters: [], connections: [] } });
    // As a job saved before ids were refused, with an escaped underscore.
    const escaped = plan.replace('_', `${String.fromCharCode(92)}_`);
    db.prepare("UPDATE jobs SET definition = json_set(definition, '$.question', ?) WHERE id = ?").run(`What does ${escaped} say?`, job);
    db.prepare("UPDATE job_versions SET definition = json_set(definition, '$.question', ?) WHERE job_id = ?").run(`What does ${escaped} say?`, job);
    expect(recordIdsIn(JSON.stringify(exportJob(db, job)))).toEqual([]);
  });

  it('QC397-7: migration 201 withdraws the work of a run closed as a duplicate', () => {
    const { db, ask, plan } = setup();
    const job = createJob(db, jobFrom(db, { kind: 'ask', work_id: ask }));
    const w = createWorkItem(db, 'answer', [plan], false, { question: 'Q?' });
    db.prepare("INSERT INTO job_runs (id, job_id, version, work_id, state, detail, started_at) VALUES ('jrn_dup', ?, 1, ?, 'missed', 'Closed: another run of the job was open.', ?)").run(job, w, nowIso());
    MIGRATIONS.find((m) => m.version === 201)!.run!(db);
    expect((db.prepare('SELECT status FROM work_items WHERE id = ?').get(w) as { status: string }).status).toBe('cancelled');
  });

  it('QC397-8 and 12: a run done since doesn’t hold up the next; a job removed during the search is refused, not an error', async () => {
    const { db, ask, until } = setup();
    const job = createJob(db, jobFrom(db, { kind: 'ask', work_id: ask }));
    setJobGrant(db, job, { runs: 5, until });
    await runJob(db, undefined, job);
    db.prepare("UPDATE work_items SET status = 'done', completed_at = ? WHERE id = ?").run(nowIso(), runs(db, job).at(-1)!.work_id);
    expect((await runJob(db, undefined, job)).state).toBe('queued');
    db.prepare("UPDATE work_items SET status = 'done', completed_at = ? WHERE id = ?").run(nowIso(), runs(db, job).at(-1)!.work_id);
    expect(await runJob(db, stub(() => deleteJob(db, job)), job)).toMatchObject({ state: 'refused', detail: 'The job was removed meanwhile.' });
  });
});

describe('QC398', () => {
  it('QC398-5: a credential split between a parameter’s name and label is refused', () => {
    const { db } = setup();
    expect(() => createJob(db, { name: 'Lookup', definition: { kind: 'ask', question: 'Check {db_password} please', parameters: [{ name: 'db_password', label: '= "TestOnly42!AB"', default: '' }], connections: [] } })).toThrow(/credentials/);
  });

  it('QC398-10: a partial grant is refused by the database, either way round', () => {
    const { db, ask } = setup();
    const job = createJob(db, jobFrom(db, { kind: 'ask', work_id: ask }));
    expect(() => db.prepare("UPDATE jobs SET grant_until = '2030-01-01T00:00:00.000Z' WHERE id = ?").run(job)).toThrow(/standing grant/);
    expect(() => db.prepare('UPDATE jobs SET grant_runs_left = 3 WHERE id = ?').run(job)).toThrow(/standing grant/);
  });
});

describe('QC399', () => {
  it('QC399-3: the sweep cleans a split credential from every version of a job', () => {
    const { db, config } = setup();
    const job = createJob(db, { name: 'Lookup', definition: { kind: 'ask', question: 'Check {term}', parameters: [{ name: 'term', label: 'Term', default: 'x' }], connections: [] } });
    // As a job saved before parameter names were checked: name and label together a credential, in its version too.
    const def = JSON.stringify({ kind: 'ask', question: 'Check {db_password}', project: null, parameters: [{ name: 'db_password', label: '= "ExampleOnly42!AB"', default: '' }], connections: [], criteria: { deadline_hours: 24 } });
    db.prepare('UPDATE jobs SET definition = ? WHERE id = ?').run(def, job);
    db.prepare('UPDATE job_versions SET definition = ? WHERE job_id = ?').run(def, job);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-jobs-sweep-'));
    redactStored(db, { artifactsDir: path.join(tmp, 'a'), backupsDir: path.join(tmp, 'b') }, { apply: true });
    expect(JSON.stringify(exportJob(db, job))).not.toContain('ExampleOnly42');
  });
});
