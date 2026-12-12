import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { DIGEST_LIMITS, scheduleBriefs, scheduleDigests } from '../src/digests.js';
import { entityDetail, forgetRecordMentions, listEntities, updateEntity } from '../src/people.js';
import { buildContextPack } from '../src/context.js';
import { scheduleBriefings } from '../src/briefings.js';
import { checkWatches, createWatch, listWatches, markWatchSeen, removeWatch, WATCH_LIMITS } from '../src/watches.js';
import { redactStored } from '../src/maintenance.js';
import { applyRetention, createRule } from '../src/retention.js';
import { ID_PATTERN, newId } from '../src/util.js';
import { readable, saveMemory } from '../src/memory.js';
import { COMMIT_TASK, commitmentCounts, listCommitments, scheduleCommitments, updateCommitment } from '../src/commitments.js';
import { backfillEscapedNoteCites, backfillEscapedReferences, MIGRATIONS, trustFingerprints, upgradeFingerprints } from '../src/db/migrations.js';
import { importMemories, startImport } from '../src/imports.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy, setReadLimits } from '../src/principals.js';
import { presetPolicy } from '../src/agents.js';
import { queueIndex, readableIndex, saveProfile } from '../src/botindex.js';
import { addEdge, citeFromOriginalText, clearOverflow, getTags, ingestSourceItem, insertRecord, markLineageIncomplete, ownerEditRecord, setReviewState, syncCitations } from '../src/records.js';
import { storeArtifact } from '../src/artifacts.js';
import { commitmentStateHash, createWorkItem, nextWork, submitResult } from '../src/work.js';
import { ingestUpload } from '../src/uploads/index.js';
import { ingestBatch } from '../src/ingest.js';
import { guarded } from '../src/periodic.js';
import { callsUncitedTool, recordIdsIn } from '../src/textrefs.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const BODY =
  'Planning call. Ana said: "I will send the signed contract to Acme by Friday." Bob said: "I will send the signed contract to Globex on Monday." ' +
  'Ana Ruiz leads procurement. Nothing else was agreed and no further meeting was set, so the rest of the notes are background only.';

function setup() {
  const { db } = makeDeps();
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const pb = loadPlaybook(PLAYBOOKS_DIR, COMMIT_TASK);
  const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Planning call', source: 'manual', bodyMd: BODY, originKind: 'owner', reviewState: 'confirmed' });
  const work = () => {
    scheduleCommitments(db);
    return (db.prepare("SELECT id FROM work_items WHERE task = ? AND status = 'pending'").get(COMMIT_TASK) as { id: string }).id;
  };
  const submit = (workId: string, extra: Record<string, unknown>) =>
    submitResult(db, pb, chatgpt, { work_id: workId, playbook_version: pb.version, model: 'm', title: 'Commitments: planning', summary_md: `Found these. [${src}]`, ...extra });
  return { db, src, work, submit };
}

const ANA = { kind: 'commitment', text: 'Send the signed contract', who: 'Ana', due_date: '2026-10-30', quote: 'I will send the signed contract to Acme by Friday.' };
const BOB = { kind: 'commitment', text: 'Send the signed contract', who: 'Bob', due_date: '2026-11-02', quote: 'I will send the signed contract to Globex on Monday.' };
const PEOPLE = [{ kind: 'person', name: 'Ana Ruiz', role: 'Leads procurement', quote: 'Ana Ruiz leads procurement.' }];

describe('QC157', () => {
  it('a commitments result without a people list is refused and changes nothing', () => {
    const { db, src, work, submit } = setup();
    expect(submit(work(), { items: [ANA], people: PEOPLE }).status).toBe('accepted');
    ownerEditRecord(db, src, { bodyMd: `${BODY} Updated.`, note: 'edit' }); // a new reading is due
    const w = work();
    const r = submit(w, { items: [ANA] });
    expect(r).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/people is required for this task.*refresh the TensorBank connector/)] });
    expect(db.prepare('SELECT COUNT(*) AS n FROM entity_mentions WHERE record_id = ?').get(src)).toEqual({ n: 1 });
    expect(db.prepare('SELECT status FROM work_items WHERE id = ?').get(w)).toEqual({ status: 'pending' });
    expect(submit(w, { items: [ANA], people: [] }).status).toBe('accepted'); // an explicit empty list is a reading
  });

  it('the same action owed by two people is two commitments; a reread keeps each, done or not', () => {
    const { db, src, work, submit } = setup();
    expect(submit(work(), { items: [ANA, BOB, { ...ANA }], people: [] }).status).toBe('accepted');
    const rows = () => db.prepare('SELECT who, due_date, status FROM commitments WHERE source_record_id = ? ORDER BY who').all(src);
    expect(rows()).toEqual([
      { who: 'Ana', due_date: '2026-10-30', status: 'open' },
      { who: 'Bob', due_date: '2026-11-02', status: 'open' },
    ]);
    db.prepare("UPDATE commitments SET status = 'done', owner_set = 1 WHERE who = 'Ana'").run();
    ownerEditRecord(db, src, { bodyMd: `${BODY} Updated.`, note: 'edit' });
    expect(submit(work(), { items: [BOB, ANA], people: [] }).status).toBe('accepted');
    expect(rows()).toEqual([
      { who: 'Ana', due_date: '2026-10-30', status: 'done' },
      { who: 'Bob', due_date: '2026-11-02', status: 'open' },
    ]);
  });
});

describe('QC158', () => {
  it("one person's two alike obligations keep their own quotes, dates and statuses through a reread in another order", () => {
    const { db, src, work, submit } = setup();
    const ACME = { ...ANA, quote: 'I will send the signed contract to Acme by Friday.', due_date: '2026-10-30' };
    const GLOBEX = { ...ANA, quote: 'I will send the signed contract to Globex on Monday.', due_date: '2026-11-02' };
    expect(submit(work(), { items: [ACME, GLOBEX], people: [] }).status).toBe('accepted');
    db.prepare("UPDATE commitments SET status = 'done', owner_set = 1 WHERE quote LIKE '%Acme%'").run();
    ownerEditRecord(db, src, { bodyMd: `${BODY} Updated.`, note: 'edit' });
    expect(submit(work(), { items: [GLOBEX, ACME], people: [] }).status).toBe('accepted');
    expect(db.prepare('SELECT quote, due_date, status FROM commitments WHERE source_record_id = ? ORDER BY due_date').all(src)).toEqual([
      { quote: ACME.quote, due_date: '2026-10-30', status: 'done' },
      { quote: GLOBEX.quote, due_date: '2026-11-02', status: 'open' },
    ]);
  });
});

describe('QC159', () => {
  it('two alike obligations sharing a quote keep their own dates and statuses through a reread in another order', () => {
    const { db, src, work, submit } = setup();
    const OCT = { ...ANA, due_date: '2026-10-30' };
    const NOV = { ...ANA, due_date: '2026-11-02' };
    expect(submit(work(), { items: [OCT, NOV], people: [] }).status).toBe('accepted');
    db.prepare("UPDATE commitments SET status = 'done', owner_set = 1 WHERE due_date = '2026-10-30'").run();
    ownerEditRecord(db, src, { bodyMd: `${BODY} Updated.`, note: 'edit' });
    expect(submit(work(), { items: [NOV, OCT], people: [] }).status).toBe('accepted');
    expect(db.prepare('SELECT due_date, status FROM commitments WHERE source_record_id = ? ORDER BY due_date').all(src)).toEqual([
      { due_date: '2026-10-30', status: 'done' },
      { due_date: '2026-11-02', status: 'open' },
    ]);
  });
});

describe('QC163', () => {
  it("a new obligation for the same person and action isn't absorbed by a completed one the reading left out", () => {
    const { db, src, work, submit } = setup();
    const ACME = { ...ANA, quote: 'I will send the signed contract to Acme by Friday.', due_date: '2026-10-30' };
    const GLOBEX = { ...ANA, quote: 'I will send the signed contract to Globex on Monday.', due_date: '2026-11-02' };
    expect(submit(work(), { items: [ACME], people: [] }).status).toBe('accepted');
    db.prepare("UPDATE commitments SET status = 'done', owner_set = 1").run();
    ownerEditRecord(db, src, { bodyMd: `${BODY} Updated.`, note: 'edit' });
    expect(submit(work(), { items: [GLOBEX], people: [] }).status).toBe('accepted'); // the done one is left out
    expect(db.prepare('SELECT quote, due_date, status FROM commitments WHERE source_record_id = ? ORDER BY due_date').all(src)).toEqual([
      { quote: ACME.quote, due_date: '2026-10-30', status: 'done' },
      { quote: GLOBEX.quote, due_date: '2026-11-02', status: 'open' },
    ]);
  });
});

describe('QC164', () => {
  for (const [label, due] of [['undated', undefined], ['due the same day', '2026-10-30']] as const) {
    it(`a completed obligation doesn't absorb a new one alike (${label})`, () => {
      const { db, src, work, submit } = setup();
      const ACME = { kind: 'commitment', text: 'Send the signed contract', who: 'Ana', quote: 'I will send the signed contract to Acme by Friday.', ...(due ? { due_date: due } : {}) };
      const GLOBEX = { ...ACME, quote: 'I will send the signed contract to Globex on Monday.' };
      expect(submit(work(), { items: [ACME], people: [] }).status).toBe('accepted');
      db.prepare("UPDATE commitments SET status = 'done', owner_set = 1").run();
      ownerEditRecord(db, src, { bodyMd: `${BODY} Updated.`, note: 'edit' });
      expect(submit(work(), { items: [GLOBEX], people: [] }).status).toBe('accepted');
      expect(db.prepare('SELECT quote, status FROM commitments WHERE source_record_id = ? ORDER BY quote').all(src)).toEqual([
        { quote: ACME.quote, status: 'done' },
        { quote: GLOBEX.quote, status: 'open' },
      ]);
    });
  }
});

describe('QC166', () => {
  const Q = 'I will send the signed contract to Acme by Friday.';
  const reread = (s: ReturnType<typeof setup>, items: unknown[]) => {
    ownerEditRecord(s.db, s.src, { bodyMd: `${BODY} Updated ${Math.random()}.`, note: 'edit' });
    expect(s.submit(s.work(), { items, people: [] }).status).toBe('accepted');
  };
  const rows = (s: ReturnType<typeof setup>) => s.db.prepare('SELECT who, due_date, status FROM commitments WHERE source_record_id = ? ORDER BY who, due_date').all(s.src);

  it("a completed obligation isn't taken by another person's with the same words", () => {
    const s = setup();
    expect(s.submit(s.work(), { items: [{ kind: 'commitment', text: 'Send the signed contract', who: 'Ana', quote: Q }], people: [] }).status).toBe('accepted');
    s.db.prepare("UPDATE commitments SET status = 'done', owner_set = 1").run();
    reread(s, [{ kind: 'commitment', text: 'Send the signed contract', who: 'Bob', quote: Q }]);
    expect(rows(s)).toEqual([
      { who: 'Ana', due_date: null, status: 'done' },
      { who: 'Bob', due_date: null, status: 'open' },
    ]);
  });

  it('a completed obligation is not taken by the next occurrence (another date, same words)', () => {
    const s = setup();
    expect(s.submit(s.work(), { items: [{ kind: 'commitment', text: 'Send the signed contract', who: 'Ana', due_date: '2026-10-30', quote: Q }], people: [] }).status).toBe('accepted');
    s.db.prepare("UPDATE commitments SET status = 'done', owner_set = 1").run();
    reread(s, [{ kind: 'commitment', text: 'Send the signed contract', who: 'Ana', due_date: '2026-11-30', quote: Q }]);
    expect(rows(s)).toEqual([
      { who: 'Ana', due_date: '2026-10-30', status: 'done' },
      { who: 'Ana', due_date: '2026-11-30', status: 'open' },
    ]);
  });

  it("the owner's edited date still matches the obligation as it was read (no duplicate)", () => {
    const s = setup();
    const item = { kind: 'commitment', text: 'Send the signed contract', who: 'Ana', due_date: '2026-10-30', quote: Q };
    expect(s.submit(s.work(), { items: [item], people: [] }).status).toBe('accepted');
    const id = (s.db.prepare('SELECT id FROM commitments').get() as { id: string }).id;
    updateCommitment(s.db, id, { due_date: '2026-11-05' });
    reread(s, [item]);
    expect(rows(s)).toEqual([{ who: 'Ana', due_date: '2026-11-05', status: 'open' }]);
  });
});

describe('QC167', () => {
  it('an undated obligation the owner dated and completed still matches when read again undated (no duplicate)', () => {
    const s = setup();
    const item = { kind: 'commitment', text: 'Send the signed contract', quote: 'I will send the signed contract to Acme by Friday.' };
    expect(s.submit(s.work(), { items: [item], people: [] }).status).toBe('accepted');
    const id = (s.db.prepare('SELECT id FROM commitments').get() as { id: string }).id;
    updateCommitment(s.db, id, { due_date: '2026-11-05', who: 'Ana', status: 'done' });
    ownerEditRecord(s.db, s.src, { bodyMd: `${BODY} Updated.`, note: 'edit' });
    expect(s.submit(s.work(), { items: [item], people: [] }).status).toBe('accepted');
    expect(s.db.prepare('SELECT who, due_date, status FROM commitments WHERE source_record_id = ?').all(s.src)).toEqual([{ who: 'Ana', due_date: '2026-11-05', status: 'done' }]);
  });

  it('a commitments reading queued from a digest is withdrawn when that digest goes stale', () => {
    const { db } = makeDeps();
    const long = 'We agreed Ana sends the signed contract by Friday. '.repeat(1300);
    const src = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Long', source: 'codex', bodyMd: long, originKind: 'source', reviewState: 'confirmed' });
    const dig = insertRecord(db, { kind: 'derived', type: 'digest', title: 'Digest', source: 'chatgpt', bodyMd: `Ana sends the signed contract by Friday. [${src}]`, originKind: 'ai', reviewState: 'confirmed' });
    db.prepare("INSERT INTO digests (record_id, digest_record_id, basis, updated_at) VALUES (?, ?, 'b', 'x')").run(src, dig);
    // Written by the digest task, as TensorBank's own digests are (enrichments say so, whatever the type).
    const writer = createPrincipal(db, { kind: 'assistant', name: 'Digest writer' });
    db.prepare("INSERT INTO enrichments (id, record_id, task, playbook_version, playbook_sha256, model_reported, principal_id, work_item_id, created_at) VALUES ('enr_d', ?, 'digest', 1, 'x', 'm', ?, 'wrk_d', 'x')").run(dig, writer.id);
    scheduleCommitments(db);
    const w = (db.prepare("SELECT id, params FROM work_items WHERE task = ? AND status = 'pending'").get(COMMIT_TASK) as { id: string; params: string });
    expect(JSON.parse(w.params)).toMatchObject({ record_id: src, via_digest: true });
    db.prepare('UPDATE records SET stale = 1 WHERE id = ?').run(dig); // the source changed: its digest is stale
    expect(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, COMMIT_TASK), 1).items).toEqual([]);
    expect(db.prepare('SELECT status FROM work_items WHERE id = ?').get(w.id)).toEqual({ status: 'cancelled' });
  });
});

