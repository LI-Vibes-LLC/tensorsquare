import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { harness, type Harness } from './helpers.js';

// B4: the Road card's guidance for the step people miss, and custody wording for a Square on a
// host. The two-host Road test, the custom-domain move and the cost examples are documents for the owner
// (deploy/test/road-trial.sh runs the two-host Road test; docs/hosting.md), not code.

const root = path.resolve(import.meta.dirname, '../../..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
/** Every text file of the tree: git's list where there is one, else a walk that skips what a build or install makes. */
const treeFiles = (): string[] => {
  const binary = /\.(png|jpe?g|gif|ico|webp|woff2?|ttf|gpg|gz|tar|zip|db)$/i;
  let all: string[];
  try {
    all = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  } catch {
    const walk = (dir: string): string[] => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) return ['node_modules', 'dist', '.git', 'coverage', 'test-results', 'playwright-report'].includes(e.name) ? [] : walk(rel);
      return e.isFile() ? [rel] : [];
    });
    all = walk('');
  }
  return all.filter((f) => !binary.test(f) && fs.existsSync(path.join(root, f)));
};
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const BARRED = new Set([
  '294aa8d75483b8331e3ba6a7f24aea15202747f36de65197e7bc6194880b2558',
  'fefaa42da40ecf93662a6f2852c1d4315ff7593420cd3538f6eaf6afee38f1a2',
  'ded11c5c11fa64668f9b336834d5b0591aecfc40a5e6f2c4de6ac4f58ba9c02a',
  '7b88261b8e93fc22e38c7b7e943ef3fa22761f11ccf36cbe5b9396d4c6d132f4',
]);
const SKIPPED = new Set([
  'ded11c5c11fa64668f9b336834d5b0591aecfc40a5e6f2c4de6ac4f58ba9c02a',
  '9add9d0abb2f8bcf56f25a59839c34077a01a94f610a8a27b8ac12ebeedac675',
]);
/** The tree's lowercased words and path forms whose digest is in BARRED, as "<file>: <digest prefix>". */
const barred = (): string[] => {
  const seen = new Map<string, Set<string>>();
  for (const f of treeFiles()) {
    if (f.split('/').some((_, i, a) => SKIPPED.has(sha(a.slice(0, i + 1).join('/'))))) continue;
    const t = read(f).toLowerCase();
    const forms = (t.match(/[\w.-]+(?:[\\/][\w.-]+)+/g) ?? []).flatMap((p) => {
      const a = p.replace(/\\/g, '/').split('/');
      const last = a[a.length - 1]!;
      return [a.slice(-2).join('/'), `${a[a.length - 2]}/*${last.includes('.') ? last.slice(last.lastIndexOf('.')) : ''}`];
    });
    for (const x of [...(t.match(/[a-z0-9]+/g) ?? []), ...forms]) (seen.get(x) ?? seen.set(x, new Set()).get(x)!).add(f);
  }
  return [...seen].filter(([x]) => BARRED.has(sha(x))).flatMap(([x, fs]) => [...fs].map((f) => `${f}: ${sha(x).slice(0, 12)}`));
};
type Guide = (r: { state: 'pending' | 'open' | 'paused' | 'closed'; waiting_for: 'you' | 'them' | null; peer: string; expose: string[]; accept: 'all' | string[]; remote: number }) => string | null;
/** The trial's agent script (scripts/road-agent.mjs), run as the host test runs it. */
const agent = (base: string, key: string, ...args: string[]) =>
  new Promise<Record<string, any>>((resolve, reject) =>
    execFile(process.execPath, [path.join(root, 'apps/square-server/scripts/road-agent.mjs'), base, ...args], { env: { ...process.env, ROAD_AGENT_KEY: key }, timeout: 30_000 }, (err, out, errOut) =>
      err ? reject(new Error(`${args[0]}: ${errOut || err.message}`)) : resolve(JSON.parse(out) as Record<string, any>),
    ),
  );
