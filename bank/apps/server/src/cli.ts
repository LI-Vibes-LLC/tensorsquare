import { promotedSource } from './evals.js';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { revokeAllSessions } from './admin/sessions.js';
import { audit } from './audit.js';
import { createOwner, hasOwner, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, ownerUsername, resetOwner, unusedRecoveryCodes, USERNAME_PATTERN } from './auth/owner.js';
import { newTotpSecret, otpauthUri, verifyTotp } from './auth/totp.js';
import {
  BACKUP_DIR,
  backupStatus,
  ensureBackupKey,
  lastGoodBackup,
  isBackupName,
  listBackups,
  markPulled,
  readMasterKey,
  recordRunEnd,
  recordRunStart,
  restoreBackup,
  runBackup,
  verifyBackup,
} from './backup.js';
import { loadConfig } from './config.js';
import { openDb, type DB } from './db/db.js';
import { holdBankShared, holdServerLock } from './banklock.js';
import { applyRestoreNow, requestActivation, RestoreError, stageRestore } from './restore.js';
import { releasedFor } from './deletion.js';
import { clearFixtures, seedFixtures } from './fixtures.js';
import { writeExport } from './exporter.js';
import { ingestBatch } from './ingest.js';
import { noteCollectorVersion, VERSION_PATTERN } from './collectorversion.js';
import { SERVER_VERSION } from './version.js';
import { redactStored } from './maintenance.js';
import { drillDue, runIntegrityCheck, runRestoreDrill, type DrillResult } from './ops.js';
import { listPrincipals, nameSlug, setPrincipalStatus, sourceLabel } from './principals.js';
import { listPlaybookTasks, setPromotedPlaybooks } from './playbooks.js';
import { pendingCount } from './work.js';
import { LabError, recordUsage } from './lab.js';
import { findSecrets, redactSecrets, safeErrorText } from './secrets.js';
import { reindexAll } from './search/indexer.js';
import { runSearchEval, type EvalRow } from './search/eval.js';
import { saveEvalReport } from './search/eval-store.js';
import { configureSearch, HL_END, HL_START, searchRecords, searchTuning } from './search/search.js';
import { loadEmbedder } from './vectors/embedder.js';
import { squareOrLocalEmbedder } from './square/embed.js'; // TensorSquare fork (docs/fork-ledger.md)
import { VectorIndex } from './vectors/index.js';
import { vectorStats } from './vectors/store.js';
import { claimRun } from './sources.js';
import { registerLessonHooks } from './lessons.js';

function ask(query: string, hidden = false): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      const writable = rl as unknown as { _writeToOutput: (s: string) => void };
      let prompted = false;
      writable._writeToOutput = (s: string) => {
        if (!prompted) {
          process.stdout.write(s);
          prompted = true;
        }
      };
    }
    rl.question(query, (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer);
    });
  });
}

function requireTty(): void {
  if (!process.stdin.isTTY) {
    console.error('This command is interactive. Connect with "ssh -t" so it has a terminal.');
    process.exit(2);
  }
}

async function ownerCreate(db: DB): Promise<void> {
  requireTty();
  if (hasOwner(db)) {
    console.error(`An owner account already exists (${ownerUsername(db)}).`);
    process.exit(1);
  }
  console.log('Create the TensorBank owner account. Nothing you type here is sent anywhere.\n');
  console.log('First a username. It is only a display name (sign-in never asks for it), so do NOT type');
  console.log('your password here. Press Enter to use "owner". The password is asked next, hidden.\n');
  let username = '';
  for (;;) {
    username = (await ask('Username [owner]: ')).trim() || 'owner';
    if (USERNAME_PATTERN.test(username)) break;
    console.log('Use lowercase letters, digits, ".", "_" or "-", starting with a letter (for example: owner).');
  }
  let password = '';
  for (;;) {
    password = await ask(`Password (at least ${MIN_PASSWORD_LENGTH} characters, hidden): `, true);
    if (password.length < MIN_PASSWORD_LENGTH) {
      console.log('Too short.');
      continue;
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
      console.log(`Too long (at most ${MAX_PASSWORD_LENGTH} characters).`);
      continue;
    }
    if (password === username) {
      console.log('The password must differ from the username.');
      continue;
    }
    if ((await ask('Repeat password: ', true)) !== password) {
      console.log('Passwords do not match.');
      continue;
    }
    break;
  }

  const secret = newTotpSecret();
  const uri = otpauthUri(secret, username);
  console.log('\nScan this QR code with your authenticator app (1Password, Authy, Google Authenticator, ...):\n');
  console.log(await QRCode.toString(uri, { type: 'terminal', small: true }));
  console.log(`Or enter this key manually: ${secret.match(/.{1,4}/g)!.join(' ')}\n`);
  for (let attempt = 0; ; attempt++) {
    const code = (await ask('Enter the 6-digit code your app shows: ')).trim();
    if (verifyTotp(secret, code, 0) !== null) break;
    if (attempt >= 4) {
      console.error('Codes did not match. Check the phone clock and run the command again.');
      process.exit(1);
    }
    console.log('That code did not match, try again.');
  }

  const codes = await createOwner(db, { username, password, totpSecret: secret });
  console.log('\nOwner account created.\n');
  console.log('Recovery codes. Each works once in place of an authenticator code.');
  console.log('Store them in your password manager now; they will not be shown again:\n');
  for (const c of codes) console.log(`  ${c}`);
  console.log('');
}

