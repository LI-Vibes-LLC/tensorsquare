// The UI hill-climb harness's demo (e2e/hc.sh start <port>): a throwaway TensorSquare WITH a throwaway TensorBank (Bank in
// Square mode, as dev/demo-feeds.mjs runs it), holding the states the journeys need. SYNTHETIC data only (fixture agents, a
// stand-in API, a second throwaway Square for a Road), in a temporary data directory, with the owner's session injected so
// pages render without signing in. Never point it at real data.
//   DEMO_PORT=7610 node dev/demo-hc.mjs   (after building the server, the web app and the Bank)
// Ports, all on 127.0.0.1: DEMO_PORT (7610-7699) the owner's face; +100 the Square's own listener (agents use it); +200
// Grok Fixture's A2A endpoint; +300 the second Square ("river") that the Road joins; +400 the Bank's public side (MCP);
// +500 the Bank's admin side. None is TensorBank's own (7400-7499) or a deployed Square's.
// DEMO_TTL_SEC (default 7200) it exits on its own after that long; DEMO_HC_ID what it answers on /__hc/id (the worktree
// and its build's fingerprint: e2e/hc.sh); DEMO_LOGIN=1 no injected session (the sign-in screen).
//
// What it holds (the first hill climb's states, then the S0-S8 ones):
// - Agents: Fable Fixture and Grok Fixture (real MCP and A2A), Claude Code, ChatGPT, Cursor, Morning Digest, Inbox Triage
//   (the seven), plus Codex (an assistant with Help with settings on Manage), Release Watch Collector (the feed's bot), and
//   Claude (an assistant made with "New…" on the app sign-in page).
// - Held messages, a question for the owner, a credential an agent asked for, a change held on a connection (the Docs API),
//   an invite and a request to connect, an open Road to "river", two schedules, work items and the history all that leaves.
// - TensorBank: the owner's notes in a few projects, the bots' saves, an agent policy with "Also may save to".
// - S0 Publish: a live manual feed (release-watch-raw) with records published, waiting for review (two), blocked by a rule,
//   and held.
// - S2: sign-in for apps on; a registered ChatGPT app; Claude made on the sign-in page (Today's note). A pending sign-in
//   request expires in ten minutes, so the tests make one when they need it: GET /__hc/oauth-request.
// - S4: Codex on Manage; two switch-offs (Today, Changed with Codex); three open cards; one decided (made / left out),
//   one declined.
// - S5: agent statuses (working, needs you, done, idle).
// - S6: hand-offs waiting, held for you, rejected and handed back, and enough older ones (100, between agents of one
//   vendor) to page /handoffs (100 to a page).
// - S7: changes by agents in the Square (held messages, a work item an agent made, a wake address, a credential request,
//   cards) and in TensorBank (saves and an update), with Undo.
// - S8: two desktop-helper keys (one revoked) and runs: started, running, ended with an exit code, no end reported.
// - Not here: S3 (an agent's start address) is not built.
// - TensorHall (H0, TS_HALL=on): four weeks of synthetic traffic in its record (hall/demo.ts): a ping-pong pair, a slow
//   edge, a held edge, a daily schedule, a few stops; the first week flagged approximate.
// The owner's injected session is kept freshly signed in (as just after a passkey tap), so steps that ask for a fresh
// proof go through; the demo's other test hooks: /__hc/ids (the ids of the named fixtures) and /__hc/oauth-request.
import express from '../apps/square-server/node_modules/express/index.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../apps/square-server/dist/app.js';
import { createOwner, ownerGeneration } from '../apps/square-server/dist/auth/owner.js';
import { createSession, markAuthenticated, SESSION_COOKIE } from '../apps/square-server/dist/auth/sessions.js';
import { newTotpSecret } from '../apps/square-server/dist/auth/totp.js';
import { closeSquare, openSquare } from '../apps/square-server/dist/boot.js';
import { loadConfig } from '../apps/square-server/dist/config.js';
import { agentNeedsCredential, useConnection } from '../apps/square-server/dist/connections/connections.js';
import { createFeed, holdRecord, publishRecord, syncFeed, updateFeed } from '../apps/square-server/dist/feeds/feeds.js';
import { stateKey as dispatchStateKey, storeDispatchToken } from '../apps/square-server/dist/feeds/dispatch.js';
import { setSetting } from '../apps/square-server/dist/db.js';
import { ensureFixtureAgents, startFableFixture, startGrokFixture } from '../apps/square-server/dist/fixtures.js';
import { returnHandoff, sendHandoff } from '../apps/square-server/dist/handoffs.js';
import { seedHallDemo } from '../apps/square-server/dist/hall/demo.js';
import { seedSeeDemo } from '../apps/square-server/dist/hall/see/demo.js';
import { applyDemoSuggestion, refreshHealthDemo, seedHealthDemo } from '../apps/square-server/dist/hall/health/demo.js';
import { ingestBehind } from '../apps/square-server/dist/hall/ingest.js';
import { seedShapeDemo } from '../apps/square-server/dist/hall/shape/demo.js';
import { seedBenchDemo } from '../apps/square-server/dist/hall/bench/demo.js';
import { confirmCard, declineCard, draftCard, setHelpLevel, switchOff } from '../apps/square-server/dist/help/help.js';
import { createHelper, revokeHelper } from '../apps/square-server/dist/helper/helper.js';
import { beginAuthorization, decideRequest, registerClient, setOAuthEnabled } from '../apps/square-server/dist/oauth/oauth.js';
import { freshProof, getPrincipal } from '../apps/square-server/dist/principals.js';
import { connectWithCode } from '../apps/square-server/dist/roads/roads.js';
import { setStatus } from '../apps/square-server/dist/status/status.js';
import { subscribe as wakeSubscribe } from '../apps/square-server/dist/wake/wake.js';
import { createWork } from '../apps/square-server/dist/work/work.js';
import { Worker } from '../apps/square-server/dist/worker.js';
import { loadConfig as bankConfig } from '../bank/apps/server/dist/config.js';
import { openDb as bankDb } from '../bank/apps/server/dist/db/db.js';
import { createAdminApp } from '../bank/apps/server/dist/admin/app.js';
import { createPublicApp } from '../bank/apps/server/dist/app.js';
import { OAuthService } from '../bank/apps/server/dist/auth/oauth.js';
import { setSquareMode } from '../bank/apps/server/dist/square/mode.js';
import { presetPolicy } from '../bank/apps/server/dist/agents.js';
import { getPrincipal as bankPrincipal, setPrincipalPolicy } from '../bank/apps/server/dist/principals.js';
import { saveMemory, updateMemory } from '../bank/apps/server/dist/memory.js';
// The demo's owner stands in for one freshly signed in (a passkey tap): the owner's proof that credential writes ask
// for (src/principals.ts OwnerProof) passes.
const DEMO_PROOF = freshProof(() => undefined);

