import { describe, expect, it } from 'vitest';
import { presetPolicy } from '../src/agents.js';
import { DIGEST_LIMITS, digestOf, planDigest, scheduleBriefs, scheduleDigests, splitParts } from '../src/digests.js';
import { appFetch } from '../src/memory.js';
import { loadPlaybook } from '../src/playbooks.js';
import { listAliases, renameProject } from '../src/projects.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy } from '../src/principals.js';
import { MIGRATIONS, trustFingerprints, upgradeFingerprints } from '../src/db/migrations.js';
import { getRecord, ingestSourceItem, insertRecord, ownerEditRecord } from '../src/records.js';
import { nextWork, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const ADMIN = 'http://127.0.0.1:7411';
const pb = (task: string) => loadPlaybook(PLAYBOOKS_DIR, task);

function setup() {
  const { db } = makeDeps();
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const session = (title: string, chars: number, project: string | null = 'Orbit', ref = title) =>
    ingestSourceItem(db, {
      source: 'claude-code',
      sourceRef: ref,
      type: 'conversation',
      title,
      project,
      bodyMd: Array.from({ length: Math.ceil(chars / 60) }, (_, i) => `**User:** step ${i} of the build, nothing secret here.\n\n`).join('').slice(0, chars),
    }).recordId;
  /** Answers every pending item of a task the way ChatGPT would (citing its first input). */
  const answer = (task: string, extra: Record<string, unknown> = {}) => {
    const out: string[] = [];
    for (let batch = nextWork(db, pb(task), 1); batch.items.length; batch = nextWork(db, pb(task), 1)) {
      const item = batch.items[0]!;
      const r = submitResult(db, pb(task), chatgpt, {
        work_id: item.work_id,
        playbook_version: pb(task).version,
        model: 'gpt-6.1-sol',
        title: `${task} ${item.params?.mode ?? ''} ${item.params?.part ?? ''}`.trim(),
        summary_md: `## Outcome\nDone. [${item.records[0]!.record_id}]`,
        ...extra,
      });
      if (r.status !== 'accepted') throw new Error(JSON.stringify(r));
      out.push(r.record_id);
    }
    return out;
  };
  return { db, chatgpt, session, answer };
}

describe('digests', () => {
  it('splits long text at message boundaries, within the part size', () => {
    const body = 'x'.repeat(70_000) + '\n\n' + 'y'.repeat(70_000) + '\n\n' + 'z'.repeat(10);
    const parts = splitParts(body);
    expect(parts).toEqual([
      { start: 0, end: 70_002 },
      { start: 70_002, end: body.length },
    ]);
    expect(parts.every((p) => p.end - p.start <= DIGEST_LIMITS.partChars)).toBe(true);
  });

  it('digests a long session whole, and a record that grows again later', () => {
    const { db, session, answer } = setup();
    const id = session('Orbit build', 20_000);
    session('Short note', 500, 'Orbit', 'short');
    expect(scheduleDigests(db)).toHaveLength(1); // the short one needs none
    expect(scheduleDigests(db)).toEqual([]); // one pending at a time
    const [digest] = answer('digest');
    expect(getRecord(db, digest!)).toMatchObject({ type: 'digest', project: 'Orbit', kind: 'derived' });
    expect(digestOf(db, id)).toBe(digest);
    expect(scheduleDigests(db)).toEqual([]); // current
  });

  it('digests a very long session in parts, combines them, and reuses unchanged parts when it grows', () => {
    const { db, session, answer } = setup();
    const id = session('Huge session', 250_000);
    const queued = scheduleDigests(db);
    expect(queued.length).toBe(3); // three parts
    const first = nextWork(db, pb('digest'), 1).items[0]!;
    expect(first.params).toMatchObject({ mode: 'part', part: 1, parts: 3 });
    expect(first.records[0]!.body.length).toBeLessThanOrEqual(DIGEST_LIMITS.partChars);
    const parts = answer('digest'); // parts 1-3, then the combine item queued by the last one
    expect(parts).toHaveLength(4);
    const combined = parts.at(-1)!;
    expect(getRecord(db, combined)).toMatchObject({ type: 'digest' });
    expect(getRecord(db, parts[0]!)).toMatchObject({ type: 'digest-part', lifecycle_state: 'archived' });
    expect(digestOf(db, id)).toBe(combined);

    // The session grows: only the last part changed; after a day a new digest is planned.
    ingestSourceItem(db, { source: 'claude-code', sourceRef: 'Huge session', type: 'conversation', title: 'Huge session', project: 'Orbit', bodyMd: `${getRecord(db, id)!.body_md}\n\n**User:** one more step.` });
    expect(scheduleDigests(db)).toEqual([]); // rebuilt at most daily
    const later = scheduleDigests(db, Date.now() + 25 * 3600_000);
    expect(later).toHaveLength(1); // just the last part
    const again = answer('digest');
    expect(again).toHaveLength(2); // that part, then the combine
    expect(getRecord(db, combined)!.lifecycle_state).toBe('superseded');
    expect(digestOf(db, id)).toBe(again.at(-1));
  });

  it('parts reused after a session grows are current again, so the new digest is not stale', () => {
    const { db, session, answer } = setup();
    const id = session('Huge session', 250_000);
    scheduleDigests(db);
    answer('digest');
    ingestSourceItem(db, { source: 'claude-code', sourceRef: 'Huge session', type: 'conversation', title: 'Huge session', project: 'Orbit', bodyMd: `${getRecord(db, id)!.body_md}\n\n**User:** one more step.` });
    scheduleDigests(db, Date.now() + 25 * 3600_000);
    const again = answer('digest');
    const combined = again.at(-1)!;
    expect(digestOf(db, id)).toBe(combined);
    expect(getRecord(db, combined)!.stale).toBe(0);
    expect(scheduleDigests(db, Date.now() + 50 * 3600_000)).toEqual([]); // current
  });

  it('a changed title or project gets a new digest (from the same parts), dated by its record', () => {
    const { db, session, answer } = setup();
    const id = session('Orbit build', 20_000);
    db.prepare("UPDATE records SET source_modified_at = '2026-01-02T03:04:05.000Z' WHERE id = ?").run(id);
    scheduleDigests(db);
    const [digest] = answer('digest');
    expect(getRecord(db, digest!)!.source_created_at).toBe('2026-01-02T03:04:05.000Z');
    ownerEditRecord(db, id, { project: 'Atlas' });
    expect(scheduleDigests(db)).toEqual([]); // at most daily
    expect(scheduleDigests(db, Date.now() + 25 * 3600_000)).toHaveLength(1);
    const [digest2] = answer('digest');
    expect(getRecord(db, digest2!)!.project).toBe('Atlas');
    expect(getRecord(db, digest!)!.lifecycle_state).toBe('superseded');
  });

  it('a session with no project gets the project its digest names', () => {
    const { db, session, answer } = setup();
    session('Loose session', 20_000, null);
    scheduleDigests(db);
    const [digest] = answer('digest', { project: 'Orbit' });
    expect(getRecord(db, digest!)!.project).toBe('Orbit');
  });

  it('a long transcript points its readers to its digest', () => {
    const { db, chatgpt, session, answer } = setup();
    const id = session('Orbit build', 20_000);
    scheduleDigests(db);
    const [digest] = answer('digest');
    const doc = appFetch(db, chatgpt, id, ADMIN)!;
    expect(doc.text.startsWith(`> A digest of this conversation`)).toBe(true);
    expect(doc.text).toContain(`[${digest}]`);
    expect(doc.metadata.digest_record_id).toBe(digest);
  });
});

describe('project briefs', () => {
  it('waits for digests, then writes one brief per project that supersedes the last', () => {
    const { db, session, answer } = setup();
    session('Orbit build', 20_000);
    insertRecord(db, { kind: 'source', type: 'decision', title: 'Pricing decided', source: 'manual', bodyMd: 'One-time pricing.', originKind: 'owner', project: 'Orbit' });
    scheduleDigests(db);
    expect(scheduleBriefs(db)).toEqual([]); // its digest is still pending
    answer('digest');
    const queued = scheduleBriefs(db);
    expect(queued).toHaveLength(1);
    const item = nextWork(db, pb('brief'), 1).items[0]!;
    expect(item.records.map((r) => r.type).sort()).toEqual(['decision', 'digest']); // the digest, not the transcript
    const [brief] = answer('brief');
    expect(getRecord(db, brief!)).toMatchObject({ type: 'brief', project: 'Orbit' });
    insertRecord(db, { kind: 'source', type: 'note', title: 'New plan', source: 'manual', bodyMd: 'Changed course.', originKind: 'owner', project: 'Orbit' });
    expect(scheduleBriefs(db)).toEqual([]); // at most daily
    expect(scheduleBriefs(db, Date.now() + 25 * 3600_000)).toHaveLength(1);
    const next = nextWork(db, pb('brief'), 1).items[0]!;
    expect(next.records.map((r) => r.record_id)).toContain(brief); // the previous brief, for continuity
    const [brief2] = answer('brief');
    expect(getRecord(db, brief!)!.lifecycle_state).toBe('superseded');
    expect(getRecord(db, brief2!)!.lifecycle_state).toBe('active');
  });

  it('a rebuild leaves out a stale previous brief, and its replacement is current', () => {
    const { db, answer } = setup();
    const note = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan A.', originKind: 'owner', project: 'Orbit' });
    insertRecord(db, { kind: 'source', type: 'decision', title: 'Pricing', source: 'manual', bodyMd: 'One-time.', originKind: 'owner', project: 'Orbit' });
    scheduleBriefs(db);
    const [brief] = answer('brief');
    // Editing an input makes the brief stale; the next one is written from current records only.
    ownerEditRecord(db, note, { bodyMd: 'Plan B.' });
    expect(getRecord(db, brief!)!.stale).toBe(1);
    expect(scheduleBriefs(db, Date.now() + 25 * 3600_000)).toHaveLength(1);
    const item = nextWork(db, pb('brief'), 1).items[0]!;
    expect(item.records.map((r) => r.record_id)).not.toContain(brief);
    const [brief2] = answer('brief');
    expect(getRecord(db, brief2!)).toMatchObject({ stale: 0, lifecycle_state: 'active' });
    expect(getRecord(db, brief!)!.lifecycle_state).toBe('superseded');
    expect(scheduleBriefs(db, Date.now() + 50 * 3600_000)).toEqual([]); // current
  });

  it('rejected records are left out; work that loses an input to rejection is withdrawn', () => {
    const { db, session, answer } = setup();
    const rejected = session('Wrong session', 20_000);
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(rejected);
    expect(scheduleDigests(db)).toEqual([]); // no digest of what the owner rejected
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan A.', originKind: 'owner', project: 'Orbit' });
    insertRecord(db, { kind: 'source', type: 'decision', title: 'Pricing', source: 'manual', bodyMd: 'One-time.', originKind: 'owner', project: 'Orbit' });
    expect(scheduleBriefs(db)).toHaveLength(1);
    const item = nextWork(db, pb('brief'), 1).items[0]!;
    expect(item.records.map((r) => r.record_id)).not.toContain(rejected);
    // Rejected after it was handed out: the result is refused and the work withdrawn.
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(a);
    const r = submitResult(db, pb('brief'), getPrincipal(db, (db.prepare("SELECT id FROM principals WHERE kind = 'chatgpt'").get() as { id: string }).id)!, {
      work_id: item.work_id,
      playbook_version: pb('brief').version,
      model: 'gpt-6.1-sol',
      title: 'Orbit brief',
      summary_md: `Current. [${a}]`,
    });
    expect(r.status).toBe('rejected');
    expect((db.prepare('SELECT status FROM work_items WHERE id = ?').get(item.work_id) as { status: string }).status).toBe('cancelled');
    expect(answer('brief')).toEqual([]);
    // Queued again from what is left.
    expect(scheduleBriefs(db)).toEqual([]); // one record left: too few for a brief
  });

  it("a rejected session's digest is no brief input either", () => {
    const { db, session, answer } = setup();
    const s = session('Wrong session', 20_000);
    insertRecord(db, { kind: 'source', type: 'decision', title: 'Pricing', source: 'manual', bodyMd: 'One-time.', originKind: 'owner', project: 'Orbit' });
    insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan A.', originKind: 'owner', project: 'Orbit' });
    scheduleDigests(db);
    const [digest] = answer('digest');
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(s);
    expect(scheduleBriefs(db)).toHaveLength(1);
    const item = nextWork(db, pb('brief'), 1).items[0]!;
    expect(item.records.map((r) => r.record_id)).not.toContain(digest);
  });

  it('a rejected digest part is written again, not reused', () => {
    const { db, session, answer } = setup();
    const id = session('Huge session', 250_000);
    scheduleDigests(db);
    answer('digest');
    const part1 = (db.prepare('SELECT part_record_id FROM digest_parts WHERE record_id = ? AND part_index = 0').get(id) as { part_record_id: string }).part_record_id;
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(part1);
    ingestSourceItem(db, { source: 'claude-code', sourceRef: 'Huge session', type: 'conversation', title: 'Huge session', project: 'Orbit', bodyMd: `${getRecord(db, id)!.body_md}\n\n**User:** one more step.` });
    const queued = scheduleDigests(db, Date.now() + 25 * 3600_000);
    expect(queued).toHaveLength(2); // the rejected first part and the changed last part
    const parts = queued.map((w) => JSON.parse((db.prepare('SELECT params FROM work_items WHERE id = ?').get(w) as { params: string }).params).part as number);
    expect(parts.sort()).toEqual([1, 3]);
  });

  it('a rejected digest is written again, and its record stands in for it meanwhile', () => {
    const { db, session, answer } = setup();
    const s = session('Orbit build', 20_000);
    insertRecord(db, { kind: 'source', type: 'decision', title: 'Pricing', source: 'manual', bodyMd: 'One-time.', originKind: 'owner', project: 'Orbit' });
    scheduleDigests(db);
    const [digest] = answer('digest');
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(digest);
    expect(scheduleBriefs(db)).toHaveLength(1);
    const item = nextWork(db, pb('brief'), 1).items[0]!;
    expect(item.records.map((r) => r.record_id)).toContain(s); // the session itself, not its rejected digest
    expect(item.records.map((r) => r.record_id)).not.toContain(digest);
    expect(scheduleDigests(db)).toEqual([]); // at most daily
    expect(scheduleDigests(db, Date.now() + 25 * 3600_000)).toHaveLength(1);
  });

  it('a combined digest built on a rejected part gives way to its session; a rejected brief is rewritten', () => {
    const { db, session, answer } = setup();
    const s = session('Huge session', 250_000);
    insertRecord(db, { kind: 'source', type: 'decision', title: 'Pricing', source: 'manual', bodyMd: 'One-time.', originKind: 'owner', project: 'Orbit' });
    scheduleDigests(db);
    answer('digest');
    const part = (db.prepare('SELECT part_record_id FROM digest_parts WHERE record_id = ? AND part_index = 0').get(s) as { part_record_id: string }).part_record_id;
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(part);
    expect(scheduleBriefs(db)).toHaveLength(1);
    const item = nextWork(db, pb('brief'), 1).items[0]!;
    expect(item.records.map((r) => r.record_id)).toContain(s);
    const [brief] = answer('brief');
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(brief);
    expect(scheduleBriefs(db)).toEqual([]); // at most daily
    expect(scheduleBriefs(db, Date.now() + 25 * 3600_000)).toHaveLength(1);
  });

  it('a renamed project gets a new brief (its basis covers the project name)', () => {
    const { db, answer } = setup();
    for (const t of ['Plan', 'Pricing']) insertRecord(db, { kind: 'source', type: 'note', title: t, source: 'manual', bodyMd: `${t}.`, originKind: 'owner', project: 'Orbit' });
    scheduleBriefs(db);
    answer('brief');
    renameProject(db, 'Orbit', 'Atlas');
    expect(scheduleBriefs(db)).toEqual([]); // at most daily
    expect(scheduleBriefs(db, Date.now() + 25 * 3600_000)).toHaveLength(1);
  });

  it('a renamed project keeps its brief; a merged one is superseded by the target brief', () => {
    const { db, answer } = setup();
    for (const p of ['Orbit', 'Orbit', 'Atlas', 'Atlas']) insertRecord(db, { kind: 'source', type: 'note', title: `${p} note ${Math.random()}`, source: 'manual', bodyMd: `About ${p}.`, originKind: 'owner', project: p });
    scheduleBriefs(db);
    const briefs = answer('brief');
    expect(briefs).toHaveLength(2);
    const orbitBrief = (db.prepare("SELECT brief_record_id FROM briefs WHERE project_folded = 'orbit'").get() as { brief_record_id: string }).brief_record_id;
    const atlasBrief = (db.prepare("SELECT brief_record_id FROM briefs WHERE project_folded = 'atlas'").get() as { brief_record_id: string }).brief_record_id;
    renameProject(db, 'Orbit', 'Orbit Two');
    expect(db.prepare("SELECT brief_record_id FROM briefs WHERE project_folded = 'orbit two'").get()).toEqual({ brief_record_id: orbitBrief });
    renameProject(db, 'Orbit Two', 'Atlas'); // a merge
    expect(getRecord(db, orbitBrief)!.lifecycle_state).toBe('superseded');
    expect(getRecord(db, atlasBrief)!.lifecycle_state).toBe('active');
    expect(db.prepare("SELECT COUNT(*) AS n FROM briefs").get()).toEqual({ n: 1 });
  });

  it('bot inbox projects get no brief', () => {
    const { db } = setup();
    const bot = createPrincipal(db, { kind: 'agent', name: 'Scout' });
    setPrincipalPolicy(db, bot.id, null, JSON.stringify(presetPolicy('team', 'Scout inbox', true)));
    for (const t of ['a', 'b']) insertRecord(db, { kind: 'source', type: 'note', title: t, source: 'scout', bodyMd: t, originKind: 'agent', project: 'Scout inbox' });
    expect(scheduleBriefs(db)).toEqual([]);
  });
});

describe('project names', () => {
  it('folder names are not projects; renames move records, keep an alias and follow bot policies', () => {
    const { db } = setup();
    const folder = insertRecord(db, { kind: 'source', type: 'note', title: 'From System32', source: 'claude-code', bodyMd: 'x', originKind: 'source', project: 'system32' });
    expect(getRecord(db, folder)!.project).toBeNull(); // migration 20's alias
    const old = insertRecord(db, { kind: 'source', type: 'note', title: 'Old name', source: 'claude-code', bodyMd: 'x', originKind: 'source', project: 'APP-Build-Linux-2025-03-07' });
    const bot = createPrincipal(db, { kind: 'agent', name: 'Scout' });
    setPrincipalPolicy(db, bot.id, null, JSON.stringify({ read: { team: false, allow: [{ field: 'project', value: 'app-build-linux-2025-03-07' }], deny: [] }, write: { project: 'Scout inbox', perHour: 60 } }));
    expect(renameProject(db, 'APP-Build-Linux-2025-03-07', '.APP')).toEqual({ records: 1, policies: 1 });
    expect(getRecord(db, old)!.project).toBe('.APP');
    expect(JSON.parse(getPrincipal(db, bot.id)!.policy!).read.allow[0].value).toBe('.APP');
    const arriving = insertRecord(db, { kind: 'source', type: 'note', title: 'New, old name', source: 'claude-code', bodyMd: 'x', originKind: 'source', project: 'app-build-linux-2025-03-07' });
    expect(getRecord(db, arriving)!.project).toBe('.APP');
    expect(listAliases(db).find((a) => a.alias === 'APP-Build-Linux-2025-03-07')?.canonical).toBe('.APP');
    // Moving a denied project's records to no project would expose them: refused.
    setPrincipalPolicy(db, bot.id, null, JSON.stringify({ read: { everything: true, team: false, allow: [], deny: [{ field: 'project', value: '.APP' }] }, write: { project: 'Scout inbox', perHour: 60 } }));
    expect(() => renameProject(db, '.APP', null)).toThrow(/denies/);
  });

  it("QC246: a merge that would open the target project to a bot allowed only the merged one is refused", () => {
    const { db } = setup();
    insertRecord(db, { kind: 'source', type: 'note', title: 'Public note', source: 'manual', bodyMd: 'x', originKind: 'owner', project: 'Public' });
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Private note', source: 'manual', bodyMd: 'y', originKind: 'owner', project: 'Private' });
    const bot = createPrincipal(db, { kind: 'agent', name: 'Scout' });
    setPrincipalPolicy(db, bot.id, null, JSON.stringify({ read: { everything: false, team: false, allow: [{ field: 'project', value: 'Public' }], deny: [] }, write: { project: 'Scout inbox', perHour: 60 } }));
    expect(() => renameProject(db, 'Public', 'Private')).toThrow(/Scout may read project "Public" but not "Private"/);
    // Nothing moved, the policy unchanged.
    expect(getRecord(db, secret)!.project).toBe('Private');
    expect(JSON.parse(getPrincipal(db, bot.id)!.policy!).read.allow[0].value).toBe('Public');
    // QC248: into an allowed project with no records yet, too (the records would join what it reads).
    expect(() => renameProject(db, 'Private', 'Elsewhere')).not.toThrow();
    setPrincipalPolicy(db, bot.id, null, JSON.stringify({ read: { everything: false, team: false, allow: [{ field: 'project', value: 'Public' }, { field: 'project', value: 'Empty' }], deny: [] }, write: { project: 'Scout inbox', perHour: 60 } }));
    expect(() => renameProject(db, 'Elsewhere', 'Empty')).toThrow(/may read project "Empty" but not "Elsewhere"/);
    expect(getRecord(db, secret)!.project).toBe('Elsewhere');
    renameProject(db, 'Elsewhere', 'Private');
    setPrincipalPolicy(db, bot.id, null, JSON.stringify({ read: { everything: false, team: false, allow: [{ field: 'project', value: 'Public' }], deny: [] }, write: { project: 'Scout inbox', perHour: 60 } }));
    // QC247: the other way round too (Private's records would join Public, which it may read).
    expect(() => renameProject(db, 'Private', 'Public')).toThrow(/Scout may read project "Public" but not "Private"/);
    expect(getRecord(db, secret)!.project).toBe('Private');
    expect(listAliases(db).some((a) => a.alias === 'Private')).toBe(false);
    // A rename to a new project still carries the rule; so does a merge the bot could already read both sides of.
    expect(renameProject(db, 'Public', 'Open')).toMatchObject({ policies: 1 });
    setPrincipalPolicy(db, bot.id, null, JSON.stringify({ read: { everything: false, team: false, allow: [{ field: 'project', value: 'Open' }, { field: 'project', value: 'Private' }], deny: [] }, write: { project: 'Scout inbox', perHour: 60 } }));
    expect(renameProject(db, 'Open', 'Private')).toMatchObject({ records: 1 });
  });

  it("a source's new project is applied unless the owner moved the record", () => {
    const { db } = setup();
    const item = (project: string | null, body = 'Session text.') =>
      ingestSourceItem(db, { source: 'claude-code', sourceRef: 's1', type: 'conversation', title: 'Session', project, bodyMd: body });
    const id = item('Desktop').recordId; // a folder name: no project
    expect(getRecord(db, id)!.project).toBeNull();
    item('TensorBank'); // T3 Code names the thread's project; same text otherwise
    expect(getRecord(db, id)!.project).toBe('TensorBank');
    item('Orbit', 'Session text, more.');
    expect(getRecord(db, id)!.project).toBe('Orbit');
    // The owner moves it: later source projects no longer move it back.
    ownerEditRecord(db, id, { project: 'Atlas' });
    item('Orbit', 'Session text, even more.');
    item('Lantern');
    expect(getRecord(db, id)!.project).toBe('Atlas');
  });

  it("the owner's project choice holds even after the source agrees with it once", () => {
    const { db } = setup();
    const item = (project: string, body: string) => ingestSourceItem(db, { source: 'claude-code', sourceRef: 'o', type: 'conversation', title: 'S', project, bodyMd: body });
    const id = item('Original', 'v1').recordId;
    ownerEditRecord(db, id, { project: 'Private' });
    item('Private', 'v2'); // the source happens to say the same
    item('Public', 'v3');
    expect(getRecord(db, id)).toMatchObject({ project: 'Private', project_owner_set: 1 });
  });

  it('a record from before source projects were tracked keeps its project; its source project is learned', () => {
    const { db } = setup();
    const item = (project: string | null, body: string) => ingestSourceItem(db, { source: 'claude-code', sourceRef: 'old', type: 'conversation', title: 'Old session', project, bodyMd: body });
    const id = item('Public', 'v1').recordId;
    // As migration 27 leaves an older record whose project the owner may have chosen.
    db.prepare("UPDATE records SET project = 'Private', source_project = 'Private', source_project_known = 0 WHERE id = ?").run(id);
    item('Public', 'v2');
    expect(getRecord(db, id)).toMatchObject({ project: 'Private', source_project: 'Public', source_project_known: 1 });
    item('Lantern', 'v3');
    expect(getRecord(db, id)!.project).toBe('Private'); // now known as moved by the owner
  });

  it('migration 23 carries over only digests that are still current', () => {
    const { db, session, answer } = setup();
    const fresh = session('Fresh session', 20_000);
    const old = session('Old session', 20_000, 'Orbit', 'old');
    scheduleDigests(db);
    answer('digest');
    // As before migration 23: the basis was the body hash. One digest has gone stale since.
    db.prepare('UPDATE digests SET basis = (SELECT body_sha256 FROM records WHERE id = digests.record_id)').run();
    db.prepare('UPDATE records SET stale = 1 WHERE id = (SELECT digest_record_id FROM digests WHERE record_id = ?)').run(old);
    MIGRATIONS.find((m) => m.version === 23)!.run!(db);
    upgradeFingerprints(db); // migration 120 moves the v3 bases migration 23 wrote to v4, as an upgrade runs them in turn
    trustFingerprints(db); // and migration 160 those to v5
    const basis = (id: string) => (db.prepare('SELECT d.basis, r.body_sha256 FROM digests d JOIN records r ON r.id = d.record_id WHERE d.record_id = ?').get(id) as { basis: string; body_sha256: string });
    expect(basis(fresh).basis).not.toBe(basis(fresh).body_sha256); // converted: current
    expect(basis(old).basis).toBe(basis(old).body_sha256); // left as it was: rebuilt
    expect(scheduleDigests(db, Date.now() + 25 * 3600_000)).toHaveLength(1);
  });

  it('migration 20 keeps folder names a bot policy denies or writes to', () => {
    const { db } = setup();
    const bot = createPrincipal(db, { kind: 'agent', name: 'Scout' });
    setPrincipalPolicy(db, bot.id, null, JSON.stringify({ read: { everything: true, team: false, allow: [], deny: [{ field: 'project', value: 'Ｓｙｓｔｅｍ３２' }] }, write: { project: 'Desktop', perHour: 60 } }));
    db.exec('DELETE FROM project_aliases');
    const add = (project: string) => insertRecord(db, { kind: 'source', type: 'note', title: project, source: 'claude-code', bodyMd: 'x', originKind: 'source', project });
    const [sys, desk, tmp] = [add('system32'), add('desktop'), add('tmp')];
    MIGRATIONS.find((m) => m.version === 20)!.run!(db);
    expect(getRecord(db, sys)!.project).toBe('system32');
    expect(getRecord(db, desk)!.project).toBe('desktop');
    expect(getRecord(db, tmp)!.project).toBeNull();
    expect(listAliases(db).map((a) => a.alias)).not.toContain('system32');
  });
});

describe('digest playbooks', () => {
  it('parse', () => {
    expect(planDigest).toBeTypeOf('function');
    expect(pb('digest').task).toBe('digest');
    expect(pb('brief').task).toBe('brief');
  });
});
