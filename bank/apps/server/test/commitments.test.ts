import { describe, expect, it } from 'vitest';
import { presetPolicy } from '../src/agents.js';
import { COMMIT_TASK, listCommitments, scheduleCommitments, updateCommitment } from '../src/commitments.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy } from '../src/principals.js';
import { ingestSourceItem } from '../src/records.js';
import { todayData } from '../src/today.js';
import { nextWork, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const soon = new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10);
const BODY = `## You\nI'll send Acme the revised quote by ${soon}, and Ana will check the contract terms.\n\n## Claude\nNoted. We decided to keep the price at 12k because the volume is lower this year.\n\n${'Some more discussion about the plan and the next steps for the renewal. '.repeat(3)}`;

function setup() {
  const deps = makeDeps();
  const chatgpt = createPrincipal(deps.db, { kind: 'chatgpt', name: 'ChatGPT' });
  const pb = loadPlaybook(PLAYBOOKS_DIR, COMMIT_TASK);
  return { ...deps, chatgpt, pb };
}

const items = [
  { kind: 'commitment', text: 'Send Acme the revised quote', who: 'me', due_date: soon, quote: "I'll send Acme the revised quote by" },
  { kind: 'commitment', text: 'Check the contract terms', who: 'Ana', quote: 'Ana will check the contract terms' },
  { kind: 'decision', text: 'Keep the price at 12k', who: 'me', why: 'The volume is lower this year.', quote: 'We decided to keep the price at 12k' },
];

describe('commitments', () => {
  it('queues records, checks the quotes, stores the items and keeps what the owner changed', () => {
    const { db, chatgpt, pb } = setup();
    const rec = ingestSourceItem(db, { source: 'claude-code', sourceRef: 's1', type: 'conversation', title: 'Acme renewal', bodyMd: BODY, project: 'Acme' }).recordId;
    expect(scheduleCommitments(db)).toHaveLength(1);
    expect(scheduleCommitments(db)).toHaveLength(0); // already queued
    const work = nextWork(db, pb, 3).items[0]!;
    const submit = (its: unknown[]) => submitResult(db, pb, chatgpt, { work_id: work.work_id, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'Commitments: Acme', summary_md: `Two commitments and a decision. [${rec}]`, items: its, people: [] });
    // A made-up quote or a bad date is refused.
    expect(submit([{ ...items[0], quote: 'I promise to send it tomorrow' }])).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/verbatim/)] });
    expect(submit([{ ...items[0], due_date: 'Monday' }])).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/YYYY-MM-DD/)] });
    expect(submit(items).status).toBe('accepted');
    const open = listCommitments(db, { kind: 'commitment', status: 'open' }, 'owner');
    expect(open.map((c) => c.text)).toEqual(['Send Acme the revised quote', 'Check the contract terms']); // due first
    expect(open[0]).toMatchObject({ who: 'me', due_date: soon, project: 'Acme', source_record_id: rec, source_title: 'Acme renewal' });
    expect(listCommitments(db, { kind: 'decision', status: 'all' }, 'owner')[0]).toMatchObject({ text: 'Keep the price at 12k', why: 'The volume is lower this year.' });
    expect(todayData(db, new Date(Date.now() - 3600_000).toISOString()).commitments.due.map((c) => c.text)).toEqual(['Send Acme the revised quote']);

    // The owner ticks one off; the record changes and is read again: the owner's item stays done.
    updateCommitment(db, open[1]!.id, { status: 'done' });
    ingestSourceItem(db, { source: 'claude-code', sourceRef: 's1', type: 'conversation', title: 'Acme renewal', bodyMd: `${BODY}\n\nAlso: I'll book the kickoff call.`, project: 'Acme' });
    expect(scheduleCommitments(db)).toHaveLength(1);
    const again = nextWork(db, pb, 3).items[0]!;
    expect(
      submitResult(db, pb, chatgpt, {
        work_id: again.work_id,
        playbook_version: pb.version,
        model: 'gpt-6.1-sol',
        title: 'Commitments: Acme',
        summary_md: `Updated. [${rec}]`,
        items: [items[0], { kind: 'commitment', text: 'Book the kickoff call', quote: "I'll book the kickoff call" }],
        people: [],
      }).status,
    ).toBe('accepted');
    const all = listCommitments(db, { kind: 'commitment', status: 'all' }, 'owner');
    expect(all.map((c) => [c.text, c.status]).sort()).toEqual(
      [
        ['Book the kickoff call', 'open'],
        ['Check the contract terms', 'done'], // not found again, but the owner had touched it
        ['Send Acme the revised quote', 'open'],
      ].sort(),
    );
    expect(listCommitments(db, { kind: 'decision', status: 'all' }, 'owner')).toEqual([]); // not found again: gone
  });

  it('apps and bots see only the commitments of records they may read', () => {
    const { db, chatgpt, pb } = setup();
    const created = createPrincipal(db, { kind: 'agent', name: 'Wren' });
    setPrincipalPolicy(db, created.id, null, JSON.stringify(presetPolicy('personal', 'Wren inbox', true, ['sensitive'])));
    const bot = getPrincipal(db, created.id)!;
    const open1 = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'a', type: 'conversation', title: 'Open', bodyMd: BODY, tags: [] }).recordId;
    const hidden = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'b', type: 'conversation', title: 'Hidden', bodyMd: BODY, tags: ['sensitive'] }).recordId;
    db.prepare("UPDATE records SET review_state = 'confirmed'").run();
    scheduleCommitments(db);
    for (let round = 0, batch = nextWork(db, pb, 3).items; batch.length && round < 5; round++, batch = nextWork(db, pb, 3).items) for (const w of batch) {
      const rid = w.records[0]!.record_id;
      const out = submitResult(db, pb, chatgpt, { work_id: w.work_id, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'Commitments', summary_md: `Found. [${rid}]`, items: [items[0]], people: [] });
      expect(out.status, JSON.stringify(out)).toBe('accepted');
    }
    const sources = (p: Parameters<typeof listCommitments>[2] = 'owner') => listCommitments(db, { kind: 'commitment', status: 'open' }, p).map((c) => c.source_record_id).sort();
    expect(sources()).toEqual([open1, hidden].sort()); // the owner
    expect(sources(chatgpt)).toEqual([open1, hidden].sort());
    expect(sources(bot)).toEqual([open1]);
  });
});

describe('commitments: reading versions', () => {
  it('records read by an older reading are queued again', () => {
    const { db } = makeDeps();
    const rec = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'v1', type: 'conversation', title: 'Old reading', bodyMd: BODY }).recordId;
    db.prepare("INSERT INTO commitment_runs (record_id, basis, result_record_id, updated_at) VALUES (?, 'old-basis', NULL, 'x')").run(rec);
    expect(scheduleCommitments(db)).toHaveLength(1);
  });
});
