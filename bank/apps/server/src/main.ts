import { promotedSource } from './evals.js';
import { setPromotedPlaybooks } from './playbooks.js';
import type { Server } from 'node:http';
import { createAdminApp } from './admin/app.js';
import { cleanupSessions } from './admin/sessions.js';
import { guarded } from './periodic.js';
import { markEarlierCancellations } from './google/calendar.js';
import { createPublicApp } from './app.js';
import { OAuthService } from './auth/oauth.js';
import { scheduleIndexes } from './botindex.js';
import { scheduleBriefs, scheduleDigests } from './digests.js';
import { registerLessonHooks, releaseProposals, scheduleLessons } from './lessons.js';
import { progressJobRuns, pruneJobRuns, registerJobKind } from './jobs.js';
import { scheduleCommitments } from './commitments.js';
import { queueScheduledBriefing } from './briefings.js';
import { ensureSystemSchedules, pruneRuns, registerScheduleKind, retryTick, tick } from './scheduler.js';
import { pruneDeliveries } from './wake.js';
import { checkEvents, pruneSubscriptions, registerEventRoute } from './events.js';
import { pruneProvided } from './provided.js';
import { pruneHandoffs } from './handoffs.js';
import { scheduleVoiceDistills } from './voice.js';
import { checkWatches } from './watches.js';
import { applyRetention } from './retention.js';
import { citeFromOriginals } from './maintenance.js';
import { purgeDeletions } from './deletion.js';
import { applyPendingRestore, finishRestore } from './restore.js';
import { holdServerLock } from './banklock.js';
import { createDeviceApp } from './device-app.js';
import { sweepPrewarmScratch } from './prewarm.js';
import { recordToolsRevision } from './toolsrev.js';
import { setSetting } from './settings.js';
import { audit } from './audit.js';
import { GOOGLE_SYNC_MS, googleSync, sealKey } from './google/index.js';
import { openRouterRun } from './openrouter.js';
import { pruneLab } from './lab.js';
import { checkTriggers } from './triggers.js';
import { apiFor, githubSync } from './github.js';
import { checkPresses } from './docpress.js';
import { claimRun } from './sources.js';
import { integrityIfDue } from './ops.js';
import { scheduleConflictChecks } from './review.js';
import { configureSearch } from './search/search.js';
import { safeErrorText } from './secrets.js';
import { allowTailnetHosts } from './safefetch.js';
import { loadConfig } from './config.js';
import { openDb } from './db/db.js';
import { SERVER_VERSION } from './version.js';
import { loadEmbedder } from './vectors/embedder.js';
import { VectorIndex } from './vectors/index.js';
import { squareInheritedFd } from './square/mode.js'; // TensorSquare fork (docs/fork-ledger.md)
import { squareOrLocalEmbedder } from './square/embed.js'; // TensorSquare fork (docs/fork-ledger.md)
import { squareRequestTimeout } from './square/gate.js'; // TensorSquare fork (docs/fork-ledger.md)
import { squareWakes } from './square/wake.js'; // TensorSquare fork (docs/fork-ledger.md)

