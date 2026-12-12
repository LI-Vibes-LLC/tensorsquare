import { describe, expect, it } from 'vitest';
import { audit } from '../src/audit.js';
import { updateCommitment } from '../src/commitments.js';
import { requestDeletion } from '../src/deletion.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { scrubCopies } from '../src/voice.js';
import { createWorkItem, holdWork, submitResult } from '../src/work.js';
import { judgeSpot, reportRun, spotCheckToday } from '../src/yield.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

function setup() {
  const { db } = makeDeps();
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const note = (title: string, body: string) => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: body, originKind: 'owner', project: 'Orbit' });
  const submit = (task: string, workId: string, extra: Record<string, unknown> & { title: string; summary_md: string }) =>
    submitResult(db, loadPlaybook(PLAYBOOKS_DIR, task), chatgpt, { work_id: workId, playbook_version: loadPlaybook(PLAYBOOKS_DIR, task).version, model: 'gpt-6.1-sol', ...extra }) as { status: string; record_id: string };
  return { db, chatgpt, note, submit };
}

describe('QC325', () => {
  it('a run note is refused with no run under way, and once anything was deleted during the run (a result included)', () => {
    const { db, chatgpt, note, submit } = setup();
    expect(reportRun(db, chatgpt.id, 'Nothing done.')).toMatchObject({ status: 'rejected', error: expect.stringMatching(/no run/) });
    const a = note('Call', 'Ana will send the quote by Friday.');
    const w = createWorkItem(db, 'commitments', [a], false, { record_id: a, basis: 'b' });
    const out = submit('commitments', w, { title: 'Commitments: call', summary_md: `One. [${a}]`, items: [{ kind: 'commitment', text: 'Send the quote', who: 'Ana', quote: 'Ana will send the quote by Friday' }], people: [] });
    expect(out.status).toBe('accepted');
    requestDeletion(db, [out.record_id]); // the result goes; its input stays
    expect(reportRun(db, chatgpt.id, 'Found: Send the quote (Ana).')).toMatchObject({ status: 'rejected', error: expect.stringMatching(/deleted/) });
  });

  it('deleting voice material clears run notes, and a note after it in the same run is refused', () => {
    const { db, chatgpt, note } = setup();
    const a = note('Plan', 'The plan.');
    const w = createWorkItem(db, 'summarize', [a], false, { question: 'x' });
    expect(holdWork(db, chatgpt, w, 'Unclear.').status).toBe('held');
    expect(reportRun(db, chatgpt.id, 'Quoted a draft: "Big news for our customers".').status).toBe('saved');
    scrubCopies(db, 'vpr_x', 'vit_x');
    audit(db, { actor: 'owner', action: 'voice.item_delete', target: 'vit_x', outcome: 'ok' });
    expect((db.prepare('SELECT summary FROM worker_notes').get() as { summary: string }).summary).toBe('Removed with deleted voice material.');
    expect(reportRun(db, chatgpt.id, 'Quoted it again.').status).toBe('rejected');
  });

  it("a commitments reading whose items the owner edited isn't spot-checked; a verdict is for exactly what was shown", () => {
    const { db, note, submit } = setup();
    const a = note('Call', 'Ana will send the quote by Friday; Bo books the venue by Monday.');
    const w = createWorkItem(db, 'commitments', [a], false, { record_id: a, basis: 'b' });
    const reading = submit('commitments', w, {
      title: 'Commitments: call',
      summary_md: `Two. [${a}]`,
      items: [
        { kind: 'commitment', text: 'Send the quote', who: 'Ana', quote: 'Ana will send the quote by Friday' },
        { kind: 'commitment', text: 'Book the venue', who: 'Bo', quote: 'Bo books the venue by Monday' },
      ],
      people: [],
    });
    const shown = spotCheckToday(db).items.find((i) => i.id === reading.record_id)!;
    expect(shown.excerpt).toContain('Send the quote (Ana)');
    const [c1] = db.prepare('SELECT id FROM commitments WHERE result_record_id = ? ORDER BY created_at, id').all(reading.record_id) as { id: string }[];
    updateCommitment(db, c1!.id, { due_date: '2026-11-06' }); // the owner corrects the AI's reading
    expect(() => judgeSpot(db, reading.record_id, 'right', shown.revision_id, shown.shown)).toThrow(/changed since/);
    expect(spotCheckToday(db).items.map((i) => i.id)).not.toContain(reading.record_id);
  });
});