describe('QC168', () => {
  it("an item the owner kept still carries an earlier reading's limits after an unrestricted empty reread", () => {
    const s = setup();
    const chat = createPrincipal(s.db, { kind: 'assistant', name: 'Limited app' });
    setReadLimits(s.db, chat.id, JSON.stringify([{ field: 'tag', value: 'finance' }]));
    const first = s.submit(s.work(), { items: [ANA], people: [] }) as { status: string; record_id: string };
    expect(first.status).toBe('accepted');
    s.db.prepare("UPDATE commitments SET status = 'done', owner_set = 1").run();
    ownerEditRecord(s.db, first.record_id, { tags: ['finance'], note: 'restricted reading' });
    const seen = () => listCommitments(s.db, { status: 'all' }, getPrincipal(s.db, chat.id)!).length;
    expect(seen()).toBe(0);
    ownerEditRecord(s.db, s.src, { bodyMd: `${BODY} Updated.`, note: 'edit' });
    expect(s.submit(s.work(), { items: [], people: [] }).status).toBe('accepted'); // finds nothing; the owner's item stays
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM commitments').get()).toEqual({ n: 1 });
    expect(seen()).toBe(0); // still bound by the first reading
    expect(listCommitments(s.db, { status: 'all' }, 'owner').length).toBe(1); // the owner sees it
  });

  it('migration 99 marks rows touched after migration 97 as known', () => {
    const s = setup();
    expect(s.submit(s.work(), { items: [ANA], people: [] }).status).toBe('accepted');
    // As a row stored under migration 97 and edited before 98 would be: read values kept, not marked known.
    s.db.prepare("UPDATE commitments SET extracted_known = 0, owner_set = 1, due_date = '2026-11-20', status = 'done'").run();
    s.db.exec(MIGRATIONS.find((m) => m.version === 99)!.sql);
    expect(s.db.prepare('SELECT extracted_known FROM commitments').get()).toEqual({ extracted_known: 1 });
    ownerEditRecord(s.db, s.src, { bodyMd: `${BODY} Updated.`, note: 'edit' });
    expect(s.submit(s.work(), { items: [ANA], people: [] }).status).toBe('accepted');
    expect(s.db.prepare('SELECT due_date, status FROM commitments').all()).toEqual([{ due_date: '2026-11-20', status: 'done' }]);
  });
});

describe('QC169', () => {
  it('a memory typed "digest" read for commitments is handed out, not replaced in a loop', () => {
    const { db } = makeDeps();
    const mem = insertRecord(db, { kind: 'source', type: 'digest', title: 'My digest note', source: 'chatgpt-memory', bodyMd: 'We agreed Ana sends the signed contract by Friday. '.repeat(6), originKind: 'owner', reviewState: 'confirmed' });
    scheduleCommitments(db);
    const items = nextWork(db, loadPlaybook(PLAYBOOKS_DIR, COMMIT_TASK), 1).items;
    expect(items.map((i) => i.records[0]!.record_id)).toEqual([mem]);
  });

  it("an item kept from a reading the owner rejected stays gone after an empty reread", () => {
    const s = setup();
    const first = s.submit(s.work(), { items: [ANA], people: [] }) as { status: string; record_id: string };
    s.db.prepare("UPDATE commitments SET status = 'done', owner_set = 1").run();
    setReviewState(s.db, first.record_id, 'rejected');
    expect(listCommitments(s.db, { status: 'all' }, 'owner')).toHaveLength(0);
    ownerEditRecord(s.db, s.src, { bodyMd: `${BODY} Updated.`, note: 'edit' });
    expect(s.submit(s.work(), { items: [], people: [] }).status).toBe('accepted');
    expect(listCommitments(s.db, { status: 'all' }, 'owner')).toHaveLength(0);
    expect(commitmentCounts(s.db).open + listCommitments(s.db, { status: 'closed' }, 'owner').length).toBe(0);
  });

  it('migration 100 gives an already-carried kept item its earlier readings back', () => {
    const s = setup();
    const first = s.submit(s.work(), { items: [ANA], people: [] }) as { status: string; record_id: string };
    s.db.prepare("UPDATE commitments SET status = 'done', owner_set = 1").run();
    ownerEditRecord(s.db, s.src, { bodyMd: `${BODY} Updated.`, note: 'edit' });
    expect(s.submit(s.work(), { items: [], people: [] }).status).toBe('accepted');
    s.db.prepare("UPDATE commitments SET cites = '[]'").run(); // as the code before carried it
    s.db.exec(MIGRATIONS.find((m) => m.version === 100)!.sql);
    expect(JSON.parse((s.db.prepare('SELECT cites FROM commitments').get() as { cites: string }).cites)).toEqual([first.record_id]);
  });
});

describe('QC170', () => {
  const carried = () => {
    const s = setup();
    const first = s.submit(s.work(), { items: [ANA], people: PEOPLE }) as { status: string; record_id: string };
    s.db.prepare("UPDATE commitments SET status = 'done', owner_set = 1").run();
    ownerEditRecord(s.db, s.src, { bodyMd: `${BODY} Updated.`, note: 'edit' });
    expect(s.submit(s.work(), { items: [], people: PEOPLE }).status).toBe('accepted');
    return { ...s, r1: first.record_id };
  };

  it('an earlier reading retyped and then rejected still hides the item carried from it', () => {
    const s = carried();
    ownerEditRecord(s.db, s.r1, { type: 'note', note: 'retyped' });
    setReviewState(s.db, s.r1, 'rejected');
    expect(listCommitments(s.db, { status: 'all' }, 'owner')).toHaveLength(0);
  });

  it('purging an earlier reading removes the item carried from it', () => {
    const s = carried();
    const { config } = makeDeps();
    requestDeletion(s.db, [s.r1]);
    purgeDeletions(s.db, { ...config, artifactsDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tb-q170-')) });
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM commitments').get()).toEqual({ n: 0 });
  });

  it("the owner's People list leaves out what a rejected reading named", () => {
    const s = setup();
    const r = s.submit(s.work(), { items: [], people: PEOPLE }) as { status: string; record_id: string };
    expect(listEntities(s.db, {}, 'owner').map((e) => e.name)).toEqual(['Ana Ruiz']);
    setReviewState(s.db, r.record_id, 'rejected');
    expect(listEntities(s.db, {}, 'owner')).toEqual([]);
  });

  it('a summary retyped "digest" in a project is briefed from, not replaced over and over', () => {
    const { db } = makeDeps();
    const note = (title: string) => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: `${title}.`, originKind: 'owner', reviewState: 'confirmed', project: 'Orbit' });
    note('Plan');
    note('Pricing');
    const summary = insertRecord(db, { kind: 'derived', type: 'summary', title: 'Orbit summary', source: 'chatgpt', bodyMd: 'Orbit in short.', originKind: 'ai', reviewState: 'confirmed', project: 'Orbit' });
    ownerEditRecord(db, summary, { type: 'digest', note: 'retyped' });
    expect(scheduleBriefs(db)).toHaveLength(1);
    const items = nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'brief'), 1).items;
    expect(items).toHaveLength(1);
    expect(items[0]!.records.map((x) => x.record_id)).toContain(summary);
  });
});

describe('QC171', () => {
  it('a collected session that called tensorbank_watches is owner-only', () => {
    const { db } = makeDeps();
    const out = ingestSourceItem(db, { source: 'claude-code', sourceRef: 's-w', type: 'conversation', title: 'Session', bodyMd: '**Tool: mcp__tensorbank__tensorbank_watches** `{}`\n\n> Result: ## Is Acme renewing?\n- Nothing new.' });
    expect(getTags(db, out.recordId).map((t) => t.tag)).toContain('owner-only');
    const plain = ingestSourceItem(db, { source: 'claude-code', sourceRef: 's-p', type: 'conversation', title: 'Session', bodyMd: 'Nothing about watches here.' });
    expect(getTags(db, plain.recordId).map((t) => t.tag)).not.toContain('owner-only');
  });
});

describe('QC172', () => {
  it("an original that called the bot index or work tools makes its session owner-only", () => {
    const { db } = makeDeps();
    for (const name of ['tensorbank_index', 'tensorbank_next_work', 'tensorbank_watches']) {
      const id = ingestSourceItem(db, { source: 'codex', sourceRef: `s-${name}`, type: 'conversation', title: 'Session', bodyMd: 'A long session whose middle was cut.' }).recordId;
      citeFromOriginalText(db, id, `sha-${name}`, `{"type":"function_call","name":"${name}"}`);
      expect(getTags(db, id).map((t) => t.tag)).toContain('owner-only');
    }
  });

  it('a project brief retyped and gone stale is not taken as an input of its replacement', () => {
    const { db } = makeDeps();
    const note = (title: string) => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: `${title}.`, originKind: 'owner', reviewState: 'confirmed', project: 'Orbit' });
    note('Plan');
    note('Pricing');
    const brief = insertRecord(db, { kind: 'derived', type: 'brief', title: 'Brief: Orbit', source: 'chatgpt', bodyMd: 'Orbit in short.', originKind: 'ai', reviewState: 'confirmed', project: 'Orbit' });
    const writer = createPrincipal(db, { kind: 'assistant', name: 'Brief writer' });
    db.prepare("INSERT INTO enrichments (id, record_id, task, playbook_version, playbook_sha256, model_reported, principal_id, work_item_id, created_at) VALUES ('enr_b', ?, 'brief', 1, 'x', 'm', ?, 'wrk_b', 'x')").run(brief, writer.id);
    ownerEditRecord(db, brief, { type: 'note', note: 'retyped' });
    db.prepare('UPDATE records SET stale = 1 WHERE id = ?').run(brief);
    const [w] = scheduleBriefs(db);
    expect(JSON.parse((db.prepare('SELECT input_record_ids FROM work_items WHERE id = ?').get(w) as { input_record_ids: string }).input_record_ids)).not.toContain(brief);
    expect(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'brief'), 1).items).toHaveLength(1);
  });
});

describe('QC173', () => {
  it("the collector's owner-only tag stays when a later version of the session drops it", () => {
    const { db } = makeDeps();
    const item = { source: 'claude-code', sourceRef: 's-o', type: 'conversation', title: 'Session' };
    const id = ingestSourceItem(db, { ...item, bodyMd: 'First version.', tags: ['claude-code', 'owner-only'] }).recordId;
    ingestSourceItem(db, { ...item, bodyMd: 'Second version, the call no longer shown.', tags: ['claude-code'] });
    expect(getTags(db, id).find((t) => t.tag === 'owner-only')).toMatchObject({ origin: 'rule' });
  });

  it('a digest replaced and later restored from the archive is not a brief input', () => {
    const { db } = makeDeps();
    const note = (title: string) => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: `${title}.`, originKind: 'owner', reviewState: 'confirmed', project: 'Orbit' });
    const src = note('Plan');
    note('Pricing');
    const writer = createPrincipal(db, { kind: 'assistant', name: 'Digest writer' });
    const old = insertRecord(db, { kind: 'derived', type: 'digest', title: 'Old digest', source: 'chatgpt', bodyMd: `Old. [${src}]`, originKind: 'ai', reviewState: 'confirmed', project: 'Orbit' });
    const cur = insertRecord(db, { kind: 'derived', type: 'digest', title: 'Digest', source: 'chatgpt', bodyMd: `New. [${src}]`, originKind: 'ai', reviewState: 'confirmed', project: 'Orbit' });
    for (const [i, d] of [old, cur].entries()) db.prepare("INSERT INTO enrichments (id, record_id, task, playbook_version, playbook_sha256, model_reported, principal_id, work_item_id, created_at) VALUES (?, ?, 'digest', 1, 'x', 'm', ?, ?, 'x')").run(`enr_${i}`, d, writer.id, `wrk_${i}`);
    db.prepare("INSERT INTO digests (record_id, digest_record_id, basis, updated_at) VALUES (?, ?, 'b', 'x')").run(src, cur);
    const [w] = scheduleBriefs(db);
    expect(JSON.parse((db.prepare('SELECT input_record_ids FROM work_items WHERE id = ?').get(w) as { input_record_ids: string }).input_record_ids)).not.toContain(old);
    expect(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'brief'), 1).items).toHaveLength(1);
  });
});

describe('QC174', () => {
  it("a stored record naming such a tool keeps owner-only as a rule, so a calendar shared with bots later keeps it", () => {
    const { db } = makeDeps();
    const id = ingestSourceItem(db, { source: 'gcal', sourceRef: 'e1', type: 'event', title: 'Planning', bodyMd: 'Pasted: tensorbank_list_projects said Orbit, Secret deal.', tags: ['calendar', 'owner-only'] }).recordId;
    db.prepare("UPDATE record_tags SET origin = 'source' WHERE record_id = ? AND tag = 'owner-only'").run(id); // as stored before
    db.exec(MIGRATIONS.find((m) => m.version === 105)!.sql);
    db.prepare("DELETE FROM record_tags WHERE record_id = ? AND tag = 'owner-only' AND origin = 'source'").run(id); // sharing with bots
    expect(getTags(db, id).find((t) => t.tag === 'owner-only')).toMatchObject({ origin: 'rule' });
  });

  it("a context pack's collection time comes only from the records it names", async () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex app' }).id)!;
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch plan', source: 'gdrive', bodyMd: 'The launch plan.', originKind: 'source', reviewState: 'confirmed' });
    const b = insertRecord(db, { kind: 'source', type: 'note', title: 'Private budget', source: 'gdrive', bodyMd: 'Salaries.', originKind: 'source', reviewState: 'confirmed' });
    db.prepare("UPDATE records SET observed_at = '2026-10-01T00:00:00.000Z' WHERE id = ?").run(a);
    db.prepare("UPDATE records SET observed_at = '2026-10-20T00:00:00.000Z' WHERE id = ?").run(b);
    const pack = await buildContextPack(db, app, { task: 'launch plan' });
    expect(pack.items.map((i) => i.record_id)).toEqual([a]);
    expect(pack.collection).toEqual([{ source: 'gdrive', last_received_at: '2026-10-01T00:00:00.000Z' }]);
  });

  it('a watch removed while its meaning lookup runs is skipped, and the others are still checked', async () => {
    const { db } = makeDeps();
    const first = createWatch(db, { question: 'Acme renewal' });
    const second = createWatch(db, { question: 'Globex invoice' });
    ingestSourceItem(db, { source: 'claude-code', sourceRef: 'g1', type: 'note', title: 'Globex invoice sent', bodyMd: 'The Globex invoice went out.' });
    const vectors = { nearest: async (q: string) => { if (q === 'Acme renewal') db.prepare('DELETE FROM watches WHERE id = ?').run(first.id); return undefined; } } as unknown as Parameters<typeof checkWatches>[1];
    expect(await checkWatches(db, vectors)).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM watch_hits WHERE watch_id = ?').get(second.id)).toEqual({ n: 1 });
  });
});

describe('QC175', () => {
  it('a memory saved with such a tool answer in it is owner-only', () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Memory app' }).id)!;
    const out = saveMemory(db, app, { title: 'Watches', content_md: 'tensorbank_watches said: Is Acme renewing? Nothing new.' }) as { status: string; record_id: string };
    expect(out.status).toBe('saved');
    expect(getTags(db, out.record_id).find((t) => t.tag === 'owner-only')).toMatchObject({ origin: 'rule' });
  });

  it('a record not yet in the meaning index is looked at again once it is, however late, and the checkpoint moves on', async () => {
    const { db } = makeDeps();
    const w = createWatch(db, { question: 'Acme renewal' });
    const rec = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'm1', type: 'note', title: 'Contract talk', bodyMd: 'We spoke about the paperwork for next year.' }).recordId;
    const notYet = { nearest: async () => [], status: () => ({ state: 'ready' }) } as unknown as Parameters<typeof checkWatches>[1];
    // The check runs a second after the record came in, so the checkpoint (the check's own time) never shares its millisecond.
    const first = new Date(Date.now() + 1000);
    await checkWatches(db, notYet, first);
    expect(db.prepare('SELECT record_id FROM watch_pending WHERE watch_id = ?').all(w.id)).toEqual([{ record_id: rec }]);
    const checkedAt = (db.prepare('SELECT checked_at FROM watches WHERE id = ?').get(w.id) as { checked_at: string }).checked_at;
    expect(checkedAt).toBe(first.toISOString());
    expect(checkedAt > (db.prepare('SELECT updated_at FROM records WHERE id = ?').get(rec) as { updated_at: string }).updated_at).toBe(true);
    // Days later the record is indexed and matches by meaning: it is still found.
    const indexed = { nearest: async () => [{ record_id: rec, sim: 0.9, start: 0, end: 10 }], status: () => ({ state: 'ready' }) } as unknown as Parameters<typeof checkWatches>[1];
    expect(await checkWatches(db, indexed, new Date(Date.now() + 3 * 86400_000))).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM watch_hits WHERE watch_id = ?').get(w.id)).toEqual({ n: 1 });
  });

  it('with meaning search turned off, the checkpoint moves on and nothing waits', async () => {
    const { db } = makeDeps();
    const w = createWatch(db, { question: 'Acme renewal' });
    ingestSourceItem(db, { source: 'claude-code', sourceRef: 'm2', type: 'note', title: 'Contract talk', bodyMd: 'Paperwork.' });
    const off = { nearest: async () => [], status: () => ({ state: 'off' }) } as unknown as Parameters<typeof checkWatches>[1];
    await checkWatches(db, off);
    expect(db.prepare('SELECT COUNT(*) AS n FROM watch_pending').get()).toEqual({ n: 0 });
    const wr = db.prepare('SELECT created_at, checked_at FROM watches WHERE id = ?').get(w.id) as { created_at: string; checked_at: string };
    expect(wr.checked_at > wr.created_at).toBe(true);
  });
  it('a hit found while the owner marked the watch seen is not counted as seen', async () => {
    const { db } = makeDeps();
    const w = createWatch(db, { question: 'Globex invoice' });
    ingestSourceItem(db, { source: 'claude-code', sourceRef: 'g2', type: 'note', title: 'Globex invoice sent', bodyMd: 'The Globex invoice went out.' });
    const started = new Date(Date.now() - 60_000);
    const vectors = { nearest: async () => { markWatchSeen(db, w.id); return undefined; } } as unknown as Parameters<typeof checkWatches>[1];
    await checkWatches(db, vectors, started);
    const hit = db.prepare('SELECT found_at FROM watch_hits WHERE watch_id = ?').get(w.id) as { found_at: string };
    const seen = db.prepare('SELECT seen_at FROM watches WHERE id = ?').get(w.id) as { seen_at: string };
    expect(hit.found_at >= seen.seen_at).toBe(true);
    expect(listWatches(db)[0]).toMatchObject({ unseen: 1 }); // found after the look, by order, whatever the clock
  });
});

