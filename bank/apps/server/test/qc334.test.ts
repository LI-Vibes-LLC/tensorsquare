import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { redactStored } from '../src/maintenance.js';
import { updateEntity } from '../src/people.js';
import { decideProjectName, newProjectNames } from '../src/projects.js';
import { insertRecord } from '../src/records.js';
import { findSecrets } from '../src/secrets.js';
import { getSetting, setSetting } from '../src/settings.js';
import { recordToolsRevision } from '../src/toolsrev.js';
import { newId, nowIso } from '../src/util.js';
import { makeDeps } from './helpers.js';

describe('QC334-1: the names an entry keeps for its note are part of it', () => {
  it('a rename completing a credential with a name it kept is refused', () => {
    const { db } = makeDeps();
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: 'Worked.', originKind: 'source' });
    const id = newId('ent');
    const now = nowIso();
    db.prepare("INSERT INTO entities (id, kind, name, created_at, updated_at) VALUES (?, 'person', 'Ana Ruiz', ?, ?)").run(id, now, now);
    db.prepare("INSERT INTO entity_mentions (entity_id, record_id, quote, created_at, name) VALUES (?, ?, 'Ana Ruiz', ?, 'Ana Ruiz')").run(id, rec, now);
    updateEntity(db, id, { aliases: ['"TestOnly42!AB"'] });
    updateEntity(db, id, { aliases: [] }); // gone from the aliases, still among the names kept
    expect(db.prepare('SELECT note_names FROM entities WHERE id = ?').get(id)).toMatchObject({ note_names: expect.stringContaining('TestOnly42') });
    expect(() => updateEntity(db, id, { name: 'DB_PASSWORD =' })).toThrow(/would contain/);
  });
});

describe('QC334-2: redact:stored cleans project-name decisions too', () => {
  it('a credential-bearing project name decided before is replaced by its stand-in everywhere', () => {
    const { db } = makeDeps();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc334-'));
    const secret = `ghp_${'A1b2C3d4E5'.repeat(4).slice(0, 36)}`;
    expect(findSecrets(secret).length).toBeGreaterThan(0);
    // As migration 171 left it (records held the name before redaction rules caught it). (A new bank has seeded names too.)
    const seeded = (db.prepare('SELECT COUNT(*) AS n FROM project_reviews').get() as { n: number }).n;
    db.prepare("INSERT INTO project_reviews (name_folded, name, decision, decided_at) VALUES (lower(?), ?, 'kept', ?)").run(secret, secret, nowIso());
    db.prepare("INSERT INTO project_reviews (name_folded, name, decision, into_project, decided_at) VALUES ('old-name', 'old-name', 'merged', ?, ?)").run(secret, nowIso());
    const dry = redactStored(db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') }, { apply: false });
    expect(dry.redactions).toBeGreaterThanOrEqual(2);
    redactStored(db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') }, { apply: true });
    const rows = db.prepare('SELECT name_folded, name, into_project FROM project_reviews').all();
    expect(JSON.stringify(rows)).not.toContain(secret);
    expect(JSON.stringify(rows).toLowerCase()).not.toContain(secret.toLowerCase());
    expect(rows).toHaveLength(seeded + 2);
    // The decision still applies to the cleaned name.
    expect(newProjectNames(db)).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('an ordinary decision is left alone', () => {
    const { db } = makeDeps();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc334-'));
    insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: 'Worked.', originKind: 'source', project: 'Atlas' });
    decideProjectName(db, 'Atlas', 'keep');
    const before = db.prepare('SELECT name_folded, name, decision, into_project FROM project_reviews ORDER BY name_folded').all();
    redactStored(db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') }, { apply: true });
    expect(db.prepare('SELECT name_folded, name, decision, into_project FROM project_reviews ORDER BY name_folded').all()).toEqual(before);
    expect(before).toContainEqual({ name_folded: 'atlas', name: 'Atlas', decision: 'kept', into_project: null });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('QC334-3: the tools fingerprint and its date change together', () => {
  it('a failed write advances neither', async () => {
    const deps = makeDeps();
    setSetting(deps.db, 'tools_revision', 'older');
    setSetting(deps.db, 'tools_revision_at', '2020-01-01T00:00:00.000Z');
    deps.db.exec("CREATE TEMP TRIGGER fail_fp BEFORE UPDATE ON app_settings WHEN NEW.key = 'tools_revision' BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
    await expect(recordToolsRevision(deps)).rejects.toThrow(/disk full/);
    expect(getSetting(deps.db, 'tools_revision')).toBe('older');
    expect(getSetting(deps.db, 'tools_revision_at')).toBe('2020-01-01T00:00:00.000Z');
    deps.db.exec('DROP TRIGGER fail_fp');
    await recordToolsRevision(deps);
    expect(getSetting(deps.db, 'tools_revision')).not.toBe('older');
    expect(getSetting(deps.db, 'tools_revision_at')).not.toBe('2020-01-01T00:00:00.000Z');
  });

  it('a fingerprint stored without its date gets one', async () => {
    const deps = makeDeps();
    await recordToolsRevision(deps);
    setSetting(deps.db, 'tools_revision_at', null);
    await recordToolsRevision(deps);
    expect(getSetting(deps.db, 'tools_revision_at')).toBeTruthy();
  });
});
