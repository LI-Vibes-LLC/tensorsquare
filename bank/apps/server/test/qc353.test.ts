import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { redactStored } from '../src/maintenance.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { createProfile, recordPosted, setAccess } from '../src/voice.js';
import { makeDeps } from './helpers.js';

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc353-'));
  dirs.push(d);
  return { artifactsDir: path.join(d, 'a'), backupsDir: path.join(d, 'b') };
};
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

const NAME = 'DB_PASSWORD =';
const VALUE = '"TestOnly42!AB"';

describe('QC353-1: credentials split across the fields of one stored object are swept', () => {
  it('People: an alias and the note', () => {
    const { db } = makeDeps();
    db.prepare("INSERT INTO entities (id, kind, name, note, owner_set, created_at, updated_at) VALUES ('ent_a', 'person', 'Ana', ?, 1, 'x', 'x')").run(VALUE);
    db.prepare("INSERT INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES ('person', 'ana', 'Ana', 'ent_a'), ('person', 'db password', ?, 'ent_a')").run(NAME);
    expect(redactStored(db, tmp(), { apply: false }).redactions).toBeGreaterThan(0);
    redactStored(db, tmp(), { apply: true });
    const left = JSON.stringify([db.prepare("SELECT note FROM entities WHERE id = 'ent_a'").get(), db.prepare("SELECT alias FROM entity_aliases WHERE entity_id = 'ent_a'").all()]);
    expect(left.includes('DB_PASSWORD') && left.includes('TestOnly42')).toBe(false);
    expect(db.prepare("SELECT alias FROM entity_aliases WHERE entity_id = 'ent_a' AND alias = 'Ana'").get()).toBeTruthy();
  });

  it('a commitment: who and why', () => {
    const { db } = makeDeps();
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'N', source: 'manual', bodyMd: 'Send it.', originKind: 'owner' });
    db.prepare("INSERT INTO commitments (id, kind, text, who, why, quote, source_record_id, status, owner_set, fingerprint, created_at, updated_at) VALUES ('cmt_s', 'commitment', 'Send it', ?, ?, 'Send it.', ?, 'open', 0, 'f', 'x', 'x')").run(NAME, VALUE, src);
    redactStored(db, tmp(), { apply: true });
    const c = db.prepare("SELECT who, why FROM commitments WHERE id = 'cmt_s'").get() as { who: string; why: string };
    expect(`${c.who} ${c.why}`.includes('DB_PASSWORD') && `${c.who} ${c.why}`.includes('TestOnly42')).toBe(false);
  });

  it('a Voice item: its text and note', () => {
    const { db } = makeDeps();
    const bot = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    const tom = createProfile(db, { name: 'Tom', channels: ['x-post'] });
    setAccess(db, tom.id, [{ principal_id: bot.id, role: 'writer' }]);
    const id = recordPosted(db, bot, tom, { items: [{ channel: 'x-post', text: 'Shipping today.' }] }).items[0]!.item_id!;
    db.prepare('UPDATE voice_items SET final_text = ?, note = ? WHERE id = ?').run(`Config: ${NAME}`, VALUE, id);
    redactStored(db, tmp(), { apply: true });
    const v = db.prepare('SELECT final_text, note FROM voice_items WHERE id = ?').get(id) as { final_text: string; note: string };
    expect(`${v.final_text} ${v.note}`.includes('DB_PASSWORD') && `${v.final_text} ${v.note}`.includes('TestOnly42')).toBe(false);
  });
});