const port = Number(process.env.DEMO_PORT ?? 7610);
if (!Number.isInteger(port) || port < 7610 || port > 7699) {
  console.error('DEMO_PORT must be 7610-7699 (the hill-climb harness’s ports; TensorBank’s are 7400-7599)');
  process.exit(2);
}
const innerPort = port + 100;
const grokPort = port + 200;
const riverPort = port + 300;
const bankPublicPort = port + 400;
const bankAdminPort = port + 500;
const face = `http://127.0.0.1:${port}`;

// Its keys are its own: a systemd credential folder in the caller's environment is never used (QC-a1-verify-22).
delete process.env.CREDENTIALS_DIRECTORY;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-demo-hc-'));
const servers = [];
const listen = (app, p) =>
  new Promise((resolve, reject) => {
    const s = app.listen(p, '127.0.0.1', () => resolve(s));
    s.once('error', reject);
    servers.push(s);
  });

// ---- TensorBank, in Square mode, in memory (dev/demo-feeds.mjs) ---------------------------------------------------------
const bankKey = randomBytes(32);
setSquareMode(bankKey);
const bcfg = bankConfig({
  TB_PUBLIC_URL: `http://127.0.0.1:${bankPublicPort}`,
  TB_PUBLIC_PORT: String(bankPublicPort),
  TB_ADMIN_PORT: String(bankAdminPort),
  TB_DATA_DIR: path.join(dir, 'bank'),
  TB_VECTORS: 'off',
  TB_PLAYBOOKS_DIR: path.resolve('bank/playbooks'),
});
bcfg.dbFile = ':memory:';
const bdb = bankDb(bcfg.dbFile);
const bdeps = { config: bcfg, db: bdb, oauth: new OAuthService(bdb, bcfg) };
await listen(createAdminApp(bdeps), bankAdminPort);
await listen(createPublicApp(bdeps), bankPublicPort);

