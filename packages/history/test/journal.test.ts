import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DevCustodyAdapter, ephemeralHistoryKeys, Journal, type HistorySummary, type JournalOptions } from '../src/index.js';

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-history-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup(over: Partial<JournalOptions> = {}) {
  const dir = tmp();
  let now = Date.parse('2026-10-28T12:00:00Z');
  const clock = { now: () => now, advance: (ms: number) => (now += ms) };
  const custody = new DevCustodyAdapter(path.join(dir, 'custody'));
  const keys = ephemeralHistoryKeys();
  const j = new Journal({ file: path.join(dir, 'history.db'), instanceId: 'inst_test', keys, custody, clock: clock.now, ...over });
  return { j, dir, clock, custody, keys };
}

const ev = (n: number) => ({ type: 'message.submitted', actor: 'prn_a', chain: ['prn_a'], subject: `msg_${n}`, payload: { body: `hello ${n}` } });

describe('journal', () => {
  it('chains, seals, ships and verifies', async () => {
    const { j } = setup();
    for (let i = 0; i < 5; i++) j.append(ev(i));
    expect(j.sealDue()).toEqual([]); // not due yet (10 s, 500 events)
    expect(j.sealDue(true)).toHaveLength(1);
    expect(await j.shipPending()).toBe(1);
    const r = await j.verify();
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.checked_events).toBe(5);
    expect(j.list({ limit: 1 })[0]!.payload).toEqual({ body: 'hello 4' });
  });

  it('refuses updates and deletes through SQL', () => {
    const { j } = setup();
    j.append(ev(1));
    expect(() => j.db.prepare("UPDATE events SET type = 'x.y'").run()).toThrow(/immutable/);
    expect(() => j.db.prepare('DELETE FROM events').run()).toThrow(/append-only/);
  });

  it('detects a rewritten event, even with the triggers dropped', async () => {
    const { j, dir, keys, custody } = setup();
    for (let i = 0; i < 3; i++) j.append(ev(i));
    j.sealDue(true);
    await j.shipPending();
    j.close();
    const raw = new Database(path.join(dir, 'history.db'));
    raw.exec('DROP TRIGGER events_immutable');
    raw.prepare("UPDATE events SET actor = 'prn_b' WHERE seq = 2").run();
    raw.close();
    const again = new Journal({ file: path.join(dir, 'history.db'), instanceId: 'inst_test', keys, custody });
    const r = await again.verify();
    expect(r.ok).toBe(false);
    expect(r.problems.map((p) => p.kind)).toEqual(expect.arrayContaining(['hash_mismatch', 'custody_mismatch']));
  });

  it('detects a truncated tail through custody', async () => {
    const { j, dir, keys, custody } = setup();
    for (let i = 0; i < 3; i++) j.append(ev(i));
    j.sealDue(true);
    await j.shipPending();
    j.close();
    const raw = new Database(path.join(dir, 'history.db'));
    raw.exec('DROP TRIGGER events_append_only; DROP TRIGGER segments_append_only;');
    raw.exec('DELETE FROM events; DELETE FROM segments;');
    raw.close();
    const again = new Journal({ file: path.join(dir, 'history.db'), instanceId: 'inst_test', keys, custody });
    const r = await again.verify();
    expect(r.problems.map((p) => p.kind)).toContain('local_missing');
  });

  it('detects a changed payload', async () => {
    const { j, dir, keys, custody } = setup();
    j.append(ev(1));
    j.close();
    const raw = new Database(path.join(dir, 'history.db'));
    raw.prepare('UPDATE payloads SET ciphertext = randomblob(length(ciphertext))').run();
    raw.close();
    const again = new Journal({ file: path.join(dir, 'history.db'), instanceId: 'inst_test', keys, custody });
    expect((await again.verify()).problems.map((p) => p.kind)).toContain('payload_mismatch');
  });

  it('bounds the custody lag: 30 s or 2,000 events', () => {
    const { j, clock } = setup({ limits: { lagEvents: 10 } });
    j.append(ev(1));
    expect(j.lagExceeded()).toBe(false);
    clock.advance(31_000);
    expect(j.lagExceeded()).toBe(true);
    expect(() => j.assertLagWithinBounds()).toThrow(/custody/);
    j.sealDue();
    expect(j.lagExceeded()).toBe(true); // sealed is not enough: it has to be at the custodian
  });

  it('counts events towards the lag limit', () => {
    const { j } = setup({ limits: { lagEvents: 10 } });
    for (let i = 0; i < 10; i++) j.append(ev(i));
    expect(j.lagExceeded()).toBe(true);
  });

  it('admits external effects only once at the custodian', async () => {
    const { j } = setup();
    const a = await j.admitExternal({ type: 'mediation.released', actor: 'prn_owner', chain: ['prn_owner'], subject: 'msg_1', payload: { x: 1 } });
    expect(a.receipt.location).toMatch(/^dev:segments\//);
    expect(j.status().unshipped).toBe(0);
  });

  it('refuses an external effect when custody fails', async () => {
    const broken = new DevCustodyAdapter(path.join(tmp(), 'c'));
    broken.putSegment = async () => {
      throw new Error('down');
    };
    const { j } = setup({ custody: broken });
    await expect(j.admitExternal({ type: 'mediation.released', actor: 'prn_o', chain: ['prn_o'] })).rejects.toMatchObject({ code: 'CUSTODY_LAG' });
  });

  it('writes one signed checkpoint a day that verify accepts', async () => {
    const { j } = setup();
    j.append(ev(1));
    expect(await j.checkpoint()).not.toBeNull();
    expect(await j.checkpoint()).toBeNull();
    expect((await j.verify()).checkpoints).toBe(1);
  });

  it('summarises and removes history after 30 days, keeping the chain verifiable', async () => {
    const { j, clock } = setup();
    for (let i = 0; i < 4; i++) j.append(ev(i));
    j.sealDue(true);
    await j.shipPending();
    clock.advance(31 * 86_400_000);
    j.append(ev(99));
    j.sealDue(true);
    await j.shipPending();
    const delivered: HistorySummary[] = [];
    const out = await j.applyRetention({ deliver: async (s) => (delivered.push(s), { ref: 'rec_x' }) });
    expect(out.pruned).toBe(4);
    expect(delivered[0]).toMatchObject({ events: 4, first_seq: 1, last_seq: 4, verified: true });
    expect(delivered[0]!.by_type).toEqual({ 'message.submitted': 4 });
    const r = await j.verify();
    expect(r.problems).toEqual([]);
    expect(r.checked_events).toBe(1);
    j.append(ev(100));
    expect((await j.verify()).ok).toBe(true);
    // Nothing more is due.
    expect((await j.applyRetention({ deliver: async () => ({ ref: 'r' }) })).summary).toBeNull();
  });

  it('refuses to summarise away history that does not verify', async () => {
    const { j, dir, keys, custody, clock } = setup();
    j.append(ev(1));
    j.sealDue(true);
    await j.shipPending();
    j.close();
    const raw = new Database(path.join(dir, 'history.db'));
    raw.exec('DROP TRIGGER events_immutable');
    raw.prepare("UPDATE events SET subject = 'msg_other'").run();
    raw.close();
    const again = new Journal({ file: path.join(dir, 'history.db'), instanceId: 'inst_test', keys, custody, clock: clock.now });
    clock.advance(31 * 86_400_000);
    const out = await again.applyRetention({ deliver: async () => ({ ref: 'r' }) });
    expect(out.pruned).toBe(0);
    expect(out.refused).toMatch(/did not verify/);
  });

  it('rejects a history.db from another instance', () => {
    const { dir, keys, custody, j } = setup();
    j.close();
    expect(() => new Journal({ file: path.join(dir, 'history.db'), instanceId: 'inst_other', keys, custody })).toThrow(/another instance/);
  });

  it('rejects a forged retention anchor used to hide deleted history (QC1-1)', async () => {
    const { j, dir, keys, custody, clock } = setup();
    for (let i = 0; i < 3; i++) j.append(ev(i));
    j.sealDue(true);
    await j.shipPending();
    j.close();
    const raw = new Database(path.join(dir, 'history.db'));
    raw.prepare("INSERT INTO anchors (through_seq, last_hash, last_ts, summary_id, summary_ref, created_at, key_id, signature) VALUES (3, 'x', '2026-10-28T12:00:00.000Z', 'sum_x', 'x', '2026-10-28T12:00:01.000Z', 'k', 'AAAA')").run();
    raw.exec('DELETE FROM events; DELETE FROM segments;');
    raw.close();
    const again = new Journal({ file: path.join(dir, 'history.db'), instanceId: 'inst_test', keys, custody, clock: clock.now });
    const kinds = (await again.verify()).problems.map((p) => p.kind);
    expect(kinds).toContain('anchor_invalid');
  });

  it('decides retention by the recorded (hashed) time, not a stored copy of it (QC1-2)', async () => {
    const { j, dir, keys, custody, clock } = setup();
    j.append(ev(1));
    j.sealDue(true);
    await j.shipPending();
    j.close();
    const raw = new Database(path.join(dir, 'history.db'));
    raw.exec('DROP TRIGGER events_immutable');
    raw.prepare('UPDATE events SET ts_ms = 0').run();
    raw.close();
    const again = new Journal({ file: path.join(dir, 'history.db'), instanceId: 'inst_test', keys, custody, clock: clock.now });
    expect((await again.applyRetention({ deliver: async () => ({ ref: 'r' }) })).pruned).toBe(0);
    expect((await again.verify()).problems.map((p) => p.kind)).toContain('timestamp_mismatch');
  });

  it("detects a damaged payload in custody's copy (QC1-12)", async () => {
    const { j, dir } = setup();
    j.append(ev(1));
    const [seg] = j.sealDue(true);
    await j.shipPending();
    const file = path.join(dir, 'custody', 'segments', `${seg}.json`);
    fs.chmodSync(file, 0o600);
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    obj.payloads = [];
    fs.writeFileSync(file, JSON.stringify(obj));
    expect((await j.verify()).problems.map((p) => p.kind)).toContain('custody_mismatch');
  });

  it('retries custody removals that failed (QC1-21)', async () => {
    const { j, clock, custody } = setup();
    j.append(ev(1));
    j.sealDue(true);
    await j.shipPending();
    clock.advance(31 * 86_400_000);
    const expire = custody.expire.bind(custody);
    custody.expire = async () => {
      throw new Error('custody down');
    };
    await expect(j.applyRetention({ deliver: async () => ({ ref: 'r' }) })).rejects.toThrow(/custody down/);
    expect((await custody.listSegments()).length).toBe(1);
    custody.expire = expire;
    expect(await j.retryCustodyExpiry()).toBe(1);
    expect(await custody.listSegments()).toEqual([]);
  });

  it("doesn't report a segment sealed while Verify runs as missing (QC1-22)", async () => {
    const { j } = setup();
    j.append(ev(1));
    j.sealDue(true);
    await j.shipPending();
    const list = j.custody.listSegments.bind(j.custody);
    j.custody.listSegments = async () => {
      j.append(ev(2));
      j.sealDue(true);
      await j.shipPending();
      return list();
    };
    expect((await j.verify()).problems).toEqual([]);
  });

  it('treats a checkpoint naming events beyond the local head as cut-short history (QC2-9)', async () => {
    const { j, dir, keys, custody, clock } = setup();
    for (let i = 0; i < 3; i++) j.append(ev(i));
    j.sealDue(true);
    await j.shipPending();
    await j.checkpoint();
    j.close();
    // Delete the tail and its custody copy; the checkpoint (naming event 3) stays.
    const raw = new Database(path.join(dir, 'history.db'));
    raw.exec('DROP TRIGGER events_append_only; DROP TRIGGER segments_append_only;');
    raw.exec('DELETE FROM events; DELETE FROM segments;');
    raw.close();
    for (const id of await custody.listSegments()) fs.rmSync(path.join(dir, 'custody', 'segments', `${id}.json`), { force: true });
    const again = new Journal({ file: path.join(dir, 'history.db'), instanceId: 'inst_test', keys, custody, clock: clock.now });
    expect((await again.verify()).problems.map((p) => p.kind)).toContain('local_missing');
  });

  it("reports a deleted custody checkpoint (QC2-10)", async () => {
    const { j, dir } = setup();
    j.append(ev(1));
    await j.checkpoint();
    for (const f of fs.readdirSync(path.join(dir, 'custody', 'checkpoints'))) fs.rmSync(path.join(dir, 'custody', 'checkpoints', f), { force: true });
    expect((await j.verify()).problems.map((p) => p.kind)).toContain('custody_missing');
  });

  it('retries a checkpoint shipped but not recorded with the same bytes (QC2-28)', async () => {
    const { j, custody } = setup();
    j.append(ev(1));
    const put = custody.putCheckpoint.bind(custody);
    custody.putCheckpoint = async (cp) => {
      await put(cp);
      throw new Error('crashed after shipping');
    };
    await expect(j.checkpoint()).rejects.toThrow(/crashed/);
    custody.putCheckpoint = put;
    j.append(ev(2)); // the head moved; the retry must still ship the recorded checkpoint, not a new one
    expect(await j.checkpoint()).not.toBeNull();
    expect((await j.verify()).problems).toEqual([]);
  });
});

