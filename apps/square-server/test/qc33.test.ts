import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { base32Decode, currentStep, hotp } from '../src/auth/totp.js';
import { backupsDir, createBackup, INTERRUPTED_MS, removeInterrupted, verifyBackup } from '../src/backup/backups.js';
import { createSetupLink } from '../src/ops/setup.js';
import { harness, type Harness } from './helpers.js';

// QC33: the first B10 round.

let h: Harness;

afterEach(async () => {
  await h.close();
});

describe('QC33', () => {
  beforeEach(async () => {
    h = await harness();
  });

  it('QC33-3: a backup holds history’s custody copies and inherited history, and checks them', async () => {
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    await h.api('POST', '/api/v1/threads', { to: [fable.id], text: 'Into custody', ask: true });
    await h.worker.maintain();
    h.clock.advance(15_000);
    await h.worker.maintain();
    const restored = path.join(h.sq.config.dataDir, 'restored');
    fs.mkdirSync(restored, { recursive: true });
    fs.writeFileSync(path.join(restored, 'inst_old.json'), '{"events":[]}');
    const b = createBackup(h.sq, 'test');
    const dir = path.join(backupsDir(h.sq), b.id);
    const custodyFiles = fs.readdirSync(path.join(dir, 'custody'), { recursive: true }).filter((f) => fs.statSync(path.join(dir, 'custody', String(f))).isFile());
    expect(custodyFiles.length).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(dir, 'restored', 'inst_old.json'), 'utf8')).toBe('{"events":[]}');
    expect((await verifyBackup(h.sq, b.id)).ok).toBe(true);
    fs.rmSync(path.join(dir, 'custody', String(custodyFiles[0])));
    expect((await verifyBackup(h.sq, b.id)).problems.join()).toMatch(/custody.*missing/);
  });

  it('QC33-11: a backup interrupted long ago is removed; a recent one is left', () => {
    const root = backupsDir(h.sq);
    fs.mkdirSync(path.join(root, '.bak_20261101T000000Z_aaaaaa.tmp', 'secrets'), { recursive: true });
    fs.mkdirSync(path.join(root, '.bak_20261102T000000Z_bbbbbb.tmp'), { recursive: true });
    const old = (Date.now() - INTERRUPTED_MS - 60_000) / 1000;
    fs.utimesSync(path.join(root, '.bak_20261101T000000Z_aaaaaa.tmp'), old, old);
    expect(removeInterrupted(h.sq)).toBe(1);
    expect(fs.existsSync(path.join(root, '.bak_20261101T000000Z_aaaaaa.tmp'))).toBe(false);
    expect(fs.existsSync(path.join(root, '.bak_20261102T000000Z_bbbbbb.tmp'))).toBe(true);
  });

  it('QC33-9: a call still running counts as the Square’s estimate, not as reported', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const app = express();
    app.post('/v1/chat/completions', express.json(), async (_req, res) => {
      await held;
      res.json({ choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 10 } });
    });
    const srv: http.Server = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      const agent = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
      const c = await h.api('POST', '/api/v1/connections', { provider: 'model', name: 'M', config: { base_url: `${base}/v1`, models: ['m1'], budget: { calls_per_day: 5, tokens_per_day: 100_000, max_tokens_per_call: 50 } }, capabilities: { call: 'on' }, agents: [agent.id] });
      const id = (c.body.connection as { id: string }).id;
      const link = await h.api('POST', `/api/v1/connections/${id}/secret-link`, { name: 'api_key' });
      await h.api('POST', '/api/v1/secret-entry', { token: new URL(link.body.url as string).hash.slice(1), value: 'sk-test-0123456789abcdef' });
      h.sq.db.prepare("UPDATE connections SET status = 'connected' WHERE id = ?").run(id);
      const pending = h.tool(await h.mcp(agent.key), 'square_use', { connection: id, op: 'model.call', args: { model: 'm1', messages: [{ role: 'user', content: 'hi' }] } });
      const usage = async () => ((await h.api('GET', '/api/v1/connections')).body.connections as { id: string; usage: { tokens: number; tokens_estimated: number } }[]).find((x) => x.id === id)!.usage;
      for (let i = 0; i < 50 && (await usage()).tokens === 0; i++) await new Promise((r) => setTimeout(r, 20));
      const during = await usage();
      expect(during.tokens).toBeGreaterThan(0);
      expect(during.tokens_estimated).toBe(during.tokens);
      release();
      await pending;
      expect(await usage()).toMatchObject({ tokens: 10, tokens_estimated: 0 });
    } finally {
      release();
      await new Promise((r) => srv.close(r));
    }
  });
});

describe('QC33-8', () => {
  it('the recovery codes are handed over even if history can’t record the new account', async () => {
    h = await harness({ noOwner: true });
    const token = createSetupLink(h.sq).url.split('#')[1]!;
    const anon = { cookie: null, csrf: null } as const;
    const secret = (await h.api('POST', '/api/v1/setup/begin', { token }, anon)).body.totp_secret as string;
    const log = h.sq.log.bind(h.sq);
    const spy = vi.spyOn(h.sq, 'log').mockImplementation((e) => {
      if (e.type === 'owner.created') throw new Error('custody unreachable');
      log(e);
    });
    const done = await h.api('POST', '/api/v1/setup/finish', { token, username: 'ada', password: 'a long enough password', code: hotp(base32Decode(secret), currentStep(h.clock.now())) }, anon);
    spy.mockRestore();
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.recovery_codes as string[]).toHaveLength(10);
  });
});
