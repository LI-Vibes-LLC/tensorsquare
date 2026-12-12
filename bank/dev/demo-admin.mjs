// Throwaway admin GUI instance for screenshots: a temporary database with fixture data only,
// on 127.0.0.1:7499, with a demo session injected so pages render without signing in.
// Never point this at the real data directory.
//   node dev/demo-admin.mjs            (from /srv/tensorbank/src, after building apps/server)
//   DEMO_LOGIN=1 node dev/demo-admin.mjs   (no injected session: shows the sign-in screen)
//   DEMO_GRAPH=600 ...                     (adds that many synthetic records with links, neighbours and topics)
//   DEMO_WEB_DIR=/tmp/tb-graph-check ...   (serves a web build from elsewhere instead of apps/web/dist)
//   DEMO_BOTS=1 ...                        (adds two fictional onboarded bots)
//   DEMO_LAB=1 ...                         (Model Lab metrics and a finished trial, lab_demo0000000000000000000000)
//   DEMO_SCHEDULES=1 ...                   (built-in schedules, a fictional wake with a finished run, wake deliveries)
//   DEMO_PORT=7501 ...                     (listens on that port instead of 7499)
import express from '../apps/server/node_modules/express/index.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAdminApp } from '../apps/server/dist/admin/app.js';
import { createSession } from '../apps/server/dist/admin/sessions.js';
import { OAuthService } from '../apps/server/dist/auth/oauth.js';
import { createOwner } from '../apps/server/dist/auth/owner.js';
import { newTotpSecret } from '../apps/server/dist/auth/totp.js';
import { loadConfig } from '../apps/server/dist/config.js';
import { openDb } from '../apps/server/dist/db/db.js';
import { seedFixtures } from '../apps/server/dist/fixtures.js';
import { saveMemory } from '../apps/server/dist/memory.js';
import { loadPlaybook } from '../apps/server/dist/playbooks.js';
import { presetPolicy } from '../apps/server/dist/agents.js';
import { indexBasis, saveProfile, setConnectWindow } from '../apps/server/dist/botindex.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy } from '../apps/server/dist/principals.js';
import { addEdge, ingestSourceItem, insertRecord, ownerEditRecord } from '../apps/server/dist/records.js';
import { newId } from '../apps/server/dist/util.js';
import { afterPeople } from '../apps/server/dist/people.js';
import { nextWork, submitResult } from '../apps/server/dist/work.js';

const port = Number(process.env.DEMO_PORT ?? 7499);
// A harness demo (DEMO_HC_ID, from e2e/hc.sh) serves the web build of the worktree its id names, never one from elsewhere
// (QC419-3): hc.sh starts it with nothing else in its environment, and this holds whoever starts it.
if (process.env.DEMO_HC_ID && process.env.DEMO_WEB_DIR) {
  console.error('DEMO_WEB_DIR cannot be combined with DEMO_HC_ID: a harness demo serves its own worktree’s apps/web/dist');
  process.exit(2);
}
const dir =fs.mkdtempSync(path.join(os.tmpdir(), 'tb-demo-'));
const config = loadConfig({
  TB_DATA_DIR: path.join(dir, 'data'),
  TB_ADMIN_PORT: String(port),
  TB_PLAYBOOKS_DIR: path.resolve('playbooks'),
  ...(process.env.DEMO_WEB_DIR ? { TB_WEB_DIR: path.resolve(process.env.DEMO_WEB_DIR) } : {}),
});
const db = openDb(config.dbFile);
await createOwner(db, { username: 'tom', password: `demo-${Math.random()}-password`, totpSecret: newTotpSecret() });

