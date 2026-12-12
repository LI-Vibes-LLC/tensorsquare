import fs from 'node:fs';
import path from 'node:path';
import type { Route } from './gateway.js';

// The routes, from each Square's own config (/srv/tensorsquare/config/<handle>.env, written by deploy/install.sh): a
// Square whose TS_PUBLIC_URL is https://<host> is served on <host>, at its TS_PORT on loopback. A Square on a loopback
// address only (as every Square is until its owner gives it a public one) isn't served at all. Two Squares naming one
// host: neither is served (an operator's mistake must not hand one's traffic to the other).

const HANDLE = /^[a-z][a-z0-9-]{1,30}$/;

function envValue(text: string, key: string): string | null {
  const m = new RegExp(`^${key}=(.*)$`, 'm').exec(text);
  return m ? m[1]!.trim().replace(/^["']|["']$/g, '') : null;
}

export function readRoutes(configDir: string, log: (msg: string) => void = () => undefined): Map<string, Route> {
  const found = new Map<string, Route[]>();
  let names: string[] = [];
  try {
    names = fs.readdirSync(configDir);
  } catch {
    log(`can't read ${configDir}`);
  }
  for (const name of names) {
    if (!name.endsWith('.env')) continue;
    const handle = name.slice(0, -4);
    if (!HANDLE.test(handle)) continue;
    let text: string;
    try {
      text = fs.readFileSync(path.join(configDir, name), 'utf8');
    } catch {
      continue;
    }
    const url = envValue(text, 'TS_PUBLIC_URL');
    const port = Number(envValue(text, 'TS_PORT'));
    if (!url || !Number.isInteger(port) || port < 1024 || port > 65535) continue;
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      continue;
    }
    if (u.protocol !== 'https:' || u.port !== '' || (u.pathname !== '/' && u.pathname !== '')) continue;
    const host = u.hostname.toLowerCase();
    const rp = envValue(text, 'TS_PASSKEY_RP_ID')?.toLowerCase() || undefined;
    found.set(host, [...(found.get(host) ?? []), { host, handle, port, ...(rp ? { passkeyRpId: rp } : {}) }]);
  }
  const routes = new Map<string, Route>();
  for (const [host, rs] of found) {
    if (rs.length === 1) routes.set(host, rs[0]!);
    else log(`${host} is named by ${rs.map((r) => r.handle).join(' and ')}: serving neither`);
  }
  // A passkey domain (TS_PASSKEY_RP_ID) is the host's, for every Square under it (QC5-2): a Square under one that doesn't
  // use it, or under two, would answer anonymous passkey sign-in differently from an address that is no Square, and so
  // show that it exists. Such a configuration is an operator's mistake: none of the Squares under that domain is served
  // until it is fixed (as with two Squares naming one host).
  const domains = new Set([...routes.values()].flatMap((r) => (r.passkeyRpId ? [r.passkeyRpId] : [])));
  const under = (host: string, d: string) => host === d || host.endsWith(`.${d}`);
  const bad = new Set<string>();
  for (const r of routes.values()) for (const d of domains) if (under(r.host, d) && r.passkeyRpId !== d) bad.add(d);
  for (const d of bad) {
    const hit = [...routes.values()].filter((r) => under(r.host, d) || r.passkeyRpId === d);
    log(`passkey domain ${d} isn't used by every Square under it (${hit.map((r) => r.handle).join(', ')}): serving none of them`);
    for (const r of hit) routes.delete(r.host);
  }
  return routes;
}
