import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backupAndPrune, backupsDir, createBackup, KEEP, listBackups, verifyBackup } from '../src/backup/backups.js';
import { getPrincipal } from '../src/principals.js';
import { visibleNoticeIds } from '../src/work/work.js';
import { harness, type Harness } from './helpers.js';

// Broad QC round 5: stopping an agent never releases work held between it and others (QC5-1); proposals
// follow the work's live channel, their decisions' notices too (QC5-2); a Square backup and the recovery drill check
// every artifact the Square names against its hash and size (QC5-3); polling notices during a hold keeps the held ones
// for later (QC5-4).

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(async () => {
  await h.close();
});

async function agent(name: string, vendor: string) {
  const a = await h.addAgent({ name, vendor, reachability: ['pull'] });
  return { ...a, c: await h.mcp(a.key) };
}
async function allowWork(id: string) {
  const access = (await h.api('GET', `/api/v1/agents/${id}/access`)).body as { rules: unknown[]; rules_rev: string };
  const r = await h.api('PATCH', `/api/v1/agents/${id}`, { rules: [...access.rules, { effect: 'allow', action: 'work.create', target: '*' }], rules_rev: access.rules_rev });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}
async function mediate(a: string, b: string, mode: string) {
  for (const [from, to] of [[a, b], [b, a]]) expect((await h.api('PUT', '/api/v1/mediation', { from_id: from, to_id: to, mode })).status).toBe(200);
}
type Agent = Awaited<ReturnType<typeof agent>>;
const sees = async (who: Agent, workId: string) => (await h.tool(who.c, 'square_work_get', { work_id: workId })).error === undefined;
const listed = async (who: Agent) => ((await h.tool(who.c, 'square_work_list')).work as { id: string }[]).map((w) => w.id);
const kinds = async (who: Agent) => ((await h.tool(who.c, 'square_notices')).notices as { kind: string; text: string }[]).map((n) => n.kind);

describe('QC5-1: stopping an agent never releases work held between it and the others', () => {
  it('held work stays held when its creator is disabled, then removed, and when its reviewer is disabled', async () => {
    const fable = await agent('Fable', 'anthropic');
    const codex = await agent('Codex', 'openai');
    await allowWork(fable.id);
    // Across vendors: held for the owner.
    const held = await h.tool(fable.c, 'square_work_create', { title: 'Plan', goal: 'A goal only Codex should not see yet.', criteria: ['Written'], assignee_id: codex.id });
    expect(held.held).toMatch(/waits for the owner/);
    const id = (held.work as { id: string }).id;
    expect(await sees(codex, id)).toBe(false);

    expect((await h.api('PATCH', `/api/v1/agents/${fable.id}`, { status: 'disabled' })).status).toBe(200);
    expect(await sees(codex, id)).toBe(false);
    expect(await listed(codex)).toEqual([]);
    expect((await h.tool(codex.c, 'square_work_start', { work_id: id })).error).toBe('NOT_FOUND');
    expect(await kinds(codex)).toEqual([]);

    expect((await h.api('DELETE', `/api/v1/agents/${fable.id}`)).status).toBe(200);
    expect(getPrincipal(h.sq.db, fable.id)?.status).toBe('removed');
    expect(await sees(codex, id)).toBe(false);
    expect(await listed(codex)).toEqual([]);
    expect((await h.tool(codex.c, 'square_work_start', { work_id: id })).error).toBe('NOT_FOUND');
    expect(await kinds(codex)).toEqual([]);
    // The owner still sees it, and may cancel it.
    expect((await h.api('GET', `/api/v1/work/${id}`)).status).toBe(200);
  });

  it('disabling a cross-vendor reviewer doesn’t open what was held between it and the others', async () => {
    const fable = await agent('Fable', 'anthropic');
    const sonnet = await agent('Sonnet', 'anthropic');
    const codex = await agent('Codex', 'openai');
    await allowWork(fable.id);
    const held = await h.tool(fable.c, 'square_work_create', { title: 'Plan', goal: 'G', criteria: ['Written'], assignee_id: sonnet.id, reviewer_id: codex.id });
    const id = (held.work as { id: string }).id;
    expect(held.held).toMatch(/waits for the owner/);
    expect(await sees(sonnet, id)).toBe(false);
    expect((await h.api('PATCH', `/api/v1/agents/${codex.id}`, { status: 'disabled' })).status).toBe(200);
    expect(await sees(sonnet, id)).toBe(false);
    expect(await sees(fable, id)).toBe(false);
    expect(await listed(sonnet)).toEqual([]);
  });
});

