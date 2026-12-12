import { describe, expect, it } from 'vitest';
import { MIGRATIONS } from '../src/db/migrations.js';
import { principalKindForClient } from '../src/principals.js';
import { makeDeps } from './helpers.js';

describe('connection kinds for metadata clients', () => {
  it('only ChatGPT itself is a ChatGPT connection', () => {
    expect(principalKindForClient('https://chatgpt.com/oauth/client.json')).toBe('chatgpt');
    expect(principalKindForClient('https://chatgpt.com/oauth/codex/client.json')).toBe('assistant');
    expect(principalKindForClient('https://claude.ai/oauth/claude-code-client-metadata')).toBe('assistant');
    expect(principalKindForClient('dcr_client_123')).toBe('assistant');
  });

  it('migration 172 moves a connection only Claude Code signed in as to assistant, and leaves ChatGPT alone', () => {
    const { db } = makeDeps();
    const client = db.prepare("INSERT INTO oauth_clients (client_id, registration, client_name, redirect_uris, token_endpoint_auth_method, metadata, created_at) VALUES (?, 'cimd', ?, '[]', 'none', '{}', 'x')");
    client.run('https://claude.ai/oauth/claude-code-client-metadata', 'Claude Code');
    client.run('https://chatgpt.com/oauth/client.json', 'ChatGPT');
    const principal = db.prepare("INSERT INTO principals (id, kind, name, status, created_at, updated_at) VALUES (?, 'chatgpt', ?, 'active', 'x', 'x')");
    principal.run('prn_cc', 'Claude Code');
    principal.run('prn_gpt', 'ChatGPT');
    const token = db.prepare("INSERT INTO oauth_tokens (token_hash, kind, client_id, principal_id, scopes, resource, family_id, expires_at, created_at) VALUES (?, 'refresh', ?, ?, '', 'r', 'f', 0, 0)");
    token.run('h1', 'https://claude.ai/oauth/claude-code-client-metadata', 'prn_cc');
    token.run('h2', 'https://chatgpt.com/oauth/client.json', 'prn_gpt');
    db.exec(MIGRATIONS.find((m) => m.version === 172)!.sql!);
    const kind = (id: string) => (db.prepare('SELECT kind FROM principals WHERE id = ?').get(id) as { kind: string }).kind;
    expect(kind('prn_cc')).toBe('assistant');
    expect(kind('prn_gpt')).toBe('chatgpt');
  });
});
