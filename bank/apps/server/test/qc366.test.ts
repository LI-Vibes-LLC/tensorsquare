import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { redactStored } from '../src/maintenance.js';
import { createPrincipal } from '../src/principals.js';
import { getRecord, insertRecord, ownerEditRecord } from '../src/records.js';
import { newId, nowIso } from '../src/util.js';
import { createWorkItem } from '../src/work.js';
import { makeDeps } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('QC366-1: an owner edit completing a credential with a result model name', () => {
  it('is refused, the record unchanged', () => {
    const { db } = makeDeps();
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const rec = insertRecord(db, { kind: 'derived', type: 'summary', title: 'Launch summary', source: 'tensorbank', bodyMd: 'A summary.', originKind: 'ai' });
    db.prepare("INSERT INTO enrichments (id, record_id, task, playbook_version, playbook_sha256, model_reported, principal_id, work_item_id, created_at) VALUES (?, ?, 'summarize', 1, 'x', 'DB_PASSWORD =', ?, ?, ?)").run(
      newId('enr'),
      rec,
      chat.id,
      createWorkItem(db, 'summarize', [rec]),
      nowIso(),
    );
    expect(() => ownerEditRecord(db, rec, { title: '"TestOnly42!AB"', note: 'rename' })).toThrow(/would contain/);
    expect(getRecord(db, rec)!.title).toBe('Launch summary');
    // An ordinary rename is fine.
    ownerEditRecord(db, rec, { title: 'Lantern launch summary', note: 'rename' });
    expect(getRecord(db, rec)!.title).toBe('Lantern launch summary');
  });
});

describe('QC366-2: a stored bot index checked whole', () => {
  it('a credential across its title and model name is cleared', () => {
    const { db } = makeDeps();
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc366-'));
    dirs.push(d);
    const bot = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    db.prepare("INSERT INTO bot_indexes (id, principal_id, work_item_id, title, body_md, input_ids, basis, model_reported, playbook_version, created_at) VALUES ('bix_s', ?, ?, ?, 'An index.', '[]', 'b', 'DB_PASSWORD =', 3, ?)").run(
      bot.id,
      createWorkItem(db, 'bot-index', [], false, { bot: bot.id }),
      '"TestOnly42!AB"',
      nowIso(),
    );
    redactStored(db, { artifactsDir: path.join(d, 'a'), backupsDir: path.join(d, 'b') }, { apply: true });
    const r = db.prepare("SELECT title, model_reported FROM bot_indexes WHERE id = 'bix_s'").get() as { title: string; model_reported: string };
    expect(`${r.title} ${r.model_reported}`.includes('DB_PASSWORD') && `${r.title} ${r.model_reported}`.includes('TestOnly42')).toBe(false);
  });
});

describe('QC367-1: a credential across the title, the model name and the text', () => {
  it('an owner edit completing it is refused, and the sweep clears such a model name', () => {
    const { db } = makeDeps();
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const rec = insertRecord(db, { kind: 'derived', type: 'summary', title: 'Launch summary', source: 'tensorbank', bodyMd: '"TestOnly42!AB" is the note.', originKind: 'ai' });
    const enr = newId('enr');
    db.prepare("INSERT INTO enrichments (id, record_id, task, playbook_version, playbook_sha256, model_reported, principal_id, work_item_id, created_at) VALUES (?, ?, 'summarize', 1, 'x', '=', ?, ?, ?)").run(
      enr,
      rec,
      chat.id,
      createWorkItem(db, 'summarize', [rec]),
      nowIso(),
    );
    expect(() => ownerEditRecord(db, rec, { title: 'DB_PASSWORD', note: 'rename' })).toThrow(/would contain/);
    // Stored that way before the check existed: the sweep clears the model name.
    db.prepare("UPDATE records SET title = 'DB_PASSWORD' WHERE id = ?").run(rec);
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc367-'));
    dirs.push(d);
    redactStored(db, { artifactsDir: path.join(d, 'a'), backupsDir: path.join(d, 'b') }, { apply: true });
    expect((db.prepare('SELECT model_reported FROM enrichments WHERE id = ?').get(enr) as { model_reported: string }).model_reported).toBe('[REDACTED:split-credential]');
  });
});