describe('QC5-2: proposals follow the work’s live channel', () => {
  it('a held channel hides another agent’s proposal from the assignee, refuses its decision, and keeps the decision’s notice until it passes', async () => {
    const fable = await agent('Fable', 'anthropic');
    const sonnet = await agent('Sonnet', 'anthropic');
    await allowWork(fable.id);
    const made = await h.tool(fable.c, 'square_work_create', { title: 'Plan', goal: 'G', criteria: ['Written'], assignee_id: sonnet.id });
    const id = (made.work as { id: string }).id;
    expect(made.held).toBeUndefined();
    const v = (await h.tool(sonnet.c, 'square_artifact_put', { work_id: id, name: 'plan.md', media_type: 'text/markdown', text: '# Plan\n' })).version as { id: string; artifact_id: string };
    const p1 = (await h.tool(fable.c, 'square_propose_edit', { artifact_id: v.artifact_id, base_version_id: v.id, text: '# Plan v2\n', note: 'A note for Sonnet' })).proposal as { id: string };
    const p2 = (await h.tool(fable.c, 'square_propose_edit', { artifact_id: v.artifact_id, base_version_id: v.id, text: '# Plan v3\n', note: 'Another' })).proposal as { id: string };
    const ids = async (who: Agent) => ((await h.tool(who.c, 'square_proposals')).proposals as { id: string }[]).map((p) => p.id);
    expect((await ids(sonnet)).sort()).toEqual([p1.id, p2.id].sort());

    // The owner holds what passes between them: Sonnet no longer lists or decides Fable's proposals.
    await mediate(fable.id, sonnet.id, 'hold');
    expect(await sees(sonnet, id)).toBe(false);
    expect(await ids(sonnet)).toEqual([]);
    expect(JSON.stringify(await h.tool(sonnet.c, 'square_proposals'))).not.toContain('A note for Sonnet');
    expect((await h.tool(sonnet.c, 'square_proposal_decide', { proposal_id: p1.id, accept: false, reason: 'secret words' })).error).toBe('NOT_FOUND');
    expect((await h.tool(sonnet.c, 'square_proposal_decide', { proposal_id: p2.id, accept: true })).error).toBe('NOT_FOUND');
    expect(h.sq.db.prepare("SELECT COUNT(*) AS n FROM proposals WHERE state = 'pending'").get()).toEqual({ n: 2 });
    // Its author still lists its own.
    expect((await ids(fable)).sort()).toEqual([p1.id, p2.id].sort());

    // Let pass: Sonnet decides; then held again before Fable reads its notice: the reason waits with the work.
    await mediate(fable.id, sonnet.id, 'pass_through');
    expect((await h.tool(sonnet.c, 'square_proposal_decide', { proposal_id: p1.id, accept: false, reason: 'Words for Fable' })).error).toBeUndefined();
    await mediate(fable.id, sonnet.id, 'hold');
    const fableNotices = await h.tool(fable.c, 'square_notices');
    expect(JSON.stringify(fableNotices)).not.toContain('Words for Fable');
    await mediate(fable.id, sonnet.id, 'pass_through');
    const after = (await h.tool(fable.c, 'square_notices')).notices as { kind: string; text: string }[];
    expect(after.map((n) => n.kind)).toEqual(['proposal.rejected']);
    expect(after[0]!.text).toContain('Words for Fable');
    // The owner's own decision is the owner's word, given whatever the channel.
    await mediate(fable.id, sonnet.id, 'hold');
    expect((await h.api('POST', `/api/v1/proposals/${p2.id}/decide`, { accept: false, reason: 'Owner says no' })).status).toBe(200);
    expect(await kinds(fable)).toEqual(['proposal.rejected']);
  });
});

