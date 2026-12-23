// T3 Code's documented connection for outside apps: MCP over HTTP with OAuth (docs/user/outside-agents.md in pingdotgg/t3code).
// Nothing here uses T3's private web protocol. Every call has a deadline, and a failure says which kind it is.
import { createHash, randomBytes } from 'node:crypto';
import { web } from './core/web.ts';

export class T3Error extends Error {
  readonly kind: 'offline' | 'signin' | 'access' | 'refused' | 'protocol';
  /** The request may have got there and been carried out, and only the answer was lost. */
  readonly unsure: boolean;
  constructor(kind: T3Error['kind'], message: string, unsure = false) {
    super(message);
    this.kind = kind;
    this.unsure = unsure;
  }
}

/** T3's refusals are JSON with a code. Two of them mean the owner gave this app less than the job needs, and only they can change that. */
function refusal(tool: string, text: string): T3Error {
  let code = '', message = text;
  try {
    ({ code = '', message = text } = JSON.parse(text));
  } catch { /* plain words */ }
  if (code === 'capability_denied') return new T3Error('access', 'T3 Code lets TensorSquare look, but not answer or start work. Connect again and choose more than Read only.');
  if (code.endsWith('_escalation_denied')) return new T3Error('access', 'That task runs with more freedom than you gave TensorSquare. Connect T3 Code again and choose Full access, or do this one in T3 Code.');
  return new T3Error('refused', String(message).slice(0, 600) || `T3 Code refused ${tool}.`);
}

const b64url = (b: Buffer) => b.toString('base64url');

/** `https://host` or `http://localhost|127.0.0.1`. T3 refuses OAuth on any other plain-http address. */
export function cleanBase(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new T3Error('protocol', 'That is not a web address.');
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new T3Error('protocol', 'Use an https:// address, or localhost on this machine.');
  if (u.username || u.password) throw new T3Error('protocol', 'Leave the user name and password out of the address.');
  return u.origin;
}

interface Asked { method: string; headers: Record<string, string>; body: string }
interface Reply { status: number; ok: boolean; header: (name: string) => string | null; text: string }

async function call(url: string, o: Asked, ms: number): Promise<Reply> {
  try {
    return await wire.send(url, o, ms);
  } catch (e) {
    let why = e as Error & { code?: string };
    if (['ENOTFOUND', 'EAI_AGAIN'].includes(why.code ?? '') && new URL(url).hostname.endsWith('.ts.net')) {
      try {
        return await wire.send(url, o, ms, tailnet);
      } catch (again) {
        why = again as typeof why;
      }
    }
    if (why instanceof T3Error) throw why;
    // Refused or not found is a plain "it never got there". Anything else may have.
    throw new T3Error('offline', `T3 Code did not answer (${why.name === 'TimeoutError' ? 'timed out' : 'no connection'}).`, !['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(why.code ?? ''));
  }
}

/** One question and its whole answer. No redirect is ever followed: the sign-in goes along. */
async function send(url: string, o: Asked, ms: number, lookup?: import('node:net').LookupFunction): Promise<Reply> {
  const late = AbortSignal.timeout(ms), r = await web(url, { ...o, redirect: 'manual', signal: late, ...(lookup ? { lookup } : {}) });
  try {
    return { status: r.status, ok: r.ok, header: r.headers.get, text: await r.text() };
  } catch {
    throw late.aborted ? late.reason : new T3Error('offline', 'T3 Code broke off its answer.', true);
  }
}

/** The one way out to T3 Code. Tests break it here, at the moments a real connection breaks. */
export const wire = { send };

/** Servers often use Tailscale without its names (accept-dns off), so a *.ts.net address is unknown there, even their own. Tailscale's
 *  name service still answers when asked directly. The certificate is checked as always, so a wrong answer cannot pass for T3 Code. */
const tailnet: import('node:net').LookupFunction = (host, o, cb) => {
  const { Resolver } = process.getBuiltinModule('node:dns'), names = new Resolver({ timeout: 2000, tries: 1 });
  names.setServers(['100.100.100.100']);
  names.resolve4(host, (e, found) => (e ? cb(e, '', 4) : o.all ? cb(null, found.map((address) => ({ address, family: 4 }))) : cb(null, found[0]!, 4)));
};

export interface SignIn {
  base: string;
  clientId: string;
  redirectUri: string;
  verifier: string;
  state: string;
  authorizeUrl: string;
}

/** Registers this app with a T3 Code server and returns the page where the owner approves it. */
export async function beginSignIn(rawBase: string, redirectUri: string, name = 'TensorSquare'): Promise<SignIn> {
  const base = cleanBase(rawBase);
  const reg = await call(`${base}/oauth/mcp/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: name, redirect_uris: [redirectUri], grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
  }, 10_000);
  if (!reg.ok) throw new T3Error('refused', `T3 Code would not register this app (${reg.status}).`);
  const { client_id } = JSON.parse(reg.text) as { client_id?: string };
  if (!client_id) throw new T3Error('protocol', 'T3 Code sent no client id.');
  const verifier = b64url(randomBytes(48));
  const state = b64url(randomBytes(24));
  const u = new URL(`${base}/oauth/mcp/authorize`);
  u.search = new URLSearchParams({
    response_type: 'code', client_id, redirect_uri: redirectUri, state, resource: `${base}/mcp`,
    code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
  }).toString();
  return { base, clientId: client_id, redirectUri, verifier, state, authorizeUrl: u.toString() };
}

export async function finishSignIn(s: SignIn, code: string): Promise<{ token: string; expiresAt: number; canAct: boolean }> {
  const r = await call(`${s.base}/oauth/mcp/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: s.redirectUri, client_id: s.clientId, code_verifier: s.verifier, resource: `${s.base}/mcp` }).toString(),
  }, 10_000);
  if (!r.ok) throw new T3Error('refused', `T3 Code refused the sign-in (${r.status}).`);
  const j = JSON.parse(r.text) as { access_token?: string; expires_in?: number; scope?: string };
  if (!j.access_token) throw new T3Error('protocol', 'T3 Code sent no access token.');
  return { token: j.access_token, expiresAt: Date.now() + (j.expires_in ?? 30 * 86400) * 1000, canAct: !j.scope || j.scope.split(' ').includes('orchestration:operate') };
}

