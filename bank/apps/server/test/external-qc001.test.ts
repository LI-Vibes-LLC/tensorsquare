import { describe, expect, it } from 'vitest';
import { COMMIT_TASK, scheduleCommitments } from '../src/commitments.js';
import { buildContextPack, packText } from '../src/context.js';
import { graphHealth } from '../src/graphhealth.js';
import { createHandoff, handoffPack, handoffText, searchableGoal } from '../src/handoffs.js';
import { OWNER_APP } from '../src/memory.js';
import { citedRecords, listEntities } from '../src/people.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy } from '../src/principals.js';
import { ingestSourceItem, insertRecord } from '../src/records.js';
import { createProfile, setAccess } from '../src/voice.js';
import { nextWork, submitResult } from '../src/work.js';
import { spotCheckToday } from '../src/yield.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

// Hands-on review findings for v0.6.0, and for the ChatGPT handoff: a test each.

describe('external QC001', () => {
  it('B1: an archived commitments reading in the spot check says why it is archived', () => {
    const { db } = makeDeps();
    const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const pb = loadPlaybook(PLAYBOOKS_DIR, COMMIT_TASK);
    const src = ingestSourceItem(db, { source: 'claude-code', sourceRef: 's1', type: 'conversation', title: 'Planning call', bodyMd: `## You\nI will send Ana the contract by Friday.\n\n${'More planning notes. '.repeat(10)}` }).recordId;
    scheduleCommitments(db);
    const w = nextWork(db, pb, 3).items[0]!;
    const out = submitResult(db, pb, chatgpt, {
      work_id: w.work_id,
      playbook_version: pb.version,
      model: 'gpt-6.1-sol',
      title: 'Commitments in the planning call',
      summary_md: `One commitment. [${src}]`,
      items: [{ kind: 'commitment', text: 'Send Ana the contract', who: 'me', quote: 'I will send Ana the contract by Friday' }],
      people: [],
    });
    expect(out.status).toBe('accepted');
    const summary = insertRecord(db, { kind: 'derived', type: 'summary', title: 'A summary', source: 'chatgpt', bodyMd: 'A summary of something.', originKind: 'ai', originPrincipalId: chatgpt.id });
    const items = spotCheckToday(db).items;
    const reading = items.find((i) => i.task === 'commitments');
    expect(reading).toMatchObject({ archived: true });
    expect(items.find((i) => i.id === summary)).toMatchObject({ archived: false });
  });

  it('B6: graph health counts duplicate records apart from duplicate names', () => {
    const { db } = makeDeps();
    const body = 'The same note, word for word, kept twice by mistake in two places.';
    insertRecord(db, { kind: 'source', type: 'note', title: 'One', source: 'manual', bodyMd: body, originKind: 'owner', reviewState: 'confirmed' });
    insertRecord(db, { kind: 'source', type: 'note', title: 'Two', source: 'manual', bodyMd: body, originKind: 'owner', reviewState: 'confirmed' });
    const h = graphHealth(db);
    expect(h.duplicates.entities).toEqual([]);
    expect(h.duplicates.records).toBe(1);
  });

  it('A3: a pack for drafting in the voice points to the voice guide, only for a connection that may read it', async () => {
    const { db } = makeDeps();
    const fenna = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    setPrincipalPolicy(db, fenna.id, null, JSON.stringify({ read: { everything: true, team: false, allow: [], deny: [] }, write: { project: 'Fenna inbox', perHour: 60 } }));
    const kai = createPrincipal(db, { kind: 'agent', name: 'Kai' });
    setPrincipalPolicy(db, kai.id, null, JSON.stringify({ read: { everything: true, team: false, allow: [], deny: [] }, write: { project: 'Kai inbox', perHour: 60 } }));
    const tom = createProfile(db, { name: 'Tom', channels: ['x-reply'] });
    setAccess(db, tom.id, [{ principal_id: fenna.id, role: 'reader' }]);
    const now = new Date().toISOString();
    db.prepare("INSERT INTO voice_guides (id, profile_id, version, status, guide_md, created_at, decided_at) VALUES ('vg_1', ?, 1, 'confirmed', 'Short and warm.', ?, ?)").run(tom.id, now, now);
    insertRecord(db, { kind: 'source', type: 'note', title: 'Voice notes', source: 'manual', bodyMd: 'There is no voice guide yet for replies about TensorBank.', originKind: 'owner', reviewState: 'confirmed' });

    const pack = await buildContextPack(db, getPrincipal(db, fenna.id)!, { task: "Draft a reply in Tom's voice about TensorBank" });
    expect(pack.pointers).toHaveLength(1);
    expect(packText(pack)).toMatch(/tensorbank_voice for it: "Tom" \(guide v1\).*the guide wins/s);
    expect(packText(pack).length).toBeLessThanOrEqual(pack.budget_chars);
    // A bot not given the profile isn't told it exists; a task not about writing gets no pointer.
    expect((await buildContextPack(db, getPrincipal(db, kai.id)!, { task: "Draft a reply in Tom's voice about TensorBank" })).pointers).toEqual([]);
    expect((await buildContextPack(db, getPrincipal(db, fenna.id)!, { task: 'What did we decide about pricing?' })).pointers).toEqual([]);
    // As of a date: the guide is today's, so no pointer.
    expect((await buildContextPack(db, getPrincipal(db, fenna.id)!, { task: 'Draft a post', as_of: now.slice(0, 10) })).pointers).toEqual([]);
    // The owner's own apps read every profile.
    expect((await buildContextPack(db, OWNER_APP, { task: 'Draft a post about the launch' })).pointers[0]).toContain('"Tom"');
    // Five long profile names and the smallest budget: the pack still fits (QC406-3).
    for (let i = 0; i < 5; i++) createProfile(db, { name: `${'Profile name that is long '.repeat(2).slice(0, 52)}${i}`, channels: ['x-reply'] });
    for (const max_chars of [1000, 1500, 3000, 12_000]) {
      const p = await buildContextPack(db, OWNER_APP, { task: `Draft a reply ${'about the launch plan and the supplier delay '.repeat(5)}`.slice(0, 200), max_chars });
      expect(packText(p).length).toBeLessThanOrEqual(p.budget_chars);
      expect(p.used_chars).toBeLessThanOrEqual(p.budget_chars);
    }
  });
});

