// One press gives every agent in a T3 Code the shared memory, and in the machines linked to it, through T3 Code's own documented tool (t3_mcp_server_update).
// Nothing is copied by hand. Beside T3 Code's own list of servers one other thing is changed, and only when T3 Code runs here under this very user: two entries in Claude Code's settings and two in Codex's hooks: what a server says first does not reach the helpers of the one, nor the model of the other, and a look into the memory should ask nobody (claudehelpers.ts).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UserError } from './core/util.ts';
import { dropKey, codexHasAnother, tellClaude, tellCodex } from './claudehelpers.ts';
import { T3_NAME, type Connections } from './connections.ts';
import type { Secrets } from './secrets.ts';
import type { T3Hub } from './t3.ts';

const NAME = 'tensorbank', KEPT = 't3memory', LINED = 't3lined';
/** What starts the connector, by the names that stay the same when a new version comes: the folder of a version goes away, and T3 Code would go on asking for it. */
export function starts(home: string | null, connector: string): { command: string; args: string[] } {
  const node = home && path.join(home, 'node', 'bin', 'node'), same = home && path.join(home, 'app', 'connector', 'tensorbank.mjs');
  return { command: node && fs.existsSync(node) ? node : process.execPath, args: [same && fs.existsSync(same) ? same : connector] };
}
/** claude, codex: the folders of their settings, or null when they are not ours to touch (a test, a copy run from its source folder). */
export interface Way { dataDir: string; home: string | null; connector: string; port: number; publicOrigin: string | null; claude: string | null; codex: string | null }
/** What was set up: the key, whether the connector is started as a program, and the projects told one by one. */
interface Kept { id: string; token: string; program: boolean; projects: string[] }
const label = (m: { label: string }) => `${T3_NAME}${m.label}`.slice(0, 80);
const host = (u: string | null) => { try { return u ? new URL(u).hostname : null; } catch { return null; } };
const LOOP = ['127.0.0.1', 'localhost', '[::1]'];

/** T3 Code lets only an app with Full access change what its agents get (tried with 0.1.17). Its own words speak of something else. */
const more = (e: Error) => /lets TensorSquare look|more freedom than you gave/i.test(e.message) ? new UserError('T3 Code lets only apps with Full access do this. Paste one line instead, or connect T3 Code again and choose Full access. You can go back to less afterwards: what was set up stays.', 403) : e instanceof UserError ? e : new UserError(`T3 Code did not take it: ${e.message}`, 502);

