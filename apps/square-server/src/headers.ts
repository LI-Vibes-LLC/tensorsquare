import type { Config } from './config.js';
import { securityHeaders as shared } from '@tensorsquare/contracts';

// The headers every answer of this Square carries (app.ts sets them first on every response). Presence previews show
// them too, assembled by the same function as the served response (presence/routes.ts finalHeaders, QC14-8). Shared
// with the host's gateway (@tensorsquare/contracts http.ts).

export { CSP } from '@tensorsquare/contracts';

export function securityHeaders(config: Pick<Config, 'publicUrl'>): Record<string, string> {
  return shared(config);
}
