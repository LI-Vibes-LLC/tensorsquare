import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/db.js';
import { MIGRATIONS, repairLineage } from '../src/db/migrations.js';
import { agentPolicy, presetPolicy, previewPolicy } from '../src/agents.js';
import { consentPage } from '../src/auth/pages.js';
import { INDEX_LIMITS, indexStatus, indexText, markConnected, newSince, queueIndex, readableIndex, removeBot, saveProfile, scheduleIndexes, setConnectWindow, waitingBot } from '../src/botindex.js';
import { importMemories, listImports, startImport } from '../src/imports.js';
import { appSearch, readable, saveMemory } from '../src/memory.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal, listPrincipals, setPrincipalPolicy, setPrincipalStatus } from '../src/principals.js';
import { addEdge, getRecord, ingestSourceItem, insertRecord, ownerEditRecord } from '../src/records.js';
import { createWorkItem, nextWork, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

function setup() {
  const { db } = makeDeps();
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const bot = (name: string, preset: 'personal' | 'outreach', platform: 'chatgpt-dot' | 'grok-bot') => {
    const p = createPrincipal(db, { kind: 'agent', name, team: null });
    setPrincipalPolicy(db, p.id, null, JSON.stringify(presetPolicy(preset, `${name} inbox`, true)));
    saveProfile(db, p.id, { platform, purpose: `${name}'s job`, index_brief: 'Focus on launches.' });
    return getPrincipal(db, p.id)!;
  };
  const juno = bot('Juno', 'personal', 'chatgpt-dot');
  const fenna = bot('Fenna', 'outreach', 'grok-bot');
  const note = (title: string, tags: string[] = [], source = 'manual') =>
    insertRecord(db, { kind: 'source', type: 'note', title, source, bodyMd: `${title}: details about the launch.`, originKind: 'owner', project: 'Lantern', tags });
  const launch = note('Launch plan');
  const pricing = note('Pricing', ['public']);
  const health = note('Medical appointment', ['sensitive']);
  const mail = note('Inbox thread', [], 'gmail');
  return { db, chatgpt, juno, fenna, launch, pricing, health, mail };
}

const indexPb = () => loadPlaybook(PLAYBOOKS_DIR, 'bot-index');

describe('bot onboarding', () => {
  it('presets: a personal agent reads nearly everything, an outreach bot nothing sensitive', () => {
    const { db, juno, fenna, launch, health, mail } = setup();
    expect(readable(db, juno, launch)).toBe(true);
    expect(readable(db, juno, health)).toBe(true);
    expect(readable(db, juno, mail)).toBe(false); // Gmail never
    expect(readable(db, fenna, launch)).toBe(true);
    expect(readable(db, fenna, health)).toBe(false);
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(launch);
    expect(readable(db, juno, launch)).toBe(false); // rejected never
  });

  it('removing a bot revokes it, hides it, deletes its profile and index work, and keeps its saves', () => {
    const { db, fenna } = setup();
    const saved = saveMemory(db, fenna, { title: 'A lead', content_md: 'Lead details.' }) as { record_id: string };
    const work = queueIndex(db, fenna, 'first index')!;
    db.prepare("INSERT INTO oauth_clients (client_id, registration, client_name, redirect_uris, token_endpoint_auth_method, metadata, created_at) VALUES ('cli_x', 'dcr', 'x', '[]', 'none', '{}', 'x')").run();
    db.prepare("INSERT INTO oauth_tokens (token_hash, kind, client_id, principal_id, scopes, resource, family_id, expires_at, created_at) VALUES ('h', 'refresh', 'cli_x', ?, 'memory:read', 'r', 'f', 9999999999, 0)").run(fenna.id);
    expect(removeBot(db, fenna.id)).toEqual({ removed: true, saves: 1 });
    expect(listPrincipals(db).map((p) => p.id)).not.toContain(fenna.id);
    expect(getPrincipal(db, fenna.id)).toMatchObject({ status: 'disabled', name: expect.stringMatching(/^Fenna \(removed /) });
    expect(db.prepare('SELECT revoked_at FROM oauth_tokens WHERE principal_id = ?').get(fenna.id)).not.toEqual({ revoked_at: null });
    expect(db.prepare('SELECT COUNT(*) AS n FROM agent_profiles WHERE principal_id = ?').get(fenna.id)).toEqual({ n: 0 });
    expect((db.prepare('SELECT status FROM work_items WHERE id = ?').get(work) as { status: string }).status).toBe('cancelled');
    expect(getRecord(db, saved.record_id)).toBeTruthy();
    expect(setPrincipalStatus(db, fenna.id, 'active')).toBe(false); // can't be enabled again
    expect(removeBot(db, fenna.id).removed).toBe(false);
    // The name is free for a new bot.
    expect(createPrincipal(db, { kind: 'agent', name: 'Fenna' }).name).toBe('Fenna');
  });

  it('a read-only bot is told it cannot save', () => {
    const { db } = setup();
    const quiet = createPrincipal(db, { kind: 'agent', name: 'Quiet' });
    setPrincipalPolicy(db, quiet.id, null, JSON.stringify(presetPolicy('outreach', 'Quiet inbox', false)));
    expect(saveMemory(db, getPrincipal(db, quiet.id)!, { title: 'x', content_md: 'y' })).toEqual({ status: 'rejected', errors: ['This bot can read TensorBank but not save to it.'] });
  });

  it('the approval page offers the bot being connected first, then closes the window once approved', () => {
    const { db, chatgpt, fenna } = setup();
    expect(waitingBot(db)).toBeUndefined();
    setConnectWindow(db, fenna.id, 30);
    expect(waitingBot(db)).toBe(fenna.id);
    const principals = [chatgpt, { ...fenna, waiting: true }];
    const page = consentPage({ stage: 'choose', requestId: 'r', clientName: 'Grok', clientId: 'tb_dcr_x', redirectUri: 'https://grok.com/cb', scopes: ['memory:read'], principals });
    expect(page).toContain(`value="${fenna.id}" selected>Fenna (bot, connecting now)</option>`);
    // Without a window, the ChatGPT connection stays the default for ChatGPT.
    const plain = consentPage({ stage: 'choose', requestId: 'r', clientName: 'ChatGPT', clientId: 'https://chatgpt.com/oauth/client.json', redirectUri: 'https://chatgpt.com/cb', scopes: ['memory:read'], principals: [chatgpt, fenna] });
    expect(plain).toContain(`value="${chatgpt.id}" selected`);
    markConnected(db, fenna.id);
    expect(waitingBot(db)).toBeUndefined();
    expect((db.prepare('SELECT connected_at FROM agent_profiles WHERE principal_id = ?').get(fenna.id) as { connected_at: string }).connected_at).toBeTruthy();
  });
});

describe('derived records inherit their sources’ restrictions', () => {
  it('an answer built on a sensitive record is hidden wherever that record is, transitively', async () => {
    const { db, fenna, juno, launch, health, mail, chatgpt } = setup();
    const answer = insertRecord(db, { kind: 'derived', type: 'answer', title: 'When is the appointment', source: 'chatgpt', bodyMd: `Tuesday at 3. [${health}]`, originKind: 'ai' });
    addEdge(db, answer, health, 'cites', { origin: 'system' });
    const digest = insertRecord(db, { kind: 'derived', type: 'summary', title: 'Weekly digest', source: 'chatgpt', bodyMd: `Digest [${answer}] [${launch}]`, originKind: 'ai' });
    addEdge(db, digest, answer, 'derived_from', { origin: 'system' });
    addEdge(db, digest, launch, 'derived_from', { origin: 'system' });
    expect(readable(db, juno, answer)).toBe(true); // Juno may read the source, so the answer too
    expect(readable(db, fenna, answer)).toBe(false);
    expect(readable(db, fenna, digest)).toBe(false); // through the answer
    expect((await appSearch(db, fenna, 'appointment Tuesday digest', 'http://127.0.0.1:7411')).results.map((r) => r.id)).not.toContain(answer);
    expect(previewPolicy(db, agentPolicy(fenna), fenna).sample.map((s) => s.id)).not.toContain(digest);
    // Restrictions added later apply too: tag the launch plan sensitive and Juno still reads, Fenna never.
    db.prepare("DELETE FROM record_tags WHERE record_id = ? AND tag = 'sensitive'").run(health);
    expect(readable(db, fenna, digest)).toBe(true);
    db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'sensitive', 'owner', ?)").run(launch, new Date().toISOString());
    expect(readable(db, fenna, digest)).toBe(false);
    // The owner's apps: a summary of Gmail content is as unreadable as Gmail.
    const mailSummary = insertRecord(db, { kind: 'derived', type: 'summary', title: 'Inbox summary', source: 'chatgpt', bodyMd: `Mail [${mail}]`, originKind: 'ai' });
    addEdge(db, mailSummary, mail, 'derived_from', { origin: 'system' });
    expect(readable(db, chatgpt, mailSummary)).toBe(false);
  });

  it('removing a source for good leaves what was built on it unreadable, not freed', () => {
    const { db, juno, chatgpt, health } = setup();
    const answer = insertRecord(db, { kind: 'derived', type: 'answer', title: 'Appointment', source: 'chatgpt', bodyMd: `Tuesday. [${health}]`, originKind: 'ai' });
    addEdge(db, answer, health, 'cites', { origin: 'system' });
    const digest = insertRecord(db, { kind: 'derived', type: 'summary', title: 'Digest', source: 'chatgpt', bodyMd: `[${answer}]`, originKind: 'ai' });
    addEdge(db, digest, answer, 'derived_from', { origin: 'system' });
    expect(readable(db, juno, digest)).toBe(true);
    db.prepare('DELETE FROM records WHERE id = ?').run(health); // purge: its edges go with it
    expect(readable(db, juno, answer)).toBe(false);
    expect(readable(db, chatgpt, answer)).toBe(false);
    expect(readable(db, juno, digest)).toBe(false); // through the answer's surviving edge
  });

  it('a result keeps its dependency on an input that became unreadable while it was being written', () => {
    const { db, chatgpt, fenna, launch, health } = setup();
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    const work = createWorkItem(db, 'summarize', [launch, health]);
    db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'sensitive', 'owner', ?)").run(launch, new Date().toISOString());
    db.prepare('DELETE FROM record_tags WHERE record_id = ? AND tag = ?').run(health, 'sensitive');
    db.prepare("UPDATE records SET lifecycle_state = 'deleted' WHERE id = ?").run(health); // gone from apps before the submission
    const out = submitResult(db, pb, chatgpt, { work_id: work, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'Summary', summary_md: `Launch [${launch}]` });
    if (out.status !== 'accepted') throw new Error(JSON.stringify(out));
    expect(readable(db, chatgpt, out.record_id)).toBe(false); // built on a deleted record
    expect(readable(db, fenna, out.record_id)).toBe(false);
    // An input purged entirely: the result is blocked outright.
    const work2 = createWorkItem(db, 'summarize', [launch, health]);
    db.prepare('DELETE FROM records WHERE id = ?').run(health);
    const out2 = submitResult(db, pb, chatgpt, { work_id: work2, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'Summary 2', summary_md: `Launch [${launch}]` });
    if (out2.status !== 'accepted') throw new Error(JSON.stringify(out2));
    expect((db.prepare('SELECT lineage_blocked FROM records WHERE id = ?').get(out2.record_id) as { lineage_blocked: number }).lineage_blocked).toBe(1);
  });

  it('migration 18 rebuilds lost lineage from completed work and blocks what it cannot rebuild', () => {
    const { db, chatgpt, juno, launch, pricing, health } = setup();
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    // Before the upgrade: a result linked only some inputs, and another lost an input to a purge.
    const w1 = createWorkItem(db, 'summarize', [launch, health]);
    const r1 = submitResult(db, pb, chatgpt, { work_id: w1, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'One', summary_md: `[${launch}]` }) as { record_id: string };
    const w2 = createWorkItem(db, 'summarize', [pricing, launch]);
    const r2 = submitResult(db, pb, chatgpt, { work_id: w2, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'Two', summary_md: `[${pricing}]` }) as { record_id: string };
    db.prepare("DELETE FROM edges WHERE src_id = ? AND dst_id = ?").run(r1.record_id, health); // the old, partial linking
    db.prepare('DROP TRIGGER records_removed').run(); // the old trigger kept no tombstone
    db.prepare('DELETE FROM records WHERE id = ?').run(pricing);
    db.prepare('UPDATE records SET lineage_blocked = 0').run();
    // A stale derived record no work item accounts for.
    const orphan = insertRecord(db, { kind: 'derived', type: 'summary', title: 'Orphan', source: 'chatgpt', bodyMd: 'x', originKind: 'ai' });
    db.prepare('UPDATE records SET stale = 1 WHERE id = ?').run(orphan);
    expect(readable(db, juno, r2.record_id)).toBe(true); // exposed before the repair
    repairLineage(db);
    expect(db.prepare('SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ?').get(r1.record_id, health)).toBeTruthy();
    expect(readable(db, juno, r2.record_id)).toBe(false); // its purged input blocks it
    expect(readable(db, juno, orphan)).toBe(false);
    expect(readable(db, juno, r1.record_id)).toBe(true); // every input still there and readable to Juno
  });

  it('a held source version’s tags never change who may read the owner’s text, even when re-sent', () => {
    const { db, fenna } = setup();
    setPrincipalPolicy(db, fenna.id, null, JSON.stringify({ read: { team: false, allow: [{ field: 'tag', value: 'public' }], deny: [] }, write: { project: 'Fenna inbox', perHour: 60 } }));
    const bot = getPrincipal(db, fenna.id)!;
    const item = { source: 'claude-code', sourceRef: 's/1', type: 'conversation', title: 'Notes', bodyMd: 'Original.' };
    const { recordId } = ingestSourceItem(db, item);
    ownerEditRecord(db, recordId, { bodyMd: 'Private owner text.', note: 'mine' });
    expect(ingestSourceItem(db, { ...item, bodyMd: 'Changed.', tags: ['public'] }).status).toBe('held');
    expect(ingestSourceItem(db, { ...item, bodyMd: 'Changed.', tags: ['public'] }).status).toBe('unchanged'); // the retry
    expect(readable(db, bot, recordId)).toBe(false);
  });
});