seedFixtures(db);
const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
const pb = loadPlaybook(config.playbooksDir, 'summarize');
const batch = nextWork(db, pb, 2);
for (const item of batch.items) {
  const [a, b, c] = item.records;
  const lantern = a.title.includes('Lantern');
  submitResult(db, pb, chatgpt, {
    work_id: item.work_id,
    playbook_version: pb.version + 1,
    model: 'gpt-demo',
    title: 'x',
    summary_md: 'No citations.',
  });
  submitResult(db, pb, chatgpt, {
    work_id: item.work_id,
    playbook_version: pb.version,
    model: 'gpt-demo',
    title: lantern ? '[FIXTURE] Project Lantern: status page summary' : '[FIXTURE] Tide app: research summary',
    summary_md: lantern
      ? `## Key points\n- The team chose a **static status page** rebuilt every five minutes. [${a.record_id}]\n- A single-column layout won because it reads well on phones. [${b.record_id}]\n- Launch slipped two days on DNS propagation; a DNS checklist was added. [${c.record_id}]\n\n## Open questions\n- Email alerts are scoped for next quarter. [${c.record_id}]`
      : `## Key points\n- Competitors hide charts behind accounts and ads. [${a.record_id}]\n- Users want a next-tide widget and dislike subscriptions. [${b.record_id}]\n- Plan: free with one ad plus a $4.99 one-time upgrade. [${c.record_id}]`,
    quotes: [{ record_id: b.record_id, text: b.body.split('\n').find((l) => l.startsWith('- '))?.slice(2) ?? '' }].filter((q) => q.text.length >= 8),
  });
}
seedFixtures(db); // a second round, still pending
const note = insertRecord(db, {
  kind: 'source',
  type: 'decision',
  title: '[FIXTURE] Keep the admin GUI on loopback',
  project: 'tensorbank-demo',
  source: 'manual',
  bodyMd: '# Decision\n\nThe admin GUI listens on a loopback address only and is reached through an SSH tunnel or a tailnet.\n\n- The public address serves **only** OAuth, MCP and health.\n- Sessions are bearer tokens in origin-scoped storage.',
  originKind: 'owner',
  reviewState: 'confirmed',
  tags: ['security', 'decision'],
  isFixture: true,
});
const src = ingestSourceItem(db, {
  source: 'claude-code',
  sourceRef: 'demo/session-1',
  type: 'conversation',
  title: '[FIXTURE] Claude Code session: deploy checklist',
  project: 'tensorbank-demo',
  bodyMd: 'Ran the Lantern deploy, checked the status page, and left the CDN cache alone.',
  sourceCreatedAt: '2025-03-07T15:04:00Z',
  isFixture: true,
});
ownerEditRecord(db, src.recordId, { bodyMd: 'Ran the Lantern deploy, checked `/status`, and left the CDN cache alone (no purge).', note: 'clarified the cache step' });
ingestSourceItem(db, {
  source: 'claude-code',
  sourceRef: 'demo/session-1',
  type: 'conversation',
  title: '[FIXTURE] Claude Code session: deploy checklist',
  project: 'tensorbank-demo',
  bodyMd: 'Ran the installer and verified healthz.',
  isFixture: true,
});
void note;
const codex = createPrincipal(db, { kind: 'assistant', name: 'Codex' });
saveMemory(db, codex, {
  title: '[FIXTURE] Prefer teal for test dashboards',
  content_md: 'The owner prefers **teal** for test dashboards.',
  type: 'preference',
  tags: ['ui'],
  model: 'codex-demo',
  conversation: 'Dashboard colours',
});
seedCommitments();
seedPeople();
seedWatches();
seedBriefing();
seedCalendar();
seedRetention();
if (Number(process.env.DEMO_GRAPH) > 0) seedGraph(Number(process.env.DEMO_GRAPH));
if (process.env.DEMO_BOTS) seedBots();
if (process.env.DEMO_HEALTH) seedHealth();
if (process.env.DEMO_YIELD) seedYield();
if (process.env.DEMO_LAB) await seedLab();
if (process.env.DEMO_DOCPRESS) await seedDocPress();
if (process.env.DEMO_SCHEDULES) await seedSchedules();

// Schedules: the built-in ones, a fictional wake through a pull route with a finished run, and wake deliveries.
async function seedSchedules() {
  const { ensureSystemSchedules, createSchedule, setBankTimeZone } = await import('../apps/server/dist/scheduler.js');
  setBankTimeZone(db, 'America/New_York');
  ensureSystemSchedules(db, [
    { id: 'sys.ai-queue', kind: 'ai.queue', name: 'Queue AI work', rule: { type: 'interval', minutes: 60 }, firstAfterMs: 20 * 60_000 },
    { id: 'sys.watches', kind: 'watches', name: 'Check watched questions', rule: { type: 'interval', minutes: 60 }, firstAfterMs: 35 * 60_000 },
    { id: 'sys.briefing-morning', kind: 'briefing.morning', name: 'Morning briefing', rule: { type: 'daily', at: '06:00' } },
    { id: 'sys.briefing-weekly', kind: 'briefing.weekly', name: 'Weekly review', rule: { type: 'daily', at: '06:00', days: [1] } },
  ]);
  const worker = createPrincipal(db, { kind: 'assistant', name: '[FIXTURE] Claude Code' });
  const s = createSchedule(db, { name: '[FIXTURE] Morning work', rule: { type: 'daily', at: '07:30', days: [1, 2, 3, 4, 5] }, principal_id: worker.id, route: { kind: 'pull' }, items_per_run: 20, runs_per_day: 2 });
  const at = new Date(Date.now() - 3 * 3600_000).toISOString();
  const end = new Date(Date.now() - 2.5 * 3600_000).toISOString();
  db.prepare(
    "INSERT INTO schedule_runs (id, schedule_id, due_at, at, state, detail, principal_id, items_cap, items_handed, started_at, finished_at) VALUES ('run_demo0000000000000000000001', ?, ?, ?, 'finished', '6 items handed out, 6 results accepted (nothing left waiting).', ?, 20, 6, ?, ?)",
  ).run(s.id, at, at, worker.id, at, end);
  db.prepare("UPDATE schedules SET last_run_at = ?, last_state = 'finished' WHERE id = ?").run(at, s.id);
  for (const [n, outcome, status] of [
    [1, 'retrying', 'HTTP 503'],
    [2, 'delivered', 'HTTP 202'],
  ]) {
    db.prepare(
      "INSERT INTO wake_deliveries (id, wake_id, route, principal_id, reason, attempt, at, status, outcome, error, payload) VALUES (?, 'wak_demo0000000000000000000001', 'webhook', ?, 'work-pending', ?, ?, ?, ?, ?, '{}')",
    ).run(`wkd_demo000000000000000000000${n}`, worker.id, n, new Date(Date.now() - (3 - n) * 60_000).toISOString(), status, outcome === 'retrying' ? 'failed' : outcome, outcome === 'retrying' ? 'The receiver answered HTTP 503.' : null);
  }
}

