// Admin API client. The session token lives in this origin's localStorage and travels as a
// bearer header, so it is never sent to other services on 127.0.0.1 the way a cookie would be.

import { BASE, squareConfirm, squareHeaders, squareSignedOut } from './square/square';

const TOKEN_KEY = 'tb.session';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type Listener = () => void;
const unauthListeners = new Set<Listener>();

export function onUnauthorized(fn: Listener): () => void {
  unauthListeners.add(fn);
  return () => unauthListeners.delete(fn);
}

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

/**
 * A request's 401 ended the session it was sent with: that session is cleared and the app told, but only while it is
 * still the current one. A late answer to a request sent before the owner signed in again (here or in another tab)
 * leaves the new session alone (QC343-3).
 */
export function sessionEnded(sentWith: string | null): void {
  if (squareSignedOut()) return; // TensorSquare fork (docs/fork-ledger.md)
  if (getToken() !== sentWith) return;
  setToken(null);
  for (const fn of unauthListeners) fn();
}

async function request(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  Object.assign(headers, await squareHeaders(method)); // TensorSquare fork (docs/fork-ledger.md)
  let res: Response;
  try {
    res = await fetch(`${BASE}/api${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), ...(signal ? { signal } : {}) });
  } catch {
    // Abandoned by its caller (a newer request replaced it): not an outage.
    if (signal?.aborted) throw new ApiError(0, 'aborted', 'Request cancelled.');
    throw new ApiError(0, 'offline', 'Cannot reach TensorBank. Is the SSH tunnel to the server still open?');
  }
  if (res.status === 401 && path !== '/session') sessionEnded(token);
  if (!res.ok) {
    let code = 'error';
    let message = `Request failed (${res.status})`;
    try {
      const j = (await res.json()) as { error?: string; message?: string };
      code = j.error ?? code;
      message = j.message ?? (res.status === 401 ? 'Your session ended. Sign in again.' : message);
      if (code === 'CONFIRM_REQUIRED') squareConfirm(); // TensorSquare fork (docs/fork-ledger.md)
    } catch {
      /* not JSON */
    }
    throw new ApiError(res.status, code, message);
  }
  return res;
}

export const api = {
  async get<T>(path: string, opts: { signal?: AbortSignal } = {}): Promise<T> {
    return (await (await request('GET', path, undefined, opts.signal)).json()) as T;
  },
  async post<T>(path: string, body: unknown): Promise<T> {
    return (await (await request('POST', path, body)).json()) as T;
  },
  async patch<T>(path: string, body: unknown): Promise<T> {
    return (await (await request('PATCH', path, body)).json()) as T;
  },
  async put<T>(path: string, body: unknown): Promise<T> {
    return (await (await request('PUT', path, body)).json()) as T;
  },
  async del<T>(path: string): Promise<T> {
    return (await (await request('DELETE', path)).json()) as T;
  },
  /**
   * Sends a file as raw bytes (application/octet-stream), reporting upload progress (0..1). Uses
   * XMLHttpRequest: fetch can't report how much of a request body has been sent.
   */
  async upload<T>(path: string, body: Blob, onProgress?: (fraction: number) => void): Promise<T> {
    const square = await squareHeaders('POST'); // TensorSquare fork (docs/fork-ledger.md)
    return new Promise<T>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${BASE}/api${path}`);
      for (const [k, v] of Object.entries(square)) xhr.setRequestHeader(k, v);
      const token = getToken();
      if (token) xhr.setRequestHeader('authorization', `Bearer ${token}`);
      xhr.setRequestHeader('content-type', 'application/octet-stream');
      if (onProgress) xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
      xhr.onerror = () => reject(new ApiError(0, 'offline', 'Cannot reach TensorBank. Is the SSH tunnel to the server still open?'));
      xhr.onload = () => {
        let j: Record<string, unknown> = {};
        try {
          j = JSON.parse(xhr.responseText) as Record<string, unknown>;
        } catch {
          /* not JSON */
        }
        if (xhr.status === 401) sessionEnded(token);
        // 422 carries a per-file outcome (rejected with a reason), not a failed request.
        if (xhr.status >= 200 && xhr.status < 300) resolve(j as T);
        else if (xhr.status === 422) resolve(j as T);
        else reject(new ApiError(xhr.status, String(j.error ?? 'error'), String(j.message ?? `Upload failed (${xhr.status})`)));
      };
      xhr.send(body);
    });
  },
  /** Downloads a binary response and hands it to the browser as a file. */
  async download(path: string, fallbackName: string): Promise<void> {
    const res = await request('GET', path);
    const cd = res.headers.get('content-disposition') ?? '';
    const name = /filename="([^"]+)"/.exec(cd)?.[1] ?? fallbackName;
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.rel = 'noopener';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  },
};

export function qs(params: Record<string, string | number | boolean | null | undefined>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '' || v === false) continue;
    u.set(k, v === true ? '1' : String(v));
  }
  const s = u.toString();
  return s ? `?${s}` : '';
}
