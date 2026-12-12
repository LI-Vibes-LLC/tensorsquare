import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p: string) => fs.readFileSync(path.join(repo, p), 'utf8');
const hasBash = spawnSync('bash', ['-c', 'true']).status === 0;
const linux = process.platform === 'linux' && hasBash;

/** A shell function's definition from a script ("name() { ... }", one line or several). */
function fn(text: string, name: string): string {
  const one = new RegExp(`\\n${name}\\(\\) \\{[^\\n]*\\}\\n`).exec(text)?.[0];
  const many = new RegExp(`\\n${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`).exec(text)?.[0];
  const got = one ?? many;
  if (!got) throw new Error(`${name} not found`);
  return got;
}

describe('QC419', () => {
  it('QC419-3: the harness demo is started with nothing from the caller’s environment, and refuses another web build', () => {
    const hc = read('e2e/hc.sh');
    // The command that starts it, from env -i to the demo: only what it lists reaches the demo.
    const launch = hc.slice(hc.lastIndexOf('\n', hc.indexOf('env -i PATH=')), hc.indexOf('setsid node dev/demo-admin.mjs'));
    expect(launch).toMatch(/^\n\s+env -i PATH=/);
    expect(launch).not.toMatch(/#|DEMO_WEB_DIR/);
    const demo = read('dev/demo-admin.mjs');
    // Refused before the demo makes its temporary data or serves anything.
    const guard = demo.indexOf('process.env.DEMO_HC_ID && process.env.DEMO_WEB_DIR');
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(demo.indexOf('fs.mkdtempSync'));
    expect(guard).toBeLessThan(demo.indexOf('app.listen'));
  });

  it.runIf(linux && fs.existsSync(path.join(repo, 'apps/server/dist/admin/app.js')))('QC419-3: the demo exits at once when DEMO_WEB_DIR comes with DEMO_HC_ID', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qc419-demo-'));
    try {
      const out = spawnSync(process.execPath, ['dev/demo-admin.mjs'], {
        cwd: repo,
        encoding: 'utf8',
        timeout: 30_000,
        env: { PATH: process.env.PATH, TMPDIR: tmp, DEMO_PORT: '7598', DEMO_TTL_SEC: '5', DEMO_HC_ID: '/srv/tensorbank/work/x abc', DEMO_WEB_DIR: tmp },
      });
      expect(out.status, out.stderr).toBe(2);
      expect(out.stderr).toMatch(/DEMO_WEB_DIR cannot be combined with DEMO_HC_ID/);
      expect(fs.readdirSync(tmp)).toEqual([]); // no temporary data made
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.runIf(linux)('QC419-4: a pid counts as the demo only with its recorded start time and worktree; a reused one is never signalled', async () => {
    const hc = read('e2e/hc.sh');
    const fns = ['pid_of', 'started_at', 'owner_of', 'alive', 'stop_demo'].map((n) => fn(hc, n)).join('\n');
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qc419-pid-')));
    const wt = path.join(tmp, 'wt');
    const other = path.join(tmp, 'other');
    fs.mkdirSync(wt);
    fs.mkdirSync(other);
    // Stand-ins for demos: a process that names itself as one, in a worktree.
    const fake = (cwd: string) => spawn('bash', ['-c', 'exec -a "node dev/demo-admin.mjs" sleep 60'], { cwd, stdio: 'ignore' });
    const mine = fake(wt);
    const theirs = fake(other);
    const running = (pid: number) => {
      try {
        process.kill(pid, 0);
        return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0] !== 'Z';
      } catch {
        return false;
      }
    };
    try {
      await new Promise((r) => setTimeout(r, 300));
      const sh = (script: string) => spawnSync('bash', ['-c', `set -euo pipefail\nrun=${tmp}/run\n${fns}\n${script}`], { encoding: 'utf8', timeout: 30_000 });
      const started = (pid: number) => sh(`started_at ${pid}`).stdout.trim();
      expect(started(mine.pid!)).toMatch(/^\d+$/);
      const files = (pid: number, start: string, owner: string) => {
        fs.rmSync(path.join(tmp, 'run'), { recursive: true, force: true });
        fs.mkdirSync(path.join(tmp, 'run'));
        fs.writeFileSync(path.join(tmp, 'run/pid'), `${pid}\n`);
        if (start) fs.writeFileSync(path.join(tmp, 'run/started'), `${start}\n`);
        fs.writeFileSync(path.join(tmp, 'run/owner'), `${owner} fp\n`);
      };
      const alive = () => sh('alive').status === 0;
      files(mine.pid!, started(mine.pid!), wt);
      expect(alive(), 'the process launched, in its worktree').toBe(true);
      // The pid now names another process: another start time, or (the same pid reused) another worktree's demo.
      files(mine.pid!, String(Number(started(mine.pid!)) + 1), wt);
      expect(alive(), 'another start time').toBe(false);
      files(theirs.pid!, started(theirs.pid!), wt);
      expect(alive(), 'another worktree’s demo').toBe(false);
      files(mine.pid!, '', wt);
      expect(alive(), 'no start time recorded (an older harness)').toBe(false);
      // stop on stale run files: removed, and the process they name is left alone.
      files(theirs.pid!, started(theirs.pid!), wt);
      expect(sh('stop_demo').status).toBe(0);
      expect(fs.existsSync(path.join(tmp, 'run'))).toBe(false);
      expect(running(theirs.pid!), 'the other demo still runs').toBe(true);
      // stop on its own demo: stopped.
      files(mine.pid!, started(mine.pid!), wt);
      expect(sh('stop_demo').status).toBe(0);
      await new Promise((r) => setTimeout(r, 200));
      expect(running(mine.pid!), 'its own demo is stopped').toBe(false);
    } finally {
      mine.kill('SIGKILL');
      theirs.kill('SIGKILL');
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('QC419-5: a verify holds its worktree’s lock and the port’s lock (shared) from before its checks until the tests end', () => {
    const verify = read('e2e/hc-verify.sh');
    const wtLock = verify.indexOf('flock -w 3600 6');
    const portLock = verify.indexOf('flock -s -w 900 7');
    expect(verify).toContain('exec 6<"/tmp/tb-hc-worktree-$name.lock" 7<"/tmp/tb-hc-$port.lock"');
    expect(wtLock).toBeGreaterThan(0);
    expect(portLock).toBeGreaterThan(wtLock);
    // Before the demo is checked, and the run is not exec'd (the shell, and its locks, last until the tests end).
    expect(portLock).toBeLessThan(verify.indexOf('/__hc/id'));
    expect(verify).toMatch(/\n"\$\{docker\[@\]\}" run --rm/);
    // hc.sh: start and stop take the same port lock exclusively, so they wait for a verify.
    const hc = read('e2e/hc.sh');
    expect(hc).toContain('exec 8>>"/tmp/tb-hc-$port.lock"');
    expect(hc).toMatch(/if \[\[ "\$cmd" == status \]\]; then lock=\(-s\); else lock=\(\); fi/);
  });

  it('QC419-6: the wake instructions name the current Wake-up history heading', () => {
    for (const doc of ['docs/triggers.md', 'docs/events.md', 'docs/wake-routes.md', 'docs/scheduling.md']) {
      const text = read(doc).replace(/\s+/g, ' ');
      expect(text, doc).not.toMatch(/Wake deliveries/);
      expect(text, doc).toMatch(/Wake-up history/);
    }
    for (const doc of ['docs/triggers.md', 'docs/events.md', 'docs/wake-routes.md']) {
      expect(read(doc).replace(/\s+/g, ' '), doc).toContain('Operations → Automation → Schedules → Wake-up history');
    }
    expect(read('apps/web/src/screens/Schedules.tsx')).toContain('<h2>Wake-up history</h2>');
  });
});
