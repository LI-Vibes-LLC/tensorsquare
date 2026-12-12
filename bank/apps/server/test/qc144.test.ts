import { describe, expect, it } from 'vitest';
import { countCommitments, listCommitments } from '../src/commitments.js';
import { renameProject } from '../src/projects.js';
import { canonicalProject, insertRecord } from '../src/records.js';
import { admitItem, saveSourceRule, sourceRule } from '../src/sources.js';
import { createWatch } from '../src/watches.js';
import { makeDeps } from './helpers.js';

const note = (db: ReturnType<typeof makeDeps>['db'], project: string) =>
  insertRecord(db, { kind: 'source', type: 'note', title: `${project} ${Math.random()}`, source: 'manual', bodyMd: 'x', originKind: 'owner', project });
const admitted = (db: ReturnType<typeof makeDeps>['db'], source: string, project: string) =>
  admitItem(sourceRule(db, source), { project: canonicalProject(db, project), chars: 100 }).ok;

describe('QC144', () => {
  it('an excluded project stays excluded after a rename', () => {
    const { db } = makeDeps();
    note(db, 'Private');
    saveSourceRule(db, 'codex', { exclude: ['Private'] });
    saveSourceRule(db, 'claude-code', { include: ['Private'] });
    renameProject(db, 'Private', 'Archive');
    expect(sourceRule(db, 'codex').exclude).toEqual(['Archive']);
    expect(admitted(db, 'codex', 'Private')).toBe(false); // arrives as Private, resolves to Archive
    expect(admitted(db, 'codex', 'Other')).toBe(true);
    expect(admitted(db, 'claude-code', 'Private')).toBe(true);
  });

  it('a rename that would change what a source collects is refused', () => {
    const { db } = makeDeps();
    note(db, 'Private');
    note(db, 'Work');
    saveSourceRule(db, 'codex', { exclude: ['Private'] });
    expect(() => renameProject(db, 'Private', 'Work')).toThrow(/codex/); // a merge into a collected project
    expect(() => renameProject(db, 'Private', null)).toThrow(/codex/);
    saveSourceRule(db, 'codex', { exclude: ['Priv*'] });
    expect(() => renameProject(db, 'Private', 'Archive')).toThrow(/codex/); // a wildcard can't follow
    expect(db.prepare("SELECT COUNT(*) AS n FROM records WHERE project = 'Private'").get()).toEqual({ n: 1 });
    saveSourceRule(db, 'codex', { exclude: ['Private', 'Work'] });
    expect(renameProject(db, 'Private', 'Work').records).toBe(1); // both skipped: nothing changes
  });

  it('a project with a scoped watch is not moved to no project', () => {
    const { db } = makeDeps();
    note(db, 'Orbit');
    createWatch(db, { question: 'Orbit launch date', project: 'Orbit' });
    expect(() => renameProject(db, 'Orbit', null)).toThrow(/watch/);
    expect(db.prepare("SELECT project FROM watches").get()).toEqual({ project: 'Orbit' });
    renameProject(db, 'Orbit', 'Atlas');
    expect(db.prepare("SELECT project FROM watches").get()).toEqual({ project: 'Atlas' });
  });
});

describe('QC145', () => {
  it('a rename to a name with wildcards is refused where a rule would read it as one', () => {
    const { db } = makeDeps();
    note(db, 'Private');
    note(db, 'ClientSecret');
    saveSourceRule(db, 'codex', { include: ['Private'] });
    expect(() => renameProject(db, 'Private', 'Client*')).toThrow(/codex/);
    // QC146-1: fullwidth wildcards and parentheses read the same after NFKC.
    for (const name of ['Client\uFF0A', 'Clien\uFF1Fecret', '\uFF08none\uFF09']) expect(() => renameProject(db, 'Private', name)).toThrow(/codex/);
    expect(sourceRule(db, 'codex').include).toEqual(['Private']);
    expect(admitted(db, 'codex', 'ClientSecret')).toBe(false);
  });

  it('commitments page through more than one limit, each exactly once', () => {
    const { db } = makeDeps();
    const rec = note(db, 'Orbit');
    const ins = db.prepare("INSERT INTO commitments (id, kind, text, quote, source_record_id, status, owner_set, fingerprint, created_at, updated_at) VALUES (?, 'commitment', ?, 'q', ?, 'open', 0, ?, 'x', 'x')");
    for (let i = 0; i < 7; i++) ins.run(`cmt_${i}`, `Item ${i}`, rec, `f${i}`);
    const f = { status: 'open' as const, kind: 'commitment' as const };
    expect(countCommitments(db, f, 'owner')).toBe(7);
    const seen = [0, 3, 6].flatMap((offset) => listCommitments(db, { ...f, limit: 3, offset }, 'owner').map((c) => c.id));
    expect(new Set(seen).size).toBe(7);
  });
});