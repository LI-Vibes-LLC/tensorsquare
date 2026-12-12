// The owner's API client. The session is an HttpOnly cookie the page never sees; every change also carries the
// session's CSRF token, which the page gets at sign-in and from GET /session after a reload.

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

let csrf: string | null = null;
const unauthorized = new Set<() => void>();

export function setCsrf(token: string | null): void {
  csrf = token;
}

/**
 * Which sign-in this page is in, as a short tag that doesn't give the token away (53 bits of a non-cryptographic hash of
 * the CSRF token, which every tab of one session shares and a new sign-in replaces); null while signed out. What the
 * page keeps for one sign-in (hooks.ts useDraft) is put back only for the same one (QC2-3 of hill climb 2).
 */
export function sessionTag(): string | null {
  if (!csrf) return null;
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < csrf.length; i++) {
    const c = csrf.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * Sensitive actions (N1 item 8) answer CONFIRM_REQUIRED until the session proves who is using it again. The app's
 * confirmation dialog (screens/Passkeys.tsx ConfirmGate) registers here; the request is then retried once.
 */
let confirmer: (() => Promise<boolean>) | null = null;
export function onConfirmRequired(fn: () => Promise<boolean>): () => void {
  confirmer = fn;
  return () => {
    if (confirmer === fn) confirmer = null;
  };
}

export function onUnauthorized(fn: () => void): () => void {
  unauthorized.add(fn);
  return () => unauthorized.delete(fn);
}

async function request<T>(method: string, path: string, body?: unknown, base = '/api/v1', retried = false): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET' && csrf) headers['x-csrf-token'] = csrf;
  let res: Response;
  try {
    res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin', cache: 'no-store' });
  } catch {
    throw new ApiError(0, 'OFFLINE', "Can't reach your Square. Check the connection and try again.");
  }
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const d = (data ?? {}) as { error?: string; message?: string };
    if (res.status === 401 && path !== '/session' && !path.startsWith('/setup/')) for (const fn of unauthorized) fn();
    if (res.status === 403 && d.error === 'CONFIRM_REQUIRED' && !retried && confirmer && (await confirmer())) return request<T>(method, path, body, base, true);
    throw new ApiError(res.status, d.error ?? 'ERROR', d.message ?? `Request failed (${res.status})`);
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
  put: <T>(path: string, body?: unknown) => request<T>('PUT', path, body ?? {}),
  patch: <T>(path: string, body?: unknown) => request<T>('PATCH', path, body ?? {}),
  del: <T>(path: string) => request<T>('DELETE', path),
};

/** The Bank's admin API behind the Square (/bank/api): the same session and CSRF token. Its errors are TensorBank's. */
export const bankApi = {
  get: <T>(path: string) => request<T>('GET', path, undefined, '/bank/api'),
  put: <T>(path: string, body?: unknown) => request<T>('PUT', path, body ?? {}, '/bank/api'),
};

export function qs(params: Record<string, string | number | boolean | null | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== '' && v !== false) q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
}