// Doc Press: a press of a fictional repository with a proposed version waiting (ids dpr_demo... and dpu_demo...).
async function seedDocPress() {
  const { applyEdits, DEFAULT_EXCLUDE, renderRelease } = await import('../apps/server/dist/docpress.js');
  const pid = 'dpr_demo0000000000000000000000';
  const now = new Date().toISOString();
  const guide = '# [FIXTURE] User guide\n\nTensorBank keeps your memory, with its sources.\n\n## Export\n\nExport writes a zip of Markdown, one file per record.\n\n## Limits\n\nUploads are at most 50 MB.\n\n## Support\n\nWrite to the owner.\n';
  const v1 = ingestSourceItem(db, { source: 'doc-press', sourceRef: `docpress:${pid}:v1`, type: 'document', title: '[FIXTURE] User guide v1', bodyMd: guide, tags: ['doc-press'] }).recordId;
  const base = 'a1b2c3d4'.repeat(5);
  const head = 'b9c8d7e6'.repeat(5);
  const shas = ['c0ffee11'.repeat(5), 'deadbeef'.repeat(5)];
  db.prepare(
    `INSERT INTO doc_presses (id, name, repo, doc_path, branch, trigger, include, exclude, project, status, current_record_id, current_version, base_ref, base_label, last_checked_at, created_at, updated_at)
     VALUES (?, '[FIXTURE] User guide', 'acme/bank', 'docs/guide.md', 'main', 'release', '[]', ?, NULL, 'active', ?, 1, ?, 'v1.0', ?, ?, ?)`,
  ).run(pid, JSON.stringify(DEFAULT_EXCLUDE), v1, base, now, now, now);
  const rel = renderRelease(
    'acme/bank',
    'v1.0',
    'v1.1',
    {
      status: 'ahead',
      ahead_by: 2,
      behind_by: 0,
      commits: [
        { sha: shas[0], date: '2026-10-28', author: 'tom', message: 'Export: add a JSON format (#12)\n\nThe zip now has records.json too.' },
        { sha: shas[1], date: '2026-10-29', author: 'tom', message: 'Raise the upload limit to 100 MB' },
      ],
      files: [
        { filename: 'src/export.ts', status: 'modified', additions: 10, deletions: 2, patch: '@@ -1 +1 @@\n-zip of Markdown\n+zip of Markdown and records.json' },
        { filename: 'src/export.test.ts', status: 'modified', additions: 30, deletions: 0, patch: '@@ test @@' },
        { filename: 'src/limits.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-const UPLOAD_MB = 50;\n+const UPLOAD_MB = 100;' },
      ],
    },
    (p) => !p.includes('.test.'),
  );
  const release = ingestSourceItem(db, { source: 'doc-press', sourceRef: `docpress:${pid}:a1b2..b9c8`, type: 'release-notes', title: rel.title, bodyMd: rel.body, tags: ['doc-press', 'release'] }).recordId;
  const plan = applyEdits(
    guide,
    [
      { section: 'Export', action: 'replace', text: 'Export writes a zip of Markdown, one file per record, and a records.json file with every record.', basis: ['c0ffee1', '#12'] },
      { section: 'Limits', action: 'replace', text: 'Uploads are at most 100 MB.', basis: ['deadbee'] },
    ],
    { shas, numbers: [12] },
  );
  const v2 = insertRecord(db, { kind: 'derived', type: 'document', title: '[FIXTURE] User guide v2', source: 'doc-press', bodyMd: plan.text, originKind: 'ai' });
  const brief = insertRecord(db, {
    kind: 'derived',
    type: 'change-brief',
    title: '[FIXTURE] User guide: v1.0 → v1.1',
    source: 'chatgpt',
    bodyMd: `- **Export:** the zip now also has records.json, every record as JSON (c0ffee1, #12). [${release}]\n- **Limits:** uploads may now be 100 MB (deadbee). [${release}]`,
    originKind: 'ai',
  });
  db.prepare(
    `INSERT INTO doc_press_runs (id, press_id, from_record_id, base_ref, base_label, head_ref, head_label, commits, numbers, release_record_id, status, version, version_record_id, brief_record_id, changes, created_at)
     VALUES ('dpu_demo0000000000000000000000', ?, ?, ?, 'v1.0', ?, 'v1.1', ?, '[12]', ?, 'proposed', 2, ?, ?, ?, ?)`,
  ).run(pid, v1, base, head, JSON.stringify(shas), release, v2, brief, JSON.stringify(plan.changed), now);
  console.log('seeded a Doc Press press', pid);
}