async function ownerReset(db: DB): Promise<void> {
  requireTty();
  if (!hasOwner(db)) {
    console.log('There is no owner account. Run "tensorbank owner:create".');
    return;
  }
  console.log('This deletes the owner account: password, authenticator setup, recovery codes, GUI sign-ins');
  console.log('and every ChatGPT/agent token (connections must approve again). Records are kept.');
  console.log('Remove the old TensorBank entry from your authenticator app afterwards.\n');
  if ((await ask('Type RESET to continue: ')).trim() !== 'RESET') {
    console.log('Cancelled.');
    return;
  }
  const { revokedTokens } = resetOwner(db);
  // Rewrite the file so the deleted values don't survive in free pages or the WAL.
  db.exec('VACUUM');
  db.pragma('wal_checkpoint(TRUNCATE)');
  audit(db, { actor: 'owner', action: 'owner.reset', outcome: 'ok', detail: { revoked_tokens: revokedTokens } });
  console.log(`\nOwner account deleted; revoked ${revokedTokens} tokens. Now run "tensorbank owner:create".`);
}

function status(db: DB): void {
  console.log(`Owner: ${hasOwner(db) ? `${ownerUsername(db)} (${unusedRecoveryCodes(db)} recovery codes left)` : 'not created'}`);
  console.log('\nConnections:');
  const principals = listPrincipals(db);
  if (principals.length === 0) console.log('  none yet');
  const grants = db.prepare(
    "SELECT COUNT(*) AS n FROM oauth_tokens WHERE principal_id = ? AND kind = 'refresh' AND revoked_at IS NULL AND expires_at > unixepoch()",
  );
  for (const p of principals) {
    const live = (grants.get(p.id) as { n: number }).n;
    console.log(`  ${p.id}  ${p.kind.padEnd(7)}  ${p.status.padEnd(8)}  ${p.name}  (${live} active grant${live === 1 ? '' : 's'})`);
  }
  const rec = db
    .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(kind = 'derived'), 0) AS derived, COALESCE(SUM(is_fixture = 1), 0) AS fixtures FROM records WHERE lifecycle_state <> 'deleted'")
    .get() as { n: number; derived: number; fixtures: number };
  console.log(`\nRecords: ${rec.n} (${rec.derived} derived, ${rec.fixtures} fixtures)`);
  const vs = vectorStats(db);
  console.log(`Vectors: ${vs.records} records in ${vs.chunks} chunks`);
  const b = backupStatus(db);
  console.log(
    `Backups: ${b.last_ok ? `last ${b.last_ok.finished_at} (${b.last_ok.file}); ${b.last_pulled_at ? `copy reported ${b.last_pulled_at}` : 'no copy reported'}` : 'none yet'}${b.last_error && (!b.last_ok || b.last_error.finished_at > b.last_ok.finished_at) ? `; LAST RUN FAILED: ${b.last_error.error}` : ''}`,
  );
  console.log('\nWork items:');
  for (const r of db.prepare('SELECT task, status, COUNT(*) AS n FROM work_items GROUP BY task, status ORDER BY task, status').all() as {
    task: string;
    status: string;
    n: number;
  }[]) {
    console.log(`  ${r.task.padEnd(12)} ${r.status.padEnd(10)} ${r.n}`);
  }
  console.log('\nRecent submissions:');
  const subs = db
    .prepare(
      `SELECT s.created_at, s.outcome, s.work_item_id, s.errors, p.name FROM work_submissions s JOIN principals p ON p.id = s.principal_id
       ORDER BY s.created_at DESC LIMIT 10`,
    )
    .all() as { created_at: string; outcome: string; work_item_id: string; errors: string | null; name: string }[];
  if (subs.length === 0) console.log('  none yet');
  for (const s of subs) {
    console.log(`  ${s.created_at}  ${s.outcome.padEnd(9)} ${s.work_item_id}  by ${s.name}`);
    if (s.errors) for (const e of JSON.parse(s.errors) as string[]) console.log(`      - ${e}`);
  }
  console.log('\nRecent activity:');
  for (const a of db.prepare('SELECT at, actor, action, outcome, target FROM audit_log ORDER BY id DESC LIMIT 15').all() as {
    at: string;
    actor: string;
    action: string;
    outcome: string;
    target: string | null;
  }[]) {
    console.log(`  ${a.at}  ${a.outcome.padEnd(8)} ${a.action.padEnd(28)} ${a.actor}${a.target ? ` -> ${a.target}` : ''}`);
  }
}

