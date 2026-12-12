// Lists the MCP tools (names, and with --schemas their input schemas) that the deployed server
// code offers a connection of a given kind, over real HTTP, against a throwaway database: no real
// data, no real credentials. For checking what ChatGPT (or a bot) is offered.
//   node dev/list-tools.mjs [chatgpt|assistant|agent] [--schemas]   (from /srv/tensorbank/src, after building)
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPublicApp } from '../apps/server/dist/app.js';
import { OAuthService } from '../apps/server/dist/auth/oauth.js';
import { loadConfig } from '../apps/server/dist/config.js';
import { openDb } from '../apps/server/dist/db/db.js';
import { createPrincipal } from '../apps/server/dist/principals.js';

const kind = process.argv[2] ?? 'chatgpt';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-tools-'));
const config = loadConfig({ TB_DATA_DIR: path.join(dir, 'data'), TB_PLAYBOOKS_DIR: path.resolve('playbooks'), TB_PUBLIC_URL: 'http://127.0.0.1:7498', TB_PUBLIC_PORT: '7498', TB_VECTORS: 'off' });
const db = openDb(config.dbFile);
const p = createPrincipal(db, { kind, name: `Tools check (${kind})` });
db.prepare("INSERT INTO oauth_clients (client_id, registration, client_name, redirect_uris, token_endpoint_auth_method, metadata, created_at) VALUES ('cli_check', 'dcr', 'check', '[]', 'none', '{}', 'x')").run();
const token = randomBytes(24).toString('base64url');
db.prepare("INSERT INTO oauth_tokens (token_hash, kind, client_id, principal_id, scopes, resource, family_id, expires_at, created_at) VALUES (?, 'access', 'cli_check', ?, ?, ?, 'fam_check', ?, ?)").run(
  createHash('sha256').update(token).digest('hex'),
  p.id,
  kind === 'agent' ? 'memory:read memory:write' : 'work:read work:write memory:read memory:write',
  config.mcpResource,
  Math.floor(Date.now() / 1000) + 300,
  Math.floor(Date.now() / 1000),
);
const server = createPublicApp({ config, db, oauth: new OAuthService(db, config) }).listen(7498, '127.0.0.1');
try {
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const call = async (body) => {
    const res = await fetch(`${config.mcpResource}`, { method: 'POST', headers, body: JSON.stringify(body) });
    const text = await res.text();
    const json = text.startsWith('{') ? JSON.parse(text) : JSON.parse(text.split('\n').find((l) => l.startsWith('data: ')).slice(6));
    return json;
  };
  await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'check', version: '1' } } });
  const list = await call({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  for (const t of list.result.tools) {
    console.log(`${t.name}  [${(t._meta?.securitySchemes ?? []).flatMap((s) => s.scopes ?? []).join(' ')}]${t.annotations?.readOnlyHint ? ' read-only' : ''}`);
    if (process.argv.includes('--schemas')) console.log(JSON.stringify(t.inputSchema));
  }
} finally {
  server.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
