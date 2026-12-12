// The headers every answer of a Square carries, and its one not-found answer: shared by the Square (app.ts, presence)
// and the host's gateway (apps/gateway), so a host that serves no Square answers exactly as a Square's unknown address
// does (Stealth, AC-S08).

export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

export function securityHeaders(config: { publicUrl: string }): Record<string, string> {
  return {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'content-security-policy': CSP,
    'x-robots-tag': 'noindex, nofollow',
    ...(config.publicUrl.startsWith('https://') ? { 'strict-transport-security': 'max-age=31536000' } : {}),
  };
}

export const NOT_FOUND_BODY = JSON.stringify({ error: 'NOT_FOUND' });
export const NOT_FOUND_HEADERS: Readonly<Record<string, string>> = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

/**
 * A listening socket systemd holds for this process (socket activation, QC35-1), named by its port
 * (FileDescriptorName=<port>), or null. systemd keeps the port bound while the service stops and restarts, so no other
 * process on the host can take it meanwhile and receive what is meant for this one.
 */
export function inheritedFd(port: number, env: Record<string, string | undefined> = process.env): number | null {
  if (env.LISTEN_PID !== String(process.pid)) return null;
  const n = Number(env.LISTEN_FDS);
  if (!Number.isInteger(n) || n <= 0) return null;
  const names = (env.LISTEN_FDNAMES ?? '').split(':');
  const i = names.indexOf(String(port));
  return i >= 0 && i < n ? 3 + i : null;
}
