// Migration 18 (B9): sign-in for apps (oauth/oauth.ts). No imports, so db.ts can take it without a cycle.
export const OAUTH_MIGRATION = `
  CREATE TABLE oauth_clients (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('registered','cimd')),
    name TEXT NOT NULL,
    redirect_uris TEXT NOT NULL,
    created_at TEXT NOT NULL,
    fetched_at TEXT
  );
  CREATE TABLE oauth_requests (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    state TEXT,
    code_challenge TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    decided_at TEXT
  );
  CREATE TABLE oauth_grants (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients(id),
    principal_id TEXT NOT NULL REFERENCES principals(id),
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT,
    revoked_reason TEXT
  );
  CREATE INDEX oauth_grants_principal ON oauth_grants (principal_id) WHERE revoked_at IS NULL;
  CREATE TABLE oauth_codes (
    hash TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL REFERENCES oauth_grants(id),
    redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT
  );
  CREATE TABLE oauth_tokens (
    hash TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL REFERENCES oauth_grants(id),
    kind TEXT NOT NULL CHECK (kind IN ('access','refresh')),
    expires_at TEXT NOT NULL,
    used_at TEXT
  );
  CREATE INDEX oauth_tokens_grant ON oauth_tokens (grant_id);
`;

export interface OAuthConfig {
  /** Exact callbacks allowed for registered clients (ChatGPT's, Grok's, Cursor's, Claude.ai's). */
  redirectUris: string[];
  /** Callback prefixes allowed for registered clients (ChatGPT's per-connector callbacks). */
  redirectPrefixes: string[];
  /** Hosts whose client ID metadata documents are accepted (chatgpt.com, claude.ai). */
  cimdHosts: string[];
}

export const DEFAULT_OAUTH: OAuthConfig = {
  redirectUris: [
    'https://chatgpt.com/connector_platform_oauth_redirect',
    'https://grok.com/connectors-oauth-exchange-code/',
    'https://www.cursor.com/agents/mcp/oauth/callback',
    'https://claude.ai/api/mcp/auth_callback',
    'https://claude.com/api/mcp/auth_callback',
  ],
  redirectPrefixes: ['https://chatgpt.com/connector/oauth/'],
  cimdHosts: ['chatgpt.com', 'claude.ai'],
};