const config = loadConfig();
// Tailnet machines an owner's webhook trigger may call (safefetch.ts), as configured.
allowTailnetHosts(config.tailnetWebhookHosts);
squareWakes(); // TensorSquare fork (docs/fork-ledger.md): in Square mode the Square wakes agents (B18)
// One service per data folder, for its whole life (banklock.ts): taken before a pending restore is even looked at.
holdServerLock(config);
// A restore the owner asked for (Operations → Restore) is put in place before the database is opened (restore.ts).
const restored = applyPendingRestore(config);
if (restored && 'deferred' in restored) {
  // Another process has the bank open: started again in a few seconds (systemd), until it has finished.
  console.error(JSON.stringify({ level: 'info', msg: 'restore waiting', reason: restored.deferred }));
  process.exit(75);
}
const db = openDb(config.dbFile, { backupDir: config.backupsDir });
// What an earlier version's batch checker left on disk (prewarm.ts): gone before anything is served.
sweepPrewarmScratch(config.dataDir);
// Playbook versions the owner promoted from an evaluation (evals.ts) are used while newer than the files.
setPromotedPlaybooks(promotedSource(db));
if (restored && 'journal' in restored) {
  // Paused, credentials and access rules from the earlier bank, deletions made again; before anything is served. If
  // it fails, the service doesn't start (the next start runs it again).
  const report = finishRestore(db, config, restored.journal);
  restored.release();
  audit(db, { actor: 'owner', action: 'backup.restore', outcome: 'ok', detail: { file: report.backup_file, records: report.records, deletions_reapplied: report.deletions_reapplied } });
  console.log(JSON.stringify({ level: 'info', msg: 'restore put in place', file: report.backup_file }));
} else if (restored && 'error' in restored) {
  setSetting(db, 'restore.error', JSON.stringify({ at: new Date().toISOString(), error: restored.error }));
  audit(db, { actor: 'owner', action: 'backup.restore', outcome: 'error', detail: { error: restored.error } });
  console.error(JSON.stringify({ level: 'error', msg: 'restore not put in place', error: restored.error }));
}
configureSearch(config.searchTuning);
const oauth = new OAuthService(db, config);
const vectors = new VectorIndex(db, config);
const deps = { config, db, oauth, vectors };
// The tools as clients are given them, fingerprinted: a change is dated, so connections that haven't read them since
// (a ChatGPT connector to refresh) are shown so (toolsrev.ts). In the background; nothing waits on it.
void recordToolsRevision(deps).catch((err) => console.error(JSON.stringify({ level: 'error', msg: 'tools fingerprint failed', error: safeErrorText(err) })));
// Loads the local embedding model in the background; search is keyword-only until it's ready.
if (config.vectors) {
  void vectors.start(() => squareOrLocalEmbedder(config)).then(() => { // TensorSquare fork (docs/fork-ledger.md)
    if (vectors.state === 'ready') console.log(JSON.stringify({ level: 'info', msg: 'vector index ready', model: vectors.model }));
  });
}

function listen(name: string, app: ReturnType<typeof createPublicApp>, host: string, port: number): Server {
  const fd = squareInheritedFd(port); // TensorSquare fork (docs/fork-ledger.md)
  if (fd !== null) return squareRequestTimeout(app.listen({ fd }, () => console.log(JSON.stringify({ level: 'info', msg: `${name} listening`, version: SERVER_VERSION, listen: `systemd socket ${port}` })))); // TensorSquare fork (docs/fork-ledger.md)
  return squareRequestTimeout( // TensorSquare fork (docs/fork-ledger.md): in Square mode without sockets too (QC65-9)
    app.listen(port, host, () => {
      console.log(JSON.stringify({ level: 'info', msg: `${name} listening`, version: SERVER_VERSION, listen: `${host}:${port}` }));
    }),
  ); // TensorSquare fork (docs/fork-ledger.md)
}

const servers: Server[] = [listen('admin GUI', createAdminApp(deps), config.adminHost, config.adminPort)];

/**
 * Every background timer, registered here so shutdown stops them all (CQ343-3): once stopping, a timer that still fires
 * runs nothing. `first`: the first run, in ms (null: none before the first interval); `interval`: then every so often.
 */
const timers: NodeJS.Timeout[] = [];
let stopping = false;
function every(first: number | null, interval: number | null, run: () => void): void {
  const go = () => {
    if (!stopping) run();
  };
  if (first !== null) timers.push(setTimeout(go, first).unref());
  if (interval !== null) timers.push(setInterval(go, interval).unref());
}

// Dependencies named only in stored originals are in place before any app is served (later ones: as
// originals arrive, and the periodic scan below). Until the scan has run, the public side (MCP and
// OAuth) doesn't start: it is tried again every minute; the admin GUI works meanwhile.
function startPublic(): void {
  try {
    const n = citeFromOriginals(db, config.artifactsDir);
    if (n) console.log(JSON.stringify({ level: 'info', msg: 'dependencies from originals', count: n }));
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'original citation scan failed; apps are not served until it succeeds', error: safeErrorText(err) }));
    every(60_000, null, startPublic);
    return;
  }
  servers.push(listen('public (MCP + OAuth)', createPublicApp(deps), config.listenHost, config.publicPort));
}
startPublic();

