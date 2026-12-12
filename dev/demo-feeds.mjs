// Throwaway Square with a throwaway TensorBank, for screenshots of Publish (Public Feeds, S0): a bot, a few daily records
// (one published, one waiting for review, one blocked by a rule) and a live feed. Temporary data only; never real data.
// Like demo.mjs: 127.0.0.1:7499 with the owner's session injected. Prints the feed's id.
//   node dev/demo-feeds.mjs    (from the source root, after building)
import express from '../apps/square-server/node_modules/express/index.js';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../apps/square-server/dist/app.js';
import { createOwner, ownerGeneration } from '../apps/square-server/dist/auth/owner.js';
import { createSession, SESSION_COOKIE } from '../apps/square-server/dist/auth/sessions.js';
import { newTotpSecret } from '../apps/square-server/dist/auth/totp.js';
import { openSquare } from '../apps/square-server/dist/boot.js';
import { loadConfig } from '../apps/square-server/dist/config.js';
import { createFeed, publishRecord, syncFeed, updateFeed } from '../apps/square-server/dist/feeds/feeds.js';
import { freshProof, getPrincipal } from '../apps/square-server/dist/principals.js';
import { Worker } from '../apps/square-server/dist/worker.js';
import { loadConfig as bankConfig } from '../bank/apps/server/dist/config.js';
import { openDb as bankDb } from '../bank/apps/server/dist/db/db.js';
import { createAdminApp } from '../bank/apps/server/dist/admin/app.js';
import { createPublicApp } from '../bank/apps/server/dist/app.js';
import { OAuthService } from '../bank/apps/server/dist/auth/oauth.js';
import { setSquareMode } from '../bank/apps/server/dist/square/mode.js';
import { presetPolicy } from '../bank/apps/server/dist/agents.js';
import { getPrincipal as bankPrincipal, setPrincipalPolicy } from '../bank/apps/server/dist/principals.js';
import { saveMemory } from '../bank/apps/server/dist/memory.js';
// The demo's owner stands in for one freshly signed in (a passkey tap): the owner's proof that credential writes ask
// for (src/principals.ts OwnerProof) passes.
const DEMO_PROOF = freshProof(() => undefined);

// Its keys are its own: a systemd credential folder in the caller's environment is never used (QC-a1-verify-22).
delete process.env.CREDENTIALS_DIRECTORY;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-demo-feeds-'));
const key = randomBytes(32);
setSquareMode(key);
const bcfg = bankConfig({ TB_PUBLIC_URL: 'http://127.0.0.1:7495', TB_PUBLIC_PORT: '7495', TB_ADMIN_PORT: '7496', TB_DATA_DIR: path.join(dir, 'bank'), TB_VECTORS: 'off', TB_PLAYBOOKS_DIR: path.resolve('bank/playbooks') });
bcfg.dbFile = ':memory:';
const bdb = bankDb(bcfg.dbFile);
const bdeps = { config: bcfg, db: bdb, oauth: new OAuthService(bdb, bcfg) };
const bankServers = [createAdminApp(bdeps).listen(7496, '127.0.0.1'), createPublicApp(bdeps).listen(7495, '127.0.0.1')];

