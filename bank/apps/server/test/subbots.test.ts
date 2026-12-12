import { describe, expect, it } from 'vitest';
import { presetPolicy, previewPolicy, readFilter } from '../src/agents.js';
import { indexBasis, readableIndex, removeBot, saveProfile } from '../src/botindex.js';
import { proposeMetadata } from '../src/context.js';
import { saveMemory } from '../src/memory.js';
import { createPrincipal, createSubBot, getPrincipal, listPrincipals, listSubBots, RenameError, setPrincipalPolicy, setPrincipalStatus } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { saveSourceRule } from '../src/sources.js';
import { createProfile, profilesFor, recordDrafts, setAccess, VOICE_LIMITS } from '../src/voice.js';
import { makeDeps } from './helpers.js';

type DB = ReturnType<typeof makeDeps>['db'];

function team(db: DB, perHour = 60) {
  const fenna = createPrincipal(db, { kind: 'agent', name: 'Fenna', team: 'research' });
  setPrincipalPolicy(db, fenna.id, 'research', JSON.stringify({ ...presetPolicy('team', 'Fenna inbox', true), write: { project: 'Fenna inbox', perHour, projects: ['Lantern'] } }));
  saveProfile(db, fenna.id, { platform: 'grok-bot', purpose: null, index_brief: null });
  const karl = createSubBot(db, fenna.id, { name: 'Karl' });
  return { fenna: getPrincipal(db, fenna.id)!, karl: getPrincipal(db, karl.id)! };
}

const save = (db: DB, who: ReturnType<typeof getPrincipal>, title: string, project?: string) =>
  saveMemory(db, who!, { title, content_md: `${title}.`, ...(project ? { project } : {}) });

