import { describe, expect, it } from 'vitest';
import { decideProposal, proposeMetadata } from '../src/context.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { getRecord, ingestSourceItem, insertRecord, setLifecycle } from '../src/records.js';
import { makeDeps } from './helpers.js';

describe('QC126', () => {
  it('a replacement proposal is refused once either record has new text', () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'New plan', source: 'manual', bodyMd: 'New plan.', originKind: 'owner', reviewState: 'confirmed' });
    const b = ingestSourceItem(db, { source: 'codex', sourceRef: 'b', type: 'conversation', title: 'Old plan', bodyMd: 'Old plan.' }).recordId;
    db.prepare("UPDATE records SET review_state = 'confirmed' WHERE id = ?").run(b);
    const p = proposeMetadata(db, app, a, { related: [{ record_id: b, relation: 'supersedes' }] });
    if (p.status !== 'proposed') throw new Error(JSON.stringify(p));
    ingestSourceItem(db, { source: 'codex', sourceRef: 'b', type: 'conversation', title: 'Old plan', bodyMd: 'Old plan, updated with new findings.' });
    expect(() => decideProposal(db, p.proposal_id, true)).toThrow(/new text/);
    expect(getRecord(db, b)!.lifecycle_state).toBe('active');
  });

  it('archive and unarchive leave a superseded record superseded', () => {
    const { db } = makeDeps();
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Old', source: 'manual', bodyMd: 'Old.', originKind: 'owner' });
    db.prepare("UPDATE records SET lifecycle_state = 'superseded' WHERE id = ?").run(id);
    expect(() => setLifecycle(db, id, 'active')).toThrow(/superseded/);
    expect(() => setLifecycle(db, id, 'archived')).toThrow(/superseded/);
    expect(getRecord(db, id)!.lifecycle_state).toBe('superseded');
  });
});