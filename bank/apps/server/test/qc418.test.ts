import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p: string) => fs.readFileSync(path.join(repo, p), 'utf8');
const hasBash = spawnSync('bash', ['-c', 'true']).status === 0;

describe('QC418', () => {
  // Never from a hill-climb worktree, where start would build and start a demo.
  it.runIf(hasBash && !repo.startsWith('/srv/tensorbank/work/'))('QC418-2: the hill-climb harness refuses to run from anywhere but a worktree under /srv/tensorbank/work', () => {
    // From this checkout (not a worktree under the work folder): refused before anything is built or started.
    for (const cmd of ['start', 'status', 'stop']) {
      const out = spawnSync('bash', [path.join(repo, 'e2e/hc.sh'), cmd, '7599'], { encoding: 'utf8', timeout: 20_000 });
      expect(out.status, `${cmd}: ${out.stderr}`).toBe(2);
      expect(out.stderr).toMatch(/refusing/);
      expect(out.stdout).not.toMatch(/building|installing|http:/);
    }
  });

  it('QC418-4, QC418-5: hc.sh and hc-verify.sh fingerprint a build the same way, by content', () => {
    const fn = (text: string) => /\nfingerprint\(\) \{\n[\s\S]*?\n\}\n/.exec(text)?.[0];
    const a = fn(read('e2e/hc.sh'));
    expect(a).toBeDefined();
    expect(a).toContain('sha256sum');
    expect(a).not.toMatch(/-newer/);
    expect(fn(read('e2e/hc-verify.sh'))).toBe(a);
    // The demo says whose build it is, and verify checks it before testing.
    expect(read('dev/demo-admin.mjs')).toContain("app.get('/__hc/id'");
    const verify = read('e2e/hc-verify.sh');
    expect(verify.indexOf('/__hc/id')).toBeGreaterThan(0);
    expect(verify.indexOf('/__hc/id')).toBeLessThan(verify.indexOf('" run --rm'));
  });

  it('QC418-9: the recovery instructions name the current place of Restore from a backup', () => {
    for (const doc of ['docs/runbook.md', 'docs/backups.md', 'docs/package-format.md', 'docs/deletion.md']) {
      const text = read(doc).replace(/\s+/g, ' ');
      expect(text, doc).not.toMatch(/Operations → Restore\b/);
      expect(text, doc).toContain('Operations → Data care → Backups and restore');
    }
    expect(read('docs/runbook.md').replace(/\s+/g, ' ')).toContain('Restore from a backup');
  });
});
