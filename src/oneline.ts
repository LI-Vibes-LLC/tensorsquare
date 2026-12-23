// One line to paste on the computer where the agents run: it puts the connector there and tells Claude Code, Codex, Gemini CLI and OpenCode about it, whichever are there. Claude Code, Gemini CLI and OpenCode hand the first words of a server to their model whole, Codex only the first line (seen in what they send, December 2026). For every way to work that T3 Code's own list does not reach.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { UserError } from './core/util.ts';
import { T3_NAME, type Connections } from './connections.ts';

interface Waiting { name: string; allow: boolean; address: string; until: number; maker?: string }
const TEN = 10 * 60_000;
const ascii = (s: string) => s.replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
export class OneLine {
  private readonly waiting = new Map<string, Waiting>();
  private readonly connections: Connections;
  private readonly connector: string;
  private readonly machines: () => { id: string; label: string }[];
  /** machines: as T3 Code names them. */
  constructor(connections: Connections, connector: string, machines: () => { id: string; label: string }[] = () => []) { this.connections = connections; this.connector = connector; this.machines = machines; }
  /** The line itself. It works once, for ten minutes, and holds no key: the key is made when the line is run. */
  make(o: { name: string; allow: boolean; address: string; /** The connection of the agent that asked for it, when it was not the owner. */ maker?: string }): { unix: string; windows: string; /** There is one of that name: it gets a new key, for these projects. */ renews: 'all' | string[] | null } {
    if (o.name.toLowerCase().startsWith(T3_NAME.toLowerCase())) throw new UserError('That name is kept for what one press gives T3 Code. Pick another.');
    for (const [k, w] of this.waiting) if (w.until < Date.now()) this.waiting.delete(k);
    if (this.waiting.size > 20) throw new UserError('Too many lines at once. Use the last one, or wait ten minutes.', 429);
    const code = randomBytes(24).toString('base64url');
    this.waiting.set(code, { ...o, until: Date.now() + TEN });
    // Asked for first: without Node nothing would run, and the code would be used up.
    const at = `${o.address}/connect/line/${code}`;
    return { renews: this.connections.named(o.name)[0]?.projects ?? null, unix: `node -v && curl -fsS ${at} | node --input-type=module -`, windows: `curl.exe -fsS ${at} | node --input-type=module -` };
  }
  /** What the line runs, or null when it was used or is too old. */
  take(code: string): string | null {
    const w = this.waiting.get(code);
    this.waiting.delete(code);
    if (!w || w.until < Date.now()) return null;
    const { token, id, was } = this.connections.renew(w.name);
    this.connections.follows(id, [...was, ...(w.maker ? [w.maker] : [])]);
    // The older PowerShell turns every letter that is not plain English into a question mark on its way from one program to the next.
    return ascii(`const GIVEN = ${JSON.stringify({ address: w.address, token, allow: w.allow, machines: this.machines().map((m) => ({ id: m.id, label: m.label })), connector: fs.readFileSync(this.connector, 'utf8') })};\n(${run.toString()})(GIVEN).catch((e) => { console.error('It stopped: ' + e.message); process.exitCode = 1; });\n`);
  }
}
/** Runs on the other computer, with nothing but Node. Everything it does, it says, and writes down in added.json, for `--remove`. How each program is told and how a settings file is changed stands in the connector, which is there by then. */
async function run(given: { address: string; token: string; allow: boolean; machines: { id: string; label: string }[]; connector: string }): Promise<void> {
  const { spawnSync } = await import('node:child_process'), fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path'), { pathToFileURL } = await import('node:url');
  const say = (ok: boolean, s: string) => console.log(`  ${ok ? 'ok  ' : '--  '}${s}`), dir = path.join(os.homedir(), '.tensorbank'), file = path.join(dir, 'tensorbank.mjs'), mark = file.replace(/\\/g, '/');
  console.log('\nTensorBank for the agents on this computer');
  // The T3 Code of this very user keeps the id of its machine in a file. Without one, a machine of the same name still says which computer this is, but its T3 Code is somebody else's here.
  const t3 = path.join(process.env.T3CODE_HOME ?? path.join(os.homedir(), '.t3'), 'userdata'), same = given.machines.filter((m) => m.label.toLowerCase() === os.hostname().toLowerCase());
  const own = ((s) => (/^[\w-]{8,100}$/.test(s) ? s : null))(fs.existsSync(path.join(t3, 'environment-id')) ? fs.readFileSync(path.join(t3, 'environment-id'), 'utf8').trim() : ''), here = own ?? (same.length === 1 ? same[0]!.id : null);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, given.connector);
  fs.writeFileSync(path.join(dir, 'connector.json'), `${JSON.stringify({ address: given.address, token: given.token, ...(here ? { machine: here } : {}) }, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(path.join(dir, 'connector.json'), 0o600);
  say(true, `the connector is in ${dir}`);
  process.noDeprecation = true; // Node warns about the shell that starts command files on Windows
  const tb = await import(pathToFileURL(file).href), note = path.join(dir, 'added.json'), has = new Set<string>();
  const did = new Set<string>(((): string[] => { try { return JSON.parse(fs.readFileSync(note, 'utf8')).programs ?? []; } catch { return []; } })());
  let foreign = false;
  for (const p of await tb.programs(file)) {
    if (!p.there()) { say(false, `${p.name} is not on this computer`); continue; }
    // Another server of that name, an older TensorBank for example, is not ours to take away.
    const other: string = p.has();
    if (/\S/.test(other) && !/tensorbank\.mjs/.test(other)) { say(false, `${p.name} has another server called tensorbank already, so nothing was changed there. If you do not need that one any more, ${p.remove ? `type: ${/\w+ mcp remove tensorbank(?: -s \w+)?/.exec(other)?.[0] ?? `${p.cmd} ${p.remove.join(' ')}`}` : 'take it out of its settings file'}, then make a new line`); foreign = true; continue; }
    has.add(p.cmd);
    if (p.remove) p.go(p.remove);
    const r = p.go(p.add);
    // Codex hands a server only what it is told to. With this one name TensorBank knows which T3 Code task is asking.
    if (p.cmd === 'codex' && r.status === 0) {
      const at = path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), 'config.toml'), had = fs.existsSync(at) ? fs.readFileSync(at, 'utf8') : '', head = '[mcp_servers.tensorbank]\n';
      if (had.split(head).length === 2 && !/env_vars/.test(had.split(head)[1]!.split('\n[')[0]!)) fs.writeFileSync(at, had.replace(head, `${head}env_vars = ["T3CODE_THREAD_ID"]\n`));
    }
    if (r.status === 0) did.add(p.cmd);
    say(r.status === 0, r.status === 0 ? `${p.name} has it` : `${p.name} did not take it: ${`${r.stderr ?? ''}${r.stdout ?? ''}`.trim().slice(0, 200)}`);
  }
  fs.writeFileSync(note, `${JSON.stringify({ about: 'What the one line added on this computer. To take it out again:  node tensorbank.mjs --remove', programs: [...did] }, null, 2)}\n`, { mode: 0o600 });
  const hook = { type: 'command', command: `node "${mark}" --helper`, timeout: 10 };
  // Codex keeps the first words from its model, apart from their first line. A hook can hand them over, and Codex runs one only after its owner has looked at it and said yes. That is as it should be, so this puts it there and says what to do.
  if (has.has('codex')) {
    const at = path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), 'hooks.json'), one = { hooks: [{ ...hook, statusMessage: 'Reading what you settled' }] };
    try {
      tb.settings(at, 'line', mark, { hooks: { SessionStart: one, SubagentStart: one } });
      say(true, 'Codex: start it once, type /hooks and trust the two lines with tensorbank.mjs. Until then it is told where your rules are, not what they say');
    } catch (e) { say(false, `${at} could not be read, so it stays as it is: ${(e as Error).message}`); }
  }
  if (has.has('claude')) {
    const at = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), 'settings.json');
    try {
      // Claude Code does not tell its own helpers what a server said first. The hook has them told. What it may do without asking is only what looks something up, by name.
      const more: string[] = tb.settings(at, 'line', mark, { allow: given.allow ? tb.READS : [], hooks: { SubagentStart: { hooks: [hook] } } });
      say(true, `Claude Code: the helpers it starts hear your rules too (SubagentStart in ${at})`);
      if (given.allow) say(true, 'Claude Code may look things up without asking (five tools by name in the same file). What changes something still asks');
      if (more.length) say(false, `Claude Code may do more than that without asking. ${more.join(', ')} stood in that file before, so it stays. If you did not mean that, take it out there`);
    } catch (e) { say(false, `${at} could not be read, so it stays as it is: ${(e as Error).message}`); }
  }
  const c = spawnSync(process.execPath, [file, '--check'], { encoding: 'utf8', timeout: 20_000 });
  say(c.status === 0, c.status === 0 ? 'TensorBank answers from here' : `TensorBank does not answer from here: ${`${c.stdout}${c.stderr}`.trim().split('\n').at(-1)}`);
  // The Square takes back what it had put into this T3 Code by address. Where it cannot know the machine, the owner is told.
  const told = own && has.size ? await fetch(`${given.address}/connect/done`, { method: 'POST', headers: { authorization: `Bearer ${given.token}`, 'x-tensorbank-machine': own }, signal: AbortSignal.timeout(10_000) }).then((r) => r.ok, () => false) : false, set = path.join(t3, 'settings.json');
  if (!own && here && has.size) say(false, 'T3 Code on this computer runs under another user, and its agents do not have this yet. Make a new line and run it as that user');
  if (!told && has.size && fs.existsSync(set) && /"tensorbank"[\s\S]{0,200}"url"/.test(fs.readFileSync(set, 'utf8'))) say(false, 'This T3 Code has TensorBank from your Square as well. Switch it off in Settings, under Your machines: this line does it all, and with both Codex does not start');
  console.log(foreign && !has.size ? '' : has.size ? `\nAgents you start from now on know what you settled.\nTo take all of this out again:  node "${file}" --remove\n` : '\nInstall Claude Code, Codex, Gemini CLI or OpenCode, then make a new line and run it again.\n');
}
