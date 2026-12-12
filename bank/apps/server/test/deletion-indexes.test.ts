import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { nowIso } from '../src/util.js';
import { createWorkItem } from '../src/work.js';
import { makeDeps } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("deleting a record removes bots' indexes that may quote it (storage manifest gap)", () => {
  it('an index written from it, or citing it, goes; others stay', () => {
    const { db } = makeDeps();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-delidx-'));
    dirs.push(dir);
    const bot = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    const gone = insertRecord(db, { kind: 'source', type: 'note', title: 'Plans', source: 'manual', bodyMd: 'The Brightwater deal closes Friday.', originKind: 'owner' });
    const kept = insertRecord(db, { kind: 'source', type: 'note', title: 'Other', source: 'manual', bodyMd: 'Shipping the onboarding flow.', originKind: 'owner' });
    const add = (id: string, inputs: string[], body: string) =>
      db
        .prepare("INSERT INTO bot_indexes (id, principal_id, work_item_id, title, body_md, input_ids, basis, model_reported, playbook_version, created_at) VALUES (?, ?, ?, 'Index', ?, ?, 'b', 'm', 3, ?)")
        .run(id, bot.id, createWorkItem(db, 'bot-index', [], false, { bot: bot.id }), body, JSON.stringify(inputs), nowIso());
    add('bix_from', [gone], 'Brightwater closes Friday.');
    add('bix_cites', [kept], `Deals: see [${gone}].`);
    add('bix_other', [kept], `Onboarding: [${kept}].`);
    requestDeletion(db, [gone]);
    purgeDeletions(db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') });
    expect((db.prepare('SELECT id FROM bot_indexes ORDER BY id').all() as { id: string }[]).map((r) => r.id)).toEqual(['bix_other']);
  });
});
