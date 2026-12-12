#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { sha256hex } from '@tensorsquare/contracts';
import { closeSquare, openSquare } from './boot.js';
import { createOwner, hasOwner } from './auth/owner.js';
import { getPrincipal, NO_SESSION } from './principals.js';
import { afterRestore } from './backup/after-restore.js';
import { restoreBundle } from './backup/restore.js';
import { endAllSessions } from './auth/sessions.js';
import { newTotpSecret, otpauthUri } from './auth/totp.js';
import { ensureFixtureAgents, startFableFixture, startGrokFixture } from './fixtures.js';
import { Worker } from './worker.js';
import { createResetLink, createSetupLink } from './ops/setup.js';
import { systemMetrics } from './ops/metrics.js';
import { backupAndPrune, backupDatabaseProblems, backupsDir, historyProblems, listBackups } from './backup/backups.js';
import { vaultKeyProblems } from './backup/vaultcheck.js';

// tensorsquare <command>. Run as the instance's user with its environment (TS_DATA_DIR and so on).
//   owner:create     set up the owner: password, authenticator, recovery codes (shown once)
//   agents:adopt <prn_ id> <name> <vendor>   adopt a historical Bank agent (a moved-in Bank); prints its new key once
//   backup:run       one backup now, verified against its manifest and its history (deploy/recovery.sh, hourly)
//   backup:verify-databases <dir>           a backup folder's databases checked read-only (the container's restore)
//   backup:verify-history <dir> <scratch>   a backup folder's history verified (recovery.sh drill; opens no Square)
//   backup:verify-vault <dir> <vault.key>    a bundle's vault key opens the credentials in its square.db (drill; opens no Square)
//   sessions:end     sign out every browser
//   restore <file>   restore an export into this Square, which must be fresh (then owner:create)
//   history:verify   recompute the history chain and compare it with custody
//   history:status   how far history is behind its custodian
//   fixtures:serve   run the two B1 fixture agents (needs TS_ALLOW_PRIVATE_AGENT_URLS=1)
//   worker:once      one worker pass (custody, pushes, sweeps)

// Answers piped in (no terminal: an install script, a trial): read once, a line per question.
let piped: string[] | null = null;
async function pipedLine(): Promise<string> {
  if (!piped) {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    piped = Buffer.concat(chunks).toString('utf8').split(/\r?\n/);
  }
  return piped.shift() ?? '';
}

function ask(question: string, hidden = false): Promise<string> {
  if (!process.stdin.isTTY) {
    process.stdout.write(`${question}\n`);
    return pipedLine();
  }
  const rl =readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY === true });
  if (hidden && process.stdin.isTTY) {
    const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
    out._writeToOutput = (s: string) => {
      if (s.includes(question)) out.output.write(s);
    };
  }
  return new Promise((resolve) => {
    rl.question(question, (a) => {
      rl.close();
      if (hidden && process.stdin.isTTY) process.stdout.write('\n');
      resolve(a);
    });
  });
}