describe('bot indexes', () => {
  it("are written from only the bot's records, kept apart from records, and served only to that bot", () => {
    const { db, chatgpt, juno, fenna, launch, pricing, health } = setup();
    const work = queueIndex(db, fenna, 'first index')!;
    expect(queueIndex(db, fenna, 'again')).toBe(work); // one pending build per bot
    const batch = nextWork(db, indexPb(), 1, { workId: work });
    const item = batch.items[0]!;
    expect(item.records.map((r) => r.record_id).sort()).toEqual([launch, pricing].sort()); // nothing sensitive
    expect(item.params).toMatchObject({ bot: 'Fenna', brief: 'Focus on launches.', platform: 'grok-bot' });
    expect(item.params).not.toHaveProperty('basis');
    expect(item.params).not.toHaveProperty('principal_id');

    // Citing a record outside the bot's set is refused.
    const bad = submitResult(db, indexPb(), chatgpt, { work_id: work, playbook_version: indexPb().version, model: 'gpt-6.1-sol', title: 'TensorBank index for Fenna', summary_md: `Health [${health}]` });
    expect(bad.status).toBe('rejected');
    const before = (db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n;
    const ok = submitResult(db, indexPb(), chatgpt, { work_id: work, playbook_version: indexPb().version, model: 'gpt-6.1-sol', title: 'TensorBank index for Fenna', summary_md: `## Topics\n- Launch [${launch}]` });
    expect(ok.status).toBe('accepted');
    expect((db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n).toBe(before); // not a record

    expect(readableIndex(db, fenna)).toMatchObject({ title: 'TensorBank index for Fenna', up_to_date: true });
    expect(indexText(db, fenna).text).toContain(`Launch [${launch}]`);
    expect(readableIndex(db, juno)).toBeNull(); // Juno's index is its own
    expect(indexText(db, juno).text).toContain('being prepared');
    expect(indexText(db, fenna).text).not.toContain('Medical'); // the catalog follows the policy too
  });

  it('is withheld once the bot can no longer read a record it was written from, and rebuilt', () => {
    const { db, chatgpt, fenna, launch } = setup();
    const work = queueIndex(db, fenna, 'first index')!;
    submitResult(db, indexPb(), chatgpt, { work_id: work, playbook_version: indexPb().version, model: 'gpt-6.1-sol', title: 'Index', summary_md: `Launch [${launch}]` });
    db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'sensitive', 'owner', ?)").run(launch, new Date().toISOString());
    expect(indexStatus(db, fenna).state).toBe('withheld');
    expect(readableIndex(db, fenna)).toBeNull();
    const queued = scheduleIndexes(db); // rebuilt at once (and Juno's first index)
    expect(queued).toContain(indexStatus(db, fenna).pending_work_id);
  });

  it('a changed index is rebuilt at most daily, and every index weekly', () => {
    const { db, chatgpt, fenna, launch } = setup();
    const work = queueIndex(db, fenna, 'first index')!;
    submitResult(db, indexPb(), chatgpt, { work_id: work, playbook_version: indexPb().version, model: 'gpt-6.1-sol', title: 'Index', summary_md: `Launch [${launch}]` });
    const junoWork = scheduleIndexes(db); // Juno has none yet
    expect(junoWork).toHaveLength(1);
    insertRecord(db, { kind: 'source', type: 'note', title: 'New offer', source: 'manual', bodyMd: 'A new offer.', originKind: 'owner' });
    expect(indexStatus(db, fenna).state).toBe('stale');
    expect(readableIndex(db, fenna)).toMatchObject({ up_to_date: false }); // still served: nothing it can't read
    expect(scheduleIndexes(db)).toEqual([]);
    expect(scheduleIndexes(db, Date.now() + 25 * 3600_000)).toHaveLength(1);
  });

  it('depends on every record behind the catalog, not only the records read in full', () => {
    const { db, chatgpt, fenna, launch, pricing } = setup();
    const max = INDEX_LIMITS.inputsMax;
    INDEX_LIMITS.inputsMax = 1;
    try {
      const work = queueIndex(db, fenna, 'first index')!;
      const item = nextWork(db, indexPb(), 1, { workId: work }).items[0]!;
      expect(item.records).toHaveLength(1);
      expect(item.params).not.toHaveProperty('deps');
      const read = item.records[0]!.record_id;
      const other = read === launch ? pricing : launch;
      submitResult(db, indexPb(), chatgpt, { work_id: work, playbook_version: indexPb().version, model: 'gpt-6.1-sol', title: 'Index', summary_md: `Topic [${read}]` });
      expect(readableIndex(db, fenna)).not.toBeNull();
      // The record only the catalog covered becomes sensitive: the index is withheld.
      db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'sensitive', 'owner', ?)").run(other, new Date().toISOString());
      expect(indexStatus(db, fenna).state).toBe('withheld');
      expect(readableIndex(db, fenna)).toBeNull();
    } finally {
      INDEX_LIMITS.inputsMax = max;
    }
  });

  it('the catalog never recommends rejected records, for any connection', () => {
    const { db, chatgpt, launch } = setup();
    const summary = insertRecord(db, { kind: 'derived', type: 'summary', title: 'Rejected summary', source: 'chatgpt', bodyMd: `About [${launch}]`, originKind: 'ai' });
    expect(indexText(db, chatgpt).text).toContain('Rejected summary');
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(summary);
    expect(indexText(db, chatgpt).text).not.toContain('Rejected summary');
  });

  it('a queued request whose catalog shows a record the bot can no longer see is replaced, never handed out', () => {
    const { db, fenna, launch, pricing } = setup();
    const work = queueIndex(db, fenna, 'first index')!;
    db.prepare("UPDATE records SET lifecycle_state = 'deleted' WHERE id = ?").run(pricing);
    expect(nextWork(db, indexPb(), 1, { workId: work }).items).toEqual([]);
    expect((db.prepare('SELECT status FROM work_items WHERE id = ?').get(work) as { status: string }).status).toBe('cancelled');
    const fresh = nextWork(db, indexPb(), 1).items[0]!;
    expect(fresh.work_id).not.toBe(work);
    expect(fresh.records.map((r) => r.record_id)).toEqual([launch]);
    expect(JSON.stringify(fresh.params)).not.toContain('Pricing');
  });

  it('a tag change alone makes the index out of date', () => {
    const { db, chatgpt, fenna, launch } = setup();
    const work = queueIndex(db, fenna, 'first index')!;
    submitResult(db, indexPb(), chatgpt, { work_id: work, playbook_version: indexPb().version, model: 'gpt-6.1-sol', title: 'Index', summary_md: `Launch [${launch}]` });
    expect(indexStatus(db, fenna).state).toBe('ready');
    db.prepare("UPDATE record_tags SET tag = 'pricing' WHERE tag = 'public'").run();
    expect(indexStatus(db, fenna).state).toBe('stale');
  });

  it('queueing takes the write lock first, so no other process can change records part-way', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-index-lock-'));
    try {
      const file = path.join(dir, 'tb.db');
      const db = openDb(file);
      db.pragma('busy_timeout = 0');
      const bot = createPrincipal(db, { kind: 'agent', name: 'Lock' });
      setPrincipalPolicy(db, bot.id, null, JSON.stringify(presetPolicy('personal', 'Lock inbox', true)));
      insertRecord(db, { kind: 'source', type: 'note', title: 'One', source: 'manual', bodyMd: 'One.', originKind: 'owner' });
      const other = new Database(file);
      other.exec('BEGIN IMMEDIATE');
      expect(() => queueIndex(db, getPrincipal(db, bot.id)!, 'test')).toThrow(/busy|locked/i);
      other.exec('COMMIT');
      other.close();
      expect(queueIndex(db, getPrincipal(db, bot.id)!, 'test')).toMatch(/^wrk_/);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migration 16 drops indexes and requests that lack catalog dependencies', () => {
    const { db, fenna } = setup();
    db.prepare(
      "INSERT INTO bot_indexes (id, principal_id, work_item_id, title, body_md, input_ids, basis, model_reported, playbook_version, created_at) VALUES ('bix_old', ?, 'wrk_x', 'Old', 'Old', '[]', '', 'm', 1, 'x')",
    ).run(fenna.id);
    const legacy = createWorkItem(db, 'bot-index', [], false, { principal_id: fenna.id });
    db.exec(MIGRATIONS.find((m) => m.version === 16)!.sql);
    expect(db.prepare('SELECT COUNT(*) AS n FROM bot_indexes').get()).toEqual({ n: 0 });
    expect((db.prepare('SELECT status FROM work_items WHERE id = ?').get(legacy) as { status: string }).status).toBe('cancelled');
  });

  it("lists what's new since the index, as the bot sees it", () => {
    const { db, chatgpt, fenna, launch } = setup();
    const work = queueIndex(db, fenna, 'first index')!;
    submitResult(db, indexPb(), chatgpt, { work_id: work, playbook_version: indexPb().version, model: 'gpt-6.1-sol', title: 'Index', summary_md: `Launch [${launch}]` });
    const built = readableIndex(db, fenna)!.built_at;
    // Records are stamped in the same millisecond in tests: move the index (and its request) back a little.
    const earlier = new Date(Date.parse(built) - 1000).toISOString();
    db.prepare('UPDATE bot_indexes SET created_at = ?').run(earlier);
    db.prepare('UPDATE work_items SET created_at = ? WHERE id = ?').run(earlier, work);
    const fresh = insertRecord(db, { kind: 'source', type: 'note', title: 'New offer', source: 'manual', bodyMd: 'A new offer.', originKind: 'owner' });
    insertRecord(db, { kind: 'source', type: 'note', title: 'New health note', source: 'manual', bodyMd: 'Private.', originKind: 'owner', tags: ['sensitive'] });
    const out = newSince(db, fenna, readableIndex(db, fenna)!.since);
    expect(out.items.map((r) => r.id)).toContain(fresh);
    expect(out.items.map((r) => r.title)).not.toContain('New health note'); // not readable to Fenna
    expect(indexText(db, fenna).text).toContain('New since this index was written');
  });

  it("counts what arrived while the index was being written as new", () => {
    const { db, chatgpt, fenna, launch } = setup();
    const work = queueIndex(db, fenna, 'first index')!;
    const queuedAt = new Date(Date.now() - 3600_000).toISOString();
    db.prepare('UPDATE work_items SET created_at = ? WHERE id = ?').run(queuedAt, work);
    // Arrives after the inputs were read, before the index is submitted.
    const during = insertRecord(db, { kind: 'source', type: 'note', title: 'Arrived mid-build', source: 'manual', bodyMd: 'Mid-build.', originKind: 'owner' });
    db.prepare('UPDATE records SET created_at = ?, updated_at = ? WHERE id = ?').run(new Date(Date.now() - 1800_000).toISOString(), new Date(Date.now() - 1800_000).toISOString(), during);
    submitResult(db, indexPb(), chatgpt, { work_id: work, playbook_version: indexPb().version, model: 'gpt-6.1-sol', title: 'Index', summary_md: `Launch [${launch}]` });
    const idx = readableIndex(db, fenna)!;
    expect(idx.since).toBe(queuedAt);
    expect(newSince(db, fenna, idx.since).items.map((r) => r.id)).toContain(during);
  });

  it('cancels pending builds for disabled bots', () => {
    const { db, fenna } = setup();
    const work = queueIndex(db, fenna, 'first index')!;
    db.prepare("UPDATE principals SET status = 'disabled' WHERE id = ?").run(fenna.id);
    scheduleIndexes(db);
    expect((db.prepare('SELECT status FROM work_items WHERE id = ?').get(work) as { status: string }).status).toBe('cancelled');
  });
});

