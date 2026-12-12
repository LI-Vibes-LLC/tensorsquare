import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ANSWERS } from '../src/uploads.js';
import { harness, type Harness } from './helpers.js';

// QC65: the ninth extra round (work items, the Workbench and proposals, and the QC64 re-checks). QC65-2 is in
// bank.test.ts.

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

async function workWithCsv(csv: string) {
  const builder = await h.addAgent({ name: 'Builder', vendor: 'anthropic' });
  const checker = await h.addAgent({ name: 'Checker', vendor: 'openai' });
  const w = (await h.api('POST', '/api/v1/work', { title: 'T', goal: 'G', criteria: ['x'], assignee_id: builder.id, reviewer_id: checker.id })).body.work as { id: string };
  const b = await h.mcp(builder.key);
  await h.tool(b, 'square_work_start', { work_id: w.id });
  const put = await h.tool(b, 'square_artifact_put', { work_id: w.id, name: 'sheet.csv', media_type: 'text/csv', text: csv });
  return { b, builder, checker, w, version: (put.version as { id: string }).id };
}

describe('QC65', () => {
  it('QC65-3: an import that isn’t the owner’s is closed once refused, not kept for hours', async () => {
    const u = new URL(`${h.base}/bank/api/uploads/chatgpt-export`);
    const took = await new Promise<number>((resolve) => {
      const started = Date.now();
      const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/zip', 'content-length': String(500 * 1024 * 1024) } }, (res) => res.resume());
      req.on('error', () => resolve(Date.now() - started));
      req.on('close', () => resolve(Date.now() - started));
      req.write('PK');
    });
    expect(took).toBeLessThan(5000);
  });

  it('QC65-4: an inspection lists at most 100 checks and says the rest, failures first', async () => {
    const cols = 300;
    const head = ['name', ...Array.from({ length: cols }, (_, i) => `c${i}`)].join(',');
    const row = ['a', ...Array.from({ length: cols }, () => '1')].join(',');
    const total = ['Total', ...Array.from({ length: cols }, (_, i) => (i === cols - 1 ? '5' : '1'))].join(',');
    const { b, version } = await workWithCsv(`${head}\n${row}\n${total}\n`);
    const out = await h.tool(b, 'square_artifact_inspect', { version_id: version });
    const checks = (out.inspection as { checks: { name: string; status: string }[] } | undefined)?.checks ?? (out.checks as { name: string; status: string }[]);
    expect(checks.length).toBeLessThanOrEqual(100);
    expect(checks[0]!.status).toBe('failed');
    expect(checks.some((c) => /more/.test(c.name))).toBe(true);
  });

  it('QC65-5: with no room to send them, notices stay unread', async () => {
    const { checker, w } = await workWithCsv('a,b\n1,2\n');
    void w;
    const c = await h.mcp(checker.key);
    const keep = { ...ANSWERS };
    try {
      ANSWERS.total = 1_000;
      const busy = await h.tool(c, 'square_notices');
      expect(busy.error).toBe('RATE_LIMITED');
    } finally {
      Object.assign(ANSWERS, keep);
    }
    const after = await h.tool(c, 'square_notices');
    expect((after.notices as unknown[]).length).toBeGreaterThan(0);
  });

  it('QC66-6: a check’s name is bounded however long the column header', async () => {
    const header = `name,${'h'.repeat(5_000)}`;
    const { b, version } = await workWithCsv(`${header}
a,1
Total,2
`);
    const out = await h.tool(b, 'square_artifact_inspect', { version_id: version });
    expect(out.error, out.message).toBeUndefined();
    const checks = (out.inspection as { checks: { name: string }[] } | undefined)?.checks ?? (out.checks as { name: string }[]);
    expect(Math.max(...checks.map((c) => c.name.length))).toBeLessThanOrEqual(201);
  });
});
