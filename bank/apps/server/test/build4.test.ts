import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { COLLECTOR_VERSION, collectorStatuses, compareVersions, noteCollectorVersion } from '../src/collectorversion.js';
import { DIGEST_TASK } from '../src/digests.js';
import { nudges } from '../src/nudges.js';
import { dismissDuplicate, duplicateCandidates, mergeEntities } from '../src/people.js';
import { createPrincipal } from '../src/principals.js';
import { decideProjectName, newProjectNames, renameProject } from '../src/projects.js';
import { insertRecord } from '../src/records.js';
import { getSetting, setSetting } from '../src/settings.js';
import { asksToolsList, noteToolsListed, recordToolsRevision, toolsFingerprint, toolsStatus } from '../src/toolsrev.js';
import { newId, nowIso } from '../src/util.js';
import { createWorkItem } from '../src/work.js';
import { makeDeps } from './helpers.js';

const collected = (db: ReturnType<typeof makeDeps>['db'], project: string, title = 'Session') =>
  insertRecord(db, { kind: 'source', type: 'conversation', title, source: 'claude-code', bodyMd: `Worked on ${project}.`, originKind: 'source', project });

describe("Build 4: whether a connection has TensorBank's tools as they are", () => {
  it('fingerprints the tool list the same way each time, and dates a change', async () => {
    const deps = makeDeps();
    const fp = await toolsFingerprint(deps);
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    // Nothing in the database changes the list (records, connections): the fingerprint is the tools'.
    collected(deps.db, 'Orbit');
    createPrincipal(deps.db, { kind: 'chatgpt', name: 'ChatGPT' });
    expect(await toolsFingerprint(deps)).toBe(fp);
    await recordToolsRevision(deps);
    const at = getSetting(deps.db, 'tools_revision_at');
    expect(getSetting(deps.db, 'tools_revision')).toBe(fp);
    // Unchanged at the next start: the date stays.
    await recordToolsRevision(deps);
    expect(getSetting(deps.db, 'tools_revision_at')).toBe(at);
    // A different list (an older fingerprint stored) is a change.
    setSetting(deps.db, 'tools_revision', 'older');
    await recordToolsRevision(deps);
    expect(getSetting(deps.db, 'tools_revision')).toBe(fp);
  });

  it("a ChatGPT connection is up to date after a Refresh (anonymous); others only after their own listing", () => {
    const { db } = makeDeps();
    const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const codex = createPrincipal(db, { kind: 'assistant', name: 'Codex' });
    // Not known yet: nothing to say.
    expect(toolsStatus(db, chatgpt).outdated).toBe(false);
    setSetting(db, 'tools_revision_at', '2020-01-01T00:00:00.000Z');
    expect(toolsStatus(db, chatgpt).outdated).toBe(true);
    expect(nudges(db).map((n) => n.title)).toContain("ChatGPT has an old list of TensorBank's tools");
    noteToolsListed(db, null);
    expect(toolsStatus(db, chatgpt)).toMatchObject({ outdated: false, changed_at: '2020-01-01T00:00:00.000Z' });
    expect(toolsStatus(db, codex).outdated).toBe(true);
    noteToolsListed(db, codex.id);
    expect(toolsStatus(db, codex).outdated).toBe(false);
    expect(nudges(db).some((n) => n.href === '/connections')).toBe(false);
    // The tools change again: both need to read them again.
    setSetting(db, 'tools_revision_at', '2999-01-01T00:00:00.000Z');
    expect(toolsStatus(db, chatgpt).outdated).toBe(true);
    expect(toolsStatus(db, codex).outdated).toBe(true);
  });

  it('knows a tool-list request in a message or a batch', () => {
    expect(asksToolsList({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).toBe(true);
    expect(asksToolsList([{ jsonrpc: '2.0', id: 1, method: 'initialize' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }])).toBe(true);
    expect(asksToolsList({ jsonrpc: '2.0', id: 1, method: 'tools/call' })).toBe(false);
    // A notification or a malformed message isn't a request for the list (QC331-3).
    expect(asksToolsList({ jsonrpc: '2.0', method: 'tools/list' })).toBe(false);
    expect(asksToolsList({ method: 'tools/list', id: 1 })).toBe(false);
    expect(asksToolsList(null)).toBe(false);
  });
});

describe('Build 4: new project names', () => {
  it('asks about names sources bring for the first time, with a look-alike project', () => {
    const { db } = makeDeps();
    collected(db, 'TensorBank');
    decideProjectName(db, 'TensorBank', 'keep');
    collected(db, 'Tensor-Bank', 'Another session');
    collected(db, 'TensorSquare', 'A third');
    const names = newProjectNames(db);
    expect(names.map((n) => n.name).sort()).toEqual(['Tensor-Bank', 'TensorSquare']);
    expect(names.find((n) => n.name === 'Tensor-Bank')).toMatchObject({ records: 1, sources: ['claude-code'], suggestion: 'TensorBank' });
    // TensorSquare is its own project (related, but not the same): no look-alike suggested.
    expect(names.find((n) => n.name === 'TensorSquare')!.suggestion).toBeNull();
    expect(nudges(db).find((n) => n.href === '/projects')!.title).toBe('2 new project names');
  });

  it('keeping a name, or taking it as another name, decides it', () => {
    const { db } = makeDeps();
    collected(db, 'TensorBank');
    decideProjectName(db, 'TensorBank', 'keep');
    const stray = collected(db, 'tensorbank-main');
    collected(db, 'TensorSquare');
    decideProjectName(db, 'TensorSquare', 'keep');
    decideProjectName(db, 'tensorbank-main', 'alias', 'TensorBank');
    expect(newProjectNames(db)).toEqual([]);
    expect((db.prepare('SELECT project FROM records WHERE id = ?').get(stray) as { project: string }).project).toBe('TensorBank');
    // Later arrivals under the old name land in the project, and aren't asked about.
    collected(db, 'tensorbank-main', 'Later');
    expect(newProjectNames(db)).toEqual([]);
    expect(() => decideProjectName(db, 'X', 'alias')).toThrow(/Choose the project/);
  });

  it("a project the owner renamed to isn't asked about, nor a bot's inbox, nor what the owner set", () => {
    const { db } = makeDeps();
    collected(db, 'Folder2026');
    renameProject(db, 'Folder2026', 'Atlas');
    expect(newProjectNames(db)).toEqual([]);
    const own = insertRecord(db, { kind: 'source', type: 'note', title: 'Mine', source: 'manual', bodyMd: 'x', originKind: 'owner', project: 'Hand-made' });
    db.prepare('UPDATE records SET project_owner_set = 1 WHERE id = ?').run(own);
    expect(newProjectNames(db)).toEqual([]);
  });
});

describe('Build 4: people listed twice', () => {
  function people() {
    const { db } = makeDeps();
    const rec = collected(db, 'Orbit');
    const add = (kind: 'person' | 'organization', name: string, mentions = 1, aliases: string[] = []) => {
      const id = newId('ent');
      const now = nowIso();
      db.prepare('INSERT INTO entities (id, kind, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, kind, name, now, now);
      for (let i = 0; i < mentions; i++) {
        const r = i === 0 ? rec : collected(db, 'Orbit', `${name} ${i}`);
        db.prepare('INSERT INTO entity_mentions (entity_id, record_id, quote, created_at, name) VALUES (?, ?, ?, ?, ?)').run(id, r, name, now, name);
      }
      for (const a of aliases) db.prepare('INSERT INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES (?, ?, ?, ?)').run(kind, a.toLowerCase(), a, id);
      return id;
    };
    return { db, add };
  }

  it('suggests initials, a misspelling, a name that starts another, and a name with a company word', () => {
    const { db, add } = people();
    const li = add('organization', 'North Ridge Builders', 3);
    const liShort = add('organization', 'NR Builders');
    const acme = add('organization', 'Acme Holdings', 2);
    const acme2 = add('organization', 'Acme');
    const john = add('person', 'John Smith', 4);
    const jon = add('person', 'Jon Smith');
    const ana = add('person', 'Ana Ruiz', 2);
    const anaShort = add('person', 'Ana');
    add('person', 'Mark Lee');
    add('person', 'Mike Lee'); // a shared surname alone is no match
    const got = duplicateCandidates(db);
    const pair = (a: string, b: string) => got.find((c) => (c.keep.id === a && c.merge.id === b) || (c.keep.id === b && c.merge.id === a));
    expect(pair(li, liShort)).toMatchObject({ reason: 'acronym', keep: { id: li }, merge: { id: liShort } });
    expect(pair(acme, acme2)).toMatchObject({ reason: 'same_name', keep: { id: acme } });
    expect(pair(john, jon)).toMatchObject({ reason: 'spelling', keep: { id: john } });
    expect(pair(ana, anaShort)).toMatchObject({ reason: 'part_of_name', keep: { id: ana }, names: ['Ana Ruiz', 'Ana'] });
    expect(got.some((c) => c.keep.name.endsWith('Lee'))).toBe(false);
    expect(got).toHaveLength(4);
  });

  it('never pairs a person with an organization', () => {
    const { db, add } = people();
    add('person', 'Jordan Hale');
    add('organization', 'Jordan Hale');
    expect(duplicateCandidates(db)).toEqual([]);
  });

  it("a short name that starts several others is ambiguous; a dismissed pair isn't suggested again", () => {
    const { db, add } = people();
    const tom = add('person', 'Tom');
    add('person', 'Tom Barker');
    add('person', 'Tom Ruiz');
    expect(duplicateCandidates(db).filter((c) => c.keep.id === tom || c.merge.id === tom)).toEqual([]);
    const a = add('person', 'Priya Natarajan', 2);
    const b = add('person', 'Priya Natarajen');
    expect(duplicateCandidates(db).some((c) => c.merge.id === b)).toBe(true);
    expect(dismissDuplicate(db, b, a)).toBe(true);
    expect(duplicateCandidates(db).some((c) => c.merge.id === b)).toBe(false);
    expect(dismissDuplicate(db, a, a)).toBe(false);
    expect(dismissDuplicate(db, a, 'ent_missing')).toBe(false);
  });

  it('matches by an alias, and a merge clears its dismissals', () => {
    const { db, add } = people();
    const a = add('organization', 'Northwind Traders', 2, ['NWT']);
    const b = add('organization', 'Northwind Trading Co');
    const c = add('organization', 'Nwt');
    expect(duplicateCandidates(db).find((x) => x.merge.id === c)).toMatchObject({ keep: { id: a }, reason: 'same_name', names: ['NWT', 'Nwt'] });
    dismissDuplicate(db, a, b);
    expect(mergeEntities(db, c, a)).toBe(true);
    dismissDuplicate(db, a, b);
    expect(mergeEntities(db, b, a)).toBe(true);
    expect((db.prepare('SELECT COUNT(*) AS n FROM entity_not_duplicates').get() as { n: number }).n).toBe(0);
  });

  it('stays quick with many entries', () => {
    const { db, add } = people();
    const first = ['ana', 'ben', 'cara', 'dev', 'eli', 'fay', 'gus', 'hal', 'ida', 'jo'];
    db.transaction(() => {
      for (let i = 0; i < 1500; i++) add('person', `${first[i % 10]} Person${i}`);
    })();
    const t = Date.now();
    duplicateCandidates(db);
    expect(Date.now() - t).toBeLessThan(3000);
  });
});

describe('Build 4: collectors out of date', () => {
  it("the server's current release is the collector's own version", () => {
    const main = fs.readFileSync(path.resolve(import.meta.dirname, '../../../collectors/claudecode/main.go'), 'utf8');
    expect(main.match(/version = "([^"]+)"/)![1]).toBe(COLLECTOR_VERSION);
    expect(main).toContain('" --collector-version="+version');
  });

  it('compares versions part by part', () => {
    expect(compareVersions('1.6.9', '1.6.25')).toBe(-1);
    expect(compareVersions('1.10', '1.9.9')).toBe(1);
    expect(compareVersions('1.6.25', '1.6.25')).toBe(0);
  });

  it('an SSH collector that says nothing, or an older version, is pointed out; a current one is not', () => {
    const { db } = makeDeps();
    noteCollectorVersion(db, 'claude-code', null);
    expect(collectorStatuses(db)).toMatchObject([{ name: 'claude-code', via: 'ssh', version: null, outdated: true }]);
    expect(nudges(db).find((n) => n.href === '/sources')!.title).toBe('The claude-code collector is out of date');
    noteCollectorVersion(db, 'claude-code', COLLECTOR_VERSION);
    expect(collectorStatuses(db)[0]!.outdated).toBe(false);
    expect(nudges(db).some((n) => n.href === '/sources')).toBe(false);
    // Not a version: kept as unknown.
    noteCollectorVersion(db, 'claude-code', 'sk-not-a-version');
    expect(collectorStatuses(db)[0]!.version).toBeNull();
    // One quiet for a month is no longer in use.
    expect(collectorStatuses(db, Date.now() + 40 * 86_400_000)).toEqual([]);
  });

  it('devices count by the version they report', () => {
    const { db } = makeDeps();
    const now = nowIso();
    db.prepare("INSERT INTO devices (id, name, os, status, collector_version, last_seen_at, created_at) VALUES ('dev_a', 'Laptop', 'macos', 'active', '1.6.20', ?, ?)").run(now, now);
    db.prepare("INSERT INTO devices (id, name, os, status, collector_version, last_seen_at, created_at) VALUES ('dev_b', 'Desk', 'linux', 'revoked', '1.0.0', ?, ?)").run(now, now);
    expect(collectorStatuses(db)).toMatchObject([{ name: 'Laptop', via: 'device', version: '1.6.20', outdated: true }]);
  });
});

describe('Build 4: a trigger, when work waits', () => {
  it('suggests one while work has waited hours and nothing calls a worker', () => {
    const { db } = makeDeps();
    const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const rec = collected(db, 'Orbit');
    const w = createWorkItem(db, DIGEST_TASK, [rec], false, { record_id: rec });
    expect(nudges(db).some((n) => n.href === '/operations?tab=workers')).toBe(false);
    db.prepare('UPDATE work_items SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 7 * 3600_000).toISOString(), w);
    expect(nudges(db).find((n) => n.href === '/operations?tab=workers')!.title).toBe('1 work item has waited over 6 hours');
    db.prepare("INSERT INTO work_triggers (id, name, url_sealed, url_host, principal_id, created_at) VALUES ('trg_1', 'T3', 'sealed', 'example.test', ?, ?)").run(chatgpt.id, nowIso());
    expect(nudges(db).some((n) => n.href === '/operations?tab=workers')).toBe(false);
  });
});
