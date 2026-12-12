import path from 'node:path';

export interface Config {
  /** Public origin, no trailing slash, e.g. https://bank.example.com. Also the OAuth issuer. */
  publicUrl: string;
  /** RFC 8707 resource identifier of the MCP endpoint; tokens are bound to it. */
  mcpResource: string;
  listenHost: string;
  publicPort: number;
  /** Private admin GUI listener. Always loopback; reached over an SSH tunnel or through `tailscale serve`. */
  adminHost: string;
  adminPort: number;
  /** Extra loopback origins allowed to make admin API changes (e.g. the Vite dev server). */
  adminExtraOrigins: string[];
  /**
   * The admin GUI's tailnet name (tensorbank.tail1234.ts.net) when `tailscale serve` proxies https on it to the loopback
   * listener: its Host and https origin are accepted, and record links use it. Null until set up.
   */
  adminTailnetHost: string | null;
  /**
   * Tailnet machines an owner's webhook trigger may call (safefetch.ts): MagicDNS names, e.g. the PC where T3 Code is
   * served by `tailscale serve`. Empty until set.
   */
  tailnetWebhookHosts: string[];
  /** The device listener (devices.ts): this server's address on the private network (Tailscale), unset until set up. */
  deviceHost: string | null;
  devicePort: number;
  dataDir: string;
  dbFile: string;
  artifactsDir: string;
  backupsDir: string;
  /** Built admin GUI (apps/web/dist). */
  webDir: string;
  playbooksDir: string;
  /** Exact https redirect URIs accepted from OAuth clients (loopback http URIs are always accepted). */
  redirectUris: string[];
  /** https redirect URI prefixes accepted from OAuth clients. */
  redirectUriPrefixes: string[];
  /** Hosts whose Client ID Metadata Documents (and JWKS) we are willing to fetch. */
  cimdHosts: string[];
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  /** Local embedding model for vector search (downloaded once by `tensorbank models:fetch`). */
  embedModel: string;
  modelsDir: string;
  /** Build and use the vector index. */
  vectors: boolean;
  /** Cosine similarity below which a vector match is ignored. */
  vectorMinSim: number;
  /** How meaning matches take part in search (search.ts SearchTuning); unset values use the defaults. */
  searchTuning: { minSim?: number; meaningOnlyMin?: number; relDrop?: number; meaningWeight?: number };
  /** Holds backup.key; the main service cannot read it. */
  secretsDir: string;
  /** Nightly encrypted backups kept on the VPS. */
  backupKeep: number;
  /**
   * Key that seals connector credentials (the Google OAuth client and refresh token) in the
   * database. In the config folder: readable, not writable, by the service, and not in backups.
   */
  connectorsKeyFile: string;
  /** Where Google sends the owner back after signing in (the admin GUI, over the SSH tunnel). */
  googleRedirectUri: string;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname);
}