// Model Lab: metrics from a few models, and a finished trial by a second connection (id lab_demo...).
async function seedLab() {
  const { startTrial } = await import('../apps/server/dist/lab.js');
  const codex = createPrincipal(db, { kind: 'assistant', name: 'Codex (server)' });
  db.prepare("UPDATE work_metrics SET seconds = 41.5, effort = 'high', input_chars = 6200, model = 'gpt-6.1-sol' WHERE seconds IS NULL").run();
  const ins = db.prepare('INSERT INTO work_metrics (work_id, task, eval, principal_id, model, effort, handed_at, submitted_at, seconds, input_chars, output_chars, rejections) VALUES (?, ?, 0, ?, ?, ?, NULL, ?, ?, ?, ?, ?)');
  const now = Date.now();
  const rows = [
    ['summarize', 'gpt-6.1-sol', 'high', chatgpt.id, [38, 52, 61, 44], 7000, 1300, 0],
    ['summarize', 'gpt-6.1-terra', 'xhigh', chatgpt.id, [95, 120, 88], 7200, 1500, 0],
    ['digest', 'gpt-6.1-sol', 'high', chatgpt.id, [140, 175], 42000, 3800, 1],
    ['commitments', 'claude-sonnet-5.5', null, codex.id, [22, 30, 27, 25, 19], 3000, 600, 0],
  ];
  for (const [task, model, effort, who, secs, inChars, outChars, rej] of rows) {
    secs.forEach((s, i) => ins.run(newId('wrk'), task, who, model, effort, new Date(now - (i + 1) * 3_600_000).toISOString(), s, inChars + i * 400, outChars + i * 90, rej));
  }
  db.prepare('INSERT INTO worker_usage (id, principal_id, agent, started_at, ended_at, input_tokens, cached_tokens, output_tokens, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    newId('wus'), codex.id, 'claude', new Date(now - 6 * 3_600_000).toISOString(), new Date(now - 60_000).toISOString(), 184000, 120000, 9400, 0.84, new Date().toISOString(),
  );
  // (Trials leave fixture work out; in this throwaway bank the demo's summaries stand in for real ones.)
  db.prepare("UPDATE work_items SET is_fixture = 0 WHERE task = 'summarize' AND status = 'done'").run();
  const t = startTrial(db, config.playbooksDir, { task: 'summarize', via: 'worker', worker_id: codex.id, label: 'Codex at high effort', size: 2 });
  // A fixed id, so a screenshot can open it.
  const fixed = 'lab_demo0000000000000000000000';
  db.pragma('foreign_keys = OFF');
  db.prepare('UPDATE lab_trials SET id = ? WHERE id = ?').run(fixed, t.id);
  db.prepare('UPDATE lab_outputs SET trial_id = ? WHERE trial_id = ?').run(fixed, t.id);
  db.prepare('UPDATE work_items SET params = replace(params, ?, ?) WHERE params LIKE ?').run(t.id, fixed, `%${t.id}%`);
  db.pragma('foreign_keys = ON');
  const evalPb = loadPlaybook(config.playbooksDir, 'playbook-eval');
  const tide = (item) => item.records.some((r) => r.title.includes('Tide'));
  for (let n = 0; ; n++) {
    const item = nextWork(db, evalPb, 1, { principal: codex }).items[0];
    if (!item) break;
    submitResult(db, evalPb, codex, {
      work_id: item.work_id,
      playbook_version: evalPb.version,
      playbook_sha256: evalPb.sha256,
      model: 'gpt-6.1-codex',
      effort: 'high',
      title: tide(item) ? '[FIXTURE] Tide app: what users want' : '[FIXTURE] Lantern status page: decisions so far',
      summary_md: tide(item)
        ? '## Key points\n- Users want a next-tide widget and no subscription.\n- Competitors hide charts behind accounts.'
        : '## Key points\n- A static status page, rebuilt every five minutes.\n- Launch slipped two days on DNS; a checklist now covers it.',
    });
  }
  const first = db.prepare('SELECT source_work_id FROM lab_outputs WHERE trial_id = ? ORDER BY rowid LIMIT 1').get(fixed);
  db.prepare("UPDATE lab_outputs SET pick = 'challenger', note = 'Shorter, nothing lost.', decided_at = ? WHERE trial_id = ? AND source_work_id = ?").run(new Date().toISOString(), fixed, first.source_work_id);
  console.log('seeded a Model Lab trial', fixed);
}

/**
 * Fictional, non-fixture work for Operations → Yield and the Today spot check (the yield report leaves fixtures out):
 * done checks (most finding nothing), readings, holds with reasons, withdrawals, a rejection, and a worker's note.
 */
