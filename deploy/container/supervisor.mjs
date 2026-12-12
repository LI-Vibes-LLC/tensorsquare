// The image's supervisor (A2): PID 1 of the TensorSquare container, started by entrypoint.sh (which
// drops the host's NODE_* settings and locks the volume). Plain Node, no dependencies, no product code.
//
//   supervisor.mjs                        start the Square, its Bank and the worker
//   supervisor.mjs cli <verb> [...]       the Square's CLI as the Square's user (`tensorsquare <verb>`, through exec)
//   supervisor.mjs cli bank models:fetch  the Bank's model download as the Bank's user
//
// As the container's root it only prepares the volume and the keys (keys.mjs), hands out credentials and starts and
// stops processes. It never loads product code: the products' own steps run as child processes under their users
// (check.mjs). The Square server and its worker run as `tsq`, the Bank as `tsb` (OS-3).
// - No process is restarted inside the container (QC-a2-rc2-2): when one ends, the others are stopped and the container
//   exits 1, for the host (Railway, Fly, Compose's restart policy) to start it again.
// - The public port is the Square's whenever code runs as the Bank's user (QC-a2-verify-3): the Square starts first and
//   the Bank and the worker only once its port answers; on a stop the Square stops last; if the Square ends on its own,
//   every process of the Bank's user is killed at once.
// - The supervisor's own loop only supervises (a3-qc, class L): after the Square starts it spawns, signals, reaps and
//   sets timers, and nothing else; anything long (a recovery point) is a process of its own (point.mjs). The loop's
//   delay is measured, and a hold-up over 250 ms is logged as an error: the drill fails on that line.
// - The CLI never prints a secret (QC-a2-verify-4): what the secret-printing verbs say goes to a root-only file on the
//   volume, and only its path is printed, wherever the CLI runs and whoever reads its output.
// - Keys reach each process the way systemd hands them over: a folder of its own, named in CREDENTIALS_DIRECTORY (and
//   the Bank's TB_SQUARE_KEY_FILE and TB_CONNECTORS_KEY_FILE): root's, readable by that one user's group only.
// - Each process gets an environment built from scratch: the fixed layout plus an allow-list of the host's settings.
import { spawn, spawnSync } from 'node:child_process';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBeforeFirstStart, checkComplete, checkFolders, databaseProblems, DATABASES, holdsData, layout, makeKeys, prepareFolders, readKey, RECOVERY_KEY, volumeState, writeRecord } from './keys.mjs';
import { BUNDLE_KEYS, checkOpened, checkSquareBackup, fsyncDir, openSealed, RecoveryError } from './recovery.mjs';

export const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const NODE = '/usr/local/bin/node';
/** A drill image (Dockerfile TS_DRILL_BUILD=1) only: never in a shipped one. */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DRILL_BUILD = fs.existsSync(path.join(HERE, '.drill-build'));
export const OWNERS = {
  root: { uid: 0, gid: 0, name: 'root' },
  square: { uid: 10001, gid: 10001, name: 'tsq' },
  bank: { uid: 10002, gid: 10002, name: 'tsb' },
  /** The recovery points' folder: root's, the Square's group may read (sealed points only). */
  recovery: { uid: 0, gid: 10001, name: 'root (group tsq)' },
};
export const BANK_MCP_PORT = 7421;
export const BANK_ADMIN_PORT = 7422;
/** Longer than any process's own stop (the Square's is at most 5 s, the worker's 1.5 s). */
export const STOP_GRACE_MS = 10_000;
/** How long the Square may take to open its databases and listen before the start counts as failed. */
const LISTEN_WAIT_MS = 120_000;
/** Ports a browser or Node's fetch refuses to use (the WHATWG "bad ports" from 1024 up): never a public port. */
const BAD_PORTS = new Set([1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080]);
/**
 * The Square's CLI verbs that print a secret: a setup or reset link, the owner's authenticator key, an adopted agent's
 * key. Their output goes to a root-only file under /data/keys, never to the terminal or a log (QC-a2-verify-4).
 * owner:create isn't offered: it asks for a password at the terminal (owner:invite makes the account in the browser).
 */
export const SECRET_VERBS = new Set(['owner:invite', 'owner:reset', 'owner:create', 'agents:adopt']);
/** CLI verbs that run the worker's jobs, replace data or void it (a restore's own step): never beside the running service. */
export const BLOCKED_VERBS = new Set(['worker:once', 'fixtures:serve', 'restore', 'backup:after-restore']);
/** The Bank's CLI verbs an operator may run in the container. */
const BANK_VERBS = new Set(['models:fetch']);

/** Settings taken from the host, and only these. An empty value counts as unset (Compose passes unset ones as ""). */
export const HOST_SETTINGS = {
  // The list, never a prefix (I4): docs/container.md's settings table names each one, and the Compose file forwards it.
  square: ['TS_HANDLE', 'TS_PASSKEY_RP_ID', 'TS_EXTRA_ORIGINS', 'TS_GOOGLE', 'TS_HALL', 'TS_TRUST_PROXY', 'TS_CLIENT_IP_HEADER', 'TS_TIMESTAMPS', 'TS_RETENTION_DAYS', 'TS_INTAKE_MAX_BYTES', 'TS_INTAKE_PER_MINUTE', 'TS_INTAKE_PER_DAY', 'TS_INTAKE_MAX_STORED_BYTES'],
  bank: ['TB_VECTORS'],
};

// Written synchronously: the supervisor's last line before it exits must reach the container's log (a pipe).
export const log = (level, msg, extra = {}) => fs.writeSync(1, `${JSON.stringify({ level, msg, component: 'supervisor', ...extra })}\n`);
const say = (text) => fs.writeSync(2, `${text}\n`);

/**
 * The commit this image was built from (I2, one release identity), as its build wrote it to /app/RELEASE: a full commit
 * id, else "unknown". `tensorsquare version` prints it, and each recovery point's manifest records it.
 */
export function releaseCommit(text) {
  const t = typeof text === 'string' ? text.trim().toLowerCase() : '';
  return /^[0-9a-f]{40}$/.test(t) ? t : 'unknown';
}
/** RELEASE, as written into the image's build folder (consult 2 J1): the commit, then the image's name. */
export function releaseOf(text) {
  const [c, n] = (typeof text === 'string' ? text : '').split('\n');
  const name = typeof n === 'string' ? n.trim() : '';
  return { commit: releaseCommit(c), image: /^[a-z0-9./:_-]{1,200}$/.test(name) ? name : 'unnamed' };
}
/**
 * QC-j1-r8-28: the first <n> bytes of a plain file, never more (a release mark of any size is read in one bounded
 * piece), never through a link.
 */
export function readHead(file, n) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`${file} isn't a plain file`);
    const b = Buffer.alloc(n);
    let got = 0;
    while (got < n) {
      const k = fs.readSync(fd, b, got, n - got, got);
      if (k === 0) break;
      got += k;
    }
    return b.subarray(0, got).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}
export const readRelease = () => releaseOf(readHead(path.join(APP, 'RELEASE'), 400));
/**
 * Consult 3 J11: the volume says which release last ran on it. /data/RELEASE holds that release's commit, written whole
 * (a temporary name, flushed, renamed, the folder flushed) by every start after its settings and volume checks and
 * before any database is opened or made, and by a restore once the restored volume is complete. The deploy script reads it
 * with the new image's `head`, the volume mounted read only, and runs no product code to learn it. Root's, 0444.
 */