export class T3Memory {
  private readonly hub: T3Hub;
  private readonly connections: Connections;
  private readonly secrets: Secrets;
  private readonly way: () => Way;
  constructor(hub: T3Hub, connections: Connections, secrets: Secrets, way: () => Way) { this.hub = hub; this.connections = connections; this.secrets = secrets; this.way = way; }
  private kept(): Record<string, Kept> { return this.secrets.get<Record<string, Kept>>(KEPT) ?? {}; }
  private keep(machine: string, k: Kept | null): void { const all = this.kept(); if (k) all[machine] = k; else delete all[machine]; this.secrets.set(KEPT, all); }
  /** Machines on which the one line was run, by the user whose T3 Code runs there. It does all of this and more, also in T3 Code. The two must not stand side by side: Codex does not start with one server set up in two ways (seen with 0.180.0). */
  private lines(): Set<string> { const live = new Set(this.connections.list().filter((c) => !c.revoked).map((c) => c.id)); return new Set(Object.entries(this.secrets.get<Record<string, string>>(LINED) ?? {}).filter(([, c]) => live.has(c)).map(([m]) => m)); }
  /** Said by the line itself, when it is done. What the press had put there one by one goes out again. */
  byLine(machine: string, connection: string): Promise<void> {
    return this.alone(async () => {
      // Also a T3 Code this Square does not know yet: when it is connected one day, nobody is asked to press.
      this.secrets.set(LINED, Object.fromEntries([...Object.entries(this.secrets.get<Record<string, string>>(LINED) ?? {}).filter(([m]) => m !== machine), [machine, connection]].slice(-50)));
      for (const [mid, k] of Object.entries(this.kept())) {
        const there = k.projects.filter((x) => x.startsWith(`${machine}/`));
        for (const x of there) await this.hub.ask(machine, 't3_mcp_server_update', { name: NAME, projectId: x.slice(machine.length + 1), server: null }).then(() => { k.projects = k.projects.filter((y) => y !== x); }, () => undefined);
        if (there.length) this.keep(mid, k);
      }
    });
  }
  /** Tasks of T3 Code reach this app over this connection. One that does not say which task it is may then be any of them, also one that the Square started itself. */
  fromT3(connection: string): boolean { return Object.values(this.kept()).some((k) => k.id === connection) || Object.values(this.secrets.get<Record<string, string>>(LINED) ?? {}).includes(connection); }
  /** Machines the owner signed in to, and whether their agents have the memory from here. `without`: projects that did not get it, most often on a machine that is linked with less than Full access. `line`: machines whose settings of Claude Code and Codex are out of reach from here, because T3 Code runs there under another user, or elsewhere. */
  state(): { machine: string; label: string; on: boolean; without: string[]; codex: boolean; line: string[]; lined: boolean }[] {
    const lines = this.lines();
    const works = new Set(this.connections.list().filter((c) => !c.revoked).map((c) => c.id)), kept = this.kept();
    return this.hub.machines().filter((m) => !m.via && m.signedIn).map((m) => ({ machine: m.id, label: m.label, lined: lines.has(m.id), on: lines.has(m.id) || (!!kept[m.id] && works.has(kept[m.id]!.id)), without: kept[m.id] ? this.told(m.id, kept[m.id]!.program).filter((p) => !kept[m.id]!.projects.includes(`${p.machine}/${p.id}`)).map((p) => p.title) : [], codex: !!kept[m.id]?.program && !!this.way().codex && fs.existsSync(path.join(this.way().codex!, 'hooks.json')),
      line: kept[m.id] ? [...(kept[m.id]!.program || lines.has(m.id) ? [] : [m.label]), ...this.hub.machines().filter((x) => x.via === m.id && !lines.has(x.id) && this.hub.t3Projects().some((p) => p.machine === x.id)).map((x) => x.label)] : [] }));
  }
  private file(machine: string): string { return path.join(this.way().dataDir, 'keys', `t3-memory-${machine.replace(/[^\w-]/g, '').slice(0, 80)}.json`); }
  /** The projects that are told one by one: all on other machines, and all here when the connector cannot be started as a program. */
  private told(machine: string, program: boolean) {
    const under = new Map(this.hub.machines().filter((m) => m.id === machine || m.via === machine).map((m) => [m.id, m]));
    const lines = this.lines();
    return this.hub.t3Projects().filter((p) => under.has(p.machine) && !(program && p.machine === machine) && !lines.has(p.machine));
  }
  /** One thing at a time: a new project that is just being told must not bring back what is just being taken out. */
  private last: Promise<unknown> = Promise.resolve();
  private alone<T>(f: () => Promise<T>): Promise<T> { const r = this.last.then(f); this.last = r.catch(() => undefined); return r; }
  on(machine: string): Promise<{ projects: number; missed: string[] }> { return this.alone(() => this.put(machine)); }
  /** Projects that came since. Asked after every look at T3 Code, and does nothing when there is none. */
  follow(): Promise<{ projects: number; missed: string[] }> { return this.alone(() => this.tell()); }
  /** True when T3 Code has taken it out. The key is off in any case. */
  off(machine: string): Promise<boolean> { return this.alone(() => this.take(machine)); }
  private async put(machine: string): Promise<{ projects: number; missed: string[] }> {
    const m = this.hub.machines().find((x) => x.id === machine && !x.via), w = this.way();
    if (!m?.signedIn) throw new UserError('Connect T3 Code first.', 409);
    const theirs = await this.hub.ask(machine, 't3_mcp_servers_read', {}).catch((e) => { throw more(e as Error); });
    // Somebody set one up by hand. Theirs stays. One of ours is known by its settings, also after a restore, when this copy has forgotten it.
    const was = theirs?.servers?.[NAME];
    if (was && !was.env?.TENSORBANK_MACHINE && !this.kept()[machine]) throw new UserError('T3 Code has a TensorBank already, set up by hand. Remove it there first, in Settings under MCP servers.', 409);
    // As a program the connector knows the project from the folder and says which task asks. That needs T3 Code to run here, under this very user: then its folders lie in this home.
    const roots = LOOP.includes(host(m.base)!) ? ((await this.hub.ask(machine, 't3_project_list', { limit: 100 })).projects ?? []).map((p: any) => String(p.workspaceRoot ?? '')) : [], home = os.homedir(), program = LOOP.includes(host(m.base)!) && (!roots.length || roots.some((r: string) => r.startsWith(home) || r.startsWith(os.tmpdir())));
    if (program && codexHasAnother(w.codex)) throw new UserError('Codex on this machine has another server called tensorbank, with an address of its own. With both, Codex would not start. If you do not need that one any more, type “codex mcp remove tensorbank” in a terminal here, and press again.', 409);
    const old = this.kept()[machine], file = this.file(machine), had = old && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    const { id, token } = this.connections.create({ name: label(m as { label: string }), kind: 'agent', projects: 'all', twice: true });
    try {
      if (program) {
        // The key lies in a file only this user can read, not in T3 Code.
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ address: `http://127.0.0.1:${w.port}`, token }), { mode: 0o600 });
        await this.hub.ask(machine, 't3_mcp_server_update', { name: NAME, server: { ...starts(w.home, w.connector), env: { TENSORBANK_CONFIG: file, TENSORBANK_MACHINE: machine } } }); // named as T3 Code names it, so a folder without a repository is one project on both sides
      }
      this.connections.follows(id, this.connections.list().filter((c) => !c.revoked && c.id !== id && (c.id === old?.id || c.name === label(m as { label: string }))).map((c) => c.id));
      this.keep(machine, { id, token, program, projects: [] });
      const r = await this.tell(machine, true);
      if (program) { const s = starts(w.home, w.connector); for (const [tell, dir] of [[tellClaude, w.claude], [tellCodex, w.codex]] as const) tell(dir, `${[s.command, s.args[0]!].map((x) => `"${x.replace(/\\/g, '/')}"`).join(' ')} --helper "${file.replace(/\\/g, '/')}" ${machine.replace(/[^\w-]/g, '')}`); }
      this.shut(label(m as { label: string }), old?.id, id); // the old key goes only now that the new one is in place
      return r;
    } catch (e) {
      this.connections.revoke(id);
      this.keep(machine, old ?? null);
      if (had) fs.writeFileSync(file, had, { mode: 0o600 }); else fs.rmSync(file, { force: true });
      throw more(e as Error);
    }
  }
  private readonly later = new Map<string, number>();
  private async tell(machine?: string, loud = false): Promise<{ projects: number; missed: string[] }> {
    const w = this.way(), missed: string[] = [];
    let n = 0;
    for (const [mid, k] of Object.entries(this.kept())) {
      if (machine && mid !== machine) continue;
      const m = this.hub.machines().find((x) => x.id === mid);
      if (!m?.signedIn) continue;
      // T3 Code on this very machine, but opened by its private name or run by another user, reaches this app without leaving the machine. Names of a tailnet are often unknown on the server itself.
      const here = LOOP.includes(host(m.base)!) || host(m.base) === host(w.publicOrigin), left = this.told(mid, k.program).filter((p) => !k.projects.includes(`${p.machine}/${p.id}`) && (loud || (this.later.get(`${p.machine}/${p.id}`) ?? 0) < Date.now()));
      for (const p of left) {
        const base = p.machine === mid && here ? `http://127.0.0.1:${w.port}` : w.publicOrigin;
        if (!base) { missed.push(p.title); this.later.set(`${p.machine}/${p.id}`, Date.now() + 15 * 60_000); continue; }
        try {
          await this.hub.ask(p.machine, 't3_mcp_server_update', { name: NAME, projectId: p.id, server: { url: `${base}/mcp`, headers: { Authorization: `Bearer ${k.token}`, 'x-tensorbank-project': p.key } } });
          k.projects.push(`${p.machine}/${p.id}`);
          n++;
        } catch (e) {
          // A linked machine may be off, or let nobody change its list. The others go on.
          missed.push(p.title);
          this.later.set(`${p.machine}/${p.id}`, Date.now() + 15 * 60_000); // not at every look, which can be every four seconds
          if (loud && p.machine === mid && !n) throw e; // the first one says whether it can be done at all
        }
      }
      if (left.length) this.keep(mid, k);
    }
    return { projects: n, missed };
  }
  /** Before TensorSquare is removed: nothing of it stays in anybody's list of servers. Names what could not be reached. */
  async leave(): Promise<{ out: string[]; left: string[] }> {
    const out: string[] = [], left: string[] = [];
    for (const machine of Object.keys(this.kept())) { const name = String(this.hub.machines().find((x) => x.id === machine)?.label ?? 'a machine that is not connected any more'); (await this.off(machine) ? out : left).push(name); }
    return { out, left };
  }
  private async take(machine: string): Promise<boolean> {
    const m = this.hub.machines().find((x) => x.id === machine), k = this.kept()[machine];
    // The key stops working first, whatever T3 Code answers, and also when nobody here is signed in there any more.
    this.shut(m ? label(m as { label: string }) : null, k?.id);
    this.keep(machine, null);
    // Its key, what the connector kept for a time without us, and exactly what this one had written into the settings of Claude Code and Codex.
    const file = this.file(machine);
    dropKey(file);
    if (k?.program) tellClaude(this.way().claude, null, file), tellCodex(this.way().codex, null, file);
    if (!m) return false;
    let ok = await this.hub.ask(machine, 't3_mcp_server_update', { name: NAME, server: null }).then(() => true, () => false);
    for (const x of k?.projects ?? []) { const at = x.indexOf('/'); await this.hub.ask(x.slice(0, at), 't3_mcp_server_update', { name: NAME, projectId: x.slice(at + 1), server: null }).catch(() => (ok = false)); }
    return ok;
  }
  /** By its number, and by its name for one that a restore made us forget. */
  private shut(name: string | null, id?: string, but?: string): void { for (const c of this.connections.list()) if (!c.revoked && c.id !== but && (c.id === id || c.name === name)) this.connections.revoke(c.id); }
}
