import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

// QC-a1-29 (the class, Square side): a URL-shaped setting that is refused is never echoed: not in the message and not
// on the error object a crash prints (Node's URL error carries its input). User information is refused, never kept.
const SECRET = 's3cret-value-x9';
const shown = (env: NodeJS.ProcessEnv): string => {
  try {
    loadConfig({ TS_DATA_DIR: '/tmp/ts-config-values', ...env });
  } catch (e) {
    return `${String(e)} ${inspect(e, { depth: 5 })}`;
  }
  throw new Error('expected the configuration to be refused');
};

describe('Square configuration values are never echoed (QC-a1-29)', () => {
  it('names the setting, never the value', () => {
    for (const env of [
      { TS_PUBLIC_URL: `not a url ${SECRET}` },
      { TS_PUBLIC_URL: `https://user:${SECRET}@square.real.test` },
      { TS_EXTRA_ORIGINS: `https://ok.real.test, ::${SECRET}::` },
      { TS_EXTRA_ORIGINS: `https://user:${SECRET}@tailnet.real.test` },
      { TS_BANK_ADMIN_URL: `::${SECRET}::`, TS_BANK_MCP_URL: 'http://127.0.0.1:7421/mcp' },
      { TS_COMMONS_URL: `::${SECRET}::` },
    ]) {
      const name = Object.keys(env)[0]!;
      const out = shown(env);
      expect(out, name).toContain(name);
      expect(out, name).not.toContain(SECRET);
    }
  });
});

// QC-a1-rc-16: deploy/public-url.sh shows a stored address only when it is a valid origin; anything else is named,
// never printed. The script runs only as root, so this runs its own shown() on made-up files.
describe.runIf(process.platform !== 'win32')('public-url.sh show', () => {
  it('prints validated origins only, the value in effect (the last line), never a rejected value', async () => {
    const { spawnSync } = await import('node:child_process');
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../deploy/public-url.sh');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-public-url-'));
    const run = (sq: string, bank: string): string => {
      fs.writeFileSync(path.join(dir, 'sq.env'), sq);
      fs.writeFileSync(path.join(dir, 'bank.env'), bank);
      const body = 'eval "$(sed -n "/^ORIGIN=/,/^show()/p" "$1")"; handle=h; env_file=$2; bank_env=$3; show';
      return spawnSync('bash', ['-c', body, '_', script, path.join(dir, 'sq.env'), path.join(dir, 'bank.env')], { encoding: 'utf8' }).stdout;
    };
    try {
      expect(JSON.parse(run('TS_PUBLIC_URL=https://sq.alice-owner.net\n', 'TB_SQUARE_UI_URL=https://sq.alice-owner.net/bank\n'))).toEqual({
        handle: 'h', TS_PUBLIC_URL: 'https://sq.alice-owner.net', TB_SQUARE_UI_URL: 'https://sq.alice-owner.net/bank',
      });
      const bad = run(`TS_PUBLIC_URL=https://sq.alice-owner.net\nTS_PUBLIC_URL=https://u:${SECRET}@sq.alice-owner.net\n`, `TB_SQUARE_UI_URL=https://sq.alice-owner.net/${SECRET}\n`);
      expect(bad).not.toContain(SECRET);
      expect(JSON.parse(bad)).toMatchObject({ TS_PUBLIC_URL: '(not a valid https origin)', TB_SQUARE_UI_URL: '(not a valid https origin)' });
      expect(JSON.parse(run('X=1\n', 'X=1\n'))).toMatchObject({ TS_PUBLIC_URL: null, TB_SQUARE_UI_URL: null });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