export const VOLUME_RELEASE = 'RELEASE';
export function writeVolumeRelease(root, commit) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new SettingError('this image names no release commit (/app/RELEASE): it can’t mark the volume, so nothing was started');
  const file = path.join(root, VOLUME_RELEASE);
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o444);
  try {
    fs.writeSync(fd, `${commit}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  fsyncDir(root);
}

/**
 * QC-j1-r5-3 (J11 for the CLI): a CLI verb, every one but `version`, runs only on a volume whose mark names this image's
 * own release. Before a start has marked the volume, or under another release's mark, the product's CLI would open (and
 * may migrate) the databases the mark is there to guard. Null when /data/RELEASE is a plain file naming this commit;
 * else the refusal. The mark is never followed through a link.
 */
export function cliMarkerProblem(root, commit) {
  const file = path.join(root, VOLUME_RELEASE);
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    if (e?.code === 'ENOENT') return 'This volume doesn’t say yet that this release runs on it (/data/RELEASE): the container is still starting. Run the command again once it answers on its port. Nothing was opened.';
    return 'The volume’s release mark (/data/RELEASE) couldn’t be read: nothing was opened.';
  }
  if (!st.isFile()) return 'The volume’s release mark (/data/RELEASE) isn’t a plain file: nothing was opened.';
  if (!/^[0-9a-f]{40}$/.test(commit)) return 'This image names no release commit (/app/RELEASE): nothing was opened.';
  let mark;
  try {
    mark = readHead(file, 100).split('\n')[0].trim();
  } catch {
    return 'The volume’s release mark (/data/RELEASE) couldn’t be read: nothing was opened.';
  }
  if (mark !== commit) return `This volume was last run by another release (${/^[0-9a-f]{40}$/.test(mark) ? mark.slice(0, 12) : 'unreadable'}), not this image’s (${commit.slice(0, 12)}): the container is still starting, or isn’t the one on this volume. Nothing was opened.`;
  return null;
}

/**
 * QC-j1-r7-5 (one definition of "empty", the supervisor's own): what the deploy script asks this image about a volume,
 * mounted read only, with no product code run on it. `volume-state` prints `mark <first line>` and exits 0 when
 * /data/RELEASE is a plain file; 4 when it is another kind of file; with no mark, 3 when the volume holds nothing but
 * keys, the mark's temporary names and empty folders (holdsData, the definition every start uses) and 5 when it holds
 * anything else; 9 when the volume couldn't be read. `volume-state record`: 5 when the first start's record
 * (keys/manifest.json) is there, 3 when it isn't, 9 when that couldn't be told.
 */
export function volumeProbe(root, what) {
  const l = layout(root);
  if (what === 'record') {
    try {
      fs.lstatSync(l.manifest);
      return { code: 5 };
    } catch (e) {
      return { code: e?.code === 'ENOENT' ? 3 : 9 };
    }
  }
  if (what !== undefined) return { code: 2 };
  const file = path.join(root, VOLUME_RELEASE);
  let st = null;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    if (e?.code !== 'ENOENT') return { code: 9 };
  }
  if (st) {
    if (!st.isFile()) return { code: 4 };
    try {
      return { code: 0, out: `mark ${readHead(file, 100).split('\n')[0].trim()}\n` };
    } catch {
      return { code: 9 };
    }
  }
  try {
    fs.readdirSync(root);
  } catch {
    return { code: 9 };
  }
  // A folder holdsData can't read counts as data: never "empty" on a failed look.
  return { code: holdsData(l) ? 5 : 3 };
}

/** What `tensorsquare version` prints: the form deploy/preflight.sh --running reads. */
export const versionText = (commit, image) => `commit ${commit}\nimage ${image || 'unnamed'}\n`;

/** `recovery:now`'s arguments: none, or `--pin` (J1: a point kept out of the rotation until the next pin). Else null. */
export function recoveryNowArgs(args) {
  if (args.length === 0) return { pin: false };
  if (args.length === 1 && args[0] === '--pin') return { pin: true };
  return null;
}

/**
 * What an ask's file wants (I3): 'pin' a pinned point, '' an ordinary one; anything else (or a read that failed: null)
 * is unreadable, and an unreadable ask fails rather than being taken as either.
 */
export function askWants(text) {
  if (text === 'pin') return true;
  if (text === '') return false;
  return null;
}

/**
 * The outcome `recovery:now` reports for its ask, from the point result that answered it: exit 0 only on a point made,
 * and for --pin only on one reported pinned (I3: an upgrade gated on the exit code never proceeds on a rotating point).
 */
export function askOutcome(r, askId, wantPin) {
  if (Array.isArray(r.unreadable) && r.unreadable.includes(askId)) return { code: 1, text: 'No recovery point was made for this ask: the supervisor could not read it. Ask again.' };
  if (!r.ok) return { code: 1, text: `No recovery point was made: ${String(r.reason ?? 'see the container log').replace(/\.$/, '')}.` };
  if (wantPin && r.pinned !== true) return { code: 1, text: `A recovery point was made but not pinned (/data/recovery/${r.point}.tar.gpg rotates out like any other): ask again with --pin before the upgrade.` };
  if (r.pinned === true) return { code: 0, text: `recovery point made and pinned (kept until the next pinned one): /data/recovery/${r.point}.pinned.tar.gpg` };
  return { code: 0, text: `recovery point made: /data/recovery/${r.point}.tar.gpg` };
}

/** Minutes between recovery points (TS_RECOVERY_MINUTES): 5 to 1440, else 30. */
export function recoveryMinutes(host) {
  const m = Number(host.TS_RECOVERY_MINUTES || 30);
  return Number.isInteger(m) && m >= 5 && m <= 1440 ? m : 30;
}

/** Thrown for a setting or state the host must fix: the message names the setting, never its value. */
export class SettingError extends Error {}

const given = (host, k) => (host[k] === undefined || host[k] === '' ? undefined : host[k]);

/** The Square's one public port: the host's PORT (Railway, Fly), else TS_PORT, else 8080. 1024 and up, never the Bank's. */
export function publicPort(host) {
  const name = given(host, 'PORT') !== undefined ? 'PORT' : 'TS_PORT';
  const raw = given(host, name) ?? '8080';
  const port = Number(raw);
  if (!/^\d{4,5}$/.test(raw) || port < 1024 || port > 65535 || port === BANK_MCP_PORT || port === BANK_ADMIN_PORT || BAD_PORTS.has(port)) {
    throw new SettingError(`${name} must be a port from 1024 to 65535 (not ${BANK_MCP_PORT} or ${BANK_ADMIN_PORT}, the Bank's, nor one browsers refuse)`);
  }
  return port;
}

/** A Fly app's name as Fly gives it (lower-case letters, digits and dashes): its address is https://<name>.fly.dev. */
const FLY_APP = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * TS_PUBLIC_URL: as written, an https origin (http only for a loopback address) with at most a trailing slash, checked
 * on the text before any URL normalisation (QC-a2-rc2-12). The host is a name or a bracketed IPv6 address
 * (QC-a2-verify-20). The parser's own error quotes the value, so it is never passed on (verify-5).
 * Unset on Fly (A4, H3): the app's own address, https://<FLY_APP_NAME>.fly.dev, which Fly sets and never changes for an
 * app (a custom domain added later is set here explicitly). Unset anywhere else: refused.
 */
export function publicUrl(host) {
  const raw = given(host, 'TS_PUBLIC_URL');
  const notOrigin = () => new SettingError('TS_PUBLIC_URL must be an origin only: https://host[:port], no user, path, query or fragment');
  if (!raw) {
    const fly = given(host, 'FLY_APP_NAME');
    if (fly === undefined) throw new SettingError('TS_PUBLIC_URL must be set: the address people and apps reach this Square at (https://…)');
    if (!FLY_APP.test(fly)) throw new SettingError('TS_PUBLIC_URL is unset and FLY_APP_NAME is not an app name as Fly gives one: set TS_PUBLIC_URL');
    return `https://${fly}.fly.dev`;
  }
  if (!/^https?:\/\/(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?\/?$/.test(raw)) throw notOrigin();
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw notOrigin();
  }
  const loopback = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(u.hostname) || u.hostname === 'localhost' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !loopback) throw new SettingError('TS_PUBLIC_URL must use https (http only for a loopback address)');
  return u.origin;
}

