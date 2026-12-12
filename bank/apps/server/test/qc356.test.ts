import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GOOGLE_TIMEOUTS, GoogleApi, GoogleError, parseClientJson, saveClient } from '../src/google/client.js';
import { loadSealKey, seal } from '../src/google/seal.js';
import { redactStored } from '../src/maintenance.js';
import { entityFields, mentionStrings } from '../src/people.js';
import { makeDeps } from './helpers.js';

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc356-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('QC356-1: a credential spread over three fields across a block edge', () => {
  it('is found and only its fields are cleared', () => {
    const { db } = makeDeps();
    const kept = [...Array.from({ length: 399 }, (_, i) => `Person number ${i}`), 'DB_PASSWORD', '=', '"TestOnly42!AB"'];
    db.prepare("INSERT INTO entities (id, kind, name, note_names, owner_set, created_at, updated_at) VALUES ('ent_e', 'person', 'Ana', ?, 1, 'x', 'x')").run(JSON.stringify(kept));
    const d = tmp();
    redactStored(db, { artifactsDir: path.join(d, 'a'), backupsDir: path.join(d, 'b') }, { apply: true });
    const v = [...entityFields(db, 'ent_e'), ...mentionStrings(db, 'ent_e')];
    expect(v).not.toContain('"TestOnly42!AB"');
    expect(v.filter((x) => x.startsWith('Person number')).length).toBe(399);
  }, 120_000);
});

describe('QC356-2: a Google response that never finishes', () => {
  it('ends the call at its deadline with a sync error', async () => {
    const { db, config } = makeDeps();
    const d = tmp();
    fs.writeFileSync(path.join(d, 'connectors.key'), 'c2VjcmV0LWtleS1mb3ItdGVzdHMtb25seS0xMjM0NTY3OA==\n');
    config.connectorsKeyFile = path.join(d, 'connectors.key');
    const key = loadSealKey(config.connectorsKeyFile);
    saveClient(db, key, parseClientJson(JSON.stringify({ installed: { client_id: '1234-abc.apps.googleusercontent.com', client_secret: 'GOCSPX-test-secret-value', redirect_uris: ['http://localhost'] } })));
    db.prepare("UPDATE google_connection SET token_sealed = ?, account_email = 'owner@example.test' WHERE id = 1").run(seal('1//refresh-token-abcdefghijklmnop', key, 'google-refresh-token'));
    // The token answers; the API sends headers, then a body that never ends (until the request's signal gives up).
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'ya29.x', expires_in: 3600 }), { status: 200 });
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"items": ['));
          init?.signal?.addEventListener('abort', () => c.error(init.signal!.reason));
        },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    const saved = GOOGLE_TIMEOUTS.jsonMs;
    GOOGLE_TIMEOUTS.jsonMs = 300;
    try {
      const api = new GoogleApi(db, key, f, 1);
      const t = Date.now();
      await expect(api.json('https://www.googleapis.com/calendar/v3/users/me/calendarList')).rejects.toBeInstanceOf(GoogleError);
      expect(Date.now() - t).toBeLessThan(5000);
    } finally {
      GOOGLE_TIMEOUTS.jsonMs = saved;
    }
  });
});
