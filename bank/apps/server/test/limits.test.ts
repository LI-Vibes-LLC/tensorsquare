import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { presetPolicy } from '../src/agents.js';
import { storeArtifact } from '../src/artifacts.js';
import { commitmentCounts, listCommitments, updateCommitment, validateCommitments } from '../src/commitments.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { writeExport } from '../src/exporter.js';
import { citeFromOriginals } from '../src/maintenance.js';
import { appSearch, readable, saveMemory } from '../src/memory.js';
import { afterPeople, entityDetail, listEntities, mergeEntities, updateEntity, validatePeople } from '../src/people.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy, setReadLimits } from '../src/principals.js';
import { addEdge, getRecord, getTags, ingestSourceItem, insertRecord, markOwnerOnly, ownerEditRecord } from '../src/records.js';
import { openZipBuffer } from '../src/uploads/zip.js';
import { createWorkItem, nextWork, submitResult } from '../src/work.js';
import { importMemories as importMemoriesFn, startImport as startImportFn } from '../src/imports.js';
import { indexRecord } from '../src/search/indexer.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

function bot(db: ReturnType<typeof makeDeps>['db'], name: string) {
  const p = createPrincipal(db, { kind: 'agent', name });
  setPrincipalPolicy(db, p.id, null, JSON.stringify(presetPolicy('personal', `${name} inbox`, true, ['sensitive'])));
  return getPrincipal(db, p.id)!;
}

describe('connection limits (a ceiling for the ChatGPT connection and the dots using it)', () => {
  it('denied records are out of reach for the connection, for a dot named through it, and for its work', async () => {
    const { db } = makeDeps();
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const fin = insertRecord(db, { kind: 'source', type: 'note', title: 'Finance plan', source: 'manual', bodyMd: 'Finance numbers.', originKind: 'owner', reviewState: 'confirmed', tags: ['finance'] });
    const ok = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch plan', source: 'manual', bodyMd: 'Launch notes.', originKind: 'owner', reviewState: 'confirmed' });
    setReadLimits(db, chat.id, JSON.stringify([{ field: 'tag', value: 'finance' }]));
    const limited = getPrincipal(db, chat.id)!;
    expect(readable(db, limited, fin)).toBe(false);
    expect(readable(db, limited, ok)).toBe(true);
    expect((await appSearch(db, limited, 'plan', 'http://x')).results.map((r) => r.id)).toEqual([ok]);
    // A dot whose own policy allows finance is still capped by the connection it comes through.
    const juno = bot(db, 'Juno');
    expect(readable(db, juno, fin)).toBe(true);
    expect(readable(db, { ...juno, ceiling: limited }, fin)).toBe(false);
    // Work: a limited connection isn't handed (and can't submit) items it may not read.
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    const w = createWorkItem(db, 'summarize', [fin, ok]);
    expect(nextWork(db, pb, 5, { principal: limited }).items).toEqual([]);
    expect(nextWork(db, pb, 5).items.map((i) => i.work_id)).toEqual([w]);
    expect(submitResult(db, pb, limited, { work_id: w, playbook_version: pb.version, model: 'm', title: 't', summary_md: `x [${ok}]` })).toMatchObject({
      status: 'rejected',
      errors: [expect.stringMatching(/limited by the owner/)],
    });
    // Unreadable limits read nothing (fail closed).
    db.prepare("UPDATE principals SET read_limits = 'not json' WHERE id = ?").run(chat.id);
    expect(readable(db, getPrincipal(db, chat.id)!, ok)).toBe(false);
  });
});

describe('owner text with citations', () => {
  it('an edited commitment citing a record a bot may not read is hidden from it; a note too', () => {
    const { db } = makeDeps();
    const wren = bot(db, 'Wren');
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Salary', source: 'manual', bodyMd: 'Private.', originKind: 'owner', reviewState: 'confirmed', tags: ['sensitive'] });
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Send the plan to Ana Ruiz.', originKind: 'owner', reviewState: 'confirmed' });
    const result = insertRecord(db, { kind: 'derived', type: 'commitments', title: 'Read', source: 'chatgpt', bodyMd: `x [${src}]`, originKind: 'ai', reviewState: 'confirmed' });
    addEdge(db, result, src, 'derived_from', { origin: 'system' });
    db.prepare(
      "INSERT INTO commitments (id, kind, text, quote, source_record_id, result_record_id, status, owner_set, fingerprint, created_at, updated_at) VALUES ('cmt_1', 'commitment', 'Send the plan', 'Send the plan', ?, ?, 'open', 0, 'f', 'x', 'x')",
    ).run(src, result);
    expect(listCommitments(db, { status: 'open' }, wren)).toHaveLength(1);
    updateCommitment(db, 'cmt_1', { text: `Send the plan; bands are [${secret}]` });
    expect(listCommitments(db, { status: 'open' }, wren)).toHaveLength(0);
    updateCommitment(db, 'cmt_1', { text: 'Send the plan' }); // removing the id keeps the limit
    expect(listCommitments(db, { status: 'open' }, wren)).toHaveLength(0);
    // A person's note citing it is withheld from the bot, not the person.
    afterPeople(db, src, result, [{ kind: 'person', name: 'Ana Ruiz', role: 'Design lead', quote: 'Ana Ruiz' }]);
    const ana = listEntities(db, {}, 'owner')[0]!;
    updateEntity(db, ana.id, { note: `Her pay band: [${secret}]` });
    expect(entityDetail(db, ana.id, wren)).toMatchObject({ name: 'Ana Ruiz', note: null });
    expect(entityDetail(db, ana.id, 'owner')!.note).toContain('pay band');
  });

  it('roles in the people list come only from mentions the reader may read', () => {
    const { db } = makeDeps();
    const wren = bot(db, 'Wren');
    const pub = insertRecord(db, { kind: 'source', type: 'note', title: 'Public', source: 'manual', bodyMd: 'Ana Ruiz leads design.', originKind: 'owner', reviewState: 'confirmed' });
    const priv = insertRecord(db, { kind: 'source', type: 'note', title: 'Private', source: 'manual', bodyMd: 'Ana Ruiz is under review.', originKind: 'owner', reviewState: 'confirmed', tags: ['sensitive'] });
    for (const [src, role] of [
      [pub, 'Design lead'],
      [priv, 'Under performance review'],
    ] as const) {
      const r = insertRecord(db, { kind: 'derived', type: 'commitments', title: 'Read', source: 'chatgpt', bodyMd: `x [${src}]`, originKind: 'ai', reviewState: 'confirmed' });
      addEdge(db, r, src, 'derived_from', { origin: 'system' });
      afterPeople(db, src, r, [{ kind: 'person', name: 'Ana Ruiz', role, quote: 'Ana Ruiz' }]);
    }
    expect(listEntities(db, {}, wren)[0]).toMatchObject({ mentions: 1, roles: 'Design lead' });
    expect(listEntities(db, {}, 'owner')[0]!.mentions).toBe(2);
  });

  it('migration 40 restores citations an owner added and removed before edits stored them', () => {
    const { db } = makeDeps();
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Salary', source: 'manual', bodyMd: 'Private.', originKind: 'owner', tags: ['sensitive'] });
    const note = insertRecord(db, { kind: 'source', type: 'note', title: 'Note', source: 'manual', bodyMd: 'Plain.', originKind: 'owner' });
    ownerEditRecord(db, note, { bodyMd: `Bands: private [${secret}]` });
    ownerEditRecord(db, note, { bodyMd: 'Bands: private' });
    db.prepare("DELETE FROM edges WHERE rel = 'cites'").run(); // as before migration 37
    MIGRATIONS.find((m) => m.version === 40)!.run!(db);
    expect(db.prepare("SELECT dst_id FROM edges WHERE src_id = ? AND rel = 'cites'").all(note)).toEqual([{ dst_id: secret }]);
  });
});

describe('export completeness', () => {
  it('includes commitments, people, revision originals, and lists originals it could not read', async () => {
    const d = makeDeps();
    d.config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-exp2-'));
    const { db, config } = d;
    const a = storeArtifact(db, config.artifactsDir, Buffer.from('version one'), { mime: 'text/plain' });
    const id = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'x', type: 'note', title: 'Doc', bodyMd: 'One.', originalSha256: a.sha256 }).recordId;
    const b = storeArtifact(db, config.artifactsDir, Buffer.from('version two'), { mime: 'text/plain' });
    ingestSourceItem(db, { source: 'claude-code', sourceRef: 'x', type: 'note', title: 'Doc', bodyMd: 'Two.', originalSha256: b.sha256 });
    db.prepare(
      "INSERT INTO commitments (id, kind, text, quote, source_record_id, status, owner_set, fingerprint, created_at, updated_at) VALUES ('cmt_2', 'commitment', 'Ship it', 'Two', ?, 'done', 1, 'f', 'x', 'x')",
    ).run(id);
    afterPeople(db, id, null as unknown as string, [{ kind: 'person', name: 'Bo Chen', quote: 'Two' }]);
    // One original gone from disk.
    const c = storeArtifact(db, config.artifactsDir, Buffer.from('lost'), { mime: 'text/plain' });
    insertRecord(db, { kind: 'source', type: 'note', title: 'Lost', source: 'manual', bodyMd: 'x', originKind: 'owner', originalSha256: c.sha256 });
    fs.rmSync(path.join(config.artifactsDir, c.storage));
    const out = new PassThrough();
    const chunks: Buffer[] = [];
    out.on('data', (x: Buffer) => chunks.push(x));
    const res = await writeExport(db, config, out, { originals: true });
    out.end();
    expect(res).toMatchObject({ missing: 1 });
    const zip = await openZipBuffer(Buffer.concat(chunks));
    const names = zip.entries.map((e) => e.name);
    expect(names).toEqual(expect.arrayContaining([`originals/${a.sha256}.txt`, `originals/${b.sha256}.txt`, 'data/commitments.jsonl', 'data/people/entities.jsonl', 'data/people/mentions.jsonl', 'data/originals-missing.json']));
    const read = async (n: string) => (await zip.read(zip.entries.find((e) => e.name === n)!, 1 << 20)).toString();
    expect(await read('data/commitments.jsonl')).toContain('"status":"done"');
    expect(JSON.parse((await read('data/people/entities.jsonl')).split('\n')[0]!).name).toBe('Bo Chen');
    expect(JSON.parse(await read('data/originals-missing.json'))).toEqual([{ sha256: c.sha256, reason: 'could not be read' }]);
    expect(await read('data/revisions.jsonl')).toContain(a.sha256);
    await zip.close();
  });
});

