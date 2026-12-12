import { describe, expect, it } from 'vitest';
import { createPrincipal, setReadLimits } from '../src/principals.js';
import { listAliases, removeAlias, renameProject } from '../src/projects.js';
import { canonicalProject, insertRecord } from '../src/records.js';
import { admitItem, saveSourceRule, sourceRule } from '../src/sources.js';
import { makeDeps } from './helpers.js';

const note = (db: ReturnType<typeof makeDeps>['db'], project: string) =>
  insertRecord(db, { kind: 'source', type: 'note', title: `${project} ${Math.random()}`, source: 'manual', bodyMd: 'x', originKind: 'owner', project });

describe('QC148', () => {
  it("a rename never takes over another project's earlier name", () => {
    const { db } = makeDeps();
    note(db, 'Secret');
    note(db, 'Public');
    saveSourceRule(db, 'codex', { exclude: ['Secret'] });
    renameProject(db, 'Secret', 'Private');
    expect(() => renameProject(db, 'Public', 'secret')).toThrow(/earlier name of project "Private"/);
    expect(canonicalProject(db, 'Secret')).toBe('Private');
    expect(admitItem(sourceRule(db, 'codex'), { project: canonicalProject(db, 'Secret'), chars: 100 }).ok).toBe(false);
    // Renaming back to its own earlier name is fine.
    renameProject(db, 'Private', 'Secret');
    expect(canonicalProject(db, 'Private')).toBe('Secret');
  });

  it('an earlier name is not forgotten while that would move arrivals out from under rules', () => {
    const { db } = makeDeps();
    note(db, 'Secret');
    saveSourceRule(db, 'codex', { exclude: ['Secret'] });
    renameProject(db, 'Secret', 'Private');
    expect(() => removeAlias(db, 'Secret')).toThrow(/codex/);
    saveSourceRule(db, 'codex', { exclude: ['Private', 'Secret'] });
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    setReadLimits(db, chat.id, JSON.stringify([{ field: 'project', value: 'Private' }]));
    expect(() => removeAlias(db, 'Secret')).toThrow(/ChatGPT's limits/);
    setReadLimits(db, chat.id, JSON.stringify([{ field: 'project', value: 'Private' }, { field: 'project', value: 'Secret' }]));
    expect(removeAlias(db, 'Secret')).toBe(true);
    expect(listAliases(db).some((a) => a.alias === 'Secret')).toBe(false);
  });
});