// The device listener (device-app.ts): only once this server's private-network (Tailscale) address is configured
// (TB_DEVICE_HOST). If that address isn't up yet (Tailscale starting), it is tried again every minute.
function startDevices(): void {
  if (!config.deviceHost) return;
  const s = createDeviceApp(deps).listen(config.devicePort, config.deviceHost, () => {
    console.log(JSON.stringify({ level: 'info', msg: 'device listener listening', listen: `${config.deviceHost}:${config.devicePort}` }));
  });
  s.on('error', (err) => {
    console.error(JSON.stringify({ level: 'error', msg: 'device listener not started; trying again in a minute', error: safeErrorText(err) }));
    every(60_000, null, startDevices);
  });
  s.on('listening', () => servers.push(s));
}
startDevices();

/**
 * Queues the AI work that keeps TensorBank navigable (picked up by the scheduled ChatGPT task):
 * digests of long records, contradiction checks, bot indexes, commitments and voice guides (project briefs are their
 * own schedule, below).
 * Run by the built-in "Queue AI work" schedule (scheduler.ts). Returns how many items were queued, and the failures.
 */
function indexes(): { queued: number; failed: string[] } {
  // First: what is planned below reads a cancelled event as cancelled.
  guarded('calendar cancellations', () => markEarlierCancellations(db));
  let total = 0;
  const failed: string[] = [];
  for (const [name, run] of [
    ['digests', scheduleDigests],
    ['contradiction checks', scheduleConflictChecks],
    ['bot indexes', scheduleIndexes],
    ['commitments', scheduleCommitments],
    ['voice guides', scheduleVoiceDistills],
  ] as const) {
    try {
      const queued = run(db);
      total += queued.length;
      if (queued.length) console.log(JSON.stringify({ level: 'info', msg: `${name} queued`, count: queued.length }));
    } catch (err) {
      failed.push(name);
      console.log(JSON.stringify({ level: 'error', msg: `${name} scheduling failed`, error: safeErrorText(err) }));
    }
  }
  return { queued: total, failed };
}