describe('sub-bots', () => {
  it('start from their primary bot, under it, and are refused where they would not fit', () => {
    const { db } = makeDeps();
    const { fenna, karl } = team(db);
    expect(karl).toMatchObject({ kind: 'agent', parent_id: fenna.id, team: 'research', policy: fenna.policy, source_label: 'karl' });
    expect(karl.ceiling?.id).toBe(fenna.id);
    expect(listSubBots(db, fenna.id).map((s) => s.id)).toEqual([karl.id]);
    expect(() => createSubBot(db, fenna.id, { name: 'karl' })).toThrow(RenameError); // name taken
    expect(() => createSubBot(db, karl.id, { name: 'Otto' })).toThrow(/primary bot/); // not under a sub-bot
    const app = createPrincipal(db, { kind: 'assistant', name: 'Codex' });
    expect(() => createSubBot(db, app.id, { name: 'Otto' })).toThrow(/one of your bots/);
    expect(createSubBot(db, fenna.id, { name: 'Otto', team: 'outreach' }).team).toBe('outreach');
  });

  it('read nothing without their primary as ceiling, and nothing once it is disabled', () => {
    const { db } = makeDeps();
    const { fenna, karl } = team(db);
    // As a bare row (listPrincipals carries no ceiling): fail closed.
    const bare = listPrincipals(db).find((p) => p.id === karl.id)!;
    expect(readFilter(bare).sql).toBe('0');
    expect(readFilter(karl).sql).not.toBe('0');
    setPrincipalStatus(db, fenna.id, 'disabled');
    expect(save(db, getPrincipal(db, karl.id), 'Karl note')).toMatchObject({ status: 'rejected', errors: ['This connection is disabled.'] });
  });

  it('save as themselves, within their primary: its projects, its saving limit shared by the team', () => {
    const { db } = makeDeps();
    const { fenna, karl } = team(db, 3);
    // Karl's own policy would save anywhere at 60 an hour; Fenna's limits still hold.
    setPrincipalPolicy(db, karl.id, 'research', JSON.stringify({ ...presetPolicy('personal', 'Karl inbox', true), write: { project: 'Karl inbox', perHour: 60, projects: ['Elsewhere', 'Lantern'] } }));
    const k = getPrincipal(db, karl.id);
    const a = save(db, k, 'Karl one', 'Elsewhere');
    expect(a.status).toBe('saved');
    const rec = db.prepare('SELECT origin_principal_id, source, project FROM records WHERE id = ?').get((a as { record_id: string }).record_id);
    // Not a project Fenna may save to: it goes to Fenna's inbox.
    expect(rec).toEqual({ origin_principal_id: karl.id, source: 'karl', project: 'Fenna inbox' });
    expect((db.prepare('SELECT project FROM records WHERE id = ?').get((save(db, k, 'Karl two', 'Lantern') as { record_id: string }).record_id) as { project: string }).project).toBe('Lantern');
    expect(save(db, fenna, 'Fenna one').status).toBe('saved');
    // Three between them: the fourth (either of them) waits.
    expect(save(db, k, 'Karl three')).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/Fenna and its sub-bots saved 3 times/)] });
    expect(save(db, fenna, 'Fenna two')).toMatchObject({ status: 'rejected' });
    // A primary that may not save: nor may its sub-bots, whatever theirs says.
    setPrincipalPolicy(db, fenna.id, 'research', JSON.stringify(presetPolicy('team', 'Fenna inbox', false)));
    expect(save(db, getPrincipal(db, karl.id), 'Karl four')).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/neither can its sub-bots/)] });
  });

  it('a primary reads what its sub-bots save, even in another team', () => {
    const { db } = makeDeps();
    const { fenna } = team(db);
    const otto = createSubBot(db, fenna.id, { name: 'Otto', team: 'outreach' });
    const r = save(db, getPrincipal(db, otto.id), 'Otto finding') as { record_id: string };
    const f = readFilter(getPrincipal(db, fenna.id)!);
    expect(db.prepare(`SELECT 1 FROM records r WHERE r.id = ? AND ${f.sql}`).get(r.record_id, ...f.args)).toBeTruthy();
    // Fenna's team-only policy doesn't reach an unrelated bot's saves.
    const juno = createPrincipal(db, { kind: 'agent', name: 'Juno', team: 'other' });
    const j = insertRecord(db, { kind: 'source', type: 'memory', title: 'Juno note', source: 'juno', bodyMd: 'Juno.', originKind: 'agent', originPrincipalId: juno.id });
    expect(db.prepare(`SELECT 1 FROM records r WHERE r.id = ? AND ${f.sql}`).get(j, ...f.args)).toBeUndefined();
  });

  it('QC310-2: proposals count toward the team allowance', () => {
    const { db } = makeDeps();
    // The shared record below counts as one of Fenna's saves (it is hers): with Fenna's one and Karl's proposal, three.
    const { fenna, karl } = team(db, 3);
    const r = insertRecord(db, { kind: 'source', type: 'note', title: 'Shared', source: 'manual', bodyMd: 'Shared.', originKind: 'owner' });
    db.prepare('UPDATE records SET origin_principal_id = ? WHERE id = ?').run(fenna.id, r); // readable to the team
    expect(save(db, fenna, 'Fenna one').status).toBe('saved');
    expect(proposeMetadata(db, getPrincipal(db, karl.id)!, r, { tags: ['launch'] })).toMatchObject({ status: 'proposed' });
    // Three between them: the next proposal waits.
    expect(proposeMetadata(db, getPrincipal(db, karl.id)!, r, { tags: ['later'] })).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/Fenna and its sub-bots/)] });
  });

  it('QC310-3/5: a sub-bot\'s index is served, and its preview is within its primary', () => {
    const { db } = makeDeps();
    const { fenna, karl } = team(db);
    db.prepare(
      "INSERT INTO bot_indexes (id, principal_id, work_item_id, title, body_md, input_ids, basis, model_reported, playbook_version, created_at) VALUES ('bix_k', ?, 'wrk_k', 'Index for Karl', 'Map.', '[]', ?, 'm', 1, ?)",
    ).run(karl.id, indexBasis(db, getPrincipal(db, karl.id)!), new Date().toISOString());
    // Through Fenna's connection (the primary as ceiling): served.
    expect(readableIndex(db, { ...getPrincipal(db, karl.id)!, ceiling: fenna })?.title).toBe('Index for Karl');
    // Karl's own policy would read everything; the preview counts only what Fenna allows too.
    const sensitive = insertRecord(db, { kind: 'source', type: 'note', title: 'Private', source: 'manual', bodyMd: 'Private.', originKind: 'owner', tags: ['sensitive'] });
    const everything = presetPolicy('personal', 'Karl inbox', true);
    const alone = previewPolicy(db, everything, { id: karl.id, team: 'research' });
    const within = previewPolicy(db, everything, { id: karl.id, team: 'research', ceiling: getPrincipal(db, karl.id)!.ceiling });
    expect(alone.sample.map((s) => s.id)).toContain(sensitive);
    expect(within.sample.map((s) => s.id)).not.toContain(sensitive);
  });
  it('go when their primary is removed; their saves stay', () => {
    const { db } = makeDeps();
    const { fenna, karl } = team(db);
    const r = save(db, karl, 'Karl note') as { record_id: string };
    expect(removeBot(db, fenna.id).removed).toBe(true);
    expect(getPrincipal(db, karl.id)!.removed_at).toBeTruthy();
    expect(db.prepare('SELECT origin_principal_id FROM records WHERE id = ?').get(r.record_id)).toEqual({ origin_principal_id: karl.id });
  });

  it('QC311-3: proposals stop while a bot\'s saving is paused in Sources, the primary\'s own too', () => {
    const { db } = makeDeps();
    const { fenna, karl } = team(db);
    const r = insertRecord(db, { kind: 'source', type: 'note', title: 'Shared', source: 'manual', bodyMd: 'Shared.', originKind: 'owner' });
    db.prepare('UPDATE records SET origin_principal_id = ? WHERE id = ?').run(fenna.id, r);
    saveSourceRule(db, 'fenna', { mode: 'paused' });
    expect(proposeMetadata(db, fenna, r, { tags: ['launch'] })).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/paused/)] });
    expect(proposeMetadata(db, getPrincipal(db, karl.id)!, r, { tags: ['launch'] })).toMatchObject({ status: 'rejected' });
    saveSourceRule(db, 'fenna', { mode: 'collect' });
    // A sub-bot's own source paused: its proposals stop, its primary's don't.
    saveSourceRule(db, 'karl', { mode: 'off' });
    expect(proposeMetadata(db, getPrincipal(db, karl.id)!, r, { tags: ['launch'] })).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/turned off/)] });
    expect(proposeMetadata(db, fenna, r, { tags: ['launch'] })).toMatchObject({ status: 'proposed' });
  });

  it('QC311-2: a sub-bot uses a voice profile only when it and its primary are both allowed', () => {
    const { db } = makeDeps();
    const { fenna, karl } = team(db);
    const tom = createProfile(db, { name: 'Tom', channels: ['x-post'] });
    setAccess(db, tom.id, [{ principal_id: karl.id, role: 'writer' }]);
    const k = getPrincipal(db, karl.id)!;
    expect(profilesFor(db, k, 'read')).toEqual([]);
    setAccess(db, tom.id, [{ principal_id: karl.id, role: 'writer' }, { principal_id: fenna.id, role: 'reader' }]);
    expect(profilesFor(db, k, 'read').map((p) => p.name)).toEqual(['Tom']);
    expect(profilesFor(db, k, 'write')).toEqual([]); // Fenna may only read
    setAccess(db, tom.id, [{ principal_id: fenna.id, role: 'writer' }]);
    expect(profilesFor(db, k, 'read')).toEqual([]); // Karl isn't listed himself
  });

  it('QC313-1: a primary and its sub-bots share one voice allowance', () => {
    const { db } = makeDeps();
    const { fenna, karl } = team(db);
    const tom = createProfile(db, { name: 'Tom', channels: ['x-post'] });
    setAccess(db, tom.id, [{ principal_id: fenna.id, role: 'writer' }, { principal_id: karl.id, role: 'writer' }]);
    const was = VOICE_LIMITS.perHourItems;
    VOICE_LIMITS.perHourItems = 2;
    try {
      const draft = (k: string) => ({ draft_key: k, channel: 'x-post', text: `Draft ${k}.` });
      recordDrafts(db, fenna, tom, { drafts: [draft('D-1'), draft('D-2')] });
      // Karl named through Fenna's connection: the same allowance, already used.
      expect(() => recordDrafts(db, getPrincipal(db, karl.id)!, tom, { drafts: [draft('D-3')] })).toThrow(/per connection/);
      expect(db.prepare('SELECT created_by, via FROM voice_items ORDER BY draft_key').all()).toEqual([
        { created_by: fenna.id, via: fenna.id },
        { created_by: fenna.id, via: fenna.id },
      ]);
    } finally {
      VOICE_LIMITS.perHourItems = was;
    }
  });
});