fs.mkdirSync(path.join(dir, 'data', 'secrets'), { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(dir, 'data', 'secrets', 'bank.key'), key.toString('base64url'), { mode: 0o600 });
const config = loadConfig({
  TS_HANDLE: 'demo',
  TS_DATA_DIR: path.join(dir, 'data'),
  TS_PORT: '7497',
  TS_PUBLIC_URL: 'http://127.0.0.1:7499',
  TS_WEB_DIR: path.resolve('apps/web/dist'),
  TS_BANK_ADMIN_URL: 'http://127.0.0.1:7496/',
  TS_BANK_MCP_URL: 'http://127.0.0.1:7495/mcp',
});
const sq = openSquare(config);
await createOwner(sq.db, sq.sealer, { username: 'tom', password: `demo-${Math.random()}-password`, totpSecret: newTotpSecret() });
const owner = getPrincipal(sq.db, sq.ownerId());
const inner = createApp(sq);
const listener = inner.listen(7497, '127.0.0.1');
const session = createSession(sq.db, ownerGeneration(sq.db));
const outer = express();
outer.use((req, _res, next) => {
  req.headers.cookie = `${SESSION_COOKIE}=${session.token}`;
  if (req.method !== 'GET') req.headers['x-csrf-token'] = session.csrf;
  next();
});
outer.use(inner);
const face = outer.listen(7499, '127.0.0.1');

// The collecting bot, allowed to save to the feed's project.
const grok = sq.addAgent(owner, { name: 'Grok collector', vendor: 'xai', description: 'Collects model release predictions from X each day', reachability: ['pull'] }, { proof: DEMO_PROOF });
const worker = new Worker(sq);
await worker.bank();
const policy = presetPolicy('personal', 'Agent inbox', true);
policy.write.projects = ['Release Watch Notes'];
setPrincipalPolicy(bdb, grok.principal.id, null, JSON.stringify(policy));

const PROJECT = 'Release Watch Notes';
const TAG = 'feed/release-watch-raw';
const pred = (o = {}) => ({
  post_url: 'https://x.com/example_handle/status/1234567890123456789',
  post_id: '1234567890123456789',
  handle: 'example_handle',
  display_name: 'Example Name',
  posted_at: '2026-11-12T18:42:00Z',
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
const save = (date, data) =>
  saveMemory(bdb, bankPrincipal(bdb, grok.principal.id), { title: `Release Watch daily — ${date}`, content_md: md(data), type: 'daily', project: PROJECT, tags: ['release-watch', TAG, 'schema-v1', `day/${date}`] }).record_id;
const first = save('2026-11-13', day('2026-11-13'));
await new Promise((r) => setTimeout(r, 20));
save('2026-11-14', day('2026-11-14', { predictions: [pred({ handle: 'another_handle', post_url: 'https://x.com/another_handle/status/2234567890123456789', post_id: '2234567890123456789', quote: 'Anthropic ships a new Claude before Christmas, I would bet on it.', provider: 'anthropic', predicted_start: '2026-12-01', predicted_end: '2026-12-24', precision: 'month', tone: 'hedged' })] }));
await new Promise((r) => setTimeout(r, 20));
save('2026-11-15', day('2026-11-15', { releases: [{ provider: 'xai', model_name: 'Grok 6', kind: 'flagship', released_on: '2026-11-15', official_url: 'https://example.net/grok-6', evidence: 'Announced on a blog.' }] }));

const schema = fs.readFileSync(path.resolve('apps/square-server/test/fixtures/daily-feed.schema.json'), 'utf8');
const hosts = ['x.com', 'openai.com', 'anthropic.com', 'claude.com', 'x.ai', 'blog.google', 'deepmind.google', 'ai.google.dev', 'google.com', 'googleblog.com', 'meta.com', 'fb.com'];
const feed = createFeed(sq, owner, { slug: 'release-watch-raw', project: PROJECT, tag: TAG, bot_id: grok.principal.id, schema, mode: 'manual', link_hosts: hosts }, { confirm: () => undefined });
await updateFeed(sq, owner, feed.id, { expected_rev: feed.rev, state: 'live' }, { confirm: () => undefined });
await syncFeed(sq, feed.id);
const version = bdb.prepare('SELECT body_sha256 FROM records WHERE id = ?').get(first).body_sha256;
await publishRecord(sq, owner, feed.id, first, { version });

const stop = () => {
  face.close();
  listener.close();
  for (const s of bankServers) s.close();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(0);
};
setTimeout(stop, Number(process.env.DEMO_TTL_SEC ?? 300) * 1000).unref();
process.on('SIGTERM', stop);
console.log(`demo on http://127.0.0.1:7499 (fixtures only) feed=${feed.id}`);
