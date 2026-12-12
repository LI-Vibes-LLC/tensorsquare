import { describe, expect, it } from 'vitest';
import { presetPolicy } from '../src/agents.js';
import { queueIndex, saveProfile } from '../src/botindex.js';
import { requestDeletion } from '../src/deletion.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { createWorkItem, holdWork, submitResult } from '../src/work.js';
import { reportRun } from '../src/yield.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

function setup() {
  const { db } = makeDeps();
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const note = (title: string, body: string) => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: body, originKind: 'owner', project: 'Orbit' });
  return { db, chatgpt, note };
}

describe('QC324', () => {
  it('a run note is refused once a record named only in a handed-out item’s params (a previous index) is deleted', () => {
    const { db, chatgpt, note } = setup();
    const a = note('Carried', 'What the last index said about this.');
    const b = note('Changed', 'A new record.');
    const w = createWorkItem(db, 'summarize', [b], false, { previous_index_md: `- Carried [${a}]` });
    expect(holdWork(db, chatgpt, w, 'Not sure about this one.').status).toBe('held');
    requestDeletion(db, [a]);
    expect(reportRun(db, chatgpt.id, 'Quoted: what the last index said about Carried.')).toMatchObject({ status: 'rejected' });
  });

  it('work whose records went since it was handed out cannot be set aside (its reason could quote them)', () => {
    const { db, chatgpt, note } = setup();
    const a = note('Gone soon', 'Private text.');
    const b = note('Stays', 'Other text.');
    const w1 = createWorkItem(db, 'summarize', [a, b], false, { question: 'x' });
    const w2 = createWorkItem(db, 'summarize', [b], false, { about: `[${a}]` });
    requestDeletion(db, [a]);
    expect(holdWork(db, chatgpt, w1, 'It quoted "Private text."').status).toBe('rejected');
    expect(holdWork(db, chatgpt, w2, 'It quoted "Private text."').status).toBe('rejected');
    expect(db.prepare('SELECT COUNT(*) AS n FROM work_items WHERE hold_reason IS NOT NULL').get()).toEqual({ n: 0 });
  });

  it('an identical retry of an accepted bot index is told it is done, not refused', () => {
    const { db, chatgpt, note } = setup();
    const p = createPrincipal(db, { kind: 'agent', name: 'Juno' });
    setPrincipalPolicy(db, p.id, null, JSON.stringify(presetPolicy('personal', 'Juno inbox', true)));
    saveProfile(db, p.id, { platform: 'chatgpt-dot', purpose: 'Personal agent', index_brief: null });
    const a = note('Launch', 'Launch in May.');
    const w = queueIndex(db, getPrincipal(db, p.id)!, 'first index')!;
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'bot-index');
    const sub = () => submitResult(db, pb, chatgpt, { work_id: w, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'TensorBank index for Juno', summary_md: `- Launch [${a}]` });
    expect(sub().status).toBe('accepted');
    expect(sub()).toMatchObject({ status: 'already_completed', work_id: w });
    expect(db.prepare("SELECT COUNT(*) AS n FROM work_submissions WHERE outcome = 'rejected'").get()).toEqual({ n: 0 });
  });
});