function list(value: string | undefined, fallback: string[]): string[] {
  if (value === undefined) return fallback;
  return value.split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * A URL-shaped setting, parsed. A value that is refused is never quoted back (QC-a1-29): not in the message and not
 * on the error (Node's own URL error carries its input, which a crash prints), and never with user information
 * (QC-a1-28: it would be published in the OAuth discovery documents).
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const publicUrl = (env.TB_PUBLIC_URL ?? 'http://127.0.0.1:7410').replace(/\/+$/, '');
  const parsed = settingUrl('TB_PUBLIC_URL', publicUrl);
  if (parsed.protocol !== 'https:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error('TB_PUBLIC_URL must use https unless it is a loopback address');
  }
  // As written, not only as parsed: the issuer is published as written, and a dot segment parses away (QC-a1-rc-15).
  if (!/^https?:\/\/[^/\\?#]+$/i.test(publicUrl) || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('TB_PUBLIC_URL must be a bare origin');
  }
  const dataDir = path.resolve(env.TB_DATA_DIR ?? 'data');
  const adminTailnetHost = env.TB_ADMIN_TAILNET_HOST?.trim().toLowerCase() || null;
  // Only a MagicDNS name: Tailscale issues its certificate, and nothing outside the tailnet resolves it.
  if (adminTailnetHost && !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2,}ts\.net$/.test(adminTailnetHost)) {
    throw new Error('TB_ADMIN_TAILNET_HOST must be the machine\'s tailnet name, e.g. tensorbank.tail1234.ts.net');
  }
  const tailnetWebhookHosts = list(env.TB_TAILNET_WEBHOOK_HOSTS, []).map((h) => h.trim().toLowerCase());
  for (const h of tailnetWebhookHosts) {
    // The entry is never quoted back: one pasted by mistake could be a whole webhook URL, its token included (QC404-2).
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2,}ts\.net$/.test(h)) {
      throw new Error("TB_TAILNET_WEBHOOK_HOSTS must list machines' tailnet names only (e.g. laptop.tail1234.ts.net), comma-separated, with no https:// or path");
    }
    // Never this server itself (its admin GUI is served on its own tailnet name).
    if (h === adminTailnetHost) throw new Error('TB_TAILNET_WEBHOOK_HOSTS must not name this server');
  }
  const adminHost = env.TB_ADMIN_HOST ?? '127.0.0.1';
  if (!isLoopbackHost(adminHost)) throw new Error('TB_ADMIN_HOST must be a loopback address; the admin GUI is never public');
  // The admin GUI's Host and Origin checks and its record links are built for IPv4 loopback or
  // localhost; an IPv6 address would start but refuse every sign-in, so it is refused here.
  if (adminHost !== 'localhost' && !/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(adminHost)) {
    throw new Error('TB_ADMIN_HOST must be 127.0.0.1 (or another 127.x address) or localhost; IPv6 is not supported');
  }
  return {
    publicUrl,
    mcpResource: `${publicUrl}/mcp`,
    listenHost: env.TB_LISTEN_HOST ?? '127.0.0.1',
    publicPort: Number(env.TB_PUBLIC_PORT ?? 7410),
    adminHost,
    adminPort: Number(env.TB_ADMIN_PORT ?? 7411),
    deviceHost: env.TB_DEVICE_HOST?.trim() || null,
    devicePort: Number(env.TB_DEVICE_PORT ?? 7412),
    adminExtraOrigins: list(env.TB_ADMIN_EXTRA_ORIGINS, []).map((o) => {
      const u = settingUrl('TB_ADMIN_EXTRA_ORIGINS', o);
      if (u.protocol !== 'http:' || !isLoopbackHost(u.hostname) || u.pathname !== '/') throw new Error('TB_ADMIN_EXTRA_ORIGINS must list loopback http origins only');
      return u.origin;
    }),
    adminTailnetHost,
    tailnetWebhookHosts,
    dataDir,
    dbFile: path.join(dataDir, 'tensorbank.db'),
    artifactsDir: path.resolve(env.TB_ARTIFACTS_DIR ?? path.join(dataDir, '..', 'artifacts')),
    backupsDir: path.resolve(env.TB_BACKUPS_DIR ?? path.join(dataDir, '..', 'backups')),
    webDir: path.resolve(env.TB_WEB_DIR ?? path.join(import.meta.dirname, '../../web/dist')),
    playbooksDir: path.resolve(env.TB_PLAYBOOKS_DIR ?? path.join(import.meta.dirname, '../../../playbooks')),
    // Exact callbacks: ChatGPT's; Grok's custom connectors on grok.com; and Grok Bots (such as
    // Fenna), which sign in through Cursor's agent platform; and
    // Claude.ai's custom connectors (docs/claude-code.md), at claude.ai or claude.com.
    redirectUris: list(env.TB_REDIRECT_URIS, [
      'https://chatgpt.com/connector_platform_oauth_redirect',
      'https://grok.com/connectors-oauth-exchange-code/',
      'https://www.cursor.com/agents/mcp/oauth/callback',
      'https://claude.ai/api/mcp/auth_callback',
      'https://claude.com/api/mcp/auth_callback',
    ]),
    redirectUriPrefixes: list(env.TB_REDIRECT_URI_PREFIXES, ['https://chatgpt.com/connector/oauth/']),
    // ChatGPT and Codex (chatgpt.com), and Claude Code (claude.ai/oauth/claude-code-client-metadata: a public client
    // with loopback callbacks). Approval still needs the owner's password and authenticator code.
    cimdHosts: list(env.TB_CIMD_HOSTS, ['chatgpt.com', 'claude.ai']),
    accessTokenTtlSec: Number(env.TB_ACCESS_TOKEN_TTL_SEC ?? 3600),
    refreshTokenTtlSec: Number(env.TB_REFRESH_TOKEN_TTL_SEC ?? 30 * 24 * 3600),
    embedModel: env.TB_EMBED_MODEL ?? 'nomic-ai/nomic-embed-text-v1.5',
    modelsDir: path.resolve(env.TB_MODELS_DIR ?? path.join(dataDir, '..', 'models')),
    vectors: (env.TB_VECTORS ?? 'on') !== 'off',
    vectorMinSim: Number(env.TB_VECTOR_MIN_SIM ?? 0.5),
    // `tensorbank search:eval` recommends values for the installed model.
    searchTuning: Object.fromEntries(
      (
        [
          ['minSim', env.TB_VECTOR_MIN_SIM],
          ['meaningOnlyMin', env.TB_SEARCH_MEANING_ONLY_MIN],
          ['relDrop', env.TB_SEARCH_REL_DROP],
          ['meaningWeight', env.TB_SEARCH_MEANING_WEIGHT],
        ] as const
      )
        .filter(([, v]) => v !== undefined && v !== '' && Number.isFinite(Number(v)))
        .map(([k, v]) => [k, Number(v)]),
    ),
    secretsDir: path.resolve(env.TB_SECRETS_DIR ?? path.join(dataDir, '..', 'secrets')),
    backupKeep: backupKeep(env.TB_BACKUP_KEEP),
    connectorsKeyFile: path.resolve(env.TB_CONNECTORS_KEY_FILE ?? path.join(dataDir, '..', 'config', 'connectors.key')),
    // Google sends the browser back to the loopback address a Desktop app client accepts: the admin GUI over the SSH
    // tunnel. Over the tailnet (or without the tunnel) that page doesn't load; the owner pastes its address into the GUI
    // instead (POST /api/google/finish). One kind of client either way.
    googleRedirectUri: env.TB_GOOGLE_REDIRECT_URI ?? `http://127.0.0.1:${Number(env.TB_ADMIN_PORT ?? 7411)}/google/callback`,
  };
}

/**
 * How many nightly backups are kept: a whole number of at least 1 (14 when unset). Anything else (empty, zero, negative,
 * not a number) is refused as the service starts, before a backup could prune with it (QC338-3: 0 deleted them all).
 */
function backupKeep(raw: string | undefined): number {
  if (raw === undefined) return 14;
  const n = Number(raw.trim());
  if (raw.trim() === '' || !Number.isInteger(n) || n < 1) throw new Error('TB_BACKUP_KEEP must be a whole number of at least 1 (the nightly backups kept).');
  return n;
}
