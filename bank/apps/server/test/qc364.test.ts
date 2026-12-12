import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { redactStored } from '../src/maintenance.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord, ownerEditRecord } from '../src/records.js';
import { createWorkItem, nextWork, submitResult } from '../src/work.js';
import { newId, nowIso } from '../src/util.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('QC364-1: a credential split between the model name and the title', () => {
  it('refuses an ordinary result, storing nothing', () => {
    const { db } = makeDeps();
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch plan', source: 'manual', bodyMd: 'We launch Lantern in May.', originKind: 'owner' });
    const work = createWorkItem(db, 'summarize', [rec]);
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    nextWork(db, pb, 1, { principal: chat, workId: work });
    const before = (db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n;
    const out = submitResult(db, pb, chat, { work_id: work, playbook_version: pb.version, model: 'DB_PASSWORD =', title: '"TestOnly42!AB"', summary_md: `## Summary\nLantern launches in May. [${rec}]` });
    expect(out).toMatchObject({ status: 'rejected' });
    expect((db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n).toBe(before);
  });

  it('cleans a stored model name that makes one with its record title', () => {
    const { db } = makeDeps();
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc364-'));
    dirs.push(d);
    const rec = insertRecord(db, { kind: 'derived', type: 'summary', title: '"TestOnly42!AB"', source: 'tensorbank', bodyMd: 'A summary.', originKind: 'ai' });
    const id = newId('enr');
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const work = createWorkItem(db, 'summarize', [rec]);
    db.prepare("INSERT INTO enrichments (id, record_id, task, playbook_version, playbook_sha256, model_reported, principal_id, work_item_id, created_at) VALUES (?, ?, 'summarize', 1, 'x', 'DB_PASSWORD =', ?, ?, ?)").run(id, rec, chat.id, work, nowIso());
    redactStored(db, { artifactsDir: path.join(d, 'a'), backupsDir: path.join(d, 'b') }, { apply: true });
    expect((db.prepare('SELECT model_reported FROM enrichments WHERE id = ?').get(id) as { model_reported: string }).model_reported).toBe('[REDACTED:split-credential]');
  });

  it('cleans a model name that made one with an earlier title, edited since (QC365-1)', () => {
    const { db } = makeDeps();
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc365-'));
    dirs.push(d);
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: '"TestOnly42!AB"', source: 'manual', bodyMd: 'A note.', originKind: 'owner' });
    ownerEditRecord(db, rec, { title: 'Launch summary', note: 'renamed' });
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const id = newId('enr');
    db.prepare("INSERT INTO enrichments (id, record_id, task, playbook_version, playbook_sha256, model_reported, principal_id, work_item_id, created_at) VALUES (?, ?, 'summarize', 1, 'x', 'DB_PASSWORD =', ?, ?, ?)").run(id, rec, chat.id, createWorkItem(db, 'summarize', [rec]), nowIso());
    redactStored(db, { artifactsDir: path.join(d, 'a'), backupsDir: path.join(d, 'b') }, { apply: true });
    expect((db.prepare('SELECT model_reported FROM enrichments WHERE id = ?').get(id) as { model_reported: string }).model_reported).toBe('[REDACTED:split-credential]');
  });
});