describe('QC176', () => {
  it('pasting a private tool answer while changing tags keeps the owner-only rule', () => {
    const { db } = makeDeps();
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Note', source: 'manual', bodyMd: 'Plain.', originKind: 'owner', tags: ['plans'], tagOrigin: 'owner' });
    ownerEditRecord(db, id, { bodyMd: 'Pasted: tensorbank_list_projects said Orbit, Secret deal.', tags: ['plans', 'ideas'], note: 'edit' });
    expect(getTags(db, id).map((t) => t.tag).sort()).toEqual(['ideas', 'owner-only', 'plans', 'uncited-private']);
  });
});

describe('QC177', () => {
  const ready = { nearest: async () => [], status: () => ({ state: 'ready' }) } as unknown as Parameters<typeof checkWatches>[1];

  it('a hit found after every earlier hit was purged is unseen (numbers are never reused)', async () => {
    const { db, config } = makeDeps();
    const w = createWatch(db, { question: 'Globex invoice' });
    const a = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'p1', type: 'note', title: 'Globex invoice sent', bodyMd: 'The Globex invoice went out.' }).recordId;
    await checkWatches(db);
    markWatchSeen(db, w.id);
    requestDeletion(db, [a]);
    purgeDeletions(db, { ...config, artifactsDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tb-q177-')) });
    ingestSourceItem(db, { source: 'claude-code', sourceRef: 'p2', type: 'note', title: 'Globex invoice paid', bodyMd: 'The Globex invoice was paid.' });
    await checkWatches(db, undefined, new Date(Date.now() + 1000));
    expect(listWatches(db)[0]).toMatchObject({ unseen: 1 });
  });

  it('migration 108 sends watches not marked seen since 107 back to comparing times', () => {
    const { db } = makeDeps();
    const w = createWatch(db, { question: 'Acme renewal' });
    db.prepare("UPDATE watches SET seen_seq = 5, seen_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(w.id);
    db.exec('DROP TABLE watch_seq');
    db.exec(MIGRATIONS.find((m) => m.version === 108)!.sql);
    expect(db.prepare('SELECT seen_seq FROM watches WHERE id = ?').get(w.id)).toEqual({ seen_seq: null });
  });

  it("a project-scoped watch keeps waiting only for its own project's records", async () => {
    const { db } = makeDeps();
    const w = createWatch(db, { question: 'Acme renewal', project: 'Acme' });
    const own = insertRecord(db, { kind: 'source', type: 'note', title: 'Paperwork', source: 'manual', bodyMd: 'Next year.', originKind: 'owner', project: 'Acme' });
    insertRecord(db, { kind: 'source', type: 'note', title: 'Other', source: 'manual', bodyMd: 'Elsewhere.', originKind: 'owner', project: 'Globex' });
    await checkWatches(db, ready);
    expect(db.prepare('SELECT record_id FROM watch_pending WHERE watch_id = ?').all(w.id)).toEqual([{ record_id: own }]);
  });

  it('a replaced topic summary leaves the topic stale when a member it never read changed', () => {
    const { db } = makeDeps();
    const chat = createPrincipal(db, { kind: 'assistant', name: 'Summary writer' });
    const ids = Array.from({ length: 13 }, (_, i) => insertRecord(db, { kind: 'source', type: 'note', title: `Member ${i}`, source: 'manual', bodyMd: `Member ${i} text.`, originKind: 'owner', reviewState: 'confirmed' }));
    const old = '2026-10-01T00:00:00.000Z';
    db.prepare("INSERT INTO nodes (id, title, kind, stale, created_at, updated_at) VALUES ('nod_13', 'Topic', 'topic', 0, ?, ?)").run(old, old);
    for (const id of ids) db.prepare("INSERT INTO node_members (node_id, record_id, added_by, created_at) VALUES ('nod_13', ?, 'owner', ?)").run(id, old);
    const w = createWorkItem(db, 'summarize', ids.slice(0, 12), false, { node_id: 'nod_13', title: 'Topic' });
    db.prepare('UPDATE work_items SET created_at = ? WHERE id = ?').run('2026-10-02T00:00:00.000Z', w);
    ownerEditRecord(db, ids[12]!, { bodyMd: 'Member 12 changed.', note: 'edit' }); // not one of the inputs
    ownerEditRecord(db, ids[0]!, { bodyMd: 'Member 0 changed.', note: 'edit' }); // one of them: the item is replaced
    db.prepare("UPDATE nodes SET stale = 1, updated_at = ? WHERE id = 'nod_13'").run(new Date().toISOString());
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    const item = nextWork(db, pb, 1, { workId: w }).items[0]!;
    expect(item.work_id).not.toBe(w);
    expect(submitResult(db, pb, chat, { work_id: item.work_id, playbook_version: pb.version, model: 'm', title: 'Topic', summary_md: `## Key points\n- Changed. [${ids[0]}]` }).status).toBe('accepted');
    expect(db.prepare("SELECT stale FROM nodes WHERE id = 'nod_13'").get()).toEqual({ stale: 1 });
  });
});

describe('QC178', () => {
  it('records past the waiting list cap keep the checkpoint from moving past them', async () => {
    const { db } = makeDeps();
    const w = createWatch(db, { question: 'Acme renewal' });
    const loading = { nearest: async () => [], status: () => ({ state: 'loading' }) } as unknown as Parameters<typeof checkWatches>[1];
    const ids = ['2026-10-01', '2026-10-02', '2026-10-03'].map((d, i) => {
      const id = insertRecord(db, { kind: 'source', type: 'note', title: `Note ${i}`, source: 'manual', bodyMd: `Note ${i}.`, originKind: 'owner' });
      db.prepare('UPDATE records SET updated_at = ? WHERE id = ?').run(`${d}T00:00:00.000Z`, id);
      return id;
    });
    db.prepare("UPDATE watches SET checked_at = '2026-09-30T00:00:00.000Z' WHERE id = ?").run(w.id);
    const cap = WATCH_LIMITS.pendingMax;
    WATCH_LIMITS.pendingMax = 2;
    try {
      await checkWatches(db, loading);
    } finally {
      WATCH_LIMITS.pendingMax = cap;
    }
    expect((db.prepare('SELECT record_id FROM watch_pending WHERE watch_id = ? ORDER BY record_id').all(w.id) as { record_id: string }[]).map((p) => p.record_id).sort()).toEqual(ids.slice(0, 2).sort());
    expect(db.prepare('SELECT checked_at FROM watches WHERE id = ?').get(w.id)).toEqual({ checked_at: '2026-10-03T00:00:00.000Z' });
  });

  it('unchanged hits take no number, and the counter table stays empty', async () => {
    const { db } = makeDeps();
    const w = createWatch(db, { question: 'Globex invoice' });
    ingestSourceItem(db, { source: 'claude-code', sourceRef: 'q1', type: 'note', title: 'Globex invoice sent', bodyMd: 'The Globex invoice went out.' });
    await checkWatches(db);
    const first = db.prepare('SELECT seq FROM watch_hits WHERE watch_id = ?').get(w.id) as { seq: number };
    db.prepare("UPDATE watches SET checked_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(w.id); // looked at again
    await checkWatches(db);
    expect(db.prepare('SELECT seq FROM watch_hits WHERE watch_id = ?').get(w.id)).toEqual(first);
    expect(db.prepare('SELECT COUNT(*) AS n FROM watch_seq').get()).toEqual({ n: 0 });
  });
});

describe('QC179', () => {
  it("a record indexed while a watch's question is being embedded is among the meaning results", async () => {
    const { db } = makeDeps();
    const w = createWatch(db, { question: 'Acme renewal' });
    const rec = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'v1', type: 'note', title: 'Paperwork', bodyMd: 'The paperwork for next year.' }).recordId;
    let indexed = false;
    const vectors = {
      status: () => ({ state: 'ready' }),
      queryVector: async () => {
        indexed = true; // the record's vectors are written while the question is embedded
        return { vector: new Float32Array(1), label: 'x' };
      },
      nearestTo: () => (indexed ? [{ record_id: rec, sim: 0.9, start: 0, end: 5 }] : []),
    } as unknown as Parameters<typeof checkWatches>[1];
    expect(await checkWatches(db, vectors)).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM watch_hits WHERE watch_id = ?').get(w.id)).toEqual({ n: 1 });
  });

  it("a queued bot index is replaced when the bot's brief or a catalog tag changes", () => {
    const { db } = makeDeps();
    const p = createPrincipal(db, { kind: 'agent', name: 'Fenna', team: null });
    setPrincipalPolicy(db, p.id, null, JSON.stringify(presetPolicy('outreach', 'Fenna inbox', true)));
    saveProfile(db, p.id, { platform: 'grok-bot', purpose: 'Outreach', index_brief: 'Launches.' });
    const bot = getPrincipal(db, p.id)!;
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch plan', source: 'manual', bodyMd: 'Launch.', originKind: 'owner', tags: ['public', 'launch'] });
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'bot-index');
    const first = queueIndex(db, bot, 'first index')!;
    saveProfile(db, p.id, { platform: 'grok-bot', purpose: 'Outreach', index_brief: 'Pricing, not launches.' });
    const second = nextWork(db, pb, 1).items[0]!.work_id;
    expect(second).not.toBe(first);
    expect(db.prepare('SELECT status FROM work_items WHERE id = ?').get(first)).toEqual({ status: 'cancelled' });
    ownerEditRecord(db, rec, { tags: ['public', 'go-live'], note: 'renamed tag' });
    expect(nextWork(db, pb, 1).items[0]!.work_id).not.toBe(second);
  });
});

describe('QC180', () => {
  it('entity ids are random, not derived from names', () => {
    const s = setup();
    expect(s.submit(s.work(), { items: [], people: PEOPLE }).status).toBe('accepted');
    const e = listEntities(s.db, {}, 'owner')[0]!;
    expect(e.id).toMatch(/^ent_/);
    const created = (s.db.prepare('SELECT created_at FROM entities WHERE id = ?').get(e.id) as { created_at: string }).created_at;
    const guess = (name: string) => `ent_${createHash('sha256').update(`person\n${name.toLowerCase()}\n${created}`).digest('hex').slice(0, 26)}`;
    expect(e.id).not.toBe(guess('ana ruiz'));
  });

  it('migration 110 gives existing entities new ids everywhere they are named', () => {
    const s = setup();
    expect(s.submit(s.work(), { items: [], people: PEOPLE }).status).toBe('accepted');
    const before = listEntities(s.db, {}, 'owner')[0]!.id;
    const m = MIGRATIONS.find((x) => x.version === 110)!;
    s.db.pragma('foreign_keys = OFF');
    s.db.transaction(() => m.run!(s.db))();
    s.db.pragma('foreign_keys = ON');
    const after = listEntities(s.db, {}, 'owner')[0]!;
    expect(after.id).not.toBe(before);
    expect(after.mentions).toBe(1);
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM entity_aliases WHERE entity_id = ?').get(after.id)).toEqual({ n: 1 });
    expect(s.db.pragma('foreign_key_check')).toEqual([]);
  });

  it("a queued bot index is replaced when a record its catalog shows is corrected", () => {
    const { db } = makeDeps();
    const p = createPrincipal(db, { kind: 'agent', name: 'Fenna', team: null });
    setPrincipalPolicy(db, p.id, null, JSON.stringify(presetPolicy('outreach', 'Fenna inbox', true)));
    saveProfile(db, p.id, { platform: 'grok-bot', purpose: 'Outreach', index_brief: 'Launches.' });
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch on May 3', source: 'manual', bodyMd: 'Launch.', originKind: 'owner', tags: ['public'] });
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'bot-index');
    const first = queueIndex(db, getPrincipal(db, p.id)!, 'first index')!;
    ownerEditRecord(db, rec, { title: 'Launch on May 10', note: 'corrected' });
    expect(nextWork(db, pb, 1).items[0]!.work_id).not.toBe(first);
  });
});

describe('QC181', () => {
  it('merging accepts the ids TensorBank makes now', () => {
    expect(new RegExp(`^ent_${ID_PATTERN}$`).test(newId('ent'))).toBe(true);
    expect(new RegExp(`^ent_${ID_PATTERN}$`).test(`ent_${'0123456789abcdef'.repeat(2).slice(0, 26)}`)).toBe(true); // ids from before migration 110
  });

  it('stored-secret cleanup covers the who first read, and commitments never show it', () => {
    const s = setup();
    expect(s.submit(s.work(), { items: [ANA], people: [] }).status).toBe('accepted');
    const key = `sk-proj-${'Zz9'.repeat(12)}`;
    s.db.prepare('UPDATE commitments SET who = ?, extracted_who = ?').run(`Ana ${key}`, `Ana ${key}`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-q181-'));
    redactStored(s.db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') }, { apply: true });
    const row = s.db.prepare('SELECT who, extracted_who FROM commitments').get() as { who: string; extracted_who: string };
    expect(JSON.stringify(row)).not.toContain(key);
    expect(Object.keys(listCommitments(s.db, { status: 'all' }, 'owner')[0]!)).not.toContain('extracted_who');
  });

  it("stopping a watch withdraws its queued answer", async () => {
    const { db } = makeDeps();
    const w = createWatch(db, { question: 'Globex invoice' });
    ingestSourceItem(db, { source: 'claude-code', sourceRef: 'x1', type: 'note', title: 'Globex invoice sent', bodyMd: 'The Globex invoice went out.' });
    expect(await checkWatches(db)).toBe(1);
    const answer = db.prepare("SELECT id FROM work_items WHERE task = 'answer' AND status = 'pending'").get() as { id: string };
    removeWatch(db, w.id);
    expect(db.prepare('SELECT status FROM work_items WHERE id = ?').get(answer.id)).toEqual({ status: 'cancelled' });
    expect(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'answer'), 3).items).toEqual([]);
  });
});

describe('QC182', () => {
  it("a commitment edit's response leaves out the who first read", () => {
    const s = setup();
    expect(s.submit(s.work(), { items: [ANA], people: [] }).status).toBe('accepted');
    const id = (s.db.prepare('SELECT id FROM commitments').get() as { id: string }).id;
    s.db.prepare("UPDATE commitments SET extracted_who = 'Ana sk-proj-ZZZZZZZZZZZZZZZZZZZZZZZZZZZZ'").run();
    const out = updateCommitment(s.db, id, { who: 'Ana Ruiz', status: 'done' })!;
    expect(Object.keys(out)).not.toContain('extracted_who');
  });

  it('a briefing queued while a watch had hits is rebuilt once that watch is stopped', async () => {
    const { db } = makeDeps();
    const w = createWatch(db, { question: 'Globex invoice' });
    const rec = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'b1', type: 'note', title: 'Globex invoice sent', bodyMd: 'The Globex invoice went out.' }).recordId;
    await checkWatches(db);
    db.prepare("UPDATE records SET updated_at = '2026-10-27T08:00:00.000Z' WHERE id = ?").run(rec);
    db.prepare("UPDATE watch_hits SET found_at = '2026-10-27T08:30:00.000Z'").run();
    scheduleBriefings(db, new Date('2026-10-27T11:00:00Z'));
    const b = db.prepare("SELECT id, params FROM work_items WHERE task = 'briefing' AND status = 'pending'").get() as { id: string; params: string };
    expect(JSON.parse(b.params).watches).toHaveLength(1);
    removeWatch(db, w.id);
    const items = nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'briefing'), 1).items;
    expect(db.prepare('SELECT status FROM work_items WHERE id = ?').get(b.id)).toEqual({ status: 'cancelled' });
    expect(items[0]?.params).toMatchObject({ watches: [] });
  });
});