describe('QC5-4: polling notices during a hold', () => {
  it('keeps the held assignment’s notice, and gives it once the owner lets the pair pass; hidden ones never crowd out readable ones', async () => {
    const fable = await agent('Fable', 'anthropic');
    const codex = await agent('Codex', 'openai');
    await allowWork(fable.id);
    const held = await h.tool(fable.c, 'square_work_create', { title: 'Plan', goal: 'G', criteria: ['Written'], assignee_id: codex.id });
    const id = (held.work as { id: string }).id;
    expect(held.held).toMatch(/waits for the owner/);
    // Polled while held: nothing given, nothing consumed.
    expect(await kinds(codex)).toEqual([]);
    expect(await kinds(codex)).toEqual([]);
    expect(h.sq.db.prepare("SELECT read_at FROM notices WHERE principal_id = ? AND kind = 'work.assigned'").get(codex.id)).toEqual({ read_at: null });

    // Hidden ones never hide a readable one behind them (more than a page of them first).
    const old = new Date(Date.now() - 3_600_000).toISOString();
    const ins = h.sq.db.prepare("INSERT INTO notices (id, principal_id, kind, subject, text, created_at) VALUES (?, ?, 'work.changes_requested', ?, 'Held.', ?)");
    for (let i = 0; i < 250; i++) ins.run(`ntc_held${String(i).padStart(4, '0')}`, codex.id, id, old);
    h.sq.db.prepare("INSERT INTO notices (id, principal_id, kind, subject, text, created_at) VALUES ('ntc_zzreadable', ?, 'proposal.accepted', 'prp_none', 'Readable.', ?)").run(codex.id, new Date().toISOString());
    expect(await kinds(codex)).toEqual(['proposal.accepted']);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM notices WHERE principal_id = ? AND read_at IS NULL').get(codex.id)).toEqual({ n: 251 });
    h.sq.db.prepare("DELETE FROM notices WHERE id LIKE 'ntc_held%'").run();

    // The owner lets the pair pass: the assignment is given (once), and the wake-ups look again.
    const marks = () => (h.sq.db.prepare('SELECT n FROM wake_marks WHERE principal_id = ?').get(codex.id) as { n: number } | undefined)?.n ?? 0;
    const before = marks();
    const codexP = getPrincipal(h.sq.db, codex.id)!;
    expect(visibleNoticeIds(h.sq, codexP)).toEqual([]);
    await mediate(fable.id, codex.id, 'pass_through');
    expect(marks()).toBeGreaterThan(before);
    expect(visibleNoticeIds(h.sq, codexP).length).toBe(1);
    expect(await sees(codex, id)).toBe(true);
    expect(await kinds(codex)).toEqual(['work.assigned']);
    expect(await kinds(codex)).toEqual([]);
  });

  it('a notice withdrawn for good (its schedule gone) is marked read when polled, not kept', async () => {
    const codex = await agent('Codex', 'openai');
    h.sq.db.prepare("INSERT INTO notices (id, principal_id, kind, subject, text, created_at) VALUES ('ntc_gone', ?, 'schedule.fired', 'sch_gone', 'Old.', ?)").run(codex.id, new Date().toISOString());
    expect(await kinds(codex)).toEqual([]);
    expect(h.sq.db.prepare("SELECT read_at IS NOT NULL AS r FROM notices WHERE id = 'ntc_gone'").get()).toEqual({ r: 1 });
  });
});