// TensorBank's own time-based work, as built-in schedules (Operations → Schedules: their times can be changed, and each
// paused). Watched questions by words and meaning, so after the vector index is up.
registerScheduleKind({
  kind: 'ai.queue',
  label: 'Queue AI work',
  run: () => {
    const r = indexes();
    const detail = `${r.queued} item${r.queued === 1 ? '' : 's'} queued${r.failed.length ? `; failed: ${r.failed.join(', ')}` : ''}.`;
    return { state: r.failed.length ? 'failed' : r.queued ? 'finished' : 'skipped', detail: r.queued || r.failed.length ? detail : 'Nothing new to queue.' };
  },
});
registerScheduleKind({
  kind: 'watches',
  label: 'Check watched questions',
  run: async () => {
    const n = await checkWatches(db, vectors);
    return { state: n ? 'finished' : 'skipped', detail: n ? `${n} answer${n === 1 ? '' : 's'} queued.` : 'Nothing new.' };
  },
});
// The owner's edits of what AI and bots wrote are kept as corrections (lessons.ts).
registerLessonHooks();
// Repeatable jobs (jobs.ts, E): each job's own schedule, run within its standing grant.
registerJobKind(vectors);
// Lessons from the owner's corrections (lessons.ts, D): once a day, the day's proposals shown and a batch of
// corrections queued for ChatGPT to learn from.
registerScheduleKind({
  kind: 'lessons.learn',
  label: 'Learn from corrections',
  run: () => {
    const shown = releaseProposals(db);
    const queued = scheduleLessons(db);
    const said = [queued ? 'A batch of corrections queued.' : '', shown ? `${shown} lesson${shown === 1 ? '' : 's'} shown for review.` : ''].filter(Boolean).join(' ');
    return { state: queued || shown ? 'finished' : 'skipped', detail: said || 'No new corrections, or learning is off.' };
  },
});
// Project briefs (digests.ts, J): their own schedule, so the owner can time or pause them apart from the rest.
registerScheduleKind({
  kind: 'briefs.refresh',
  label: 'Refresh project briefs',
  run: () => {
    const n = scheduleBriefs(db).length;
    return { state: n ? 'finished' : 'skipped', detail: n ? `${n} brief${n === 1 ? '' : 's'} queued.` : 'Every brief is up to date, or waiting for its digests.' };
  },
});
for (const kind of ['morning', 'weekly'] as const) {
  registerScheduleKind({
    kind: `briefing.${kind}`,
    label: kind === 'morning' ? 'Queue the morning briefing' : 'Queue the weekly review',
    run: (_db, ctx) => {
      const id = queueScheduledBriefing(db, kind, ctx.dueMs, ctx.timeZone);
      return id ? { state: 'finished', detail: `Queued for ${ctx.timeZone === 'UTC' ? 'the UTC day' : 'the day'} it fell due.` } : { state: 'skipped', detail: 'Nothing changed, or it is already queued or done.' };
    },
  });
}
ensureSystemSchedules(db, [
  { id: 'sys.ai-queue', kind: 'ai.queue', name: 'Queue AI work', rule: { type: 'interval', minutes: 60 }, firstAfterMs: 60_000 },
  { id: 'sys.watches', kind: 'watches', name: 'Check watched questions', rule: { type: 'interval', minutes: 60 }, firstAfterMs: 3 * 60_000 },
  { id: 'sys.briefs', kind: 'briefs.refresh', name: 'Refresh project briefs', rule: { type: 'interval', minutes: 60 }, firstAfterMs: 2 * 60_000 },
  { id: 'sys.lessons', kind: 'lessons.learn', name: 'Learn from corrections', rule: { type: 'daily', at: '06:30' } },
  { id: 'sys.briefing-morning', kind: 'briefing.morning', name: 'Morning briefing', rule: { type: 'daily', at: '06:00' } },
  { id: 'sys.briefing-weekly', kind: 'briefing.weekly', name: 'Weekly review', rule: { type: 'daily', at: '06:00', days: [1] } },
]);
// The scheduler's minute (scheduler.ts): runs moved along, and whatever is due. Wake retries on their own minute, so a
// slow receiver never makes a schedule late.
every(30_000, 60_000, () => {
  void tick(db, { sealKey: () => sealKey(config), playbooksDir: config.playbooksDir }).catch((err: unknown) =>
    console.error(JSON.stringify({ level: 'error', msg: 'scheduler tick failed', error: safeErrorText(err) })),
  );
});
every(45_000, 60_000, () => {
  void retryTick(db, { sealKey: () => sealKey(config), playbooksDir: config.playbooksDir }).catch((err: unknown) =>
    console.error(JSON.stringify({ level: 'error', msg: 'wake retries failed', error: safeErrorText(err) })),
  );
});
// MCP Events (events.ts): each minute, every live subscription whose event happened is sent it.
registerEventRoute({ playbooksDir: config.playbooksDir });
every(50_000, 60_000, () => {
  void checkEvents(db, { sealKey: () => sealKey(config), playbooksDir: config.playbooksDir }).catch((err: unknown) =>
    console.error(JSON.stringify({ level: 'error', msg: 'event check failed', error: safeErrorText(err) })),
  );
});

every(null, 60 * 60_000, () => {
  // Each on its own: one failing (the database busy) is logged and tried next hour, and the others still run.
  guarded('oauth cleanup', () => oauth.cleanup());
  guarded('session cleanup', () => cleanupSessions(db));
  guarded('integrity check', checks);
  guarded('model lab cleanup', () => pruneLab(db));
  guarded('schedule runs cleanup', () => pruneRuns(db));
  guarded('wake log cleanup', () => pruneDeliveries(db));
  guarded('event subscriptions cleanup', () => pruneSubscriptions(db));
  guarded('provided cleanup', () => pruneProvided(db));
  guarded('handoffs cleanup', () => pruneHandoffs(db));
  guarded('repeatable job runs', () => progressJobRuns(db));
  guarded('repeatable job history', () => pruneJobRuns(db));
});

/** The daily integrity check (ops.ts), with audit-log retention; its outcome is an alert in the app. */
function checks(): void {
  try {
    integrityIfDue(db, config);
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'integrity check failed to run', error: safeErrorText(err) }));
  }
}
every(5 * 60_000, null, checks);

// Gmail and Drive, once Google is connected (Import → Google): every 15 minutes (DEC-01).
function google(): void {
  try {
    void googleSync(db, config)?.catch(() => {});
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'google sync not started', error: safeErrorText(err) }));
  }
}
every(2 * 60_000, GOOGLE_SYNC_MS, google);

