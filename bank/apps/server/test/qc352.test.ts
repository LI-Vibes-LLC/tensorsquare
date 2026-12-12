import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { redactStored } from '../src/maintenance.js';
import { insertRecord } from '../src/records.js';
import { nowIso } from '../src/util.js';
import { makeDeps } from './helpers.js';

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc352-'));
  dirs.push(d);
  return { artifactsDir: path.join(d, 'a'), backupsDir: path.join(d, 'b') };
};
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

const TOKEN = `ghp_${'Ab12'.repeat(9)}`; // a GitHub token's shape (made up)

describe('QC352-1: a project the sweep renames can change what a source admits', () => {
  it('a collecting source whose clean exclusion matched the old name is paused', () => {
    const { db } = makeDeps();
    const project = `Secret-${TOKEN}`;
    insertRecord(db, { kind: 'source', type: 'doc', title: 'F', source: 'gdrive', bodyMd: 'File.', originKind: 'source', project });
    db.prepare("INSERT INTO drive_folders (folder_id, name, project, collect, updated_at) VALUES ('F1', 'Docs', ?, 1, ?)").run(project, nowIso());
    db.prepare("INSERT INTO source_rules (source, mode, include, exclude, tags, privacy, review, min_chars, updated_at) VALUES ('gdrive', 'collect', '[]', ?, '[]', 'normal', 'unreviewed', 0, ?), ('manual', 'collect', '[]', ?, '[]', 'normal', 'unreviewed', 0, ?)").run(
      JSON.stringify(['Secret-*']),
      nowIso(),
      JSON.stringify(['Archive']),
      nowIso(),
    );
    redactStored(db, tmp(), { apply: true });
    expect(db.prepare("SELECT source, mode FROM source_rules ORDER BY source").all()).toEqual([
      { source: 'gdrive', mode: 'paused' },
      { source: 'manual', mode: 'collect' }, // its patterns admit the same as before
    ]);
  });
});

describe('QC352-2: chosen Drive subfolder names', () => {
  it('are cleaned, their ids kept', () => {
    const { db } = makeDeps();
    db.prepare("INSERT INTO drive_folders (folder_id, name, collect, subfolder_mode, subfolders, updated_at) VALUES ('F1', 'Docs', 1, 'only', ?, ?)").run(
      JSON.stringify([{ id: 'sub1', name: `keys ${TOKEN}` }]),
      nowIso(),
    );
    redactStored(db, tmp(), { apply: true });
    const subs = JSON.parse((db.prepare("SELECT subfolders FROM drive_folders WHERE folder_id = 'F1'").get() as { subfolders: string }).subfolders) as { id: string; name: string }[];
    expect(subs[0]!.id).toBe('sub1');
    expect(subs[0]!.name).not.toContain(TOKEN);
  });
});

describe('QC352-3: a credential split across a People entry\'s fields', () => {
  it('is found by the sweep (also in a dry run) and its parts redacted', () => {
    const { db } = makeDeps();
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'N', source: 'manual', bodyMd: 'Ana called.', originKind: 'owner' });
    db.prepare("INSERT INTO entities (id, kind, name, note, owner_set, created_at, updated_at) VALUES ('ent_s', 'person', 'DB_PASSWORD =', ?, 1, 'x', 'x')").run('"TestOnly42!AB"');
    db.prepare("INSERT INTO entity_mentions (entity_id, record_id, result_record_id, role, organization, quote, created_at, name) VALUES ('ent_s', ?, NULL, 'engineer', NULL, 'Ana called.', 'x', 'Ana')").run(rec);
    expect(redactStored(db, tmp(), { apply: false }).redactions).toBeGreaterThan(0);
    redactStored(db, tmp(), { apply: true });
    expect(db.prepare("SELECT note FROM entities WHERE id = 'ent_s'").get()).toEqual({ note: '[REDACTED:split-credential]' });
    expect(db.prepare("SELECT role FROM entity_mentions WHERE entity_id = 'ent_s'").get()).toEqual({ role: 'engineer' });
  });
});
