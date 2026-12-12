import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// QC-b1-15: an installation's setup steps name its own address, never one deployment's. The admin app takes the MCP
// address from the server (/api/system mcp_resource, TB_PUBLIC_URL + /mcp); the installer starts from an example
// configuration and won't go on while the example address is still in it.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

type Addr = { state: 'loading' } | { state: 'failed' } | { state: 'ready'; url: string };
const rule = path.join(root, 'apps/web/src/setup-address.ts');

describe('the setup address has explicit states, and only a valid one can be copied (QC-a1-13)', () => {
  it('loading, failed and ready, from the /system answer', async () => {
    const { setupAddress } = (await import(rule)) as { setupAddress: (q: { data?: { mcp_resource?: unknown } | null; error?: unknown; loading: boolean }) => Addr };
    expect(setupAddress({ loading: true })).toEqual({ state: 'loading' });
    expect(setupAddress({ loading: false, error: new Error('down') })).toEqual({ state: 'failed' });
    // A completed answer without the address (a null body, an older server) is failed, with Retry, never loading for
    // ever (QC-a1-rc-12).
    expect(setupAddress({ loading: false })).toEqual({ state: 'failed' });
    expect(setupAddress({ loading: false, data: null })).toEqual({ state: 'failed' });
    expect(setupAddress({ loading: false, data: {} })).toEqual({ state: 'failed' });
    expect(setupAddress({ loading: true, data: { mcp_resource: 'https://bank.real.test/mcp' } })).toEqual({ state: 'ready', url: 'https://bank.real.test/mcp' });
    expect(setupAddress({ loading: false, data: { mcp_resource: 'https://bank.real.test/mcp' } })).toEqual({ state: 'ready', url: 'https://bank.real.test/mcp' });
    expect(setupAddress({ loading: false, data: { mcp_resource: 'http://127.0.0.1:7410/mcp' } })).toEqual({ state: 'ready', url: 'http://127.0.0.1:7410/mcp' });
    for (const bad of ['this TensorBank’s address followed by /mcp', 'https://bank.real.test/mcp --evil', 'ftp://bank.real.test/mcp', 'https://u:p@bank.real.test/mcp', '', 42, null]) {
      expect(setupAddress({ loading: false, data: { mcp_resource: bad } }), String(bad)).toEqual({ state: 'failed' });
    }
  });

  it('the screen copies an address only when it is ready, from one request shared by both cards', () => {
    const screen = read('apps/web/src/screens/Connections.tsx');
    expect(screen).toContain("from '../setup-address'");
    // One /system read for the screen's two setup cards, so they never show different states (QC-a1-rc-12).
    expect(screen.match(/= useMcpAddress\(\)/g)).toHaveLength(1);
    expect(screen).toMatch(/<EverywhereCard mcp=\{mcp\} \/>/);
    expect(screen).toMatch(/setupAddress\(\{ data: q\.data, error: q\.error, loading: q\.loading \}\)/);
    for (const m of screen.matchAll(/<CopyRow value=\{[^}]*(mcp|MCP)[^}]*\}/g)) {
      const before = screen.slice(Math.max(0, m.index! - 400), m.index);
      expect(before, m[0]).toMatch(/state === 'ready'/);
    }
  });
});

describe('the packaged Claude Code plugin connects where its owner says (QC-a1-15)', () => {
  it('takes the MCP address from TENSORBANK_MCP_URL, with no default, and the guide says to set it first', () => {
    const manifest = JSON.parse(read('integrations/claude-code/plugins/tensorbank/.mcp.json')) as { mcpServers: Record<string, { url: string }> };
    expect(manifest.mcpServers.tensorbank!.url).toBe('${TENSORBANK_MCP_URL}');
    const guide = read('docs/claude-code.md');
    expect(guide).toMatch(/TENSORBANK_MCP_URL/);
    expect(guide.indexOf('TENSORBANK_MCP_URL')).toBeLessThan(guide.indexOf('claude plugin install tensorbank@tensorbank'));
    expect(guide).not.toMatch(/https:\/\/[A-Za-z0-9.-]+\/mcp/);
  });
});

describe('setup steps name this installation (QC-b1-15)', () => {
  it('the Connections screen has no fixed MCP address and reads the server’s', () => {
    const screen = read('apps/web/src/screens/Connections.tsx');
    expect(screen).not.toMatch(/https:\/\/[A-Za-z0-9.-]+\/mcp/);
    expect(screen).toMatch(/useApi<[^>]*mcp_resource[^>]*>\('\/system'\)/);
  });

  it('the installer starts from the example configuration and refuses the example address', () => {
    expect(fs.existsSync(path.join(root, 'deploy/tensorbank.env'))).toBe(false);
    const example = read('deploy/tensorbank.env.example');
    expect(example).toMatch(/^TB_PUBLIC_URL=https:\/\/bank\.example\.com$/m);
    expect(example).toMatch(/^TB_LISTEN_HOST=127\.0\.0\.1$/m);
    const install = read('deploy/install.sh');
    expect(install).toContain('"$SRC/tensorbank.env.example" "$TB/config/tensorbank.env"');
    expect(install).toMatch(/grep -q '\^TB_PUBLIC_URL=https:\/\/bank\\\.example\\\.com\$' "\$TB\/config\/tensorbank\.env"/);
  });
});
