import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAdminApp } from '../src/admin/app.js';
import { setSquareMode, setupMcpResource, squareModeFromKey } from '../src/square/mode.js';
import { makeDeps } from './helpers.js';

// TensorSquare fork (docs/fork-ledger.md), QC-a1-16: inside a Square the Bank's own address is loopback, so the setup
// steps (/api/system mcp_resource) give the Square's public MCP address instead. Plain TensorBank is unchanged.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

afterEach(() => {
  setSquareMode(undefined);
  vi.unstubAllEnvs();
});

describe('Square mode: setup steps name the Square’s MCP address (QC-a1-16)', () => {
  it('is the Square’s public origin + /mcp in Square mode, and nothing otherwise', () => {
    const config = { mcpResource: 'http://127.0.0.1:7410/mcp' };
    expect(setupMcpResource(config, true, { TB_SQUARE_UI_URL: 'https://square.real.test/bank' })).toBe('https://square.real.test/mcp');
    expect(setupMcpResource(config, true, {})).toBeNull();
  });

  it('in Square mode never falls back to the Bank’s loopback address; plain TensorBank gives its own (QC-a1-rc-13)', () => {
    const config = { mcpResource: 'http://127.0.0.1:7410/mcp' };
    expect(setupMcpResource(config, true, { TB_SQUARE_UI_URL: 'https://square.real.test/bank' })).toBe('https://square.real.test/mcp');
    for (const env of [{}, { TB_SQUARE_UI_URL: '' }, { TB_SQUARE_UI_URL: 'not a url' }, { TB_SQUARE_UI_URL: 'https://u:p@square.real.test/bank' }]) {
      // Null: the setup steps then say the address could not be loaded, and offer Retry.
      expect(setupMcpResource(config, true, { TB_SQUARE_MODE: '1', ...env }), JSON.stringify(env)).toBeNull();
    }
    expect(setupMcpResource(config, false, { TB_SQUARE_UI_URL: 'https://square.real.test/bank' })).toBe('http://127.0.0.1:7410/mcp');
  });

  it('/api/system gives the setup steps that address', () => {
    const api = fs.readFileSync(path.join(root, 'src/admin/api.ts'), 'utf8');
    expect(api).toContain('mcp_resource: setupMcpResource(config),');
    expect(api).not.toContain('?? config.mcpResource');
  });

  it('/api/agents gives the same address for its setup field (QC-a1-rc2-24): no owner API names the loopback one', () => {
    const agents = fs.readFileSync(path.join(root, 'src/admin/agents.ts'), 'utf8');
    expect(agents).toContain('mcp_url: setupMcpResource(deps.config),');
    expect(agents).not.toMatch(/mcp_url: deps\.config\.mcpResource/);
  });

  it('/api/system gives no loopback public address inside a Square: public_url and mcp_resource both the Square’s (QC-a1-verify-8)', async () => {
    const key = Buffer.alloc(32, 7);
    const call = async () => {
      const deps = makeDeps();
      const server = createAdminApp(deps).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      try {
        const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/system`, {
          headers: { authorization: `Bearer ${squareModeFromKey(key).ownerToken}` },
        });
        return { status: res.status, json: (await res.json()) as { public_url: string | null; mcp_resource: string | null }, deps };
      } finally {
        server.close();
      }
    };
    setSquareMode(key);
    vi.stubEnv('TB_SQUARE_UI_URL', 'https://square.real.test/bank');
    const on = await call();
    expect(on.status).toBe(200);
    expect(on.json.public_url).toBe('https://square.real.test');
    expect(on.json.mcp_resource).toBe('https://square.real.test/mcp');
    vi.stubEnv('TB_SQUARE_UI_URL', '');
    const unset = await call();
    expect(unset.json.public_url).toBeNull();
    expect(unset.json.mcp_resource).toBeNull();
  });
});
