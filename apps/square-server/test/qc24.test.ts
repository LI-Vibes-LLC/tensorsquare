import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { a2aCall } from '../src/a2a/client.js';
import { readBundle } from '../src/backup/export.js';
import { restoreBundle } from '../src/backup/restore.js';
import { closeSquare, openSquare } from '../src/boot.js';
import { loadConfig } from '../src/config.js';
import type { Square } from '../src/square.js';
import { sweepUnreferencedBlobs } from '../src/work/artifacts.js';
import { harness, type Harness } from './helpers.js';

// QC24: the third B8 round.

let h: Harness;
const opened: Square[] = [];

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  for (const s of opened.splice(0)) closeSquare(s);
  await h.close();
});

async function exported(): Promise<Buffer> {
  const made = await h.api('POST', '/api/v1/exports');
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const id = (made.body.manifest as { id: string }).id;
  const r = await fetch(`${h.base}/api/v1/exports/${id}/download`, { headers: { cookie: h.cookie } });
  return Buffer.from(await r.arrayBuffer());
}

function fresh(): Square {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-restore-'));
  const s = openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: dir, TS_PORT: '7999', TS_ALLOW_PRIVATE_AGENT_URLS: '1' }));
  opened.push(s);
  return s;
}

async function withArtifact(text: string) {
  const b = await h.addAgent({ name: 'Builder', vendor: 'anthropic' });
  const w = (await h.api('POST', '/api/v1/work', { title: 'T', goal: 'G', criteria: ['x'], assignee_id: b.id })).body.work as { id: string };
  const c = await h.mcp(b.key);
  await h.tool(c, 'square_work_start', { work_id: w.id });
  await h.tool(c, 'square_artifact_put', { work_id: w.id, name: 'a.txt', media_type: 'text/plain', text });
  const sha = (h.sq.db.prepare('SELECT sha256 FROM artifact_versions LIMIT 1').get() as { sha256: string }).sha256;
  return path.join(h.sq.config.dataDir, 'artifacts', sha.slice(0, 2), sha);
}

describe('QC24', () => {
  it('QC24-7: a damaged artifact file is left out and counted; the export still restores', async () => {
    const f = await withArtifact('the real bytes');
    fs.chmodSync(f, 0o600);
    fs.writeFileSync(f, 'damaged');
    const bytes = await exported();
    expect(readBundle(bytes).manifest.artifacts_omitted.unavailable).toBe(1);
    expect(restoreBundle(fresh(), bytes).paused).toBe(true);
  });

  it('QC24-9: summaries of condensed history, delivered or waiting, come back', async () => {
    h.sq.db.prepare("INSERT INTO bank_outbox (id, kind, title, body, data, created_at) VALUES ('sum_waiting', 'history_summary', 'History', 'Counts only', '{}', ?)").run(new Date().toISOString());
    const target = fresh();
    restoreBundle(target, await exported());
    expect((target.db.prepare("SELECT delivered_at FROM bank_outbox WHERE id = 'sum_waiting'").get() as { delivered_at: string | null } | undefined)?.delivered_at).toBeNull();
  });

  it('QC24-10: the manifest says whether the history check was complete', async () => {
    const b = readBundle(await exported());
    expect(typeof b.manifest.history.complete).toBe('boolean');
    expect(b.manifest.history.verified).toBe(b.manifest.history.complete && b.history.verify.ok);
  });

  it('QC24-3, QC24-8: the sweep removes what nothing names and abandoned partial writes, never a named file', async () => {
    const named = await withArtifact('kept');
    const dir = path.dirname(named);
    const orphan = path.join(dir, 'f'.repeat(64));
    const partial = path.join(dir, `${'e'.repeat(64)}.123.456.tmp`);
    fs.writeFileSync(orphan, 'x');
    fs.writeFileSync(partial, 'x');
    const old = new Date(Date.now() - 2 * 3_600_000);
    for (const f of [orphan, partial, named]) fs.utimesSync(f, old, old);
    expect(sweepUnreferencedBlobs(h.sq)).toBe(2);
    expect(fs.existsSync(named)).toBe(true);
    expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.existsSync(partial)).toBe(false);
  });

  it('QC24-11: a guard that throws ends the call, not the process', async () => {
    const srv = http.createServer((_req, res) => res.end('{}'));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/a2a`;
    try {
      await expect(
        a2aCall(url, 'token', 'GetTask', {}, {
          allowPrivate: true,
          beforeSend: () => {
            throw new Error('disk full');
          },
        }),
      ).rejects.toThrow(/Stopped before sending/);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });
});