async function main(): Promise<number> {
  const cmd = process.argv[2];
  if (cmd === 'backup:verify-vault') {
    // A bundle's vault key against the Square backup beside it (deploy/recovery.sh drill, QC-ab4-4): it must open the
    // credentials sealed in that square.db. Opens no Square; prints counts only, never anything opened.
    const dir = process.argv[3] ?? '';
    const keyFile = process.argv[4] ?? '';
    if (!dir || !keyFile || !fs.existsSync(path.join(dir, 'square.db')) || !fs.existsSync(keyFile)) {
      console.error('usage: backup:verify-vault <backup folder with square.db> <vault.key file>');
      return 64;
    }
    const problems = vaultKeyProblems(path.join(dir, 'square.db'), Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'base64'));
    console.log(JSON.stringify({ vault_key_opens_credentials: problems.length === 0, problems }));
    return problems.length ? 2 : 0;
  }
  if (cmd === 'backup:verify-databases') {
    // A backup folder's databases, read only, before any product opens them (the container's restore, a3-qc2): integrity,
    // schema, and every artifact the copied Square names. Opens no Square; prints problems as fixed text.
    const dir = process.argv[3] ?? '';
    if (!dir || !fs.existsSync(path.join(dir, 'manifest.json'))) {
      console.error('usage: backup:verify-databases <backup folder with manifest.json>');
      return 64;
    }
    const problems = backupDatabaseProblems(dir);
    console.log(JSON.stringify({ databases_verified: problems.length === 0, problems: problems.slice(0, 20) }));
    return problems.length ? 2 : 0;
  }
  if (cmd === 'backup:verify-history') {
    // A backup opened from an off-host bundle (deploy/recovery.sh drill, M1-5): its history verified against its own
    // copied custody, without opening any Square. Scratch copies go in the folder named (the drill's own).
    const dir = process.argv[3] ?? '';
    const scratchIn = process.argv[4] ?? '';
    if (!dir || !scratchIn || !fs.existsSync(path.join(dir, 'manifest.json'))) {
      console.error('usage: backup:verify-history <backup folder with manifest.json> <scratch folder>');
      return 64;
    }
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as { instance_id: string };
    const problems = await historyProblems(dir, { instanceId: m.instance_id, retentionDays: Number(process.env.TS_RETENTION_DAYS ?? 30), scratchIn });
    console.log(JSON.stringify({ history_verified: problems.length === 0, problems: problems.slice(0, 20) }));
    return problems.length ? 2 : 0;
  }
  const sq = openSquare();
  try {
    switch (cmd) {
      case 'owner:create': {
        if (hasOwner(sq.db)) {
          console.error('This Square already has an owner.');
          return 1;
        }
        const username = (await ask('Username (lowercase): ')).trim();
        const password = await ask('Password (12+ characters): ', true);
        const again = await ask('Password again: ', true);
        if (password !== again) {
          console.error('The passwords differ.');
          return 1;
        }
        const secret = newTotpSecret();
        console.log(`\nAdd this to your authenticator app (TOTP, 6 digits, 30 s):\n  ${otpauthUri(secret, username)}\n  or enter the key by hand: ${secret}\n`);
        const codes = await createOwner(sq.db, sq.sealer, { username, password, totpSecret: secret });
        // The codes are shown even if history can't take the entry just now (QC33-8): they can never be shown again.
        try {
          sq.log({ type: 'owner.created', actor: sq.ownerId(), chain: [sq.ownerId()], subject: null, payload: { username } });
        } catch {
          console.error('The account is made, but history could not record it just now (see the Square’s log).');
        }
        console.log('Recovery codes (each works once; keep them somewhere safe, they are not shown again):');
        for (const c of codes) console.log(`  ${c}`);
        return 0;
      }
      case 'restore': {
        // `-`: the bundle on stdin (deploy/bin/tensorsquare reads the file as root and hands it over, AC-S18).
        const file = process.argv[3];
        if (!file || (file !== '-' && !fs.existsSync(file))) {
          console.error('Usage: restore <export file (.json.gz)> | restore - (on stdin)');
          return 1;
        }
        const report = restoreBundle(sq, file === '-' ? fs.readFileSync(0) : fs.readFileSync(file));
        console.log(JSON.stringify(report, null, 2));
        console.log('\nRestored, paused. Next: owner:create (it takes over the restored owner), then give each agent a new key, enter each connection’s credentials and test it, and resume when ready.');
        return 0;
      }
      // Onboarding (ops/setup.ts): a one-time link for the owner to make their account in the browser.
      case 'owner:invite': {
        if (hasOwner(sq.db)) {
          console.error('This Square already has an owner.');
          return 1;
        }
        const link = createSetupLink(sq);
        console.log(`Setup link for ${sq.config.handle} (works once, until ${link.expires_at}; a new one replaces it):\n  ${link.url}\nSend it to the owner privately: whoever opens it first makes the owner account.`);
        return 0;
      }
      // The operator's reset (S1): a one-time link that replaces the owner's password and authenticator and removes their
      // passkeys and sessions. Only after checking who is asking, outside the product. The owner sees it on Today.
      case 'owner:reset': {
        const at = process.argv.indexOf('--confirm');
        const confirm = at > 2 ? process.argv[at + 1] : undefined;
        if (!confirm) {
          console.error('Usage: tensorsquare <handle> owner:reset --confirm <username>\nCheck who is asking first, outside TensorSquare. The owner sees the link on Today and can cancel it.');
          return 64;
        }
        try {
          const link = await createResetLink(sq, confirm);
          console.log(`Reset link for ${sq.config.handle} (works once, until ${link.expires_at}; a new one replaces it):\n  ${link.url}\nSend it to the owner privately. Using it sets a new password and authenticator, makes new recovery codes,\nand removes every passkey and signed-in session.`);
          return 0;
        } catch (e) {
          console.error(e instanceof Error ? e.message : 'The reset link could not be made.');
          return 1;
        }
      }
      // How this Square is doing (ops/metrics.ts). The HTTP figures are the square process's own, so not here.
      case 'metrics': {
        const { process: _p, http_last_hour: _h, uptime_s: _u, ...m } = systemMetrics(sq, listBackups(sq)[0]?.created_at ?? null);
        console.log(JSON.stringify(m, null, 2));
        return 0;
      }
      case 'agents:adopt': {
        // After moving a standalone TensorBank in: one of this Square's agents takes a historical Bank agent's or app connection's id
        // (Square.adoptAgent: the Bank is asked first; fresh key; idempotent). The key is shown once, here.
        const [id, name, vendor] = process.argv.slice(3);
        if (!id || !name || !vendor) {
          console.error('usage: agents:adopt <prn_ id> <name> <vendor>');
          return 64;
        }
        const owner = hasOwner(sq.db) ? getPrincipal(sq.db, sq.ownerId()) : undefined;
        if (!owner) {
          console.error('This Square has no owner yet (owner:create).');
          return 1;
        }
        // The operator on the host (no session): the gate's named exception (owner decision default, B3 class I).
        const out = await sq.adoptAgent(owner, { bank_principal_id: id, name, vendor, description: `Adopted from TensorBank (${id}).`, reachability: ['pull'] }, { proof: NO_SESSION('cli') });
        // The key first (QC2-13): it exists only now, and the roster below may fail; the worker sends the roster anyway.
        if (out.key) console.log(`Key (shown once; give it to the agent): ${out.key}`);
        let roster: string;
        try {
          roster = (await sq.bank?.syncPrincipals(sq.db, { force: true })) ?? 'no bank';
        } catch (e) {
          roster = `pending (${(e as Error).message})`;
        }
        // Its role beside its id (assistants and bots, S13): from its kind in the Bank, an assistant or a bot.
        console.log(JSON.stringify({ id: out.principal.id, role: out.principal.role, name: out.principal.name, already: out.already, roster }));
        return 0;
      }
      case 'backup:after-restore': {
        // A restore's last step before anything listens (A3, backup/after-restore.ts): the put-back copy's authority voided.
        // Run by deploy/recovery.sh and the container's restore with the services stopped; safe to run again (every rule
        // repeats harmlessly, a3-qc2). Exit 0 only when it committed.
        const arg = (name: string) => {
          const at = process.argv.indexOf(name);
          return at > 2 ? process.argv[at + 1] : undefined;
        };
        const started = arg('--started');
        if (!started) {
          console.error('Usage: backup:after-restore --started <ISO time the restore began> [--bank-snapshot <ISO time>]');
          return 64;
        }
        const r = afterRestore(sq, { restoreStartedAt: started, bankSnapshotAt: arg('--bank-snapshot') ?? null });
        console.log(JSON.stringify(r));
        return 0;
      }
      case 'backup:run': {
        // One backup now, checked against its manifest (deploy/recovery.sh runs it hourly before the off-host copy).
        // Older ones are removed only once this one verified (broad QC5-3): a damaged backup never rotates out a whole one.
        // Verified includes its history (M1-5): chain, signatures, anchors and checkpoints against its copied custody.
        const { backup: b, verified, problems } = await backupAndPrune(sq, sq.ownerIdOrSystem());
        console.log(JSON.stringify({ ...b, dir: `${backupsDir(sq)}/${b.id}`, verified, problems }));
        return verified ? 0 : 2;
      }
      case 'sessions:end': {
        console.log(`Ended ${endAllSessions(sq.db)} session(s).`);
        return 0;
      }
      case 'history:verify': {
        const r = await sq.journal.verify({ checkBlocks: sq.config.timestamps });
        console.log(JSON.stringify(r, null, 2));
        return r.ok ? 0 : 2;
      }
      case 'history:status': {
        console.log(JSON.stringify(sq.journal.status(), null, 2));
        return 0;
      }
      // For an off-host witness over SSH. Output is base64, so a witness whose pipes don't carry bytes can read it.
      case 'witness:list': {
        const body = {
          v: 1,
          instance_id: sq.journal.instanceId,
          handle: sq.config.handle,
          pruned_through_seq: sq.journal.status().pruned_through_seq,
          segments: await sq.journal.witnessList(),
          // With fingerprints of the checkpoint text and proof, so a witness compares every stamp on every run (cheaply).
          timestamps: sq.journal.listStamps().map((t) => {
            const f = sq.journal.stampFiles(t.id)!;
            return { id: `ts_${t.id}`, head_seq: t.head_seq, status: t.status, ots_bytes: t.ots_bytes, created_at: t.created_at, text_sha256: sha256hex(f.text), ots_sha256: sha256hex(f.ots) };
          }),
        };
        process.stdout.write(Buffer.from(JSON.stringify(body)).toString('base64'));
        return 0;
      }
      case 'witness:get': {
        const id = process.argv[3] ?? '';
        if (!/^seg_[0-9a-hjkmnp-tv-z]{26}$/.test(id)) return 64;
        const raw = await sq.journal.custody.rawSegment(id);
        if (!raw) return 66;
        process.stdout.write(raw.toString('base64'));
        return 0;
      }
      case 'witness:timestamp': {
        const m = /^ts_(\d{1,12})$/.exec(process.argv[3] ?? '');
        const files = m ? sq.journal.stampFiles(Number(m[1])) : null;
        if (!files) return 66;
        process.stdout.write(Buffer.from(JSON.stringify({ text: files.text, ots: files.ots.toString('base64') })).toString('base64'));
        return 0;
      }
      case 'witness:ack': {
        const arg = (name: string) => {
          const i = process.argv.indexOf(`--${name}`);
          const v = i > 0 ? Number(process.argv[i + 1]) : NaN;
          return Number.isSafeInteger(v) && v >= 0 && v <= 10_000_000 ? v : null;
        };
        const held = arg('held');
        const copied = arg('copied');
        const problems = arg('problems');
        if (held === null || copied === null || problems === null) return 64;
        sq.recordWitness({ held, copied, problems });
        process.stdout.write(Buffer.from('ok').toString('base64'));
        return 0;
      }
      case 'worker:once': {
        console.log(JSON.stringify(await new Worker(sq).tick(), null, 2));
        return 0;
      }
      case 'fixtures:serve': {
        const port = Number(process.env.TS_FIXTURE_PORT ?? 7429);
        const agents = ensureFixtureAgents(sq, `http://127.0.0.1:${port}/a2a`);
        const grok = await startGrokFixture(port, agents.grok.deliveryToken);
        const fable = await startFableFixture(sq.config.publicUrl, agents.fable.key, { intervalMs: 3000, log: (s) => console.log(`[fable] ${s}`) });
        console.log(`Fixture agents running: Grok Fixture on 127.0.0.1:${port}, Fable Fixture polling ${sq.config.publicUrl}. Ctrl+C to stop.`);
        await new Promise<void>((resolve) => {
          process.once('SIGINT', resolve);
          process.once('SIGTERM', resolve);
        });
        await fable.stop();
        grok.close();
        return 0;
      }
      default:
        console.error('Usage: tensorsquare owner:create | owner:invite | owner:reset --confirm <username> | restore | metrics | sessions:end | history:verify | history:status | worker:once | fixtures:serve');
        return 64;
    }
  } finally {
    closeSquare(sq);
  }
}

// Exits once everything written has left: stdout to a pipe is asynchronous in Node, and exiting with output still
// queued cuts it short (a witness's list would be cut at 64 KB once history outgrew it).
function exitAfterOutput(code: number): void {
  let pending = 2;
  const done = () => {
    if (--pending === 0) process.exit(code);
  };
  for (const s of [process.stdout, process.stderr]) {
    if (s.writableLength === 0) done();
    else s.write('', done);
  }
}

main().then(
  (code) => exitAfterOutput(code),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    exitAfterOutput(1);
  },
);
