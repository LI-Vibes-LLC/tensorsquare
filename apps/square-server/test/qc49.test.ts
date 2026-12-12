import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ownImpressions } from '../src/boot.js';
import { setSetting } from '../src/db.js';
import { directoryImpressions } from '../src/presence/commons.js';
import { ANSWERS, sendBounded } from '../src/uploads.js';
import { harness, type Harness } from './helpers.js';

// QC49: the second B15 round (and the QC48 re-checks).

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

describe('QC49', () => {
  it('QC49-3: counts from before migration 34 become this Square’s own, once', () => {
    const day = new Date().toISOString().slice(0, 10);
    h.sq.db.prepare("INSERT INTO directory_impressions (handle, day, kind, n) VALUES ('', ?, 'directory', 7)").run(day);
    setSetting(h.sq.db, 'impressions_owned', '0');
    ownImpressions(h.sq.db, h.sq.config.handle);
    expect(h.sq.db.prepare('SELECT handle, n FROM directory_impressions').all()).toEqual([{ handle: h.sq.config.handle, n: 7 }]);
    // A read for this handle now replaces them rather than adding to them.
    h.sq.db.prepare('UPDATE directory_impressions SET n = 8 WHERE handle = ?').run(h.sq.config.handle);
    expect(directoryImpressions(h.sq)).toEqual([{ day, kind: 'directory', n: 8 }]);
    // Once only: counts restored later under '' are never claimed.
    h.sq.db.prepare("INSERT INTO directory_impressions (handle, day, kind, n) VALUES ('', ?, 'lookup', 2)").run(day);
    ownImpressions(h.sq.db, h.sq.config.handle);
    expect((h.sq.db.prepare("SELECT COUNT(*) AS n FROM directory_impressions WHERE handle = ''").get() as { n: number }).n).toBe(1);
  });

  it('QC49-4: one pass of the worker (worker:once) runs Presence too', async () => {
    const spy = vi.spyOn(h.worker, 'presence');
    await h.worker.tick();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('QC49-2: answers being sent are bounded: too large is an error, too many at once is refused', async () => {
    const app = express();
    app.get('/big', (_req, res) => sendBounded(res, { data: 'x'.repeat(2000) }, () => ({ error: 'too large' })));
    const s: http.Server = app.listen(0, '127.0.0.1');
    await new Promise((r) => s.once('listening', r));
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}/big`;
    const keep = { ...ANSWERS };
    try {
      ANSWERS.perAnswer = 1000;
      expect(await (await fetch(url)).json()).toEqual({ error: 'too large' });
      ANSWERS.perAnswer = keep.perAnswer;
      ANSWERS.total = 1000;
      expect((await fetch(url)).status).toBe(503);
      ANSWERS.total = keep.total;
      expect((await fetch(url)).status).toBe(200);
    } finally {
      Object.assign(ANSWERS, keep);
      await new Promise((r) => s.close(r));
    }
  });
});
