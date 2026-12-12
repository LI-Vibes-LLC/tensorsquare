import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DevCustodyAdapter, ephemeralHistoryKeys, Journal } from '../src/index.js';

// End-to-end QC sweep, round 1, M1-24: retention anchors are one continuous, signed chain: an anchor lost from the
// middle of it is reported by Verify, even when the custody segments it covered have expired.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const ev = (n: number) => ({ type: 'message.submitted', actor: 'prn_a', chain: ['prn_a'], subject: `msg_${n}`, payload: { body: `hello ${n}` } });

describe('M1-24: retention anchors are verified as one chain', () => {
  it('three retention cycles; the middle anchor removed: Verify reports it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-anchors-'));
    dirs.push(dir);
    let now = Date.parse('2026-10-28T12:00:00Z');
    const clock = () => now;
    const custody = new DevCustodyAdapter(path.join(dir, 'custody'));
    const keys = ephemeralHistoryKeys();
    const file = path.join(dir, 'history.db');
    let j = new Journal({ file, instanceId: 'inst_test', keys, custody, clock });
    let n = 0;
    for (let cycle = 0; cycle < 3; cycle++) {
      for (let i = 0; i < 3; i++) j.append(ev(n++));
      j.sealDue(true);
      await j.shipPending();
      now += 31 * 86_400_000;
      j.append(ev(n++));
      j.sealDue(true);
      await j.shipPending();
      const out = await j.applyRetention({ deliver: async () => ({ ref: `rec_${cycle}` }) });
      expect(out.pruned).toBeGreaterThan(0);
      await j.retryCustodyExpiry();
    }
    const anchors = j.listAnchors();
    expect(anchors.length).toBeGreaterThanOrEqual(3);
    expect((await j.verify()).problems).toEqual([]);
    j.close();
    // A recovered history database that lost an anchor from the middle.
    const raw = new Database(file);
    raw.exec('DROP TRIGGER anchors_permanent');
    const middle = (anchors[1] as { through_seq: number }).through_seq;
    raw.prepare('DELETE FROM anchors WHERE through_seq = ?').run(middle);
    raw.close();
    j = new Journal({ file, instanceId: 'inst_test', keys, custody, clock });
    const r = await j.verify();
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r.problems)).toMatch(/anchor/);
    j.close();
  });
});

describe('QC-ab4-14: an anchor is checked against the retention it was made under', () => {
  it('condensed at 30 days, then retention raised to 90: history still verifies', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-anchors-'));
    dirs.push(dir);
    let now = Date.parse('2026-10-28T12:00:00Z');
    const clock = () => now;
    const custody = new DevCustodyAdapter(path.join(dir, 'custody'));
    const keys = ephemeralHistoryKeys();
    const file = path.join(dir, 'history.db');
    let j = new Journal({ file, instanceId: 'inst_test', keys, custody, clock, limits: { retentionDays: 30 } });
    for (let i = 0; i < 3; i++) j.append(ev(i));
    j.sealDue(true);
    await j.shipPending();
    now += 31 * 86_400_000;
    j.append(ev(9));
    j.sealDue(true);
    await j.shipPending();
    expect((await j.applyRetention({ deliver: async () => ({ ref: 'rec_x' }) })).pruned).toBeGreaterThan(0);
    await j.retryCustodyExpiry();
    expect((await j.verify()).problems).toEqual([]);
    j.close();
    j = new Journal({ file, instanceId: 'inst_test', keys, custody, clock, limits: { retentionDays: 90 } });
    expect((await j.verify()).problems).toEqual([]);
    j.close();
  });
});
