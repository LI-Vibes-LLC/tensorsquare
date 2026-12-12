import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { redactStored } from '../src/maintenance.js';
import { entityDetail, entityFields, mentionStrings } from '../src/people.js';
import { findSecretsAcross } from '../src/secrets.js';
import { insertRecord } from '../src/records.js';
import { createProfile, getProfile, voiceContext } from '../src/voice.js';
import { nowIso } from '../src/util.js';
import { makeDeps } from './helpers.js';

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc354-'));
  dirs.push(d);
  return { artifactsDir: path.join(d, 'a'), backupsDir: path.join(d, 'b') };
};
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

const NAME = 'DB_PASSWORD =';
const VALUE = '"TestOnly42!AB"';
const both = (s: string) => s.includes('DB_PASSWORD') && s.includes('TestOnly42');

describe('QC354-1: the sweep compares what the People save check compares', () => {
  it('a name kept only in entity_mention_names, with the value in the note, is caught', () => {
    const { db } = makeDeps();
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'N', source: 'manual', bodyMd: 'DB_PASSWORD = Ana called.', originKind: 'owner' });
    db.prepare("INSERT INTO entities (id, kind, name, note, owner_set, created_at, updated_at) VALUES ('ent_m', 'person', 'Ana', ?, 1, 'x', 'x')").run(VALUE);
    db.prepare("INSERT INTO entity_mentions (entity_id, record_id, result_record_id, role, organization, quote, created_at, name) VALUES ('ent_m', ?, NULL, NULL, NULL, 'Ana called.', 'x', 'Ana')").run(rec);
    db.prepare("INSERT INTO entity_mention_names (entity_id, record_id, name, quote) VALUES ('ent_m', ?, ?, 'DB_PASSWORD = Ana called.')").run(rec, NAME);
    // As the save check reads the entry (its own fields and its mentions'), before and after.
    const stored = () => findSecretsAcross([...entityFields(db, 'ent_m'), ...mentionStrings(db, 'ent_m')]);
    expect(stored().length).toBeGreaterThan(0);
    redactStored(db, tmp(), { apply: true });
    expect(stored()).toEqual([]);
    expect(both(JSON.stringify(entityDetail(db, 'ent_m', 'owner')))).toBe(false);
  });
});

describe('QC354-2: a Voice guide checked whole', () => {
  it('a credential split between the guide text and a rule is cleared; voiceContext no longer shows both', () => {
    const { db } = makeDeps();
    const tom = createProfile(db, { name: 'Tom', channels: ['x-post'] });
    db.prepare("INSERT INTO voice_guides (id, profile_id, version, status, guide_md, rules, exemplars, items_considered, created_at) VALUES ('vg_s', ?, 1, 'confirmed', ?, ?, '[]', '[]', ?)").run(
      tom.id,
      `Config line: ${NAME}`,
      JSON.stringify([{ id: 'R01', text: VALUE, kind: 'do', status: 'confirmed', evidence: [] }]),
      nowIso(),
    );
    redactStored(db, tmp(), { apply: true });
    expect(both(JSON.stringify(voiceContext(db, getProfile(db, tom.id))))).toBe(false);
    const g = db.prepare("SELECT rules FROM voice_guides WHERE id = 'vg_s'").get() as { rules: string };
    expect(() => JSON.parse(g.rules)).not.toThrow(); // still valid JSON
  });
});