describe('ChatGPT memory import', () => {
  it('saves confirmed entries only for an import the owner started', () => {
    const { db, chatgpt, fenna } = setup();
    expect(importMemories(db, chatgpt, { work_id: 'wrk_00000000000000000000000000', entries: [] }).status).toBe('refused');
    const work = startImport(db, { project: 'About Tom', guidance: null });
    // An input-free item stays pending (it isn't cancelled for having no records).
    expect(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'memory-import'), 1, { workId: work }).items).toHaveLength(1);

    const out = importMemories(db, chatgpt, {
      work_id: work,
      model: 'gpt-6.1-sol',
      entries: [
        { title: 'Prefers short replies', content_md: 'Tom prefers short, direct replies.', type: 'preference' },
        { title: 'Family', content_md: 'Family details.', sensitive: true, occurred_at: '2026-03-01' },
        { title: 'Key', content_md: `Server key sk-proj-${'ab12'.repeat(8)}` },
      ],
    });
    if (out.status !== 'ok') throw new Error(out.error);
    expect(out.saved).toHaveLength(2);
    expect(out.rejected).toEqual([{ index: 2, errors: [expect.stringContaining('does not store credentials')] }]);
    expect(JSON.stringify(out)).not.toContain('ab12ab12');
    const pref = getRecord(db, out.saved[0]!.record_id)!;
    expect(pref).toMatchObject({ review_state: 'confirmed', origin_kind: 'ai', source: 'chatgpt-memory', project: 'About Tom', type: 'preference' });
    const family = out.saved[1]!.record_id;
    expect(getRecord(db, family)!.source_created_at).toBe('2026-03-01T00:00:00.000Z');
    expect(readable(db, fenna, family)).toBe(false); // sensitive: never for outreach

    const again = importMemories(db, chatgpt, { work_id: work, entries: [{ title: 'Prefers short replies', content_md: 'Tom prefers short, direct replies.' }], done: true });
    expect(again).toMatchObject({ status: 'ok', duplicates: [{ index: 0, record_id: pref.id }], finished: true, total_saved: 2 });
    expect(importMemories(db, chatgpt, { work_id: work, entries: [] }).status).toBe('refused'); // finished
    expect(listImports(db)[0]).toMatchObject({ work_id: work, status: 'done', saved: 2 });
    expect(importMemories(db, fenna, { work_id: startImport(db, { project: null, guidance: null }), entries: [] }).status).toBe('refused'); // bots never
  });

  it('a duplicate sent as sensitive makes the existing record sensitive', () => {
    const { db, chatgpt, fenna } = setup();
    const work = startImport(db, { project: null, guidance: null });
    const first = importMemories(db, chatgpt, { work_id: work, entries: [{ title: 'Clinic', content_md: 'Tom sees a clinic.' }] });
    if (first.status !== 'ok') throw new Error(first.error);
    const id = first.saved[0]!.record_id;
    expect(readable(db, fenna, id)).toBe(true);
    const again = importMemories(db, chatgpt, { work_id: work, entries: [{ title: 'Clinic', content_md: 'Tom sees a clinic.', sensitive: true }] });
    expect(again).toMatchObject({ duplicates: [{ index: 0, record_id: id }] });
    expect(readable(db, fenna, id)).toBe(false);
  });

  it('a final batch with rejected entries keeps the import open until they are resent', () => {
    const { db, chatgpt } = setup();
    const work = startImport(db, { project: null, guidance: null });
    const last = importMemories(db, chatgpt, {
      work_id: work,
      done: true,
      entries: [
        { title: 'Good', content_md: 'Good entry.' },
        { title: 'Bad date', content_md: 'Entry.', occurred_at: 'not a date' },
      ],
    });
    expect(last).toMatchObject({ status: 'ok', finished: false, rejected: [{ index: 1 }] });
    const fixed = importMemories(db, chatgpt, { work_id: work, done: true, entries: [{ title: 'Bad date', content_md: 'Entry.', occurred_at: '2026-05-01' }] });
    expect(fixed).toMatchObject({ status: 'ok', finished: true, total_saved: 2 });
  });

  it('expired imports are cancelled for good and never handed out ahead of newer ones', () => {
    const { db, chatgpt } = setup();
    const old = startImport(db, { project: null, guidance: null });
    db.prepare('UPDATE work_items SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 8 * 86400_000).toISOString(), old);
    const fresh = startImport(db, { project: null, guidance: null });
    expect(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'memory-import'), 1).items.map((i) => i.work_id)).toEqual([fresh]);
    expect((db.prepare('SELECT status FROM work_items WHERE id = ?').get(old) as { status: string }).status).toBe('cancelled');
    expect(importMemories(db, chatgpt, { work_id: old, entries: [] }).status).toBe('refused');
    expect(listImports(db).find((i) => i.work_id === old)?.status).toBe('cancelled');
  });
});
