// The MCP address the setup steps show (QC-b1-15, QC-a1-13): the server's own (/api/system mcp_resource), never a fixed
// one, and only once it has arrived and is a valid http(s) URL with no user information. Until then the steps say it is
// loading or could not be loaded, and nothing can be copied.

export type SetupAddress = { state: 'loading' } | { state: 'failed' } | { state: 'ready'; url: string };

// Loading only while the request is in flight: a completed answer without the address (a null body, an older server)
// is failed, so the screen offers Retry rather than waiting for ever (QC-a1-rc-12).
export function setupAddress(q: { data?: { mcp_resource?: unknown } | null; error?: unknown; loading: boolean }): SetupAddress {
  const v = q.data?.mcp_resource;
  if (v === undefined) return q.loading ? { state: 'loading' } : { state: 'failed' };
  if (typeof v !== 'string' || /\s/.test(v)) return { state: 'failed' };
  try {
    const u = new URL(v);
    if ((u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password) return { state: 'ready', url: v };
  } catch {
    // not a URL
  }
  return { state: 'failed' };
}
