import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  addCandidate,
  addCase,
  cancelRun,
  EVAL_TASK,
  evalOverview,
  evaluableTasks,
  promoteCandidate,
  promotedSource,
  revertPromoted,
  runView,
  setVerdict,
  startRun,
} from '../src/evals.js';
import { loadPlaybook, setPromotedPlaybooks } from '../src/playbooks.js';
import { createPrincipal, getPrincipal, setReadLimits } from '../src/principals.js';
import { requestDeletion, purgeDeletions } from '../src/deletion.js';
import { redactStored } from '../src/maintenance.js';
import { insertRecord } from '../src/records.js';
import { getRoute, saveRoute } from '../src/routing.js';
import { createWorkItem, nextWork, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

afterEach(() => setPromotedPlaybooks(null));

/** Another connection and record in a bank made by setup(). */
function setup2(db: ReturnType<typeof makeDeps>['db']) {
  const chat = createPrincipal(db, { kind: 'chatgpt', name: 'Other app' });
  const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Topic note', source: 'manual', bodyMd: 'A note in the topic.', originKind: 'owner' });
  return { chat, rec };
}

function setup() {
  const { db } = makeDeps();
  const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch plan', source: 'manual', bodyMd: 'We launch Lantern in May with a small beta.', originKind: 'owner' });
  const work = createWorkItem(db, 'summarize', [rec]);
  db.prepare("UPDATE work_items SET status = 'done', completed_at = ? WHERE id = ?").run(new Date().toISOString(), work);
  const fileText = fs.readFileSync(path.join(PLAYBOOKS_DIR, 'summarize.md'), 'utf8');
  const current = loadPlaybook(PLAYBOOKS_DIR, 'summarize').version;
  const bumped = fileText.replace(/\nversion: \d+/, `\nversion: ${current + 1}`).replace('Write one summary per work item', 'Write one short summary per work item');
  return { db, chat, rec, work, fileText, current, bumped };
}

describe('playbook evaluations', () => {
  it('runs a candidate against the playbook in use on kept cases, keeps outputs off the record, and promotes it', () => {
    const { db, chat, work, current, bumped } = setup();
    setPromotedPlaybooks(promotedSource(db));
    const c = addCase(db, PLAYBOOKS_DIR, 'summarize', { work_id: work, expectation: 'Mentions the May launch.' });
    expect(() => addCase(db, PLAYBOOKS_DIR, 'summarize', { work_id: work })).toThrow(/already a case/);
    // A candidate must be a valid playbook of the task, above the version in use, without credentials.
    expect(() => addCandidate(db, PLAYBOOKS_DIR, 'summarize', { text: bumped.replace(/\nversion: \d+/, `\nversion: ${current}`) })).toThrow(/above/);
    expect(() => addCandidate(db, PLAYBOOKS_DIR, 'summarize', { text: bumped.replace('task: summarize', 'task: digest') })).toThrow(/task must be summarize/);
    expect(() => addCandidate(db, PLAYBOOKS_DIR, 'summarize', { text: `${bumped}\napi_key = "sk-live-abcdefghijklmnopqrstuvwx123456"` })).toThrow(/credential/);
    const cand = addCandidate(db, PLAYBOOKS_DIR, 'summarize', { text: bumped, note: 'shorter' });
    expect(cand.version).toBe(current + 1);

    const run = startRun(db, PLAYBOOKS_DIR, cand.id);
    expect(() => startRun(db, PLAYBOOKS_DIR, cand.id)).toThrow(/already running/);
    const evalPb = loadPlaybook(PLAYBOOKS_DIR, EVAL_TASK);
    const records = (db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n;
    const seen: string[] = [];
    for (let n = 0; n < 2; n++) {
      const item = nextWork(db, evalPb, 1, { principal: chat }).items[0]!;
      const e = (item.params as { eval: { variant: string; playbook: { version: number; instructions: string } } }).eval;
      seen.push(`${e.variant}:${e.playbook.version}`);
      expect(item.records.length).toBe(1);
      expect(submitResult(db, evalPb, chat, { work_id: item.work_id, playbook_version: evalPb.version, model: 'gpt-6.1-sol', title: `Summary (${e.variant})`, summary_md: '- Lantern launches in May.' })).toMatchObject({
        status: 'accepted',
        record_id: run.id,
      });
    }
    expect(seen.sort()).toEqual([`candidate:${current + 1}`, `current:${current}`]);
    // Nothing saved as a record.
    expect((db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n).toBe(records);
    const view = runView(db, run.id);
    expect(view.run.status).toBe('done');
    expect(view.cases[0]).toMatchObject({ case_id: c.id, expectation: 'Mentions the May launch.', current: { status: 'done' }, candidate: { status: 'done' } });
    expect(view.cases[0]!.candidate!.output).toMatchObject({ title: 'Summary (candidate)' });
    setVerdict(db, run.id, c.id, 'candidate');
    expect(evalOverview(db, PLAYBOOKS_DIR, 'summarize').runs[0]!.verdicts).toEqual({ current: 0, candidate: 1, same: 0 });

    // Promoted: the playbook in use, until reverted (or a newer file).
    promoteCandidate(db, PLAYBOOKS_DIR, cand.id);
    expect(loadPlaybook(PLAYBOOKS_DIR, 'summarize').version).toBe(current + 1);
    expect(evalOverview(db, PLAYBOOKS_DIR, 'summarize').playbook).toMatchObject({ source: 'promoted', version: current + 1 });
    expect(revertPromoted(db, 'summarize')).toBe(true);
    expect(loadPlaybook(PLAYBOOKS_DIR, 'summarize').version).toBe(current);
  });

  it('refuses an evaluation result holding a credential split across its fields (QC361-2)', () => {
    const { db, chat, work, bumped } = setup();
    addCase(db, PLAYBOOKS_DIR, 'summarize', { work_id: work });
    startRun(db, PLAYBOOKS_DIR, addCandidate(db, PLAYBOOKS_DIR, 'summarize', { text: bumped }).id);
    const evalPb = loadPlaybook(PLAYBOOKS_DIR, EVAL_TASK);
    const item = nextWork(db, evalPb, 1, { principal: chat }).items[0]!;
    // Flattened, the field names fall between the name and its value; compared field by field, they make one.
    // The model name with the title (QC362-1): the earlier checks put the value before its name, this one each with each.
    const out = submitResult(db, evalPb, chat, { work_id: item.work_id, playbook_version: evalPb.version, model: 'DB_PASSWORD =', title: '"TestOnly42!AB"', summary_md: 'ok' });
    expect(out).toMatchObject({ status: 'rejected' });
    expect(db.prepare("SELECT COUNT(*) AS n FROM eval_outputs WHERE status = 'done'").get()).toEqual({ n: 0 });
  });

  it('withdraws a whole case when one of its records changes after one variant was answered', () => {
    const { db, chat, rec, work, bumped } = setup();
    const c = addCase(db, PLAYBOOKS_DIR, 'summarize', { work_id: work });
    const run = startRun(db, PLAYBOOKS_DIR, addCandidate(db, PLAYBOOKS_DIR, 'summarize', { text: bumped }).id);
    const evalPb = loadPlaybook(PLAYBOOKS_DIR, EVAL_TASK);
    const first = nextWork(db, evalPb, 1, { principal: chat }).items[0]!;
    // One variant answered; then its record changed: the whole case is withdrawn (both outputs, the verdict), never
    // compared across different inputs.
    expect(submitResult(db, evalPb, chat, { work_id: first.work_id, playbook_version: evalPb.version, model: 'm', title: 't', summary_md: 's' })).toMatchObject({ status: 'accepted' });
    expect(() => setVerdict(db, run.id, c.id, 'same')).toThrow(/Both outputs/);
    db.prepare("UPDATE records SET body_md = 'We launch Lantern in June.', body_sha256 = 'x' WHERE id = ?").run(rec);
    expect(nextWork(db, evalPb, 1, { principal: chat }).items).toEqual([]);
    expect(db.prepare('SELECT status, output FROM eval_outputs WHERE run_id = ? AND case_id = ?').all(run.id, c.id)).toEqual([
      { status: 'withdrawn', output: null },
      { status: 'withdrawn', output: null },
    ]);
    expect(db.prepare('SELECT 1 FROM eval_verdicts WHERE run_id = ?').get(run.id)).toBeUndefined();
    expect(runView(db, run.id).run.status).toBe('done');
    expect((db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE task = ? AND status = 'pending'").get(EVAL_TASK) as { n: number }).n).toBe(0);
  });

  it('refuses a result written under a playbook text replaced since it was handed out, even at the same version', () => {
    const { db, chat, rec } = setup();
    setPromotedPlaybooks(promotedSource(db));
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    const w = createWorkItem(db, 'summarize', [rec]);
    expect(nextWork(db, pb, 1, { principal: chat }).items[0]!.work_id).toBe(w);
    // Another text under the same version number (as a repository update to a promoted version would be).
    const other = { ...pb, sha256: 'f'.repeat(64) };
    const out = submitResult(db, other, chat, { work_id: w, playbook_version: pb.version, model: 'm', title: 't', summary_md: `- Lantern launches in May. [${rec}]`, quotes: [{ record_id: rec, text: 'We launch Lantern in May' }] });
    expect(out).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/replaced after this item was handed out/)] });
  });

  it("refuses to run a case whose records changed since it was saved; a retry of an accepted output isn't refused", () => {
    const { db, chat, rec, work, bumped } = setup();
    const c = addCase(db, PLAYBOOKS_DIR, 'summarize', { work_id: work, name: 'Launch' });
    const cand = addCandidate(db, PLAYBOOKS_DIR, 'summarize', { text: bumped });
    db.prepare("UPDATE records SET body_md = 'We launch Lantern in June.', body_sha256 = 'y' WHERE id = ?").run(rec);
    expect(() => startRun(db, PLAYBOOKS_DIR, cand.id)).toThrow(/changed since you saved it \(Launch\)/);
    // The same finished work can't be saved again (its parameters were made for the old records); newer work can.
    db.prepare('DELETE FROM eval_cases WHERE id = ?').run(c.id);
    expect(() => addCase(db, PLAYBOOKS_DIR, 'summarize', { work_id: work })).toThrow(/changed after it was done/);
    const newer = createWorkItem(db, 'summarize', [rec]);
    db.prepare("UPDATE work_items SET status = 'done', completed_at = ? WHERE id = ?").run(new Date().toISOString(), newer);
    addCase(db, PLAYBOOKS_DIR, 'summarize', { work_id: newer });
    startRun(db, PLAYBOOKS_DIR, cand.id);
    const evalPb = loadPlaybook(PLAYBOOKS_DIR, EVAL_TASK);
    const item = nextWork(db, evalPb, 1, { principal: chat }).items[0]!;
    const sub = { work_id: item.work_id, playbook_version: evalPb.version, model: 'm', title: 't', summary_md: 's' };
    expect(submitResult(db, evalPb, chat, sub)).toMatchObject({ status: 'accepted' });
    expect(submitResult(db, evalPb, chat, sub)).toMatchObject({ status: 'already_completed' });
  });

  it('never routes owner-context work to a limited connection alone', () => {
    const { db } = setup();
    const limited = createPrincipal(db, { kind: 'chatgpt', name: 'Limited' });
    setReadLimits(db, limited.id, JSON.stringify([{ field: 'project', value: 'Public' }]));
    saveRoute(db, EVAL_TASK, [limited.id], 60, () => true);
    expect(getRoute(db, EVAL_TASK).workers).toEqual([]);
    saveRoute(db, 'summarize', [limited.id], 60, () => true);
    expect(getRoute(db, 'summarize').workers).toEqual([limited.id]);
    // A topic summary (its title is the owner's) can't go to the limited worker: anyone else may take it.
    const { chat, rec } = setup2(db);
    const topic = createWorkItem(db, 'summarize', [rec], false, { title: 'Launch topic', node_id: 'n1' });
    expect(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'summarize'), 3, { principal: getPrincipal(db, limited.id)! }).items.map((i) => i.work_id)).not.toContain(topic);
    expect(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'summarize'), 3, { principal: chat }).items.map((i) => i.work_id)).toContain(topic);
  });

  it('handed out under two texts, a result needs the receipt of the current one', () => {
    const { db, chat, rec } = setup();
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    const other = { ...pb, sha256: 'e'.repeat(64) };
    const w = createWorkItem(db, 'summarize', [rec]);
    nextWork(db, other, 1, { principal: chat }); // worker A, under the old text
    expect(nextWork(db, pb, 1, { principal: chat }).items[0]!.work_id).toBe(w); // worker B, under the current one
    const base = { work_id: w, playbook_version: pb.version, model: 'm', title: 't', summary_md: `- Lantern launches in May. [${rec}]`, quotes: [{ record_id: rec, text: 'We launch Lantern in May' }] };
    expect(submitResult(db, pb, chat, base)).toMatchObject({ status: 'rejected' });
    expect(submitResult(db, pb, chat, { ...base, playbook_sha256: other.sha256 })).toMatchObject({ status: 'rejected' });
    expect(submitResult(db, pb, chat, { ...base, playbook_sha256: pb.sha256 })).toMatchObject({ status: 'accepted' });
  });

  it("bounds an evaluation's records by the evaluated playbook's budget", () => {
    const { db, chat, bumped } = setup();
    const long = insertRecord(db, { kind: 'source', type: 'note', title: 'Long', source: 'manual', bodyMd: 'word '.repeat(12_000), originKind: 'owner' });
    const w = createWorkItem(db, 'summarize', [long]);
    db.prepare("UPDATE work_items SET status = 'done', completed_at = ? WHERE id = ?").run(new Date().toISOString(), w);
    addCase(db, PLAYBOOKS_DIR, 'summarize', { work_id: w });
    startRun(db, PLAYBOOKS_DIR, addCandidate(db, PLAYBOOKS_DIR, 'summarize', { text: bumped }).id);
    const item = nextWork(db, loadPlaybook(PLAYBOOKS_DIR, EVAL_TASK), 1, { principal: chat }).items[0]!;
    const budget = loadPlaybook(PLAYBOOKS_DIR, 'summarize').tokenBudget;
    expect(item.records[0]!.body.length).toBeLessThan(budget * 4 * 0.8 + 200);
  });

  it('never routes evaluation work to OpenRouter alone', () => {
    const { db } = setup();
    const or = createPrincipal(db, { kind: 'assistant', name: 'OpenRouter' });
    db.prepare('INSERT OR REPLACE INTO openrouter (id, principal_id, updated_at) VALUES (1, ?, ?)').run(or.id, new Date().toISOString());
    saveRoute(db, EVAL_TASK, [or.id], 60, () => true);
    expect(getRoute(db, EVAL_TASK).workers).toEqual([]);
    saveRoute(db, 'summarize', [or.id], 60, () => true);
    expect(getRoute(db, 'summarize').workers).toEqual([or.id]);
  });

  it('judges only cases with both outputs in; a purged record takes its verdicts with it', () => {
    const { db, chat, rec, work, bumped } = setup();
    const c = addCase(db, PLAYBOOKS_DIR, 'summarize', { work_id: work });
    const run = startRun(db, PLAYBOOKS_DIR, addCandidate(db, PLAYBOOKS_DIR, 'summarize', { text: bumped }).id);
    const evalPb = loadPlaybook(PLAYBOOKS_DIR, EVAL_TASK);
    const first = nextWork(db, evalPb, 1, { principal: chat }).items[0]!;
    submitResult(db, evalPb, chat, { work_id: first.work_id, playbook_version: evalPb.version, model: 'm', title: 't', summary_md: 's' });
    expect(() => setVerdict(db, run.id, c.id, 'current')).toThrow(/Both outputs/);
    const second = nextWork(db, evalPb, 1, { principal: chat }).items[0]!;
    submitResult(db, evalPb, chat, { work_id: second.work_id, playbook_version: evalPb.version, model: 'm', title: 't', summary_md: 's' });
    setVerdict(db, run.id, c.id, 'candidate', 'it quotes the launch date');
    requestDeletion(db, [rec]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-evals-purge-'));
    purgeDeletions(db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') });
    fs.rmSync(dir, { recursive: true, force: true });
    expect(db.prepare('SELECT 1 FROM eval_verdicts WHERE run_id = ?').get(run.id)).toBeUndefined();
    expect(db.prepare('SELECT 1 FROM eval_cases WHERE id = ?').get(c.id)).toBeUndefined();
  });

  it('stored-credential cleanup reaches verdict notes and output models', () => {
    const { db, chat, work, bumped } = setup();
    const c = addCase(db, PLAYBOOKS_DIR, 'summarize', { work_id: work });
    const run = startRun(db, PLAYBOOKS_DIR, addCandidate(db, PLAYBOOKS_DIR, 'summarize', { text: bumped }).id);
    const evalPb = loadPlaybook(PLAYBOOKS_DIR, EVAL_TASK);
    for (let n = 0; n < 2; n++) {
      const item = nextWork(db, evalPb, 1, { principal: chat }).items[0]!;
      submitResult(db, evalPb, chat, { work_id: item.work_id, playbook_version: evalPb.version, model: 'm', title: 't', summary_md: 's' });
    }
    setVerdict(db, run.id, c.id, 'same');
    // As an older scanner could have let it through.
    db.prepare('UPDATE eval_verdicts SET note = ? WHERE run_id = ?').run('key ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8 in it', run.id);
    db.prepare('UPDATE eval_outputs SET model = ? WHERE run_id = ?').run('ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8', run.id);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-evals-redact-'));
    redactStored(db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') }, { apply: true });
    fs.rmSync(dir, { recursive: true, force: true });
    expect((db.prepare('SELECT note FROM eval_verdicts WHERE run_id = ?').get(run.id) as { note: string }).note).not.toMatch(/ghp_/);
    expect(JSON.stringify(db.prepare('SELECT model FROM eval_outputs WHERE run_id = ?').all(run.id))).not.toMatch(/ghp_/);
  });
  it('offers only tasks it can evaluate, screens decoded frontmatter, and never reuses a promoted version', () => {
    const { db, work, bumped, current } = setup();
    setPromotedPlaybooks(promotedSource(db));
    expect(evaluableTasks(PLAYBOOKS_DIR)).not.toContain('memory-import');
    expect(evaluableTasks(PLAYBOOKS_DIR)).not.toContain('voice-distill');
    expect(evaluableTasks(PLAYBOOKS_DIR)).not.toContain(EVAL_TASK);
    expect(() => addCase(db, PLAYBOOKS_DIR, 'memory-import', { work_id: work })).toThrow(/No such playbook/);
    // A title spelling a key through YAML escapes.
    const escaped = bumped.replace(/\ntitle: .*\n/, '\ntitle: "\\x73k-live-abcdefghijklmnopqrstuvwx123456"\n');
    expect(() => addCandidate(db, PLAYBOOKS_DIR, 'summarize', { text: escaped })).toThrow(/credential/);
    // Promoted v+1, reverted: a new candidate must be above v+1, not reuse it.
    const a = addCandidate(db, PLAYBOOKS_DIR, 'summarize', { text: bumped });
    promoteCandidate(db, PLAYBOOKS_DIR, a.id);
    revertPromoted(db, 'summarize');
    expect(loadPlaybook(PLAYBOOKS_DIR, 'summarize').version).toBe(current);
    expect(() => addCandidate(db, PLAYBOOKS_DIR, 'summarize', { text: bumped.replace('short summary', 'brief summary') })).toThrow(/above/);
  });
  it('refuses credentials in an output, gives a limited connection no evaluation work, and cancels cleanly', () => {
    const { db, chat, work, bumped } = setup();
    addCase(db, PLAYBOOKS_DIR, 'summarize', { work_id: work });
    const cand = addCandidate(db, PLAYBOOKS_DIR, 'summarize', { text: bumped });
    const run = startRun(db, PLAYBOOKS_DIR, cand.id);
    const evalPb = loadPlaybook(PLAYBOOKS_DIR, EVAL_TASK);
    const limited = createPrincipal(db, { kind: 'chatgpt', name: 'Limited' });
    setReadLimits(db, limited.id, JSON.stringify([{ field: 'project', value: 'Public' }]));
    expect(nextWork(db, evalPb, 1, { principal: getPrincipal(db, limited.id)! }).items).toEqual([]);
    const item = nextWork(db, evalPb, 1, { principal: chat }).items[0]!;
    const out = submitResult(db, evalPb, chat, { work_id: item.work_id, playbook_version: evalPb.version, model: 'm', title: 't', summary_md: 's', items: [{ text: 'token ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8' }] });
    expect(out).toMatchObject({ status: 'rejected' });
    cancelRun(db, run.id);
    expect(runView(db, run.id).run.status).toBe('cancelled');
    expect((db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE task = ? AND status = 'pending'").get(EVAL_TASK) as { n: number }).n).toBe(0);
  });
});