/** The environments, built from scratch, for one run's credentials folder (`run`). */
export function environments(host, l, run) {
  const port = publicPort(host);
  const origin = publicUrl(host);
  const creds = { square: `${run}/square`, worker: `${run}/worker`, bank: `${run}/bank`, cli: `${run}/cli` };
  const base = { PATH: '/usr/local/bin:/usr/bin:/bin', NODE_ENV: 'production', LANG: 'C.UTF-8' };
  const square = {
    ...base,
    HOME: l.square.root,
    TS_DATA_DIR: l.square.data,
    TS_SECRETS_DIR: l.square.secrets,
    TS_CUSTODY_DIR: l.square.custody,
    TS_LISTEN_HOST: '0.0.0.0',
    TS_PORT: String(port),
    TS_PUBLIC_URL: origin,
    TS_WEB_DIR: path.join(APP, 'apps/web/dist'),
    // On a host, history is stored on that host and said so (B4's "host" custody; docs/hosting.md), never "development".
    TS_CUSTODY: 'host',
    TS_TIMESTAMPS: 'off',
    TS_BANK_ADMIN_URL: `http://127.0.0.1:${BANK_ADMIN_PORT}/`,
    TS_BANK_MCP_URL: `http://127.0.0.1:${BANK_MCP_PORT}/mcp`,
    TS_BANK_WEB_DIR: path.join(APP, 'bank/apps/web/dist'),
    TS_HEALTH: 'full',
    // Where the recovery points are, for the owner's download (backup/recovery.ts), and how often they are made (the
    // card says so: QC-j1-r2-25). Set here, never taken from the host under this name.
    TS_RECOVERY_DIR: l.recovery,
    TS_RECOVERY_EVERY: String(recoveryMinutes(host)),
    TS_KEYS: 'prepared',
    TS_DATABASES: 'existing',
    TS_HANDLE: 'square',
    // The release includes TensorHall (A4, H5): on unless the host sets TS_HALL to anything else (off).
    TS_HALL: 'on',
  };
  for (const k of HOST_SETTINGS.square) if (given(host, k) !== undefined) square[k] = host[k];
  const bank = {
    ...base,
    HOME: l.bank.root,
    TB_PUBLIC_URL: `http://127.0.0.1:${BANK_MCP_PORT}`,
    TB_LISTEN_HOST: '127.0.0.1',
    TB_PUBLIC_PORT: String(BANK_MCP_PORT),
    TB_ADMIN_HOST: '127.0.0.1',
    TB_ADMIN_PORT: String(BANK_ADMIN_PORT),
    TB_DATA_DIR: l.bank.data,
    TB_ARTIFACTS_DIR: l.bank.artifacts,
    TB_BACKUPS_DIR: l.bank.backups,
    TB_SECRETS_DIR: l.bank.secrets,
    TB_MODELS_DIR: l.bank.models,
    TB_WEB_DIR: path.join(APP, 'bank/apps/web/dist'),
    TB_PLAYBOOKS_DIR: path.join(APP, 'bank/playbooks'),
    TB_SQUARE_UI_URL: `${origin}/bank`,
    TB_SQUARE_URL: `http://127.0.0.1:${port}`,
    TB_VECTORS: 'off',
    TB_SQUARE_MODE: '1',
    TB_KEYS: 'prepared',
    TB_DATABASES: 'existing',
    TB_SQUARE_KEY_FILE: path.join(creds.bank, 'square-key'),
    TB_CONNECTORS_KEY_FILE: path.join(creds.bank, 'connectors-key'),
    // Its own backups are sealed under the backup key (A3: one half of each recovery point).
    TB_BACKUP_KEY_FILE: path.join(creds.bank, 'backup-key'),
  };
  for (const k of HOST_SETTINGS.bank) if (given(host, k) !== undefined) bank[k] = host[k];
  // The first start's own steps are the only ones that may create the databases (QC-a2-rc2-3).
  const { TS_DATABASES: _s, ...squareInit } = square;
  const { TB_DATABASES: _b, ...bankInit } = bank;
  return {
    port,
    creds,
    square: { ...square, CREDENTIALS_DIRECTORY: creds.square },
    worker: { ...square, CREDENTIALS_DIRECTORY: creds.worker },
    cli: { ...square, CREDENTIALS_DIRECTORY: creds.cli },
    squareInit: { ...squareInit, CREDENTIALS_DIRECTORY: creds.square },
    bank,
    bankInit,
    bankCli: { ...bank, TB_SQUARE_KEY_FILE: path.join(creds.cli, 'square-key'), TB_CONNECTORS_KEY_FILE: path.join(creds.cli, 'connectors-key'), TB_BACKUP_KEY_FILE: path.join(creds.cli, 'backup-key') },
  };
}

/** Each process's keys, as systemd's credential names (the units' LoadCredential lines). */
const CREDENTIALS = {
  square: [['vault-key', 'keys/vault.key'], ['bank-key', 'keys/bank.key']],
  worker: [['vault-key', 'keys/vault.key'], ['bank-key', 'keys/bank.key']],
  cli: [['vault-key', 'keys/vault.key'], ['bank-key', 'keys/bank.key']],
  bank: [['square-key', 'keys/bank.key'], ['connectors-key', 'keys/connectors.key'], ['backup-key', 'keys/bank-backup.key']],
  bankCli: [['square-key', 'keys/bank.key'], ['connectors-key', 'keys/connectors.key'], ['backup-key', 'keys/bank-backup.key']],
};

// The supervisor's pid and its last recovery point's result (a3-qc2, class P): for `tensorsquare recovery:now` to ask for
// a point and read how it went. Root's, 0600, in this container's own memory (never the volume): gone with the container.
const SHM = '/dev/shm';
const SUPERVISOR_PID = '/dev/shm/tensorsquare-supervisor.pid';
/** An ask for a point (rc3-11): a root-only file named by its id, collected when the supervisor hears the signal. */
const ASK = /^tensorsquare-ask\.([0-9a-f]{16})$/;
/**
 * Each ask's answer, in a file of its own named by the ask's id (QC-j1-r2-11), kept until its caller reads it: a later
 * point never replaces an earlier ask's answer. Anything but an ask id names no file.
 */
export const askAnswerPath = (id) => (typeof id === 'string' && /^[0-9a-f]{16}$/.test(id) ? `/dev/shm/tensorsquare-answer.${id}.json` : null);
const POINT_WAIT_MS = 60 * 60_000;
/** Written whole, then renamed into place; asynchronous, never on the loop (class L), its failure logged. */
function writeShm(file, text) {
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  fs.promises
    .writeFile(tmp, text, { mode: 0o600 })
    .then(() => fs.promises.rename(tmp, file))
    .catch(() => log('error', 'a note for recovery:now could not be kept', { file: path.basename(file) }));
}
function writeSupervisorPid() {
  writeShm(SUPERVISOR_PID, String(process.pid));
}
function writeAnswers(r) {
  for (const a of r.asks) {
    const f = askAnswerPath(a);
    if (f) writeShm(f, JSON.stringify(r));
  }
}
/** A note in /dev/shm counts only if root wrote it: a plain file, root's, writable by no one else (rc2-10). */
function rootsOwn(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  return !!st && st.isFile() && st.uid === 0 && (st.mode & 0o022) === 0;
}
/** The supervisor's pid, only if that process is this image's supervisor (never a stale or reused number). */
function readSupervisorPid() {
  try {
    if (!rootsOwn(SUPERVISOR_PID)) return null;
    const pid = Number(fs.readFileSync(SUPERVISOR_PID, 'utf8'));
    if (!Number.isInteger(pid) || pid < 1) return null;
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('supervisor.mjs') ? pid : null;
  } catch {
    return null;
  }
}
/** This ask's answer, if the supervisor has written it (root's own file only); null until then. */
function readAnswer(id) {
  const f = askAnswerPath(id);
  try {
    if (!f || !rootsOwn(f)) return null;
    const r = JSON.parse(fs.readFileSync(f, 'utf8'));
    return Number.isInteger(r?.seq) && Array.isArray(r.asks) && r.asks.includes(id) ? r : null;
  } catch {
    return null;
  }
}

/** This run's credentials folder. Root's, 0711. */
function runFolder() {
  const dir = fs.mkdtempSync('/dev/shm/tensorsquare-');
  fs.chmodSync(dir, 0o711);
  return dir;
}

/**
 * A credentials folder: root's, readable and passable by one user's group only (0750), so the other user can't even
 * reach it; each key root's, 0440: the process can read it and change nothing.
 */
