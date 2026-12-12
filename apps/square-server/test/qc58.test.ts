import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './helpers.js';

// QC58: the second extra round (authorization and sessions, and the QC57 re-checks). QC58-3 is in b16.test.ts.

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

describe('QC58', () => {
  it('QC58-1: a credential in the text doesn’t stop the title and text being screened together', async () => {
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const r = await h.api('POST', '/api/v1/threads', { to: [fable.id], title: 'DB_PASSWORD =', text: `"k8Jq2vLm9Xr4Tz7Wq1" and sk-${'a'.repeat(24)}` });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    const stored = JSON.stringify([h.sq.db.prepare('SELECT title FROM threads').all(), h.sq.db.prepare('SELECT body FROM message_versions').all()]);
    expect(stored).not.toContain('k8Jq2vLm9Xr4Tz7Wq1');
  });

  it('QC58-2: an upload held open past a sign-out does nothing', async () => {
    const before = (h.sq.db.prepare("SELECT COUNT(*) AS n FROM principals WHERE kind = 'agent'").get() as { n: number }).n;
    const body = JSON.stringify({ name: 'Late Agent', vendor: 'openai' });
    const u = new URL(`${h.base}/api/v1/agents`);
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { cookie: h.cookie, 'x-csrf-token': h.csrf, origin: h.base, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.write(body.slice(0, 10));
      setTimeout(() => {
        // Signed out (or the operator's sessions:end) while the body is still coming.
        h.sq.db.prepare('DELETE FROM sessions').run();
        req.end(body.slice(10));
      }, 200);
    });
    expect(status).toBe(401);
    expect((h.sq.db.prepare("SELECT COUNT(*) AS n FROM principals WHERE kind = 'agent'").get() as { n: number }).n).toBe(before);
  });

  it('QC61-4: an A2A body of too many JSON values, or too much metadata, is refused', async () => {
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const call = (params: unknown) =>
      fetch(`${h.base}/a2a/agents/${fable.id}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${fable.key}`, 'a2a-version': '1.0' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ListTasks', params }) });
    expect((await call({ metadata: { many: Array.from({ length: 25_000 }, () => ({})) } })).status).toBe(413);
    const big = await call({ metadata: { note: 'x'.repeat(10_000) } });
    expect(JSON.stringify(await big.json())).toMatch(/error/);
  });
});
