import { describe, expect, it } from 'vitest';
import { clearFixtures, seedFixtures } from '../src/fixtures.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal } from '../src/principals.js';
import { currentWorkId, nextWork, submitResult, type SubmitInput } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

function setup() {
  const { db } = makeDeps();
  const principal = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
  seedFixtures(db);
  const batch = nextWork(db, pb, 3);
  const item = batch.items.find((i) => i.records.some((r) => r.title.includes('Lantern')))!;
  const a = item.records.find((r) => r.title.includes('kickoff'));
  const b = item.records.find((r) => r.title.includes('design review'));
  const good: SubmitInput = {
    work_id: item.work_id,
    playbook_version: pb.version,
    model: 'test-model',
    title: 'Lantern status page',
    summary_md: `## Key points\n- Static site rebuilt every five minutes. [${a!.record_id}]\n- Single-column layout chosen. [${b!.record_id}]`,
    quotes: [{ record_id: b!.record_id, text: 'The team picked the single-column layout because it reads well on phones.' }],
  };
  return { db, principal, pb, batch, item, good };
}

describe('work queue', () => {
  it('returns pending fixture items with the playbook', () => {
    const { batch, pb } = setup();
    expect(batch.items).toHaveLength(2);
    expect(batch.items.every((i) => i.fixture)).toBe(true);
    expect(batch.items[0]!.records).toHaveLength(3);
    expect(batch.playbook.version).toBe(pb.version);
    expect(batch.playbook.instructions).toContain('Key points');
  });

  it('accepts a grounded result, records provenance, and is idempotent', () => {
    const { db, principal, pb, good } = setup();
    const out = submitResult(db, pb, principal, good);
    expect(out.status).toBe('accepted');
    const recordId = (out as { record_id: string }).record_id;
    const rec = db.prepare('SELECT * FROM records WHERE id = ?').get(recordId) as { kind: string; review_state: string; is_fixture: number };
    expect(rec).toMatchObject({ kind: 'derived', review_state: 'unreviewed', is_fixture: 1 });
    const enr = db.prepare('SELECT * FROM enrichments WHERE record_id = ?').get(recordId) as { model_reported: string; playbook_version: number };
    expect(enr).toMatchObject({ model_reported: 'test-model', playbook_version: pb.version });
    const edges = db.prepare('SELECT rel, COUNT(*) AS n FROM edges WHERE src_id = ? GROUP BY rel ORDER BY rel').all(recordId);
    expect(edges).toEqual([
      { rel: 'cites', n: 2 },
      { rel: 'derived_from', n: 3 },
    ]);
    expect(submitResult(db, pb, principal, good)).toMatchObject({ status: 'already_completed', record_id: recordId });
    expect(nextWork(db, pb, 3).items).toHaveLength(1);
  });

  it('a result written before an input was reviewed differently is refused; its replacement, fetched, is current', () => {
    const { db, principal, pb, good, item } = setup();
    db.prepare("UPDATE records SET review_state = 'disputed' WHERE id = ?").run(item.records[0]!.record_id);
    expect(submitResult(db, pb, principal, good)).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/replaced by work item wrk_/)] });
    const replacement = currentWorkId(db, item.work_id);
    expect(nextWork(db, pb, 5).items.map((i) => i.work_id)).toContain(replacement); // the same request, given the records as they are now
    const out = submitResult(db, pb, principal, { ...good, work_id: replacement }) as { status: string; record_id: string };
    expect(out.status).toBe('accepted');
    expect((db.prepare('SELECT stale FROM records WHERE id = ?').get(out.record_id) as { stale: number }).stale).toBe(0);
  });

  it('a result is stale if one of its queued inputs disappeared before submission', () => {
    const { db, principal, pb, item } = setup();
    // Lantern item: kickoff (a), design review (b) and a third record; drop one not cited below.
    const keep = item.records.find((r) => r.title.includes('design review'))!;
    const gone = item.records.find((r) => r.record_id !== keep.record_id)!;
    db.prepare('DELETE FROM records WHERE id = ?').run(gone.record_id);
    const out = submitResult(db, pb, principal, {
      work_id: item.work_id,
      playbook_version: pb.version,
      model: 'test-model',
      title: 'Lantern layout',
      summary_md: `- Single-column layout chosen. [${keep.record_id}]`,
    }) as { status: string; record_id: string };
    expect(out.status).toBe('accepted');
    expect((db.prepare('SELECT stale FROM records WHERE id = ?').get(out.record_id) as { stale: number }).stale).toBe(1);
  });

  it('rejects invented citations, missing citations, fake quotes and stale playbooks', () => {
    const { db, principal, pb, good } = setup();
    const invented = submitResult(db, pb, principal, { ...good, summary_md: '- Something. [rec_0000000000aaaaaaaaaaaaaaaa]' });
    expect(invented.status).toBe('rejected');
    expect((invented as { errors: string[] }).errors.join(' ')).toMatch(/not one of this work item's records/);

    const uncited = submitResult(db, pb, principal, { ...good, summary_md: 'No citations here.' });
    expect((uncited as { errors: string[] }).errors.join(' ')).toMatch(/must cite/);

    const fakeQuote = submitResult(db, pb, principal, { ...good, quotes: [{ record_id: good.quotes![0]!.record_id, text: 'The team picked a dashboard.' }] });
    expect((fakeQuote as { errors: string[] }).errors.join(' ')).toMatch(/does not appear verbatim/);

    const stale = submitResult(db, pb, principal, { ...good, playbook_version: pb.version + 1 });
    expect((stale as { errors: string[] }).errors.join(' ')).toMatch(/stale/);

    const subs = db.prepare("SELECT COUNT(*) AS n FROM work_submissions WHERE outcome = 'rejected'").get() as { n: number };
    expect(subs.n).toBe(4);
  });

  it('accepts quotes with curly quotes and different whitespace', () => {
    const { db, principal, pb, good } = setup();
    const out = submitResult(db, pb, principal, {
      ...good,
      quotes: [{ record_id: good.quotes![0]!.record_id, text: 'The team  picked the single-column layout\nbecause it reads well on phones.' }],
    });
    expect(out.status).toBe('accepted');
  });

  it('clears fixtures completely', () => {
    const { db, principal, pb, good } = setup();
    submitResult(db, pb, principal, good);
    clearFixtures(db);
    expect(db.prepare('SELECT COUNT(*) AS n FROM records').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM work_items').get()).toEqual({ n: 0 });
  });
});