function seedYield() {
  const at = (h) => new Date(Date.now() - h * 3600_000).toISOString();
  const rec = (title, body, kind = 'source', extra = {}) =>
    insertRecord(db, { kind, type: kind === 'derived' ? 'summary' : 'note', title: `[DEMO] ${title}`, source: kind === 'derived' ? 'chatgpt' : 'manual', bodyMd: body, originKind: kind === 'derived' ? 'ai' : 'owner', project: 'Demo', ...extra });
  const src = rec('Launch call', 'Launch moves to 12 May; Ana sends the quote by Friday.');
  const work = (task, h, status, extra = {}) => {
    const id = newId('wrk');
    db.prepare('INSERT INTO work_items (id, task, status, input_record_ids, is_fixture, params, created_at, updated_at, completed_at, result_empty, cancel_reason) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)').run(
      id, task, status, JSON.stringify([src]), JSON.stringify(extra.params ?? {}), at(h + (extra.wait ?? 6)), at(h), status === 'done' ? at(h) : null, extra.empty ?? null, extra.reason ?? null,
    );
    return id;
  };
  for (let i = 0; i < 18; i++) work('conflicts', 2 + i, 'done', { empty: i % 9 === 0 ? 0 : 1, wait: 20 });
  for (let i = 0; i < 9; i++) work('commitments', 3 + i, 'done', { empty: i % 3 === 0 ? 0 : 1, wait: 40 });
  for (let i = 0; i < 5; i++) work('digest', 4 + i, 'done', { wait: 10 });
  work('conflicts', 5, 'cancelled', { reason: 'too_long' });
  work('conflicts', 6, 'cancelled', { reason: 'duplicate' });
  work('digest', 7, 'cancelled', { reason: 'input_changed' });
  const held = work('commitments', 1, 'pending');
  db.prepare('INSERT INTO work_holds (work_item_id, task, principal_id, code, at) VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)').run(held, 'commitments', chatgpt.id, 'status_unknown', at(1.2), held, 'commitments', chatgpt.id, 'too_long', at(1.1));
  const done = db.prepare("SELECT id FROM work_items WHERE is_fixture = 0 AND status = 'done' ORDER BY completed_at DESC LIMIT 12").all();
  for (const [i, w] of done.entries()) db.prepare('INSERT INTO work_submissions (id, work_item_id, principal_id, outcome, errors, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(newId('sub'), w.id, chatgpt.id, i === 3 ? 'rejected' : 'accepted', i === 3 ? JSON.stringify(['A citation was not one of the records.']) : null, at(1 + i * 0.1));
  db.prepare('INSERT INTO worker_notes (principal_id, summary, at) VALUES (?, ?, ?)').run(chatgpt.id, 'Did 11 items. Set aside one commitments reading: the record cuts off before the outcome.', at(0.9));
  for (let i = 1; i <= 6; i++) rec(`Summary ${i}: launch planning`, `The team agreed to launch on 12 May. Pricing stays at a one-time fee. Open item ${i}: confirm the venue.`, 'derived', { originPrincipalId: chatgpt.id });
  db.prepare("INSERT INTO screen_log (task, record_id, outcome, at) VALUES ('conflicts', ?, 'skipped', ?), ('conflicts', ?, 'skipped', ?), ('conflicts', ?, 'audit', ?)").run(src, at(2), src, at(3), src, at(4));
}

/** Fictional findings for Operations → Graph health: a contradiction, near-duplicate people and projects, an orphan. */
function seedHealth() {
  const day = 86_400_000;
  const mk = (title, project, extra = {}) =>
    insertRecord(db, { kind: 'source', type: 'note', title: `[FIXTURE] ${title}`, source: 'manual', project, bodyMd: `Fictional note: ${title}.`, originKind: 'owner', reviewState: 'confirmed', isFixture: true, ...extra });
  const a = mk('Lantern launch is in June', 'lantern-meetings');
  const b = mk('Lantern launch moved to May', 'lantern-meetings');
  addEdge(db, a, b, 'contradicts', { origin: 'owner', principalId: chatgpt.id, confidence: 0.85, evidence: 'One says June, the other May.' });
  mk('Lantern meeting follow-up', 'Lantern Meetings');
  const lone = mk('Packing list for the trip', null);
  db.prepare('UPDATE records SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 5 * day).toISOString(), lone);
  const ent = db.prepare("INSERT INTO entities (id, kind, name, owner_set, created_at, updated_at) VALUES (?, ?, ?, 0, 'x', 'x')");
  const alias = db.prepare('INSERT OR IGNORE INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES (?, tb_namekey(?), ?, ?)');
  for (const [id, kind, name] of [
    ['ent_demo_sam', 'person', 'Sam Rivera'],
    ['ent_demo_samuel', 'person', 'Samuel Rivera'],
    ['ent_demo_harbour', 'organization', 'Harbour Data'],
    ['ent_demo_harbor', 'organization', 'Harbor Data'],
  ]) {
    ent.run(id, kind, name);
    alias.run(kind, name, name, id);
  }
}

/** Two fictional bots, onboarded: a ChatGPT dot with a written index, and a Grok Bot waiting to connect. */
function seedBots() {
  const bot = (name, platform, preset, purpose, brief) => {
    const p = createPrincipal(db, { kind: 'agent', name, team: platform === 'grok-bot' ? 'outreach' : null });
    setPrincipalPolicy(db, p.id, p.team, JSON.stringify(presetPolicy(preset, `${name} inbox`, true)));
    saveProfile(db, p.id, { platform, purpose, index_brief: brief });
    return p;
  };
  const nova = bot('Nova', 'chatgpt-dot', 'personal', 'Personal agent: keeps track of projects, people and commitments.', 'Map active projects, people and open commitments.');
  const wren = bot('Wren', 'grok-bot', 'outreach', 'Outreach on X for the Tide app.', 'Focus on what we offer, who it is for and approved talking points.');
  setConnectWindow(db, wren.id, 30);
  const fresh = getPrincipal(db, nova.id);
  db.prepare(
    'INSERT INTO bot_indexes (id, principal_id, work_item_id, title, body_md, input_ids, basis, model_reported, playbook_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    newId('bix'),
    nova.id,
    newId('wrk'),
    'TensorBank index for Nova',
    "## What's here\nNotes, decisions and summaries for two fictional projects: **Lantern** (a status page) and **Tide** (a tides app).\n\n## Topics\n- **Lantern**: the static status page, its layout and launch.\n- **Tide**: competitor research and pricing.\n\n## How to find more\n- `project:Lantern launch`: launch notes and the DNS checklist.\n- `type:decision`: decisions the owner confirmed.",
    '[]',
    indexBasis(db, fresh),
    'gpt-demo',
    1,
    new Date(Date.now() - 3 * 3600_000).toISOString(),
  );
}

/** Synthetic, fictional records shaped like a real memory bank, so the graph can be judged at scale. */
function seedGraph(count) {
  let s = 0x9e3779b9;
  const rnd = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const DAY = 86_400_000;
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const projects = [
    { name: 'lantern-meetings', label: 'Lantern', w: 16, topics: ['DNS cutover', 'status page', 'uptime checks', 'incident review', 'email alerts', 'CDN caching', 'rollback plan'] },
    { name: 'tide-research', label: 'Tide', w: 14, topics: ['tide charts', 'home widget', 'pricing', 'onboarding', 'offline mode', 'harbour data'] },
    { name: 'orchard-crm', label: 'Orchard', w: 12, topics: ['pipeline stages', 'CSV import', 'dedupe', 'email sync', 'quotes'] },
    { name: 'atlas-infra', label: 'Atlas', w: 12, topics: ['backups', 'TLS renewal', 'Postgres upgrade', 'disk alerts', 'firewall', 'cost review'] },
    { name: 'quill-notes', label: 'Quill', w: 9, topics: ['editor', 'markdown export', 'sync conflicts', 'tagging'] },
    { name: 'harbor-billing', label: 'Harbor', w: 9, topics: ['invoices', 'VAT rules', 'refunds', 'webhooks', 'dunning'] },
    { name: 'sprout-garden', label: 'Sprout', w: 7, topics: ['seed planner', 'frost dates', 'watering', 'compost'] },
    { name: 'nebula-docs', label: 'Nebula', w: 6, topics: ['style guide', 'API reference', 'diagrams'] },
    { name: null, label: null, w: 8, topics: ['reading list', 'ideas', 'travel', 'running', 'books'] },
  ];
  const totalW = projects.reduce((a, p) => a + p.w, 0);
  const pickProject = () => {
    let r = rnd() * totalW;
    for (const p of projects) if ((r -= p.w) <= 0) return p;
    return projects[0];
  };
  const SOURCE_TYPES = [
    ['conversation', 'claude-code', 'session'],
    ['conversation', 'chatgpt', 'chat'],
    ['note', 'manual', 'notes'],
    ['decision', 'manual', 'decision'],
    ['meeting', 'gdrive', 'meeting notes'],
    ['document', 'gdrive', 'spec'],
    ['research', 'web', 'research'],
    ['email', 'email', 'thread'],
  ];
  const SUFFIX = ['checklist', 'plan', 'retro', 'questions', 'follow-up', 'draft', 'findings', 'options', 'v2', 'notes'];
  const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);

  const recs = [];
  // A link the registry refuses (a random pick that would make a circle, say) is simply left out.
  const link = (s, d, rel, by) => {
    try {
      addEdge(db, s, d, rel, by);
    } catch {
      /* refused */
    }
  };
  const update = db.prepare('UPDATE records SET source_created_at = ?, created_at = ?, updated_at = ?, stale = ?, pinned = ? WHERE id = ?');
  const nSource = Math.round(count * 0.84);
  db.transaction(() => {
    for (let k = 0; k < nSource; k++) {
      const p = pickProject();
      const topic = pick(p.topics);
      const [type, source, noun] = pick(SOURCE_TYPES);
      const owner = (type === 'note' || type === 'decision') && rnd() < 0.7;
      const agent = !owner && rnd() < 0.06;
      const title = `[FIXTURE] ${p.label ? `${p.label}: ` : ''}${cap(topic)} ${agent ? 'preference' : rnd() < 0.5 ? noun : pick(SUFFIX)}`;
      const id = insertRecord(db, {
        kind: 'source',
        type: agent ? 'preference' : type,
        title,
        project: p.name,
        source: agent ? 'mcp' : source,
        bodyMd: `Fictional ${type} about ${topic}${p.label ? ` for ${p.label}` : ''}.\n\n- One point.\n- ${'Another detail. '.repeat(1 + Math.floor(rnd() * 30))}`,
        originKind: owner ? 'owner' : agent ? 'agent' : 'source',
        reviewState: owner ? 'confirmed' : agent ? (rnd() < 0.5 ? 'unreviewed' : 'confirmed') : 'unreviewed',
        isFixture: true,
      });
      const age = 430 * Math.pow(rnd(), 1.7) * DAY;
      const created = now - age - rnd() * DAY;
      const updated = rnd() < 0.14 ? now - rnd() * 12 * DAY : created + rnd() * age * 0.3;
      recs.push({ id, p, topic, type, created, updated, derived: false });
    }
    // AI summaries derived from a handful of sources on the same topic.
    for (let k = nSource; k < count; k++) {
      const base = pick(recs.filter((r) => !r.derived));
      const pool = recs.filter((r) => !r.derived && r.p === base.p && r.topic === base.topic);
      const srcs = [...new Set([base, ...Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => pick(pool))])];
      const latest = Math.max(...srcs.map((r) => r.created));
      const created = Math.min(now - DAY * 0.5, latest + rnd() * 20 * DAY);
      const review = pick(['unreviewed', 'unreviewed', 'unreviewed', 'suggested', 'confirmed', 'confirmed', 'disputed']);
      const id = insertRecord(db, {
        kind: 'derived',
        type: 'summary',
        title: `[FIXTURE] ${base.p.label ? `${base.p.label}: ` : ''}${cap(base.topic)} summary`,
        project: base.p.name,
        source: 'chatgpt',
        bodyMd: `## Key points\n- A fictional summary of ${srcs.length} records about ${base.topic}.`,
        originKind: 'ai',
        originPrincipalId: chatgpt.id,
        reviewState: review,
        isFixture: true,
      });
      const stale = (srcs.some((r) => r.updated > created) && rnd() < 0.3) || rnd() < 0.03;
      const updated = rnd() < 0.2 ? now - rnd() * 8 * DAY : created + rnd() * 3 * DAY;
      const rec = { id, p: base.p, topic: base.topic, type: 'summary', created, updated, derived: true, stale };
      recs.push(rec);
      for (const r of srcs) link(id, r.id, 'derived_from', { origin: 'system' });
    }
    for (const r of recs) update.run(iso(r.created), iso(r.created), iso(Math.max(r.updated, r.created)), r.stale ? 1 : 0, rnd() < 0.02 ? 1 : 0, r.id);

    // Explicit links and meaning-based neighbours, mostly within a topic, sometimes across projects.
    const byTopic = new Map();
    const byProject = new Map();
    for (const r of recs) {
      const tk = `${r.p.name}|${r.topic}`;
      byTopic.set(tk, [...(byTopic.get(tk) ?? []), r]);
      byProject.set(r.p.name, [...(byProject.get(r.p.name) ?? []), r]);
    }
    const nb = db.prepare('INSERT OR IGNORE INTO record_neighbors (record_id, neighbor_id, sim) VALUES (?, ?, ?)');
    for (const r of recs) {
      const same = byTopic.get(`${r.p.name}|${r.topic}`).filter((o) => o !== r);
      const proj = byProject.get(r.p.name).filter((o) => o !== r && o.topic !== r.topic);
      if (!r.derived && same.length && rnd() < 0.3) link(r.id, pick(same).id, 'relates_to', rnd() < 0.4 ? { origin: 'owner' } : { origin: 'agent', principalId: chatgpt.id, confidence: 0.5 + rnd() * 0.4 });
      if ((r.type === 'decision' || r.type === 'note') && rnd() < 0.45) {
        const docs = byProject.get(r.p.name).filter((o) => o.type === 'document' || o.type === 'research');
        if (docs.length) link(r.id, pick(docs).id, 'cites', { origin: 'source' });
      }
      if (!r.derived && same.length && rnd() < 0.05) {
        const older = same.filter((o) => o.created < r.created && !o.derived);
        if (older.length) link(r.id, pick(older).id, 'supersedes', { origin: 'owner' });
      }
      if (rnd() < 0.025) link(r.id, pick(recs).id, 'relates_to', { origin: 'ai', principalId: chatgpt.id });
      if (!r.derived && same.length && rnd() < 0.01) link(r.id, pick(same).id, 'contradicts', { origin: 'owner', evidence: 'Fictional: the two disagree on the date.' });
      const k = 2 + Math.floor(rnd() * 3);
      for (let j = 0; j < k; j++) {
        const roll = rnd();
        const other = roll < 0.72 && same.length ? pick(same) : roll < 0.94 && proj.length ? pick(proj) : pick(recs);
        if (other === r) continue;
        const sim = other.topic === r.topic && other.p === r.p ? 0.74 + rnd() * 0.22 : other.p === r.p ? 0.64 + rnd() * 0.14 : 0.62 + rnd() * 0.07;
        nb.run(r.id, other.id, Math.round(sim * 1000) / 1000);
      }
    }

    // A few topics, as if made with the lasso; one went stale when a member changed.
    const groups = [...byTopic.values()].filter((g) => g.length >= 6).sort((a, b) => b.length - a.length);
    const names = ['Launch readiness', 'Pricing decisions', 'Sync reliability', 'Backup strategy', 'Onboarding flow'];
    groups.slice(0, 4).forEach((g, k) => {
      const id = newId('nod');
      const at = iso(now - (20 - k * 4) * DAY);
      const synth = g.find((r) => r.derived);
      db.prepare("INSERT INTO nodes (id, title, kind, synthesis_record_id, stale, created_at, updated_at) VALUES (?, ?, 'topic', ?, ?, ?, ?)").run(id, `[FIXTURE] ${names[k]}`, synth?.id ?? null, k === 1 ? 1 : 0, at, at);
      const ins = db.prepare("INSERT INTO node_members (node_id, record_id, added_by, created_at) VALUES (?, ?, 'owner', ?)");
      for (const r of g.slice(0, 26)) ins.run(id, r.id, at);
    });
  })();
  console.log(`seeded ${recs.length} synthetic graph records`);
}

