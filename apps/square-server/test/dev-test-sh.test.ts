import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// QC-a1-7, QC-a1-rc-20: dev/test.sh gates the repository its own file is in, resolved through any symlink to the
// script itself, and only a TensorSquare checkout (not any pnpm workspace). Driven through its refusal, which names the
// root it resolved, so no real install or build runs here.
const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../dev/test.sh');

describe.runIf(process.platform !== 'win32')('dev/test.sh finds its own repository', () => {
  it('resolves a symlink to the script itself, and refuses a workspace that is not a TensorSquare checkout', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ts-test-sh-')));
    try {
      // A: another pnpm workspace holding a copy of the script. B: a third workspace with a symlink to A's copy.
      for (const ws of ['a', 'b']) {
        fs.mkdirSync(path.join(dir, ws, 'dev'), { recursive: true });
        fs.writeFileSync(path.join(dir, ws, 'pnpm-workspace.yaml'), 'packages: []\n');
        fs.writeFileSync(path.join(dir, ws, 'package.json'), '{ "name": "other-workspace" }\n');
      }
      fs.copyFileSync(script, path.join(dir, 'a', 'dev', 'test.sh'));
      fs.symlinkSync(path.join(dir, 'a', 'dev', 'test.sh'), path.join(dir, 'b', 'dev', 'test.sh'));
      const env = { ...process.env, TMPDIR: path.join(dir, 'tmp') };
      const viaLink = spawnSync('bash', [path.join(dir, 'b', 'dev', 'test.sh')], { encoding: 'utf8', env, cwd: path.join(dir, 'b') });
      expect(viaLink.status).toBe(1);
      expect(viaLink.stderr).toContain(`${path.join(dir, 'a')} is not a TensorSquare checkout`);
      expect(fs.existsSync(path.join(dir, 'tmp', 'ts-check'))).toBe(false); // no step ran
      // A workspace with the Square's package name but not its server is still not one.
      fs.writeFileSync(path.join(dir, 'a', 'package.json'), '{ "name": "tensorsquare" }\n');
      expect(spawnSync('bash', [path.join(dir, 'a', 'dev', 'test.sh')], { encoding: 'utf8', env }).status).toBe(1);
      // From stdin there is no file to resolve: refused.
      const stdin = spawnSync('bash', ['-s'], { input: fs.readFileSync(script), encoding: 'utf8', env, cwd: path.join(dir, 'a') });
      expect(stdin.status).toBe(1);
      expect(fs.existsSync(path.join(dir, 'tmp', 'ts-check'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