describe('QC5-3: every artifact a Square backup names is there and whole', () => {
  async function artifact() {
    const builder = await agent('Builder', 'anthropic');
    const w = (await h.api('POST', '/api/v1/work', { title: 'T', goal: 'G', criteria: ['C'], assignee_id: builder.id })).body.work as { id: string };
    const text = 'Region,Sales\nNorth,10\n'.repeat(20);
    expect((await h.tool(builder.c, 'square_artifact_put', { work_id: w.id, name: 'a.csv', media_type: 'text/csv', text })).error).toBeUndefined();
    const sha = createHash('sha256').update(text).digest('hex');
    return { sha, file: path.join(h.sq.config.dataDir, 'artifacts', sha.slice(0, 2), sha) };
  }
  const damage = (f: string) => {
    fs.chmodSync(f, 0o600);
    const fd = fs.openSync(f, 'r+');
    fs.writeSync(fd, 'X', 3);
    fs.closeSync(fd);
  };

  it('refuses to make a backup naming a damaged or missing artifact, and removes no older one', async () => {
    const { sha, file } = await artifact();
    const good = fs.readFileSync(file);
    const kept: string[] = [];
    for (let i = 0; i < KEEP; i++) {
      kept.push(createBackup(h.sq, 'test').id);
      h.clock.advance(2_000);
    }
    expect((await verifyBackup(h.sq, kept[0]!)).ok).toBe(true);
    const ids = () => listBackups(h.sq).map((b) => b.id).sort();
    expect(ids()).toEqual([...kept].sort());

    // Damaged in place (same name, same size): refused, named, nothing published or removed. (The live file gets bytes of
    // its own first: the backups above share them by hard link, M1-21, and this is about the live file; since M3-5 a
    // backup is checked before it can take a place, so ones damaged through the link would rightly drop out.)
    fs.chmodSync(file, 0o600);
    fs.rmSync(file);
    fs.writeFileSync(file, good, { mode: 0o600 });
    damage(file);
    expect(() => createBackup(h.sq, 'test')).toThrow(new RegExp(`missing or damaged.*${sha}.*damaged`));
    expect(ids()).toEqual([...kept].sort());
    expect(fs.readdirSync(backupsDir(h.sq)).filter((d) => d.startsWith('.'))).toEqual([]);

    // Missing (deleted before the backup): refused, named.
    fs.rmSync(file);
    expect(() => createBackup(h.sq, 'test')).toThrow(new RegExp(`${sha}.*not in this backup`));
    expect(ids()).toEqual([...kept].sort());

    // Put right: made again, and only now is the oldest rotated out.
    fs.writeFileSync(file, good, { mode: 0o400 });
    // Rotated only by a backup that passed its verification (M3-5), as the worker and backup:run make them.
    const fresh = (await backupAndPrune(h.sq, 'test')).backup;
    expect((await verifyBackup(h.sq, fresh.id)).ok).toBe(true);
    expect(ids()).toEqual([...kept.slice(1), fresh.id].sort());
  });

  it('verification checks every artifact the backup’s square.db names, even where its manifest vouches for the damage', async () => {
    const { sha } = await artifact();
    const b = createBackup(h.sq, 'test');
    const dir = path.join(backupsDir(h.sq), b.id);
    const rel = path.join('artifacts', sha.slice(0, 2), sha);
    // A backup as an older release made it: the blob damaged and its manifest made to agree with the damaged bytes.
    const copy = path.join(dir, rel);
    const bytes = Buffer.from(fs.readFileSync(copy));
    fs.rmSync(copy);
    bytes[3] = 0x58;
    fs.writeFileSync(copy, bytes);
    const mf = path.join(dir, 'manifest.json');
    const m = JSON.parse(fs.readFileSync(mf, 'utf8')) as { files: { path: string; size: number; sha256: string }[] };
    for (const f of m.files) if (f.path === rel) f.sha256 = createHash('sha256').update(bytes).digest('hex');
    fs.writeFileSync(mf, JSON.stringify(m));
    const v = await verifyBackup(h.sq, b.id);
    expect(v.ok).toBe(false);
    expect(v.problems.join('\n')).toMatch(new RegExp(`${sha}.*damaged`));
    // And one left out of the manifest and the folder altogether.
    fs.rmSync(copy);
    fs.writeFileSync(mf, JSON.stringify({ ...m, files: m.files.filter((f) => f.path !== rel) }));
    expect((await verifyBackup(h.sq, b.id)).problems.join('\n')).toMatch(new RegExp(`${sha}.*not in this backup`));
  });
});