const { token } = createSession(db, { ip: '127.0.0.1', userAgent: 'demo' });
const app = express();
// Started by e2e/hc.sh: which worktree and build this demo is ("<worktree> <fingerprint>"), so the harness never takes
// another candidate's demo, or one built from older sources, for its own (QC418-4).
if (process.env.DEMO_HC_ID) app.get('/__hc/id', (_req, res) => res.type('text/plain').send(process.env.DEMO_HC_ID));
app.use((req, _res, next) => {
  if (!req.headers.authorization && !process.env.DEMO_LOGIN) req.headers.authorization = `Bearer ${token}`;
  next();
});
app.use(createAdminApp({ config, db, oauth: new OAuthService(db, config) }));
const server = app.listen(port, '127.0.0.1', () => console.log(`demo admin on http://127.0.0.1:${port} (data in ${dir})`));
const stop = () => {
  server.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
setTimeout(stop, Number(process.env.DEMO_TTL_SEC ?? 900) * 1000).unref();

/** Fictional commitments and decisions on fixture records (as ChatGPT would read them). */
function seedCommitments() {
  const recs = db.prepare("SELECT id, title, project FROM records WHERE is_fixture = 1 AND kind = 'source' ORDER BY created_at").all();
  const day = (n) => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10);
  const items = [
    ['commitment', 'Send the Lantern launch retro to the team', 'me', day(-1), null, 'I will send the retro notes to the team'],
    ['commitment', 'Add DNS propagation to the launch checklist', 'me', day(2), null, 'a DNS checklist was added'],
    ['commitment', 'Review the Tide pricing page copy', 'Ana', day(5), null, 'Ana will review the pricing copy'],
    ['commitment', 'Scope email alerts for next quarter', 'me', null, null, 'Email alerts are scoped for next quarter'],
    ['decision', 'Use a static status page rebuilt every five minutes', 'me', null, 'Cheaper and survives the API being down.', 'static status page'],
    ['decision', 'Tide: free with one ad plus a $4.99 one-time upgrade', 'me', null, 'Users dislike subscriptions.', 'one-time upgrade'],
  ];
  const now = new Date().toISOString();
  items.forEach(([kind, text, who, due, why, quote], i) => {
    const r = recs[i % recs.length];
    db.prepare(
      `INSERT INTO commitments (id, kind, text, who, due_date, why, quote, source_record_id, result_record_id, project, status, owner_set, fingerprint, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'open', 0, ?, ?, ?)`,
    ).run(newId('cmt'), kind, text, who, due, why, quote, r.id, r.project, newId('fp'), now, now);
  });
}

