// Before TensorSquare is removed: out of every T3 Code and every settings file it was put into. Asked by the uninstaller, and works with the app running or stopped (bin/cli.ts leave).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { leaveSettings } from './claudehelpers.ts';
import { sha } from './core/util.ts';
// @ts-ignore: plain JavaScript, on purpose
import { removeHere } from '../connector/tensorbank.mjs';

export interface Leaving { dataDir: string; home: string; port: number; origin: string | null; /** The data goes too. */ all: boolean; /** The running app takes itself out of T3 Code. Null: it is not running. */ ask: () => Promise<{ out: string[]; left: string[] } | null> }

/** What the running app would do, by this process: nobody else has the data open. */
async function alone(o: Leaving, claude: string, codex: string): Promise<{ out: string[]; left: string[] }> {
  if (!fs.existsSync(path.join(o.dataDir, 'square.db'))) return { out: [], left: [] };
  const [{ build, migrations }, { ScreenBus }, { T3Memory }] = await Promise.all([import('./main.ts'), import('./app.ts'), import('./t3memory.ts')]);
  // Data that another version wrote is not brought up to date just to say goodbye.
  const steps = read(o.dataDir, (db) => db.prepare('SELECT id FROM migrations').all().map((r) => String(r.id)));
  if (steps.length !== migrations.length || migrations.some(([id]) => !steps.includes(id))) throw new Error('The data is from another version.');
  const p = build(o.dataDir, new ScreenBus());
  try {
    return await new T3Memory(p.hub, p.connections, p.secrets, () => ({ dataDir: o.dataDir, home: o.home, connector: '', port: o.port, publicOrigin: o.origin, claude, codex })).leave();
  } finally {
    p.hub.stop();
    p.db.close();
  }
}
function read<T>(dataDir: string, look: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path.join(dataDir, 'square.db'), { readOnly: true });
  try { return look(db); } finally { db.close(); }
}

/** Does it, and gives back what to say: what was taken out, and what has to be done by hand, by name. */
export async function leaveAll(o: Leaving): Promise<string[]> {
  const says: string[] = [], homes = (v: string | undefined, d: string) => [...new Set([v, path.join(os.homedir(), d)].filter((x): x is string => !!x))], claude = homes(process.env.CLAUDE_CONFIG_DIR, '.claude'), codex = homes(process.env.CODEX_HOME, '.codex');
  try {
    const { out, left } = (await o.ask()) ?? (await alone(o, claude[0]!, codex[0]!));
    for (const x of out) says.push(`Taken out of T3 Code on ${x}.`);
    for (const x of left) says.push(`T3 Code on ${x} did not answer. Remove “tensorbank” there yourself: Settings, MCP servers.`);
  } catch (e) {
    says.push(`T3 Code could not be asked (${(e as Error).message}). If it has “tensorbank” in Settings, under MCP servers, remove it there.`);
  }
  // By what lies on the disk, whatever the app said: a machine that is not connected any more is not in its list.
  for (let i = 0; i < Math.max(claude.length, codex.length); i++) says.push(...leaveSettings(o.dataDir, claude[i] ?? null, codex[i] ?? null));
  if (!o.all) return says;
  let there: { name: string; token_hash: string }[] = [];
  try {
    there = read(o.dataDir, (db) => db.prepare(`SELECT name, token_hash FROM connections WHERE revoked IS NULL AND kind = 'agent' ORDER BY name`).all() as never);
  } catch {
    if (fs.existsSync(path.join(o.dataDir, 'square.db'))) says.push('Which other computers have the connector of this Square could not be read.');
  }
  // The one line, run here by this user, for this Square: its key is one of ours, or it asks at our address.
  const dir = path.join(os.homedir(), '.tensorbank'), here = [`http://127.0.0.1:${o.port}`, `http://localhost:${o.port}`, o.origin].map((x) => x?.replace(/\/+$/, ''));
  try {
    const c = JSON.parse(fs.readFileSync(path.join(dir, 'connector.json'), 'utf8')) as { address?: string; token?: string }, mine = sha(String(c.token));
    if (there.some((x) => x.token_hash === mine) || here.includes(String(c.address).replace(/\/+$/, ''))) {
      says.push('The connector on this machine:');
      await removeHere(dir, (s: string) => { const t = s.trim(); if (t && !/^In TensorSquare, press Remove/.test(t)) says.push(`  ${t}`); });
      there = there.filter((x) => x.token_hash !== mine);
    }
  } catch { /* none here */ }
  if (there.length) says.push(`Still on other computers, and nothing answers there any more: ${there.map((x) => x.name).join(', ')}.`, 'On each of them, take it out with:  node ~/.tensorbank/tensorbank.mjs --remove   (set up by hand: docs/undo-everything.md)');
  return says;
}