function showResults(db: DB): void {
  const rows = db
    .prepare(
      `SELECT r.id, r.title, r.body_md, r.created_at, e.model_reported, e.playbook_version FROM records r
       JOIN enrichments e ON e.record_id = r.id ORDER BY r.created_at DESC LIMIT 5`,
    )
    .all() as { id: string; title: string; body_md: string; created_at: string; model_reported: string; playbook_version: number }[];
  if (rows.length === 0) console.log('No AI results yet.');
  for (const r of rows) {
    console.log(`\n=== ${r.title}  (${r.id})`);
    console.log(`    ${r.created_at}, model "${r.model_reported}", playbook v${r.playbook_version}\n`);
    console.log(r.body_md);
  }
}

const HELP = `Usage: tensorbank <command>

  owner:create             Create the owner account (password + authenticator), interactive
  owner:reset              Delete the owner account and all sign-ins so it can be created again
  status                   Owner, connections, work queue and recent activity
  results                  Show the latest AI results
  fixtures:seed            Add fictional test records (once) and queue summarize work for them
  fixtures:clear           Delete all fixture records, results and work items
  connection:disable <id>  Disable a connection and revoke its tokens
  connection:enable <id>   Re-enable a connection (it must sign in again)
  search <words...>        Keyword search (the same index the GUI uses)
  reindex                  Rebuild the search index from the canonical record bodies
  source:due <source>      Whether a scheduled source is due to run now (records the run if so)
  work:pending <name>      How much AI work the connection with that name may take now
  work:usage <name> <claude|codex> <started> <ended> <input> <cached> <output> [<usd>|-] [partial]
                           Token use of a worker's run (sent by tb-worker after the agent ends; Model Lab)
  sessions:revoke          Sign out every admin GUI session

  models:fetch             Download the local embedding model into the models directory (once)
  vectors:status           Vector index state: model, records indexed, pending
  vectors:build            Embed every pending record now (the service also does this in the background)
  search:eval              Measure search tunings with the installed model on a fictional corpus; recommends settings

  backup:run [--drill]     Run by the nightly backup job; for one now: sudo systemctl start tensorbank-backup
                           (restore-drills the new backup monthly, or with --drill)
  backup:drill [<file>] --key-stdin   Restore a backup into a private temporary folder and check it
  ops:check                Integrity check of the database, keyword index and originals (the service runs it daily)
  backup:list [--json]     List encrypted backups on the server
  backup:verify <file> --key-stdin     Check a backup's integrity (pipe the root-owned key in)
  backup:restore <file> <empty-dir> --key-stdin   Decrypt and unpack a backup into an empty directory
  restore:prepare <file> [--uploaded] --key-stdin   Stage a restore of the live bank (put in place at the next start)
  restore:apply            With the service stopped: put the prepared restore in place and reconcile it now
  backup:mark-pulled <file>           Record that the owner's PC copied a backup (used by the pull script)

  ingest:batch <collector> [--collector-version=X]  Read NDJSON items from stdin and ingest them (used by collectors)
  redact:stored [--apply]  Apply the current redaction rules to stored originals, records and revisions
  export <file.zip> [--originals]   Write the whole bank (records as Markdown and JSON, links, revisions) to a zip
`;

/**
 * The connection a PC or server worker names (work:pending, work:usage): by id, by its current name, or by the name it
 * had when the worker was installed (its source label is fixed from its first name: principals.ts sourceLabel), so
 * renaming it in Access doesn't stop the worker; an ambiguous label matches nothing. Active apps only (never a bot).
 */