// Retention rules (retention.ts): hourly, a few hundred records at a time.
function retention(): void {
  try {
    const n = applyRetention(db);
    if (n) console.log(JSON.stringify({ level: 'info', msg: 'retention applied', count: n }));
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'retention failed', error: safeErrorText(err) }));
  }
}
every(5 * 60_000, 60 * 60_000, retention);

// Dependencies named in stored originals (maintenance.ts citeFromOriginals): each original read once.
function originalCitations(): void {
  try {
    const n = citeFromOriginals(db, config.artifactsDir);
    if (n) console.log(JSON.stringify({ level: 'info', msg: 'dependencies from originals', count: n }));
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'original citation scan failed', error: safeErrorText(err) }));
  }
}
// The OpenRouter worker (openrouter.ts), once the owner turns it on: checked every 5 minutes, runs as often as set.
function openRouter(): void {
  void openRouterRun(db, { sealKey: () => sealKey(config), playbooksDir: config.playbooksDir, onAccepted: () => vectors.nudge() })
    .then((r) => r.ran && console.log(JSON.stringify({ level: 'info', msg: 'openrouter run', accepted: r.accepted, rejected: r.rejected, errors: r.errors, stopped: r.stopped })))
    .catch((err: unknown) => console.error(JSON.stringify({ level: 'error', msg: 'openrouter run failed', error: safeErrorText(err) })));
}
every(4 * 60_000, 5 * 60_000, openRouter);

// Work triggers (triggers.ts): webhooks that wake a worker when work waits for it, checked every 5 minutes.
function triggers(): void {
  void checkTriggers(db, { sealKey: () => sealKey(config), playbooksDir: config.playbooksDir })
    .then((n) => n && console.log(JSON.stringify({ level: 'info', msg: 'work triggers fired', count: n })))
    .catch((err: unknown) => console.error(JSON.stringify({ level: 'error', msg: 'work triggers failed', error: safeErrorText(err) })));
}
// GitHub (github.ts), once a token and repositories are chosen: as often as its rule in Sources says.
function github(): void {
  try {
    const api = apiFor(db, sealKey(config));
    if (!api || !claimRun(db, 'github')) return;
    void githubSync(db, api)
      .then((r) => r && r.created + r.updated > 0 && console.log(JSON.stringify({ level: 'info', msg: 'github sync', ...r })))
      .catch((err: unknown) => console.error(JSON.stringify({ level: 'error', msg: 'github sync failed', error: safeErrorText(err) })));
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'github sync not started', error: safeErrorText(err) }));
  }
}
every(7 * 60_000, 5 * 60_000, github);

// Doc Press (docpress.ts): presses that watch releases or tags, each checked every 15 minutes while GitHub is connected.
function docPress(): void {
  try {
    const api = apiFor(db, sealKey(config));
    if (!api) return;
    void checkPresses(db, api)
      .then((n) => n && console.log(JSON.stringify({ level: 'info', msg: 'doc press releases queued', count: n })))
      .catch((err: unknown) => console.error(JSON.stringify({ level: 'error', msg: 'doc press check failed', error: safeErrorText(err) })));
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'doc press check not started', error: safeErrorText(err) }));
  }
}
every(9 * 60_000, 5 * 60_000, docPress);
every(6 * 60_000, 5 * 60_000, triggers);
every(null, 6 * 3600_000, originalCitations);

// Deletions the owner asked for (deletion.ts): purged right away, and retried hourly until done.
function deletions(): void {
  try {
    const r = purgeDeletions(db, config);
    if (r.done || r.failed) console.log(JSON.stringify({ level: r.failed ? 'error' : 'info', msg: 'deletions purged', ...r }));
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'deletion purge failed', error: safeErrorText(err) }));
  }
}
every(90_000, 60 * 60_000, deletions);

function shutdown(signal: string): void {
  console.log(JSON.stringify({ level: 'info', msg: 'shutting down', signal }));
  stopping = true;
  for (const t of timers) clearTimeout(t); // (clears intervals too)
  vectors.stop();
  let open = servers.length;
  for (const s of servers) {
    s.close(() => {
      if (--open === 0) {
        db.close();
        process.exit(0);
      }
    });
  }
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
