import path from 'node:path';
import { DEFAULT_OAUTH, type OAuthConfig } from './oauth/schema.js';

/** The headers a host's own proxy sets to the visitor's address, and overwrites: Fly's, and Railway's (A4, H2). */
export type ClientIpHeader = 'fly-client-ip' | 'x-real-ip';

// 12-factor configuration: everything comes from the environment, with no hard-coded hostnames.
// One process serves one Square (one owner's instance).

export interface Config {
  /** This instance's handle (lowercase), used in its did:web and paths. */
  handle: string;
  /** Where square.db, history.db and the instance's objects live. Always outside the source tree. */
  dataDir: string;
  /** Secrets (history keys, the seal key). 0700. */
  secretsDir: string;
  /** The custody spool: write-once copies of sealed history (what an off-host witness copies). */
  custodyDir: string;
  listenHost: string;
  port: number;
  /** The origin the owner's browser and agents use, e.g. https://square.example.com or http://127.0.0.1:7420. */
  publicUrl: string;
  /** Origins allowed to make changes besides publicUrl's (the Vite dev server). */
  extraOrigins: string[];
  /**
   * The passkey domain (WebAuthn relying party ID, N1): TS_PASSKEY_RP_ID, e.g. the product domain, so passkeys made on
   * any address under it keep working when a Square moves between them. Unset: each address is its own domain. An
   * address outside it (the owner's tailnet name) still uses its own host.
   */
  passkeyRpId: string | null;
  /**
   * Google (N2): TS_GOOGLE=on offers the Google connection (Gmail, Drive, Calendar for TensorBank). Off by
   * default: nothing offers, sets up or uses Google, and TensorBank's collectors are unlinked. The code stays.
   */
  googleOn: boolean;
  /**
   * TensorHall (H0): TS_HALL=on lets this Square's owner use the Hall (the owner's own switch, the `hall`
   * setting, then decides; on by default under this ceiling). Off by default: no Hall tab, route or tool, and the setting
   * can't be turned on. The Hall's numbers-only traffic record is kept either way (Q5).
   */
  hallCeiling: boolean;
  /** Where the built web client is (apps/web/dist). */
  webDir: string | null;
  /**
   * Where the Bank's built web app is (bank/apps/web/dist), served at /bank whether or not this Square has a Bank
   * (QC35-5): signed out, its pages are the same as an address with no Square gives. Its API needs the Bank.
   */
  bankWebDir: string | null;
  /**
   * Allow agents' A2A endpoints on loopback or private addresses (tests, fixtures and local runners only). Off by
   * default: the Square then refuses to connect anywhere but public HTTPS addresses.
   */
  allowPrivateAgentUrls: boolean;
  /** TS_CUTOVER_CLOSED=1 (set while a migrated Bank waits for the owner's acceptance): agents may only read. */
  cutoverClosed: boolean;
  /** TS_WORKER_CUSTODY_ONLY=1 (set while a cutover is closed): the worker only seals and ships history to custody. */
  workerCustodyOnly: boolean;
  /** History retention in days (30 by default; then a condensed summary goes to TensorBank). */
  retentionDays: number;
  /** What stands behind the custody spool: an off-host witness and public timestamps ("witnessed"), nothing on a developer's
   * machine ("dev"), or nothing outside the host it runs on ("host", for the container: B4). */
  custodyKind: 'dev' | 'witnessed' | 'host';
  /** Public timestamps of the history head (OpenTimestamps): on for a real Square, off for tests and fixtures. */
  timestamps: boolean;
  otsCalendars: string[] | undefined;
  bitcoinExplorer: string | undefined;
  /**
   * The Square's Bank (TensorBank in Square mode, bank/): its admin API and MCP endpoint on loopback, and its built web
   * app (served at /bank). Null when this Square has no Bank.
   */
  bank: { adminUrl: string; mcpUrl: string; webDir: string | null } | null;
  /** The host's Commons (tensor-commons, B13), on loopback: where this Square lists itself when its owner says so. */
  commonsUrl: string | null;
  /**
   * Google's endpoints for connected accounts. The real ones unless overridden (tests point them at a
   * stand-in server).
   */
  google: { authUrl: string; tokenUrl: string; revokeUrl: string; gmailBase: string; driveBase: string };
  /** The site intake (intake/intake.ts, B3): a submission's size, how many an intake takes a minute and a day, and the
   * Square-wide room for stored submissions. */
  intake: { maxBytes: number; perMinute: number; perDay: number; maxStoredBytes: number };
  /**
   * The ChatGPT plan (plan/, B2): OpenAI's sign-in, API and Codex addresses (tests point them at a fake server), and the
   * Codex tool's public client id for route 2.
   */
  plan: { authUrl: string; apiUrl: string; codexUrl: string; codexClientId: string };
  /** Sign-in for apps (oauth/oauth.ts): the callbacks and metadata hosts allowed (B9). */
  oauth?: OAuthConfig;
  // ---- Track A (A2, the image) ----
  /** TS_HEALTH=full: /healthz is healthy only when the server, the worker and the Bank are each alive (ops/health.ts). */
  healthFull: boolean;
  /** TS_DATABASES=existing: the databases must already exist (a container after its first start); never created. */
  databasesMustExist: boolean;
  /** TS_KEYS=prepared: every key was made before any database (the container); a missing one is refused (boot.ts). */
  keysPrepared: boolean;
  /** TS_TRUST_PROXY: how many proxies in front are trusted for the client address; unset, loopback only (as before). */
  trustProxy: 'loopback' | 1 | 2 | 3;
  /** TS_CLIENT_IP_HEADER (A4): the one header a host's own proxy sets to the visitor's address (Fly, Railway). */
  clientIpHeader: ClientIpHeader | null;
  /** TS_RECOVERY_DIR: where the container keeps its recovery points (backup/recovery.ts, A3); unset under systemd. */
  recoveryDir: string | null;
  recoveryEveryMinutes: number;
}

