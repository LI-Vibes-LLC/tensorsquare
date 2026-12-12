import { describe, expect, it } from 'vitest';
import { presetPolicy } from '../src/agents.js';
import { COMMIT_TASK, scheduleCommitments } from '../src/commitments.js';
import { entityDetail, listEntities, mergeEntities, nameKey, updateEntity } from '../src/people.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy } from '../src/principals.js';
import { ingestSourceItem } from '../src/records.js';
import { nextWork, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const BODY = (who: string) =>
  `## You\nMet ${who} from Acme Corp today; she is their head of procurement. Bob Stone (our accountant) will review the invoice.\n\n${'More notes about the renewal and the next steps. '.repeat(4)}`;

function setup() {
  const deps = makeDeps();
  const chatgpt = createPrincipal(deps.db, { kind: 'chatgpt', name: 'ChatGPT' });
  return { ...deps, chatgpt, pb: loadPlaybook(PLAYBOOKS_DIR, COMMIT_TASK) };
}

function read(d: ReturnType<typeof setup>, people: unknown[]) {
  for (const w of nextWork(d.db, d.pb, 3).items) {
    const rid = w.records[0]!.record_id;
    const out = submitResult(d.db, d.pb, d.chatgpt, { work_id: w.work_id, playbook_version: d.pb.version, model: 'gpt-6.1-sol', title: 'Read', summary_md: `Read. [${rid}]`, items: [], people });
    if (out.status !== 'accepted') throw new Error(JSON.stringify(out));
  }
}

describe('people', () => {
  it('names from readings become entities, matched loosely; quotes are checked; owner edits and merges', () => {
    const d = setup();
    const a = ingestSourceItem(d.db, { source: 'claude-code', sourceRef: 'p1', type: 'conversation', title: 'Acme meeting', bodyMd: BODY('Ana López'), project: 'Acme' }).recordId;
    scheduleCommitments(d.db);
    const w = nextWork(d.db, d.pb, 3).items[0]!;
    expect(
      submitResult(d.db, d.pb, d.chatgpt, { work_id: w.work_id, playbook_version: d.pb.version, model: 'm', title: 't', summary_md: `x [${a}]`, items: [], people: [{ kind: 'person', name: 'Ana', quote: 'not in the record at all' }] }),
    ).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/verbatim/)] });
    read(d, [
      { kind: 'person', name: 'Ana López', role: 'Head of procurement', organization: 'Acme Corp', quote: 'Met Ana López from Acme Corp' },
      { kind: 'organization', name: 'Acme Corp.', quote: 'Acme Corp' },
      { kind: 'person', name: 'Bob Stone', role: 'our accountant', quote: 'Bob Stone (our accountant)' },
    ]);
    // A second record names her without the accent: the same person.
    ingestSourceItem(d.db, { source: 'claude-code', sourceRef: 'p2', type: 'conversation', title: 'Follow-up', bodyMd: BODY('Ana Lopez'), project: 'Acme' });
    scheduleCommitments(d.db);
    read(d, [{ kind: 'person', name: 'Ana Lopez', quote: 'Met Ana Lopez from Acme Corp' }, { kind: 'organization', name: 'ACME corp', quote: 'Acme Corp' }]);
    const list = listEntities(d.db, {}, 'owner');
    expect(list.map((e) => [e.name, e.mentions]).sort()).toEqual(
      [
        ['Ana López', 2],
        ['Acme Corp.', 2],
        ['Bob Stone', 1],
      ].sort(),
    );
    expect(nameKey('Dr. Ana López')).toBe(nameKey('ana lopez'));
    const ana = list.find((e) => e.name === 'Ana López')!;
    const detail = entityDetail(d.db, ana.id, 'owner')!;
    expect(detail.mentions).toHaveLength(2);
    expect(detail.projects).toEqual([{ project: 'Acme', n: 2 }]);
    expect(detail.related.map((r) => r.name)).toEqual(expect.arrayContaining(['Acme Corp.', 'Bob Stone']));
    // The owner adds an alias; a later mention under it lands on her.
    updateEntity(d.db, ana.id, { aliases: ['Ana L.'], note: 'Decides on renewals.' });
    expect(listEntities(d.db, { q: 'ana l' }, 'owner')[0]!.id).toBe(ana.id);
    // Merging a duplicate moves its mentions.
    const bob = list.find((e) => e.name === 'Bob Stone')!;
    const acme = list.find((e) => e.kind === 'organization')!;
    expect(mergeEntities(d.db, bob.id, acme.id)).toBe(false); // a person into an organization: refused
    expect(mergeEntities(d.db, bob.id, ana.id)).toBe(true);
    expect(listEntities(d.db, { kind: 'person' }, 'owner').map((e) => e.name)).toEqual(['Ana López']);
    expect(listEntities(d.db, { q: 'bob stone' }, 'owner')[0]!.id).toBe(ana.id); // his name is now an alias
  });

  it('apps and bots see people only through records they may read', () => {
    const d = setup();
    const created = createPrincipal(d.db, { kind: 'agent', name: 'Wren' });
    setPrincipalPolicy(d.db, created.id, null, JSON.stringify(presetPolicy('personal', 'Wren inbox', true, ['sensitive'])));
    const bot = getPrincipal(d.db, created.id)!;
    ingestSourceItem(d.db, { source: 'claude-code', sourceRef: 'h', type: 'conversation', title: 'Private', bodyMd: BODY('Ana López'), tags: ['sensitive'] });
    d.db.prepare("UPDATE records SET review_state = 'confirmed'").run();
    scheduleCommitments(d.db);
    read(d, [{ kind: 'person', name: 'Ana López', quote: 'Met Ana López from Acme Corp' }]);
    expect(listEntities(d.db, {}, d.chatgpt).map((e) => e.name)).toEqual(['Ana López']);
    expect(listEntities(d.db, {}, bot)).toEqual([]);
    const id = listEntities(d.db, {}, 'owner')[0]!.id;
    expect(entityDetail(d.db, id, bot)).toBeUndefined();
  });
});