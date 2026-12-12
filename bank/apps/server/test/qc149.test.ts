import { describe, expect, it } from 'vitest';
import { createPrincipal, setPrincipalPolicy, setReadLimits } from '../src/principals.js';
import { renameProject } from '../src/projects.js';
import { canonicalProject, getRecord, insertRecord } from '../src/records.js';
import { admitItem, saveSourceRule, sourceRule } from '../src/sources.js';
import { makeDeps } from './helpers.js';

const note = (db: ReturnType<typeof makeDeps>['db'], project: string) =>
  insertRecord(db, { kind: 'source', type: 'note', title: `${project} ${Math.random()}`, source: 'manual', bodyMd: 'x', originKind: 'owner', project });

describe('QC149', () => {
  it("renaming an earlier name never moves its arrivals out from under the project's rules", () => {
    const { db } = makeDeps();
    note(db, 'Secret');
    note(db, 'Public');
    saveSourceRule(db, 'codex', { exclude: ['Secret'] });
    renameProject(db, 'Secret', 'Private'); // the exclusion follows to Private
    // A stale screen still offering Secret:
    expect(() => renameProject(db, 'Secret', 'Public')).toThrow(/codex/);
    expect(canonicalProject(db, 'Secret')).toBe('Private');
    saveSourceRule(db, 'codex', { exclude: [] });
    const app = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    setReadLimits(db, app.id, JSON.stringify([{ field: 'project', value: 'Private' }]));
    expect(() => renameProject(db, 'Secret', 'Public')).toThrow(/ChatGPT's limits/);
    setReadLimits(db, app.id, null);
    const bot = createPrincipal(db, { kind: 'agent', name: 'Scout' });
    setPrincipalPolicy(db, bot.id, null, JSON.stringify({ read: { everything: true, team: false, allow: [], deny: [{ field: 'project', value: 'Private' }] }, write: { project: 'Scout inbox', perHour: 60 } }));
    expect(() => renameProject(db, 'Secret', 'Public')).toThrow(/Scout's policy/);
    expect(() => renameProject(db, 'Secret', null)).toThrow(/Scout's policy/);
    expect(canonicalProject(db, 'Secret')).toBe('Private');
    expect(admitItem(sourceRule(db, 'codex'), { project: canonicalProject(db, 'Secret'), chars: 100 }).ok).toBe(true);
  });

  it("a name moved to no project stays there whatever the source's default project", () => {
    const { db } = makeDeps();
    note(db, 'Scratch');
    saveSourceRule(db, 'codex', { default_project: 'Inbox' });
    renameProject(db, 'Scratch', null);
    const moved = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Arrives as Scratch', source: 'codex', bodyMd: 'x', originKind: 'source', project: 'Scratch' });
    expect(getRecord(db, moved)!.project).toBeNull();
    const none = insertRecord(db, { kind: 'source', type: 'conversation', title: 'No project', source: 'codex', bodyMd: 'x', originKind: 'source' });
    expect(getRecord(db, none)!.project).toBe('Inbox');
  });
});