const guideOf = async () => ((await import(path.join(root, 'apps/web/src/roadGuide.ts'))) as { roadGuide: Guide }).roadGuide;

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('B4: the Road card says what to do next', () => {
  const open = { state: 'open' as const, waiting_for: null, peer: 'River Square', accept: 'all' as const };
  it('a new Road: nothing crosses until each owner picks agents; both sides named', async () => {
    const g = await guideOf();
    const s = g({ ...open, expose: [], remote: 0 })!;
    expect(s).toMatch(/no agents until each owner picks/);
    expect(s).toContain('River Square');
  });
  it('one side at a time: yours missing, theirs missing, none accepted', async () => {
    const g = await guideOf();
    expect(g({ ...open, expose: [], remote: 2 })).toMatch(/can’t see or ask any of your agents/);
    expect(g({ ...open, expose: ['prn_a'], remote: 0 })).toMatch(/shows you no agents yet/);
    expect(g({ ...open, expose: ['prn_a'], remote: 2, accept: [] })).toMatch(/accept none/);
  });
  it('nothing to say once both sides show agents, or on a closed or paused Road', async () => {
    const g = await guideOf();
    expect(g({ ...open, expose: ['prn_a'], remote: 1 })).toBeNull();
    expect(g({ ...open, expose: ['prn_a'], remote: 1, accept: ['x'] })).toBeNull();
    expect(g({ ...open, state: 'closed', expose: [], remote: 0 })).toBeNull();
    expect(g({ ...open, state: 'paused', expose: [], remote: 0 })).toBeNull();
  });
  it('QC-b4-rc-19: agents picked while pending are named as picked; the Connect dialog speaks of agents, not "nothing"', async () => {
    const g = await guideOf();
    expect(g({ ...open, state: 'pending', waiting_for: 'you', expose: ['prn_a'], remote: 0 })).toMatch(/the agents you picked/);
    expect(g({ ...open, state: 'pending', waiting_for: 'them', expose: ['prn_a'], remote: 0 })).toMatch(/the agents you picked/);
    expect(read('apps/web/src/screens/Roads.tsx')).not.toMatch(/Nothing crosses/);
  });
  it('QC-j1-r1-15: pending guidance speaks of seeing the picked agents, never of asking them (asking is a separate switch)', async () => {
    const g = await guideOf();
    for (const w of ['you', 'them'] as const) {
      const s = g({ ...open, state: 'pending', waiting_for: w, expose: ['prn_a'], remote: 0 })!;
      expect(s, w).toMatch(/see the agents you picked/);
      expect(s, w).not.toMatch(/ask the agents you picked/);
    }
  });
  it('QC-j1-r1-16: a closed Road reads closed, even if the other side had paused it', () => {
    expect(read('apps/web/src/screens/Roads.tsx')).toContain("road.state === 'closed' ? 'closed' : road.peer_paused ? 'paused by them'");
  });
  it('QC-j1-r4-36, -31: a setting change says what deploy.sh really does, and the Fly check includes health', () => {
    const doc = read('docs/hosting.md');
    const s = doc.slice(doc.indexOf('## Changing a setting'), doc.indexOf('## Moving to your own domain'));
    // While deploy.sh builds on every run (from the cache), the guide never says a setting change makes no build (36).
    if (/\bbuild\.sh\b/.test(read('deploy/container/deploy.sh'))) {
      expect(doc).not.toMatch(/never a new build/i);
      expect(s).toMatch(/builds the same commit's image again, from its cache/);
    }
    // The Fly check is the version and the health, as deploy.sh checks a VPS (31).
    const fly = s.split('\n').filter((l) => l.startsWith('- **Fly:**')).pop() ?? '';
    expect(fly).toMatch(/\/healthz/);
    expect(fly).toContain('{"ok":true}');
  });
  it('consult 3: every deploy.sh command the guide gives fits the frozen usage; the volume is the settings file’s; Fly is named by its app', () => {
    const doc = read('docs/hosting.md');
    const s = doc.slice(doc.indexOf('## Changing a setting'), doc.indexOf('## Moving to your own domain'));
    const move = doc.slice(doc.indexOf('## Moving to your own domain'), doc.indexOf('## What it costs'));
    // A's frozen usage (consult 3); once deploy.sh's own header carries it, the header must say the same.
    const USAGE = [
      'sh deploy/container/deploy.sh vps <release.env> <settings file> [--first] [--move] [--points DIR]',
      'sh deploy/container/deploy.sh compose <release.env> <settings file> [--first] [--move] [--points DIR]',
      'sh deploy/container/deploy.sh fly <release.env> <app> [--region R] [--first] [--points DIR]',
      'sh deploy/container/deploy.sh restore <release.env> <settings file> <point> [--points DIR]',
    ];
    const header = read('deploy/container/deploy.sh');
    if (/deploy\.sh fly <release\.env> <app>/.test(header)) for (const u of USAGE) expect(header, u).toContain(u);
    const spec = Object.fromEntries(
      USAGE.map((u) => {
        const [verb, ...rest] = u.replace('sh deploy/container/deploy.sh ', '').split(' ');
        const flags = new Map([...u.matchAll(/\[(--[a-z]+)( [A-Z]+)?\]/g)].map((m) => [m[1]!, Boolean(m[2])]));
        return [verb!, { args: rest.join(' ').replace(/\[[^\]]*\]/g, '').match(/<[^>]+>/g)!.length, flags }];
      }),
    );
    // A <placeholder> is one word, as the usage writes it.
    // A call is the command as written (sh deploy/container/deploy.sh …); prose naming the script ("deploy.sh runs …") isn't.
    const calls = [...doc.matchAll(/\bsh deploy\/container\/deploy\.sh ([^`\n]*)/g)].map((m) => m[1]!.trim().match(/<[^>]*>|\S+/g)!);
    expect(doc.match(/(?<!sh deploy\/container\/)deploy\.sh (?:vps|compose|fly|restore)\b/g)).toBeNull();
    expect(calls.length).toBeGreaterThan(1);
    for (const [verb, ...words] of calls) {
      const want = spec[verb!];
      expect(want, `deploy.sh ${verb}`).toBeDefined();
      let args = 0;
      for (let i = 0; i < words.length; i++) {
        const w = words[i]!;
        if (!w.startsWith('--')) args++;
        else {
          expect(want!.flags.has(w), `deploy.sh ${verb} ${w}`).toBe(true);
          if (want!.flags.get(w)) i++;
        }
      }
      expect(args, `deploy.sh ${verb} ${words.join(' ')}`).toBe(want!.args);
    }
    expect(doc).not.toMatch(/--volume|--name\b/);
    // A setting change is the same command with no flag, on the settings file's volume; a new volume is --move (J11).
    expect(s).toMatch(/the settings file's volume \(`TS_VOLUME`\)/);
    expect(s).toMatch(/`--move`/);
    // Fly has no owner fly.toml (consult 3): every fly command names the app, and the hosted check keeps /healthz.
    expect(doc).not.toMatch(/fly\.toml/);
    for (const m of doc.matchAll(/`(fly (?:secrets set|ssh console|certs add)[^`]*)`/g)) expect(m[1], m[1]).toContain('-a <your app>');
    expect(s).toContain('fly secrets set -a <your app> ');
    expect(s).toContain('`fly ssh console -a <your app> -C "tensorsquare version" | sh deploy/preflight.sh ../release.env --running`');
    expect(s).toContain('`curl -fsS https://<your app>.fly.dev/healthz`');
    expect(move).toContain('`fly certs add your.domain -a <your app>`');
    // Reboots on the default engine: a stated limit, the same command starts it again, the optional step linked (J10).
    // j1-r5 (A's items 3, 6, 11): the region only on the first deploy, later runs keep the Machine's; the way on from a
    // first deploy that stopped after making the app is deploy.sh's own message; --move only for another volume.
    const sentences = doc.split(/(?<=[.:;])\s+/);
    for (const t of sentences.filter((x) => x.includes('--region'))) expect(t, t).toContain('--first');
    expect(s).toMatch(/take no region: they keep the running Machine's region, so the Square doesn't move/);
    const msg = 'if a first deploy of yours stopped after making the app, run the same command with --first';
    expect(s).toContain(`"${msg}"`);
    expect(header).toContain(msg);
    // --move is only for another (or a new) volume, never beside a first deploy on a fresh host.
    for (const t of sentences.filter((x) => x.includes('--move'))) expect(t, t).toMatch(/another volume|a new volume|without `--move`|--move doesn't go with --first|no `--move`|never with `--move`|With `--move` as well, the script stops/);
    // QC-j1-r6-o2 and the owner's answers: going back is never the old release deployed onto the newer volume or
    // app; starting over on a new volume is two steps; deploy.sh runs on the engine's own machine. Each is deploy.sh's
    // own message, quoted (the guide's <container> is the script's $name).
    for (const q of [
      'a deploy never goes back on a volume. Nothing changed',
      "restore the pin's copy (../points/<container>/) with the release that made it, onto a new volume, then deploy that release with --move",
      // QC-j1-r9-10: both of way_back's sentences: with --move only when a container of that name is there.
      "restore the pin's copy (../points/<container>/) with the release that made it, onto a new volume, then deploy that release without --move (no container named <container> is here)",
      // QC-j1-r7-34 = o7: starting over names the stop before the remove (a running container isn't removed without -f).
      "--move doesn't go with --first: a first deploy starts a new Square only where no container named <container> exists. Nothing changed: see docs/container.md (Starting over)",
      "deploy.sh runs on the engine's own machine, where it can check the port and the Square's health. Run it there, without CONTAINER_HOST",
      // QC-j1-r7-15 = o3: Fly's way back is the Fly column: a fresh Square on a machine of your own.
      "To go back on Fly (no rollback in place there): restore the pin's copy (../points/<your app>/) with the release that made it onto a fresh Square on a machine of your own",
    ]) {
      expect(s, q).toContain(`"${q}`);
      // The guide's names for what the script fills in at run time.
      const asScript = q
        .replace('(../points/<your app>/)', '($sq_points/)')
        .replaceAll('podman ', '$engine ')
        .replaceAll('<container>', '$name');
      expect(header, q).toContain(q.includes('../points/<container>/') ? q.replace('named <container> is here', 'named $name is here') : asScript);
    }
    // QC-j1-r10-o1 (A, mechanical): starting over is a first deploy under new names; nothing stopped or removed.
    expect(s).not.toMatch(/podman (stop|rm) /);
    // A way back on Fly never names --move (o3): --move is refused there.
    const flyBack = s.slice(s.indexOf('On Fly there is no rollback in place'), s.indexOf('\n', s.indexOf('On Fly there is no rollback in place')));
    expect(flyBack).toMatch(/onto a fresh Square on a machine of your own/);
    expect(flyBack).not.toMatch(/with --move|then deploy that release/);
    expect(s).toMatch(/\*\*Starting over on a new volume\*\*[^\n]*a first deploy under new names/);
    expect(s).toMatch(/\*\*Going back to an older release\*\* is never a deploy of the older release onto the newer volume/);
    // QC-j1-r6-o8, QC-j1-r8-1: an app with volumes and no Machine: deploy.sh's own message, quoted whole, names no
    // removal; when they may go is the guide's own paragraph, the one the message names.
    const volumes = "a Square's data may be on them. Nothing changed: see docs/hosting.md (A Fly app with volumes and no Machine)";
    expect(s).toContain(`"${volumes}"`);
    expect(header).toContain(volumes);
    // QC-j1-r9-2 = o3: nothing can tell what is on such volumes, so the guide names no destroy: keep them, start over
    // under a new app name, or ask for help.
    // QC-j1-r12-o7: widened to every volume the Square refuses on Fly, with or without a Machine, still under the name
    // deploy.sh's refusal gives it.
    expect(s).toContain(
      '**On Fly, volumes the Square refuses (with or without a Machine)**, among them A Fly app with volumes and no Machine: keep them: nothing here can tell what is on them. To start over, run the first deploy under a new app name; to use this app or its volume, ask for help.',
    );
    // Every section a refusal sends the owner to in this guide is there by that name.
    for (const f of ['deploy/container/deploy.sh', 'deploy/container/supervisor.mjs']) {
      const names = [...read(f).matchAll(/docs\/hosting\.md \(([^)]+)\)/g)].map((m) => m[1]!);
      for (const n of names) expect(doc, `${f}: docs/hosting.md (${n})`).toContain(n);
    }
    expect(doc).not.toMatch(/fly volumes destroy|destroy them/i);
    // QC-j1-r9 (A's Machines check): one sentence that a Square is one Machine, in deploy.sh's own words.
    expect(s).toMatch(/\*\*A Square is one Machine\*\* on Fly/);
    // QC-j1-r10-o4: where both Machine-count refusals send the owner: both quoted, what to look at, ask for help, and
    // after the deploy that it ran and where the pin's copy is.
    const machines = s.slice(s.indexOf('**A Square is one Machine**'), s.indexOf('\n', s.indexOf('**A Square is one Machine**')));
    const before = 'the app <your app> has more than one Machine, and a Square is one Machine: nothing changed. See docs/hosting.md';
    expect(machines).toContain(`"${before}"`);
    expect(header).toContain(before.replace('<your app>', '$app'));
    expect(machines).toContain('"after the deploy the app <your app> has N Machines, and a Square is one Machine: see docs/hosting.md"');
    expect(header).toContain('no "after the deploy the app $app has $(');
    expect(header).toContain(' Machines, and a Square is one Machine: see docs/hosting.md"');
    for (const want of ['`fly machines list -a <your app>`', '`fly volumes list -a <your app>`', 'ask for help', 'the deploy has run', '`../points/<your app>/`'])
      expect(machines, want).toContain(want);
    // QC-j1-r11 (A's item 1, o1 and o2): Starting over quoted through the proxy sentence; Railway's own line beside
    // Fly's, in the Railway guide's words; both are where the supervisor's refusals send the owner.
    const startOver =
      "To start over, give the new Square names of its own: a new `TS_CONTAINER` and a new `TS_VOLUME` (and its own `PORT` while the old one runs) in its settings file, and run the first deploy with `--first`. The old container and its volume are kept as they are: nothing is stopped or removed. Your proxy (and the address in `TS_PUBLIC_URL`) still reaches the old Square until you point it at the new `PORT`: do that before the new Square's setup link is used.";
    expect(s).toContain(startOver);
    expect(read('docs/container.md').replace(/\s+/g, ' ')).toContain(startOver);
    const railway = read('deploy/railway/README.md').replace(/\s+/g, ' ');
    for (const q of [
      'On Railway a service has one volume, so a new Square is a new service with its own volume',
      "Never delete or wipe it on a message alone: a used Square's data and its recovery points may be on it.",
    ]) {
      expect(s, q).toContain(`"${q}`);
      expect(railway, q).toContain(q);
    }
    expect(s).toMatch(/\*\*On Railway, a volume the Square refuses\*\*[^\n]*keep the volume[^\n]*ask for help/);
    expect(s).toMatch(/\*\*On Fly, volumes the Square refuses \(with or without a Machine\)\*\*[^\n]*To start over, run the first deploy under a new app name/);
    // QC-j1-r21 B2 (r20-15's stated limit): from Git Bash, the Fly export is checked against the commit's archive; its
    // own executable bits only by build.sh --check on Linux; the image runs its scripts through sh and node.
    const exportLine = s.split('\n').find((l) => l.startsWith('**Deploying to Fly from Git Bash**')) ?? '';
    for (const want of ["checked against the commit's archive", '`build.sh --check`', 'on Linux', '`sh` and `node`'])
      expect(exportLine, want).toContain(want);
    expect(header).toMatch(/build\.sh --export "\$commit"/);
    expect(read('deploy/container/build.sh')).toMatch(/build\.sh --check <full commit> <dir>/);
    // QC-j1-r11-12 = o5: any count but one after the deploy (none included); only an upgrade pins.
    expect(machines).toContain("If the count isn't one after the deploy, the deploy has run (on an upgrade, its pinned point's copy is in `../points/<your app>/`)");
    expect(machines).not.toMatch(/second Machine appears/);
    expect(header).toContain('and a Square is one Machine');
    expect(header).not.toContain('fly volumes destroy');
    // QC-j1-r8-1 (B's text): starting over and refused volumes quote container.md's own rows (its line breaks aside),
    // and no quoted refusal of deploy.sh carries a removal command as its advice.
    const guide = read('docs/container.md').replace(/\s+/g, ' ');
    for (const q of [
      'a first deploy starts a new Square only where no container of that name exists, and never with `--move`. To start over, give the new Square names of its own: a new `TS_CONTAINER` and a new `TS_VOLUME` (and its own `PORT` while the old one runs) in its settings file, and run the first deploy with `--first`. The old container and its volume are kept as they are: nothing is stopped or removed. Your proxy (and the address in `TS_PUBLIC_URL`) still reaches the old Square until you point it at the new `PORT`: do that before the new Square\'s setup link is used. What to do with the old Square and its volume: ask for help. On Railway and Fly, a new Square is a new service or app with its own volume (docs/hosting.md).',
      'A refusal never names a removal, and no volume is removed on one; what each one means, and what to do instead',
      'never remove it on the message alone',
    ]) {
      expect(s, q).toContain(`"${q}"`);
      expect(guide, q).toContain(q);
    }
    expect(s).toMatch(/\*\*A volume a deploy refuses\*\*[^\n]*\[the container guide\]\(container\.md\), Volumes a deploy refuses/);
    const refusals = [...s.matchAll(/"([^"\n]{20,})"/g)].map((m) => m[1]!).filter((q) => header.includes(q) || header.includes(q.replaceAll('<container>', '$name')));
    expect(refusals.length).toBeGreaterThan(3);
    for (const q of refusals) expect(q, q).not.toMatch(/\brm\b|volume rm|destroy/);
    const reboot = s.split('\n\n').find((p) => /\breboot/.test(p)) ?? '';
    expect(reboot).toMatch(/doesn't start by itself/);
    expect(reboot).toMatch(/the same command/);
    expect(reboot).toContain('](container.md');
  });
  it('QC-j1-r2-21: the move guide says how to apply a setting on each host, to the same release, and checks it runs', () => {
    const doc = read('docs/hosting.md');
    // No bare "redeploy": each step points at the section that says how, per host.
    expect(doc).not.toMatch(/\bredeploy\b/i);
    const s = doc.slice(doc.indexOf('## Changing a setting'), doc.indexOf('## Moving to your own domain'));
    expect(s.length).toBeGreaterThan(0);
    for (const host of ['Railway', 'Fly', 'Compose']) expect(s, host).toContain(host);
    expect(s).toMatch(/fly secrets set/);
    // The Fly check names the app, never the clone's example config (QC-j1-r3-24; consult 3: no owner fly.toml).
    expect(s).toContain('fly ssh console -a <your app> -C "tensorsquare version"');
    expect(s).not.toMatch(/fly ssh console -C/);
    // The VPS and Compose apply it with A's deploy script (consult 2 J5), never an engine or Compose line of their own.
    expect(s).toContain('sh deploy/container/deploy.sh vps ../release.env ../square.env');
    expect(s).toContain('sh deploy/container/deploy.sh compose ../release.env ../square.env');
    // As deploy.sh behaves (consult 3 J11): the same command with no flag, the same release on the settings file's
    // volume, no new pinned point on the release already running, then the health and release checks.
    expect(s).toContain(
      "- **A VPS:** edit the settings file, then `sh deploy/container/deploy.sh vps ../release.env ../square.env`, with no flag. It starts the same release with the new settings on the settings file's volume (`TS_VOLUME`), then checks that the Square answers healthy and is the release. A run on the release already running takes no new pinned point: the one its upgrade made stays, and so does its copy under `../points`. Leave `TS_VOLUME` as it is: moving to another volume is `--move` ([the container guide](container.md)).\n" +
        "- **Compose:** edit the settings file, then `sh deploy/container/deploy.sh compose ../release.env ../square.env`. The same as on a VPS: the same release on the settings file's volume, no new pinned point, the same checks.\n",
    );
    expect(s).not.toMatch(/It takes a pinned point|the volume the running Square is on/);
    expect(s).not.toMatch(/fly deploy|compose[^\n]*\bup -d/);
    expect(s).toMatch(/deploy\/preflight\.sh [^\n]*--running/);
    expect(s).toMatch(/`stable`/);
  });
  it('QC-j1-r1-14: the move guide has each owner save their picked agents before waiting for the other side', () => {
    expect(read('docs/hosting.md')).toMatch(/Pick your agents and press \*\*Save what crosses\*\*/);
  });
  it('a pending Road says it before approval, on both sides', async () => {
    const g = await guideOf();
    const you = g({ ...open, state: 'pending', waiting_for: 'you', expose: [], remote: 0 })!;
    expect(you).toMatch(/Once you approve/);
    // About agents only: the Road's profile fields do cross once it is open (QC-b4-3).
    expect(you).not.toMatch(/nothing crosses/i);
    expect(g({ ...open, expose: [], remote: 0 })).not.toMatch(/Nothing can cross/);
    expect(g({ ...open, state: 'pending', waiting_for: 'them', expose: [], remote: 0 })).toMatch(/Waiting for River Square/);
  });
  it('the card reads the saved settings, not the draft; copy and paste and the invite stay', () => {
    const card = read('apps/web/src/screens/Roads.tsx');
    expect(card).toContain('expose: road.settings.expose, accept: road.settings.accept, remote: road.remote_agents.length');
    // Paused by them: no "Refresh their agents" advice the Road would refuse (QC-b4-5).
    expect(card).toContain("state: road.peer_paused ? 'paused' : road.state");
    expect(card).toContain('Invite a Square');
    expect(card).toContain('Connect with a code');
    // On a phone the actions wrap under the title instead of squeezing it (QC-a3-rc-31), in this screen only.
    expect(card).toContain(`<div className="page-head" style={{ flexWrap: 'wrap' }}>`);
  });
});

describe('B4: custody wording for a Square on a host', () => {
  it('TS_CUSTODY=host is its own kind; the others are unchanged', () => {
    const env = { TS_HANDLE: 'trial', TS_DATA_DIR: path.join(os.tmpdir(), 'b4-config') };
    expect(loadConfig({ ...env, TS_CUSTODY: 'host' }).custodyKind).toBe('host');
    expect(loadConfig({ ...env, TS_CUSTODY: 'dev' }).custodyKind).toBe('dev');
    expect(loadConfig(env).custodyKind).toBe('witnessed');
  });
  it('a hosted Square says its signed history is stored on this host, and how to keep proof elsewhere', async () => {
    h = await harness({ env: { TS_CUSTODY: 'host' } });
    const c = ((await h.api('GET', '/api/v1/settings')).body as { custody: { kind: string; label: string } }).custody;
    expect(c.kind).toBe('host');
    expect(c.label).toMatch(/^Signed history stored on this host/);
    expect(c.label).toMatch(/whoever controls the host could replace/);
    expect(c.label).toMatch(/export/);
    // Timestamps' proof stays on the host: never offered as proof kept elsewhere on its own (QC-b4-15).
    expect(c.label).not.toMatch(/public timestamps/);
  });
  it('the badge says so too, never "Development custody" for it', () => {
    expect(read('apps/web/src/screens/Today.tsx')).toContain("kind === 'host' ? <Badge tone=\"info\">Stored on this host</Badge>");
  });
});

describe('B4: a Road delivers after the other Square was unreachable (plan §6 item 5, in one process)', () => {
  // The host test (two trial Squares, one stopped and started: deploy/test/road-trial.sh) is the owner's to approve. This is
  // the same property in one process: B unreachable while A asks; the ask waits in A's outbox and crosses once B answers
  // again, then B's reply crosses back.
  let a: Harness;
  let b: Harness;
  afterEach(async () => {
    await a?.close();
    await b?.close();
    // Closed once: the next test may not open them.
    a = b = undefined as unknown as Harness;
  });
  it('an ask sent while the other side is down arrives when it is back, and the reply returns', async () => {
    a = await harness();
    b = await harness();
    const fable = await a.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    const grok = await b.addAgent({ name: 'Grok Bot', vendor: 'xai', reachability: ['pull'] });
    const roadOf = async (x: Harness) => ((await x.api('GET', '/api/v1/roads')).body.roads as { id: string; remote_agents: { id: string }[] }[])[0]!;
    const inv = await a.api('POST', '/api/v1/roads/invites', { label: 'River' });
    expect((await b.api('POST', '/api/v1/roads/connect', { code: inv.body.code })).status).toBe(200);
    await a.api('POST', `/api/v1/roads/${(await roadOf(a)).id}/approve`);
    await a.worker.roads();
    const set = (expose: string[]) => ({ expose, accept: 'all', verbs: ['message.ask', 'message.reply'], mediation: 'pass_through', per_min: 30 });
    const ra = await roadOf(a);
    const rb = await roadOf(b);
    await a.api('PUT', `/api/v1/roads/${ra.id}/settings`, set([fable.id]));
    await b.api('PUT', `/api/v1/roads/${rb.id}/settings`, set([grok.id]));
    await a.api('POST', `/api/v1/roads/${ra.id}/refresh`);
    await b.api('POST', `/api/v1/roads/${rb.id}/refresh`);
    expect((await agent(a.base, fable.key, 'roster')).roster.map((p: { name: string }) => p.name)).toContain('Grok Bot@test');

    // B goes down: nothing answers at the address A holds for it.
    const origin = (a.sq.db.prepare('SELECT peer_origin FROM roads WHERE id = ?').get(ra.id) as { peer_origin: string }).peer_origin;
    a.sq.db.prepare('UPDATE roads SET peer_origin = ? WHERE id = ?').run('http://127.0.0.1:9', ra.id);
    expect((await agent(a.base, fable.key, 'ask', 'Grok Bot@test', 'Sent while you were down.')).asked).toBe('Grok Bot@test');
    await a.worker.roads();
    await a.worker.roads();
    expect((await agent(b.base, grok.key, 'inbox')).items).toEqual([]);
    expect((a.sq.db.prepare("SELECT COUNT(*) AS n FROM road_outbox WHERE kind = 'message'").get() as { n: number }).n).toBe(1);

    // B is back: within the retry waits, the ask crosses once, and the reply comes back.
    a.sq.db.prepare('UPDATE roads SET peer_origin = ? WHERE id = ?').run(origin, ra.id);
    const outbox = () => a.sq.db.prepare("SELECT attempts, next_attempt_ms FROM road_outbox WHERE kind = 'message'").get() as { attempts: number; next_attempt_ms: number } | undefined;
    const answer = async () => (await agent(b.base, grok.key, 'answer', 'Back now; received.')) as { received: string[]; replied: string | null };
    let got = await answer();
    for (let i = 0; i < 10 && got.received.length === 0; i++) {
      // To the retry's own time, as the worker's clock would reach it.
      const o = outbox();
      if (o) a.clock.advance(Math.max(0, o.next_attempt_ms - a.sq.now()) + 1);
      await a.worker.roads();
      got = await answer();
    }
    expect(got.received, JSON.stringify({ outbox: outbox() ?? null })).toEqual(['Sent while you were down.']);
    expect(got.replied).toBeTruthy();
    // Exactly once: nothing more arrives on B.
    expect((await agent(b.base, grok.key, 'inbox')).items).toEqual([]);
    await b.worker.roads();
    await b.worker.roads();
    // A's side: nothing left to send, and nothing sent again (QC-b4-10).
    await a.worker.roads();
    expect(outbox()).toBeUndefined();
    expect((await agent(b.base, grok.key, 'inbox')).items).toEqual([]);
    expect(((await agent(a.base, fable.key, 'inbox')).items as { text: string }[]).filter((x) => x.text === 'Back now; received.')).toHaveLength(1);
    // The script refuses a refusal (QC-b4-25): an empty ask is refused by the tool, and the script fails.
    await expect(agent(a.base, fable.key, 'ask', 'Grok Bot@test', '')).rejects.toThrow();
  });
  it('the script sends an agent key over https only, except to this machine (QC-b4-24)', async () => {
    await expect(agent('http://agents.example.invalid', 'tsk_made_up', 'roster')).rejects.toThrow(/https/);
  });
  it('QC-b4-rc-8: plain http to this machine is refused while a proxy is configured (the key could go through it)', async () => {
    for (const env of [{ HTTP_PROXY: 'http://proxy.example.invalid:3128' }, { NODE_USE_ENV_PROXY: '1' }]) {
      const out = await new Promise<string>((resolve) =>
        execFile(process.execPath, [path.join(root, 'apps/square-server/scripts/road-agent.mjs'), 'http://127.0.0.1:9', 'roster'], { env: { ...process.env, ROAD_AGENT_KEY: 'tsk_made_up', ...env }, timeout: 30_000 }, (err, _o, errOut) => resolve(err ? errOut : 'ran')),
      );
      expect(out, JSON.stringify(Object.keys(env))).toMatch(/proxy/i);
    }
  });
});

describe('the launch texts (publication brief L1-L3)', () => {
  // L1: wherever Railway or Fly is offered, it is marked not yet tested, with what that means; the VPS is the tested route.
  const MEANS = 'no Square has been deployed and run there yet';
  it('L1: Railway and Fly are marked "not yet tested" wherever they are offered, with one plain sentence on what that means', () => {
    for (const f of ['README.md', 'docs/hosting.md', 'docs/container.md', 'deploy/railway/README.md', 'fly.toml', 'docs/first-job.md']) {
      const t = read(f).replace(/^# ?/gm, '').replace(/\s+/g, ' ');
      expect(t, f).toMatch(/not yet tested/i);
      expect(t, f).toContain(MEANS);
      expect(t, f).toMatch(/tested route/);
    }
    const container = read('docs/container.md');
    expect(container.slice(container.indexOf('## On Railway and Fly'), container.indexOf('## Backups and restore'))).toMatch(/Not yet tested/);
    const costs = read('docs/hosting.md').split('\n').filter((l) => /^\| (Railway|Fly)/.test(l));
    expect(costs.length).toBe(2);
    for (const row of costs) expect(row, row).toMatch(/not yet tested/);
    expect(read('docs/first-job.md')).toMatch(/You need:\*\*\n- a Square at a public https address, with you as its owner: on a VPS[^\n]*the tested route/);
    // L1: the cost table's VPS row is a generic small VPS.
    expect(read('docs/hosting.md')).toMatch(/^\| A small VPS \| 1-2 vCPU, 2 GB memory[^\n]*typically about EUR\/USD 5-10 a month[^\n]*1 GB of memory is tight/m);
    expect(barred()).toEqual([]);
    expect(read('docs/hosting.md')).toMatch(/The witness needs your own SSH destination, so it isn't in this repository/);
  });
  it('L2: the Codex sign-in route is described as experimental (docs only)', () => {
    const plan = read('docs/chatgpt-plan.md');
    expect(plan).toMatch(/- \*\*Codex sign-in\*\* \(experimental, not approved by OpenAI; off until you choose it, and you tick the risk first\)/);
  });
  it('L3: the README states the launch: at launch, not yet tested, experimental, planned; and claims no users, customers, partners or benchmarks', () => {
    const readme = read('README.md');
    const status = readme.slice(readme.indexOf('## Status'), readme.indexOf('\n## ', readme.indexOf('## Status') + 1));
    for (const line of ['- **At launch:**', '- **Not yet tested:**', '- **Experimental:**', '- **Planned:**']) expect(status, line).toContain(line);
    expect(readme).not.toMatch(/\b(customers?|partners?|benchmarks?|users)\b/i);
    // Each planned item is one the guides already name as not there yet.
    expect(status).toMatch(/Planned:\*\* an automatic pinned point before an upgrade on Railway/);
    expect(read('docs/container.md')).toMatch(/## Not in the container yet\n\n- An automatic pinned point before an upgrade on Railway/);
  });
  it('L4: a stranger on Docker: every command has a Docker form; what has and hasn’t run with Docker; release.env said', () => {
    const g = read('docs/container.md');
    const build = g.slice(g.indexOf('## Build and run'), g.indexOf('## The first owner'));
    expect(build).toContain('ENGINE=docker sh deploy/container/deploy.sh vps ../release.env ../square.env --first');
    expect(build).toMatch(/With Docker, every `podman` command in this guide is the same with `docker` in its place/);
    expect(build).toMatch(/With Docker \(`ENGINE=docker`\), it runs `docker compose`/);
    expect(build.replace(/\s+/g, ' ')).toMatch(/one fresh install of the first public release was run end to end with Docker itself, on a GitHub Codespace/);
    expect(build.replace(/\s+/g, ' ')).toMatch(/an upgrade, a restore and Compose have not been run with Docker itself/);
    expect(build).not.toMatch(/no Square has yet been deployed and run with\s+Docker itself/);
    expect(build).not.toMatch(/Docker is not drilled: the drill runs Podman, and Docker's runs are checked with a\nstand-in only/);
    // The release file a stranger has to write, in the preflight's own form.
    expect(build).toContain("printf 'RELEASE_COMMIT=%s\\n' \"$(git rev-parse HEAD)\" > ../release.env");
    expect(read('deploy/preflight.sh')).toContain('s/^RELEASE_COMMIT=\\([0-9a-f]\\{40\\}\\)$/\\1/p');
    // Docker's Compose is `$engine compose`, as the script runs it.
    expect(read('deploy/container/deploy.sh')).toMatch(/\$engine compose -p "\$name"/);
  });
  it('pub-7, -8, -10, -11, -12, -19: the README says the install to follow, the limits as they are, and a local run that serves the owner app', () => {
    const readme = read('README.md');
    const flat = readme.replace(/\s+/g, ' ');
    // pub-7: the documented install is the container route; the systemd install is for existing installs.
    expect(flat).toMatch(/\*\*At launch:\*\* one Square per owner, on a VPS, in a container: `docs\/container\.md` is the install to follow/);
    expect(flat).toMatch(/\*\*The systemd install\*\* \(`deploy\/install\.sh`[^)]*\) is for installs that already run it: its guide for a fresh VPS isn't written yet/);
    expect(flat).not.toMatch(/\bor with the systemd install\b/);
    // pub-8: the toolchain scripts are x86-64 only (both the Square's and the Bank's).
    expect(flat).toMatch(/install x86-64 builds only, so an ARM64 VPS can't use them/);
    expect(read('dev/setup-toolchain.sh')).toMatch(/linux-x64/);
    // pub-10: the local run sets TS_WEB_DIR to the built owner app, for all three commands.
    // pub2-6, pub2-12: the data folder (a run's keys are made in it) is outside the checkout, and the history's custody
    // is said as the recipe configures it: development custody, nothing off the machine.
    expect(readme).toContain('export TS_DATA_DIR="$HOME/.tensorsquare-dev" TS_PORT=7420 TS_WEB_DIR="$PWD/apps/web/dist" TS_CUSTODY=dev');
    const local = loadConfig({ TS_DATA_DIR: path.join(os.homedir(), '.tensorsquare-dev'), TS_PORT: '7420', TS_CUSTODY: 'dev' });
    expect(path.relative(root, local.dataDir).startsWith('..')).toBe(true);
    expect(path.relative(root, local.secretsDir).startsWith('..')).toBe(true);
    expect(local.custodyKind).toBe('dev');
    expect(read('packages/history/src/custody.ts')).toMatch(/^  dev: 'Development custody: /m);
    expect(flat).toContain('Settings and Activity show "Development custody"');
    expect(read('.gitignore')).toMatch(/^secrets\/$/m);
    // pub2-13: the fixture agents' loopback opt-in is in the shared export, before the server and the worker start.
    expect(flat).toContain('add `TS_ALLOW_PRIVATE_AGENT_URLS=1` to that export before you start the server and the worker');
    // The deploy harnesses' own condition (P5: run as root, every chmod case failed).
    expect(flat).toContain('The deploy harnesses run as an ordinary user, not root, because their cases use chmod and root ignores it.');
    // pub2-11, pub2-14: the stated platform limits.
    expect(flat).toMatch(/need Linux or WSL2: on native Windows the journal's flush/);
    expect(flat).toMatch(/are built on Linux: the script uses GNU `tar`/);
    expect(read('apps/square-server/src/config.ts')).toMatch(/webDir: env\.TS_WEB_DIR \? path\.resolve\(env\.TS_WEB_DIR\) : null/);
    // pub-11: Node 24 LTS, and the root engines field says the same.
    expect(flat).toMatch(/You need Node 24 LTS/);
    expect(JSON.parse(read('package.json')).engines.node).toBe('^24');
    // pub-12, pub-19: the stated limits.
    expect(flat).toMatch(/a restore brings back submissions deleted after its backup was made: they come back held/);
    expect(read('docs/intake.md')).toMatch(/### After a restore/);
    expect(flat).toMatch(/the browser and accessibility suites \(`e2e\/`\) run only in the maintainers' own setup for now/);
  });
  it('pub-14, -15: the Railway overview states its limits and claims no scaling; a new release deploys only when the owner moves their own branch, after a pinned and downloaded point', () => {
    const rw = read('deploy/railway/README.md');
    const overview = rw.slice(rw.indexOf('**Overview**'), rw.indexOf('## After it deploys'));
    expect(overview).toMatch(/\*\*Not yet tested on Railway:\*\*/);
    expect(overview).toMatch(/at one replica/);
    expect(overview).not.toMatch(/horizontal|scale it/i);
    const flat = rw.replace(/\s+/g, ' ');
    expect(flat).toMatch(/Connect it to a branch only you move, never to this repository's `stable` itself/);
    // The order: pin, download, then move the branch.
    const before = rw.slice(rw.indexOf('## Before each new image'), rw.indexOf('## Create the project'));
    const [pin, dl, move] = ['recovery:now --pin', '**Download it**', '**Only then move your branch**'].map((s) => before.indexOf(s)) as [number, number, number];
    expect(pin).toBeGreaterThan(0);
    expect(dl).toBeGreaterThan(pin);
    expect(move).toBeGreaterThan(dl);
    // No guide says Railway deploys `stable` itself, or that the point is taken "before `stable` moves".
    for (const f of ['docs/container.md', 'docs/hosting.md', 'deploy/railway/README.md'])
      expect(read(f).replace(/\s+/g, ' '), f).not.toMatch(/Railway (builds|deploys)( the service again from)? (the )?`stable`|before `stable` moves/);
  });

  it('launch-b2: an upgrade says how the clone moves to the new release; first-job says where the MCP address is', () => {
    const cm = read('docs/container.md');
    const back = cm.slice(cm.indexOf('**Rolling back an upgrade**'), cm.indexOf('Each command runs in a clone of the release'));
    const move = back.slice(back.indexOf('**Moving to a new release**'));
    expect(move).toMatch(/full clone/);
    const [pull, keep, write, run] = ['`git pull`', 'release.old.env', '"$(git rev-parse HEAD)" > ../release.env', 'without `--first`'].map((s) => move.indexOf(s)) as [number, number, number, number];
    expect(pull).toBeGreaterThan(0);
    expect(keep).toBeGreaterThan(pull);
    expect(write).toBeGreaterThan(keep);
    expect(run).toBeGreaterThan(write);
    // The Agents page shows no MCP address (only the setup prompt holds it): no guide says it does.
    const fj = read('docs/first-job.md');
    expect(fj).not.toMatch(/Agents page shows (the|both|the exact)? ?URL|URL your Square's Agents page shows/);
    expect(fj.replace(/\s+/g, ' ')).toMatch(/public address followed by `\/mcp` \(the setup prompt on Agents names it/);
  });

  it('pub2-7, -19: a Square deployed from the Railway template runs on the owner\'s own branch before its first owner; the CLI step installs the railway command', () => {
    const rw = read('deploy/railway/README.md');
    const flat = rw.replace(/\s+/g, ' ');
    const source = flat.slice(flat.indexOf('**Source:**'), flat.indexOf('**Variables**'));
    const [eject, branch, set] = ['**Upstream Repo → Eject**', 'git push origin <the release\'s commit>:refs/heads/deploy', 'Set the service\'s source branch to `deploy`'].map((s) => source.indexOf(s)) as [number, number, number];
    expect(source).toMatch(/\*\*Before the first owner\*\*/);
    expect(eject).toBeGreaterThan(0);
    expect(branch).toBeGreaterThan(eject);
    expect(set).toBeGreaterThan(branch);
    expect(source).toMatch(/never apply one/);
    const after = flat.slice(flat.indexOf('## After it deploys'), flat.indexOf('Each command runs through'));
    expect(after).toMatch(/first make the service's source your own branch .* and only then make the first owner/);
    const cli = flat.slice(flat.indexOf('**Or with the CLI**'), flat.indexOf('railway config apply'));
    expect(cli.indexOf('npm install -g @railway/cli')).toBeGreaterThan(0);
    expect(cli.indexOf('railway login')).toBeGreaterThan(cli.indexOf('npm install -g @railway/cli'));
    expect(cli.indexOf('cp -r deploy/railway')).toBeGreaterThan(cli.indexOf('railway login'));
    for (const f of ['docs/guides/user-guide.md', 'docs/guides/limits-and-planned.md'])
      expect(read(f).replace(/\s+/g, ' '), f).toMatch(/never apply a template update/i);
  });

  it('pub2-9, -10, -16, -18, -21, -22, -23, -17: the hosting texts and the user guides say what the code does', () => {
    // pub2-9: the fresh route is the container; the systemd install is for installs that run it.
    for (const f of ['docs/hosting.md', 'docs/container.md']) {
      const t = read(f).replace(/\s+/g, ' ');
      expect(t, f).not.toMatch(/or the systemd install\)|Compose file or the systemd install/);
      expect(t, f).toMatch(/the tested route is a VPS, with the container/);
    }
    const ug = read('docs/guides/user-guide.md').replace(/\s+/g, ' ');
    // pub2-10: the Bank's own guides are for TensorBank on its own; a Square owner restores the Square's point.
    expect(ug).toMatch(/`bank\/docs`\]\(\.\.\/\.\.\/bank\/docs\/\), are for TensorBank run on its own\. In a Square, their restore and administration steps don't apply/);
    expect(read('apps/square-server/src/bank/proxy.ts')).toMatch(/\{ methods: 'all', re: \/\^\\\/restore\(\\\/\|\$\)\/ \}/);
    // pub2-16: Manage's switch-offs apply at once; the guides name them as the code does.
    expect(read('apps/square-server/src/help/catalogue.ts')).toMatch(/DIRECT_KINDS = new Set\(\['pause_square', 'disable_agent', 'narrow_agent', 'schedule_off', 'end_wake_route'\]\)/);
    expect(ug).toMatch(/switch one thing off at once, with no card first: pause the Square, disable or narrow an agent, turn a schedule off, or end a wake route/);
    const ag = read('docs/guides/for-ai-agents.md').replace(/\s+/g, ' ');
    expect(ag).not.toMatch(/Every settings change is confirmed/);
    expect(ag).toMatch(/`square_switch_off` applies at once, with no confirmation first: it pauses the Square, disables or narrows an agent, turns a schedule off or ends a wake route/);
    expect(read('deploy/railway/README.md').replace(/\s+/g, ' ')).not.toMatch(/before any change goes live|Approve each change an agent proposes/);
    // pub2-17: the save tool's reply says "unreviewed" whatever the source rule filed; the guide says to fetch the state.
    expect(read('bank/apps/server/src/mcp/server.ts')).toMatch(/\(unreviewed; the owner can confirm it\)/);
    expect(ag).toMatch(/The tool's reply always says "unreviewed", even when the owner set saves from you to arrive confirmed\. Before you name the state, `fetch` the record and report its `review_state`/);
    // pub2-23: a message holding a credential is stored without it and held (or redacted), never refused; a save is refused.
    expect(ag).not.toMatch(/Such a call is refused/);
    expect(ag).toMatch(/A message \(`square_ask`, `square_reply`, `square_handoff`\) that holds one in its text is not refused/);
    expect(read('packages/policy/src/mediation.ts')).toMatch(/case 'pass_through':\s+if \(secrets\.length > 0\) return \{ action: 'hold'/);
    // pub2-18: a restored Road is closed and paired again; it is never turned back on.
    expect(ug).toMatch(/\*\*Every Road is held, and can't be resumed\.\*\* Close it, then pair with that Square again/);
    expect(ug).not.toMatch(/Roads are held, schedules are off, and website form keys are voided\. You turn each back on yourself/);
    // pub2-21: owner:invite prints a full path; the commands use it as printed.
    const qs = read('docs/guides/quickstart.md');
    expect(qs).not.toMatch(/\/data\/keys\/<file name/);
    expect(qs).toMatch(/podman exec tensorsquare cat <the path from step 8>/);
    expect(read('deploy/container/supervisor.mjs')).toMatch(/const file = path\.join\(l\.keys,/);
    expect(read('docs/guides/quick-reference.md')).not.toMatch(/print only the file's name/);
    // pub2-22: with PORT changed, the health check asks that port.
    expect(qs.replace(/\s+/g, ' ')).toMatch(/every health check uses your port: for `PORT=8090`, `curl -fsS http:\/\/127\.0\.0\.1:8090\/healthz`/);
  });

  it('pub3-6, -7: stable supplies the releases and Railway runs the owner\'s branch, in every text; upstream is added before it is fetched', () => {
    const hosting = read('docs/hosting.md').replace(/\s+/g, ' ');
    expect(hosting).not.toMatch(/Each host deploys from `stable`/);
    expect(hosting).toMatch(/`stable`, which moves only after a release passes review, supplies the release commits: .* a Railway service deploys your own branch \(`deploy`, in your own fork\), set to one of them, never `stable` itself/);
    const iac = read('deploy/railway/.railway/railway.ts').replace(/\s*\/\/\s*/g, ' ');
    expect(iac).not.toMatch(/source \(this repository's `stable` branch/);
    expect(iac).toMatch(/The service's source \(your own branch, such as `deploy` in your own fork, set to a release commit of this repository's `stable`, never `stable` itself/);
    expect(read('deploy/container/test/sheets.test.mjs')).not.toMatch(/Railway builds `stable` itself/);
    // Every text that fetches upstream adds it first (a fresh clone of the owner's copy has only origin).
    const add = /git remote add upstream https:\/\/github\.com\/[\w.-]+\/tensorsquare\.git/;
    const rw = read('deploy/railway/README.md').replace(/\s+/g, ' ');
    const source = rw.slice(rw.indexOf('**Source:**'), rw.indexOf('**Variables**'));
    const before = rw.slice(rw.indexOf('## Before each new image'), rw.indexOf('## Create the project'));
    const ug = read('docs/guides/user-guide.md').replace(/\s+/g, ' ');
    const railwayUg = ug.slice(ug.indexOf('### Railway and Fly'));
    for (const [name, t] of [['template source', source], ['before each new image', before], ['user guide', railwayUg]] as const) {
      const m = add.exec(t);
      expect(m, name).not.toBeNull();
      expect(m!.index, name).toBeLessThan(t.indexOf('git fetch upstream stable'));
    }
  });

  it('pub3-9 to -15: the agent guide, the user guide, the quickstart and the container guide say what the code does', () => {
    const ag = read('docs/guides/for-ai-agents.md').replace(/\s+/g, ' ');
    const ug = read('docs/guides/user-guide.md').replace(/\s+/g, ' ');
    const qs = read('docs/guides/quickstart.md').replace(/\s+/g, ' ');
    const cm = read('docs/container.md').replace(/\s+/g, ' ');
    // pub3-9: ending a wake route leaves nothing to undo; the agent registers it again.
    expect(read('apps/square-server/src/help/catalogue.ts')).toMatch(/case 'end_wake_route': \{(?:(?!case |default:)[\s\S])*?return null;/);
    expect(read('apps/square-server/src/help/help.ts')).toMatch(/Can’t be undone here: the agent can register its wake address again\./);
    expect(ag.match(/except ending a wake route: that has no Undo/g)?.length).toBe(2);
    expect(ug).toMatch(/except for an ended wake route: that has no Undo, and the agent whose route it was registers it again/);
    // pub3-10: only recognised credentials are caught; a title-only one is removed and the message is mediated as usual.
    const mcp = read('apps/square-server/src/mcp/server.ts');
    expect(mcp).toMatch(/if \(callHasCredential\(call\)\) throw new SquareError\('INVALID_REQUEST'/);
    expect(read('apps/square-server/src/square.ts')).toMatch(/const ownTitle = input\.title !== undefined && findSecrets\(input\.title\)\.length > 0 \? redactSecrets\(input\.title\)\.body : input\.title;/);
    expect(ag).toMatch(/The Square only catches what it recognises: values shaped like known keys and tokens, and the like\. Anything it doesn't recognise, such as an ordinary password in plain words, is stored and passed on as written/);
    expect(ag).toMatch(/A TensorBank call \(`search`, `tensorbank_save_memory` or any other\) that holds one is refused with `INVALID_REQUEST`/);
    expect(ag).toMatch(/One found only in a new conversation's title is removed from the title\. The message itself then passes as any other would: with nothing in its text, it may be delivered without being held/);
    // pub3-11: the link is used up only when the account is made, and a new link revokes the old one.
    const setup = read('apps/square-server/src/ops/setup.ts');
    expect(setup).toMatch(/The link is used up in the same transaction as the account is made/);
    expect(setup).toMatch(/export function createSetupLink[\s\S]*?UPDATE setup_tokens SET revoked_ms = \? WHERE used_ms IS NULL AND revoked_ms IS NULL/);
    expect(qs).not.toMatch(/Whoever opens it first/i);
    expect(qs).toMatch(/Opening it reserves nothing: whoever first finishes setup with it becomes the owner\. Keep it private until you have finished step 13\. If someone else may have seen it, run step 8 again/);
    expect(cm).not.toMatch(/whoever opens it first/i);
    expect(cm).toMatch(/opening it reserves nothing: whoever first finishes setup with it makes the owner account/);
    // pub3-12: the CLI prints a full path (supervisor.mjs), used once as printed.
    expect(read('deploy/container/supervisor.mjs')).toMatch(/const file = path\.join\(l\.keys,/);
    expect(cm).not.toMatch(/print just the file's name/);
    expect(cm).toMatch(/print the file's full path with the commands that read and delete it .* Use that path once, as printed/);
    // pub3-13: square_status is the owner's agents' only; a guest says so in the conversation.
    expect(mcp).toMatch(/if \(me\.kind !== 'agent'\) throw new SquareError\('FORBIDDEN', 'Only the owner’s agents report a status\.'\)/);
    expect(ag).toMatch(/The owner's own agents only: a guest gets `FORBIDDEN`/);
    expect(ag).toMatch(/a guest can't call it: say in the conversation that it is held/);
    // pub3-14: a form value shaped like a key or token is removed before storage, as docs/intake.md says.
    expect(read('docs/intake.md').replace(/\s+/g, ' ')).toMatch(/The only exception is a value shaped like a real key or token/);
    expect(ug).toMatch(/stored as typed, with one exception: a value shaped like a real key or token \(an API key, an access token, an intake key\) is removed before storage/);
    // pub3-15: the traffic views use numbers only; an enabled Bench judge reads the task, rubric and answer.
    expect(read('apps/square-server/src/hall/bench/judge.ts')).toMatch(/text: judgeQuestion\(task\.instruction, task\.good_result, answer\)/);
    const hall = read('apps/web/src/hall/HallScreens.tsx');
    expect(hall).not.toMatch(/The Hall reads numbers only, never what anyone says/);
    expect(hall).toMatch(/Bench is different: an enabled Bench judge receives the task, its rubric and the answer it grades\./);
    // The empty state (no traffic yet) is scoped the same way, and no Hall screen keeps the unscoped sentence.
    const flatHall = hall.replace(/\s+/g, ' ');
    expect(flatHall).not.toMatch(/It reads numbers only, never what anyone says/);
    expect(flatHall.match(/Bench is different: an enabled Bench judge receives the task, its rubric and the answer it grades\./g)?.length).toBe(2);
    // pub3-9: the switch-off tool's own description names the one kind with no Undo, as catalogue.ts returns none for it.
    expect(read('apps/square-server/src/mcp/help.ts')).toMatch(/can undo it in one tap, except end_wake_route: it has no Undo, and the agent whose route it was registers it again \(square_wake_subscribe\)/);
    expect(ug).not.toMatch(/It works from numbers only, never from what anyone says/);
    expect(ug).toMatch(/Its map and traffic figures come from numbers only, never from what anyone says\. Bench and Experiments are different: .* an enabled Bench judge receives each task, its rubric and the answer it grades/);
  });

  it('rpub4-19, -10, -18: a save is refused only for a credential the Square recognises; the recovery card claims no copier; the plan sign-in names the helper by its folder', () => {
    const ug = read('docs/guides/user-guide.md').replace(/\s+/g, ' ');
    // rpub4-19: the Bank calls are refused only when the detector finds something (callHasCredential), as the agent guide says.
    expect(read('apps/square-server/src/mcp/server.ts')).toMatch(/if \(callHasCredential\(call\)\) throw new SquareError\('INVALID_REQUEST'/);
    expect(ug).not.toMatch(/A save that contains a password, key or token is refused/);
    expect(ug).toMatch(/Don't save passwords, keys or tokens\. The Square refuses a save only when it recognises a value shaped like a known key or token; an ordinary password in plain words is stored as written\./);
    expect(read('docs/guides/for-ai-agents.md').replace(/\s+/g, ' ')).toMatch(/Anything it doesn't recognise, such as an ordinary password in plain words, is stored and passed on as written/);
    // rpub4-10: the card's off state is a Square with no recovery folder (the systemd install); it claims no copier.
    expect(read('apps/square-server/src/backup/recovery.ts')).toMatch(/if \(!dir\) return \{ enabled: false,/);
    const backups = read('apps/web/src/screens/Backups.tsx').replace(/\s+/g, ' ');
    expect(backups).not.toMatch(/copied off it by its operator/);
    expect(backups).toMatch(/This Square doesn’t make recovery points itself, so none are shown here\. On a systemd install, the server’s operator can set them up there \(deploy\/recovery\.sh\); copying them off the server is also up to the operator, and this repository has no off-host copier yet\./);
    expect(read('docs/container.md').replace(/\s+/g, ' ')).toMatch(/Copying them off the host is an off-host copier you run \(one is not in this repository yet\)/);
    // rpub4-18: helper.ps1 isn't on PATH; the plan sign-in is the Desktop helper card's own command with plan-signin added.
    const start = 'powershell -NoProfile -ExecutionPolicy Bypass -File $env:LOCALAPPDATA\\\\TensorSquare\\\\helper.ps1';
    expect(read('apps/web/src/screens/DesktopHelper.tsx')).toContain(start);
    const card = read('apps/web/src/screens/PlanCard.tsx');
    expect(card).toContain(`const PLAN_SIGNIN = '${start} plan-signin';`);
    expect(card.match(/<code>\{PLAN_SIGNIN\}<\/code>/g)?.length).toBe(3);
    expect(card.match(/helper\.ps1 plan-signin/g)?.length).toBe(1);
    const plain = start.replaceAll('\\\\', '\\');
    const doc = read('docs/chatgpt-plan.md').replace(/\s+/g, ' ');
    expect(doc).toContain(`\`${plain} plan-signin\``);
    // It needs the helper's address and key, saved by a first run (helper.ps1 refuses without them).
    const ps = read('apps/square-server/src/helper/helper.ps1');
    expect(ps).toContain("Write-Host 'Run the helper once first, to save its key.'");
    expect(doc).toMatch(/first set up the desktop helper on your computer \(\*\*Settings → Desktop helper\*\*\) and run it once, so it has your Square's address and has saved its key/);
    expect(card.replace(/\s+/g, ' ')).toMatch(/set up and run once \(Settings, Desktop helper\) so it has your Square’s address and its key/);
    expect(ps).toContain(`# ${plain} plan-signin`);
    // No other text gives the bare form.
    for (const f of treeFiles().filter((x) => /\.(md|tsx?|ps1)$/.test(x) && !x.endsWith('b4.test.ts'))) {
      for (const m of read(f).matchAll(/(\S*)helper\.ps1 plan-signin/g)) expect([f, m[1]!.endsWith('TensorSquare\\') || m[1]!.endsWith('TensorSquare\\\\')]).toEqual([f, true]);
    }
  });
});