/** One JSON-RPC answer, from a JSON body or from an event stream that carries it. */
function rpcAnswer(r: Reply, id: number): any {
  const type = r.header('content-type') ?? '', text = r.text;
  if (type.includes('text/event-stream')) {
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
      if (!data) continue;
      try {
        const m = JSON.parse(data);
        if (m.id === id) return m;
      } catch { /* a keep-alive or a partial message */ }
    }
    throw new T3Error('protocol', 'T3 Code closed the stream without an answer.', true);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new T3Error('protocol', `T3 Code sent something that is not JSON (${r.status}).`, true);
  }
}

/** It does not know this talk any more: it was started anew. */
export const RESTARTED = 'T3 Code restarted.';

export class T3Client {
  private n = 0;
  private session: string | null = null;
  private ready: Promise<void> | null = null;
  readonly base: string;
  private readonly token: string;
  constructor(base: string, token: string) {
    this.base = cleanBase(base);
    this.token = token;
  }

  private async post(body: object, id: number | null, ms: number): Promise<any> {
    const method = (body as { method?: string }).method ?? '';
    const r = await call(`${this.base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${this.token}`,
        'mcp-protocol-version': '2025-06-18', 'mcp-method': method, ...(this.session ? { 'mcp-session-id': this.session } : {}),
      },
      body: JSON.stringify(body),
    }, ms);
    if (r.status === 401 || r.status === 403) throw new T3Error('signin', 'T3 Code needs you to connect again.');
    if (r.status === 404 && this.session) {
      this.session = null;
      this.ready = null;
      throw new T3Error('offline', RESTARTED);
    }
    const s = r.header('mcp-session-id');
    if (s) this.session = s;
    if (id === null) return null;
    if (!r.ok && r.status !== 400) throw new T3Error('offline', `T3 Code answered ${r.status}.`, true);
    const m = rpcAnswer(r, id);
    if (m.error) throw new T3Error('refused', String(m.error.message ?? 'T3 Code refused.'));
    return m.result;
  }

  private init(): Promise<void> {
    this.ready ??= (async () => {
      const id = ++this.n;
      await this.post({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'TensorSquare', version: '0.2.0' } } }, id, 10_000);
      await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, null, 10_000);
    })().catch((e) => {
      this.ready = null;
      throw e;
    });
    return this.ready;
  }

  async rpc(method: string, params: object = {}, ms = 20_000): Promise<any> {
    await this.init();
    const id = ++this.n;
    return this.post({ jsonrpc: '2.0', id, method, params }, id, ms);
  }

  /** Calls one of T3's tools. Its own refusal becomes a T3Error with T3's words. */
  async tool<T = any>(name: string, args: object = {}, ms = 20_000): Promise<T> {
    const r = await this.rpc('tools/call', { name, arguments: args }, ms);
    const text = (r?.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
    if (r?.isError) throw refusal(name, text);
    if (r?.structuredContent !== undefined) return r.structuredContent as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as unknown as T;
    }
  }
}