const listEnv = (v: string | undefined) =>
  v === undefined
    ? undefined
    : v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

const HANDLE = /^[a-z][a-z0-9-]{1,30}$/;
const HTTPS_ORIGIN = /^https:\/\/[a-z0-9.-]+\/?$/;
const HTTPS_BASE = /^https:\/\/[a-z0-9.-]+(?:\/[A-Za-z0-9._-]+)*\/?$/;

const RP_ID = /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(?:\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/;

function passkeyRpId(v: string | undefined): string | null {
  const s = v?.trim().toLowerCase();
  if (!s) return null;
  if (!RP_ID.test(s) || /^[0-9.]+$/.test(s)) throw new Error('TS_PASSKEY_RP_ID must be a domain name, like example.com');
  return s;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const handle = (env.TS_HANDLE ?? 'dev').toLowerCase();
  if (!HANDLE.test(handle)) throw new Error('TS_HANDLE must be 2-31 lowercase letters, digits or "-", starting with a letter');
  // Always given explicitly: runtime state must never default into the source tree (an update may replace that tree).
  if (!env.TS_DATA_DIR) throw new Error('TS_DATA_DIR must be set, to a directory outside the source tree');
  const dataDir = path.resolve(env.TS_DATA_DIR);
  const port = Number(env.TS_PORT ?? 7420);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('TS_PORT must be a port number');
  const listenHost = env.TS_LISTEN_HOST ?? '127.0.0.1';
  const publicUrl = settingUrl('TS_PUBLIC_URL', env.TS_PUBLIC_URL ?? `http://${listenHost}:${port}`).origin;
  const retentionDays = Number(env.TS_RETENTION_DAYS ?? 30);
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) throw new Error('TS_RETENTION_DAYS must be 1-3650');
  // ---- Track A (A2, the image): settings the container sets; unset, behaviour is the live release's ----
  if (env.TS_HEALTH !== undefined && env.TS_HEALTH !== 'full') throw new Error('TS_HEALTH must be "full" or unset');
  if (env.TS_DATABASES !== undefined && env.TS_DATABASES !== 'existing') throw new Error('TS_DATABASES must be "existing" or unset');
  if (env.TS_HEALTH === 'full' && !env.TS_BANK_ADMIN_URL && !env.TS_BANK_MCP_URL) throw new Error('TS_HEALTH=full needs the Bank (TS_BANK_ADMIN_URL, TS_BANK_MCP_URL)');
  // Exactly these three strings (QC-a2-25: an ordinary object's lookup would let an inherited property through).
  const TRUST = new Map<string, 1 | 2 | 3>([['1', 1], ['2', 2], ['3', 3]]);
  const trustProxy = env.TS_TRUST_PROXY === undefined ? 'loopback' : TRUST.get(env.TS_TRUST_PROXY);
  if (trustProxy === undefined) throw new Error('TS_TRUST_PROXY must be 1, 2 or 3 (the proxies in front of the Square), or unset');
  // A4 (H2): exactly these two names, lower case (an ordinary object's lookup would let an inherited property through).
  const CLIENT_IP = new Map<string, ClientIpHeader>([
    ['fly-client-ip', 'fly-client-ip'],
    ['x-real-ip', 'x-real-ip'],
  ]);
  const clientIpHeader = env.TS_CLIENT_IP_HEADER === undefined ? null : CLIENT_IP.get(env.TS_CLIENT_IP_HEADER);
  if (clientIpHeader === undefined) throw new Error('TS_CLIENT_IP_HEADER must be fly-client-ip (Fly) or x-real-ip (Railway), or unset');
  if (clientIpHeader && env.TS_TRUST_PROXY !== undefined) throw new Error('TS_CLIENT_IP_HEADER and TS_TRUST_PROXY both say where the visitor’s address comes from: set one, not both');
  if (env.TS_KEYS !== undefined && env.TS_KEYS !== 'prepared') throw new Error('TS_KEYS must be "prepared" or unset');
  if (env.TS_KEYS === 'prepared' && !env.CREDENTIALS_DIRECTORY) throw new Error('TS_KEYS=prepared needs CREDENTIALS_DIRECTORY (the vault and Bank keys are handed over there)');
  // ---- end of Track A's block ----
  const calendars = env.TS_OTS_CALENDARS
    ? env.TS_OTS_CALENDARS.split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  if (calendars?.some((c) => !HTTPS_ORIGIN.test(c))) throw new Error('TS_OTS_CALENDARS must be https origins');
  if (env.TS_BITCOIN_EXPLORER && !HTTPS_BASE.test(env.TS_BITCOIN_EXPLORER)) throw new Error('TS_BITCOIN_EXPLORER must be an https URL');
  return {
    handle,
    dataDir,
    secretsDir: path.resolve(env.TS_SECRETS_DIR ?? path.join(dataDir, 'secrets')),
    custodyDir: path.resolve(env.TS_CUSTODY_DIR ?? path.join(dataDir, 'custody')),
    listenHost,
    port,
    publicUrl,
    extraOrigins: extraOrigins(env.TS_EXTRA_ORIGINS, env.TS_KEYS === 'prepared'),
    passkeyRpId: passkeyRpId(env.TS_PASSKEY_RP_ID),
    googleOn: env.TS_GOOGLE === 'on',
    hallCeiling: env.TS_HALL === 'on',
    webDir: env.TS_WEB_DIR ? path.resolve(env.TS_WEB_DIR) : null,
    bankWebDir: env.TS_BANK_WEB_DIR ? path.resolve(env.TS_BANK_WEB_DIR) : null,
    allowPrivateAgentUrls: env.TS_ALLOW_PRIVATE_AGENT_URLS === '1',
    cutoverClosed: env.TS_CUTOVER_CLOSED === '1',
    workerCustodyOnly: env.TS_WORKER_CUSTODY_ONLY === '1',
    retentionDays,
    custodyKind: env.TS_CUSTODY === 'dev' ? 'dev' : env.TS_CUSTODY === 'host' ? 'host' : 'witnessed',
    timestamps: env.TS_TIMESTAMPS === 'on',
    otsCalendars: calendars,
    bitcoinExplorer: env.TS_BITCOIN_EXPLORER || undefined,
    bank: bankConfig(env),
    commonsUrl: commonsConfig(env),
    oauth: {
      redirectUris: listEnv(env.TS_OAUTH_REDIRECT_URIS) ?? DEFAULT_OAUTH.redirectUris,
      redirectPrefixes: listEnv(env.TS_OAUTH_REDIRECT_PREFIXES) ?? DEFAULT_OAUTH.redirectPrefixes,
      cimdHosts: listEnv(env.TS_OAUTH_CIMD_HOSTS) ?? DEFAULT_OAUTH.cimdHosts,
    },
    google: {
      authUrl: env.TS_GOOGLE_AUTH_URL ?? 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: env.TS_GOOGLE_TOKEN_URL ?? 'https://oauth2.googleapis.com/token',
      revokeUrl: env.TS_GOOGLE_REVOKE_URL ?? 'https://oauth2.googleapis.com/revoke',
      gmailBase: (env.TS_GOOGLE_GMAIL_BASE ?? 'https://gmail.googleapis.com').replace(/\/$/, ''),
      driveBase: (env.TS_GOOGLE_DRIVE_BASE ?? 'https://www.googleapis.com').replace(/\/$/, ''),
    },
    healthFull: env.TS_HEALTH === 'full',
    databasesMustExist: env.TS_DATABASES === 'existing',
    keysPrepared: env.TS_KEYS === 'prepared',
    trustProxy,
    clientIpHeader,
    recoveryDir: env.TS_RECOVERY_DIR ? path.resolve(env.TS_RECOVERY_DIR) : null,
    // How often the container makes a point (its supervisor sets it from TS_RECOVERY_MINUTES), for the card.
    recoveryEveryMinutes: intRange('TS_RECOVERY_EVERY', env.TS_RECOVERY_EVERY, 30, 5, 1440),
    // The ChatGPT plan (B2): OpenAI's addresses; only tests change them. Outbound calls go only to these hosts.
    plan: {
      authUrl: (env.TS_PLAN_AUTH_URL ?? 'https://auth.openai.com').replace(/\/$/, ''),
      apiUrl: (env.TS_PLAN_API_URL ?? 'https://api.openai.com').replace(/\/$/, ''),
      codexUrl: (env.TS_PLAN_CODEX_URL ?? 'https://chatgpt.com/backend-api/codex').replace(/\/$/, ''),
      // The Codex tool's public OAuth client id (route 2). Checked 21 Nov 2026 against openai/codex 9302bb55
      // codex-rs/login/src/auth/manager.rs:1897 and NousResearch/hermes-agent 3b1ce49a hermes_cli/auth_constants.py:90.
      codexClientId: env.TS_PLAN_CODEX_CLIENT_ID ?? 'app_EMoamEEZ73f0CkXaXp7hrann',
    },
    // The site intake (B3): unset means the defaults; out-of-range values are refused at start.
    intake: {
      // At most 64 KiB a submission: the public endpoint reads a body into memory, four at once at most.
      maxBytes: intRange('TS_INTAKE_MAX_BYTES', env.TS_INTAKE_MAX_BYTES, 16_384, 1_024, 65_536),
      perMinute: intRange('TS_INTAKE_PER_MINUTE', env.TS_INTAKE_PER_MINUTE, 10, 1, 600),
      perDay: intRange('TS_INTAKE_PER_DAY', env.TS_INTAKE_PER_DAY, 500, 1, 100_000),
      maxStoredBytes: intRange('TS_INTAKE_MAX_STORED_BYTES', env.TS_INTAKE_MAX_STORED_BYTES, 64 * 1_048_576, 1_048_576, 1_073_741_824),
    },
  };
}