function writeCredentials(l, set, dir, owner) {
  if (fs.existsSync(dir)) return;
  fs.mkdirSync(dir, { mode: 0o700 });
  for (const [cred, file] of CREDENTIALS[set]) {
    const fd = fs.openSync(path.join(dir, cred), 'wx', 0o400);
    try {
      fs.writeSync(fd, readKey(l, file));
      fs.fchownSync(fd, 0, owner.gid);
      fs.fchmodSync(fd, 0o440);
    } finally {
      fs.closeSync(fd);
    }
  }
  fs.chownSync(dir, 0, owner.gid);
  fs.chmodSync(dir, 0o750);
}

/** Runs one of check.mjs's steps as a user, to the end; its stderr reaches the log. */
function step(name, owner, env) {
  return new Promise((resolve) => {
    const c = spawn(NODE, [path.join(APP, 'deploy/container/check.mjs'), name], { cwd: APP, env, uid: owner.uid, gid: owner.gid, stdio: ['ignore', 'ignore', 'inherit'] });
    c.on('error', () => resolve(1));
    c.on('exit', (code) => resolve(code ?? 1));
  });
}

/** On a completed volume: every folder as it must be, the record, every key in its form, every database. */
function admissionProblems(l) {
  const folders = checkFolders(l, OWNERS);
  return folders.length ? folders : checkComplete(l, OWNERS);
}

/**
 * Runs one of the products' CLIs to the end as its user, with a credentials folder of its own (removed after), and
 * returns its standard output; its errors reach the log. `which`: 'square' or 'bank'. `input`: bytes for its stdin.
 */
const steps = new Set();
/** Ends every step still running (a point's process being stopped). */
export function stopSteps() {
  for (const c of steps) c.kill('SIGTERM');
}
export function asUser(which, argvOrFn, l, opts = {}) {
  const run = runFolder();
  const envs = environments(process.env, opts.layout ?? l, run);
  const owner = which === 'bank' ? OWNERS.bank : OWNERS.square;
  return new Promise((resolve, reject) => {
    try {
      writeCredentials(l, which === 'bank' ? 'bankCli' : 'cli', envs.creds.cli, owner);
    } catch (e) {
      fs.rmSync(run, { recursive: true, force: true });
      return reject(e);
    }
    const env = { ...(which === 'bank' ? envs.bankCli : envs.cli), ...(opts.init ? { TS_DATABASES: undefined, TB_DATABASES: undefined } : {}) };
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
    const cli = which === 'bank' ? path.join(APP, 'bank/apps/server/dist/cli.js') : path.join(APP, 'apps/square-server/dist/cli.js');
    // Arguments that name a key take it from this step's own credentials folder (never a root-only path).
    const argv = typeof argvOrFn === 'function' ? argvOrFn(envs.creds.cli) : argvOrFn;
    const c = spawn(NODE, [cli, ...argv], { cwd: which === 'bank' ? path.join(APP, 'bank/apps/server') : APP, env, uid: owner.uid, gid: owner.gid, stdio: [opts.input ? 'pipe' : 'ignore', 'pipe', 'inherit'] });
    steps.add(c);
    const out = [];
    c.stdout.on('data', (d) => out.push(d));
    if (opts.input) c.stdin.end(opts.input);
    c.on('error', () => {
      steps.delete(c);
      fs.rmSync(run, { recursive: true, force: true });
      reject(new RecoveryError(`the ${which === 'bank' ? 'Bank' : 'Square'} step could not be started`));
    });
    c.on('close', (code) => {
      steps.delete(c);
      fs.rmSync(run, { recursive: true, force: true });
      if (code === 0) resolve(Buffer.concat(out).toString('utf8'));
      else reject(new RecoveryError(`the ${which === 'bank' ? 'Bank' : 'Square'} step ${argv[0]} failed (above)`));
    });
  });
}

/** Whether a folder holds any file (folders alone don't count); one entry at a time; unreadable counts as holding. */
function holdsAnyFile(dir) {
  let d;
  try {
    d = fs.opendirSync(dir);
  } catch (e) {
    return e.code !== 'ENOENT';
  }
  try {
    for (let e = d.readSync(); e; e = d.readSync()) {
      if (!e.isDirectory() || holdsAnyFile(path.join(dir, e.name))) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    d.closeSync();
  }
}

/** Copies a file to a layout path with its owner and mode (a restore's staged tree). */
function put(src, dest, owner, mode) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  fs.chownSync(dest, owner.uid, owner.gid);
  fs.chmodSync(dest, mode);
}
/** Copies a folder's tree to a layout path, every folder and file its user's (folders 0700, files 0600). */
function putTree(src, dest, owner) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  fs.chownSync(dest, owner.uid, owner.gid);
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.isDirectory()) putTree(path.join(src, e.name), path.join(dest, e.name), owner);
    else if (e.isFile()) put(path.join(src, e.name), path.join(dest, e.name), owner, 0o600);
  }
}

/** The restore's own scratch names inside /data/.restore: anything else there is someone else's data (QC-a3-rc-38). */
const SCRATCH = new Set(['open', 'tree', 'check']);
const onlyScratch = (dir) => fs.readdirSync(dir).every((n) => SCRATCH.has(n));

/**
 * `restore`, as the container's own command on an empty volume (A3, recovery.mjs): the bundle at /restore/bundle and
 * the recovery key at /restore/key (both mounted read-only). Everything happens in /data/.restore until it is put in
 * place: opened and checked against its manifest; staged as this layout (the keys, the Square's files, the Bank's
 * backup); the Square's databases and history checked read-only before any product opens them; sanitized (the Bank by
 * its own restore, with no earlier bank: paused, every credential revoked, leased work withdrawn; the Square's copy
 * voided by backup:after-restore); flushed; then put in place, and the first-start record written last.
 * No resume (a3-qc2, class R5): a run stopped before it puts files in place starts over from the bundle the next time; one
 * stopped while putting them in place leaves a volume that every restore and start refuses (start on a new volume).
 */
