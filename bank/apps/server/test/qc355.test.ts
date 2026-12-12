import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { redactStored } from '../src/maintenance.js';
import { entityFields, mentionStrings } from '../src/people.js';
import { findSecretsAcross } from '../src/secrets.js';
import { createProfile } from '../src/voice.js';
import { nowIso } from '../src/util.js';
import { makeDeps } from './helpers.js';

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc355-'));
  dirs.push(d);
  return { artifactsDir: path.join(d, 'a'), backupsDir: path.join(d, 'b') };
};
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

const NAME = 'DB_PASSWORD =';
const VALUE = '"TestOnly42!AB"';

describe('QC355-1: an entry with more values than one comparison allows is still checked whole', () => {
  it('an alias and the note make a credential among 640 kept names: found and cleared', () => {
    const { db } = makeDeps();
    const kept = Array.from({ length: 640 }, (_, i) => `Person number ${i}`);
    db.prepare("INSERT INTO entities (id, kind, name, note, note_names, owner_set, created_at, updated_at) VALUES ('ent_b', 'person', 'Ana', ?, ?, 1, 'x', 'x')").run(VALUE, JSON.stringify(kept));
    db.prepare("INSERT INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES ('person', 'ana', 'Ana', 'ent_b'), ('person', 'db password', ?, 'ent_b')").run(NAME);
    const values = () => [...entityFields(db, 'ent_b'), ...mentionStrings(db, 'ent_b')];
    expect(values().length).toBeGreaterThan(633); // more than findSecretsAcross takes at once
    expect(() => findSecretsAcross(values())).toThrow();
    redactStored(db, tmp(), { apply: true });
    const v = values();
    expect(v.some((x) => x.includes('DB_PASSWORD')) && v.some((x) => x.includes('TestOnly42'))).toBe(false);
    expect(v.filter((x) => x.startsWith('Person number')).length).toBe(640); // the rest of the entry stays
  }, 120_000);
});

describe('QC355-2: a queued distillation given a guide the sweep cleans', () => {
  it('loses the credential from its copy and is withdrawn', () => {
    const { db } = makeDeps();
    const tom = createProfile(db, { name: 'Tom', channels: ['x-post'] });
    const rules = [{ id: 'R01', text: VALUE, kind: 'do', status: 'confirmed', evidence: [] }];
    db.prepare("INSERT INTO voice_guides (id, profile_id, version, status, guide_md, rules, exemplars, items_considered, created_at) VALUES ('vg_q', ?, 1, 'confirmed', ?, ?, '[]', '[]', ?)").run(tom.id, NAME, JSON.stringify(rules), nowIso());
    db.prepare("INSERT INTO work_items (id, task, status, input_record_ids, is_fixture, params, created_at, updated_at) VALUES ('wrk_q', 'voice-distill', 'pending', '[]', 0, ?, ?, ?)").run(
      JSON.stringify({ profile_id: tom.id, base_version: 1, current_guide_md: NAME, current_rules: rules, items: [] }),
      nowIso(),
      nowIso(),
    );
    redactStored(db, tmp(), { apply: true });
    const w = db.prepare("SELECT status, params FROM work_items WHERE id = 'wrk_q'").get() as { status: string; params: string };
    expect(w.status).toBe('cancelled');
    expect(w.params.includes('DB_PASSWORD') && w.params.includes('TestOnly42')).toBe(false);
  });
});
