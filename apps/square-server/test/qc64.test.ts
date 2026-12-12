import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadBankKey } from '../src/bank/tokens.js';
import { BODY_DEADLINES } from '../src/uploads.js';
import { harness, type Harness } from './helpers.js';

// QC64: the eighth extra round (deploy and isolation, and the QC63 re-checks).

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

describe('QC64', () => {
  it('QC64-1: under systemd the Bank key comes only from its credential, never from the Square’s own state', () => {
    const creds = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-creds-'));
    const secrets = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-secrets-'));
    const key = randomBytes(32);
    fs.writeFileSync(path.join(secrets, 'bank.key'), randomBytes(32).toString('base64url'));
    expect(() => loadBankKey(secrets, { CREDENTIALS_DIRECTORY: creds })).toThrow(/bank-key/);
    fs.writeFileSync(path.join(creds, 'bank-key'), `${key.toString('base64url')}\n`);
    expect(loadBankKey(secrets, { CREDENTIALS_DIRECTORY: creds }).equals(key)).toBe(true);
  });

  it('QC64-3: a body still coming after an early answer is cut off at its deadline', async () => {
    const keep = BODY_DEADLINES.ms;
    BODY_DEADLINES.ms = 300;
    try {
      const u = new URL(`${h.base}/api/v1/agents`);
      const closed = await new Promise<number>((resolve) => {
        const started = Date.now();
        const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': '100000' } }, (res) => res.resume());
        req.on('error', () => resolve(Date.now() - started));
        req.on('close', () => resolve(Date.now() - started));
        req.write('{"name":');
      });
      expect(closed).toBeLessThan(5000);
    } finally {
      BODY_DEADLINES.ms = keep;
    }
  });

  it('QC64-5: switching a connection to cookies needs a cookie whose values can be scrubbed', async () => {
    const r = await h.api('POST', '/api/v1/connections', { provider: 'api', name: 'Shop', config: { base_url: 'http://127.0.0.1:9/api', targets: [{ name: 'docs', path_prefix: '/docs' }] }, capabilities: { read: 'on' }, agents: [] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const c = r.body.connection as { id: string; rev: number; config: Record<string, unknown> };
    const link = await h.api('POST', `/api/v1/connections/${c.id}/secret-link`, { name: 'auth' });
    expect((await h.api('POST', '/api/v1/secret-entry', { token: new URL(link.body.url as string).hash.slice(1), value: 'session=V7m4Q2x' })).status).toBe(200);
    const rev = ((await h.api('GET', `/api/v1/connections/${c.id}`)).body.connection as { rev: number }).rev;
    const sw = await h.api('PATCH', `/api/v1/connections/${c.id}`, { expected_rev: rev, config: { ...c.config, auth_header: 'cookie' } });
    expect(sw.status).toBe(400);
  });
});