describe('ChatGPT handoff findings', () => {
  it('the People list cites records the reader may read', () => {
    const { db } = makeDeps();
    const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const pb = loadPlaybook(PLAYBOOKS_DIR, COMMIT_TASK);
    const body = (p: string) => `## You\nMet Ana López from Acme Corp about ${p}.\n\n${'More notes about the renewal. '.repeat(6)}`;
    const a = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'p1', type: 'conversation', title: 'Acme call', bodyMd: body('the renewal'), project: 'Acme' }).recordId;
    const b = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'p2', type: 'conversation', title: 'Private call', bodyMd: body('a private matter'), project: 'Private' }).recordId;
    scheduleCommitments(db);
    for (let batch = nextWork(db, pb, 3).items; batch.length; batch = nextWork(db, pb, 3).items) {
      for (const w of batch) {
        const rid = w.records[0]!.record_id;
        const out = submitResult(db, pb, chatgpt, { work_id: w.work_id, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'Read', summary_md: `Read. [${rid}]`, items: [], people: [{ kind: 'person', name: 'Ana López', quote: 'Met Ana López from Acme Corp' }] });
        expect(out.status).toBe('accepted');
      }
    }
    const ana = listEntities(db, { q: 'Ana' }, 'owner')[0]!;
    expect(new Set(citedRecords(db, ana.id, 'owner'))).toEqual(new Set([a, b]));
    const bot = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    setPrincipalPolicy(db, bot.id, null, JSON.stringify({ read: { everything: false, team: false, allow: [{ field: 'project', value: 'Acme' }], deny: [] }, write: { project: 'Fenna inbox', perHour: 60 } }));
    expect(citedRecords(db, ana.id, getPrincipal(db, bot.id)!)).toEqual([a]);
  });

  it('a goal too short to search on gets no supporting records, and says so', async () => {
    const { db } = makeDeps();
    const claude = createPrincipal(db, { kind: 'assistant', name: 'Claude Code' });
    insertRecord(db, { kind: 'source', type: 'note', title: 'Wake schedule', source: 'manual', bodyMd: 'The wake test runs every morning at seven.', originKind: 'owner', reviewState: 'confirmed' });
    expect(searchableGoal('wake test')).toBe(false);
    expect(searchableGoal('Please test this')).toBe(false);
    expect(searchableGoal('Summarise the supplier delay for the launch plan')).toBe(true);
    const h = createHandoff(db, 'owner', { to: 'Claude Code', goal: 'wake test' });
    const pack = await handoffPack(db, h.id, getPrincipal(db, claude.id)!);
    expect(pack).toMatchObject({ supporting: [], supporting_searched: false });
    expect(handoffText(pack)).toContain('too short to search on');
    const h2 = createHandoff(db, 'owner', { to: 'Claude Code', goal: 'Check the morning wake schedule timing' });
    const pack2 = await handoffPack(db, h2.id, getPrincipal(db, claude.id)!);
    expect(pack2.supporting_searched).toBe(true);
    expect(pack2.supporting.map((s) => s.title)).toContain('Wake schedule');
    // Supporting records are references only: the structured pack holds no more record text than the budget (QC407-3).
    expect(Object.keys(pack2.supporting[0]!).sort()).toEqual(['record_id', 'review_state', 'title', 'type']);
    const long = insertRecord(db, { kind: 'source', type: 'note', title: 'Wake schedule detail', source: 'manual', bodyMd: `The morning wake schedule timing. ${'Detail about the wake schedule. '.repeat(150)}`, originKind: 'owner', reviewState: 'confirmed' });
    const h3 = createHandoff(db, 'owner', { to: 'Claude Code', goal: 'Check the morning wake schedule timing', record_ids: [long] });
    const pack3 = await handoffPack(db, h3.id, getPrincipal(db, claude.id)!, { maxChars: 3000 });
    expect(JSON.stringify(pack3.pinned).length + JSON.stringify(pack3.supporting).length).toBeLessThanOrEqual(pack3.budget_chars + 1000);
  });
});
