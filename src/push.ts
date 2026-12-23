// Tells a phone that an agent waits. It is an empty ping through the maker of the browser (Google, Apple or Mozilla): it says when, and nothing else.
// The words are fetched by the phone itself, over the owner's own private address. Off until a device asks for it.
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import type { Db } from './core/db.ts';
import { str, UserError } from './core/util.ts';
import type { Secrets } from './secrets.ts';

interface Device { id: string; name: string; endpoint: string; at: number }
interface Kept { pub: string; jwk: object; devices: Device[] }
const KEY = 'push', b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');
/** A question answered within a minute at the desk needs no phone. */
export const GRACE_MS = 60_000;

/** All that stands still for the owner: questions, tasks that wait for a yes without asking anything, and agents that can get their yes only here. A task waits once for each time it stopped. */
const WAITS = `SELECT q.id AS id, t.title AS title, q.first_at AS since FROM questions q LEFT JOIN tasks t ON t.machine = q.machine AND t.thread_id = q.thread_id WHERE q.state = 'open'
  UNION ALL SELECT t.thread_id || '@' || t.updated_at, t.title, t.updated_at FROM tasks t WHERE t.waiting = 1 AND t.helper = 0 AND t.status IN ('starting','running','waiting') AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.machine = t.machine AND q.thread_id = t.thread_id AND (q.state NOT IN ('answered','gone') OR q.answered_at > t.updated_at))
  UNION ALL SELECT id, line, at FROM agent_acts WHERE state = 'asks' AND pos IS NULL`;
export class Push {
  private readonly db: Db;
  private readonly secrets: Secrets;
  private readonly here: () => boolean;
  private readonly send: typeof fetch;
  private readonly now: () => number;
  /** `here`: is a screen of the Square being looked at right now? Then nothing is sent. */
  constructor(d: { db: Db; secrets: Secrets; here: () => boolean; send?: typeof fetch; now?: () => number }) { this.db = d.db; this.secrets = d.secrets; this.here = d.here; this.send = d.send ?? fetch; this.now = d.now ?? Date.now; }
  private kept(): Kept {
    let k = this.secrets.get<Kept>(KEY);
    if (!k) {
      const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' }), p = publicKey.export({ format: 'jwk' });
      k = { pub: b64(Buffer.concat([Buffer.from([4]), Buffer.from(p.x!, 'base64url'), Buffer.from(p.y!, 'base64url')])), jwk: privateKey.export({ format: 'jwk' }), devices: [] };
      this.secrets.set(KEY, k);
    }
    return k;
  }
  key(): string { return this.kept().pub; }
  devices(): { id: string; name: string; at: number }[] { return (this.secrets.get<Kept>(KEY)?.devices ?? []).map(({ id, name, at }) => ({ id, name, at })); }
  on(session: string, name: string, endpoint: unknown): void {
    const e = str(endpoint, 'Address', 2000);
    let u: URL;
    try { u = new URL(e); } catch { throw new UserError('That is not an address for notifications.'); }
    // It comes from the owner's browser. All the same, nothing of this machine or network is ever called.
    if (u.protocol !== 'https:' || !u.hostname.includes('.') || /^[\d.]+$|^\[|\.(?:local|internal|ts\.net)$/i.test(u.hostname)) throw new UserError('That is not an address for notifications.');
    const k = this.kept();
    k.devices = [...k.devices.filter((d) => d.id !== session && d.endpoint !== e), { id: session, name: str(name, 'Name', 120), endpoint: e, at: this.now() }].slice(-10);
    this.secrets.set(KEY, k);
  }
  off(session: string): void { const k = this.secrets.get<Kept>(KEY); if (k) this.secrets.set(KEY, { ...k, devices: k.devices.filter((d) => d.id !== session) }); }
  /** What the phone shows after the ping: how many wait, and in which task. Asked with the owner's own sign-in. */
  waiting(): { n: number; title: string | null } {
    const l = this.db.all(`SELECT id, title FROM (${WAITS}) ORDER BY since DESC`);
    return { n: l.length, title: (l[0]?.title as string | undefined) ?? null };
  }
  /** Called after every look at T3 Code. One ping for each question, a minute after it came up, and only when nobody is looking. */
  async tick(): Promise<number> {
    const k = this.secrets.get<Kept>(KEY);
    if (!k?.devices.length) return 0;
    const fresh = this.db.all(`SELECT id FROM (${WAITS}) w WHERE since < ? AND since > ? AND NOT EXISTS (SELECT 1 FROM settings WHERE key = 'mark:pushed:' || w.id)`, this.now() - GRACE_MS, this.now() - 86_400_000);
    if (!fresh.length || this.here()) return 0;
    // Written down first: better one that did not get through than the same one every half minute.
    for (const q of fresh) this.db.run('INSERT OR IGNORE INTO settings(key, value) VALUES(?, ?)', `mark:pushed:${q.id}`, JSON.stringify(String(this.now())));
    this.db.run(`DELETE FROM settings WHERE key LIKE 'mark:pushed:%' AND CAST(json_extract(value, '$') AS INTEGER) < ?`, this.now() - 7 * 86_400_000);
    let sent = 0;
    for (const d of k.devices) {
      const r = await this.send(d.endpoint, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10_000), headers: { ttl: '3600', urgency: 'high', topic: 'waiting', authorization: `vapid t=${this.token(k, new URL(d.endpoint).origin)}, k=${k.pub}`, 'content-length': '0' } }).catch(() => null);
      if (r?.ok) sent++;
      // The browser took it back, or the app was removed from the phone.
      if (r && (r.status === 404 || r.status === 410)) this.off(d.id);
    }
    return sent;
  }
  /** Shows the maker of the browser that the ping comes from the one who was allowed to send it (RFC 8292). Names nobody. */
  private token(k: Kept, aud: string): string {
    const body = `${b64(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))}.${b64(JSON.stringify({ aud, exp: Math.floor(this.now() / 1000) + 12 * 3600, sub: 'https://github.com/LI-Vibes-LLC/tensorsquare' }))}`;
    return `${body}.${b64(sign('sha256', Buffer.from(body), { key: createPrivateKey({ key: k.jwk as any, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }))}`;
  }
}
