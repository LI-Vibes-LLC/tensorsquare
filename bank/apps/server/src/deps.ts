import type { OAuthService } from './auth/oauth.js';
import type { Config } from './config.js';
import type { DB } from './db/db.js';
import type { VectorIndex } from './vectors/index.js';

export interface AppDeps {
  config: Config;
  db: DB;
  oauth: OAuthService;
  /** Semantic search; absent or not ready means keyword-only. */
  vectors?: VectorIndex;
  /** Outbound HTTP for connectors (Google); tests pass a fake. */
  fetch?: typeof fetch;
  /** Restarts the service (a restore being put in place); exits for systemd to start it again unless a test replaces it. */
  restart?: () => void;
}