describe('QC4', () => {
  it('QC4-11: a retry after a crash between handing over and anchoring hands over the very same summary', async () => {
    const { j, clock } = setup();
    for (let i = 0; i < 4; i++) j.append(ev(i));
    j.sealDue(true);
    await j.shipPending();
    clock.advance(31 * 86_400_000);
    j.append(ev(99));
    j.sealDue(true);
    await j.shipPending();
    const seen: HistorySummary[] = [];
    await expect(
      j.applyRetention({
        deliver: async (s) => {
          seen.push(s);
          throw new Error('crashed after handing it over');
        },
      }),
    ).rejects.toThrow(/crashed/);
    // Meanwhile more history ages past retention; the retry still hands over the first summary, unchanged.
    j.append(ev(100));
    j.sealDue(true);
    await j.shipPending();
    clock.advance(31 * 86_400_000);
    const out = await j.applyRetention({ deliver: async (s) => (seen.push(s), { ref: 'r' }) });
    expect(seen[1]).toEqual(seen[0]);
    expect(out.pruned).toBe(4);
    // The next pass summarises what came after, as a new summary.
    const next = await j.applyRetention({ deliver: async (s) => (seen.push(s), { ref: 'r2' }) });
    expect(next.summary?.id).not.toBe(seen[0]!.id);
    expect(next.summary?.first_seq).toBe(5);
  });

  it('QC5-5: a timestamp record whose sequence was lowered is caught, not skipped as summarised', async () => {
    const { j } = setup();
    j.append(ev(1));
    j.db.prepare("INSERT INTO timestamps (head_seq, head_hash, text, ots, status, created_at) VALUES (0, 'x', 'TensorSquare history checkpoint\nsequence: 1\n', '', 'pending', ?)").run(new Date().toISOString());
    expect((await j.verify()).problems.map((p) => p.kind)).toContain('stamp_mismatch');
  });

  it("QC4-3: a checkpoint record whose sequence was lowered is caught, not skipped as summarised", async () => {
    const { j } = setup();
    j.append(ev(1));
    j.append(ev(2));
    j.sealDue(true);
    await j.shipPending();
    expect(await j.checkpoint()).not.toBeNull();
    await j.shipPending();
    for (const t of j.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as { name: string }[]) j.db.exec(`DROP TRIGGER ${t.name}`);
    j.db.prepare('UPDATE checkpoints SET head_seq = 0').run();
    const kinds = (await j.verify()).problems.map((p) => p.kind);
    expect(kinds).toContain('checkpoint_mismatch');
  });
});

