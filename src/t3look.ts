// What an address of this machine really is, as Tailscale here says it itself, and whether a T3 Code runs here. Nothing outside this machine is asked.
// Everybody who shows or uses an address asks here: the setup, the pairing link, the settings, the installer (`cli.ts address`). So they all say the same about it.
import { execFile } from 'node:child_process';
import { web } from './core/web.ts';

const PORT = 3773;
export type Run = (cmd: string, args: string[]) => Promise<{ there: boolean; out: string }>;
export const run: Run = (cmd, args) => new Promise((ok) => execFile(cmd, args, { timeout: 3000, windowsHide: true }, (e, out) => ok({ there: (e as NodeJS.ErrnoException | null)?.code !== 'ENOENT', out: String(out ?? '').trim() })));
const json = (s: string): any => { try { return JSON.parse(s); } catch { return undefined; } };

/** The https ports one is looked for among, in this order. */
export const PORTS = ['443', '8444', '8445', '8446'];
/** Tailscale on this machine. `name`: what this machine is called there. `serves`: each https address, the port here it leads to (null: something else), and whether Funnel has put it on the internet. `taken`: every port that serves something. `read`: it said what it serves. If not, nobody knows either. */
export interface Net { state: 'none' | 'out' | 'on'; read: boolean; name: string | null; serves: { at: string; to: number | null; open: boolean }[]; taken: string[] }
export async function tailnet(ask: Run = run): Promise<Net> {
  const [who, serve] = await Promise.all([ask('tailscale', ['status', '--json']), ask('tailscale', ['serve', 'status', '--json'])]), w = json(who.out), s = json(serve.out);
  // One that runs in somebody's window stands in a part of its own, and takes its port as well.
  const parts = [s, ...Object.values(s?.Foreground ?? {})].filter((x) => x && typeof x === 'object') as Record<string, any>[], open = new Set(parts.flatMap((p) => Object.entries(p.AllowFunnel ?? {}).filter(([, on]) => on === true).map(([at]) => at)));
  const serves = parts.flatMap((p) => Object.entries((p.Web ?? {}) as Record<string, any>).map(([at, v]) => ({ at: `https://${at.replace(/:443$/, '')}`, to: Number(/^https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)\/?$/.exec(v?.Handlers?.['/']?.Proxy ?? '')?.[1]) || null, open: open.has(at) })));
  return { state: !who.there ? 'none' : w?.BackendState === 'Running' ? 'on' : 'out', read: s !== undefined, name: String(w?.Self?.DNSName ?? '').replace(/\.$/, '') || null, serves, taken: [...new Set([...parts.flatMap((p) => Object.keys(p.TCP ?? {})), ...serves.map((x) => new URL(x.at).port || '443'), ...[...open].map((x) => x.split(':').pop()!)])] };
}
/** private: Tailscale runs, this very port leads here, and nobody but the owner's own devices gets to it. public: it leads here from the whole internet. off: it leads nowhere now. taken: it leads to another program.
 * unchecked: nobody on this machine can say. An address that the owner made some other way is one, and so is the Tailscale name of another machine. */
export type Is = 'private' | 'public' | 'off' | 'taken' | 'unchecked';
export function whatIs(address: string, port: number, n: Net): Is {
  const u = new URL(address), s = n.serves.find((x) => x.at === u.origin);
  if (u.protocol !== 'https:' || !u.hostname.endsWith('.ts.net') || n.state === 'none' || (n.state === 'on' && !n.read) || (n.name && n.name !== u.hostname)) return 'unchecked';
  if (n.state === 'out') return 'off';
  return s?.to === port ? (s.open ? 'public' : 'private') : n.taken.includes(u.port || '443') ? 'taken' : 'off';
}
/** Private addresses that lead to that port. */
export const served = (port: number, n: Net): string[] => n.serves.map((x) => x.at).filter((at) => whatIs(at, port, n) === 'private');

/** T3 Code says who it is in its sign-in papers for outside apps. No other program names these scopes. */
async function isT3(base: string): Promise<boolean> {
  try {
    const r = await web(`${base}/.well-known/oauth-protected-resource/mcp`, { signal: AbortSignal.timeout(1500), redirect: 'manual' });
    return r.ok && ((await r.json()) as { scopes_supported?: string[] }).scopes_supported?.includes('orchestration:operate') === true;
  } catch { return false; }
}
/** Is there a T3 Code on this machine, and at which address can the owner's browser open it? */
export async function findT3(o: { port?: number; ask?: Run } = {}): Promise<{ here: string | null; private: string | null }> {
  const port = o.port ?? Number(process.env.TS_T3_PORT || PORT), here = `http://127.0.0.1:${port}`;
  if (!(await isT3(here))) return { here: null, private: null };
  return { here, private: served(port, await tailnet(o.ask))[0] ?? null };
}