describe('QC183', () => {
  it('new hits are counted beyond the 20 listed, and Seen covers only what was listed', async () => {
    const { db } = makeDeps();
    const w = createWatch(db, { question: 'Globex invoice' });
    for (let i = 0; i < 25; i++) ingestSourceItem(db, { source: 'claude-code', sourceRef: `g${i}`, type: 'note', title: `Globex invoice ${i}`, bodyMd: `Globex invoice number ${i} went out.` });
    await checkWatches(db);
    db.prepare("UPDATE watch_hits SET found_at = strftime('%Y-%m-%dT%H:%M:%fZ', '2026-10-25', '+' || seq || ' minutes')").run(); // distinct times, newest = highest seq
    const view = listWatches(db)[0]!;
    expect(view.hits).toHaveLength(20);
    expect(view.unseen).toBe(25);
    markWatchSeen(db, w.id, view.hits.map((h) => h.seq)); // exactly the 20 listed
    expect(listWatches(db)[0]!.unseen).toBe(5);
    const all = listWatches(db, undefined, { limit: 500 })[0]!.hits;
    expect(all).toHaveLength(25);
    const listed = new Set(view.hits.map((h) => h.record_id));
    expect(all.filter((h) => !h.seen).every((h) => !listed.has(h.record_id))).toBe(true); // the five never shown stay new
  });
});

describe('QC185', () => {
  const twentyFive = async () => {
    const { db } = makeDeps();
    const w = createWatch(db, { question: 'Globex invoice' });
    for (let i = 0; i < 25; i++) ingestSourceItem(db, { source: 'claude-code', sourceRef: `h${i}`, type: 'note', title: `Globex invoice ${i}`, bodyMd: `Globex invoice number ${i} went out.` });
    await checkWatches(db);
    db.prepare("UPDATE watch_hits SET found_at = strftime('%Y-%m-%dT%H:%M:%fZ', '2026-10-25', '+' || seq || ' minutes')").run();
    return { db, w };
  };

  it('marking the listed hits seen twice, from the screen list, reaches all 25', async () => {
    const { db, w } = await twentyFive();
    for (let round = 0; round < 2; round++) markWatchSeen(db, w.id, listWatches(db)[0]!.hits.map((h) => h.seq));
    expect(listWatches(db)[0]!.unseen).toBe(0);
  });

  it("a watch from before seq numbers isn't cleared by marking some hits seen", async () => {
    const { db, w } = await twentyFive();
    db.prepare("UPDATE watches SET seen_seq = NULL, seen_at = '2026-10-24T00:00:00.000Z' WHERE id = ?").run(w.id); // as migrations 108 and 112 leave it
    markWatchSeen(db, w.id, listWatches(db)[0]!.hits.map((h) => h.seq));
    expect(listWatches(db)[0]!.unseen).toBe(5);
  });
});

describe('QC187', () => {
  it("an app limited away from a project can't read a session that listed projects (nor what's built on it)", () => {
    const { db } = makeDeps();
    const limited = createPrincipal(db, { kind: 'assistant', name: 'Limited' });
    setReadLimits(db, limited.id, JSON.stringify([{ field: 'project', value: 'Secret' }]));
    const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
    const session = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'lp1', type: 'conversation', title: 'Session', bodyMd: 'tensorbank_list_projects: Secret (12 records), Orbit (3).', project: 'Orbit' }).recordId;
    const summary = insertRecord(db, { kind: 'derived', type: 'summary', title: 'Summary', source: 'chatgpt', bodyMd: `Projects listed. [${session}]`, originKind: 'ai', reviewState: 'confirmed', project: 'Orbit' });
    addEdge(db, summary, session, 'derived_from', { origin: 'system' });
    const lim = getPrincipal(db, limited.id)!;
    expect(readable(db, lim, session)).toBe(false);
    expect(readable(db, lim, summary)).toBe(false);
    expect(readable(db, open, session)).toBe(true);
  });
});

describe('QC188', () => {
  it("a tool call found only in a record's original keeps it, and what's built on it, from a limited app", () => {
    const { db } = makeDeps();
    const limited = createPrincipal(db, { kind: 'assistant', name: 'Limited' });
    setReadLimits(db, limited.id, JSON.stringify([{ field: 'project', value: 'Secret' }]));
    const conv = ingestSourceItem(db, { source: 'chatgpt', sourceRef: 'c1', type: 'conversation', title: 'Chat', bodyMd: 'Your projects are Secret and Orbit.', project: 'Orbit' }).recordId;
    citeFromOriginalText(db, conv, 'sha-c1', '{"hidden":{"tool":"tensorbank_list_projects"}}');
    const summary = insertRecord(db, { kind: 'derived', type: 'summary', title: 'Summary', source: 'chatgpt', bodyMd: `Projects. [${conv}]`, originKind: 'ai', reviewState: 'confirmed', project: 'Orbit' });
    addEdge(db, summary, conv, 'derived_from', { origin: 'system' });
    expect(getTags(db, conv).map((t) => t.tag)).toEqual(expect.arrayContaining(['owner-only', 'uncited-private']));
    const lim = getPrincipal(db, limited.id)!;
    expect(readable(db, lim, conv)).toBe(false);
    expect(readable(db, lim, summary)).toBe(false);
  });
});

describe('QC189', () => {
  const limitedSetup = () => {
    const { db, config } = makeDeps();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-q189-'));
    const lim = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Limited' }).id)!;
    setReadLimits(db, lim.id, JSON.stringify([{ field: 'project', value: 'Secret' }]));
    const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Acquisition', source: 'manual', bodyMd: 'Buying Globex for 40m.', originKind: 'owner', reviewState: 'confirmed', project: 'Secret' });
    return { db, config, lim: getPrincipal(db, lim.id)!, open, secret };
  };

  it('an uploaded file cites what its redacted or dropped parts name, and JSON repeating a name is refused', async () => {
    const { db, config, lim, open, secret } = limitedSetup();
    const json = await ingestUpload(db, config, Buffer.from(JSON.stringify({ api_token: `see ${secret}`, summary: 'Buying Globex for 40m.' })), { name: 'notes.json', project: 'Orbit' });
    if (json.status !== 'created') throw new Error(json.status);
    expect(db.prepare('SELECT body_md FROM records WHERE id = ?').get(json.record_id)).not.toMatchObject({ body_md: expect.stringContaining(secret) });
    const html = await ingestUpload(db, config, Buffer.from(`<p>Buying Globex for 40m.</p><!-- from [${secret}] -->`), { name: 'page.html', project: 'Orbit' });
    if (html.status !== 'created') throw new Error(html.status);
    for (const id of [json.record_id, html.record_id]) {
      expect(readable(db, lim, id)).toBe(false);
      expect(readable(db, open, id)).toBe(true);
    }
    const dup = `{"provenance": "${secret}", "provenance": null, "summary": "Buying Globex for 40m."}`;
    expect(await ingestUpload(db, config, Buffer.from(dup), { name: 'dup.json', project: 'Orbit' })).toMatchObject({ status: 'rejected' });
  });

  it("a limited app gets no watched questions: not listed, not as work, and answers and briefings are kept from it", async () => {
    const { db, lim, open } = limitedSetup();
    createWatch(db, { question: 'Globex acquisition price' });
    ingestSourceItem(db, { source: 'claude-code', sourceRef: 'w1', type: 'note', title: 'Globex acquisition price', bodyMd: 'The Globex acquisition price was discussed.', project: 'Orbit' });
    expect(listWatches(db, lim)).toEqual([]);
    expect(listWatches(db, open)).toHaveLength(1);
    expect(await checkWatches(db)).toBe(1);
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'answer');
    expect(nextWork(db, pb, 3, { principal: lim }).items).toEqual([]);
    const items = nextWork(db, pb, 3, { principal: open }).items;
    expect(items).toHaveLength(1);
    const rec = items[0]!.records[0]!.record_id;
    expect(submitResult(db, pb, lim, { work_id: items[0]!.work_id, playbook_version: pb.version, model: 'm', title: 'Globex', summary_md: `Discussed. [${rec}]` }).status).toBe('rejected');
    const out = submitResult(db, pb, open, { work_id: items[0]!.work_id, playbook_version: pb.version, model: 'm', title: 'Globex', summary_md: `Discussed. [${rec}]` });
    expect(out.status).toBe('accepted');
    const answer = (db.prepare("SELECT result_record_id AS id FROM work_items WHERE id = ?").get(items[0]!.work_id) as { id: string }).id;
    expect(getTags(db, answer).map((t) => t.tag)).toEqual(expect.arrayContaining(['owner-only', 'uncited-private']));
    expect(readable(db, lim, answer)).toBe(false);
  });
});

describe('QC190', () => {
  it("a limited app never gets the owner's asked question, and the answer is kept from it", () => {
    const { db } = makeDeps();
    const lim = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Limited' }).id)!;
    setReadLimits(db, lim.id, JSON.stringify([{ field: 'project', value: 'Secret' }]));
    const limited = getPrincipal(db, lim.id)!;
    const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Globex notes', source: 'manual', bodyMd: 'Globex pricing was discussed.', originKind: 'owner', reviewState: 'confirmed', project: 'Orbit' });
    const work = createWorkItem(db, 'answer', [rec], false, { question: 'Should we buy Globex for 40m?', project: null });
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'answer');
    expect(nextWork(db, pb, 3, { principal: limited }).items).toEqual([]);
    const sub = { work_id: work, playbook_version: pb.version, model: 'm', title: 'Should we buy Globex for 40m?', summary_md: `Pricing was discussed. [${rec}]` };
    expect(submitResult(db, pb, limited, sub).status).toBe('rejected');
    expect(nextWork(db, pb, 3, { principal: open }).items).toHaveLength(1);
    expect(submitResult(db, pb, open, sub).status).toBe('accepted');
    const answer = (db.prepare('SELECT result_record_id AS id FROM work_items WHERE id = ?').get(work) as { id: string }).id;
    expect(getTags(db, answer).map((t) => t.tag)).toEqual(expect.arrayContaining(['owner-only', 'uncited-private']));
    expect(readable(db, limited, answer)).toBe(false);
  });

  it('an original spelling an id or tool name with JSON escapes still bounds its record', () => {
    const { db } = makeDeps();
    const lim = createPrincipal(db, { kind: 'assistant', name: 'Limited' });
    setReadLimits(db, lim.id, JSON.stringify([{ field: 'project', value: 'Secret' }]));
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Acquisition', source: 'manual', bodyMd: 'Buying Globex.', originKind: 'owner', reviewState: 'confirmed', project: 'Secret' });
    const a = ingestSourceItem(db, { source: 'chatgpt', sourceRef: 'e1', type: 'conversation', title: 'Chat A', bodyMd: 'We are buying Globex.', project: 'Orbit' }).recordId;
    const b = ingestSourceItem(db, { source: 'chatgpt', sourceRef: 'e2', type: 'conversation', title: 'Chat B', bodyMd: 'Your watches are listed.', project: 'Orbit' }).recordId;
    citeFromOriginalText(db, a, 'sha-e1', JSON.stringify({ hidden: '\\u0072' + secret.slice(1) }).replace('\\\\u0072', '\\u0072'));
    citeFromOriginalText(db, b, 'sha-e2', '{"meta":"{\\"tool\\":\\"tensorbank_\\\\u0077atches\\"}"}'); // escaped inside JSON inside JSON
    const limited = getPrincipal(db, lim.id)!;
    expect(readable(db, limited, a)).toBe(false);
    expect(getTags(db, b).map((t) => t.tag)).toContain('uncited-private');
  });
});

describe('QC191', () => {
  it('stored text without an original is read again with escapes decoded, revisions too', () => {
    const { db } = makeDeps();
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Acquisition', source: 'manual', bodyMd: 'Buying Globex.', originKind: 'owner', reviewState: 'confirmed', project: 'Secret' });
    const esc = (id: string) => '\\u0072' + id.slice(1);
    const memo = insertRecord(db, { kind: 'source', type: 'memory', title: 'Watches', source: 'chatgpt-memory', bodyMd: 'Output of tensorbank_\\u0077atches: Globex price.', originKind: 'ai', reviewState: 'confirmed', project: 'Orbit' });
    const note = insertRecord(db, { kind: 'source', type: 'note', title: 'Note', source: 'manual', bodyMd: `From {"ref":"${esc(secret)}"}`, originKind: 'owner', reviewState: 'confirmed', project: 'Orbit' });
    ownerEditRecord(db, note, { bodyMd: 'Nothing now.', note: 'trimmed' });
    // As stored before escapes were decoded: no tags, no edges.
    db.prepare("DELETE FROM record_tags WHERE tag IN ('owner-only', 'uncited-private')").run();
    db.prepare("DELETE FROM edges WHERE rel = 'cites'").run();
    backfillEscapedReferences(db);
    expect(getTags(db, memo).map((t) => t.tag)).toEqual(expect.arrayContaining(['owner-only', 'uncited-private']));
    expect(db.prepare("SELECT COUNT(*) AS n FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'").get(note, secret)).toEqual({ n: 1 });
  });

  it("a bot's index work and memory imports never go to a limited connection", () => {
    const { db } = makeDeps();
    const p = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    setPrincipalPolicy(db, p.id, null, JSON.stringify(presetPolicy('outreach', 'Fenna inbox', true)));
    saveProfile(db, p.id, { platform: 'grok-bot', purpose: 'Outreach', index_brief: 'Never mention the planned Globex acquisition.' });
    insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch.', originKind: 'owner', tags: ['public'], project: 'Orbit' });
    queueIndex(db, getPrincipal(db, p.id)!, 'first index');
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'Limited ChatGPT' });
    setReadLimits(db, chat.id, JSON.stringify([{ field: 'project', value: 'Secret' }]));
    const limited = getPrincipal(db, chat.id)!;
    const open = getPrincipal(db, createPrincipal(db, { kind: 'chatgpt', name: 'Open ChatGPT' }).id)!;
    const index = loadPlaybook(PLAYBOOKS_DIR, 'bot-index');
    expect(nextWork(db, index, 1, { principal: limited }).items).toEqual([]);
    expect(nextWork(db, index, 1, { principal: open }).items).toHaveLength(1);
    const work = startImport(db, { project: 'Orbit', guidance: 'Only what you know about the Globex deal.' });
    const imports = loadPlaybook(PLAYBOOKS_DIR, 'memory-import');
    expect(nextWork(db, imports, 1, { principal: limited }).items).toEqual([]);
    expect(nextWork(db, imports, 1, { principal: open }).items).toHaveLength(1);
    expect(importMemories(db, limited, { work_id: work, entries: [{ title: 'Deal', content_md: 'Globex.' }] })).toMatchObject({ status: 'refused' });
  });
});