async function restore() {
  if (process.getuid?.() !== 0) {
    log('error', 'The restore must start as the container’s root. Do not set a user for this image.');
    process.exit(1);
  }
  const l = layout('/data');
  const BUNDLE = '/restore/bundle';
  const KEY = '/restore/key';
  // Drill images only: TS_RESTORE_HALT_AFTER=<point> stops the restore there, as a crash would (deploy/test/container-drill.sh).
  // Honoured only in the drill's own image (its build folder held DRILL, which bakes in deploy/container/.drill-build): a
  // shipped image has no such file, so no host setting can make a deployed restore stop part way.
  const halt = (at) => {
    if (DRILL_BUILD && process.env.TS_RESTORE_HALT_AFTER === at) {
      log('info', 'restore halted for a drill', { at });
      process.exit(3);
    }
  };
  let placing = false;
  try {
    publicPort(process.env);
    publicUrl(process.env);
    const isFile = (p) => fs.lstatSync(p, { throwIfNoEntry: false })?.isFile() === true;
    if (!isFile(BUNDLE) || !isFile(KEY)) throw new SettingError('restore needs the bundle at /restore/bundle and its recovery key at /restore/key, each a file (mount them read-only)');
    if (fs.lstatSync(l.root).isSymbolicLink()) throw new SettingError('/data must be the volume: a folder, not a link');
    // The recovery key given from outside (QC-a3-6, rc-5): readable by its owner alone, that owner not one of the products'
    // users (the Bank's restore runs as its user beside this mount), and in a recovery key's form (either install's).
    const keyStat = fs.statSync(KEY);
    if (keyStat.mode & 0o077) throw new SettingError('the recovery key at /restore/key can be read by other users: make it its owner’s only (chmod 600 on the host) and run again');
    if ([OWNERS.square.uid, OWNERS.bank.uid].includes(keyStat.uid)) throw new SettingError('the recovery key at /restore/key belongs to one of the products’ users: give it to the host user that runs the container (chown) and run again');
    if (!RECOVERY_KEY.test(fs.readFileSync(KEY, 'utf8'))) throw new SettingError('/restore/key is not a recovery key');
    // The volume, before anything changes: no record, nothing outside /data/.restore, and nothing in it but this
    // restore's own scratch. Anything else (a completed Square, other data, or a restore stopped while it was putting
    // files in place) is refused, unchanged.
    if (fs.lstatSync(l.manifest, { throwIfNoEntry: false })) throw new SettingError('This volume already holds a Square (its first-start record): nothing was changed. Keep this volume and restore onto a new one (name it in TS_VOLUME; docs/hosting.md for Railway and Fly)');
    if (fs.existsSync(l.restoring) && (!fs.lstatSync(l.restoring).isDirectory() || !onlyScratch(l.restoring))) throw new SettingError('/data/.restore holds something this restore did not make: nothing was changed. Keep this volume and restore onto a new one (name it in TS_VOLUME; docs/hosting.md for Railway and Fly)');
    for (const name of fs.readdirSync(l.root)) {
      if (name === '.restore' || name === 'lost+found') continue;
      if (holdsAnyFile(path.join(l.root, name)) || !fs.lstatSync(path.join(l.root, name)).isDirectory()) {
        throw new SettingError('This volume holds data, or was stopped while a restore was putting files in place: nothing was changed. Keep this volume and restore onto a new one (name it in TS_VOLUME; docs/hosting.md for Railway and Fly)');
      }
    }
    const started = new Date().toISOString();
    // From the start, every time: an earlier run's scratch goes.
    fs.rmSync(l.restoring, { recursive: true, force: true });
    // Root's, passable but not listable (0711, as the volume's root): the products' users reach their staged parts.
    fs.mkdirSync(l.restoring, { mode: 0o711 });
    fs.chmodSync(l.restoring, 0o711);
    log('info', 'restore: opening the bundle', { started });
    const opened = path.join(l.restoring, 'open');
    fs.mkdirSync(opened, { mode: 0o700 });
    let m;
    try {
      openSealed(BUNDLE, KEY, opened);
      m = checkOpened(opened);
      // And the Square's backup against its own manifest: whole when it was made (a3-qc2, class R5).
      checkSquareBackup(path.join(opened, 'square-backup', m.square_backup));
    } catch (e) {
      // A bundle that won't open, or isn't whole, leaves nothing behind.
      fs.rmSync(l.restoring, { recursive: true, force: true });
      throw e;
    }
    const tl = layout(path.join(l.restoring, 'tree'));
    // Staged as this layout: the keys (and the recovery key given, which the record will name), the Square's files,
    // and the Bank's backup where its own restore takes it from.
    fs.mkdirSync(tl.root, { mode: 0o711 });
    const prepared = prepareFolders(tl, OWNERS);
    if (prepared.length) throw new RecoveryError('the restore could not stage its files');
    for (const k of BUNDLE_KEYS) put(path.join(opened, 'keys', k), path.join(tl.keys, k), OWNERS.root, 0o400);
    put(KEY, path.join(tl.keys, 'recovery.key'), OWNERS.root, 0o400);
    const sb = path.join(opened, 'square-backup', m.square_backup);
    // Both databases come from the bundle (QC-a3-1): a restore never makes one, and nothing below may.
    for (const f of ['square.db', 'history.db']) {
      if (!fs.existsSync(path.join(sb, f))) throw new RecoveryError(`the bundle's Square backup holds no ${f}`);
      put(path.join(sb, f), path.join(tl.square.data, f), OWNERS.square, 0o600);
    }
    for (const d of ['artifacts', 'restored']) putTree(path.join(sb, d), path.join(tl.square.data, d), OWNERS.square);
    putTree(path.join(sb, 'custody'), tl.square.custody, OWNERS.square);
    for (const f of ['history-keys.json', 'seal.key', 'square-identity.pem']) put(path.join(sb, 'secrets', f), path.join(tl.square.secrets, f), OWNERS.square, 0o400);
    put(path.join(opened, 'bank', m.bank_backup), path.join(tl.bank.backups, 'uploaded', m.bank_backup), OWNERS.bank, 0o600);
    for (const d of [path.join(tl.bank.backups, 'uploaded')]) fs.chownSync(d, OWNERS.bank.uid, OWNERS.bank.gid);
    // Check, then open (a3-qc2, class R5): both Square databases read-only (an SQLite header with a schema), then the
    // Square's own read-only verifiers on its backup, as deploy/recovery.sh's drill runs them: its history against its
    // custody, and the bundled vault key against the credentials it sealed. Only then does any product open anything.
    const dbProblems = databaseProblems(tl, OWNERS, DATABASES.filter((d) => d.owner === 'square'));
    if (dbProblems.length) throw new RecoveryError(`the bundle's Square databases can't be used (${dbProblems.join('; ')})`);
    // A copy of the Square's backup for its user to read (the opened bundle stays root's), and a scratch folder.
    const check = path.join(l.restoring, 'check');
    putTree(sb, path.join(check, 'backup'), OWNERS.square);
    fs.mkdirSync(path.join(check, 'scratch'), { mode: 0o700 });
    fs.chownSync(path.join(check, 'scratch'), OWNERS.square.uid, OWNERS.square.gid);
    fs.chownSync(check, OWNERS.square.uid, OWNERS.square.gid);
    fs.chmodSync(check, 0o700);
    // Integrity, schema and every named artifact, read only (rc2-4, rc2-5), then history and the vault key.
    await asUser('square', ['backup:verify-databases', path.join(check, 'backup')], tl);
    await asUser('square', ['backup:verify-history', path.join(check, 'backup'), path.join(check, 'scratch')], tl);
    await asUser('square', (creds) => ['backup:verify-vault', path.join(check, 'backup'), path.join(creds, 'vault-key')], tl);
    for (const d of [check, opened]) fs.rmSync(d, { recursive: true, force: true });
    halt('staged');
    // The Bank by its own restore, with no earlier bank: paused, every credential revoked, leased work withdrawn.
    await asUser('bank', ['restore:prepare', m.bank_backup, '--uploaded', '--key-stdin'], tl, { init: true, input: fs.readFileSync(path.join(tl.keys, 'bank-backup.key')) });
    await asUser('bank', ['restore:apply'], tl, { init: true });
    // The Square's copy voided before anything listens (backup/after-restore.ts), on the databases restored
    // (TS_DATABASES=existing, QC-a3-1): one missing is refused, never made.
    await asUser('square', ['backup:after-restore', '--started', started, '--bank-snapshot', m.bank_snapshot_at], tl);
    if (spawnSync('sync', ['-f', tl.root]).status !== 0) throw new RecoveryError('the restored files could not be flushed');
    const problems = [...checkFolders(tl, OWNERS), ...checkComplete(tl, OWNERS, { record: false })];
    if (problems.length) throw new RecoveryError(`the restored files are not complete (${problems.join('; ')})`);
    halt('sanitized');
    // Put in place: four renames on one volume, each part from this run's staging; then the record, last.
    log('info', 'restore: putting it in place');
    placing = true;
    for (const part of ['keys', 'recovery', 'square', 'bank']) {
      const src = path.join(tl.root, part);
      const dest = path.join(l.root, part);
      if (!fs.existsSync(src)) throw new RecoveryError(`the staged ${part} folder is missing`);
      if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true }); // checked above: empty folders only, never data
      fs.renameSync(src, dest);
      halt(`moved-${part}`);
    }
    fs.chownSync(l.root, 0, 0);
    fs.chmodSync(l.root, 0o711);
    fsyncDir(l.root);
    const whole = [...checkFolders(l, OWNERS), ...checkComplete(l, OWNERS, { record: false })];
    if (whole.length) throw new RecoveryError(`the restored volume is not complete (${whole.join('; ')})`);
    writeRecord(l, OWNERS);
    fs.rmSync(l.restoring, { recursive: true, force: true });
    fsyncDir(l.root);
    // J11: the restoring release's commit: going back meets the release the restore was made for.
    writeVolumeRelease(l.root, readRelease().commit);
    log('info', 'restore complete: start the container as usual. It starts paused and signed out; the operator gives the owner a reset link (tensorsquare owner:reset --confirm <username>)', { started });
    process.exit(0);
  } catch (e) {
    if (e instanceof SettingError || e instanceof RecoveryError) {
      const text = e.message.replace(/\.$/, '');
      log(
        'error',
        e instanceof SettingError
          ? `restore refused: ${text}. Nothing was started.`
          : placing
            ? `restore stopped while putting files in place: ${text}. Nothing was started, and this volume can't be used: keep it and restore onto a new one (name it in TS_VOLUME; docs/hosting.md for Railway and Fly).`
            : `restore stopped: ${text}. Nothing was started; run it again (it starts over from the bundle).`,
      );
      process.exit(1);
    }
    fail(e);
  }
}