function workerConnection(db: DB, name: string) {
  const apps = listPrincipals(db).filter((p) => p.kind !== 'agent' && p.status === 'active' && !p.removed_at);
  const byLabel = apps.filter((p) => sourceLabel(p) === nameSlug(name));
  return apps.find((p) => p.id === name) ?? apps.find((p) => p.name.toLowerCase() === name.toLowerCase()) ?? (byLabel.length === 1 ? byLabel[0] : undefined);
}

/** A restore drill (ops.ts), recorded and audited, with a one-line result. */
async function drill(db: DB | null, file: string, master: Buffer, artifactsBase: string): Promise<DrillResult> {
  const r = await runRestoreDrill(db, file, master, artifactsBase);
  try {
    if (db) audit(db, { actor: 'system', action: 'backup.drill', target: r.file, outcome: r.ok ? 'ok' : 'error', detail: { ...r } });
  } catch {
    // best effort, like the drill's own record
  }
  console.log(r.ok ? `Restore drill of ${r.file} passed in ${r.seconds}s: ${r.records} records, ${r.originals_checked} originals checked.` : `Restore drill of ${r.file} FAILED: ${r.problems.join('; ')}`);
  return r;
}

function resolveBackup(config: { backupsDir: string }, name: string | undefined): string {
  if (!name) throw new Error('Pass a backup file name (see "tensorbank backup:list").');
  const base = path.basename(name);
  if (!isBackupName(base)) throw new Error(`${name} is not a TensorBank backup name`);
  return path.join(config.backupsDir, BACKUP_DIR, base);
}

/**
 * The backup key: from stdin with --key-stdin (the key file is root-owned, so pipe it in:
 * `sudo cat /srv/tensorbank/secrets/backup.key | sudo -u tensorbank tensorbank backup:verify <file> --key-stdin`),
 * else from the systemd credential or the development key file.
 */
