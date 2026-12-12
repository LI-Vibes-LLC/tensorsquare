import { describe, expect, it } from 'vitest';
import { decideProposal, proposeMetadata } from '../src/context.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { getRecord, insertRecord } from '../src/records.js';
import { makeDeps } from './helpers.js';

describe('QC108 proposals', () => {
  it('accepting "replaces" retires the replaced record, and never makes a circle', () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const note = (title: string) => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: `${title}.`, originKind: 'owner', reviewState: 'confirmed' });
    const oldPlan = note('Old plan');
    const newPlan = note('New plan');
    const a = proposeMetadata(db, app, newPlan, { related: [{ record_id: oldPlan, relation: 'supersedes' }] });
    if (a.status !== 'proposed') throw new Error(a.status);
    decideProposal(db, a.proposal_id, true);
    expect(getRecord(db, oldPlan)!.lifecycle_state).toBe('superseded');
    expect(getRecord(db, newPlan)!.lifecycle_state).toBe('active');
    const back = proposeMetadata(db, app, oldPlan, { related: [{ record_id: newPlan, relation: 'supersedes' }] });
    if (back.status !== 'proposed') throw new Error(back.status);
    expect(() => decideProposal(db, back.proposal_id, true)).toThrow(/circle/);
    expect(getRecord(db, newPlan)!.lifecycle_state).toBe('active');
  });
});