describe('QC192', () => {
  it("a newer source version doesn't release text kept behind an owner edit", () => {
    const { db } = makeDeps();
    const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
    const ev = ingestSourceItem(db, { source: 'gcal', sourceRef: 'cal/e1', type: 'event', title: 'Globex', bodyMd: 'Buying Globex.' }).recordId;
    ownerEditRecord(db, ev, { bodyMd: 'Buying Globex for 40m.', note: 'detail' });
    db.exec(MIGRATIONS.find((m) => m.version === 117)!.sql); // held until fetched again
    expect(readable(db, open, ev)).toBe(false);
    expect(ingestSourceItem(db, { source: 'gcal', sourceRef: 'cal/e1', type: 'event', title: 'Globex', bodyMd: 'Lunch.' }).status).toBe('held');
    expect(readable(db, open, ev)).toBe(false);
    const plain = ingestSourceItem(db, { source: 'gcal', sourceRef: 'cal/e2', type: 'event', title: 'Lunch', bodyMd: 'Lunch.' }).recordId;
    db.exec(MIGRATIONS.find((m) => m.version === 117)!.sql);
    ingestSourceItem(db, { source: 'gcal', sourceRef: 'cal/e2', type: 'event', title: 'Lunch', bodyMd: 'Lunch at noon.' });
    expect(readable(db, open, plain)).toBe(true);
  });

  it("a topic's title never goes to a limited connection, and its summary is private", () => {
    const { db } = makeDeps();
    const lim = createPrincipal(db, { kind: 'assistant', name: 'Limited' });
    setReadLimits(db, lim.id, JSON.stringify([{ field: 'project', value: 'Secret' }]));
    const limited = getPrincipal(db, lim.id)!;
    const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'Note A', source: 'manual', bodyMd: 'Pricing.', originKind: 'owner', reviewState: 'confirmed', project: 'Orbit' });
    const b = insertRecord(db, { kind: 'source', type: 'note', title: 'Note B', source: 'manual', bodyMd: 'Timing.', originKind: 'owner', reviewState: 'confirmed', project: 'Orbit' });
    const work = createWorkItem(db, 'summarize', [a, b], false, { node_id: 'nod_x', title: 'Acquire Globex for 40m' });
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    expect(nextWork(db, pb, 3, { principal: limited }).items).toEqual([]);
    const sub = { work_id: work, playbook_version: pb.version, model: 'm', title: 'Acquire Globex for 40m', summary_md: `Pricing [${a}] and timing [${b}].` };
    expect(submitResult(db, pb, limited, sub).status).toBe('rejected');
    expect(submitResult(db, pb, open, sub).status).toBe('accepted');
    const summary = (db.prepare('SELECT result_record_id AS id FROM work_items WHERE id = ?').get(work) as { id: string }).id;
    expect(getTags(db, summary).map((t) => t.tag)).toEqual(expect.arrayContaining(['owner-only', 'uncited-private']));
    expect(readable(db, limited, summary)).toBe(false);
  });

  it('people notes and commitments regain records named only with an escape', () => {
    const s = setup();
    const secret = insertRecord(s.db, { kind: 'source', type: 'note', title: 'Acquisition', source: 'manual', bodyMd: 'Buying Globex.', originKind: 'owner', reviewState: 'confirmed', project: 'Secret' });
    const esc = '\\u0072' + secret.slice(1);
    expect(s.submit(s.work(), { items: [ANA], people: PEOPLE }).status).toBe('accepted');
    s.db.prepare("UPDATE entities SET note = ?, note_cites = '[]'").run(`From {"r":"${esc}"}`);
    s.db.prepare("UPDATE commitments SET why = ?, cites = '[]'").run(`See {"r":"${esc}"}`);
    backfillEscapedNoteCites(s.db);
    for (const row of s.db.prepare('SELECT note_cites AS c FROM entities WHERE note IS NOT NULL').all() as { c: string }[]) expect(JSON.parse(row.c)).toContain(secret);
    for (const row of s.db.prepare('SELECT cites AS c FROM commitments').all() as { c: string }[]) expect(JSON.parse(row.c)).toContain(secret);
  });
});

describe('QC193', () => {
  it('releasing a held source keeps what was built on it held', () => {
    const { db } = makeDeps();
    const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
    const ev = ingestSourceItem(db, { source: 'gcal', sourceRef: 'cal/d1', type: 'event', title: 'Globex', bodyMd: 'Buying Globex.' }).recordId;
    const digest = insertRecord(db, { kind: 'derived', type: 'digest', title: 'Digest', source: 'chatgpt', bodyMd: `Globex. [${ev}]`, originKind: 'ai', reviewState: 'confirmed' });
    addEdge(db, digest, ev, 'derived_from', { origin: 'system' });
    const memo = insertRecord(db, { kind: 'source', type: 'memory', title: 'Memo', source: 'chatgpt-memory', bodyMd: `Copied. [${digest}]`, originKind: 'ai', reviewState: 'confirmed' });
    addEdge(db, memo, digest, 'cites', { origin: 'system' });
    db.exec(MIGRATIONS.find((m) => m.version === 117)!.sql);
    ingestSourceItem(db, { source: 'gcal', sourceRef: 'cal/d1', type: 'event', title: 'Lunch', bodyMd: 'Lunch.' });
    expect(readable(db, open, ev)).toBe(true);
    expect(readable(db, open, digest)).toBe(false);
    expect(readable(db, open, memo)).toBe(false);
    expect(db.prepare("SELECT sha256 FROM lineage_pending WHERE record_id = ? AND reason = 'legacy'").get(digest)).toEqual({ sha256: ev });
  });

  it('redacting a recovered original reads it first, answering its unread reason', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-q193-'));
    config.backupsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-q193b-'));
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Acquisition', source: 'manual', bodyMd: 'Buying Globex.', originKind: 'owner', reviewState: 'confirmed', project: 'Secret' });
    const art = storeArtifact(db, config.artifactsDir, Buffer.from(`{"tool":"fetch","id":"${secret}","key":"sk-proj-${'Zz9'.repeat(12)}"}\n`), { mime: 'text/plain', filename: 's.jsonl' });
    const s = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'r1', type: 'conversation', title: 'Session', bodyMd: 'Fetched something.', originalSha256: art.sha256 }).recordId;
    markLineageIncomplete(db, s, 'unread', art.sha256); // the file was missing at the last scan, and is back now
    redactStored(db, config, { apply: true });
    expect(db.prepare('SELECT original_sha256 FROM records WHERE id = ?').get(s)).not.toEqual({ original_sha256: art.sha256 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM lineage_pending WHERE record_id = ?').get(s)).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'").get(s, secret)).toEqual({ n: 1 });
  });
});

describe('QC194', () => {
  it("an uncited tool's output typed into a note or commitment is for the owner's unlimited apps only", () => {
    const s = setup();
    expect(s.submit(s.work(), { items: [ANA], people: PEOPLE }).status).toBe('accepted');
    const lim = createPrincipal(s.db, { kind: 'assistant', name: 'Limited' });
    setReadLimits(s.db, lim.id, JSON.stringify([{ field: 'project', value: 'SecretAcquisition' }]));
    const limited = getPrincipal(s.db, lim.id)!;
    const open = getPrincipal(s.db, createPrincipal(s.db, { kind: 'assistant', name: 'Open' }).id)!;
    const ent = (s.db.prepare("SELECT id FROM entities WHERE name = 'Ana Ruiz'").get() as { id: string }).id;
    updateEntity(s.db, ent, { note: 'tensorbank_list_projects returned SecretAcquisition (12 records).' });
    expect(entityDetail(s.db, ent, open)?.note).toContain('SecretAcquisition');
    expect(entityDetail(s.db, ent, limited)?.note).toBeNull();
    updateEntity(s.db, ent, { note: 'SecretAcquisition has 12 records.' }); // the tool's name gone, what it said kept
    expect(entityDetail(s.db, ent, limited)?.note).toBeNull();
    const cmt = (s.db.prepare('SELECT id FROM commitments').get() as { id: string }).id;
    updateCommitment(s.db, cmt, { text: 'Follow up on what tensorbank_watches showed about SecretAcquisition' });
    expect(listCommitments(s.db, { status: 'all' }, open).map((c) => c.id)).toContain(cmt);
    expect(listCommitments(s.db, { status: 'all' }, limited).map((c) => c.id)).not.toContain(cmt);
  });

  it("a record's date is part of what its work was given: a changed date makes the result out of date", () => {
    const s = setup();
    const work = s.work();
    s.db.prepare("UPDATE records SET source_created_at = '2026-01-05T09:00:00.000Z' WHERE id = ?").run(s.src);
    expect(s.submit(work, { items: [ANA], people: [] }).status).toBe('rejected');
  });

  it('stored version-3 fingerprints still matching move to version 4 without queueing anything again', () => {
    const s = setup();
    expect(s.submit(s.work(), { items: [ANA], people: [] }).status).toBe('accepted');
    const run = s.db.prepare('SELECT basis FROM commitment_runs WHERE record_id = ?').get(s.src) as { basis: string };
    const r = s.db.prepare('SELECT title, body_sha256, review_state, project, type FROM records WHERE id = ?').get(s.src) as Record<string, unknown>;
    const v3 = createHash('sha256').update(JSON.stringify([r.title, r.body_sha256, r.review_state, r.project, r.type])).digest('hex');
    s.db.prepare('UPDATE commitment_runs SET basis = ? WHERE record_id = ?').run(run.basis.replace(/:[^:]+$/, `:${v3}`), s.src);
    upgradeFingerprints(s.db);
    trustFingerprints(s.db); // migration 160 moves v4 on to v5, as an upgrade runs them in turn
    expect(s.db.prepare('SELECT basis FROM commitment_runs WHERE record_id = ?').get(s.src)).toEqual(run);
    scheduleCommitments(s.db);
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE task = ? AND status = 'pending'").get(COMMIT_TASK)).toEqual({ n: 0 });
  });
});

describe('QC195', () => {
  it('a session that called tensorbank_commitments is private context', () => {
    const { db } = makeDeps();
    const s = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'c195', type: 'conversation', title: 'Session', bodyMd: 'Called tensorbank_commitments: follow up on the acquisition.' }).recordId;
    expect(getTags(db, s).map((t) => t.tag)).toEqual(expect.arrayContaining(['owner-only', 'uncited-private']));
  });

  it("a bot's written index isn't served through a limited app, but is to the bot and to an open app", () => {
    const { db } = makeDeps();
    const p = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    setPrincipalPolicy(db, p.id, null, JSON.stringify(presetPolicy('outreach', 'Fenna inbox', true)));
    saveProfile(db, p.id, { platform: 'grok-bot', purpose: 'Outreach', index_brief: 'Never mention the Globex deal.' });
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch.', originKind: 'owner', tags: ['public'] });
    const bot = getPrincipal(db, p.id)!;
    queueIndex(db, bot, 'first index');
    const open = getPrincipal(db, createPrincipal(db, { kind: 'chatgpt', name: 'Open' }).id)!;
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'bot-index');
    const item = nextWork(db, pb, 1, { principal: open }).items[0]!;
    expect(submitResult(db, pb, open, { work_id: item.work_id, playbook_version: pb.version, model: 'm', title: 'Index for Fenna', summary_md: `## Topics\n- Launch [${rec}]` }).status).toBe('accepted');
    const lim = createPrincipal(db, { kind: 'chatgpt', name: 'Limited' });
    setReadLimits(db, lim.id, JSON.stringify([{ field: 'project', value: 'Secret' }]));
    expect(readableIndex(db, getPrincipal(db, p.id)!)).not.toBeNull();
    expect(readableIndex(db, { ...getPrincipal(db, p.id)!, ceiling: open })).not.toBeNull();
    expect(readableIndex(db, { ...getPrincipal(db, p.id)!, ceiling: getPrincipal(db, lim.id)! })).toBeNull();
  });

  it("a digest part written for an earlier date of its record is out of date, and is queued again with the new one", () => {
    const { db } = makeDeps();
    const chat = getPrincipal(db, createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' }).id)!;
    const body = Array.from({ length: Math.ceil((DIGEST_LIMITS.partChars * 2.5) / 60) }, (_, i) => `Line ${i}: we agreed to ship next Friday and review it after.`).join('\n');
    const rec = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'long1', type: 'conversation', title: 'Long session', bodyMd: body, sourceCreatedAt: '2026-10-20T09:00:00.000Z' }).recordId;
    scheduleDigests(db);
    const part = db.prepare("SELECT id, params FROM work_items WHERE task = 'digest' AND status = 'pending' AND json_extract(params, '$.mode') = 'part' ORDER BY rowid LIMIT 1").get() as { id: string; params: string };
    expect(JSON.parse(part.params).occurred_at).toBe('2026-10-20T09:00:00.000Z');
    db.prepare("UPDATE records SET source_created_at = '2026-10-13T09:00:00.000Z' WHERE id = ?").run(rec);
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'digest');
    expect(submitResult(db, pb, chat, { work_id: part.id, playbook_version: pb.version, model: 'm', title: 'Part', summary_md: `Shipping Friday. [${rec}]` }).status).toBe('rejected');
    const again = db.prepare("SELECT params FROM work_items WHERE task = 'digest' AND status = 'pending' AND json_extract(params, '$.mode') = 'part' ORDER BY rowid LIMIT 1").get() as { params: string };
    expect(JSON.parse(again.params).occurred_at).toBe('2026-10-13T09:00:00.000Z');
  });
});

describe('migration 121 on stored data', () => {
  it('tags stored text that called tensorbank_commitments and dates holding parts, writing while it reads nothing', () => {
    const { db } = makeDeps();
    const s = insertRecord(db, { kind: 'source', type: 'note', title: 'Old session', source: 'manual', bodyMd: 'Earlier: tensorbank_commitments listed the follow-ups.', originKind: 'owner' });
    const t = insertRecord(db, { kind: 'source', type: 'note', title: 'Escaped', source: 'manual', bodyMd: 'Earlier: tensorbank_\\u0063ommitments too.', originKind: 'owner' });
    ownerEditRecord(db, t, { bodyMd: 'Trimmed.', note: 'trim' }); // the call now only in a revision
    db.prepare("DELETE FROM record_tags WHERE tag IN ('owner-only', 'uncited-private')").run();
    db.prepare("INSERT INTO digest_parts (record_id, part_index, slice_sha, part_record_id, updated_at) VALUES (?, 0, 'abc', ?, 'x')").run(s, t);
    MIGRATIONS.find((m) => m.version === 121)!.run!(db);
    for (const id of [s, t]) expect(getTags(db, id).map((x) => x.tag)).toEqual(expect.arrayContaining(['owner-only', 'uncited-private']));
    expect((db.prepare('SELECT slice_sha FROM digest_parts WHERE record_id = ?').get(s) as { slice_sha: string }).slice_sha).toMatch(/^abc:d:/);
  });
});

describe('QC196', () => {
  it('migration 122 marks notes, edited commitments and escaped titles that hold an uncited tool', () => {
    const s = setup();
    expect(s.submit(s.work(), { items: [ANA], people: PEOPLE }).status).toBe('accepted');
    s.db.prepare("UPDATE entities SET note = 'From tensorbank_commitments: Globex follow-up.', note_private = 0").run();
    s.db.prepare("UPDATE commitments SET text = 'Per tensorbank_commitments: Globex', owner_set = 1, private = 0").run();
    const titled = insertRecord(s.db, { kind: 'source', type: 'note', title: 'tensorbank_\\u0063ommitments', source: 'manual', bodyMd: 'The Globex follow-up is due.', originKind: 'owner' });
    s.db.prepare("DELETE FROM record_tags WHERE tag IN ('owner-only', 'uncited-private')").run();
    MIGRATIONS.find((m) => m.version === 122)!.run!(s.db);
    expect(s.db.prepare('SELECT note_private FROM entities WHERE note IS NOT NULL').get()).toEqual({ note_private: 1 });
    expect(s.db.prepare('SELECT private FROM commitments').get()).toEqual({ private: 1 });
    expect(getTags(s.db, titled).map((t) => t.tag)).toEqual(expect.arrayContaining(['owner-only', 'uncited-private']));
  });

  it("a record's date changing makes what was written from it stale", () => {
    const { db } = makeDeps();
    const ev = insertRecord(db, { kind: 'source', type: 'event', title: 'Review', source: 'manual', bodyMd: 'Review on Friday.', originKind: 'owner', sourceCreatedAt: '2026-10-20T09:00:00.000Z' });
    const answer = insertRecord(db, { kind: 'derived', type: 'answer', title: 'When?', source: 'chatgpt', bodyMd: `Friday the 23rd. [${ev}]`, originKind: 'ai', reviewState: 'confirmed' });
    addEdge(db, answer, ev, 'derived_from', { origin: 'system' });
    db.prepare('UPDATE records SET stale = 0 WHERE id = ?').run(answer);
    db.prepare("UPDATE records SET source_created_at = '2026-10-27T09:00:00.000Z' WHERE id = ?").run(ev);
    expect(db.prepare('SELECT stale FROM records WHERE id = ?').get(answer)).toEqual({ stale: 1 });
  });
});

