import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { removeBot } from '../src/botindex.js';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { askLibrarian, LIBRARIAN_LIMITS, LIBRARIAN_TASK, LibrarianError, librarianBriefs, ownerRequests, setLibrarian } from '../src/librarian.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { OWNER_CONTEXT_TASKS } from '../src/routing.js';
import { UNCITED_TOOLS } from '../src/textrefs.js';
import { nextWork, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const policy = (projects: string[]) => JSON.stringify({ read: { everything: false, team: false, allow: projects.map((value) => ({ field: 'project', value })), deny: [] }, write: { project: 'Bot inbox', perHour: 60 } });

function setup() {
  const { db } = makeDeps();
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const fenna = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
  setPrincipalPolicy(db, fenna.id, null, policy(['Outreach']));
  const kai = createPrincipal(db, { kind: 'agent', name: 'Kai' });
  setPrincipalPolicy(db, kai.id, null, policy(['Outreach']));
  const plan = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch plan', project: 'Outreach', source: 'manual', bodyMd: 'The launch moves to March after the supplier delay.', originKind: 'owner', reviewState: 'confirmed' });
  const money = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch budget', project: 'Finance', source: 'manual', bodyMd: 'The launch budget is twelve thousand after the supplier delay.', originKind: 'owner', reviewState: 'confirmed' });
  const pb = loadPlaybook(PLAYBOOKS_DIR, LIBRARIAN_TASK);
  const bot = (id: string) => getPrincipal(db, id)!;
  return { db, chatgpt, fenna, kai, plan, money, pb, bot };
}

/** ChatGPT writes every waiting brief, citing each item's first record. */
function write(d: ReturnType<typeof setup>) {
  const out = [];
  for (const w of nextWork(d.db, d.pb, 5).items) {
    const rid = w.records[0]!.record_id;
    out.push(submitResult(d.db, d.pb, d.chatgpt, { work_id: w.work_id, playbook_version: d.pb.version, model: 'gpt-6.1-sol', title: 'Brief: the launch', summary_md: `## In short\nThe launch moves to March [${rid}].` }));
  }
  return out;
}

describe('the Librarian (phase 1)', () => {
  it('only a bot the owner allows may ask; the pack and the brief come only from what it may read', async () => {
    const d = setup();
    await expect(askLibrarian(d.db, d.bot(d.fenna.id), { topic: 'launch supplier delay' })).rejects.toThrow(LibrarianError);
    setLibrarian(d.db, d.fenna.id, true);
    const ask = await askLibrarian(d.db, d.bot(d.fenna.id), { topic: 'launch supplier delay' });
    expect(ask).toMatchObject({ status: 'pending', reused: false });
    expect(ask.pack.items.map((i) => i.record_id)).toEqual([d.plan]);
    expect(JSON.stringify(ask.pack)).not.toContain('twelve thousand');
    // The same topic again within a day: the same request, no new work.
    expect(await askLibrarian(d.db, d.bot(d.fenna.id), { topic: '  Launch   SUPPLIER delay ' })).toMatchObject({ request_id: ask.request_id, reused: true });
    const work = nextWork(d.db, d.pb, 5).items;
    expect(work).toHaveLength(1);
    expect(work[0]!.records.map((r) => r.record_id)).toEqual([d.plan]);
    expect(librarianBriefs(d.db, d.bot(d.fenna.id))[0]).toMatchObject({ status: 'pending', body_md: null, unconfirmed: true });
    expect(write(d)[0]).toMatchObject({ status: 'accepted', record_id: ask.request_id });
    const brief = librarianBriefs(d.db, d.bot(d.fenna.id), ask.request_id)[0]!;
    expect(brief).toMatchObject({ status: 'ready', title: 'Brief: the launch' });
    expect(brief.body_md).toContain(d.plan);
    // Only the bot that asked reads it; not a record.
    expect(librarianBriefs(d.db, d.bot(d.kai.id))).toEqual([]);
    expect(d.db.prepare("SELECT COUNT(*) AS n FROM records WHERE title = 'Brief: the launch'").get()).toEqual({ n: 0 });
    expect(ownerRequests(d.db, d.fenna.id).requests[0]).toMatchObject({ status: 'ready', collected_at: expect.any(String) });
    // Its access narrowed since: withheld, its text not given.
    setPrincipalPolicy(d.db, d.fenna.id, null, policy(['Elsewhere']));
    expect(librarianBriefs(d.db, d.bot(d.fenna.id))[0]).toMatchObject({ status: 'withheld', body_md: null, title: null });
  });

  it('the topic is checked, and asking is bounded', async () => {
    const d = setup();
    setLibrarian(d.db, d.fenna.id, true);
    const bot = d.bot(d.fenna.id);
    await expect(askLibrarian(d.db, bot, { topic: 'x' })).rejects.toThrow(/characters/);
    await expect(askLibrarian(d.db, bot, { topic: `about ${d.plan}` })).rejects.toThrow(/record ids/);
    await expect(askLibrarian(d.db, bot, { topic: `key ${['ghp', 'a1B2c3D4e5'.repeat(4).slice(0, 36)].join('_')}` })).rejects.toThrow(/credentials/);
    expect(await askLibrarian(d.db, bot, { topic: 'something nobody wrote about' })).toMatchObject({ status: 'empty' });
    for (const t of ['launch', 'supplier', 'March']) expect((await askLibrarian(d.db, bot, { topic: `the ${t} plan` })).status).toBe('pending');
    await expect(askLibrarian(d.db, bot, { topic: 'the delay plan' })).rejects.toThrow(/already being written/);
    expect(LIBRARIAN_LIMITS.openPerBot).toBe(3);
  });

  it('turned off, removed, or an input deleted: waiting work is withdrawn and a brief keeps none of its text', async () => {
    const d = setup();
    setLibrarian(d.db, d.fenna.id, true);
    const a = await askLibrarian(d.db, d.bot(d.fenna.id), { topic: 'launch supplier delay' });
    setLibrarian(d.db, d.fenna.id, false);
    expect(nextWork(d.db, d.pb, 5).items).toEqual([]);
    expect(ownerRequests(d.db, d.fenna.id)).toMatchObject({ enabled: false, requests: [{ id: a.request_id, status: 'withdrawn' }] });
    await expect(askLibrarian(d.db, d.bot(d.fenna.id), { topic: 'launch supplier delay' })).rejects.toThrow(/has not let/);

    setLibrarian(d.db, d.fenna.id, true);
    const b = await askLibrarian(d.db, d.bot(d.fenna.id), { topic: 'the launch moves' });
    expect(write(d)[0]).toMatchObject({ status: 'accepted' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-lib-'));
    requestDeletion(d.db, [d.plan]);
    purgeDeletions(d.db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') });
    const row = d.db.prepare('SELECT status, title, body_md, topic FROM librarian_requests WHERE id = ?').get(b.request_id) as { status: string; title: string | null; body_md: string | null; topic: string };
    expect(row).toMatchObject({ status: 'withdrawn', title: null, body_md: null });
    expect(row.topic).not.toContain('launch moves');

    // A bot removed takes its requests and its permission with it.
    const c = await askLibrarian(d.db, d.bot(d.kai.id), { topic: 'x y z' }).catch((e: Error) => e);
    expect(c).toBeInstanceOf(LibrarianError);
    removeBot(d.db, d.fenna.id);
    expect(d.db.prepare('SELECT COUNT(*) AS n FROM librarian_requests WHERE principal_id = ?').get(d.fenna.id)).toEqual({ n: 0 });
    expect(d.db.prepare('SELECT COUNT(*) AS n FROM librarian_access WHERE principal_id = ?').get(d.fenna.id)).toEqual({ n: 0 });
  });
});

describe('QC412', () => {
  it('a deletion while the meaning matches are found refuses the request (its topic may quote it)', async () => {
    const d = setup();
    setLibrarian(d.db, d.fenna.id, true);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const vectors = { nearest: async () => (await gate, undefined) } as never;
    const asking = askLibrarian(d.db, d.bot(d.fenna.id), { topic: 'launch supplier delay' }, { vectors });
    await new Promise((r) => setTimeout(r, 5));
    requestDeletion(d.db, [d.plan]);
    release();
    await expect(asking).rejects.toThrow(/being deleted/);
    expect(d.db.prepare('SELECT COUNT(*) AS n FROM librarian_requests').get()).toEqual({ n: 0 });
  });
});

describe('QC409', () => {
  it('a credential split between topic and model is refused, and the writer may correct it (the work stays)', async () => {
    const d = setup();
    setLibrarian(d.db, d.fenna.id, true);
    await askLibrarian(d.db, d.bot(d.fenna.id), { topic: 'launch supplier delay password:' });
    const w = nextWork(d.db, d.pb, 5).items[0]!;
    const rid = w.records[0]!.record_id;
    const secret = ['hunter', '2-correct-horse-battery'].join('');
    const submit = (model: string) => submitResult(d.db, d.pb, d.chatgpt, { work_id: w.work_id, playbook_version: d.pb.version, model, title: 'Brief: the launch', summary_md: `The launch moves to March [${rid}].` });
    expect(submit(`"${secret}"`)).toMatchObject({ status: 'rejected' });
    expect(d.db.prepare('SELECT status FROM work_items WHERE id = ?').get(w.work_id)).toEqual({ status: 'pending' });
    expect(submit('gpt-6.1-sol')).toMatchObject({ status: 'accepted' });
  });

  it('collecting many briefs records every record each gave', async () => {
    const d = setup();
    setLibrarian(d.db, d.fenna.id, true);
    for (const t of ['launch supplier delay', 'the launch moves', 'March launch']) await askLibrarian(d.db, d.bot(d.fenna.id), { topic: t });
    while (write(d).length); // two a batch (the playbook's max_items)
    const calls = () => (d.db.prepare("SELECT COUNT(*) AS n FROM provided_calls WHERE principal_id = ? AND ask = 'librarian brief'").get(d.fenna.id) as { n: number }).n;
    librarianBriefs(d.db, d.bot(d.fenna.id));
    expect(calls()).toBe(3);
  });
});

describe('QC408', () => {
  it('QC408-2: a limited worker is never given Librarian work (the topic is unbounded words)', async () => {
    expect(OWNER_CONTEXT_TASKS.has(LIBRARIAN_TASK)).toBe(true);
    expect(UNCITED_TOOLS.test('called tensorbank_librarian_briefs')).toBe(true);
    expect(UNCITED_TOOLS.test('called tensorbank_ask_librarian')).toBe(true);
  });

  it('QC408-4/5: a credential split between topic and project is refused; the reuse key keeps no copy of the words', async () => {
    const d = setup();
    setLibrarian(d.db, d.fenna.id, true);
    const secret = ['hunter', '2-correct-horse-battery'].join('');
    await expect(askLibrarian(d.db, d.bot(d.fenna.id), { topic: 'the launch, password:', project: `"${secret}"` })).rejects.toThrow(/credentials/);
    const a = await askLibrarian(d.db, d.bot(d.fenna.id), { topic: 'launch supplier delay' });
    const row = d.db.prepare('SELECT topic_key FROM librarian_requests WHERE id = ?').get(a.request_id) as { topic_key: string };
    expect(row.topic_key).toMatch(/^[0-9a-f]{64}$/);
  });

  it('QC408-8: cancelled work is settled before reuse and the quota', async () => {
    const d = setup();
    setLibrarian(d.db, d.fenna.id, true);
    const a = await askLibrarian(d.db, d.bot(d.fenna.id), { topic: 'launch supplier delay' });
    // Its bot loses the input: the work is cancelled as it is looked at.
    setPrincipalPolicy(d.db, d.fenna.id, null, policy(['Elsewhere']));
    expect(nextWork(d.db, d.pb, 5).items).toEqual([]);
    setPrincipalPolicy(d.db, d.fenna.id, null, policy(['Outreach']));
    const b = await askLibrarian(d.db, d.bot(d.fenna.id), { topic: 'launch supplier delay' });
    expect(b).toMatchObject({ reused: false, status: 'pending' });
    expect(b.request_id).not.toBe(a.request_id);
  });

  it('QC408-6/7/9: collecting records what reached the bot; a scrubbed topic takes its brief, and work items are scrubbed on their own', async () => {
    const d = setup();
    setLibrarian(d.db, d.fenna.id, true);
    // An archived note gives the topic its words; the brief is written from the active plan.
    const words = insertRecord(d.db, { kind: 'source', type: 'note', title: 'Words', project: 'Outreach', source: 'manual', bodyMd: 'Zephyr quartz lantern ideas for the launch.', originKind: 'owner', reviewState: 'confirmed' });
    const a = await askLibrarian(d.db, d.bot(d.fenna.id), { topic: 'zephyr quartz lantern launch' });
    write(d);
    const before = (d.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'memory.fetch' AND actor = ? AND json_extract(detail, '$.librarian') = 1").get(d.fenna.id) as { n: number }).n;
    expect(librarianBriefs(d.db, d.bot(d.fenna.id), a.request_id)[0]!.status).toBe('ready');
    const after = (d.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'memory.fetch' AND actor = ? AND json_extract(detail, '$.librarian') = 1").get(d.fenna.id) as { n: number }).n;
    expect(after).toBeGreaterThan(before);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-lib-'));
    requestDeletion(d.db, [words]);
    purgeDeletions(d.db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') });
    expect(d.db.prepare('SELECT status, title, body_md FROM librarian_requests WHERE id = ?').get(a.request_id)).toEqual({ status: 'withdrawn', title: null, body_md: null });
    for (const w of d.db.prepare("SELECT params FROM work_items WHERE task = 'librarian'").all() as { params: string }[]) expect(w.params).not.toContain('Zephyr quartz');

    // A request pruned or its bot removed: its work item's topic is still scrubbed when a record it quotes goes.
    const k = d.bot(d.kai.id);
    setLibrarian(d.db, d.kai.id, true);
    const note = insertRecord(d.db, { kind: 'source', type: 'note', title: 'More', project: 'Outreach', source: 'manual', bodyMd: 'Obsidian marble harbour plans after the supplier delay.', originKind: 'owner', reviewState: 'confirmed' });
    await askLibrarian(d.db, k, { topic: 'obsidian marble harbour plans' });
    removeBot(d.db, d.kai.id);
    requestDeletion(d.db, [note]);
    purgeDeletions(d.db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') });
    for (const w of d.db.prepare("SELECT params FROM work_items WHERE task = 'librarian'").all() as { params: string }[]) expect(w.params).not.toContain('marble harbour');
  });
});