async function backupKey(config: { secretsDir: string }, args: string[]): Promise<Buffer> {
  if (args.includes('--key-stdin')) return readMasterKey(await readStdin());
  try {
    return ensureBackupKey(config);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EACCES') throw new Error('The backup key is root-owned. Pipe it in with --key-stdin (see docs/backups.md).');
    throw err;
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  // Help opens nothing.
  if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log(HELP);
    return;
  }
  const config = loadConfig();
  // Checking and restoring a backup use only the backup file, the key and the target folder. The
  // live database is never opened (opening it migrates it), so they work even if it is damaged.
  if (cmd === 'backup:verify') {
    const { header } = await verifyBackup(resolveBackup(config, args[0]), await backupKey(config, args));
    console.log(`OK: ${JSON.stringify(header)}`);
    return;
  }
  if (cmd === 'backup:restore') {
    if (!args[1]) throw new Error('Pass the backup name and an empty target directory.');
    const dest = path.resolve(args[1]);
    const inside = (dir: string) => dest === path.resolve(dir) || dest.startsWith(path.resolve(dir) + path.sep);
    if (inside(config.dataDir) || inside(config.artifactsDir)) throw new Error('Restore into a separate directory, never over live data.');
    const header = await restoreBackup(resolveBackup(config, args[0]), await backupKey(config, args), dest);
    console.log(`Restored ${header.records} records from ${header.created_at} into ${dest}.`);
    return;
  }
  if (cmd === 'restore:prepare') {
    // The emergency route (the admin GUI can't be reached): the same restore as Operations → Restore, staged and
    // checked here, then put in place and reconciled by the service when it next starts (credentials, access and
    // deletions from the bank as it was; paused). The live bank is only read, and only if it opens.
    const name = args.find((a) => !a.startsWith('--'));
    if (!name) throw new Error('Pass the backup name (in backups/nightly, or backups/uploaded with --uploaded).');
    const master = await backupKey(config, args);
    let live: DB | null = null;
    try {
      live = new Database(config.dbFile, { readonly: true, fileMustExist: true, timeout: 5000 });
      live.prepare('SELECT 1 FROM deletions LIMIT 1').all();
    } catch {
      live?.close();
      live = null;
      console.log('(The live database could not be opened; the restore reconciles with the fallbacks: every app and device reconnects, the owner is set up again.)');
    }
    const where = args.includes('--uploaded') ? 'uploaded' : 'nightly';
    // A live bank that opens but fails part-way through (a damaged page) and fails its own check: done again without
    // it (the fallbacks). A problem with the backup itself (RestoreError) is never retried this way.
    const withoutLiveIfDamaged = async <T>(run: (db: DB | null) => T | Promise<T>): Promise<T> => {
      try {
        return await run(live);
      } catch (err) {
        if (!live || err instanceof RestoreError) throw err;
        let healthy = false;
        try {
          const r = live.pragma('quick_check') as { quick_check: string }[];
          healthy = r.length === 1 && r[0]!.quick_check === 'ok';
        } catch {
          healthy = false;
        }
        if (healthy) throw err;
        console.log('(The live database is damaged; going on without it: every app and device reconnects, the owner is set up again.)');
        live.close();
        live = null;
        return run(null);
      }
    };
    try {
      const stage = await withoutLiveIfDamaged((db) => stageRestore(db, config, path.basename(name), where, master.toString('base64')));
      for (const p of stage.problems) console.log(`Problem: ${p}`);
      if (!stage.ok) {
        process.exitCode = 1;
        console.log('This backup failed its checks; nothing will be restored.');
        return;
      }
      await withoutLiveIfDamaged((db) => requestActivation(db, config, stage.id));
      console.log(`Staged ${stage.restored.records} records from ${stage.header.created_at}. Restart the service (sudo systemctl restart tensorbank) to put it in place.`);
    } finally {
      live?.close();
    }
    return;
  }
  if (cmd === 'restore:apply') {
    // With the service stopped (a host restoring a lost bank): the restore restore:prepare staged is put in place and
    // reconciled now, as the service's next start would do it (paused, credentials and access from the earlier bank or
    // revoked, deletions made again), so nothing serves the backup's state unreconciled. Refused while it runs.
    holdServerLock(config, 0);
    const report = applyRestoreNow(config);
    console.log(JSON.stringify(report));
    return;
  }
  // Every command from here opens the live bank: the bank lock, shared (banklock.ts), so a restore isn't put in
  // place under it.
  holdBankShared(config);
  if (cmd === 'backup:drill') {
    // A restore drill of one backup now (the newest without a name). Like verify and restore it
    // needs only the backup and the key: it runs when the live database is damaged, and never
    // migrates it. The result is recorded there only if it opens as it is.
    const master = await backupKey(config, args);
    const name = args.find((a) => !a.startsWith('--')) ?? listBackups(config).at(-1)?.file;
    if (!name) throw new Error('No backups yet.');
    let live: DB | null = null;
    try {
      live = new Database(config.dbFile, { fileMustExist: true, timeout: 5000 });
      live.prepare('SELECT 1 FROM ops_checks LIMIT 1').all();
      live.prepare('SELECT 1 FROM audit_log LIMIT 1').all();
    } catch {
      live?.close();
      live = null;
      console.log('(The live database could not be opened as it is; the result is not recorded there.)');
    }
    try {
      const r = await drill(live, resolveBackup(config, name), master, path.basename(config.artifactsDir));
      if (!r.ok) process.exitCode = 1;
    } finally {
      live?.close();
    }
    return;
  }
  const db = openDb(config.dbFile, { backupDir: config.backupsDir });
  registerLessonHooks(); // an edit made from the CLI is a correction too
  // Playbook versions the owner promoted from an evaluation (evals.ts) are used while newer than the files.
  setPromotedPlaybooks(promotedSource(db));
  configureSearch(config.searchTuning);
  switch (cmd) {
    case 'search': {
      const q = args.join(' ');
      const out = searchRecords(db, { q, lifecycle: 'all', limit: 20 });
      // The query is echoed only if the whole original holds no credential (parsing strips the
      // field syntax but keeps the value, so the parsed form can't be checked instead).
      const shown = findSecrets(q).length ? ' (query not shown: it contains a credential)' : out.query.match ? ` for ${out.query.match}` : '';
      console.log(`${out.total} match${out.total === 1 ? '' : 'es'}${shown}`);
      for (const h of out.items) {
        console.log(`\n  ${h.id}  ${h.kind}/${h.type}  ${h.title}`);
        console.log(`    ${h.snippet.replaceAll(HL_START, '[').replaceAll(HL_END, ']').replace(/\s+/g, ' ')}`);
      }
      break;
    }
    case 'reindex':
      console.log(`Reindexed ${reindexAll(db)} records.`);
      break;
    case 'sessions:revoke':
      console.log(`Signed out ${revokeAllSessions(db)} admin sessions.`);
      break;
    case 'owner:create':
      await ownerCreate(db);
      break;
    case 'owner:reset':
      await ownerReset(db);
      break;
    case 'status':
      status(db);
      break;
    case 'results':
      showResults(db);
      break;
    case 'fixtures:seed': {
      const out = seedFixtures(db);
      console.log(`Created ${out.createdRecords} fixture records; queued ${out.workItems.length} summarize work items.`);
      break;
    }
    case 'fixtures:clear': {
      const out = clearFixtures(db);
      console.log(`Deleted ${out.records} fixture records and ${out.workItems} work items.`);
      break;
    }
    case 'connection:disable':
    case 'connection:enable': {
      const id = args[0];
      if (!id) throw new Error('Pass a connection id (see "tensorbank status").');
      const disable = cmd === 'connection:disable';
      // Disabling revokes its sign-ins in the same transaction, which counts them (principals.ts setPrincipalStatus).
      const counted = { revoked: 0 };
      // The argument is not said back: it could be anything pasted, a key included (final-8).
      if (!setPrincipalStatus(db, id, disable ? 'disabled' : 'active', counted)) throw new Error('No connection has the id given as the argument (see "tensorbank status").');
      const revoked = counted.revoked;
      console.log(disable ? `Disabled ${id}; revoked ${revoked} tokens.` : `Enabled ${id}.`);
      break;
    }
    case 'models:fetch': {
      console.log(`Fetching ${config.embedModel} into ${config.modelsDir} ...`);
      const e = await loadEmbedder(config, { allowDownload: true });
      console.log(`Ready: ${e.model}, ${e.dims} dimensions.`);
      break;
    }
    case 'vectors:status': {
      const v = new VectorIndex(db, config);
      if (config.vectors) await v.start(() => squareOrLocalEmbedder(config, { giveUpAfterMs: 30_000 }), { background: false }); // TensorSquare fork (docs/fork-ledger.md)
      console.log(JSON.stringify(v.status(), null, 2));
      break;
    }
    case 'vectors:build': {
      const v = new VectorIndex(db, config);
      await v.start(() => squareOrLocalEmbedder(config, { threads: 4, giveUpAfterMs: 30_000 }), { background: false }); // TensorSquare fork (docs/fork-ledger.md)
      if (v.state !== 'ready') throw new Error(`Vector index unavailable: ${v.error}`);
      let total = 0;
      for (let n = await v.tick(64); n > 0; n = await v.tick(64)) {
        total += n;
        console.log(`  ${total} records embedded, ${v.status().pending} pending`);
        if (v.lastTickError) break;
      }
      // A tick that stopped on an error is not "nothing left to do".
      if (v.lastTickError) throw new Error(`Vector indexing failed after ${total} records: ${v.lastTickError}`);
      const left = v.status().pending;
      if (left > 0) throw new Error(`Vector indexing stopped with ${left} records still pending`);
      console.log(`Done: ${JSON.stringify(v.status())}`);
      break;
    }
    case 'search:eval': {
      // Measures search tunings with the installed model on a fictional corpus (search/eval.ts).
      const e = await squareOrLocalEmbedder(config, { threads: 4, giveUpAfterMs: 30_000 }); // TensorSquare fork (docs/fork-ledger.md)
      const report = await runSearchEval(e, searchTuning());
      saveEvalReport(db, report);
      const fmt = (r: EvalRow) =>
        `minSim ${r.tuning.minSim.toFixed(2)}  meaningOnlyMin ${r.tuning.meaningOnlyMin.toFixed(2)}  relDrop ${r.tuning.relDrop}  weight ${r.tuning.meaningWeight}  ->  paraphrases ${r.paraphraseHits}/${report.counts.paraphrase}, keyword first ${r.keywordFirst}/${report.counts.keyword}, nonsense results ${r.nonsenseResults}, unrelated ${r.unrelatedResults}/query`;
      console.log(`Model ${report.model}. Best meaning similarity per query:`);
      for (const [kind, sims] of Object.entries(report.bestSims)) console.log(`  ${kind.padEnd(10)} ${sims.map((s) => s.toFixed(3)).join('  ')}`);
      if (report.current) console.log(`Current:     ${fmt(report.current)}`);
      const rec = report.rows.find((r) => JSON.stringify(r.tuning) === JSON.stringify(report.recommended))!;
      console.log(`Recommended: ${fmt(rec)}`);
      console.log(
        `To use it, set in ${'/srv/tensorbank/config/tensorbank.env'}: TB_VECTOR_MIN_SIM=${rec.tuning.minSim} TB_SEARCH_MEANING_ONLY_MIN=${rec.tuning.meaningOnlyMin} TB_SEARCH_REL_DROP=${rec.tuning.relDrop} TB_SEARCH_MEANING_WEIGHT=${rec.tuning.meaningWeight}`,
      );
      break;
    }
    case 'backup:run': {
      const master = await backupKey(config, args);
      const id = recordRunStart(db);
      try {
        const out = await runBackup(db, config, SERVER_VERSION, master);
        recordRunEnd(db, id, out);
        audit(db, { actor: 'system', action: 'backup.run', target: out.file, outcome: 'ok', detail: { bytes: out.bytes, records: out.header.records } });
        console.log(`Backup ${out.file}: ${out.bytes} bytes, ${out.header.records} records, ${out.header.artifacts} originals.`);
        // Monthly (or after a failed one): restore the new backup somewhere private and check it.
        // A failed drill doesn't fail the backup; it raises an alert in the app.
        if (drillDue(db) || args.includes('--drill')) await drill(db, path.join(config.backupsDir, BACKUP_DIR, out.file), master, path.basename(config.artifactsDir));
      } catch (err) {
        recordRunEnd(db, id, { error: safeErrorText(err) });
        audit(db, { actor: 'system', action: 'backup.run', outcome: 'error', detail: { error: safeErrorText(err).slice(0, 300) } });
        throw err;
      }
      break;
    }
    case 'ops:check': {
      const r = runIntegrityCheck(db, config);
      console.log(r.ok ? `Integrity check passed: ${r.originals} originals on disk${r.unindexed_fixed ? `, ${r.unindexed_fixed} records re-indexed` : ''}.` : `Integrity check FAILED: ${r.problems.join('; ')}`);
      if (!r.ok) process.exitCode = 1;
      break;
    }
    case 'backup:list': {
      const files = listBackups(config);
      const pulled = new Map((db.prepare('SELECT file, pulled_at FROM backup_runs WHERE file IS NOT NULL').all() as { file: string; pulled_at: string | null }[]).map((r) => [r.file, r.pulled_at]));
      // known_good: the newest backup a restore drill passed; it is kept however many newer ones arrive.
      const good = lastGoodBackup(db);
      const rows = files.map((f) => ({ ...f, pulled_at: pulled.get(f.file) ?? null, known_good: f.file === good }));
      if (args.includes('--json')) console.log(JSON.stringify(rows));
      else if (rows.length === 0) console.log('No backups yet.');
      else for (const r of rows) console.log(`  ${r.file}  ${String(r.bytes).padStart(12)} bytes  ${r.pulled_at ? `copy reported ${r.pulled_at}` : 'no copy reported'}${r.known_good ? '  (last good restore drill)' : ''}`);
      break;
    }
    case 'backup:mark-pulled': {
      const file = path.basename(resolveBackup(config, args[0]));
      if (!markPulled(db, file)) throw new Error(`No backup run recorded for ${file}`);
      console.log(`Marked ${file} as copied off this server.`);
      break;
    }
    case 'redact:stored': {
      // Applies the current redaction rules to stored data; counts only unless --apply.
      const out = redactStored(db, config, { apply: args.includes('--apply') });
      console.log(
        `${out.applied ? 'Redacted' : 'Would redact'} ${out.redactions} values: ${out.originals} originals, ${out.records} records, ${out.revisions} revisions, ${out.other} other rows.` +
          (out.disabledBots ? ` ${out.disabledBots} bots ${out.applied ? 'were' : 'would be'} disabled for review (their policies held credentials).` : '') +
          (out.applied ? '' : ' Run with --apply to change them.'),
      );
      break;
    }
    case 'export': {
      const file = args.find((a) => !a.startsWith('--'));
      if (!file || !file.endsWith('.zip')) throw new Error('Pass the zip file to write, e.g. "tensorbank export /tmp/bank.zip".');
      if (fs.existsSync(file)) throw new Error(`${file} already exists; choose another name.`);
      const out = fs.createWriteStream(file, { flags: 'wx', mode: 0o600 });
      const done = new Promise<void>((resolve, reject) => (out.on('finish', resolve), out.on('error', reject)));
      const r = await writeExport(db, config, out, { originals: args.includes('--originals') });
      out.end();
      await done;
      audit(db, { actor: 'owner', action: 'export.file', outcome: 'ok', detail: { ...r } });
      console.log(`Exported ${r.records} records, ${r.revisions} revisions${r.originals ? ` and ${r.originals} originals` : ''} to ${file}.`);
      break;
    }
    case 'work:pending': {
      // Asked by the PC worker before it starts Claude Code or Codex: how much work its connection (by name)
      // may take now, under its routes and limits. Nothing is leased.
      const who = workerConnection(db, args.join(' ').trim());
      if (!who) {
        console.log(JSON.stringify({ pending: 0, error: 'no active connection by that name' }));
        break;
      }
      const counts = listPlaybookTasks(config.playbooksDir).map((t) => [t, pendingCount(db, t, who)] as const).filter(([, n]) => n > 0);
      console.log(JSON.stringify({ pending: counts.reduce((a, [, n]) => a + n, 0), by_task: Object.fromEntries(counts) }));
      break;
    }
    case 'work:usage': {
      // Sent by the PC or server worker after Claude Code or Codex ends: the tokens the run used (Model Lab, lab.ts),
      // numbers and times only. Its results are found by time when the metrics are read.
      // A trailing "partial" first, so it is read as such whether or not the cost before it is given (QC372-5).
      const partial = args.length > 1 && args[args.length - 1] === 'partial';
      const [name, agent, started, ended, input, cached, output, cost, extra] = partial ? args.slice(0, -1) : args;
      const who = workerConnection(db, (name ?? '').trim());
      if (!who) {
        console.log(JSON.stringify({ ok: false, error: 'no active connection by that name' }));
        process.exitCode = 1; // the worker logs that the report failed (QC369-7)
        break;
      }
      const int = (v: string | undefined) => (v !== undefined && /^\d{1,11}$/.test(v) ? Number(v) : NaN);
      const usd = cost === undefined || cost === '-' ? null : /^\d{1,5}(\.\d{1,8})?$/.test(cost) ? Number(cost) : NaN;
      try {
        if (extra !== undefined) throw new LabError('Too many arguments: the last may be partial (a run stopped at its time limit).');
        const id = recordUsage(db, who.id, { agent: agent ?? '', started_at: started ?? '', ended_at: ended ?? '', input_tokens: int(input), cached_tokens: int(cached), output_tokens: int(output), cost_usd: usd, partial });
        console.log(JSON.stringify({ ok: true, id }));
      } catch (err) {
        if (!(err instanceof LabError)) throw err;
        console.log(JSON.stringify({ ok: false, error: err.message }));
        process.exitCode = 1;
      }
      break;
    }
    case 'source:due': {
      // Asked by a PC collector before each run: whether its source is due (Sources: its schedule, and
      // collected rather than paused or off). A due answer records the run.
      const source = args[0];
      if (!source || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(source)) throw new Error('Pass the source name, e.g. "claude-code".');
      // With it, the records of this source allowed back in after a deletion (the collector sends them again).
      const isDue = claimRun(db, source);
      console.log(JSON.stringify({ due: isDue, released: isDue ? releasedFor(db, source) : [] }));
      break;
    }
    case 'ingest:batch': {
      const collector = args[0];
      if (!collector || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(collector) || findSecrets(collector).length) throw new Error('Pass the collector name, e.g. "claude-code".');
      // Collectors from 1.6.25 say which version they are (an older one says nothing: it is out of date).
      const flag = args.slice(1).find((a) => a.startsWith('--collector-version='));
      const version = flag?.slice('--collector-version='.length) ?? null;
      if (version !== null && !VERSION_PATTERN.test(version)) throw new Error('--collector-version takes a version such as 1.6.25.');
      const results = ingestBatch(db, config, await readStdin(), collector);
      noteCollectorVersion(db, collector, version);
      for (const r of results) console.log(JSON.stringify(r));
      break;
    }
    default:
      console.log(HELP);
      if (cmd && cmd !== 'help') process.exitCode = 2;
  }
  db.close();
}

/** Whether this file is the program being run (node dist/cli.js …), not a module another one imported. */
function isEntryPoint(): boolean {
  try {
    return !!process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

// Only when run: importing it (a release check may load every built module) must not run a command, which
// would open, and so create, a database where none was configured.
if (isEntryPoint()) {
  main().catch((err: unknown) => {
    console.error(redactSecrets(err instanceof Error ? err.message : String(err)).text);
    process.exit(1);
  });
}