// ---- The Square -----------------------------------------------------------------------------------------------------------
fs.mkdirSync(path.join(dir, 'data', 'secrets'), { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(dir, 'data', 'secrets', 'bank.key'), bankKey.toString('base64url'), { mode: 0o600 });
const config = loadConfig({
  TS_HANDLE: 'demo',
  TS_DATA_DIR: path.join(dir, 'data'),
  TS_PORT: String(innerPort),
  TS_PUBLIC_URL: face,
  TS_ALLOW_PRIVATE_AGENT_URLS: '1',
  TS_WEB_DIR: path.resolve('apps/web/dist'),
  TS_BANK_WEB_DIR: path.resolve('bank/apps/web/dist'),
  TS_BANK_ADMIN_URL: `http://127.0.0.1:${bankAdminPort}/`,
  TS_BANK_MCP_URL: `http://127.0.0.1:${bankPublicPort}/mcp`,
  // TensorHall (H0): allowed, and on (the owner's own switch is on by default).
  TS_HALL: 'on',
});
const sq = openSquare(config);
await createOwner(sq.db, sq.sealer, { username: 'tom', password: `demo-${Math.random()}-password`, totpSecret: newTotpSecret() });
const owner = getPrincipal(sq.db, sq.ownerId());
const yes = { confirm: () => undefined };

// The Square's own listener (agents use it), and the owner's face on DEMO_PORT, which injects the owner's session.
const inner = createApp(sq);
await listen(inner, innerPort);
const session = createSession(sq.db, ownerGeneration(sq.db));
const outer = express();
// Whose build this is (e2e/hc.sh, hc-verify.sh): answered before anything else, never with the session, and only once
// the fixtures below are all in place (until then 503), so nothing tests a demo still being filled.
let ready = false;
if (process.env.DEMO_HC_ID) outer.get('/__hc/id', (_req, res) => (ready ? res.type('text/plain').send(process.env.DEMO_HC_ID) : res.status(503).type('text/plain').send('starting')));
// The named fixtures' ids, for the tests (agent pages, cards, hand-offs, the feed and its records, TensorBank records).
const ids = { agents: {}, cards: {}, handoffs: {}, feed: null, records: {}, bank: {}, helpers: {}, oauthClient: null };
outer.get('/__hc/ids', (_req, res) => (ready ? res.json(ids) : res.status(503).json({ error: 'starting' })));
// A sign-in request from the registered ChatGPT app, as /oauth/authorize makes one (it lasts ten minutes, so the tests ask
// for a fresh one each time they show the sign-in page): its id, for /oauth/consent?request=<id>.
outer.get('/__hc/oauth-request', async (_req, res) => {
  try {
    const verifier = randomBytes(32).toString('base64url');
    const out = await beginAuthorization(sq, {
      response_type: 'code',
      client_id: ids.oauthClient,
      redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state: 'demo',
      scope: 'square',
    });
    if (out.kind !== 'consent') throw new Error(JSON.stringify(out));
    res.json({ id: out.requestId });
  } catch (e) {
    res.status(500).json({ error: String(e instanceof Error ? e.message : e) });
  }
});
// A stand-in API for the Docs API connection (one document with an ETag), so a change to it can wait for the owner.
const doc = { title: 'Launch notes', v: 3 };
outer.get('/__hc/fake-api/docs', (_req, res) => res.json({ docs: [{ id: '1', title: doc.title }] }));
outer.get('/__hc/fake-api/docs/1', (_req, res) => res.set('etag', `"v${doc.v}"`).json({ id: '1', title: doc.title }));
outer.put('/__hc/fake-api/docs/1', express.json(), (_req, res) => res.status(409).json({ error: 'demo: nothing is changed here' }));
outer.use((req, _res, next) => {
  if (!process.env.DEMO_LOGIN) {
    req.headers.cookie = `${SESSION_COOKIE}=${session.token}`;
    if (req.method !== 'GET') req.headers['x-csrf-token'] = session.csrf;
    // Freshly signed in, as just after a passkey tap: what asks for a fresh proof (a helper key, a card that adds a bot)
    // goes through, since nobody can tap a passkey in the demo.
    markAuthenticated(sq.db, session.id);
  }
  next();
});
outer.use(inner);
await listen(outer, port);

/** The owner's API through the face (the injected session), as the web app calls it. */
async function ownerApi(method, p, body) {
  const r = await fetch(`${face}${p.startsWith('/bank/') ? '' : '/api/v1'}${p}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${JSON.stringify(out).slice(0, 300)}`);
  return out;
}
/** A fixture step that fails is reported and skipped: the demo still starts with the rest. */
async function step(what, fn) {
  try {
    return await fn();
  } catch (e) {
    console.error(`demo-hc: ${what} failed: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- The first hill climb's demo, unchanged ------------------------------------------------------------------------------
// Agents: the two fixtures over the real protocols, and five more of the kinds an owner adds.
const agents = ensureFixtureAgents(sq, `http://127.0.0.1:${grokPort}/a2a`);
const grok = await startGrokFixture(grokPort, agents.grok.deliveryToken);
servers.push(grok);
const fable = await startFableFixture(`http://127.0.0.1:${innerPort}`, agents.fable.key);
const claude = sq.addAgent(owner, { name: 'Claude Code', vendor: 'anthropic', description: 'Builds and tests code on your PC', reachability: ['pull'] }, { proof: DEMO_PROOF });
const chatgpt = sq.addAgent(owner, { name: 'ChatGPT', vendor: 'openai', description: 'Research and writing, from a ChatGPT Work chat', reachability: ['pull'] }, { proof: DEMO_PROOF });
const cursor = sq.addAgent(owner, { name: 'Cursor', vendor: 'cursor', description: 'Edits the website repository', reachability: ['pull'] }, { proof: DEMO_PROOF });
const digest = sq.addAgent(owner, { name: 'Morning Digest', vendor: 'openrouter', description: 'Reads the overnight news and writes a short digest', reachability: ['pull'] }, { proof: DEMO_PROOF });
const triage = sq.addAgent(owner, { name: 'Inbox Triage', vendor: 'google', description: 'Sorts mail and drafts replies for you to send', reachability: ['pull'] }, { proof: DEMO_PROOF });
const worker = new Worker(sq);
const P = (id) => getPrincipal(sq.db, id);
const fableP = () => P(agents.fable.id);

// Conversations: one answered at once; three held for the owner (across vendors, and one carrying a credential); one
// question for the owner.
sq.submit({ sender: owner, binding: 'owner_ui', intent: 'ask', to: [agents.fable.id], text: 'Ask Grok how our launch post landed on X last week, and summarise the replies.' });
sq.submit({ sender: owner, binding: 'owner_ui', intent: 'ask', to: [claude.principal.id], text: 'Run the TensorBank test suite and tell me if anything is red.' });
await fable.tick(); // Fable asks Grok: crosses vendors, held for you
sq.submit({
  sender: fableP(),
  binding: 'mcp',
  intent: 'ask',
  to: [agents.grok.id],
  text: 'Draft three replies to the launch thread. Our Q4 revenue was $1.2M and the API key for the scheduler is sk-proj-abcdefghijklmnopqrstuvwx.',
});
sq.submit({ sender: chatgpt.principal, binding: 'mcp', intent: 'ask', to: [claude.principal.id], text: 'Can you check whether the pricing page still links to the old checkout before I finish the launch post?' });
sq.submit({ sender: claude.principal, binding: 'mcp', intent: 'ask', to: [owner.id], text: 'Two tests are flaky on Windows. Should I skip them for the release build, or fix them first?' });
await worker.tick();

// Connections: the Docs API (read on, changes held) with a change Fable asked for waiting; a model endpoint whose key an
// agent asked for.
await step('the Docs API and its held change', async () => {
  const c = (
    await ownerApi('POST', '/connections', {
      provider: 'api',
      name: 'Docs API',
      config: { base_url: `${face}/__hc/fake-api`, targets: [{ name: 'docs', path_prefix: '/docs', writable: true }] },
      capabilities: { read: 'on', write: 'held' },
      agents: [agents.fable.id, chatgpt.principal.id],
    })
  ).connection;
  await ownerApi('POST', `/connections/${c.id}/test`);
  const read = await useConnection(sq, fableP(), { connection: c.id, op: 'api.get', args: { target: 'docs', path: '/docs/1' } });
  await useConnection(sq, fableP(), {
    connection: c.id,
    op: 'api.write',
    args: { target: 'docs', method: 'PUT', path: '/docs/1', body: { title: 'Launch notes (with the replies from X)' }, precondition: { etag: read.etag } },
  });
});
await step('the model endpoint and the key asked for', async () => {
  const m = (
    await ownerApi('POST', '/connections', {
      provider: 'model',
      name: 'OpenRouter',
      config: { base_url: `${face}/__hc/fake-api/v1`, models: ['anthropic/claude-sonnet-5.5'], budget: { calls_per_day: 100, tokens_per_day: 200000, max_tokens_per_call: 4000 } },
      capabilities: { call: 'on' },
      agents: [digest.principal.id],
    })
  ).connection;
  agentNeedsCredential(sq, digest.principal, { connection: m.id, name: 'api_key', why: 'to write the morning digest' });
});

// Other Squares: an invite, a request to connect from someone else's agent, and an open Road to a second throwaway Square.
await step('an invite', () => ownerApi('POST', '/invites', { label: 'Priya’s research agent', roster: [chatgpt.principal.id], verbs: ['message.ask'] }));
await step('a request to connect', async () => {
  await ownerApi('PUT', '/connect-settings', { open: true, min_level: 0, allow_domains: [], block_domains: [] });
  const r = await fetch(`http://127.0.0.1:${innerPort}/api/public/connect`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Atlas Scheduler', purpose: 'I book meetings for Mara Lind. May I ask your agents for times that suit Tom?', scopes: ['message.ask'] }),
  });
  if (r.status !== 202) throw new Error(`answered ${r.status}`);
});
let river = null;
await step('a Road to another Square', async () => {
  const rc = loadConfig({ TS_HANDLE: 'river', TS_DATA_DIR: path.join(dir, 'river'), TS_PORT: String(riverPort), TS_PUBLIC_URL: `http://127.0.0.1:${riverPort}`, TS_ALLOW_PRIVATE_AGENT_URLS: '1' });
  river = openSquare(rc);
  await createOwner(river.db, river.sealer, { username: 'mara', password: `demo-${Math.random()}-password`, totpSecret: newTotpSecret() });
  await listen(createApp(river), riverPort);
  river.addAgent(getPrincipal(river.db, river.ownerId()), { name: 'Atlas', vendor: 'openai', description: 'Mara’s scheduling agent', reachability: ['pull'] }, { proof: DEMO_PROOF });
  const { code } = await ownerApi('POST', '/roads/invites', { label: 'Mara Lind' });
  await connectWithCode(river, getPrincipal(river.db, river.ownerId()), { code });
  const road = (await ownerApi('GET', '/roads')).roads[0];
  await ownerApi('POST', `/roads/${road.id}/approve`);
  await worker.roads();
});

// Schedules and work.
const scheds = {};
await step('schedules', async () => {
  scheds.digest = (await ownerApi('POST', '/schedules', { agent_id: digest.principal.id, name: 'Morning digest', prompt: 'Write the morning digest from the overnight news.', rule: { type: 'daily', at: '07:30' } })).schedule;
  scheds.tests = (await ownerApi('POST', '/schedules', { agent_id: claude.principal.id, name: 'Nightly tests', prompt: 'Run the test suite and report anything red.', rule: { type: 'cron', expr: '0 2 * * 1-5' } })).schedule;
});
const work = {};
await step('work items', async () => {
  work.replies = (await ownerApi('POST', '/work', { title: 'Launch post replies', goal: 'Three replies to the launch thread on X, in our voice', criteria: ['No figures that are not public', 'Each under 280 characters'], assignee_id: chatgpt.principal.id, reviewer_id: claude.principal.id })).work;
  work.flaky = (await ownerApi('POST', '/work', { title: 'Fix the flaky Windows tests', goal: 'The two flaky tests pass ten runs in a row on Windows', criteria: ['No test skipped', 'CI green on Windows and Linux'], assignee_id: claude.principal.id, reviewer_id: cursor.principal.id })).work;
});
void triage;
await worker.tick();

// ---- hc2: the agents the new screens need --------------------------------------------------------------------------------
// Codex: the owner's assistant (one of their own AI apps), whose Help with settings is on Manage (S4). Release Watch Collector:
// the bot whose TensorBank records the public feed serves (S0).
const codex = sq.addAgent(owner, { name: 'Codex', vendor: 'openai', role: 'assistant', description: 'Your coding assistant in the terminal; helps with your Square’s settings', reachability: ['pull'] }, { proof: DEMO_PROOF });
const collector = sq.addAgent(owner, { name: 'Release Watch Collector', vendor: 'xai', description: 'Collects model release predictions from X each day', reachability: ['pull'] }, { proof: DEMO_PROOF });
Object.assign(ids.agents, {
  fable: agents.fable.id,
  grok: agents.grok.id,
  claudeCode: claude.principal.id,
  chatgpt: chatgpt.principal.id,
  cursor: cursor.principal.id,
  digest: digest.principal.id,
  triage: triage.principal.id,
  codex: codex.principal.id,
  collector: collector.principal.id,
});
ids.work = { replies: work.replies?.id ?? null, flaky: work.flaky?.id ?? null };

// TensorBank learns the roster (its principals are the Square's agents, by the same ids).
await step('TensorBank: the roster', () => worker.bank());

// ---- TensorBank: the owner's notes, the bots' saves, a policy -------------------------------------------------------------
const bankNote = (title, body_md, project, type, tags) => ownerApi('POST', '/bank/api/records', { title, body_md, project, type, tags });
await step('TensorBank: the owner’s notes', async () => {
  const notes = [
    ['Launch plan: Lantern beta', 'The Lantern beta opens in spring for twenty testers.\n\n- Invitations go out two weeks before.\n- Each tester gets a workspace of their own.\n- Support is by email for the first month.', 'Square beta', 'decision', ['launch', 'beta']],
    ['Pricing: per-GB storage with an expansion cap', 'Storage is billed per GB used, with a cap the owner sets. Nothing grows past the cap without the owner saying so.', 'Square beta', 'decision', ['pricing']],
    ['Replies to the launch thread on X', 'Three drafts in our voice. None names a figure that is not public. Each is under 280 characters.', 'Launch', 'note', ['launch', 'x']],
    ['Weekly review: week 10', 'Shipped: the reading list, offline mode, the export button.\nNext: shared folders, the phone layout, search filters.', 'Square beta', 'note', ['weekly-review']],
    ['How to rotate an agent’s key', '1. Agents › the agent › Overview.\n2. Rotate key; the old key stops at once.\n3. Paste the new key into the agent’s app.', 'Square beta', 'how-to', ['agents', 'keys']],
    ['Model release watch: what counts as a prediction', 'A post that names a provider and a date or month for its next model. Rumours without a date are left out.', 'Release Watch Notes', 'note', ['release-watch']],
  ];
  for (const n of notes) await bankNote(...n);
});
const recs = {};
await step('TensorBank: the bots’ saves and policies', async () => {
  // The collector may save to the feed's project; the digest bot to its own, and reads the launch notes.
  const cp = presetPolicy('personal', 'Agent inbox', true);
  cp.write.projects = ['Release Watch Notes'];
  setPrincipalPolicy(bdb, collector.principal.id, null, JSON.stringify(cp));
  const dp = presetPolicy('personal', 'Morning digests', true);
  dp.write.projects = ['Daily digests', 'Launch'];
  setPrincipalPolicy(bdb, digest.principal.id, null, JSON.stringify(dp));
  const db = bankPrincipal(bdb, digest.principal.id);
  recs.digest1 = saveMemory(bdb, db, { title: 'Morning digest — 12 November', content_md: '- Two labs teased new models for December.\n- A large outage at a cloud provider lasted 40 minutes.\n- Three replies to our launch post asked about pricing.', type: 'digest', project: 'Daily digests', tags: ['digest'] }).record_id;
  await pause(15);
  recs.digest2 = saveMemory(bdb, db, { title: 'Morning digest — 13 November', content_md: '- A new open-weights model topped two leaderboards.\n- Our launch post passed 40,000 views.', type: 'digest', project: 'Daily digests', tags: ['digest'] }).record_id;
  // A change an agent made to its own save (In TensorBank: Undo puts the earlier version back).
  updateMemory(bdb, bankPrincipal(bdb, digest.principal.id), { record_id: recs.digest2, append_md: '\n- Correction: 45,000 views by 09:00.', note: 'Added the morning’s view count' });
});

// ---- S0: Publish (a public feed of the collector's records) ---------------------------------------------------------------
await step('S0: the public feed', async () => {
  const PROJECT = 'Release Watch Notes';
  const TAG = 'feed/release-watch-raw';
  const cp = bankPrincipal(bdb, collector.principal.id);
  const pred = (o = {}) => ({
    post_url: 'https://x.com/example_handle/status/1234567890123456789',
    post_id: '1234567890123456789',
    handle: 'example_handle',
    display_name: 'Example Name',
    posted_at: '2026-11-07T18:42:00Z',
    quote: 'My call: OpenAI drops its next model on 9 December 2026. #ReleaseWatch',
    provider: 'openai',
    model_text: '',
    predicted_start: '2026-12-09',
    predicted_end: '2026-12-09',
    precision: 'day',
    tone: 'firm',
    found_via: 'hashtag',
    note: '',
    ...o,
  });
  const day = (date, o = {}) => ({ schema_version: 1, run_date: date, window_start: `${date}T00:00:00Z`, window_end: `${date}T13:00:00Z`, predictions: [pred()], withdrawals: [], releases: [], counts: { opened: 14, kept: 1, skipped: 13 }, ...o });
  const md = (data) => `\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\`\n\nSearched #ReleaseWatch and the ten watched accounts.`;
  const save = async (date, data) => {
    const id = saveMemory(bdb, cp, { title: `Release Watch daily — ${date}`, content_md: md(data), type: 'daily', project: PROJECT, tags: ['release-watch', TAG, 'schema-v1', `day/${date}`] }).record_id;
    await pause(20);
    return id;
  };
  const anthropic = { handle: 'another_handle', post_url: 'https://x.com/another_handle/status/2234567890123456789', post_id: '2234567890123456789', quote: 'Anthropic ships a new Claude before Christmas, I would bet on it.', provider: 'anthropic', predicted_start: '2026-12-01', predicted_end: '2026-12-24', precision: 'month', tone: 'hedged' };
  recs.d08 = await save('2026-11-08', day('2026-11-08'));
  recs.d09 = await save('2026-11-09', day('2026-11-09', { predictions: [pred(anthropic)] }));
  // Blocked by a rule: a link to a host the feed doesn't allow.
  recs.d10 = await save('2026-11-10', day('2026-11-10', { releases: [{ provider: 'xai', model_name: 'Grok 6', kind: 'flagship', released_on: '2026-11-10', official_url: 'https://example.net/grok-6', evidence: 'Announced on a blog.' }] }));
  recs.d11 = await save('2026-11-11', day('2026-11-11', { predictions: [pred({ provider: 'google', quote: 'Gemini 4 lands the week of 8 December. Calling it now.', predicted_start: '2026-12-08', predicted_end: '2026-12-14', precision: 'week' })] }));
  recs.d12 = await save('2026-11-12', day('2026-11-12', { predictions: [pred(anthropic), pred({ handle: 'third_handle', post_id: '3234567890123456789', post_url: 'https://x.com/third_handle/status/3234567890123456789', quote: 'xAI will ship Grok 6.5 in January.', provider: 'xai', predicted_start: '2027-01-01', predicted_end: '2027-01-31', precision: 'month', tone: 'firm' })] }));
  recs.d13 = await save('2026-11-13', day('2026-11-13', { counts: { opened: 9, kept: 1, skipped: 8 } }));
  const schema = fs.readFileSync(path.resolve('apps/square-server/test/fixtures/daily-feed.schema.json'), 'utf8');
  const hosts = ['x.com', 'openai.com', 'anthropic.com', 'claude.com', 'x.ai', 'blog.google', 'deepmind.google', 'ai.google.dev', 'google.com', 'googleblog.com', 'meta.com', 'fb.com'];
  const feed = createFeed(sq, owner, { slug: 'release-watch-raw', project: PROJECT, tag: TAG, bot_id: collector.principal.id, schema, mode: 'manual', link_hosts: hosts }, yes);
  ids.feed = feed.id;
  await updateFeed(sq, owner, feed.id, { expected_rev: feed.rev, state: 'live' }, yes);
  await syncFeed(sq, feed.id);
  const version = (id) => bdb.prepare('SELECT body_sha256 FROM records WHERE id = ?').get(id).body_sha256;
  await publishRecord(sq, owner, feed.id, recs.d08, { version: version(recs.d08) });
  await publishRecord(sq, owner, feed.id, recs.d09, { version: version(recs.d09) });
  holdRecord(sq, owner, feed.id, recs.d11);
  // The website update (feeds/dispatch.ts): a token stored (SYNTHETIC, in GitHub's shape) and the last update started.
  // The demo never runs the dispatcher (only the server's main does), so nothing is ever sent anywhere.
  await storeDispatchToken(sq, owner, feed.id, { token: `github_pat_DEMO${'0'.repeat(18)}_${'x'.repeat(59)}` }, yes);
  const top = sq.db.prepare('SELECT seq, item_id FROM feed_entries WHERE feed_id = ? ORDER BY seq DESC LIMIT 1').get(feed.id);
  setSetting(sq.db, dispatchStateKey(feed.id), JSON.stringify({ n: 1, handled_seq: top.seq, pending: null, last: { at: new Date(Date.now() + 60_000).toISOString(), outcome: 'started', status: 204, attempts: 1, seq: top.seq, item_id: top.item_id, covers: 1, note: null } }));
  ids.records = { published: [recs.d08, recs.d09], blocked: recs.d10, held: recs.d11, waiting: [recs.d13, recs.d12] };
});
ids.bank = { digest1: recs.digest1 ?? null, digest2: recs.digest2 ?? null, collectorPolicy: collector.principal.id, digestPolicy: digest.principal.id };

// ---- S2: sign-in for apps, and an agent made with "New…" on the sign-in page ----------------------------------------------
await step('S2: sign-in for apps', async () => {
  setOAuthEnabled(sq, owner, true);
  ids.oauthClient = registerClient(sq, { client_name: 'ChatGPT', redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'] }).client_id;
  const claudeApp = registerClient(sq, { client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }).client_id;
  const verifier = randomBytes(32).toString('base64url');
  const req = await beginAuthorization(sq, {
    response_type: 'code',
    client_id: claudeApp,
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state: 'demo',
  });
  if (req.kind !== 'consent') throw new Error(JSON.stringify(req));
  decideRequest(sq, owner, req.requestId, { new: { name: 'Claude', role: 'assistant', vendor: 'anthropic', help: 'guide' } }, { proof: DEMO_PROOF });
  ids.agents.claude = sq.db.prepare("SELECT id FROM principals WHERE name = 'Claude' AND kind = 'agent'").get()?.id ?? null;
});

// ---- S6 (first): older hand-offs, before the rest, so they sit below everything newer (Conversations, Changes by agents) --
await step('S6: older hand-offs (enough to page)', async () => {
  // Between agents of one vendor, so nothing is held (ChatGPT ↔ Codex, Claude Code ↔ Claude): 25 from each sender, under
  // the 30 messages a minute one sender may send.
  const pairs = [
    [chatgpt.principal.id, codex.principal.id],
    [codex.principal.id, chatgpt.principal.id],
    [claude.principal.id, ids.agents.claude],
    [ids.agents.claude, claude.principal.id],
  ];
  if (!ids.agents.claude) throw new Error('needs Claude (S2)');
  const topics = ['Summarise the week’s support email', 'Check the docs for broken links', 'Draft the changelog entry', 'Tidy the launch FAQ', 'Collect the beta sign-up questions'];
  for (let i = 0; i < 100; i++) {
    const [from, to] = pairs[i % 4];
    sendHandoff(sq, P(from), { to, goal: `${topics[i % topics.length]} (batch ${Math.floor(i / 5) + 1})`, questions: ['Anything you could not finish?'] });
  }
});
await pause(30);

// The owner let Cursor set a wake address and Claude Code make work items (S7 below), before Codex drafts its cards: a
// change to an agent after a card names it makes the card stale ("changed since it was drafted").
await step('rules: Cursor may set a wake address, Claude Code may make work items', async () => {
  for (const [id, action] of [
    [cursor.principal.id, 'wake.subscribe'],
    [claude.principal.id, 'work.create'],
  ]) {
    const access = await ownerApi('GET', `/agents/${id}/access`);
    await ownerApi('PATCH', `/agents/${id}`, { rules: [...access.rules, { effect: 'allow', action, target: '*' }], rules_rev: access.rules_rev });
  }
});

// ---- S4: Codex helps with settings (Manage): switch-offs, cards open and decided -----------------------------------------
await step('S4: Help with settings', async () => {
  setHelpLevel(sq, owner, codex.principal.id, { level: 'manage' }, yes);
  const me = codex.principal.id;
  // Two switch-offs, applied at once and shown on Today with Undo.
  switchOff(sq, me, { kind: 'disable_agent', agent_id: triage.principal.id });
  if (scheds.tests) switchOff(sq, me, { kind: 'schedule_off', schedule_id: scheds.tests.id });
  // A decided card (one change made, one left out), and a declined one.
  const decided = draftCard(sq, me, {
    changes: [
      { kind: 'describe_agent', agent_id: cursor.principal.id, description: 'Edits the website repository; asks before it merges.' },
      { kind: 'schedule_settings', time_zone: 'Europe/London' },
    ],
    explanation: 'Cursor’s description no longer says it asks before merging, and your schedules run in UTC while you live in London.',
  }).card_id;
  confirmCard(sq, owner, decided, { ticked: [0] }, yes);
  const declined = draftCard(sq, me, { changes: [{ kind: 'describe_agent', agent_id: digest.principal.id, description: 'Writes the digest.' }], explanation: 'A shorter description.' }).card_id;
  declineCard(sq, owner, declined);
  // Three open cards: one for each flow that makes one (desktop, phone), and one more left open.
  const open1 = draftCard(sq, me, {
    changes: [
      { kind: 'describe_agent', agent_id: digest.principal.id, description: 'Reads the overnight news at 07:30 and writes a five-line digest to TensorBank.' },
      { kind: 'schedule_create', agent_id: digest.principal.id, name: 'Weekend digest', prompt: 'Write a longer digest of the week’s news.', rule: { type: 'daily', at: '09:00' } },
    ],
    explanation: 'You asked me for a weekend digest. This adds a 09:00 run and says what the digest bot does.',
  }).card_id;
  const open2 = draftCard(sq, me, { changes: [{ kind: 'describe_agent', agent_id: claude.principal.id, description: 'Builds and tests code on your PC; runs the nightly tests.' }], explanation: 'Claude Code’s description doesn’t mention the nightly tests it runs.' }).card_id;
  const open3 = draftCard(sq, me, { changes: [{ kind: 'add_bot', name: 'Release Watcher', vendor: 'xai', description: 'Watches the labs’ blogs for model releases.' }], explanation: 'A bot to confirm the releases the collector predicts.' }).card_id;
  ids.cards = { open: [open1, open2, open3], decided, declined };
});

// ---- S5: what agents say they are doing ------------------------------------------------------------------------------------
await step('S5: agent status', async () => {
  setStatus(sq, P(claude.principal.id), { state: 'working', note: 'Fixing the two flaky Windows tests', ...(work.flaky ? { work_id: work.flaky.id } : {}) });
  setStatus(sq, P(chatgpt.principal.id), { state: 'needs_you', note: 'Waiting for you to choose the tone of the launch replies', ...(work.replies ? { work_id: work.replies.id } : {}) });
  setStatus(sq, P(digest.principal.id), { state: 'done', note: 'This morning’s digest is in TensorBank' });
  setStatus(sq, P(cursor.principal.id), { state: 'idle', note: '' });
  setStatus(sq, P(codex.principal.id), { state: 'working', note: 'Drafting a weekend digest schedule for you to confirm' });
});

// ---- S6: hand-offs in each state ------------------------------------------------------------------------------------------
await step('S6: hand-offs in each state', async () => {
  // Waiting on Codex: one vendor, delivered.
  const waiting = sendHandoff(sq, P(chatgpt.principal.id), { to: codex.principal.id, goal: 'Turn the launch FAQ into the setup page’s help text', questions: ['Which questions came up most?', 'Should the help link to Agents or Setup?'], project: 'Square beta' }).message_id;
  await pause(20);
  // Held for you: across vendors.
  const held = sendHandoff(sq, P(claude.principal.id), { to: chatgpt.principal.id, goal: 'Write release notes for the flaky-test fix', questions: ['Which versions are affected?'] }).message_id;
  await pause(20);
  // Rejected: across vendors, and the owner said no.
  const rejected = sendHandoff(sq, P(cursor.principal.id), { to: claude.principal.id, goal: 'Merge the pricing-page branch and deploy it' }).message_id;
  await sq.reject(owner, rejected, { reason: 'Not before the launch post is out.' });
  await pause(20);
  // Handed back: Codex had it, did it, and handed it back with a result.
  const back = sendHandoff(sq, P(chatgpt.principal.id), { to: codex.principal.id, goal: 'Check the pricing page still links to the old checkout', questions: ['Which links are wrong?'] }).message_id;
  sq.inbox(P(codex.principal.id), { claim: true, limit: 200 });
  returnHandoff(sq, P(codex.principal.id), { message_id: back, result: 'Two links on the pricing page still go to the old checkout (the yearly plan and the footer). I fixed neither: the change needs your approval.' });
  ids.handoffs = { waiting, held, rejected, returned: back };
});

// ---- S7: more changes agents made (with Undo) ------------------------------------------------------------------------------
await step('S7: a wake address set by an agent', async () => {
  wakeSubscribe(sq, P(cursor.principal.id), { url: `http://127.0.0.1:${innerPort + 9}/wake`, ttl_minutes: 600 });
});
await step('S7: a work item an agent made', async () => {
  ids.work.byAgent = createWork(sq, P(claude.principal.id), { title: 'Review the Windows CI logs', goal: 'Find which test leaves a file open on Windows', criteria: ['Names the test and the file'], assignee_id: claude.principal.id, reviewer_id: cursor.principal.id }).id;
});

// ---- S8: the desktop helper --------------------------------------------------------------------------------------------------
await step('S8: helper keys and runs', async () => {
  const old = createHelper(sq, owner, { name: 'Old laptop', agent_ids: [claude.principal.id] }, yes).helper;
  revokeHelper(sq, owner, old.id);
  const pc = createHelper(sq, owner, { name: 'My PC', agent_ids: [claude.principal.id, codex.principal.id] }, yes).helper;
  ids.helpers = { revoked: old.id, live: pc.id };
  // Runs as the helper reports them (started, then ended), with their times spread over the last hours; one still
  // running; one whose end never came (its lease has passed).
  const now = sq.now();
  const at = (ms) => new Date(now - ms).toISOString();
  const run = sq.db.prepare('INSERT INTO helper_runs (id, helper_id, agent_id, tool, started_at, lease_until_ms, ended_at, exit_code) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  run.run(randomUUID(), pc.id, claude.principal.id, 'claude', at(5 * 3_600_000), now - 4 * 3_600_000, at(4.9 * 3_600_000), 0);
  run.run(randomUUID(), pc.id, codex.principal.id, 'codex', at(3 * 3_600_000), now - 2 * 3_600_000, null, null);
  run.run(randomUUID(), pc.id, claude.principal.id, 'claude', at(2 * 3_600_000), now - 1.5 * 3_600_000, at(1.95 * 3_600_000), 1);
  run.run(randomUUID(), pc.id, codex.principal.id, 'codex', at(4 * 60_000), now + 116 * 60_000, null, null);
});

// ---- TensorHall (H0): four weeks of synthetic traffic for its screens (hall/demo.ts) -----------------------------------------
await step('TensorHall: seeded traffic', () =>
  seedHallDemo(sq.db, { owner: owner.id, fable: agents.fable.id, grok: agents.grok.id, codex: codex.principal.id, chatgpt: chatgpt.principal.id, claudeCode: claude.principal.id, digest: digest.principal.id }, sq.now()),
);
await step('TensorHall H1: memory traffic, wake-ups, attention', () => seedSeeDemo(sq.db, { owner: owner.id, fable: agents.fable.id, grok: agents.grok.id, codex: codex.principal.id, chatgpt: chatgpt.principal.id, claudeCode: claude.principal.id, digest: digest.principal.id }, sq.now()));
await step('TensorHall H2: anti-jobs', () => seedHealthDemo(sq, owner, { owner: owner.id, fable: agents.fable.id, grok: agents.grok.id, codex: codex.principal.id, chatgpt: chatgpt.principal.id, claudeCode: claude.principal.id, digest: digest.principal.id }));

// ---- TensorHall (H3): plans in force (a loop with its run log, a fan-out with a trust ladder) and a draft (hall/shape/demo.ts)
await step('TensorHall: plans', () => {
  ids.hall = seedShapeDemo(sq, { codex: codex.principal.id, claudeCode: claude.principal.id, chatgpt: chatgpt.principal.id, grok: agents.grok.id, digest: digest.principal.id, fable: agents.fable.id });
});
// H4: the bench (hall/bench/demo.ts): tasks, past runs with grades, a judge, failures, notes; two runs queued for a paused vendor.
await step('TensorHall: the bench', () => seedBenchDemo(sq.db, { owner: owner.id, fable: agents.fable.id, grok: agents.grok.id, codex: codex.principal.id, chatgpt: chatgpt.principal.id, claudeCode: claude.principal.id, digest: digest.principal.id }, sq.now()));

await worker.tick();
// TensorHall H2: its record caught up (each pass is bounded), then the findings and the weekly check as the worker makes them.
await step('TensorHall H2: findings and the weekly check', async () => {
  for (let i = 0; i < 30 && ingestBehind(sq.db); i++) await worker.hall();
  await worker.hall();
  refreshHealthDemo(sq);
  applyDemoSuggestion(sq);
});
await step('TensorBank: the roster, again', () => worker.bank());
ready = true;

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  fable.stop().catch(() => undefined);
  for (const s of servers) s.close();
  try {
    closeSquare(sq);
    if (river) closeSquare(river);
    bdb.close();
  } catch {
    // closing anyway
  }
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(0);
};
setTimeout(stop, Number(process.env.DEMO_TTL_SEC ?? 7200) * 1000).unref();
setInterval(() => void worker.tick().catch(() => undefined), 1000).unref();
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
console.log(`demo on ${face} (fixtures only; agents on ${innerPort}, Grok Fixture on ${grokPort}, the Road's other Square on ${riverPort}, TensorBank on ${bankPublicPort}/${bankAdminPort})`);