describe('QC11', () => {
  it('QC11-6: a forged expiry note removes nothing from custody', async () => {
    const { j } = setup();
    j.append(ev(1));
    j.sealDue(true);
    await j.shipPending();
    const seg = (j.db.prepare('SELECT id FROM segments').get() as { id: string }).id;
    j.db.prepare("INSERT INTO custody_expiry (kind, ref, created_at) VALUES ('segment', ?, ?)").run(seg, new Date().toISOString());
    await j.retryCustodyExpiry();
    expect((await j.verify()).problems).toEqual([]);
    expect(await j.custody.rawSegment(seg)).not.toBeNull();
  });

  it('QC60-1: a segment is cut short by its payloads’ bytes, at least one event each', () => {
    const { j } = setup({ limits: { sealMaxBytes: 3000 } });
    for (let i = 0; i < 4; i++) j.append({ ...ev(i), payload: { body: 'x'.repeat(1000) + i } });
    const made = j.sealDue(true);
    expect(made.length).toBeGreaterThan(1);
  });

  it('QC60-3: two retention passes at once publish one summary', async () => {
    const { j, clock } = setup();
    for (let i = 0; i < 4; i++) j.append(ev(i));
    j.sealDue(true);
    await j.shipPending();
    clock.advance(31 * 86_400_000);
    j.append(ev(99));
    j.sealDue(true);
    await j.shipPending();
    const ids = new Set<string>();
    const sink = { deliver: async (s: HistorySummary) => (ids.add(s.id), { ref: 'r' }) };
    await Promise.all([j.applyRetention(sink), j.applyRetention(sink)]);
    expect(ids.size).toBe(1);
  });

  it('QC60-5: a temporary file a writer left behind is removed once it is an hour old', async () => {
    const { j, dir } = setup();
    const segs = path.join(dir, 'custody', 'segments');
    fs.mkdirSync(segs, { recursive: true });
    const old = path.join(segs, 'seg_x.json.1.abc.tmp');
    const young = path.join(segs, 'seg_y.json.1.def.tmp');
    fs.writeFileSync(old, 'partial');
    fs.writeFileSync(young, 'partial');
    const hourAgo = (Date.now() - 2 * 3_600_000) / 1000;
    fs.utimesSync(old, hourAgo, hourAgo);
    j.append(ev(1));
    j.sealDue(true);
    await j.shipPending();
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(young)).toBe(true);
  });

  it('QC61-2: a range another process condenses while this pass waits is never summarised twice', async () => {
    const { j, clock, dir, keys, custody } = setup();
    for (let i = 0; i < 4; i++) j.append(ev(i));
    j.sealDue(true);
    await j.shipPending();
    clock.advance(31 * 86_400_000);
    j.append(ev(99));
    j.sealDue(true);
    await j.shipPending();
    // A second process on the same history (its own connection).
    const other = new Journal({ file: path.join(dir, 'history.db'), instanceId: 'inst_test', keys, custody, clock: clock.now });
    const ids = new Set<string>();
    const sink = { deliver: async (x: HistorySummary) => (ids.add(x.id), { ref: 'r' }) };
    const verify = j.verify.bind(j);
    j.verify = (async (o: Parameters<typeof verify>[0]) => {
      const r = await verify(o);
      await other.applyRetention(sink);
      return r;
    }) as typeof j.verify;
    await j.applyRetention(sink);
    expect(ids.size).toBe(1);
  });
});