describe('round 60', () => {
  it('a limited connection skips denied work at the head of the queue, and index work whose catalog it may not read', () => {
    const { db } = makeDeps();
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const fin = insertRecord(db, { kind: 'source', type: 'note', title: 'Finance', source: 'manual', bodyMd: 'Finance.', originKind: 'owner', reviewState: 'confirmed', tags: ['finance'] });
    const ok = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch.', originKind: 'owner', reviewState: 'confirmed' });
    setReadLimits(db, chat.id, JSON.stringify([{ field: 'tag', value: 'finance' }]));
    const limited = getPrincipal(db, chat.id)!;
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    for (let i = 0; i < 5; i++) createWorkItem(db, 'summarize', [fin]);
    const allowed = createWorkItem(db, 'summarize', [ok]);
    expect(nextWork(db, pb, 1, { principal: limited }).items.map((i) => i.work_id)).toEqual([allowed]);
    // Bot index work: its catalog covers more records than its inputs.
    const ib = loadPlaybook(PLAYBOOKS_DIR, 'bot-index');
    const nova = bot(db, 'Nova');
    db.prepare("UPDATE principals SET policy = json_set(policy, '$.read.deny', json('[]')) WHERE id = ?").run(nova.id);
    const iw = createWorkItem(db, 'bot-index', [ok], false, { principal_id: nova.id, deps: [ok, fin], catalog: {}, basis: 'x' });
    expect(nextWork(db, ib, 5, { principal: limited }).items.map((i) => i.work_id)).not.toContain(iw);
    expect(submitResult(db, ib, limited, { work_id: iw, playbook_version: ib.version, model: 'm', title: 't', summary_md: `x [${ok}]` })).toMatchObject({ status: 'rejected' });
  });

  it('watches are not shown to bots; a changed record counts again; every match is found, not just the first page', async () => {
    const { db } = makeDeps();
    const { checkWatches, createWatch, listWatches } = await import('../src/watches.js');
    const w = createWatch(db, { question: 'Acme renewal' });
    const ids = Array.from({ length: 13 }, (_, i) => ingestSourceItem(db, { source: 'claude-code', sourceRef: `w${i}`, type: 'note', title: `Acme renewal note ${i}`, bodyMd: `Acme renewal detail ${i}.` }).recordId);
    await checkWatches(db);
    expect(listWatches(db)[0]!.hits.length).toBe(13);
    expect(listWatches(db, bot(db, 'Wren'))).toEqual([]);
    db.prepare("UPDATE watch_hits SET found_at = '2026-01-01T00:00:00.000Z'").run();
    ingestSourceItem(db, { source: 'claude-code', sourceRef: 'w0', type: 'note', title: 'Acme renewal note 0', bodyMd: 'Acme renewal detail 0, now signed.' });
    expect(await checkWatches(db)).toBe(1);
    const fresh = db.prepare("SELECT record_id FROM watch_hits WHERE watch_id = ? AND found_at > '2026-02-01'").all(w.id) as { record_id: string }[];
    expect(fresh.map((f) => f.record_id)).toEqual([ids[0]]);
  });

  it('person details never carry internal fields; merging keeps the duplicate note; migration 44 backfills cites', () => {
    const { db } = makeDeps();
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Salary', source: 'manual', bodyMd: 'Private.', originKind: 'owner', reviewState: 'confirmed', tags: ['sensitive'] });
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Ana Ruiz and A. Ruiz.', originKind: 'owner', reviewState: 'confirmed' });
    afterPeople(db, src, null as unknown as string, [
      { kind: 'person', name: 'Ana Ruiz', quote: 'Ana Ruiz' },
      { kind: 'person', name: 'A. Ruiz', quote: 'A. Ruiz' },
    ]);
    const [x, y] = listEntities(db, {}, 'owner');
    updateEntity(db, y!.id, { note: `Pay band [${secret}]` });
    const detail = entityDetail(db, y!.id, bot(db, 'Wren')) as unknown as Record<string, unknown> | undefined;
    if (detail) expect(Object.keys(detail)).not.toContain('note_cites');
    expect(mergeEntities(db, y!.id, x!.id)).toBe(true);
    const merged = entityDetail(db, x!.id, 'owner')!;
    expect(merged.note).toContain('Pay band');
    expect(db.prepare('SELECT note_cites FROM entities WHERE id = ?').get(x!.id)).toEqual({ note_cites: JSON.stringify([secret]) });
    // Migration 44: an existing note citing a record gets its dependency.
    db.prepare("UPDATE entities SET note_cites = '[]' WHERE id = ?").run(x!.id);
    MIGRATIONS.find((m) => m.version === 44)!.run!(db);
    expect(db.prepare('SELECT note_cites FROM entities WHERE id = ?').get(x!.id)).toEqual({ note_cites: JSON.stringify([secret]) });
  });
});

describe('round 61', () => {
  it('limited connections: overlapping dependencies are allowed, a briefing needs its commitments readable, and denied work never blocks allowed work', () => {
    const { db } = makeDeps();
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const fin = insertRecord(db, { kind: 'source', type: 'note', title: 'Finance', source: 'manual', bodyMd: 'Finance.', originKind: 'owner', reviewState: 'confirmed', tags: ['finance'] });
    const ok = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch.', originKind: 'owner', reviewState: 'confirmed' });
    setReadLimits(db, chat.id, JSON.stringify([{ field: 'tag', value: 'finance' }]));
    const limited = getPrincipal(db, chat.id)!;
    const bp = loadPlaybook(PLAYBOOKS_DIR, 'briefing');
    const mine = createWorkItem(db, 'briefing', [ok], false, { kind: 'morning', key: 'a', deps: [ok] });
    const theirs = createWorkItem(db, 'briefing', [ok], false, { kind: 'morning', key: 'b', deps: [fin] });
    // A briefing carries the owner's watches and commitments as kept (QC194): no limited connection gets one, readable or not.
    const got = nextWork(db, bp, 5, { principal: limited }).items.map((i) => i.work_id);
    expect(got).not.toContain(mine);
    expect(got).not.toContain(theirs);
    expect(nextWork(db, bp, 5).items.map((i) => i.work_id)).toContain(mine);
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    for (let i = 0; i < 205; i++) createWorkItem(db, 'summarize', [fin]);
    const allowed = createWorkItem(db, 'summarize', [ok]);
    expect(nextWork(db, pb, 1, { principal: limited }).items.map((i) => i.work_id)).toEqual([allowed]);
  });

  it('renaming a project moves connection limits, watches and commitments with it', async () => {
    const { db } = makeDeps();
    const { renameProject } = await import('../src/projects.js');
    const { createWatch } = await import('../src/watches.js');
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Numbers', source: 'manual', bodyMd: 'Q3 numbers.', originKind: 'owner', reviewState: 'confirmed', project: 'Finance' });
    setReadLimits(db, chat.id, JSON.stringify([{ field: 'project', value: 'Finance' }]));
    const w = createWatch(db, { question: 'Anything on Q3?', project: 'Finance' });
    db.prepare("INSERT INTO commitments (id, kind, text, quote, source_record_id, project, status, owner_set, fingerprint, created_at, updated_at) VALUES ('cmt_r', 'commitment', 'Send Q3', 'Q3', ?, 'Finance', 'open', 1, 'f', 'x', 'x')").run(rec);
    expect(() => renameProject(db, 'Finance', null)).toThrow(/watch is limited|limits deny/); // QC144-2: the scoped watch refuses it too
    expect(readable(db, getPrincipal(db, chat.id)!, rec)).toBe(false);
    renameProject(db, 'Finance', 'Accounts');
    expect(readable(db, getPrincipal(db, chat.id)!, rec)).toBe(false);
    expect(JSON.parse(getPrincipal(db, chat.id)!.read_limits!)).toEqual([{ field: 'project', value: 'Accounts' }]);
    expect(db.prepare('SELECT project FROM watches WHERE id = ?').get(w.id)).toEqual({ project: 'Accounts' });
    expect(db.prepare("SELECT project FROM commitments WHERE id = 'cmt_r'").get()).toEqual({ project: 'Accounts' });
  });

  it('a dot always carries its connection, so limits added mid-request apply', async () => {
    const { db } = makeDeps();
    const { currentPrincipal } = await import('../src/principals.js');
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const fin = insertRecord(db, { kind: 'source', type: 'note', title: 'Finance', source: 'manual', bodyMd: 'Finance.', originKind: 'owner', reviewState: 'confirmed', tags: ['finance'] });
    const dot = { ...bot(db, 'Juno'), ceiling: getPrincipal(db, chat.id)! };
    expect(readable(db, currentPrincipal(db, dot), fin)).toBe(true);
    setReadLimits(db, chat.id, JSON.stringify([{ field: 'tag', value: 'finance' }]));
    expect(readable(db, currentPrincipal(db, dot), fin)).toBe(false);
  });

  it('owner-only records (watch answers, briefings) and anything built on them are never a bot\'s', () => {
    const { db } = makeDeps();
    const wren = bot(db, 'Wren');
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const answer = insertRecord(db, { kind: 'derived', type: 'answer', title: 'What is new about the Acme renewal?', source: 'chatgpt', bodyMd: 'Signed.', originKind: 'ai', reviewState: 'confirmed' });
    const later = insertRecord(db, { kind: 'source', type: 'note', title: 'Memory', source: 'manual', bodyMd: `See [${answer}]`, originKind: 'owner', reviewState: 'confirmed' });
    addEdge(db, later, answer, 'cites', { origin: 'system' });
    expect(readable(db, wren, answer)).toBe(true);
    markOwnerOnly(db, answer);
    expect(readable(db, wren, answer)).toBe(false);
    expect(readable(db, wren, later)).toBe(false);
    expect(readable(db, getPrincipal(db, chat.id)!, answer)).toBe(true);
  });

  it('merging people refuses notes too long together instead of cutting one; identical records pair linearly', async () => {
    const { db } = makeDeps();
    const { duplicatePairs } = await import('../src/duplicates.js');
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Ana Ruiz and A. Ruiz.', originKind: 'owner', reviewState: 'confirmed' });
    afterPeople(db, src, null as unknown as string, [
      { kind: 'person', name: 'Ana Ruiz', quote: 'Ana Ruiz' },
      { kind: 'person', name: 'A. Ruiz', quote: 'A. Ruiz' },
    ]);
    const [x, y] = listEntities(db, {}, 'owner');
    updateEntity(db, x!.id, { note: 'a'.repeat(5000) });
    updateEntity(db, y!.id, { note: 'b'.repeat(5000) });
    expect(() => mergeEntities(db, y!.id, x!.id)).toThrow(/Shorten one/);
    expect(listEntities(db, {}, 'owner')).toHaveLength(2);
    expect(entityDetail(db, y!.id, 'owner')!.note).toHaveLength(5000);
    for (let i = 0; i < 30; i++) insertRecord(db, { kind: 'source', type: 'note', title: `Copy ${i}`, source: 'manual', bodyMd: 'The same paragraph of text, copied many times over.', originKind: 'owner' });
    expect(duplicatePairs(db).filter((p) => p.same_text)).toHaveLength(29);
  });

  it('a watch check records every match, past any page cap', async () => {
    const { db } = makeDeps();
    const { checkWatches, createWatch } = await import('../src/watches.js');
    const w = createWatch(db, { question: 'Acme renewal' });
    for (let i = 0; i < 230; i++) ingestSourceItem(db, { source: 'claude-code', sourceRef: `m${i}`, type: 'note', title: `Acme renewal ${i}`, bodyMd: `Acme renewal item ${i}.` });
    await checkWatches(db);
    expect(db.prepare('SELECT COUNT(*) AS n FROM watch_hits WHERE watch_id = ?').get(w.id)).toEqual({ n: 230 });
  });
});