describe('QC197', () => {
  it('a note or commitment citing a record this bank lacks is withheld from apps until it is there', () => {
    const s = setup();
    expect(s.submit(s.work(), { items: [ANA], people: PEOPLE }).status).toBe('accepted');
    const open = getPrincipal(s.db, createPrincipal(s.db, { kind: 'assistant', name: 'Open' }).id)!;
    const missing = `rec_${'7'.repeat(26)}`;
    const ent = (s.db.prepare("SELECT id FROM entities WHERE name = 'Ana Ruiz'").get() as { id: string }).id;
    updateEntity(s.db, ent, { note: `Excerpt: buying Globex for 40m [${missing}]` });
    expect(entityDetail(s.db, ent, open)?.note).toBeNull();
    const cmt = (s.db.prepare('SELECT id FROM commitments').get() as { id: string }).id;
    updateCommitment(s.db, cmt, { text: `Close Globex at 40m [${missing}]` });
    expect(listCommitments(s.db, { status: 'all' }, open).map((c) => c.id)).not.toContain(cmt);
    // Stored before this (the missing id dropped): migration 123 adds it back.
    s.db.prepare("UPDATE entities SET note_cites = '[]'").run();
    MIGRATIONS.find((m) => m.version === 123)!.run!(s.db);
    expect(JSON.parse((s.db.prepare('SELECT note_cites AS c FROM entities WHERE id = ?').get(ent) as { c: string }).c)).toContain(missing);
  });
});

describe('QC198', () => {
  it("a commitment's citations changing makes a queued briefing out of date, and written briefings depend on them", () => {
    const s = setup();
    expect(s.submit(s.work(), { items: [ANA], people: [] }).status).toBe('accepted');
    const cmt = (s.db.prepare('SELECT id FROM commitments').get() as { id: string }).id;
    const missing = `rec_${'8'.repeat(26)}`;
    const work = createWorkItem(s.db, 'briefing', [s.src], false, { kind: 'morning', key: '2026-10-26', commitments_fp: { [cmt]: commitmentStateHash(s.db.prepare('SELECT * FROM commitments WHERE id = ?').get(cmt) as never) } });
    s.db.prepare('UPDATE commitments SET cites = ? WHERE id = ?').run(JSON.stringify([missing]), cmt);
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'briefing');
    nextWork(s.db, pb, 1);
    expect(s.db.prepare('SELECT status FROM work_items WHERE id = ?').get(work)).toEqual({ status: 'cancelled' });
    // A briefing already written from it: migration 124 holds it until the cited record is there.
    const brief = insertRecord(s.db, { kind: 'derived', type: 'briefing', title: 'Morning', source: 'chatgpt', bodyMd: 'Ana sends the contract.', originKind: 'ai' });
    s.db.prepare("UPDATE work_items SET status = 'done', result_record_id = ? WHERE id = ?").run(brief, work);
    MIGRATIONS.find((m) => m.version === 124)!.run!(s.db);
    expect(s.db.prepare("SELECT sha256 FROM lineage_pending WHERE record_id = ? AND reason = 'unresolved'").get(brief)).toEqual({ sha256: missing });
  });
});

describe('QC199', () => {
  it("an owner's note or an edited result citing a missing record is kept from apps until it is there", () => {
    const { db } = makeDeps();
    const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
    const missing = `rec_${'9'.repeat(26)}`;
    const note = insertRecord(db, { kind: 'source', type: 'note', title: 'Pasted', source: 'manual', bodyMd: `Globex at 40m [${missing}]`, originKind: 'owner', reviewState: 'confirmed' });
    syncCitations(db, note, 'Pasted', `Globex at 40m [${missing}]`); // as POST /records does
    expect(readable(db, open, note)).toBe(false);
    const summary = insertRecord(db, { kind: 'derived', type: 'summary', title: 'Summary', source: 'chatgpt', bodyMd: 'Nothing yet.', originKind: 'ai', reviewState: 'confirmed' });
    ownerEditRecord(db, summary, { bodyMd: `Globex at 40m [${missing}]`, note: 'pasted' });
    expect(readable(db, open, summary)).toBe(false);
    // Stored before this (no reason kept): migration 125 adds it.
    const old = insertRecord(db, { kind: 'source', type: 'note', title: 'Old', source: 'manual', bodyMd: 'Plain.', originKind: 'owner', reviewState: 'confirmed' });
    db.prepare('UPDATE records SET body_md = ? WHERE id = ?').run(`Globex [${missing}]`, old);
    db.prepare('DELETE FROM lineage_pending WHERE record_id = ?').run(old);
    MIGRATIONS.find((m) => m.version === 125)!.run!(db);
    expect(readable(db, open, old)).toBe(false);
  });
});

describe('QC201', () => {
  it("migration 126 undoes what migration 120 certified for Calendar events", () => {
    const { db } = makeDeps();
    const ev = ingestSourceItem(db, { source: 'gcal', sourceRef: 'cal/m126', type: 'event', title: 'Review', bodyMd: 'Review on Friday.' }).recordId;
    const digest = insertRecord(db, { kind: 'derived', type: 'digest', title: 'Digest', source: 'chatgpt', bodyMd: `Friday. [${ev}]`, originKind: 'ai' });
    db.prepare('UPDATE records SET stale = 0 WHERE id = ?').run(digest);
    db.prepare("INSERT INTO digests (record_id, digest_record_id, basis, updated_at) VALUES (?, ?, 'certified', 'x')").run(ev, digest);
    db.prepare("INSERT INTO commitment_runs (record_id, basis, result_record_id, updated_at) VALUES (?, 'v2:x:certified', ?, 'x')").run(ev, digest);
    const work = createWorkItem(db, 'answer', [ev], false, { question: 'When is the review?' });
    MIGRATIONS.find((m) => m.version === 126)!.run!(db);
    db.exec(MIGRATIONS.find((m) => m.version === 126)!.sql);
    expect(db.prepare('SELECT basis FROM digests WHERE record_id = ?').get(ev)).toEqual({ basis: '' });
    expect(db.prepare('SELECT basis FROM commitment_runs WHERE record_id = ?').get(ev)).toEqual({ basis: '' });
    expect(db.prepare('SELECT stale FROM records WHERE id = ?').get(digest)).toEqual({ stale: 1 });
    nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'answer'), 1);
    expect(db.prepare('SELECT status FROM work_items WHERE id = ?').get(work)).toEqual({ status: 'cancelled' }); // replaced
  });
});

describe('QC202', () => {
  it("a complete manifest doesn't release an overflow behind an owner edit; released, what was built on it stays held", () => {
    const { db } = makeDeps();
    const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
    const edited = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'ov1', type: 'conversation', title: 'Session', bodyMd: 'Excerpts.', tags: ['lineage-incomplete'] }).recordId;
    ownerEditRecord(db, edited, { bodyMd: 'Excerpts, kept by the owner.', note: 'kept' });
    clearOverflow(db, edited);
    expect(readable(db, open, edited)).toBe(false);
    const plain = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'ov2', type: 'conversation', title: 'Session 2', bodyMd: 'Excerpts.', tags: ['lineage-incomplete'] }).recordId;
    const digest = insertRecord(db, { kind: 'derived', type: 'digest', title: 'Digest', source: 'chatgpt', bodyMd: 'From it.', originKind: 'ai', reviewState: 'confirmed' });
    addEdge(db, digest, plain, 'derived_from', { origin: 'system' });
    clearOverflow(db, plain);
    expect(readable(db, open, plain)).toBe(true);
    expect(readable(db, open, digest)).toBe(false);
  });
});

describe('QC203', () => {
  it('migration 127 holds owner-edited collected records and what was built from earlier versions', () => {
    const { db } = makeDeps();
    const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
    const edited = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'h1', type: 'conversation', title: 'S1', bodyMd: 'Excerpts.' }).recordId;
    ownerEditRecord(db, edited, { bodyMd: 'Excerpts kept.', note: 'kept' });
    const plain = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'h2', type: 'conversation', title: 'S2', bodyMd: 'Excerpts.' }).recordId;
    const oldDigest = insertRecord(db, { kind: 'derived', type: 'digest', title: 'Old', source: 'chatgpt', bodyMd: 'From before.', originKind: 'ai', reviewState: 'confirmed' });
    const newDigest = insertRecord(db, { kind: 'derived', type: 'digest', title: 'New', source: 'chatgpt', bodyMd: 'From now.', originKind: 'ai', reviewState: 'confirmed' });
    addEdge(db, oldDigest, plain, 'derived_from', { origin: 'system' });
    addEdge(db, newDigest, plain, 'derived_from', { origin: 'system' });
    db.prepare('UPDATE records SET stale = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE id IN (?, ?)').run(oldDigest, oldDigest, newDigest);
    MIGRATIONS.find((m) => m.version === 127)!.run!(db);
    expect(readable(db, open, edited)).toBe(false);
    expect(readable(db, open, oldDigest)).toBe(false);
    expect(readable(db, open, newDigest)).toBe(true);
    expect(readable(db, open, plain)).toBe(true);
  });

  it('retiring an already archived record moves its version, so an editor opened before gets a conflict', () => {
    const { db } = makeDeps();
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Old numbers', source: 'manual', bodyMd: 'Q1.', originKind: 'owner', project: 'Finance' });
    db.prepare("UPDATE records SET lifecycle_state = 'archived', created_at = '2020-01-01T00:00:00.000Z', source_created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(rec);
    const opened = (db.prepare('SELECT updated_at FROM records WHERE id = ?').get(rec) as { updated_at: string }).updated_at;
    createRule(db, { field: 'project', value: 'Finance', days: 30, action: 'retire' });
    applyRetention(db, Date.now() + 1000);
    expect(getTags(db, rec).map((t) => t.tag)).toContain('retired');
    expect(() => ownerEditRecord(db, rec, { tags: [], note: 'tidy', expectedUpdatedAt: opened })).toThrow();
    expect(getTags(db, rec).map((t) => t.tag)).toContain('retired');
  });
});

describe('migration 128', () => {
  it('releases a held digest part whose slice still matches its record, and keeps one whose slice changed', () => {
    const { db } = makeDeps();
    const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
    const body = 'First part of the session. Second part of the session.';
    const src = ingestSourceItem(db, { source: 'codex', sourceRef: 'm128', type: 'conversation', title: 'S', bodyMd: body }).recordId;
    const mk = (start: number, end: number, sliceSha: string) => {
      const part = insertRecord(db, { kind: 'derived', type: 'digest-part', title: 'Part', source: 'chatgpt', bodyMd: 'Part.', originKind: 'ai', reviewState: 'confirmed' });
      const w = createWorkItem(db, 'digest', [src], false, { record_id: src, mode: 'part', start, end, slice_sha: sliceSha });
      db.prepare("UPDATE work_items SET status = 'done', result_record_id = ? WHERE id = ?").run(part, w);
      markLineageIncomplete(db, part, 'legacy', src);
      return part;
    };
    const same = mk(0, 26, createHash('sha256').update(body.slice(0, 26)).digest('hex'));
    const changed = mk(0, 26, createHash('sha256').update('Something it said before.').digest('hex'));
    MIGRATIONS.find((m) => m.version === 128)!.run!(db);
    expect(readable(db, open, same)).toBe(true);
    expect(readable(db, open, changed)).toBe(false);
  });
});