/** Fictional people and organizations on fixture records. */
function seedPeople() {
  const recs = db.prepare("SELECT id, title FROM records WHERE is_fixture = 1 AND kind = 'source' ORDER BY created_at").all();
  const people = [
    { kind: 'person', name: 'Ana Ruiz', role: 'Design lead', organization: 'Lantern', quote: 'Ana' },
    { kind: 'person', name: 'Bo Chen', role: 'Runs the Tide user interviews', quote: 'Bo' },
    { kind: 'organization', name: 'Harbor Tides Co.', role: 'Competitor', quote: 'Harbor' },
    { kind: 'person', name: 'Mia Patel', role: 'On-call engineer', quote: 'Mia' },
  ];
  recs.forEach((r, i) => afterPeople(db, r.id, null, people.filter((_, k) => (i + k) % 2 === 0 || k === 0)));
}

/** A fictional watched question with a few hits. */
function seedWatches() {
  const recs = db.prepare("SELECT id FROM records WHERE is_fixture = 1 AND kind = 'source' AND title LIKE '%Lantern%' ORDER BY created_at").all();
  const now = new Date().toISOString();
  const earlier = new Date(Date.now() - 86400_000).toISOString();
  db.prepare("INSERT INTO watches (id, question, project, active, created_at, checked_at, seen_at) VALUES ('wch_demo', 'Anything new about the Lantern launch?', NULL, 1, ?, ?, ?)").run(earlier, now, earlier);
  recs.slice(0, 3).forEach((r) => db.prepare('INSERT INTO watch_hits (watch_id, record_id, found_at) VALUES (?, ?, ?)').run('wch_demo', r.id, now));
  db.prepare("INSERT INTO watches (id, question, project, active, created_at, checked_at, seen_at) VALUES ('wch_demo2', 'Tide pricing feedback', 'tide-research', 1, ?, ?, ?)").run(earlier, now, now);
}