/** Kills every process of one user (the Bank's), by its /proc status, never by name: the main one and any CLI. */
function killUser(uid) {
  let d;
  try {
    d = fs.opendirSync('/proc');
  } catch {
    return;
  }
  try {
    for (let e = d.readSync(); e; e = d.readSync()) {
      if (!/^\d+$/.test(e.name)) continue;
      try {
        const m = /^Uid:\s+(\d+)\s+(\d+)/m.exec(fs.readFileSync(`/proc/${e.name}/status`, 'utf8'));
        if (m && (Number(m[1]) === uid || Number(m[2]) === uid)) process.kill(Number(e.name), 'SIGKILL');
      } catch {
        // gone already
      }
    }
  } finally {
    d.closeSync();
  }
}

/** Whether something answers on the Square's port on loopback. */
function answers(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(1000, () => done(false));
  });
}

/** An unexpected error: logged by its code only, never its message (a path or a value can be in it: QC-a2-verify-5). */
function fail(e) {
  log('error', 'the supervisor stopped on an unexpected error', { code: typeof e?.code === 'string' ? e.code : 'unknown' });
  process.exit(1);
}

async function main() {
  if (process.getuid?.() !== 0) {
    log('error', 'The supervisor must start as the container’s root, to give the Square and the Bank users of their own; it runs no application code as root. Do not set a user for this image.');
    process.exit(1);
  }
  const l = layout('/data');
  let envs;
  let run;
  try {
    run = runFolder();
    envs = environments(process.env, l, run);
    if (given(process.env, 'TS_PUBLIC_URL') === undefined) log('info', 'TS_PUBLIC_URL is unset: this Square uses its Fly app’s own address (set TS_PUBLIC_URL for a domain of your own)', { address: envs.square.TS_PUBLIC_URL });
    // Settings first, by the products' own loaders, as their users: a start they'd refuse touches nothing on the volume.
    if ((await step('settings-square', OWNERS.square, envs.square)) !== 0) throw new SettingError('the Square refused its settings (above)');
    if ((await step('settings-bank', OWNERS.bank, envs.bank)) !== 0) throw new SettingError('the Bank refused its settings (above)');
    // Then the volume, classified before anything on it is changed (QC-a2-rc2-9).
    // A restore's folder (rc-41): never started over by an ordinary start. With the record written, the restore had
    // finished and only its scratch is left, which goes; without it, the restore didn't finish (a3-qc2, no resume).
    if (fs.existsSync(l.restoring)) {
      if (fs.existsSync(l.manifest) && fs.lstatSync(l.restoring).isDirectory() && onlyScratch(l.restoring)) {
        fs.rmSync(l.restoring, { recursive: true, force: true });
        fsyncDir(l.root);
      } else {
        throw new SettingError('A restore was started on this volume and did not finish: nothing was started. Run the restore again (it starts over from the bundle); if it says this volume can’t be used, keep it and restore onto a new one (name it in TS_VOLUME; docs/hosting.md for Railway and Fly).');
      }
    }
    const state = volumeState(l);
    if (state === 'used') {
      throw new SettingError('The volume holds data but no record of a completed first start (keys/manifest.json): nothing was changed. Keep this volume: start a new Square on a volume of its own (docs/container.md, Starting over; docs/hosting.md for Railway and Fly), or restore a recovery point onto a new volume (docs/container.md, Backups and restore); ask for help with this one.');
    }
    if (state === 'empty') {
      // A first start (or one interrupted before its databases). Everything already there is checked before the first
      // change (QC-a2-verify-13); then folders, keys, the databases by the products, the record.
      const wrong = checkBeforeFirstStart(l, OWNERS);
      if (wrong.length) throw new SettingError(`the volume can't be used as it is, and nothing was changed: ${wrong.join('; ')}`);
      const folders = prepareFolders(l, OWNERS);
      if (folders.length) throw new SettingError(`the volume can't be used as it is: ${folders.join('; ')}`);
      log('info', 'first start on a volume with nothing on it yet: keys made', { made: makeKeys(l, OWNERS) });
      // Nothing but keys until the record (a3-qc2, class K2): the record pins the recovery key; a stop before it starts over.
      writeCredentials(l, 'square', envs.creds.square, OWNERS.square);
      writeCredentials(l, 'bank', envs.creds.bank, OWNERS.bank);
      // J11: the release that makes the databases, marked before it makes them.
      writeVolumeRelease(l.root, readRelease().commit);
      if ((await step('init-square', OWNERS.square, envs.squareInit)) !== 0) throw new SettingError('the Square could not make its databases (above)');
      if ((await step('init-bank', OWNERS.bank, envs.bankInit)) !== 0) throw new SettingError('the Bank could not make its database (above)');
      writeRecord(l, OWNERS);
      // The recovery key's one copy for the Square (A3): the owner downloads it once from Settings, which removes it;
      // the host keeps its own (keys/recovery.key). Written after the record: a start interrupted before it is a
      // completed volume whose key the operator hands over instead.
      // Written whole under a temporary name, then made the Square's and renamed (rc2-28, rc3-13): the copy only ever
      // appears complete. One left by a stop part-way (root's if before the chown, the Square's if between the chown and
      // the rename) keeps its .part name, which nothing reads, and is swept at the next start (a4-24).
      const once = path.join(l.square.secrets, 'recovery-key-once');
      const tmpOnce = `${once}.${randomBytes(6).toString('hex')}.part`;
      const fd = fs.openSync(tmpOnce, 'wx', 0o400);
      try {
        fs.writeSync(fd, readKey(l, 'keys/recovery.key'));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.chownSync(tmpOnce, OWNERS.square.uid, OWNERS.square.gid);
      fs.renameSync(tmpOnce, once);
      fsyncDir(l.square.secrets);
      log('info', 'first start complete');
    }
    // A key copy left part-written by a stop at the first start (rc3-13): never the Square's copy, so it goes.
    for (const n of fs.existsSync(l.square.secrets) ? fs.readdirSync(l.square.secrets) : []) if (/^recovery-key-once\.[0-9a-f]{12}\.part$/.test(n)) fs.rmSync(path.join(l.square.secrets, n), { force: true });
    const problems = admissionProblems(l);
    if (problems.length) throw new SettingError(`Keys, data or folders are missing or wrong: nothing was changed and nothing started (${problems.join('; ')}). Keep this volume: restore a recovery point onto a new one (name it in TS_VOLUME; docs/hosting.md for Railway and Fly); ask for help with this one (docs/container.md, Backups and restore).`);
    // J11: this release runs on the volume from here, and the Square opens (and may migrate) its databases next.
    writeVolumeRelease(l.root, readRelease().commit);
    writeCredentials(l, 'square', envs.creds.square, OWNERS.square);
    writeCredentials(l, 'worker', envs.creds.worker, OWNERS.square);
    writeCredentials(l, 'bank', envs.creds.bank, OWNERS.bank);
  } catch (e) {
    if (run) fs.rmSync(run, { recursive: true, force: true });
    if (e instanceof SettingError) {
      log('error', e.message);
      process.exit(1);
    }
    fail(e);
  }

  const SQUARE = { name: 'square', owner: OWNERS.square, args: ['apps/square-server/dist/main.js'], cwd: APP };
  const OTHERS = [
    { name: 'bank', owner: OWNERS.bank, args: ['dist/main.js'], cwd: path.join(APP, 'bank/apps/server') },
    { name: 'worker', owner: OWNERS.square, args: ['--max-semi-space-size=1', 'apps/worker/dist/main.js'], cwd: APP },
  ];
  const running = new Map();
  let pointProc = null;
  // The loop's delay (class L): a hold-up over 250 ms is an error line; its maximum is logged at stop.
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
  let loopMax = 0;
  setInterval(() => {
    const ms = Math.round(loopDelay.max / 1e6);
    loopMax = Math.max(loopMax, ms);
    if (ms > 250) log('error', "the supervisor's loop was held up", { ms });
    loopDelay.reset();
  }, 2000).unref();
  let stopping = false;
  let failed = false;
  let squareAsked = false;
  const settle = () => {
    // The Square stops last: its public port is never free while the Bank's user still runs.
    if (running.size === 1 && running.has('square') && !squareAsked) {
      squareAsked = true;
      running.get('square').kill('SIGTERM');
    }
    if (running.size) return;
    if (pointProc) {
      // Cut short by the stop (rc2-9): said, as every other end of a point is; what it left goes at the next point.
      log('info', 'a recovery point was cut short by the stop');
      pointProc.kill('SIGKILL');
    }
    fs.rmSync(run, { recursive: true, force: true });
    log(failed ? 'error' : 'info', failed ? 'stopped, with a failure (above): the host restarts the container' : 'stopped', { loop_max_ms: Math.max(loopMax, Math.round(loopDelay.max / 1e6)) });
    process.exit(failed ? 1 : 0);
  };
  const stopAll = (why) => {
    if (why === 'failure') failed = true;
    if (stopping) return;
    stopping = true;
    log('info', 'stopping');
    if (pointProc) pointProc.kill('SIGTERM');
    for (const [name, proc] of running) if (name !== 'square') proc.kill('SIGTERM');
    setTimeout(() => {
      if (!running.size) return;
      failed = true; // a forced stop is a failure, never a clean exit
      killUser(OWNERS.bank.uid); // the Bank's user first, while the Square still holds its port
      for (const [name, proc] of running) {
        log('error', 'a process did not stop in time: killed', { process: name });
        proc.kill('SIGKILL');
      }
    }, STOP_GRACE_MS).unref();
    settle();
  };
  process.on('SIGTERM', () => stopAll('signal'));
  process.on('SIGINT', () => stopAll('signal'));

  const start = (p) => {
    const proc = spawn(NODE, p.args, { cwd: p.cwd, env: envs[p.name], uid: p.owner.uid, gid: p.owner.gid, stdio: ['ignore', 'inherit', 'inherit'] });
    running.set(p.name, proc);
    let ended = false;
    const onEnd = (code, signal, how) => {
      if (ended) return;
      ended = true;
      running.delete(p.name);
      // The Square gone while it wasn't asked to stop: every process of the Bank's user ends at once.
      if (p.name === 'square' && !squareAsked) killUser(OWNERS.bank.uid);
      if (stopping) {
        log('info', 'process stopped', { process: p.name, code, signal });
        // After SIGTERM: a clean exit, or ended by that signal; anything else is a failure, and so is the Square ending
        // before it was asked, out of the stop's order (QC-a2-verify-16).
        if (!(code === 0 || signal === 'SIGTERM') || (p.name === 'square' && !squareAsked)) failed = true;
        settle();
        return;
      }
      // One process ended on its own: the container stops, for the host to restart it whole (QC-a2-rc2-2).
      log('error', how === 'spawn' ? 'a process could not be started: stopping the container' : 'a process ended: stopping the container', { process: p.name, code, signal });
      stopAll('failure');
    };
    proc.on('error', () => onEnd(null, null, 'spawn'));
    proc.on('exit', (code, signal) => onEnd(code, signal, 'exit'));
    log('info', 'started', { process: p.name, pid: proc.pid, user: p.owner.name });
  };

  // The Square first; the Bank and the worker once its port answers (QC-a2-verify-3).
  start(SQUARE);
  const deadline = Date.now() + LISTEN_WAIT_MS;
  while (!stopping && !(await answers(envs.port))) {
    if (Date.now() > deadline) {
      log('error', 'the Square did not start listening within two minutes: stopping the container');
      stopAll('failure');
      return;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!stopping) for (const p of OTHERS) start(p);
  // Recovery points: each made by a process of its own (point.mjs), never on this loop. The first a few minutes after
  // start, then every TS_RECOVERY_MINUTES (default 30), and when `tensorsquare recovery:now` asks (SIGUSR2): this is the
  // only creator (a3-qc2, class P), one at a time; an ask during a point is made right after it. Every end is logged,
  // with its exit and signal, and each ask's answer kept in its own file for recovery:now. Never a failure of the container.
  let pointSeq = 0;
  let askedNext = false;
  // The asks heard but not yet answered (rc3-11): the next asked point started takes them all, so a point already under
  // way, or one started before the ask was heard, never answers it, whatever the clock does.
  const pendingAsks = new Map(); // ask id -> true (a pin: `recovery:now --pin`), false, or null (unreadable: it fails)
  const point = (why) => {
    if (stopping) return;
    if (pointProc) {
      if (why === 'asked') askedNext = true;
      return;
    }
    let result = null;
    let ended = false;
    const asks = why === 'asked' ? [...pendingAsks.keys()] : [];
    // One point answers every ask it takes; pinned if any of them asked for a pin. An unreadable ask is answered as
    // failed (I3), whatever the point.
    const pin = asks.some((a) => pendingAsks.get(a) === true);
    const unreadable = asks.filter((a) => pendingAsks.get(a) === null);
    for (const a of asks) pendingAsks.delete(a);
    const proc = spawn(NODE, [path.join(HERE, 'point.mjs'), why, ...(pin ? ['pin'] : [])], { cwd: APP, env: process.env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    pointProc = proc;
    proc.on('message', (msg) => {
      result = msg;
    });
    const end = (code, signal, spawnFailed) => {
      if (ended) return;
      ended = true;
      pointProc = null;
      const ok = code === 0 && typeof result?.point === 'string';
      const reason = ok ? null : typeof result?.error === 'string' ? result.error : spawnFailed ? 'the point process could not start' : signal ? `stopped (${signal})` : 'ended without a point';
      if (!ok) log('error', 'no recovery point was made', { why, code, signal, reason });
      pointSeq += 1;
      writeAnswers({ seq: pointSeq, why, asks, unreadable, ok, point: ok ? result.point : null, pinned: ok && result.pinned === true, reason });
      if (askedNext && !stopping) {
        askedNext = false;
        point('asked');
      }
    };
    proc.on('error', () => end(null, null, true));
    proc.on('exit', (code, signal) => end(code, signal, false));
  };
  // Root's ask files only (a product user can't plant one: /dev/shm notes are trusted only if root's, rc2-10); read
  // without blocking the loop (class L).
  const collectAsks = async () => {
    for (const n of await fs.promises.readdir(SHM)) {
      const m = ASK.exec(n);
      if (!m) continue;
      const f = path.join(SHM, n);
      const st = await fs.promises.lstat(f).catch(() => null);
      // An ask is published whole (written under another name, then renamed): a read that fails is unreadable (I3).
      if (st?.isFile() && st.uid === 0 && (st.mode & 0o022) === 0) pendingAsks.set(m[1], askWants(await fs.promises.readFile(f, 'utf8').catch(() => null)));
      await fs.promises.rm(f, { force: true }).catch(() => undefined);
    }
  };
  // One collection at a time (I3): signals that overlap queue behind it, so no ask is read by two.
  let collecting = Promise.resolve();
  process.on('SIGUSR2', () => {
    collecting = collecting
      .then(collectAsks)
      .catch(() => undefined)
      .then(() => point('asked'));
  });
  writeSupervisorPid();
  const every = recoveryMinutes(process.env) * 60_000;
  // Drill images only: the first point sooner (TS_RECOVERY_FIRST_SEC), so a drill can stop the Square while one runs.
  const firstSec = Number(process.env.TS_RECOVERY_FIRST_SEC);
  const first = DRILL_BUILD && Number.isInteger(firstSec) && firstSec > 0 ? firstSec * 1000 : Math.min(every, 5 * 60_000);
  setTimeout(() => point('first'), first).unref();
  setInterval(() => point('scheduled'), every).unref();
}

/**
 * `tensorsquare <verb>` through exec: the Square's CLI as its user, with its keys, after the same checks as a start.
 * `tensorsquare bank models:fetch`: the Bank's model download as the Bank's user. Signals are handled from the first
 * line; the CLI's credentials are removed however it ends (QC-a2-rc2-13). The secret-printing verbs' output goes to a
 * root-only file under /data/keys (QC-a2-verify-4); only its path is printed.
 */
async function cli(argv) {
  let run = null;
  let child = null;
  const cleanup = () => {
    if (run) fs.rmSync(run, { recursive: true, force: true });
    run = null;
  };
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(sig, () => {
      if (child) child.kill(sig);
      else {
        cleanup();
        process.exit(1);
      }
    });
  }
  const refuse = (text) => {
    cleanup();
    say(text);
    process.exit(1);
  };
  if (process.getuid?.() !== 0) refuse('Run this as the container’s root (podman exec / docker exec do by default): it runs the CLI as the product’s own user.');
  const bank = argv[0] === 'bank';
  const verb = bank ? argv[1] : argv[0];
  if (!bank && verb === 'version') {
    // I2: the commit this image was built from, and its name; nothing else is read or written.
    let rel = { commit: 'unknown', image: 'unnamed' };
    try {
      rel = readRelease();
    } catch {
      // an image built without a release file reports unknown
    }
    fs.writeSync(1, versionText(rel.commit, rel.image));
    process.exit(0);
  }
  if (bank && !BANK_VERBS.has(verb)) refuse(`tensorsquare bank takes: ${[...BANK_VERBS].join(', ')}`);
  if (!bank && BLOCKED_VERBS.has(verb)) refuse(`${verb} isn't available in the container: the running service does that work.`);
  {
    // QC-j1-r5-3: nothing but `version` before the volume's mark names this image's release.
    let commit = 'unknown';
    try {
      commit = readRelease().commit;
    } catch {
      // no release file: refused below
    }
    const marked = cliMarkerProblem('/data', commit);
    if (marked) refuse(marked);
  }
  if (!bank && verb === 'recovery:now') {
    const args = recoveryNowArgs(argv.slice(1));
    if (!args) refuse('recovery:now takes nothing, or --pin (a point kept until the next pinned one: before an upgrade).');
    // A recovery point now (before an upgrade, or to download one): asked of the supervisor, the only creator (a3-qc2,
    // class P); its name on success. A point being made already finishes first, then this one is made.
    const l0 = layout('/data');
    const problems0 = admissionProblems(l0);
    if (problems0.length) refuse(`This volume isn't ready (${problems0.join('; ')}).`);
    const pid = readSupervisorPid();
    // This ask by its own id (rc3-11): only the point started with it among its asks answers it, never one already under
    // way (rc2-8), and never by the clock.
    const askId = randomBytes(8).toString('hex');
    const askFile = path.join(SHM, `tensorsquare-ask.${askId}`);
    // Published whole (I3): written under a name the supervisor never collects, then renamed to the ask's.
    const askPart = path.join(SHM, `.tensorsquare-askpart.${askId}`);
    try {
      if (!pid) throw new Error('no supervisor');
      fs.writeFileSync(askPart, args.pin ? 'pin' : '', { mode: 0o600, flag: 'wx' });
      fs.renameSync(askPart, askFile);
      process.kill(pid, 'SIGUSR2');
    } catch {
      fs.rmSync(askPart, { force: true });
      fs.rmSync(askFile, { force: true });
      refuse('No recovery point was made: the container’s supervisor is not running (start the container, then ask again).');
    }
    say('Asked for a recovery point; waiting for it (a few minutes on a large Square).');
    const deadline = Date.now() + POINT_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
      const r = readAnswer(askId);
      if (r) {
        fs.rmSync(askAnswerPath(askId), { force: true });
        const out = askOutcome(r, askId, args.pin);
        if (out.code === 0) {
          say(out.text);
          process.exit(0);
        }
        refuse(out.text);
      }
    }
    refuse('No recovery point was made within an hour: see the container log.');
  }
  if (!bank && verb === 'owner:create') refuse('owner:create isn’t available in the container: it asks for a password at the terminal. Use owner:invite: its link lets the owner make the account in the browser.');
  const toFile = !bank && SECRET_VERBS.has(verb);
  const l = layout('/data');
  const problems = admissionProblems(l);
  if (problems.length) refuse(`This volume isn't ready (${problems.join('; ')}). Start the container first: its first start, on a volume with nothing on it yet, makes the keys.`);
  const out = [];
  try {
    run = runFolder();
    const envs = environments(process.env, l, run);
    const owner = bank ? OWNERS.bank : OWNERS.square;
    writeCredentials(l, bank ? 'bankCli' : 'cli', envs.creds.cli, owner);
    child = spawn(NODE, bank ? [path.join(APP, 'bank/apps/server/dist/cli.js'), ...argv.slice(1)] : [path.join(APP, 'apps/square-server/dist/cli.js'), ...argv], {
      cwd: bank ? path.join(APP, 'bank/apps/server') : APP,
      env: bank ? envs.bankCli : envs.cli,
      uid: owner.uid,
      gid: owner.gid,
      stdio: toFile ? ['inherit', 'pipe', 'inherit'] : 'inherit',
    });
  } catch (e) {
    refuse(e instanceof SettingError ? e.message : 'The CLI could not be started.');
  }
  if (toFile) child.stdout.on('data', (c) => out.push(c));
  child.on('error', () => refuse('The CLI could not be started.'));
  child.on('close', (code, signal) => {
    cleanup();
    const text = Buffer.concat(out);
    if (text.length) {
      const file = path.join(l.keys, `${verb.replace(':', '-')}-${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}-${randomBytes(4).toString('hex')}.txt`);
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        for (let off = 0; off < text.length; ) off += fs.writeSync(fd, text, off, text.length - off);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      say(`Its output holds a secret, so it is in a file only the container's root can read:\n  ${file}\nRead it, then delete it:\n  podman exec <container> cat ${file}\n  podman exec <container> rm ${file}`);
    }
    process.exit(code ?? (signal ? 1 : 0));
  });
}

/**
 * Consult 3 J12: `settings`: the supervisor's own settings checks and the products' loaders, on the environment a start
 * would build, with no volume (none is read or written). Prints `port <n>`, the port the Square will listen on, and
 * exits 0; a setting it refuses is named (never its value), exit 1. The deploy script runs it before anything is stopped.
 */
async function settingsCheck() {
  if (process.getuid?.() !== 0) {
    log('error', 'The settings check must start as the container’s root, to run the products’ loaders as their users. Do not set a user for this image.');
    process.exit(1);
  }
  let run;
  try {
    run = runFolder();
    const envs = environments(process.env, layout('/data'), run);
    if ((await step('settings-square', OWNERS.square, envs.square)) !== 0) throw new SettingError('the Square refused its settings (above)');
    if ((await step('settings-bank', OWNERS.bank, envs.bank)) !== 0) throw new SettingError('the Bank refused its settings (above)');
    fs.rmSync(run, { recursive: true, force: true });
    fs.writeSync(1, `port ${envs.square.TS_PORT}\n`);
    process.exit(0);
  } catch (e) {
    if (run) fs.rmSync(run, { recursive: true, force: true });
    if (e instanceof SettingError) {
      log('error', e.message);
      process.exit(1);
    }
    fail(e);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'cli') cli(process.argv.slice(3)).catch(fail);
  else if (process.argv[2] === 'settings') settingsCheck().catch(fail);
  else if (process.argv[2] === 'restore') restore().catch(fail);
  else if (process.argv[2] === 'volume-state') {
    const r = volumeProbe('/data', process.argv[3]);
    if (r.out) fs.writeSync(1, r.out);
    process.exit(r.code);
  }
  else main().catch(fail);
}