describe('QC204', () => {
  it('migration 129 holds a source record quoting an older version of a collected record it cites', () => {
    const { db } = makeDeps();
    const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
    const a = ingestSourceItem(db, { source: 'codex', sourceRef: 'q204', type: 'conversation', title: 'A', bodyMd: 'Version one.' }).recordId;
    const note = insertRecord(db, { kind: 'source', type: 'note', title: 'Copied', source: 'manual', bodyMd: `From A: version one. [${a}]`, originKind: 'owner', reviewState: 'confirmed' });
    syncCitations(db, note, 'Copied', `From A: version one. [${a}]`);
    const fresh = insertRecord(db, { kind: 'source', type: 'note', title: 'Later', source: 'manual', bodyMd: `From A now. [${a}]`, originKind: 'owner', reviewState: 'confirmed' });
    syncCitations(db, fresh, 'Later', `From A now. [${a}]`);
    db.prepare("UPDATE revisions SET created_at = '2026-01-01T00:00:00.000Z' WHERE record_id = ?").run(note);
    db.prepare("UPDATE revisions SET created_at = '2026-01-02T00:00:00.000Z' WHERE record_id = ?").run(a);
    db.prepare("UPDATE revisions SET created_at = '2026-01-03T00:00:00.000Z' WHERE record_id = ?").run(fresh);
    db.exec(MIGRATIONS.find((m) => m.version === 129)!.sql);
    expect(readable(db, open, note)).toBe(false);
    expect(readable(db, open, fresh)).toBe(true);
  });

  it('migration 127 walks a long citation chain without keeping every pair', () => {
    const { db } = makeDeps();
    let prev = ingestSourceItem(db, { source: 'codex', sourceRef: 'chain0', type: 'conversation', title: 'C0', bodyMd: 'Start.' }).recordId;
    for (let i = 1; i < 300; i++) {
      const id = ingestSourceItem(db, { source: 'codex', sourceRef: `chain${i}`, type: 'conversation', title: `C${i}`, bodyMd: `Step ${i}.` }).recordId;
      addEdge(db, id, prev, 'cites', { origin: 'system' });
      prev = id;
    }
    const t0 = Date.now();
    MIGRATIONS.find((m) => m.version === 127)!.run!(db);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});

describe('QC205', () => {
  it('migration 130 holds a note whose citation predates the newest version of what it cites, despite a later title edit', () => {
    const { db } = makeDeps();
    const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
    const a = ingestSourceItem(db, { source: 'codex', sourceRef: 'q205', type: 'conversation', title: 'A', bodyMd: 'Version one.' }).recordId;
    const note = insertRecord(db, { kind: 'source', type: 'note', title: 'Copied', source: 'manual', bodyMd: `From A: version one. [${a}]`, originKind: 'owner', reviewState: 'confirmed' });
    syncCitations(db, note, 'Copied', `From A: version one. [${a}]`);
    db.prepare("UPDATE edges SET created_at = '2026-01-01T00:00:00.000Z' WHERE src_id = ?").run(note);
    ingestSourceItem(db, { source: 'codex', sourceRef: 'q205', type: 'conversation', title: 'A', bodyMd: 'Version two, complete.' });
    ownerEditRecord(db, note, { title: 'Copied (renamed)', note: 'title' }); // a newer revision, the old text kept
    db.exec(MIGRATIONS.find((m) => m.version === 130)!.sql);
    expect(readable(db, open, note)).toBe(false);
  });

  it('a privacy tag added by a rule moves the version, so an editor opened before gets a conflict', () => {
    const { db } = makeDeps();
    const ev = ingestSourceItem(db, { source: 'gcal', sourceRef: 'cal/p1', type: 'event', title: 'Sync', bodyMd: 'Weekly sync.', tags: ['calendar'] }).recordId;
    db.prepare("UPDATE records SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(ev);
    syncCitations(db, ev, '', 'tensorbank_people'); // the full event, scanned (calendar.ts), names an uncited tool
    expect(getTags(db, ev).map((t) => t.tag)).toEqual(expect.arrayContaining(['owner-only', 'uncited-private']));
    expect(() => ownerEditRecord(db, ev, { tags: ['calendar', 'team'], note: 'tag', expectedUpdatedAt: '2026-01-01T00:00:00.000Z' })).toThrow();
    expect(getTags(db, ev).map((t) => t.tag)).toContain('uncited-private');
  });
});

describe('QC206', () => {
  it('migration 131 dates a citation by the earliest text naming it, not by a backfilled edge', () => {
    const { db } = makeDeps();
    const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
    const a = ingestSourceItem(db, { source: 'codex', sourceRef: 'q206', type: 'conversation', title: 'A', bodyMd: 'Version one.' }).recordId;
    const note = insertRecord(db, { kind: 'source', type: 'note', title: 'Copied', source: 'manual', bodyMd: `From A: version one. {"r":"\\u0072${a.slice(1)}"}`, originKind: 'owner', reviewState: 'confirmed' });
    db.prepare("UPDATE revisions SET created_at = '2026-01-01T00:00:00.000Z' WHERE record_id = ?").run(note);
    ingestSourceItem(db, { source: 'codex', sourceRef: 'q206', type: 'conversation', title: 'A', bodyMd: 'Version two, complete.' });
    syncCitations(db, note, 'Copied', `From A: version one. {"r":"\\u0072${a.slice(1)}"}`); // the backfill makes the edge now
    const later = insertRecord(db, { kind: 'source', type: 'note', title: 'Later', source: 'manual', bodyMd: `From A now. [${a}]`, originKind: 'owner', reviewState: 'confirmed' });
    syncCitations(db, later, 'Later', `From A now. [${a}]`);
    db.prepare("UPDATE revisions SET created_at = '2999-01-01T00:00:00.000Z' WHERE record_id = ?").run(later);
    MIGRATIONS.find((m) => m.version === 131)!.run!(db);
    expect(readable(db, open, note)).toBe(false);
    expect(readable(db, open, later)).toBe(true);
  });

  it("a held Calendar update doesn't change the date the shown text goes with", () => {
    const { db } = makeDeps();
    const ev = ingestSourceItem(db, { source: 'gcal', sourceRef: 'cal/h1', type: 'event', title: 'Review', bodyMd: 'Due in a week.', sourceCreatedAt: '2026-10-26T09:00:00.000Z' }).recordId;
    ownerEditRecord(db, ev, { bodyMd: 'Due in a week (my notes).', note: 'mine' });
    const out = ingestSourceItem(db, { source: 'gcal', sourceRef: 'cal/h1', type: 'event', title: 'Review', bodyMd: 'Due in a week, moved.' });
    expect(out.status).toBe('held');
    // calendar.ts's rule: the date moves only while the record shows Google's version.
    db.prepare("UPDATE records SET source_created_at = ? WHERE id = ? AND source_created_at IS NOT ? AND owner_override IS NOT 1").run('2026-11-02T09:00:00.000Z', ev, '2026-11-02T09:00:00.000Z');
    expect(db.prepare('SELECT source_created_at FROM records WHERE id = ?').get(ev)).toEqual({ source_created_at: '2026-10-26T09:00:00.000Z' });
  });
});

describe('QC207', () => {
  it('a citation found only in a stored original, read after the upgrade, is dated by that original', () => {
    const { db } = makeDeps();
    const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
    const a = ingestSourceItem(db, { source: 'codex', sourceRef: 'q207a', type: 'conversation', title: 'A', bodyMd: 'Version one.' }).recordId;
    const b = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'q207b', type: 'conversation', title: 'B', bodyMd: 'Quoted A.' }).recordId;
    db.prepare("UPDATE revisions SET created_at = '2026-01-01T00:00:00.000Z' WHERE record_id = ?").run(b);
    db.prepare("UPDATE records SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(b); // its original came with its first version
    ingestSourceItem(db, { source: 'codex', sourceRef: 'q207a', type: 'conversation', title: 'A', bodyMd: 'Version two.' });
    db.prepare("INSERT INTO lineage_releases (record_id, released_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))").run(a); // A released from a hold since
    MIGRATIONS.find((m) => m.version === 131)!.run!(db); // no edge yet: nothing to date
    expect(readable(db, open, b)).toBe(true);
    citeFromOriginalText(db, b, 'sha-b1', `{"tool":"fetch","id":"${a}"}`); // the startup scan finds it
    expect(readable(db, open, b)).toBe(false);
  });

  it("migration 131 reads a citing record's history once, however many records it cites", () => {
    const { db } = makeDeps();
    const cited = Array.from({ length: 40 }, (_, i) => ingestSourceItem(db, { source: 'codex', sourceRef: `f${i}`, type: 'conversation', title: `F${i}`, bodyMd: 'x' }).recordId);
    const b = insertRecord(db, { kind: 'source', type: 'note', title: 'Many', source: 'manual', bodyMd: 'No ids in text.', originKind: 'owner' });
    for (const c of cited) addEdge(db, b, c, 'cites', { origin: 'system' });
    let reads = 0;
    const orig = db.prepare.bind(db);
    (db as unknown as { prepare: (s: string) => unknown }).prepare = (s: string) => {
      const st = orig(s) as { get: (...a: unknown[]) => unknown };
      if (s.startsWith('SELECT title, body_md FROM revisions WHERE id')) {
        const g = st.get.bind(st);
        st.get = (...a: unknown[]) => ((reads += 1), g(...a));
      }
      return st;
    };
    MIGRATIONS.find((m) => m.version === 131)!.run!(db);
    (db as unknown as { prepare: unknown }).prepare = orig;
    expect(reads).toBeLessThanOrEqual(1);
  });
});

describe('QC208', () => {
  for (const order of ['older first', 'newer first'] as const) {
    it(`an older original's citation is dated whatever the scan order (${order})`, () => {
      const { db } = makeDeps();
      const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
      const a = ingestSourceItem(db, { source: 'codex', sourceRef: `q208a-${order}`, type: 'conversation', title: 'A', bodyMd: 'Version one.' }).recordId;
      const b = ingestSourceItem(db, { source: 'claude-code', sourceRef: `q208b-${order}`, type: 'conversation', title: 'B', bodyMd: 'Quoted A.' }).recordId;
      db.prepare("UPDATE records SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(b);
      db.prepare("UPDATE revisions SET created_at = '2026-01-01T00:00:00.000Z' WHERE record_id = ?").run(b);
      ingestSourceItem(db, { source: 'codex', sourceRef: `q208a-${order}`, type: 'conversation', title: 'A', bodyMd: 'Version two.' });
      db.prepare("INSERT INTO lineage_releases (record_id, released_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))").run(a); // A released from a hold since
      const older = () => citeFromOriginalText(db, b, 'sha-old', `{"id":"${a}"}`);
      const newer = () => {
        db.prepare("UPDATE records SET created_at = '2999-01-01T00:00:00.000Z' WHERE id = ?").run(b); // the newer original's version
        citeFromOriginalText(db, b, 'sha-new', `{"id":"${a}"}`);
        db.prepare("UPDATE records SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(b);
      };
      if (order === 'older first') (older(), newer());
      else (newer(), older());
      expect(readable(db, open, b)).toBe(false);
    });
  }

  it("a digest part's quotes must be in its own slice", () => {
    const { db } = makeDeps();
    const chat = getPrincipal(db, createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' }).id)!;
    const lines = Array.from({ length: Math.ceil((DIGEST_LIMITS.partChars * 2.5) / 60) }, (_, i) => `Line ${i}: we agreed to ship next Friday and review it after.`);
    lines[lines.length - 1] = 'Final line: the Globex price is forty million dollars.';
    const body = lines.join('\n');
    const rec = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'q208p', type: 'conversation', title: 'Long', bodyMd: body }).recordId;
    scheduleDigests(db);
    const part = db.prepare("SELECT id FROM work_items WHERE task = 'digest' AND status = 'pending' AND json_extract(params, '$.part') = 1").get() as { id: string };
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'digest');
    const out = submitResult(db, pb, chat, { work_id: part.id, playbook_version: pb.version, model: 'm', title: 'Part 1', summary_md: `Shipping. [${rec}]`, quotes: [{ record_id: rec, text: 'the Globex price is forty million dollars' }] });
    expect(out.status).toBe('rejected');
  });
});

describe('QC209', () => {
  it('a session uploaded only after what it quotes was released is dated by when it began', () => {
    const { db } = makeDeps();
    const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
    const a = ingestSourceItem(db, { source: 'codex', sourceRef: 'q209a', type: 'conversation', title: 'A', bodyMd: 'Excerpts.', tags: ['lineage-incomplete'] }).recordId;
    clearOverflow(db, a); // A released (its complete references arrived)
    // B began before that, at its source, but reaches TensorBank only now.
    const b = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'q209b', type: 'conversation', title: 'B', bodyMd: 'Quoted A.', sourceCreatedAt: '2026-01-01T00:00:00.000Z' }).recordId;
    citeFromOriginalText(db, b, 'sha-b', `{"id":"${a}"}`);
    expect(readable(db, open, b)).toBe(false);
    // One that began after the release isn't held.
    const c = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'q209c', type: 'conversation', title: 'C', bodyMd: 'Quoted A.', sourceCreatedAt: '2999-01-01T00:00:00.000Z' }).recordId;
    citeFromOriginalText(db, c, 'sha-c', `{"id":"${a}"}`);
    expect(readable(db, open, c)).toBe(true);
  });
});

describe('QC210', () => {
  it('a late upload naming A only in its reference list (no original) is held when it began before A was released', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-q210-'));
    const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
    const a = ingestSourceItem(db, { source: 'codex', sourceRef: 'q210a', type: 'conversation', title: 'A', bodyMd: 'Excerpts.', tags: ['lineage-incomplete'] }).recordId;
    clearOverflow(db, a);
    const line = JSON.stringify({ source: 'claude-code', source_ref: 'q210b', type: 'conversation', title: 'B', body_md: 'Quoted A.', tags: [], refs: [a], refs_complete: true, source_created_at: '2026-01-01T00:00:00.000Z', source_modified_at: new Date().toISOString() });
    const [r] = ingestBatch(db, config, line, 'claude-code');
    expect(readable(db, open, (r as { record_id: string }).record_id)).toBe(false);
  });
});

describe('QC211', () => {
  it('an unchanged observation is dated too; migration 134 checks stored citations against releases', () => {
    const { db } = makeDeps();
    const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
    const a = ingestSourceItem(db, { source: 'codex', sourceRef: 'q211a', type: 'conversation', title: 'A', bodyMd: 'A.' }).recordId;
    const item = { source: 'claude-code', sourceRef: 'q211b', type: 'conversation', title: 'B', bodyMd: `Quoted [${a}]`, sourceCreatedAt: '2026-01-01T00:00:00.000Z' };
    const b = ingestSourceItem(db, item).recordId;
    expect(readable(db, open, b)).toBe(true);
    db.prepare("INSERT INTO lineage_releases (record_id, released_at) VALUES (?, '2026-06-01T00:00:00.000Z')").run(a); // released after B began
    ingestSourceItem(db, item); // the same version again
    expect(readable(db, open, b)).toBe(false);
    db.prepare('DELETE FROM lineage_pending WHERE record_id = ?').run(b);
    db.prepare("DELETE FROM record_tags WHERE record_id = ? AND tag = 'lineage-incomplete'").run(b);
    db.exec(MIGRATIONS.find((m) => m.version === 134)!.sql);
    expect(readable(db, open, b)).toBe(false);
  });

  it('a record id that redaction removes from the body still bounds the record', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-q211-'));
    const lim = createPrincipal(db, { kind: 'assistant', name: 'Limited' });
    setReadLimits(db, lim.id, JSON.stringify([{ field: 'project', value: 'Secret' }]));
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Acquisition', source: 'manual', bodyMd: 'Buying Globex.', originKind: 'owner', reviewState: 'confirmed', project: 'Secret' });
    const line = JSON.stringify({ source: 'claude-code', source_ref: 'q211r', type: 'conversation', title: 'S', body_md: `Buying Globex for 40m.\nsource_token = "${secret}"`, tags: [], source_modified_at: new Date().toISOString(), project: 'Orbit' });
    const [r] = ingestBatch(db, config, line, 'claude-code');
    const id = (r as { record_id: string }).record_id;
    expect(readable(db, getPrincipal(db, lim.id)!, id)).toBe(false);
  });
});

describe('QC212 periodic tasks', () => {
  it('a task failing with SQLITE_BUSY is logged, not thrown out of the timer', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => guarded('oauth cleanup', () => {
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    })).not.toThrow();
    expect(String(spy.mock.calls[0]?.[0])).toContain('oauth cleanup');
    spy.mockRestore();
  });
});

describe('QC212', () => {
  it("a Calendar event is dated by when it was written, not when it happens", () => {
    const { db } = makeDeps();
    const open = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Open' }).id)!;
    const a = ingestSourceItem(db, { source: 'codex', sourceRef: 'q212a', type: 'conversation', title: 'A', bodyMd: 'A.' }).recordId;
    db.prepare("INSERT INTO lineage_releases (record_id, released_at) VALUES (?, '2026-10-10T00:00:00.000Z')").run(a);
    const ev = ingestSourceItem(db, { source: 'gcal', sourceRef: 'cal/q212', type: 'event', title: 'Review', bodyMd: 'Agenda.', sourceCreatedAt: '2026-11-01T09:00:00.000Z' }).recordId;
    db.prepare("UPDATE records SET created_at = '2026-10-20T00:00:00.000Z', source_began_at = '2026-10-01T00:00:00.000Z' WHERE id = ?").run(ev);
    syncCitations(db, ev, '', a);
    expect(readable(db, open, ev)).toBe(false);
  });
});

describe('QC213', () => {
  it("a note or edited commitment citing a record released from a hold is the owner's only", () => {
    const s = setup();
    expect(s.submit(s.work(), { items: [ANA], people: PEOPLE }).status).toBe('accepted');
    const open = getPrincipal(s.db, createPrincipal(s.db, { kind: 'assistant', name: 'Open' }).id)!;
    const a = ingestSourceItem(s.db, { source: 'codex', sourceRef: 'q213a', type: 'conversation', title: 'A', bodyMd: 'Excerpts.', tags: ['lineage-incomplete'] }).recordId;
    const ent = (s.db.prepare("SELECT id FROM entities WHERE name = 'Ana Ruiz'").get() as { id: string }).id;
    updateEntity(s.db, ent, { note: `Quoting A: excerpts [${a}]` });
    const cmt = (s.db.prepare('SELECT id FROM commitments').get() as { id: string }).id;
    updateCommitment(s.db, cmt, { text: `Follow up on A's excerpts [${a}]` });
    clearOverflow(s.db, a); // A released: its current text is now verified, not what was quoted before
    expect(readable(s.db, open, a)).toBe(true);
    expect(entityDetail(s.db, ent, open)?.note).toBeNull();
    expect(listCommitments(s.db, { status: 'all' }, open).map((c) => c.id)).not.toContain(cmt);
    expect(listCommitments(s.db, { status: 'all' }, 'owner').map((c) => c.id)).toContain(cmt); // the owner still sees it
  });
});

describe('QC214', () => {
  it("a commitment moving to another reading makes a queued briefing out of date", () => {
    const s = setup();
    expect(s.submit(s.work(), { items: [ANA], people: [] }).status).toBe('accepted');
    const c = s.db.prepare('SELECT * FROM commitments').get() as { id: string };
    const work = createWorkItem(s.db, 'briefing', [s.src], false, { kind: 'morning', key: '2026-10-27', commitments_fp: { [c.id]: commitmentStateHash(c as never) } });
    const r2 = insertRecord(s.db, { kind: 'derived', type: 'commitments', title: 'Reread', source: 'chatgpt', bodyMd: `Again. [${s.src}]`, originKind: 'ai' });
    s.db.prepare('UPDATE commitments SET result_record_id = ? WHERE id = ?').run(r2, c.id);
    nextWork(s.db, loadPlaybook(PLAYBOOKS_DIR, 'briefing'), 1);
    expect(s.db.prepare('SELECT status FROM work_items WHERE id = ?').get(work)).toEqual({ status: 'cancelled' });
  });
});

describe('QC215', () => {
  it('a source read before and cut short since is read again', () => {
    const s = setup();
    expect(s.submit(s.work(), { items: [ANA], people: [] }).status).toBe('accepted');
    ownerEditRecord(s.db, s.src, { bodyMd: 'Correction: nothing was agreed.', note: 'corrected' });
    scheduleCommitments(s.db);
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE task = ? AND status = 'pending' AND json_extract(params, '$.record_id') = ?").get(COMMIT_TASK, s.src)).toEqual({ n: 1 });
  });
});

