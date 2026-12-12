import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

// QC-a1-28, QC-a1-29: a configuration value that is refused is never echoed (not in the message, not on the error
// object a crash prints), and a public address with user information is refused rather than published.
const SECRET = 's3cret-value-x9';
const shown = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return `${String(e)} ${inspect(e, { depth: 5 })}`;
  }
  throw new Error('expected the configuration to be refused');
};

describe('configuration values are never echoed (QC-a1-28, QC-a1-29)', () => {
  it('refuses user information in TB_PUBLIC_URL without echoing it', () => {
    for (const v of [`https://user:${SECRET}@bank.real.test`, `https://${SECRET}@bank.real.test`]) {
      const out = shown(() => loadConfig({ TB_PUBLIC_URL: v }));
      expect(out).toContain('TB_PUBLIC_URL');
      expect(out).not.toContain(SECRET);
    }
  });

  it('names the setting, never the value, for every URL-shaped setting it refuses', () => {
    for (const env of [
      { TB_PUBLIC_URL: `https://bank.real.test/x?token=${SECRET}` },
      { TB_PUBLIC_URL: `not a url ${SECRET}` },
      // A path segment a dot segment would normalise away: the issuer is published as written, so it is refused as
      // written (QC-a1-rc-15).
      { TB_PUBLIC_URL: `https://bank.real.test/${SECRET}/..` },
      { TB_PUBLIC_URL: `https://bank.real.test/${SECRET}/../` },
      { TB_PUBLIC_URL: `https://bank.real.test\\${SECRET}\\..` },
      { TB_PUBLIC_URL: `https://bank.real.test/./${SECRET}/..` },
      { TB_ADMIN_EXTRA_ORIGINS: `https://user:${SECRET}@remote.test` },
      { TB_ADMIN_EXTRA_ORIGINS: `::${SECRET}::` },
    ]) {
      const out = shown(() => loadConfig(env));
      expect(out, Object.keys(env)[0]).toContain(Object.keys(env)[0]!);
      expect(out, Object.keys(env)[0]).not.toContain(SECRET);
    }
  });
});

// QC-a1-rc-16: the tailnet helper names the admin settings it refuses, never their values. It runs only as root on a
// tailnet host, so this reads its source: no message before the check passes interpolates either value.
describe('deploy/tailscale-admin.sh', () => {
  it('names TB_ADMIN_HOST and TB_ADMIN_PORT without their values when it refuses them', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const src = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../deploy/tailscale-admin.sh'), 'utf8');
    const check = src.indexOf('if ! [[ "$admin_host" =~');
    const refuse = src.slice(check, src.indexOf('\nfi\n', check));
    expect(refuse).toContain('TB_ADMIN_HOST and TB_ADMIN_PORT');
    expect(refuse.slice(refuse.indexOf('echo'))).not.toMatch(/\$admin_(host|port)/);
  });
});