/**
 * TS_EXTRA_ORIGINS. In a container (strict, A2: QC-a2-33, rc-15, rc2-12) each entry, as written, is an http(s) origin
 * with at most a trailing slash: no user, path, query or fragment, checked on the text before any URL normalisation;
 * otherwise a fixed error naming the setting, never the value. Elsewhere (the systemd install) each entry's origin, as
 * the live release takes it (OS-7, QC-a2-rc2-11).
 */
function extraOrigins(v: string | undefined, strict: boolean): string[] {
  const refuse = () => new Error('TS_EXTRA_ORIGINS must list http(s) origins, comma-separated (like https://square.example.org)');
  const entries = (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  // (A1, QC-a1-29: the systemd install's entries through settingUrl: no user information, a refused value never quoted)
  if (!strict) return entries.map((s) => settingUrl('TS_EXTRA_ORIGINS', s).origin);
  return entries.map((s) => {
    // A host name or a bracketed IPv6 address (QC-a2-verify-20); the parser's own error would quote the value (verify-5).
    if (!/^https?:\/\/(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?\/?$/.test(s)) throw refuse();
    let origin: string;
    try {
      origin = new URL(s).origin;
    } catch {
      throw refuse();
    }
    if (origin === 'null') throw refuse();
    return origin;
  });
}

function intRange(name: string, v: string | undefined, dflt: number, min: number, max: number): number {
  if (v === undefined || v.trim() === '') return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  return n;
}

/**
 * A URL-shaped setting, parsed. A value that is refused is never quoted back (QC-a1-29): not in the message and not on
 * the error (Node's own URL error carries its input, which a crash prints); and never with user information.
 */
function settingUrl(name: string, value: string): URL {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new Error(`${name} is not a valid URL`);
  }
  if (u.username || u.password) throw new Error(`${name} must not contain a user name or password`);
  return u;
}

/** The Bank is always on loopback (its own unit, never public): TS_BANK_ADMIN_URL and TS_BANK_MCP_URL, http://127.x. */
function bankConfig(env: NodeJS.ProcessEnv): Config['bank'] {
  if (!env.TS_BANK_ADMIN_URL && !env.TS_BANK_MCP_URL) return null;
  const loopback = (name: string, v: string | undefined, pathname: string) => {
    const u = v ? settingUrl(name, v) : null;
    if (!u || u.protocol !== 'http:' || !/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(u.hostname) || u.pathname !== pathname || u.search || u.username) {
      throw new Error(`${name} must be http://127.0.0.1:<port>${pathname}`);
    }
    return u.href;
  };
  return {
    adminUrl: loopback('TS_BANK_ADMIN_URL', env.TS_BANK_ADMIN_URL, '/').replace(/\/$/, ''),
    mcpUrl: loopback('TS_BANK_MCP_URL', env.TS_BANK_MCP_URL, '/mcp'),
    webDir: env.TS_BANK_WEB_DIR ? path.resolve(env.TS_BANK_WEB_DIR) : null,
  };
}

/** TS_COMMONS_URL: loopback http only (the Commons on this host), or none. */
function commonsConfig(env: NodeJS.ProcessEnv): string | null {
  const v = env.TS_COMMONS_URL?.trim();
  if (!v) return null;
  const u = settingUrl('TS_COMMONS_URL', v);
  if (u.protocol !== 'http:' || !/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(u.hostname) || (u.pathname !== '/' && u.pathname !== '') || u.search || u.username) throw new Error('TS_COMMONS_URL must be http://127.0.0.1:<port>');
  return u.origin;
}
