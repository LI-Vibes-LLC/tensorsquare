import { describe, expect, it } from 'vitest';
import { presetPolicy } from '../src/agents.js';
import { requestDeletion } from '../src/deletion.js';
import { closeHandoff, createHandoff, handoffPack, HandoffError, handoffText, listHandoffs } from '../src/handoffs.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy } from '../src/principals.js';
import { insertRecord, ownerEditRecord } from '../src/records.js';
import { makeDeps } from './helpers.js';

function setup() {
  const { db } = makeDeps();
  const codex = createPrincipal(db, { kind: 'assistant', name: 'Codex' });
  const claude = createPrincipal(db, { kind: 'assistant', name: 'Claude Code' });
  // A bot that may read only the Outreach project.
  const fenna = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
  setPrincipalPolicy(db, fenna.id, null, JSON.stringify({ read: { everything: false, team: false, allow: [{ field: 'project', value: 'Outreach' }], deny: [] }, write: { project: 'Fenna inbox', perHour: 60 } }));
  const plan = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch plan', project: 'Outreach', source: 'manual', bodyMd: 'The launch moves to March after the supplier delay.', originKind: 'owner', reviewState: 'confirmed' });
  const money = insertRecord(db, { kind: 'source', type: 'note', title: 'Budget', project: 'Finance', source: 'manual', bodyMd: 'The budget is twelve thousand for the year.', originKind: 'owner', reviewState: 'confirmed' });
  return { db, codex, claude, fenna, plan, money };
}

describe('handoffs (C)', () => {
  it('pins records at the version handed over and builds the pack under the receiver’s access', async () => {
    const { db, codex, fenna, plan, money } = setup();
    const h = createHandoff(db, codex, { to: 'Fenna', goal: 'Draft three posts about the launch timing.', record_ids: [plan, money], questions: ['Should we name the supplier?'] });
    ownerEditRecord(db, plan, { bodyMd: 'The launch moves to April now.' });
    const pack = await handoffPack(db, h.id, getPrincipal(db, fenna.id)!, { deliver: true });
    // Fenna may read the Outreach plan, not the Finance budget: one pinned, one withheld (count only).
    expect(pack.pinned.map((p) => p.record_id)).toEqual([plan]);
    expect(pack.pinned[0]).toMatchObject({ text: 'The launch moves to March after the supplier delay.', changed_since: true });
    expect(pack.withheld).toBe(1);
    expect(JSON.stringify(pack)).not.toContain('twelve thousand');
    expect(JSON.stringify(pack.supporting)).not.toContain(money);
    expect(handoffText(pack)).toMatch(/Goal: Draft three posts.*Should we name the supplier\?/s);
    expect(listHandoffs(db, { to: fenna.id }).handoffs[0]).toMatchObject({ status: 'taken', from: 'Codex' });
  });

  it('only the receiver reads it; the sender names only what it may read; words are checked', async () => {
    const { db, codex, claude, fenna, plan, money } = setup();
    const h = createHandoff(db, codex, { to: 'Claude Code', goal: 'Summarise the launch.', record_ids: [plan] });
    await expect(handoffPack(db, h.id, getPrincipal(db, fenna.id)!)).rejects.toThrow(HandoffError);
    expect((await handoffPack(db, h.id, getPrincipal(db, claude.id)!)).pinned).toHaveLength(1);
    // Fenna can't point at the budget (she may not read it).
    expect(() => createHandoff(db, getPrincipal(db, fenna.id)!, { to: 'Codex', goal: 'Look at this.', record_ids: [money] })).toThrow(/not a record you can read/);
    expect(() => createHandoff(db, codex, { to: 'Claude Code', goal: `See ${plan} first.` })).toThrow(/record_ids/);
    expect(() => createHandoff(db, codex, { to: 'Claude Code', goal: `key ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}` })).toThrow(/credentials/);
    expect(() => createHandoff(db, codex, { to: 'Nobody', goal: 'x' })).toThrow(/No active/);
    expect(closeHandoff(db, h.id, getPrincipal(db, fenna.id)!)).toBe(false);
    expect(closeHandoff(db, h.id, getPrincipal(db, claude.id)!)).toBe(true);
  });

  it('a deleted record leaves the handoff without its words', () => {
    const { db, codex, plan } = setup();
    const h = createHandoff(db, codex, { to: 'Claude Code', goal: 'moves to March after the supplier: check it', questions: ['Is the supplier delay real?'], record_ids: [plan] });
    requestDeletion(db, [plan]);
    const row = db.prepare('SELECT goal, questions FROM handoffs WHERE id = ?').get(h.id) as { goal: string; questions: string };
    expect(row.goal).not.toContain('supplier');
    void presetPolicy;
  });
});

describe('QC388', () => {
  it('QC388-2: a Gmail or Calendar record is handed over only as it is now', async () => {
    const { db, codex, claude } = setup();
    const mail = insertRecord(db, { kind: 'source', type: 'event', title: 'Dinner', source: 'gcal', bodyMd: 'Dinner at the private address 12 Elm Street.', originKind: 'source', reviewState: 'confirmed' });
    const h = createHandoff(db, 'owner', { to: 'Claude Code', goal: 'Plan the evening.', record_ids: [mail] });
    ownerEditRecord(db, mail, { bodyMd: 'Dinner downtown.' });
    const pack = await handoffPack(db, h.id, getPrincipal(db, claude.id)!);
    expect(JSON.stringify(pack)).not.toContain('Elm Street');
    void codex;
  });

  it('QC388-8 and 9: the budget holds for the whole pack, and a preview records nothing', async () => {
    const { db, codex, claude, plan } = setup();
    const goal = 'g'.repeat(1000);
    const h = createHandoff(db, codex, { to: 'Claude Code', goal, questions: Array.from({ length: 10 }, () => 'q'.repeat(300)), record_ids: [plan] });
    const pack = await handoffPack(db, h.id, getPrincipal(db, claude.id)!, { maxChars: 2000 });
    expect(handoffText(pack).length).toBeLessThanOrEqual(pack.budget_chars);
    expect((db.prepare('SELECT COUNT(*) AS n FROM provided_calls').get() as { n: number }).n).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('memory.context', 'memory.fetch')").get() as { n: number }).n).toBe(0);
    await handoffPack(db, h.id, getPrincipal(db, claude.id)!, { deliver: true });
    expect((db.prepare('SELECT COUNT(*) AS n FROM provided_calls').get() as { n: number }).n).toBe(1);
  });

  it('QC388-7: one connection canâ€™t flood a receiver, superseding included', () => {
    const { db, codex } = setup();
    let last: string | undefined;
    for (let i = 0; i < 30; i++) last = createHandoff(db, codex, { to: 'Claude Code', goal: `Task ${i}.`, ...(last ? { supersedes: last } : {}) }).id;
    expect(() => createHandoff(db, codex, { to: 'Claude Code', goal: 'One more.' })).toThrow(/an hour/);
  });

  it('QC388-6: a deleted record takes the project words that quoted it', () => {
    const { db, codex, plan } = setup();
    const h = createHandoff(db, codex, { to: 'Claude Code', goal: 'Check it.', project: 'moves to March after the supplier', record_ids: [plan] });
    requestDeletion(db, [plan]);
    expect((db.prepare('SELECT project FROM handoffs WHERE id = ?').get(h.id) as { project: string | null }).project).toBeNull();
  });
});
