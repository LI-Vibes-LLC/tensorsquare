import { describe, expect, it } from 'vitest';
import { decideProposal, proposeMetadata } from '../src/context.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { getRecord, ingestSourceItem, insertRecord, ownerEditRecord } from '../src/records.js';
import { makeDeps } from './helpers.js';

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

describe('QC112', () => {
  it('a held source update sent again does not make the displayed text look newer', () => {
    const { db } = makeDeps();
    const id = ingestSourceItem(db, { source: 'codex', sourceRef: 'h', type: 'conversation', title: 'Talk', bodyMd: 'First.', sourceModifiedAt: ago(30) }).recordId;
    ownerEditRecord(db, id, { bodyMd: 'Owner wording.' });
    expect(ingestSourceItem(db, { source: 'codex', sourceRef: 'h', type: 'conversation', title: 'Talk', bodyMd: 'Second.', sourceModifiedAt: ago(5) }).status).toBe('held');
    ingestSourceItem(db, { source: 'codex', sourceRef: 'h', type: 'conversation', title: 'Talk', bodyMd: 'Second.', sourceModifiedAt: ago(1) });
    expect(Date.parse(getRecord(db, id)!.source_modified_at!)).toBeLessThan(Date.now() - 20 * 86_400_000);
    // And an older upload is still refused (the held version's time guards it).
    const older = ingestSourceItem(db, { source: 'codex', sourceRef: 'h', type: 'conversation', title: 'Talk', bodyMd: 'Older.', sourceModifiedAt: ago(3) }) as { stale?: boolean };
    expect(older.stale).toBe(true);
  });

  it('an archived record cannot replace an active one through a proposal', () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const note = (title: string) => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: `${title}.`, originKind: 'owner', reviewState: 'confirmed' });
    const oldPlan = note('Old plan');
    const newPlan = note('New plan');
    const p = proposeMetadata(db, app, newPlan, { related: [{ record_id: oldPlan, relation: 'supersedes' }] });
    if (p.status !== 'proposed') throw new Error(p.status);
    db.prepare("UPDATE records SET lifecycle_state = 'archived' WHERE id = ?").run(newPlan);
    expect(() => decideProposal(db, p.proposal_id, true)).toThrow(/active/);
    expect(getRecord(db, oldPlan)!.lifecycle_state).toBe('active');
  });
});