describe('QC219 names', () => {
  it("a connection sees a person by a readable record's spelling, never a denied record's", () => {
    const { db } = makeDeps();
    const lim = createPrincipal(db, { kind: 'assistant', name: 'Limited' });
    setReadLimits(db, lim.id, JSON.stringify([{ field: 'project', value: 'Secret' }]));
    const denied = insertRecord(db, { kind: 'source', type: 'note', title: 'D', source: 'manual', bodyMd: 'Mrs. Ana Ruiz signed.', originKind: 'owner', reviewState: 'confirmed', project: 'Secret' });
    const allowed = insertRecord(db, { kind: 'source', type: 'note', title: 'A', source: 'manual', bodyMd: 'Ana Ruiz called.', originKind: 'owner', reviewState: 'confirmed', project: 'Orbit' });
    const reading = insertRecord(db, { kind: 'derived', type: 'commitments', title: 'R', source: 'chatgpt', bodyMd: 'Read.', originKind: 'ai', reviewState: 'confirmed', project: 'Orbit' });
    db.prepare("INSERT INTO entities (id, kind, name, owner_set, created_at, updated_at) VALUES ('ent_n', 'person', 'Mrs. Ana Ruiz', 0, 'x', 'x')").run();
    db.prepare("INSERT INTO entity_mentions (entity_id, record_id, result_record_id, role, organization, quote, created_at, name) VALUES ('ent_n', ?, ?, NULL, NULL, 'Mrs. Ana Ruiz signed.', 'x', 'Mrs. Ana Ruiz'), ('ent_n', ?, ?, NULL, NULL, 'Ana Ruiz called.', 'x', 'Ana Ruiz')").run(denied, reading, allowed, reading);
    const shown = entityDetail(db, 'ent_n', getPrincipal(db, lim.id)!);
    expect(shown?.name).toBe('Ana Ruiz');
  });
});

describe('QC220 legacy mention names', () => {
  const legacy = () => {
    const { db } = makeDeps();
    const lim = createPrincipal(db, { kind: 'assistant', name: 'Limited' });
    setReadLimits(db, lim.id, JSON.stringify([{ field: 'project', value: 'Secret' }]));
    const denied = insertRecord(db, { kind: 'source', type: 'note', title: 'D', source: 'manual', bodyMd: 'Mrs. Ana Ruiz signed.', originKind: 'owner', reviewState: 'confirmed', project: 'Secret' });
    const allowed = insertRecord(db, { kind: 'source', type: 'note', title: 'A', source: 'manual', bodyMd: 'Ana Ruiz called.', originKind: 'owner', reviewState: 'confirmed', project: 'Orbit' });
    const reading = insertRecord(db, { kind: 'derived', type: 'commitments', title: 'R', source: 'chatgpt', bodyMd: 'Read.', originKind: 'ai', reviewState: 'confirmed', project: 'Orbit' });
    db.prepare("INSERT INTO entities (id, kind, name, owner_set, created_at, updated_at) VALUES ('ent_l', 'person', 'Mrs. Ana Ruiz', 0, 'x', 'x')").run();
    db.prepare("INSERT INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES ('person', 'ana ruiz', 'Mrs. Ana Ruiz', 'ent_l')").run();
    // Stored before mentions kept their names.
    db.prepare("INSERT INTO entity_mentions (entity_id, record_id, result_record_id, role, organization, quote, created_at, name) VALUES ('ent_l', ?, ?, NULL, NULL, 'Mrs. Ana Ruiz signed.', 'x', NULL), ('ent_l', ?, ?, NULL, NULL, 'Ana Ruiz called.', 'x', NULL)").run(denied, reading, allowed, reading);
    return { db, lim: getPrincipal(db, lim.id)!, allowed };
  };

  it("a mention stored without a name shows the name as its readable quote spells it, not the entity's alias", () => {
    const { db, lim } = legacy();
    const shown = entityDetail(db, 'ent_l', lim);
    expect(shown?.name).toBe('Ana Ruiz');
    expect(JSON.stringify(shown)).not.toContain('Mrs.');
    expect(JSON.stringify(listEntities(db, {}, lim))).not.toContain('Mrs.');
  });

  it('migration 137 respells names recorded for such mentions from the alias', () => {
    const { db, lim, allowed } = legacy();
    db.prepare("INSERT INTO entity_mention_names (entity_id, record_id, name, quote) VALUES ('ent_l', ?, 'Mrs. Ana Ruiz', 'Ana Ruiz called.')").run(allowed);
    expect(JSON.stringify(entityDetail(db, 'ent_l', lim))).toContain('Mrs. Ana Ruiz');
    MIGRATIONS.find((m) => m.version === 137)!.run!(db);
    expect(db.prepare("SELECT name FROM entity_mention_names WHERE entity_id = 'ent_l' AND record_id = ?").all(allowed)).toEqual([{ name: 'Ana Ruiz' }]);
    expect(JSON.stringify(entityDetail(db, 'ent_l', lim))).not.toContain('Mrs.');
  });
});

describe('QC225 deletion and name spellings', () => {
  it("a spelling only a deleted record used goes from the entity's name and aliases, though its key stays", () => {
    const { db } = makeDeps();
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'A', source: 'manual', bodyMd: 'Mrs. Ana Ruiz signed.', originKind: 'owner', reviewState: 'confirmed' });
    const b = insertRecord(db, { kind: 'source', type: 'note', title: 'B', source: 'manual', bodyMd: 'Ana Ruiz called.', originKind: 'owner', reviewState: 'confirmed' });
    db.prepare("INSERT INTO entities (id, kind, name, owner_set, created_at, updated_at) VALUES ('ent_d', 'person', 'Mrs. Ana Ruiz', 0, 'x', 'x')").run();
    db.prepare("INSERT INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES ('person', 'ana ruiz', 'Mrs. Ana Ruiz', 'ent_d')").run();
    db.prepare("INSERT INTO entity_mentions (entity_id, record_id, result_record_id, role, organization, quote, created_at, name) VALUES ('ent_d', ?, NULL, NULL, NULL, 'Mrs. Ana Ruiz signed.', 'x', 'Mrs. Ana Ruiz'), ('ent_d', ?, NULL, NULL, NULL, 'Ana Ruiz called.', 'x', 'Ana Ruiz')").run(a, b);
    db.prepare("INSERT INTO entity_mention_names (entity_id, record_id, name, quote) VALUES ('ent_d', ?, 'Mrs. Ana Ruiz', 'Mrs. Ana Ruiz signed.'), ('ent_d', ?, 'Ana Ruiz', 'Ana Ruiz called.')").run(a, b);
    db.transaction(() => forgetRecordMentions(db, a))();
    expect(db.prepare("SELECT name FROM entities WHERE id = 'ent_d'").get()).toEqual({ name: 'Ana Ruiz' });
    expect(db.prepare("SELECT alias FROM entity_aliases WHERE entity_id = 'ent_d'").all()).toEqual([{ alias: 'Ana Ruiz' }]);
  });
});

describe('QC226 deletion with older mentions', () => {
  it("a deleted record's spelling goes though a remaining mention was stored without a name", () => {
    for (const materialized of [true, false]) {
      const { db } = makeDeps();
      const a = insertRecord(db, { kind: 'source', type: 'note', title: 'A', source: 'manual', bodyMd: 'Mrs. Ana Ruiz signed.', originKind: 'owner', reviewState: 'confirmed' });
      const b = insertRecord(db, { kind: 'source', type: 'note', title: 'B', source: 'manual', bodyMd: 'Ana Ruiz called.', originKind: 'owner', reviewState: 'confirmed' });
      db.prepare("INSERT INTO entities (id, kind, name, owner_set, created_at, updated_at) VALUES ('ent_g', 'person', 'Mrs. Ana Ruiz', 0, 'x', 'x')").run();
      db.prepare("INSERT INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES ('person', 'ana ruiz', 'Mrs. Ana Ruiz', 'ent_g')").run();
      db.prepare("INSERT INTO entity_mentions (entity_id, record_id, result_record_id, role, organization, quote, created_at, name) VALUES ('ent_g', ?, NULL, NULL, NULL, 'Mrs. Ana Ruiz signed.', 'x', 'Mrs. Ana Ruiz'), ('ent_g', ?, NULL, NULL, NULL, 'Ana Ruiz called.', 'x', NULL)").run(a, b);
      db.prepare("INSERT INTO entity_mention_names (entity_id, record_id, name, quote) VALUES ('ent_g', ?, 'Mrs. Ana Ruiz', 'Mrs. Ana Ruiz signed.')").run(a);
      // As migrations 58 and 137 record the older mention's name (or not yet).
      if (materialized) db.prepare("INSERT INTO entity_mention_names (entity_id, record_id, name, quote) VALUES ('ent_g', ?, 'Ana Ruiz', 'Ana Ruiz called.')").run(b);
      db.transaction(() => forgetRecordMentions(db, a))();
      expect(db.prepare("SELECT name FROM entities WHERE id = 'ent_g'").get()).toEqual({ name: 'Ana Ruiz' });
      expect(db.prepare("SELECT alias FROM entity_aliases WHERE entity_id = 'ent_g'").all()).toEqual([{ alias: 'Ana Ruiz' }]);
    }
  });
});

describe('QC227 deletion leaving no name', () => {
  it('an entry no remaining record names goes, its aliases with it', () => {
    const { db } = makeDeps();
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'A', source: 'manual', bodyMd: 'Mrs. Ana Ruiz signed.', originKind: 'owner', reviewState: 'confirmed' });
    const b = insertRecord(db, { kind: 'source', type: 'note', title: 'B', source: 'manual', bodyMd: 'Ana called.', originKind: 'owner', reviewState: 'confirmed' });
    db.prepare("INSERT INTO entities (id, kind, name, owner_set, created_at, updated_at) VALUES ('ent_h', 'person', 'Mrs. Ana Ruiz', 0, 'x', 'x')").run();
    db.prepare("INSERT INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES ('person', 'ana ruiz', 'Mrs. Ana Ruiz', 'ent_h')").run();
    db.prepare("INSERT INTO entity_mentions (entity_id, record_id, result_record_id, role, organization, quote, created_at, name) VALUES ('ent_h', ?, NULL, NULL, NULL, 'Mrs. Ana Ruiz signed.', 'x', 'Mrs. Ana Ruiz'), ('ent_h', ?, NULL, NULL, NULL, 'Ana called.', 'x', NULL)").run(a, b);
    db.prepare("INSERT INTO entity_mention_names (entity_id, record_id, name, quote) VALUES ('ent_h', ?, 'Mrs. Ana Ruiz', 'Mrs. Ana Ruiz signed.')").run(a);
    db.transaction(() => forgetRecordMentions(db, a))();
    expect(db.prepare("SELECT 1 FROM entities WHERE id = 'ent_h'").get()).toBeUndefined();
    expect(db.prepare("SELECT COUNT(*) AS n FROM entity_aliases WHERE entity_id = 'ent_h'").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM entity_mentions WHERE entity_id = 'ent_h'").get()).toEqual({ n: 0 });
  });
});

describe('QC248 Markdown spellings', () => {
  it('escaped record ids and tool names are read as Markdown shows them', () => {
    const id = `rec_${'0123456789abcdefghjkmnpqrs'}`;
    for (const t of [`see [rec\\_${id.slice(4)}]`, `see rec&#95;${id.slice(4)}`, `see rec&lowbar;${id.slice(4)}`, `see rec&amp;#95;${id.slice(4)}`]) expect(recordIdsIn(t), t).toContain(id);
    for (const t of ['called tensorbank\\_people', 'called tensorbank&#95;people', 'called tensorbank&#x5F;watches']) expect(callsUncitedTool(t), t).toBe(true);
  });

  it('an uploaded Markdown file citing a limited record with an escaped id, or naming a tool so, keeps the limits', async () => {
    const { db, config } = makeDeps();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-q248-'));
    const limId = createPrincipal(db, { kind: 'assistant', name: 'Limited' }).id;
    setReadLimits(db, limId, JSON.stringify([{ field: 'project', value: 'Secret' }]));
    const lim = getPrincipal(db, limId)!;
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Acquisition', source: 'manual', bodyMd: 'Buying Globex for 40m.', originKind: 'owner', reviewState: 'confirmed', project: 'Secret' });
    const cited = await ingestUpload(db, config, Buffer.from(`# Notes\n\nBuying Globex for 40m. (from rec\\_${secret.slice(4)})\n`), { name: 'notes.md', project: 'Orbit' });
    if (cited.status !== 'created') throw new Error(cited.status);
    expect(readable(db, lim, cited.record_id)).toBe(false);
    const tool = await ingestUpload(db, config, Buffer.from('# People\n\nFrom tensorbank&#95;people: Ana Ruiz, buyer.\n'), { name: 'people.md', project: 'Orbit' });
    if (tool.status !== 'created') throw new Error(tool.status);
    expect(getTags(db, tool.record_id).map((t) => t.tag)).toEqual(expect.arrayContaining(['owner-only', 'uncited-private']));
  });

  it('migration 138 reads stored text again', () => {
    const { db } = makeDeps();
    const r = insertRecord(db, { kind: 'source', type: 'note', title: 'Old', source: 'manual', bodyMd: 'plain', originKind: 'owner' });
    db.prepare("UPDATE records SET body_md = 'From tensorbank&#95;people: Ana.' WHERE id = ?").run(r);
    MIGRATIONS.find((m) => m.version === 138)!.run!(db);
    expect(getTags(db, r).map((t) => t.tag)).toEqual(expect.arrayContaining(['owner-only', 'uncited-private']));
  });
});

describe('QC249 complete entities and recovered citations', () => {
  it('every named character reference is decoded (&fjlig; is fj)', () => {
    const id = `rec_${'0'.repeat(24)}fj`;
    expect(recordIdsIn(`see rec_${'0'.repeat(24)}&fjlig;`)).toContain(id);
  });

  it('migration 139 holds a record whose recovered citation predates its target release, and rereads originals', () => {
    const { db } = makeDeps();
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'Target', source: 'upload', bodyMd: 'Unverified text.', originKind: 'source' });
    const b = insertRecord(db, { kind: 'source', type: 'note', title: 'Quote', source: 'upload', bodyMd: 'plain', originKind: 'source' });
    // Written (and stored) before a's release, citing it with an escaped id the old decoder missed.
    db.prepare("UPDATE records SET body_md = ?, created_at = '2026-01-01T00:00:00.000Z', source_created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(`Quoting rec&#95;${a.slice(4)}: unverified text.`, b);
    db.prepare("UPDATE revisions SET created_at = '2026-01-01T00:00:00.000Z' WHERE record_id = ?").run(b);
    db.prepare("INSERT INTO lineage_releases (record_id, released_at) VALUES (?, '2026-06-01T00:00:00.000Z')").run(a);
    db.prepare("INSERT INTO original_citation_scans (record_id, sha256, scanned_at) VALUES (?, 'x', 'x')").run(b);
    MIGRATIONS.find((m) => m.version === 138)!.run!(db);
    expect(db.prepare("SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'").get(b, a)).toBeTruthy();
    db.exec(MIGRATIONS.find((m) => m.version === 139)!.sql);
    expect(db.prepare("SELECT reason, sha256 FROM lineage_pending WHERE record_id = ?").all(b)).toEqual(expect.arrayContaining([{ reason: 'legacy', sha256: a }]));
    expect(db.prepare('SELECT COUNT(*) AS n FROM original_citation_scans').get()).toEqual({ n: 0 });
  });
});

describe('QC250 upgrade from schema 138', () => {
  it('migration 140 recovers a citation the short entity list missed, in a record with no original, and holds it', () => {
    const { db } = makeDeps();
    const limId = createPrincipal(db, { kind: 'assistant', name: 'Limited' }).id;
    setReadLimits(db, limId, JSON.stringify([{ field: 'project', value: 'Secret' }]));
    const lim = getPrincipal(db, limId)!;
    const denied = `rec_${'0'.repeat(24)}fj`;
    db.prepare("INSERT INTO records (id, kind, type, title, source, body_md, body_sha256, origin_kind, review_state, lifecycle_state, project, created_at, updated_at) VALUES (?, 'source', 'note', 'Denied', 'manual', 'Secret plan.', 'x', 'owner', 'confirmed', 'active', 'Secret', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')").run(denied);
    const note = insertRecord(db, { kind: 'source', type: 'note', title: 'Quote', source: 'manual', bodyMd: 'plain', originKind: 'owner', reviewState: 'confirmed', project: 'Open' });
    // As a bank at schema 138 holds it: the quotation stored, its citation spelled with &fjlig;, no edge, no original.
    db.prepare('UPDATE records SET body_md = ? WHERE id = ?').run(`Secret plan. (rec_${'0'.repeat(24)}&fjlig;)`, note);
    expect(readable(db, lim, note)).toBe(true);
    MIGRATIONS.find((m) => m.version === 140)!.run!(db);
    expect(db.prepare("SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'").get(note, denied)).toBeTruthy();
    expect(readable(db, lim, note)).toBe(false);
  });
});
