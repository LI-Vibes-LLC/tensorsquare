// Throwaway TensorSquare instance for screenshots: a temporary data directory with fixture agents only, on
// 127.0.0.1:7499 (DEMO_PORT; it also uses the two ports below it), with a demo session injected so pages render
// without signing in. Never point it at real data.
//   node dev/demo.mjs                (after building; from any folder)
//   DEMO_LOGIN=1 node dev/demo.mjs   (no injected session: shows the sign-in screen)
//   DEMO_TTL_SEC=300                 (exits after that long; default 300)
import express from '../apps/square-server/node_modules/express/index.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../apps/square-server/dist/app.js';
import { createOwner, ownerGeneration } from '../apps/square-server/dist/auth/owner.js';
import { createSession, SESSION_COOKIE } from '../apps/square-server/dist/auth/sessions.js';
import { newTotpSecret } from '../apps/square-server/dist/auth/totp.js';
import { openSquare } from '../apps/square-server/dist/boot.js';
import { loadConfig } from '../apps/square-server/dist/config.js';
import { ensureFixtureAgents, startFableFixture, startGrokFixture } from '../apps/square-server/dist/fixtures.js';
import { freshProof, getPrincipal } from '../apps/square-server/dist/principals.js';
import { Worker } from '../apps/square-server/dist/worker.js';
// The demo's owner stands in for one freshly signed in (a passkey tap): the owner's proof that credential writes ask
// for (src/principals.ts OwnerProof) passes.
const DEMO_PROOF = freshProof(() => undefined);

// The Square's data, keys and custody all go in one new temporary folder, removed when it stops. Its settings are only
// these: nothing is taken from the environment (another Square's custody, timestamps or Bank addresses included), and a
// systemd credential folder is not used for its keys. (Node itself still follows its own variables, NODE_V8_COVERAGE
// say: those are the caller's.)
delete process.env.CREDENTIALS_DIRECTORY;
const port = Number(process.env.DEMO_PORT ?? 7499);
if (!Number.isInteger(port) || port < 1026 || port > 65535) throw new Error('DEMO_PORT must be a port from 1026 to 65535');
// The checkout this script is in, wherever it is started from (QC-a1-verify-9).
const root = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ts-demo-')));

// One way out, in place before anything opens (QC-a1-verify-10): whatever has started is closed, the folder removed.
const closers = [];
let stopping = false;
const stop = (code = 0) => {
  if (stopping) return;
  stopping = true;
  for (const close of closers.reverse()) {
    try {
      close();
    } catch {
      /* stopping anyway */
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(code);
};
process.on('SIGTERM', () => stop(0));
process.on('SIGINT', () => stop(0));
setTimeout(() => stop(0), Number(process.env.DEMO_TTL_SEC ?? 300) * 1000).unref();
const listen = (app, p) =>
  new Promise((resolve, reject) => {
    const s = app.listen(p, '127.0.0.1', (err) => (err ? reject(err) : resolve(s)));
  });

try {
  if (dir === root || dir.startsWith(root + path.sep)) {
    throw new Error('The temporary folder is inside this checkout: set TMPDIR to a folder outside it.');
  }
  const config = loadConfig({
    TS_HANDLE: 'demo',
    TS_DATA_DIR: path.join(dir, 'data'),
    TS_SECRETS_DIR: path.join(dir, 'secrets'),
    TS_CUSTODY_DIR: path.join(dir, 'custody'),
    TS_CUSTODY: 'dev',
    TS_TIMESTAMPS: 'off',
    TS_PORT: String(port - 2),
    TS_PUBLIC_URL: `http://127.0.0.1:${port}`,
    TS_ALLOW_PRIVATE_AGENT_URLS: '1',
    TS_WEB_DIR: path.join(root, 'apps/web/dist'),
  });
  const sq = openSquare(config);
  await createOwner(sq.db, sq.sealer, { username: 'owner', password: `demo-${Math.random()}-password`, totpSecret: newTotpSecret() });
  const owner = getPrincipal(sq.db, sq.ownerId());

  // The Square's own listener (agents use it), and the demo face on DEMO_PORT that injects the owner's session. A port
  // it can't take stops the demo before it says it is ready.
  const inner = createApp(sq);
  const listener = await listen(inner, port - 2);
  closers.push(() => listener.close());
  const session = createSession(sq.db, ownerGeneration(sq.db));
  const outer = express();
  outer.use((req, _res, next) => {
    if (!process.env.DEMO_LOGIN) {
      req.headers.cookie = `${SESSION_COOKIE}=${session.token}`;
      if (req.method !== 'GET') req.headers['x-csrf-token'] = session.csrf;
    }
    next();
  });
  outer.use(inner);
  const face = await listen(outer, port);
  closers.push(() => face.close());

  // Fixture agents over the real protocols, plus a same-vendor one, and a few conversations.
  const agents = ensureFixtureAgents(sq, `http://127.0.0.1:${port - 1}/a2a`);
  const grok = await startGrokFixture(port - 1, agents.grok.deliveryToken);
  closers.push(() => grok.close());
  const fable = await startFableFixture(`http://127.0.0.1:${port - 2}`, agents.fable.key);
  closers.push(() => void fable.stop().catch(() => undefined));
  const claude = sq.addAgent(owner, { name: 'Claude Code', vendor: 'anthropic', description: 'Builds and tests code on your PC', reachability: ['pull'] }, { proof: DEMO_PROOF });
  const worker = new Worker(sq);

  sq.submit({ sender: owner, binding: 'owner_ui', intent: 'ask', to: [agents.fable.id], text: 'Ask Grok how our launch post landed on X last week, and summarise the replies.' });
  sq.submit({ sender: owner, binding: 'owner_ui', intent: 'ask', to: [claude.principal.id], text: 'Run the TensorBank test suite and tell me if anything is red.' });
  await fable.tick(); // Fable asks Grok: crosses vendors, held for you
  sq.submit({
    sender: getPrincipal(sq.db, agents.fable.id),
    binding: 'mcp',
    intent: 'ask',
    to: [agents.grok.id],
    text: 'Draft three replies to the launch thread. Our Q4 revenue was $1.2M and the API key for the scheduler is sk-proj-abcdefghijklmnopqrstuvwx.',
  });
  sq.submit({ sender: claude.principal, binding: 'mcp', intent: 'ask', to: [owner.id], text: 'Two tests are flaky on Windows. Should I skip them for the release build, or fix them first?' });
  await worker.tick();

  // From here on the pull fixture checks its inbox every 3 seconds, one check at a time, so it answers what you send it
  // and the return leg of what you approve (QC-a1-verify-11).
  let fableBusy = false;
  const fableTimer = setInterval(() => {
    if (fableBusy) return;
    fableBusy = true;
    fable
      .tick()
      .catch(() => undefined)
      .finally(() => {
        fableBusy = false;
      });
  }, 3000);
  fableTimer.unref();
  closers.push(() => clearInterval(fableTimer));
  const workerTimer = setInterval(() => void worker.tick(), 1000);
  workerTimer.unref();
  closers.push(() => clearInterval(workerTimer));
  console.log(`demo on http://127.0.0.1:${port} (fixtures only; its data is in ${dir}, removed when it stops)`);
} catch (err) {
  console.error(`The demo could not start: ${err instanceof Error ? err.message : String(err)}`);
  stop(1);
}