/** A fictional morning briefing. */
function seedBriefing() {
  const recs = db.prepare("SELECT id FROM records WHERE is_fixture = 1 AND kind = 'source' ORDER BY created_at").all();
  insertRecord(db, {
    kind: 'derived',
    type: 'briefing',
    title: `Morning briefing: ${new Date().toISOString().slice(0, 10)}`,
    source: 'chatgpt',
    bodyMd: `## Needs you\n- The Lantern launch retro is **overdue**: send it to the team [${recs[0].id}].\n- Ana is reviewing the Tide pricing copy, due Thursday [${recs[1].id}].\n\n## Moved forward\n**Lantern**\n- The static status page shipped; a DNS checklist was added after the two-day slip [${recs[2].id}].\n\n**Tide**\n- Interviews point to a one-time upgrade over a subscription [${recs[3].id}].\n\n## Watching\n- *Anything new about the Lantern launch?* Three records turned up.`,
    originKind: 'ai',
    reviewState: 'unreviewed',
    isFixture: true,
  });
}

/** A fictional calendar with a few events today and tomorrow (Today's "Coming up"). */
function seedCalendar() {
  const at = new Date().toISOString();
  db.prepare("INSERT INTO calendars (calendar_id, name, project, collect, bots, events, synced_at, full_at, updated_at) VALUES ('demo@example.test', 'Work', NULL, 1, 0, 3, ?, ?, ?)").run(at, at, at);
  const hour = (h) => new Date(Date.now() + h * 3600_000);
  [
    ['ev1', '[FIXTURE] Lantern retro', hour(2), 'Room 4', 'Ana Ruiz <ana@example.test>: accepted'],
    ['ev2', '[FIXTURE] Tide pricing review', hour(20), 'Video call', 'Bo Chen <bo@example.test>: tentative'],
    ['ev3', '[FIXTURE] Weekly planning', hour(26), 'Office', 'Ana Ruiz <ana@example.test>: accepted'],
  ].forEach(([id, title, start, where, who]) => {
    const end = new Date(start.getTime() + 3600_000);
    const r = ingestSourceItem(db, {
      source: 'gcal',
      sourceRef: `demo@example.test/${id}`,
      type: 'event',
      title,
      bodyMd: `**When:** ${start.toISOString()} to ${end.toISOString()}\n**Where:** ${where}\n**Calendar:** Work\n**Attendees:** ${who}\n`,
      tags: ['calendar', 'owner-only'],
      sourceCreatedAt: start.toISOString(),
      isFixture: true,
    });
    db.prepare("INSERT INTO calendar_events (event_key, calendar_id, record_id, start_at, end_at, all_day, status, updated_at) VALUES (?, 'demo@example.test', ?, ?, ?, 0, 'confirmed', ?)").run(`demo@example.test/${id}`, r.recordId, start.toISOString(), end.toISOString(), at);
  });
}

/** A fictional retention rule. */
function seedRetention() {
  db.prepare("INSERT INTO retention_rules (id, field, value, days, action, active, created_at) VALUES ('ret_demo', 'tag', 'scratch', 90, 'archive', 1, ?)").run(new Date().toISOString());
}