describe('round 62', () => {
  it('a briefing whose commitment record became unreadable is withdrawn for every connection', () => {
    const { db } = makeDeps();
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const ok = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch.', originKind: 'owner', reviewState: 'confirmed' });
    const dep = insertRecord(db, { kind: 'source', type: 'note', title: 'Old thread', source: 'manual', bodyMd: 'Send the quote.', originKind: 'owner', reviewState: 'confirmed' });
    const bp = loadPlaybook(PLAYBOOKS_DIR, 'briefing');
    const w = createWorkItem(db, 'briefing', [ok], false, { kind: 'morning', key: 'a', deps: [dep] });
    expect(nextWork(db, bp, 5).items.map((i) => i.work_id)).toEqual([w]);
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(dep);
    expect(submitResult(db, bp, getPrincipal(db, chat.id)!, { work_id: w, playbook_version: bp.version, model: 'm', title: 't', summary_md: `x [${ok}]` })).toMatchObject({ status: 'rejected' });
    expect(db.prepare('SELECT status FROM work_items WHERE id = ?').get(w)).toEqual({ status: 'cancelled' });
    const w2 = createWorkItem(db, 'briefing', [ok], false, { kind: 'morning', key: 'b', deps: [dep] });
    expect(nextWork(db, bp, 5).items.map((i) => i.work_id)).not.toContain(w2);
  });

  it('retention: a retire rule also takes archived records; renames carry project rules; an owner edit keeps Restore working', async () => {
    const { db } = makeDeps();
    const { applyRetention, createRule, restoreRecord } = await import('../src/retention.js');
    const { renameProject } = await import('../src/projects.js');
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Old', source: 'manual', bodyMd: 'Old notes.', originKind: 'owner', reviewState: 'confirmed', project: 'Finance', tags: ['scratch'] });
    db.prepare("UPDATE records SET created_at = '2025-01-01T00:00:00.000Z' WHERE id = ?").run(id);
    createRule(db, { field: 'tag', value: 'scratch', days: 30, action: 'archive' });
    const retire = createRule(db, { field: 'project', value: 'Finance', days: 90, action: 'retire' });
    expect(applyRetention(db)).toBe(2); // archived by one rule, retired by the other
    expect(getTags(db, id).map((t) => t.tag)).toContain('retired');
    expect(() => renameProject(db, 'Finance', null)).toThrow(/retention rule/);
    renameProject(db, 'Finance', 'Accounts');
    expect(db.prepare('SELECT value FROM retention_rules WHERE id = ?').get(retire.id)).toEqual({ value: 'Accounts' });
    ownerEditRecord(db, id, { title: 'Old (renamed)', tags: getTags(db, id).map((t) => t.tag) });
    expect(restoreRecord(db, id)).toBe(true);
    expect(getTags(db, id).map((t) => t.tag)).not.toContain('retired');
    expect(getRecord(db, id)!.lifecycle_state).toBe('active');
    // A superseded record is retired too, and stays superseded; undoing it doesn't make it current (QC414-1).
    const old = insertRecord(db, { kind: 'source', type: 'note', title: 'Older', source: 'manual', bodyMd: 'Older notes.', originKind: 'owner', reviewState: 'confirmed', project: 'Accounts' });
    db.prepare("UPDATE records SET created_at = '2025-01-01T00:00:00.000Z', lifecycle_state = 'superseded' WHERE id = ?").run(old);
    applyRetention(db);
    expect(getTags(db, old).map((t) => t.tag)).toContain('retired');
    expect(getRecord(db, old)!.lifecycle_state).toBe('superseded');
    const before = getRecord(db, old)!.updated_at;
    await new Promise((r) => setTimeout(r, 5));
    expect(restoreRecord(db, old)).toBe(true);
    expect(getRecord(db, old)!.lifecycle_state).toBe('superseded');
    // Its version moved: an editor opened before can't save `retired` back (QC415-3).
    expect(getRecord(db, old)!.updated_at).not.toBe(before);
    expect(() => ownerEditRecord(db, old, { tags: ['retired'], expectedUpdatedAt: before })).toThrow(/changed after you opened it/);
  });

  it('QC416: renames, model names, as-of versions from before a release, and the keyword index on retirement', async () => {
    const { db } = makeDeps();
    const { renameProject } = await import('../src/projects.js');
    const { textAsOf, unverifiedVersion } = await import('../src/search/search.js');
    const { applyRetention, createRule, restoreRecord } = await import('../src/retention.js');
    const secret = ['hunter', '2-correct-horse-battery'].join('');
    // A rename completing a credential a record's text begins is refused (QC416-1).
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Settings', source: 'manual', bodyMd: 'The service settings follow.\nDB_PASSWORD =', project: 'Infra', originKind: 'owner', reviewState: 'confirmed' });
    expect(() => renameProject(db, 'Infra', `"${secret}"`)).toThrow(/would contain/);
    expect(getRecord(db, id)!.project).toBe('Infra');
    // A model name its results were recorded under counts too (QC416-2).
    const res = insertRecord(db, { kind: 'derived', type: 'summary', title: 'S', source: 'chatgpt', bodyMd: 'A plain summary.', originKind: 'ai' });
    const app = db.prepare("SELECT id FROM principals LIMIT 1").get() as { id: string } | undefined;
    const pid = app?.id ?? (await import('../src/principals.js')).createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' }).id;
    db.prepare("INSERT INTO enrichments (id, record_id, task, playbook_version, playbook_sha256, model_reported, principal_id, work_item_id, created_at) VALUES ('enr_x', ?, 'summarize', 1, 'x', 'DB_PASSWORD =', ?, 'wrk_x', ?)").run(res, pid, new Date().toISOString());
    expect(() => ownerEditRecord(db, res, { project: `"${secret}"` })).toThrow(/would contain/);
    // A version from before a lineage release is never given as of its date (QC416-4).
    const held = insertRecord(db, { kind: 'source', type: 'note', title: 'Held', source: 'claude-code', bodyMd: 'Unverified first version.', originKind: 'source' });
    const first = (db.prepare('SELECT id FROM revisions WHERE record_id = ?').get(held) as { id: string }).id;
    db.prepare("UPDATE revisions SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(first);
    db.prepare("INSERT INTO lineage_releases (record_id, released_at) VALUES (?, '2026-02-01T00:00:00.000Z')").run(held);
    ownerEditRecord(db, held, { bodyMd: 'The verified version.' });
    expect(unverifiedVersion(db, held, first)).toBe(true);
    expect(textAsOf(db, held, '2026-01-15', { verifiedOnly: true })).toBe('unknown');
    expect(textAsOf(db, held, '2026-01-15')).toMatchObject({ id: first });
    // Retiring and restoring keep the keyword index's tags current (QC416-5).
    const old = insertRecord(db, { kind: 'source', type: 'note', title: 'Zebra notes', source: 'manual', bodyMd: 'Zebra crossing notes.', project: 'Archive', originKind: 'owner', reviewState: 'confirmed' });
    db.prepare("UPDATE records SET created_at = '2025-01-01T00:00:00.000Z' WHERE id = ?").run(old);
    createRule(db, { field: 'project', value: 'Archive', days: 30, action: 'retire' });
    applyRetention(db);
    const tagged = () => (db.prepare('SELECT d.record_id FROM search_fts JOIN search_docs d ON d.doc_no = search_fts.rowid WHERE search_fts MATCH ?').all('tags:retired') as { record_id: string }[]).map((x) => x.record_id);
    expect(tagged()).toContain(old);
    restoreRecord(db, old);
    expect(tagged()).not.toContain(old);
  });

  it('QC415-1: an edit to a label alone is checked with the text as it stands', () => {
    const { db } = makeDeps();
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Settings', source: 'manual', bodyMd: 'The service settings follow.\nDB_PASSWORD =', originKind: 'owner', reviewState: 'confirmed' });
    const secret = ['hunter', '2-correct-horse-battery'].join('');
    expect(() => ownerEditRecord(db, id, { project: `"${secret}"` })).toThrow(/would contain/);
    expect(getRecord(db, id)!.project).toBeNull();
    ownerEditRecord(db, id, { project: 'Infra' });
    expect(getRecord(db, id)!.project).toBe('Infra');
  });
});

describe('round 63', () => {
  it('apps and bots see only the names of a person that mentions they may read use', () => {
    const { db } = makeDeps();
    const wren = bot(db, 'Wren');
    const pub = insertRecord(db, { kind: 'source', type: 'note', title: 'Public', source: 'manual', bodyMd: 'J. Doe leads sales.', originKind: 'owner', reviewState: 'confirmed' });
    const priv = insertRecord(db, { kind: 'source', type: 'note', title: 'Private', source: 'manual', bodyMd: 'Jane Hidden-Name is J. Doe.', originKind: 'owner', reviewState: 'confirmed', tags: ['sensitive'] });
    for (const [src, name] of [
      [pub, 'J. Doe'],
      [priv, 'Jane Hidden-Name'],
    ] as const) {
      const r = insertRecord(db, { kind: 'derived', type: 'commitments', title: 'Read', source: 'chatgpt', bodyMd: `x [${src}]`, originKind: 'ai', reviewState: 'confirmed' });
      addEdge(db, r, src, 'derived_from', { origin: 'system' });
      afterPeople(db, src, r, [{ kind: 'person', name, quote: name }]);
    }
    const all = listEntities(db, {}, 'owner');
    const hidden = all.find((e) => e.name === 'Jane Hidden-Name')!;
    const shown = all.find((e) => e.name === 'J. Doe')!;
    // The owner merges the public one into the private one: the bot still sees only "J. Doe".
    expect(mergeEntities(db, shown.id, hidden.id)).toBe(true);
    expect(listEntities(db, {}, wren).map((e) => e.name)).toEqual(['J. Doe']);
    expect(listEntities(db, { q: 'Hidden' }, wren)).toEqual([]);
    const d = entityDetail(db, hidden.id, wren)!;
    expect(d.name).toBe('J. Doe');
    expect(JSON.stringify(d)).not.toContain('Hidden-Name');
    expect(entityDetail(db, hidden.id, 'owner')!.name).toBe('Jane Hidden-Name');
    // A note naming a hidden name (an older merge wrote "From <name>:") is withheld from the bot.
    updateEntity(db, hidden.id, { note: 'Met at the expo.\n\nFrom Jane Hidden-Name: prefers email.' });
    expect(entityDetail(db, hidden.id, wren)!.note).toBeNull();
    // Renaming it and dropping the private alias doesn't make that note readable.
    updateEntity(db, hidden.id, { name: 'J. Doe', aliases: [] });
    expect(entityDetail(db, hidden.id, wren)!.note).toBeNull();
    updateEntity(db, hidden.id, { note: 'Met at the expo.' });
    expect(entityDetail(db, hidden.id, wren)!.note).toBe('Met at the expo.');
  });
});

describe('round 66', () => {
  it('a citation in a result title must be one of the inputs', () => {
    const { db } = makeDeps();
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const ok = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch notes.', originKind: 'owner', reviewState: 'confirmed' });
    const other = insertRecord(db, { kind: 'source', type: 'note', title: 'Salary', source: 'manual', bodyMd: 'Private.', originKind: 'owner', reviewState: 'confirmed', tags: ['sensitive'] });
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    const w = createWorkItem(db, 'summarize', [ok]);
    expect(submitResult(db, pb, getPrincipal(db, chat.id)!, { work_id: w, playbook_version: pb.version, model: 'm', title: `Launch and pay [${other}]`, summary_md: `Launch notes. [${ok}]` })).toMatchObject({
      status: 'rejected',
      errors: [expect.stringMatching(/is not one of this work item's records/)],
    });
  });

  it('work bodies are cut to size when loaded', () => {
    const { db } = makeDeps();
    const big = insertRecord(db, { kind: 'source', type: 'note', title: 'Big', source: 'manual', bodyMd: 'x'.repeat(200_000), originKind: 'owner', reviewState: 'confirmed' });
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    createWorkItem(db, 'summarize', [big]);
    const rec = nextWork(db, pb, 1).items[0]!.records[0]!;
    const max = Math.floor(pb.tokenBudget * 4 * 0.8);
    expect(rec.truncated).toBe(max < 200_000);
    expect(rec.body.length).toBeLessThan(Math.min(200_000, max) + 250); // the note naming the rest (Build 3)
    if (rec.truncated) expect(rec.body).toContain(`${200_000 - max} more characters; the whole record can be read in parts with fetch (id ${big}`);
  });

  it('a named person is found past the first thousands of candidates', () => {
    const { db } = makeDeps();
    const wren = bot(db, 'Wren');
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Directory', source: 'manual', bodyMd: 'Everyone, and Zed Quill.', originKind: 'owner', reviewState: 'confirmed' });
    const res = insertRecord(db, { kind: 'derived', type: 'commitments', title: 'Read', source: 'chatgpt', bodyMd: `x [${src}]`, originKind: 'ai', reviewState: 'confirmed' });
    addEdge(db, res, src, 'derived_from', { origin: 'system' });
    db.transaction(() => {
      const ent = db.prepare("INSERT INTO entities (id, kind, name, owner_set, created_at, updated_at) VALUES (?, 'person', ?, 0, 'x', 'x')");
      const al = db.prepare("INSERT INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES ('person', ?, ?, ?)");
      const men = db.prepare("INSERT INTO entity_mentions (entity_id, record_id, result_record_id, quote, created_at, name) VALUES (?, ?, ?, 'Everyone', 'x', ?)");
      for (let i = 0; i < 6000; i++) {
        const id = `ent_${String(i).padStart(26, '0')}`;
        ent.run(id, `Person ${i}`);
        al.run(`person ${i}`, `Person ${i}`, id);
        men.run(id, src, res, `Person ${i}`);
      }
    })();
    afterPeople(db, src, res, [{ kind: 'person', name: 'Zed Quill', quote: 'Zed Quill' }]);
    expect(listEntities(db, { q: 'Zed Quill' }, wren).map((e) => e.name)).toEqual(['Zed Quill']);
  });
});

describe('round 67', () => {
  it('a source rewritten without a citation keeps the dependency, so summaries built on it stay restricted', () => {
    const { db } = makeDeps();
    const wren = bot(db, 'Wren');
    const hidden = insertRecord(db, { kind: 'source', type: 'note', title: 'Salary', source: 'manual', bodyMd: 'Private.', originKind: 'owner', reviewState: 'confirmed', tags: ['sensitive'] });
    const src = ingestSourceItem(db, { source: 'claude-code', sourceRef: 's', type: 'note', title: 'Notes', bodyMd: `Bands are in [${hidden}].` }).recordId;
    const sum = insertRecord(db, { kind: 'derived', type: 'summary', title: 'Summary', source: 'chatgpt', bodyMd: `Bands summarised. [${src}]`, originKind: 'ai', reviewState: 'confirmed' });
    addEdge(db, sum, src, 'derived_from', { origin: 'system' });
    db.prepare("UPDATE records SET review_state = 'confirmed'").run();
    expect(readable(db, wren, sum)).toBe(false);
    ingestSourceItem(db, { source: 'claude-code', sourceRef: 's', type: 'note', title: 'Notes', bodyMd: 'Bands moved elsewhere.' });
    db.prepare("UPDATE records SET review_state = 'confirmed'").run();
    expect(readable(db, wren, sum)).toBe(false);
  });

  it('commitment and people fields may cite only the record read', () => {
    const { db } = makeDeps();
    const other = insertRecord(db, { kind: 'source', type: 'note', title: 'Other', source: 'manual', bodyMd: 'x', originKind: 'owner' });
    const recs = new Map([['rec_input', { id: 'rec_input', body_md: "I'll send the quote by Friday." } as never]]);
    expect(validateCommitments([{ kind: 'commitment', text: `Send the quote [${other}]`, quote: "I'll send the quote by Friday." }], recs).errors).toEqual([expect.stringMatching(/not one of this work item's records/)]);
    expect(validatePeople([{ kind: 'person', name: 'Ana', role: `See [${other}]`, quote: 'send the quote' }], recs).errors).toEqual([expect.stringMatching(/not one of this work item's records/)]);
  });

  it('a people search matches mention names as nameKey does', () => {
    const { db } = makeDeps();
    const wren = bot(db, 'Wren');
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Note', source: 'manual', bodyMd: 'Ada-Lovelace wrote it.', originKind: 'owner', reviewState: 'confirmed' });
    const res = insertRecord(db, { kind: 'derived', type: 'commitments', title: 'Read', source: 'chatgpt', bodyMd: `x [${src}]`, originKind: 'ai', reviewState: 'confirmed' });
    addEdge(db, res, src, 'derived_from', { origin: 'system' });
    afterPeople(db, src, res, [{ kind: 'person', name: 'Ada-Lovelace', quote: 'Ada-Lovelace' }]);
    const e = listEntities(db, {}, 'owner')[0]!;
    updateEntity(db, e.id, { name: 'Countess', aliases: [] });
    expect(listEntities(db, { q: 'Ada Lovelace' }, wren).map((x) => x.id)).toEqual([e.id]);
  });
});

describe('round 68', () => {
  it('named character references are decoded before credentials are looked for', async () => {
    const { redactSecrets, findSecrets } = await import('../src/secrets.js');
    const token = `ghp&lowbar;${'a1'.repeat(18)}`;
    expect(findSecrets(`token ${token}`).length).toBeGreaterThan(0);
    const out = redactSecrets(`token ${token} end`);
    expect(out.count).toBeGreaterThan(0);
    expect(out.text).not.toContain('a1a1a1a1');
    expect(redactSecrets(out.text).count).toBe(0);
    expect(redactSecrets('Fish &amp; chips &colon; nothing here').count).toBe(0);
  });

  it('an owner edit putting a citation in who bounds the commitment, and removing it keeps that', () => {
    const { db } = makeDeps();
    const wren = bot(db, 'Wren');
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Salary', source: 'manual', bodyMd: 'Private.', originKind: 'owner', reviewState: 'confirmed', tags: ['sensitive'] });
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Send the plan.', originKind: 'owner', reviewState: 'confirmed' });
    const result = insertRecord(db, { kind: 'derived', type: 'commitments', title: 'Read', source: 'chatgpt', bodyMd: `x [${src}]`, originKind: 'ai', reviewState: 'confirmed' });
    addEdge(db, result, src, 'derived_from', { origin: 'system' });
    db.prepare("INSERT INTO commitments (id, kind, text, quote, source_record_id, result_record_id, status, owner_set, fingerprint, created_at, updated_at) VALUES ('cmt_w', 'commitment', 'Send the plan', 'Send the plan', ?, ?, 'open', 0, 'f', 'x', 'x')").run(src, result);
    expect(listCommitments(db, { status: 'open' }, wren)).toHaveLength(1);
    updateCommitment(db, 'cmt_w', { who: `Ana (see [${secret}])` });
    expect(listCommitments(db, { status: 'open' }, wren)).toHaveLength(0);
    updateCommitment(db, 'cmt_w', { who: 'Ana' });
    expect(listCommitments(db, { status: 'open' }, wren)).toHaveLength(0);
  });

  it('a limited connection takes no memory import (nor learns of duplicates through one)', async () => {
    const { db } = makeDeps();
    const { importMemories, startImport } = await import('../src/imports.js');
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const hidden = insertRecord(db, { kind: 'source', type: 'note', title: 'Budget', source: 'chatgpt-memory', bodyMd: 'Budget is 40k.', originKind: 'ai', reviewState: 'confirmed', tags: ['finance'] });
    setReadLimits(db, chat.id, JSON.stringify([{ field: 'tag', value: 'finance' }]));
    const limited = getPrincipal(db, chat.id)!;
    const workId = startImport(db, { project: null, guidance: null });
    const out = importMemories(db, limited, { work_id: workId, entries: [{ title: 'Budget', content_md: 'Budget is 40k.', sensitive: true }] });
    expect(out).toMatchObject({ status: 'refused' });
    expect(getTags(db, hidden).map((t) => t.tag)).not.toContain('sensitive');
  });
});

describe('round 69', () => {
  it('credentials at any encoding depth are redacted, and the result is idempotent and safe once decoded', async () => {
    const { redactSecrets, findSecrets } = await import('../src/secrets.js');
    const { decodeEntities } = await import('../src/html-entities.js');
    const text = `one ghp&lowbar;${'a1'.repeat(18)} two ghp&amp;lowbar;${'b2'.repeat(18)} end`;
    expect(findSecrets(text).length).toBeGreaterThan(0);
    const out = redactSecrets(text);
    expect(out.text).not.toMatch(/a1a1a1a1|b2b2b2b2/);
    expect(findSecrets(decodeEntities(out.text))).toEqual([]);
    expect(redactSecrets(out.text)).toEqual({ text: out.text, count: 0 });
  });

  it('metadata is checked as stored: punctuation removed by normalization cannot assemble a credential', async () => {
    const { normalizeTags } = await import('../src/records.js');
    expect(normalizeTags([`ghp\\_${'a1'.repeat(18)}`, 'plain'])).toEqual(['plain']);
  });

  it('a limited connection is not told of work it may not do, nor of its result', () => {
    const { db } = makeDeps();
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const other = createPrincipal(db, { kind: 'assistant', name: 'Codex' });
    const fin = insertRecord(db, { kind: 'source', type: 'note', title: 'Finance', source: 'manual', bodyMd: 'Finance notes.', originKind: 'owner', reviewState: 'confirmed', tags: ['finance'] });
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    const w = createWorkItem(db, 'summarize', [fin]);
    setReadLimits(db, chat.id, JSON.stringify([{ field: 'tag', value: 'finance' }]));
    const limited = getPrincipal(db, chat.id)!;
    expect(nextWork(db, pb, 5, { principal: limited })).toMatchObject({ items: [], remaining_after_batch: 0 });
    expect(submitResult(db, pb, getPrincipal(db, other.id)!, { work_id: w, playbook_version: pb.version, model: 'm', title: 'Finance', summary_md: `Notes. [${fin}]` }).status).toBe('accepted');
    const again = submitResult(db, pb, limited, { work_id: w, playbook_version: pb.version, model: 'm', title: 'Finance', summary_md: `Notes. [${fin}]` });
    expect(again.status).toBe('rejected');
    expect(JSON.stringify(again)).not.toMatch(/rec_/);
  });

  it('migration 56 blocks everything built on a source that lost a citation of a removed record', () => {
    const { db } = makeDeps();
    const hidden = insertRecord(db, { kind: 'source', type: 'note', title: 'Salary', source: 'manual', bodyMd: 'Private.', originKind: 'owner', reviewState: 'confirmed' });
    const a = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'a', type: 'note', title: 'A', bodyMd: `Bands in [${hidden}].` }).recordId;
    ingestSourceItem(db, { source: 'claude-code', sourceRef: 'a', type: 'note', title: 'A', bodyMd: 'Bands moved.' });
    db.prepare("DELETE FROM edges WHERE src_id = ? AND rel = 'cites'").run(a); // as before citations were add-only
    const b = insertRecord(db, { kind: 'source', type: 'note', title: 'B', source: 'manual', bodyMd: `From [${a}].`, originKind: 'owner', reviewState: 'confirmed' });
    addEdge(db, b, a, 'cites', { origin: 'system' });
    const d = insertRecord(db, { kind: 'derived', type: 'summary', title: 'D', source: 'chatgpt', bodyMd: `x [${b}]`, originKind: 'ai', reviewState: 'confirmed' });
    addEdge(db, d, b, 'derived_from', { origin: 'system' });
    db.prepare('DELETE FROM records WHERE id = ?').run(hidden);
    MIGRATIONS.find((m) => m.version === 56)!.run!(db);
    const blocked = (id: string) => (db.prepare('SELECT lineage_blocked AS b FROM records WHERE id = ?').get(id) as { b: number }).b;
    expect([blocked(a), blocked(b), blocked(d)]).toEqual([0, 1, 1]);
  });
});

describe('round 70', () => {
  it('each decoding level is redacted before the next changes token boundaries', async () => {
    const { redactSecrets, findSecrets } = await import('../src/secrets.js');
    const { decodeEntities } = await import('../src/html-entities.js');
    const text = `x ghp&lowbar;${'a1'.repeat(18)}&amp;#97; y`;
    const out = redactSecrets(text);
    expect(out.count).toBeGreaterThan(0);
    expect(out.text).not.toContain('a1a1a1a1');
    expect(findSecrets(out.text)).toEqual([]);
    expect(findSecrets(decodeEntities(out.text))).toEqual([]);
  });

  it('calendar settings never lift an owner-only tag the owner set', async () => {
    const { db } = makeDeps();
    const { saveCalendar } = await import('../src/google/calendar.js');
    saveCalendar(db, { calendar_id: 'c@example.test', name: 'C', project: null, collect: true, bots: true });
    const rec = ingestSourceItem(db, { source: 'gcal', sourceRef: 'c@example.test/e1', type: 'event', title: 'Private event', bodyMd: 'x', tags: ['calendar'] }).recordId;
    db.prepare("INSERT INTO calendar_events (event_key, calendar_id, record_id, start_at, all_day, status, updated_at) VALUES ('c@example.test/e1', 'c@example.test', ?, '2026-10-25', 1, 'confirmed', 'x')").run(rec);
    db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'owner-only', 'owner', 'x')").run(rec);
    saveCalendar(db, { calendar_id: 'c@example.test', name: 'C', project: null, collect: false, bots: true });
    saveCalendar(db, { calendar_id: 'c@example.test', name: 'C', project: null, collect: true, bots: false });
    saveCalendar(db, { calendar_id: 'c@example.test', name: 'C', project: null, collect: true, bots: true });
    expect(getTags(db, rec).map((t) => t.tag)).toContain('owner-only');
  });

  it('an import total counts only what the connection may read', () => {
    const { db } = makeDeps();
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const codex = createPrincipal(db, { kind: 'assistant', name: 'Codex' });
    const workId = startImportFn(db, { project: null, guidance: null });
    importMemoriesFn(db, getPrincipal(db, codex.id)!, { work_id: workId, entries: [{ title: 'Budget', content_md: 'Budget is 40k.', tags: ['finance'] }] });
    setReadLimits(db, chat.id, JSON.stringify([{ field: 'tag', value: 'finance' }]));
    // A limited connection takes no import at all (QC191), so learns no total either.
    const out = importMemoriesFn(db, getPrincipal(db, chat.id)!, { work_id: workId, entries: [] });
    expect(out).toMatchObject({ status: 'refused' });
    expect(out).not.toHaveProperty('total_saved');
  });
});

describe('round 71', () => {
  it('Markdown backslash escapes cannot hide a credential', async () => {
    const { redactSecrets, findSecrets } = await import('../src/secrets.js');
    for (const text of [`ghp\\_${'a1'.repeat(18)}`, `sk\\-proj\\-${'a1'.repeat(24)}`, `a JSON \\"x\\" and ghp\\_${'b2'.repeat(18)}`]) {
      expect(findSecrets(text).length, text).toBeGreaterThan(0);
      const out = redactSecrets(text);
      expect(out.count, text).toBeGreaterThan(0);
      expect(out.text, text).not.toMatch(/a1a1a1a1|b2b2b2b2/);
      expect(redactSecrets(out.text).count).toBe(0);
    }
    expect(redactSecrets('C:\\Users\\tom and \\"quoted\\"').count).toBe(0);
  });

  it('merging keeps every name a record used for the person', () => {
    const { db } = makeDeps();
    const wren = bot(db, 'Wren');
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Note', source: 'manual', bodyMd: 'Robert Smith, called Bob.', originKind: 'owner', reviewState: 'confirmed' });
    const res = insertRecord(db, { kind: 'derived', type: 'commitments', title: 'Read', source: 'chatgpt', bodyMd: `x [${src}]`, originKind: 'ai', reviewState: 'confirmed' });
    addEdge(db, res, src, 'derived_from', { origin: 'system' });
    afterPeople(db, src, res, [
      { kind: 'person', name: 'Robert Smith', role: 'Engineer', quote: 'Robert Smith' },
      { kind: 'person', name: 'Bob', organization: 'Acme', quote: 'called Bob' },
    ]);
    const all = listEntities(db, {}, 'owner');
    const robert = all.find((e) => e.name === 'Robert Smith')!;
    const bob = all.find((e) => e.name === 'Bob')!;
    expect(mergeEntities(db, bob.id, robert.id)).toBe(true);
    expect(listEntities(db, { q: 'Bob' }, wren).map((e) => e.id)).toEqual([robert.id]);
    const d = entityDetail(db, robert.id, wren)!;
    expect(d.aliases).toContain('Bob');
    expect(d.mentions[0]).toMatchObject({ role: 'Engineer', organization: 'Acme' });
  });
});

describe('round 72', () => {
  it('Markdown markup inside a token cannot hide it, from the text or the search index', async () => {
    const { redactSecrets, findSecrets } = await import('../src/secrets.js');
    const { toIndexText } = await import('../src/search/index-text.js');
    const split = `token ghp_${'a1'.repeat(8)}**${'b2'.repeat(4)}**${'c3'.repeat(6)} end`;
    expect(findSecrets(split).length).toBeGreaterThan(0);
    const out = redactSecrets(split);
    expect(out.count).toBeGreaterThan(0);
    expect(out.text).toMatch(/^token \[REDACTED:github-token\] end$/);
    expect(findSecrets(toIndexText('t', out.text).body)).toEqual([]);
    expect(redactSecrets('**Bold** and *it* and `code` and [a link](https://x.test) and ~~gone~~').count).toBe(0);
    expect(redactSecrets(`**password** = ${'Abc123xyz'.repeat(2)}`).text).not.toContain('Abc123xyz');
  });

  it('the search index never holds a credential its record only splits', () => {
    const { db } = makeDeps();
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Note', source: 'manual', bodyMd: 'plain', originKind: 'owner' });
    db.prepare('UPDATE records SET body_md = ? WHERE id = ?').run(`key ghp_${'a1'.repeat(8)}_${'b2'.repeat(4)}_${'c3'.repeat(6)}`, id);
    db.prepare('UPDATE records SET body_md = ? WHERE id = ?').run(`key [ghp_${'a1'.repeat(8)}](https://x.test)${'b2'.repeat(4)}${'c3'.repeat(6)}`, id);
    indexRecord(db, id);
    const fts = db.prepare('SELECT body FROM search_fts WHERE rowid = (SELECT doc_no FROM search_docs WHERE record_id = ?)').get(id) as { body: string };
    expect(fts.body).not.toMatch(/a1a1a1a1/);
  });

  it('merging keeps names inferred from legacy mentions without a stored name', () => {
    const { db } = makeDeps();
    const wren = bot(db, 'Wren');
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Note', source: 'manual', bodyMd: 'Robert Smith, called Bob.', originKind: 'owner', reviewState: 'confirmed' });
    const res = insertRecord(db, { kind: 'derived', type: 'commitments', title: 'Read', source: 'chatgpt', bodyMd: `x [${src}]`, originKind: 'ai', reviewState: 'confirmed' });
    addEdge(db, res, src, 'derived_from', { origin: 'system' });
    afterPeople(db, src, res, [
      { kind: 'person', name: 'Robert Smith', quote: 'Robert Smith' },
      { kind: 'person', name: 'Bob', quote: 'called Bob' },
    ]);
    db.prepare('UPDATE entity_mentions SET name = NULL').run(); // as before mentions kept their names
    db.exec('DELETE FROM entity_mention_names');
    const all = listEntities(db, {}, 'owner');
    const robert = all.find((e) => e.name === 'Robert Smith')!;
    const bob = all.find((e) => e.name === 'Bob')!;
    mergeEntities(db, bob.id, robert.id);
    expect(listEntities(db, { q: 'Bob' }, wren).map((e) => e.id)).toEqual([robert.id]);
  });
});

describe('round 73', () => {
  it('encoding and markup together, and reference links, cannot hide a token', async () => {
    const { redactSecrets, findSecrets } = await import('../src/secrets.js');
    for (const text of [`ghp&#95;${'A'.repeat(18)}**${'B'.repeat(18)}**`, `ghp_[${'A'.repeat(18)}][x]${'B'.repeat(18)}\n\n[x]: /safe`]) {
      expect(findSecrets(text).length, text).toBeGreaterThan(0);
      const out = redactSecrets(text);
      expect(out.count, text).toBeGreaterThan(0);
      expect(out.text, text).not.toMatch(/AAAAAAAA/);
      expect(findSecrets(out.text), text).toEqual([]);
    }
  });

  it('malformed markup is scanned in linear time', async () => {
    const { redactSecrets } = await import('../src/secrets.js');
    const t0 = Date.now();
    redactSecrets(`[${'](' .repeat(500_000)}`);
    redactSecrets(`[REDACTED:${'x'.repeat(1_000_000)}`);
    redactSecrets(`${'][' .repeat(500_000)}`);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('a meaning-only search passage never shows a credential its markup joins', async () => {
    const { db } = makeDeps();
    const { searchRecords } = await import('../src/search/search.js');
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Note', source: 'manual', bodyMd: 'plain words about deployment keys', originKind: 'owner' });
    db.prepare('UPDATE records SET body_md = ? WHERE id = ?').run(`deployment keys ghp_[${'A'.repeat(18)}][x]${'B'.repeat(18)}\n\n[x]: /safe`, id);
    const res = searchRecords(db, { q: 'zzzz', semantic: [{ record_id: id, sim: 0.9, start: 0, end: 200 }] as never, limit: 5 });
    expect(JSON.stringify(res)).not.toMatch(/AAAAAAAA/);
  });
});

describe('round 74', () => {
  it('long link targets, deep JSON escaping and a split after a matching prefix cannot hide a credential', async () => {
    const { redactSecrets, findSecrets } = await import('../src/secrets.js');
    let json = JSON.stringify({ password: 'hunter2' });
    for (let i = 0; i < 4; i++) json = JSON.stringify(json);
    for (const text of [`ghp_[${'A'.repeat(18)}](https://example.test/${'x'.repeat(2050)})${'B'.repeat(18)}`, json, `sk-${'A'.repeat(24)}**${'B'.repeat(24)}**`]) {
      expect(findSecrets(text).length, text.slice(0, 60)).toBeGreaterThan(0);
      const out = redactSecrets(text);
      expect(out.text, text.slice(0, 60)).not.toMatch(/AAAAAAAAAA|BBBBBBBBBB|hunter2/);
      expect(redactSecrets(out.text).count).toBe(0);
    }
  });

  it('commitment counts leave out items whose reading was rejected', () => {
    const { db } = makeDeps();
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Send it.', originKind: 'owner', reviewState: 'confirmed' });
    const result = insertRecord(db, { kind: 'derived', type: 'commitments', title: 'Read', source: 'chatgpt', bodyMd: `x [${src}]`, originKind: 'ai', reviewState: 'confirmed' });
    db.prepare("INSERT INTO commitments (id, kind, text, quote, source_record_id, result_record_id, due_date, status, owner_set, fingerprint, created_at, updated_at) VALUES ('cmt_r', 'commitment', 'Send it', 'Send it', ?, ?, '2020-01-01', 'open', 0, 'f', 'x', 'x')").run(src, result);
    expect(commitmentCounts(db)).toMatchObject({ open: 1, overdue: 1 });
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(result);
    expect(commitmentCounts(db)).toMatchObject({ open: 0, overdue: 0 });
    expect(listCommitments(db, { status: 'open' }, 'owner')).toHaveLength(0);
  });
});

describe('round 75', () => {
  it('link destinations with balanced parentheses, <…> and titles, and inline HTML, cannot hide a token', async () => {
    const { redactSecrets, findSecrets } = await import('../src/secrets.js');
    const A = 'A'.repeat(18);
    const B = 'B'.repeat(18);
    for (const text of [
      `ghp_[${A}](https://example.test/a(b)c)${B}`,
      `ghp_[${A}](<https://example.test/a)b> "t(x)")${B}`,
      `ghp_[${A}](https://example.test/ "a title (with) parens")${B}`,
      `ghp_${A}<!-- note -->${B}`,
      `ghp_${A}<span class="x">${B}</span>`,
    ]) {
      expect(findSecrets(text).length, text).toBeGreaterThan(0);
      const out = redactSecrets(text);
      expect(out.text, text).not.toMatch(/AAAAAAAAAA|BBBBBBBBBB/);
      expect(redactSecrets(out.text).count).toBe(0);
    }
    expect(redactSecrets('a <b>bold</b> word, x < y > z, and [a](http://x.test/(y)) link').count).toBe(0);
  });

  it('a fully \\u-escaped password key is found at the deepest supported escaping', async () => {
    const { redactSecrets, findSecrets } = await import('../src/secrets.js');
    const key = [...'password'].map((ch) => `\\u00${ch.charCodeAt(0).toString(16)}`).join('');
    let json = `{"${key}":"hunter2"}`;
    for (let i = 0; i < 6; i++) json = JSON.stringify(json);
    expect(findSecrets(json).length).toBeGreaterThan(0);
    expect(redactSecrets(json).text).not.toContain('hunter2');
  });

  it('malformed links and HTML stay linear', async () => {
    const { redactSecrets } = await import('../src/secrets.js');
    const t0 = Date.now();
    redactSecrets(`[x](${'('.repeat(300_000)}`);
    redactSecrets(`${'<!--'.repeat(200_000)}`);
    redactSecrets(`${'<a '.repeat(200_000)}`);
    redactSecrets(`${'](<'.repeat(200_000)}`);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});

describe('round 76', () => {
  it('escaped quotes in link titles and quoted HTML attributes cannot hide a token', async () => {
    const { redactSecrets, findSecrets } = await import('../src/secrets.js');
    const A = 'A'.repeat(18);
    const B = 'B'.repeat(18);
    for (const text of [
      `ghp_[${A}](https://example.test/ "a\\" ) title")${B}`,
      `ghp_[${A}](https://example.test/ 'a\\' ) title')${B}`,
      `ghp_${A}<span title=">">${B}</span>`,
      `ghp_${A}<span title='<x>' data-a="1">${B}</span>`,
    ]) {
      expect(findSecrets(text).length, text).toBeGreaterThan(0);
      const out = redactSecrets(text);
      expect(out.text, text).not.toMatch(/AAAAAAAAAA|BBBBBBBBBB/);
    }
    const t0 = Date.now();
    redactSecrets(`${'<a x="'.repeat(150_000)}`);
    redactSecrets(`${'<a b '.repeat(150_000)}`);
    redactSecrets(`[x](u "${'\\"'.repeat(300_000)}`);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('a Google folder or calendar ID holding a credential is refused', async () => {
    const { db } = makeDeps();
    const { saveFolder } = await import('../src/google/drive.js');
    const { saveCalendar } = await import('../src/google/calendar.js');
    const token = `ghp_${'a1'.repeat(18)}`;
    expect(() => saveFolder(db, { folder_id: token, name: 'x', project: null, collect: true })).toThrow(/not a Drive folder ID/);
    expect(() => saveCalendar(db, { calendar_id: token, name: 'x', project: null, collect: true, bots: false })).toThrow(/not a calendar ID/);
  });
});

describe('round 77', () => {
  it('long tags, many attributes and padded link destinations cannot hide a token', async () => {
    const { redactSecrets, findSecrets } = await import('../src/secrets.js');
    const A = 'A'.repeat(18);
    const B = 'B'.repeat(18);
    for (const text of [
      `ghp_${A}<span title="${'x'.repeat(16_384)}">${B}</span>`,
      `ghp_${A}<span ${Array.from({ length: 300 }, (_, i) => `a${i}`).join(' ')}>${B}</span>`,
      `ghp_[${A}]( https://example.test/a(b)c)${B}`,
      `ghp_[${A}](  <https://example.test/a)b>)${B}`,
    ]) {
      expect(findSecrets(text).length, text.slice(0, 80)).toBeGreaterThan(0);
      expect(redactSecrets(text).text, text.slice(0, 80)).not.toMatch(/AAAAAAAAAA|BBBBBBBBBB/);
    }
  });

  it('quoted attribute values never end a tag in the HTML converter', async () => {
    const { htmlToMarkdown } = await import('../src/uploads/extract.js');
    const out = htmlToMarkdown('<p>Before <span title="> <script>">Important text</span> after</p>').body;
    expect(out).toContain('Important text');
    expect(out).toContain('after');
    const t0 = Date.now();
    htmlToMarkdown(`${"<a x='".repeat(100_000)}`);
    htmlToMarkdown(`${'<a x="1" '.repeat(100_000)}`);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});

describe('round 78', () => {
  it('CRLF padding and long destinations before a title cannot hide a token', async () => {
    const { redactSecrets, findSecrets } = await import('../src/secrets.js');
    const A = 'A'.repeat(18);
    const B = 'B'.repeat(18);
    for (const text of [
      `ghp_[${A}](\r\nhttps://example.test/a(b)c)${B}`,
      `ghp_[${A}](\rhttps://example.test/a(b)c)${B}`,
      `ghp_[${A}](https://example.test/${'x'.repeat(70)} "hello)world")${B}`,
      `ghp_[${A}](https://example.test/x${' '.repeat(100)}"hello)world")${B}`,
    ]) {
      expect(findSecrets(text).length, JSON.stringify(text.slice(0, 50))).toBeGreaterThan(0);
      expect(redactSecrets(text).text).not.toMatch(/AAAAAAAAAA|BBBBBBBBBB/);
    }
  });

  it('a form feed before an attribute quote does not end the tag in the HTML converter', async () => {
    const { htmlToMarkdown } = await import('../src/uploads/extract.js');
    const out = htmlToMarkdown('<p>Before <span title=\f"> <script>">Important text</span> after</p>').body;
    expect(out).toContain('Important text');
    expect(out).toContain('after');
  });
});

describe('round 79', () => {
  it('an escaped > in an angle-bracket destination cannot hide a token', async () => {
    const { redactSecrets, findSecrets } = await import('../src/secrets.js');
    const text = `ghp_[${'A'.repeat(18)}](<https://example.test/a\\>)b>)${'B'.repeat(18)}`;
    expect(findSecrets(text).length).toBeGreaterThan(0);
    expect(redactSecrets(text).text).not.toMatch(/AAAAAAAAAA|BBBBBBBBBB/);
  });

  it('a disabled or removed connection reads nothing, a dot named through it neither', async () => {
    const { db } = makeDeps();
    const { readFilter } = await import('../src/agents.js');
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan.', originKind: 'owner', reviewState: 'confirmed' });
    const count = (p: Parameters<typeof readFilter>[0]) => {
      const f = readFilter(p);
      return (db.prepare(`SELECT COUNT(*) AS n FROM records r WHERE r.id = ? AND ${f.sql}`).get(rec, ...f.args) as { n: number }).n;
    };
    expect(count(getPrincipal(db, chat.id)!)).toBe(1);
    const juno = bot(db, 'Juno');
    db.prepare("UPDATE principals SET status = 'disabled' WHERE id = ?").run(chat.id);
    expect(count(getPrincipal(db, chat.id)!)).toBe(0);
    expect(count({ ...juno, ceiling: getPrincipal(db, chat.id)! })).toBe(0);
  });

  it('literal markup in a textarea or title never swallows the document', async () => {
    const { htmlToMarkdown } = await import('../src/uploads/extract.js');
    const out = htmlToMarkdown('<title>A <script> title</title><p>Before</p><textarea>Example: <script>Important text</textarea><p>After: required instructions</p>');
    expect(out.title).toContain('A <script> title');
    expect(out.body).toContain('Important text');
    expect(out.body).toContain('After: required instructions');
    const t0 = Date.now();
    htmlToMarkdown('<textarea>x'.repeat(100_000));
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});

describe('round 80', () => {
  it('a connection disabled after authenticating gets no work and cannot submit', () => {
    const { db } = makeDeps();
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan notes.', originKind: 'owner', reviewState: 'confirmed' });
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    const w = createWorkItem(db, 'summarize', [rec]);
    const authed = getPrincipal(db, chat.id)!; // as the request saw it
    db.prepare("UPDATE principals SET status = 'disabled' WHERE id = ?").run(chat.id);
    expect(nextWork(db, pb, 5, { principal: authed })).toMatchObject({ items: [], remaining_after_batch: 0 });
    expect(submitResult(db, pb, authed, { work_id: w, playbook_version: pb.version, model: 'm', title: 't', summary_md: `x [${rec}]` }).status).toBe('rejected');
  });

  it('failed links sharing a long whitespace run stay linear', async () => {
    const { redactSecrets } = await import('../src/secrets.js');
    const n = 12_499;
    const t0 = Date.now();
    redactSecrets(`[${'](x'.repeat(n)}${' '.repeat(n)}end`);
    redactSecrets(`[${'](x'.repeat(100_000)}${' '.repeat(100_000)}end`);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('an end tag must be the exact name', async () => {
    const { htmlToMarkdown } = await import('../src/uploads/extract.js');
    const out = htmlToMarkdown('<textarea>Example: </textarea-example><script>literal example</textarea><p>Required instructions</p><title>T </title-x> t</title>').body;
    expect(out).toContain('literal example');
    expect(out).toContain('Required instructions');
  });
});

describe('round 81', () => {
  it('saves and imports use the connection as it is now', () => {
    const { db } = makeDeps();
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const authed = getPrincipal(db, chat.id)!;
    const workId = startImportFn(db, { project: null, guidance: null });
    db.prepare("UPDATE principals SET status = 'disabled' WHERE id = ?").run(chat.id);
    expect(saveMemory(db, authed, { title: 'A note', content_md: 'Some content to remember.' })).toMatchObject({ status: 'rejected' });
    expect(importMemoriesFn(db, authed, { work_id: workId, entries: [{ title: 'Budget', content_md: 'Budget is 40k.' }] })).toMatchObject({ status: 'refused' });
    expect(db.prepare("SELECT COUNT(*) AS n FROM records WHERE source IN ('chatgpt-memory', 'chatgpt')").get()).toEqual({ n: 0 });
  });

  it('RCDATA end tags may carry whitespace, and longer names are not end tags', async () => {
    const { htmlToMarkdown } = await import('../src/uploads/extract.js');
    const a = htmlToMarkdown('<title>T</title ><p>Body text</p>');
    expect(a.title).toBe('T');
    expect(a.body).toContain('Body text');
    const b = htmlToMarkdown('<textarea>x </textareas> y</textarea\n><p>After</p>').body;
    expect(b).toContain('</textareas> y');
    expect(b).toContain('After');
  });
});

describe('round 82', () => {
  it('curl user:password arguments are redacted on curl lines only', async () => {
    const { redactSecrets, findSecrets } = await import('../src/secrets.js');
    for (const text of [
      "curl --user 'owner:CobaltBridge73' https://example.invalid/private",
      'curl -u owner:CobaltBridge73 https://example.invalid/private',
      'curl -sSu"owner:CobaltBridge73" https://example.invalid/private',
      'curl --proxy-user=owner:CobaltBridge73 -x proxy https://x.test',
      '{"command":"curl -U \\"owner:CobaltBridge73\\" https://x.test"}',
    ]) {
      expect(findSecrets(text).length, text).toBeGreaterThan(0);
      const out = redactSecrets(text);
      expect(out.text, text).not.toContain('CobaltBridge73');
      expect(out.text, text).toContain('owner:');
      expect(redactSecrets(out.text).count, text).toBe(0);
    }
    for (const text of ['docker run -u 1000:1000 image', 'curl -u owner https://x.test', 'curl -u "$USER:$PASS" https://x.test', 'sudo -u admin:x ls']) {
      expect(redactSecrets(text).count, text).toBe(0);
    }
  });

  it('a disabled connection is told no watched questions', async () => {
    const { db } = makeDeps();
    const { createWatch, listWatches } = await import('../src/watches.js');
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    createWatch(db, { question: 'Anything on the Acme renewal?' });
    expect(listWatches(db, getPrincipal(db, chat.id)!)).toHaveLength(1);
    db.prepare("UPDATE principals SET status = 'disabled' WHERE id = ?").run(chat.id);
    expect(listWatches(db, getPrincipal(db, chat.id)!)).toEqual([]);
  });

  it('a < inside script or style never swallows the document', async () => {
    const { htmlToMarkdown } = await import('../src/uploads/extract.js');
    const out = htmlToMarkdown('<p>Intro</p><script>if (a < b) console.log(a);</script><style>a<b{}</style><p>Important content</p>').body;
    expect(out).toContain('Important content');
    expect(out).not.toContain('console.log');
  });
});

describe('round 83', () => {
  it('curl passwords on continued lines are redacted, in linear time', async () => {
    const { redactSecrets } = await import('../src/secrets.js');
    for (const text of ['curl \\\n  -u owner:CobaltBridge73 https://example.invalid', 'curl.exe `\r\n    -u owner:CobaltBridge73 https://example.invalid', 'curl ^\n -u owner:CobaltBridge73 x']) {
      expect(redactSecrets(text).text, JSON.stringify(text)).not.toContain('CobaltBridge73');
    }
    expect(redactSecrets('curl x\n-u owner:keepme1 docker').text).toContain('keepme1'); // a new line without curl
    const t0 = Date.now();
    redactSecrets(`curl ${' -u owner'.repeat(150_000)}`);
    expect(Date.now() - t0).toBeLessThan(3000);
  });
});

describe('round 84', () => {
  it('a long backslash run after a curl password stays linear', async () => {
    const { redactSecrets } = await import('../src/secrets.js');
    const t0 = Date.now();
    redactSecrets(`curl -u owner:${'\\'.repeat(40_000)}x`);
    redactSecrets(`curl -u 'owner:${'\\'.repeat(40_000)}'`);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(redactSecrets("curl -u 'owner:pa\\'ss'").text).not.toContain("ss'");
  });

  it('a collected transcript holding a fetched record (its bare id) is as restricted as that record', () => {
    const { db } = makeDeps();
    const wren = bot(db, 'Wren');
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Salary', source: 'manual', bodyMd: 'Pay band 4.', originKind: 'owner', reviewState: 'confirmed', tags: ['sensitive'] });
    const session = ingestSourceItem(db, { source: 'codex', sourceRef: 's1', type: 'conversation', title: 'Session', bodyMd: `> Result: {"id":"${secret}","text":"Pay band 4."}` }).recordId;
    db.prepare("UPDATE records SET review_state = 'confirmed'").run();
    expect(readable(db, wren, session)).toBe(false);
    MIGRATIONS.find((m) => m.version === 59)!.run!(db); // idempotent backfill
    expect(db.prepare("SELECT COUNT(*) AS n FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'").get(session, secret)).toEqual({ n: 1 });
  });
});

describe('round 85', () => {
  it('a saved memory holding a fetched record by its bare id depends on it, and only a reader of it may save it', () => {
    const { db } = makeDeps();
    const wren = bot(db, 'Wren');
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Salary', source: 'manual', bodyMd: 'Pay band 4.', originKind: 'owner', reviewState: 'confirmed', tags: ['sensitive'] });
    const out = saveMemory(db, getPrincipal(db, chat.id)!, { title: 'Pasted fetch', content_md: `{"id":"${secret}","text":"Pay band 4."}` });
    expect(out.status).toBe('saved');
    const id = (out as { record_id: string }).record_id;
    db.prepare("UPDATE records SET review_state = 'confirmed'").run();
    expect(readable(db, wren, id)).toBe(false);
    expect(saveMemory(db, wren, { title: 'Pasted fetch', content_md: `Saw ${secret} somewhere, pay band 4.` })).toMatchObject({ status: 'rejected' });
  });

  it('an imported ChatGPT conversation keeps the records its shortened parts named', async () => {
    const { renderConversation } = await import('../src/uploads/chatgpt-export.js');
    const id = 'rec_0123456789abcdefghjkmnpqrs';
    const big = `${'x'.repeat(5000)} {"id":"${id}"}`;
    const conv = { id: 'c1', title: 'T', create_time: 1, update_time: 2, current_node: 'n2', mapping: {
      n1: { id: 'n1', parent: null, children: ['n2'], message: { author: { role: 'user' }, content: { content_type: 'text', parts: ['hi'] }, create_time: 1 } },
      n2: { id: 'n2', parent: 'n1', children: [], message: { author: { role: 'tool', name: 'tensorbank' }, content: { content_type: 'text', parts: [big] }, create_time: 2 } },
    } };
    const out = renderConversation(conv as never)!;
    expect(out.body).toContain(`[${id}]`);
  });

  it('mixed-case Windows curl commands lose their password', async () => {
    const { redactSecrets } = await import('../src/secrets.js');
    for (const text of ['CURL.EXE -u owner:CobaltBridge73 https://x.test', 'Curl.exe --user owner:CobaltBridge73 https://x.test']) {
      expect(redactSecrets(text).text, text).not.toContain('CobaltBridge73');
    }
  });

  it('citations are taken from stored originals once', () => {
    const d = makeDeps();
    d.config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-orig-'));
    const { db, config } = d;
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Salary', source: 'manual', bodyMd: 'x', originKind: 'owner' });
    const art = storeArtifact(db, config.artifactsDir, Buffer.from(`{"tool":"fetch","id":"${secret}"}\n`), { mime: 'application/x-ndjson' });
    const s = ingestSourceItem(db, { source: 'codex', sourceRef: 'o1', type: 'conversation', title: 'S', bodyMd: 'cut short', originalSha256: art.sha256 }).recordId;
    expect(citeFromOriginals(db, config.artifactsDir)).toBe(1);
    expect(citeFromOriginals(db, config.artifactsDir)).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'").get(s, secret)).toEqual({ n: 1 });
  });
});

describe('round 86', () => {
  it('curl --oauth2-bearer tokens are redacted in every form', async () => {
    const { redactSecrets, findSecrets } = await import('../src/secrets.js');
    for (const text of ['curl --oauth2-bearer CobaltBridge73opaque --url https://x.test', 'curl --oauth2-bearer="CobaltBridge73opaque" https://x.test', "curl --oauth2-bearer \\\n  'CobaltBridge73opaque' https://x.test"]) {
      expect(findSecrets(text).length, text).toBeGreaterThan(0);
      expect(redactSecrets(text).text, text).not.toContain('CobaltBridge73');
    }
    expect(redactSecrets('curl --oauth2-bearer "$TOKEN" https://x.test').count).toBe(0);
  });

  it("a person's note or a commitment naming a record by its bare id is bounded by it", () => {
    const { db } = makeDeps();
    const wren = bot(db, 'Wren');
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Salary', source: 'manual', bodyMd: 'Private.', originKind: 'owner', reviewState: 'confirmed', tags: ['sensitive'] });
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Ana Ruiz leads.', originKind: 'owner', reviewState: 'confirmed' });
    const res = insertRecord(db, { kind: 'derived', type: 'commitments', title: 'Read', source: 'chatgpt', bodyMd: `x [${src}]`, originKind: 'ai', reviewState: 'confirmed' });
    addEdge(db, res, src, 'derived_from', { origin: 'system' });
    afterPeople(db, src, res, [{ kind: 'person', name: 'Ana Ruiz', quote: 'Ana Ruiz' }]);
    const ana = listEntities(db, {}, 'owner')[0]!;
    updateEntity(db, ana.id, { note: `Pay band: {"id":"${secret}","text":"band 4"}` });
    expect(entityDetail(db, ana.id, wren)!.note).toBeNull();
  });

  it('originals of earlier versions are read for the records they name', () => {
    const d = makeDeps();
    d.config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-orig2-'));
    const { db, config } = d;
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Salary', source: 'manual', bodyMd: 'x', originKind: 'owner' });
    const v1 = storeArtifact(db, config.artifactsDir, Buffer.from(`{"id":"${secret}"}\n`), { mime: 'application/x-ndjson' });
    const v2 = storeArtifact(db, config.artifactsDir, Buffer.from('{"nothing":1}\n'), { mime: 'application/x-ndjson' });
    const s = ingestSourceItem(db, { source: 'codex', sourceRef: 'o2', type: 'conversation', title: 'S', bodyMd: 'version one', originalSha256: v1.sha256 }).recordId;
    ingestSourceItem(db, { source: 'codex', sourceRef: 'o2', type: 'conversation', title: 'S', bodyMd: 'version two', originalSha256: v2.sha256 });
    db.exec('DELETE FROM original_citation_scans');
    db.prepare("DELETE FROM edges WHERE rel = 'cites'").run();
    citeFromOriginals(db, config.artifactsDir);
    expect(db.prepare("SELECT COUNT(*) AS n FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'").get(s, secret)).toEqual({ n: 1 });
  });
});