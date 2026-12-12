import Database from 'better-sqlite3';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OAuthService } from '../src/auth/oauth.js';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db/db.js';
import { createPrincipal } from '../src/principals.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-token-'));
  dirs.push(dir);
  const config = loadConfig({ TB_DATA_DIR: path.join(dir, 'data'), TB_PUBLIC_URL: 'http://127.0.0.1:7410' });
  const db = openDb(config.dbFile);
  const oauth = new OAuthService(db, config);
  const p = createPrincipal(db, { kind: 'assistant', name: 'App' });
  db.prepare("INSERT INTO oauth_clients (client_id, registration, client_name, redirect_uris, token_endpoint_auth_method, metadata, created_at) VALUES ('cli_app', 'dcr', 'App', '[]', 'none', '{}', 'x')").run();
  const refresh = randomBytes(24).toString('base64url');
  db.prepare("INSERT INTO oauth_tokens (token_hash, kind, client_id, principal_id, scopes, resource, family_id, expires_at, created_at) VALUES (?, 'refresh', 'cli_app', ?, 'memory:read', ?, 'fam_1', ?, ?)").run(
    createHash('sha256').update(refresh).digest('hex'),
    p.id,
    config.mcpResource,
    Math.floor(Date.now() / 1000) + 3600,
    Math.floor(Date.now() / 1000),
  );
  return { db, oauth, config, refresh };
}

describe('token exchange', () => {
  it('reads, consumes and issues under one write lock: another writer blocks it entirely', async () => {
    const { db, oauth, config, refresh } = setup();
    db.pragma('busy_timeout = 0');
    const other = new Database(config.dbFile);
    other.exec('BEGIN IMMEDIATE'); // e.g. owner:reset in another process
    await expect(oauth.token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: 'cli_app' }, undefined)).rejects.toThrow(/busy|locked/i);
    // The reset revokes everything, then commits; the waiting exchange then sees it.
    other.prepare('UPDATE oauth_tokens SET revoked_at = 1').run();
    other.exec('COMMIT');
    other.close();
    const out = await oauth.token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: 'cli_app' }, undefined);
    expect(out.status).toBe(400);
    expect(out.body.error).toBe('invalid_grant');
    expect(db.prepare("SELECT COUNT(*) AS n FROM oauth_tokens WHERE revoked_at IS NULL").get()).toEqual({ n: 0 });
  });

  it('a replayed refresh token still revokes its whole family', async () => {
    const { db, oauth, refresh } = setup();
    const first = await oauth.token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: 'cli_app' }, undefined);
    expect(first.status).toBe(200);
    const replay = await oauth.token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: 'cli_app' }, undefined);
    expect(replay.body.error).toBe('invalid_grant');
    expect(db.prepare("SELECT COUNT(*) AS n FROM oauth_tokens WHERE family_id = 'fam_1' AND revoked_at IS NULL").get()).toEqual({ n: 0 });
  });
});

describe('admin listener address', () => {
  it('refuses IPv6, which the admin GUI does not support', () => {
    expect(() => loadConfig({ TB_ADMIN_HOST: '::1' })).toThrow(/IPv6/);
    expect(loadConfig({ TB_ADMIN_HOST: 'localhost' }).adminHost).toBe('localhost');
  });

  it('takes only a MagicDNS name as the tailnet host', () => {
    expect(loadConfig({}).adminTailnetHost).toBeNull();
    expect(loadConfig({ TB_ADMIN_TAILNET_HOST: ' TensorBank.Tail1234.ts.net ' }).adminTailnetHost).toBe('tensorbank.tail1234.ts.net');
    for (const bad of ['bank.example.com', 'ts.net', 'tail1234.ts.net', 'x.tail1234.ts.net:443', 'https://x.tail1234.ts.net', '-x.tail1234.ts.net', 'x.tail1234.ts.net.evil.example']) {
      expect(() => loadConfig({ TB_ADMIN_TAILNET_HOST: bad }), bad).toThrow(/TB_ADMIN_TAILNET_HOST/);
    }
  });

  it("keeps Google's callback on the loopback address a Desktop client accepts, tailnet or not, unless set", () => {
    expect(loadConfig({}).googleRedirectUri).toBe('http://127.0.0.1:7411/google/callback');
    expect(loadConfig({ TB_ADMIN_TAILNET_HOST: 'tensorbank.tail1234.ts.net' }).googleRedirectUri).toBe('http://127.0.0.1:7411/google/callback');
    expect(loadConfig({ TB_GOOGLE_REDIRECT_URI: 'https://bank.example/google/callback' }).googleRedirectUri).toBe('https://bank.example/google/callback');
  });
});
