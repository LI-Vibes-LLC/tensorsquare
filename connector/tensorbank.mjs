#!/usr/bin/env node
// TensorBank connector: a stdio MCP server that forwards to your TensorBank over Tailscale.
// One plain JavaScript file, no dependencies. Node 18 or newer. Windows, macOS and Linux.
//
// SETUP
// 1. Save this file, for example as ~/.tensorbank/tensorbank.mjs (Windows: C:\Users\<you>\.tensorbank\tensorbank.mjs).
// 2. Make ~/.tensorbank/connector.json, readable only by you (on macOS and Linux: chmod 600):
//      { "address": "https://<your-square>.<tailnet>.ts.net", "token": "tsak_..." }
//    Or set TENSORBANK_URL and TENSORBANK_TOKEN in the environment, or point TENSORBANK_CONFIG at another file.
//    The token is never read from the command line, so it never shows up in a process list.
// 3. Add it to your app. Use the full path to the file.
//    Claude Code (terminal):
//      claude mcp add tensorbank --scope user -- node ~/.tensorbank/tensorbank.mjs
//      Windows: claude mcp add tensorbank --scope user -- node C:\Users\<you>\.tensorbank\tensorbank.mjs
//    Claude desktop app: Settings, Developer, Edit Config, then in claude_desktop_config.json:
//      { "mcpServers": { "tensorbank": { "command": "node", "args": ["/Users/<you>/.tensorbank/tensorbank.mjs"] } } }
//    Codex CLI and the ChatGPT desktop app (both read ~/.codex/config.toml):
//      codex mcp add tensorbank -- node ~/.tensorbank/tensorbank.mjs
//      or add to ~/.codex/config.toml:
//        [mcp_servers.tensorbank]
//        command = "node"
//        args = ["/home/<you>/.tensorbank/tensorbank.mjs"]
//        env_vars = ["T3CODE_THREAD_ID"]
// 4. Check it: node ~/.tensorbank/tensorbank.mjs --check   (prints the project it picked and whether TensorBank answers)
// Where the one line from TensorSquare put it, this takes it out again: node ~/.tensorbank/tensorbank.mjs --remove
//
// The project is picked from the working folder: its git remote (origin, else the first), else the folder itself
// (name and path, so two folders called "site" stay apart), else "general". A home folder or an app's own folder counts as no folder, so it uses "general" and never guesses a client.
// When T3 Code started the agent, the T3 thread id and this machine's name go along, so TensorBank can record which task
// was told what. If TensorBank cannot be reached, every call answers within 8 seconds, in plain words.
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, hostname } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PROTOCOL = '2025-06-18';
export const WAIT_MS = 7000; // under the 8 second promise, with room to write the answer
const DOWN_MS = 30_000; // after a failure, answer at once for this long instead of waiting again

/** Hosts known to treat upper and lower case in a repository path as the same. */
const CASELESS = new Set(['github.com', 'gitlab.com', 'bitbucket.org']);
/** The port each way in uses when none is written. */
const USUAL_PORT = { ssh: 22, 'git+ssh': 22, 'ssh+git': 22, https: 443, http: 80, git: 9418 };
const hex = (s) => createHash('sha256').update(s).digest('hex');
/** One name for a project, the same rule as src/core/project.ts on the server. Keep the two in step. */
export function projectKey(p) {
  // Without a repository a path names a place on one machine: the same path on two machines is two projects.
  const machine = String(p.machine ?? '').trim().toLowerCase(), on = (where) => (machine ? `${machine}\u0000${where}` : where);
  let r = (p.remote ?? '').trim();
  if (r) {
    let scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(r)?.[1]?.toLowerCase() ?? null;
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(r);
    // host:8443/team/app is a host and its port, not the scp form host:path: digits, then a slash.
    if (!scheme && scp && /^\d+\//.test(scp[2])) r = r.replace(/^[^@/\s]+@/, '');
    else if (!scheme && scp && scp[1].length > 1) {
      r = `${scp[1]}/${scp[2]}`;
      scheme = 'ssh';
    }
    r = r.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^[^@/]*@/, '');
    // Only the usual port of the way in is dropped. Another port can be another server.
    r = r.replace(/^([^/:]+):(\d+)(?=\/|$)/, (_, host, port) => (scheme && USUAL_PORT[scheme] === Number(port) ? host : `${host}:${Number(port)}`));
    r = r.replace(/[?#].*$/, '').replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/{2,}/g, '/');
    const cut = r.indexOf('/'), host = (cut < 0 ? r : r.slice(0, cut)).toLowerCase(), exact = host + (cut < 0 ? '' : r.slice(cut)), lower = exact.toLowerCase();
    if (/^[a-z0-9.-]+(:\d+)?\/[^\s]+$/.test(lower)) {
      // Upper and lower case are one repository only where the host is known to ignore case. Elsewhere capitals keep a digest.
      const folded = CASELESS.has(host.replace(/:\d+$/, '')) || exact === lower;
      if (folded && lower.length <= 120) return lower;
      // Shortened or with capitals: a digest of the whole identity keeps two repositories apart.
      return `${lower.slice(0, 113)}~${hex(folded ? lower : exact).slice(0, 6)}`;
    }
    // A remote in another shape (a local path, a host in another script) still names one project, whatever the folder.
    // A local path is a place on one machine, like a folder.
    const local = /^(\/|\\|[a-z]:[\\/]|\.|file:)/i.test((p.remote ?? '').trim());
    return `${stem(exact, 'repo')}~${hex(local ? on(exact) : exact).slice(0, 6)}`;
  }
  // Without a remote, the whole path names it. Only no path at all is General. Two folders called "site" are two projects, so a few letters of the path's digest go on the end.
  const given = (p.folder ?? '').trim();
  if (!given) return 'general';
  let where = given.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  if (/^[a-z]:(\/|$)/i.test(where)) where = where.toLowerCase();
  // A name with no letters we keep (東京, !!!, /) gets a plain stem: the digest still tells the folders apart.
  return `${stem(where, 'folder')}~${hex(on(where)).slice(0, 6)}`;
}
function stem(path, fallback) {
  const last = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
  return last.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100) || fallback;
}

/** The git remote of the repository holding `folder`, read from its config file (git itself is not needed). */
export function gitRemote(folder) {
  for (let d = resolve(folder); ; d = dirname(d)) {
    const dot = join(d, '.git');
    if (existsSync(dot)) {
      let gitDir = dot;
      let root = d;
      if (statSync(dot).isFile()) {
        const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, 'utf8'));
        if (!m) return { root: d, remote: null };
        gitDir = resolve(d, m[1].trim());
      }
      // A worktree keeps its config in the main repository.
      const common = join(gitDir, 'commondir');
      if (existsSync(common)) {
        gitDir = resolve(gitDir, readFileSync(common, 'utf8').trim());
        if (basename(gitDir) === '.git') root = dirname(gitDir);
      }
      let config = '';
      try {
        config = readFileSync(join(gitDir, 'config'), 'utf8');
      } catch {
        return { root, remote: null };
      }
      const remotes = [];
      let current = null;
      for (const line of config.split(/\r?\n/)) {
        const sec = /^\s*\[\s*remote\s+"([^"]+)"\s*\]/.exec(line);
        if (sec) current = sec[1];
        else if (/^\s*\[/.test(line)) current = null;
        else if (current) {
          const u = /^\s*url\s*=\s*(.+?)\s*$/.exec(line);
          if (u) remotes.push({ name: current, url: u[1] });
        }
      }
      const pick = remotes.find((x) => x.name === 'origin') ?? remotes[0];
      return { root, remote: pick ? { name: pick.name, url: pick.url } : null };
    }
    if (dirname(d) === d) return null;
  }
}

/** A folder that is not a project: home, the drive root, or an app's own folder. */
function notAProject(folder) {
  const f = resolve(folder).toLowerCase();
  const home = resolve(homedir()).toLowerCase();
  if (f === home || home.startsWith(f.endsWith(sep) ? f : f + sep) || dirname(f) === f) return true;
  // Where desktop apps run from: program folders, app data (but not Temp), macOS app bundles, system folders.
  return /[\\/](program files( \(x86\))?|windows|appdata[\\/](roaming|local(?![\\/]temp([\\/]|$))))([\\/]|$)|\.app([\\/]|$)|^[\\/](usr|opt|snap|bin|sbin|etc|system)([\\/]|$)/i.test(f);
}

/** This computer's name, as it goes to TensorBank and into a folder's project key. */
const machineName = (env = process.env) => [...(env.TENSORBANK_MACHINE || hostname())].slice(0, 120).join('');

export function chooseProject(folder, env = process.env) {
  const git = gitRemote(folder);
  if (git?.remote) {
    const key = projectKey({ remote: git.remote.url, folder: git.root });
    return { key, why: `from the git remote ${git.remote.name}` };
  }
  if (git) return { key: projectKey({ folder: git.root, machine: machineName(env) }), why: 'from the repository folder' };
  if (notAProject(folder)) return { key: 'general', why: 'no project folder is open' };
  const key = projectKey({ folder, machine: machineName(env) });
  return { key, why: key === 'general' ? 'the folder name gave nothing usable' : 'from the folder' };
}

function loadConfig(env) {
  const file = env.TENSORBANK_CONFIG || join(homedir(), '.tensorbank', 'connector.json');
  let fromFile = {};
  let problem = null;
  try {
    if (existsSync(file)) fromFile = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    problem = `${file} is not valid JSON.`;
  }
  let address = String(env.TENSORBANK_URL || fromFile.address || '').trim().replace(/\/+$/, '').replace(/\/mcp$/, '');
  const token = String(env.TENSORBANK_TOKEN || fromFile.token || '').trim();
  if (address && !/^https?:\/\/[^\s/]+/i.test(address)) (problem = 'The TensorBank address must start with https:// or http://.'), (address = '');
  if (!problem && (!address || !token)) problem = `TensorBank is not set up on this computer. Put the address and token in ${file}.`;
  return { address, token, problem, machine: String(fromFile.machine ?? '').trim() || null, file };
}

/** A digest of this very file, so that the Square can say when a computer still has an older one. */
const SELF = (() => { try { return hex(readFileSync(fileURLToPath(import.meta.url), 'utf8').replace(/\r/g, '')).slice(0, 12); } catch { return 'unknown'; } })();
const quiet = (fn) => { try { return fn(); } catch { return null; } };

// ---------- what an agent may be told without a connection ----------
const KEEP_MS = 30 * 86_400_000, MARK = 'made-by-tensorbank.json', KEPT = /^(?:project|task)-[0-9a-f]{24}\.json$/;
const offlineDir = (file) => `${file.replace(/\.json$/i, '')}-offline`;
/** Takes out what was kept beside this connector file, and nothing else that lies there. A folder without the mark is somebody else's. */
export function dropOffline(file, whole = true) {
  const dir = offlineDir(file);
  quiet(() => {
    if (!lstatSync(dir).isDirectory() || JSON.parse(readFileSync(join(dir, MARK), 'utf8')).made !== 'TensorBank connector') return;
    for (const f of readdirSync(dir)) if (KEPT.test(f)) rmSync(join(dir, f), { force: true });
    if (!whole) return;
    rmSync(join(dir, MARK), { force: true });
    if (!readdirSync(dir).length) rmdirSync(dir);
  });
}
/**
 * What TensorBank said first the last time, so that an agent has the owner's rules when the Square is off or this computer is offline. Thirty days at most, readable by this user only.
 * One folder for one connector file. The mark in it says which address and key it was told with (`of`), and how much had been forgotten in the Square by then. Another key, another address or something forgotten since: all of it goes.
 * `project-`: the words for one project, by the name the Square gave it. `task-`: from which project a task of T3 Code was told, or that it was told nothing.
 */
function offlineWords(file, of) {
  const dir = offlineDir(file), name = (kind, x) => `${kind}-${hex(x).slice(0, 24)}.json`;
  const put = (f, v) => { writeFileSync(join(dir, f), JSON.stringify(v), { mode: 0o600 }); chmodSync(join(dir, f), 0o600); };
  const read = (f) => quiet(() => JSON.parse(readFileSync(join(dir, f), 'utf8')));
  const mark = () => quiet(() => (lstatSync(dir).isDirectory() ? read(MARK) : null)), ours = (m) => m?.made === 'TensorBank connector';
  const old = () => { for (const f of readdirSync(dir)) if (KEPT.test(f) && Date.now() - statSync(join(dir, f)).mtimeMs > KEEP_MS) rmSync(join(dir, f)); };
  /** A place to write in, for this key and as of now. False when the folder there is not ours. */
  const ready = (forgot) => {
    const m = mark();
    if (ours(m) && m.of === of && m.forgot === forgot) return old(), true;
    if (ours(m)) dropOffline(file, false);
    else if (existsSync(dir) && (!lstatSync(dir).isDirectory() || readdirSync(dir).length)) return false;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    put(MARK, { made: 'TensorBank connector', what: 'What your agents were told first, for when your Square cannot be reached.', of, forgot });
    return true;
  };
  return {
    /** Told online. `task` null: a session that no T3 Code started. */
    told: (task, project, text, forgot) => quiet(() => {
      if (!ready(forgot)) return;
      put(name('project', project), { at: Date.now(), text });
      if (task) put(name('task', task), { at: Date.now(), project });
    }),
    /** Told nothing, on purpose. Then nobody is told what was kept for that project either, until the Square says it again. An older Square does not say which project it was: then for none. */
    silent: (task, project, forgot) => quiet(() => {
      if (!ready(forgot)) return;
      if (project) rmSync(join(dir, name('project', project)), { force: true });
      else for (const f of readdirSync(dir)) if (f.startsWith('project-') && KEPT.test(f)) rmSync(join(dir, f), { force: true });
      if (task) put(name('task', task), { at: Date.now(), project: null });
      else if (project) put(name('project', project), { at: Date.now(), text: '' });
    }),
    /** What this one may be told now: `{ at, text }`, with an empty text for one that is to know nothing. Null: nobody knows, so nothing is said. */
    find: (task, project) => quiet(() => {
      const m = mark(), fresh = (f) => { const x = read(f); return x && Date.now() - x.at < KEEP_MS ? x : null; };
      if (!ours(m) || m.of !== of) return null;
      old();
      if (!task) return fresh(name('project', project));
      const t = fresh(name('task', task));
      if (!t || t.project === null) return t && { at: t.at, text: '' };
      const p = fresh(name('project', t.project));
      return p?.text ? { ...p, project: t.project } : null;
    }),
    drop: () => dropOffline(file),
  };
}

const TOOLS = [
  { name: 'memory_search', description: 'Search this project\'s memory.', inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer' }, as_of: { type: 'string' } }, required: ['query'] } },
  { name: 'memory_get', description: 'Read one fact or one piece of evidence by id.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'memory_save', description: 'Save a note. It stays unconfirmed until the owner settles it.', inputSchema: { type: 'object', properties: { text: { type: 'string' }, subject: { type: 'string' }, statement: { type: 'string' }, value: { type: 'string' }, kind: { type: 'string' }, asks: { type: 'array', items: { type: 'string' }, maxItems: 3 } }, required: ['text'] } },
  { name: 'memory_brief', description: 'A short brief of what is settled in this project.', inputSchema: { type: 'object', properties: {} } },
];

/**
 * Asks once and gives back what `handle` below needs of an answer. Node's own fetch would do, but the library behind it takes 25 MB,
 * and one of these runs beside every agent for as long as it is open. So would `import http from 'node:http'`, which loads that library too.
 * A connection is kept for a few seconds, for the next question. A redirect is not followed: the token goes to the address you wrote down and nowhere else.
 */
const agents = {};
function post(url, { method, headers, body, signal }) {
  const kind = url.startsWith('https:') ? 'node:https' : 'node:http', web = createRequire(import.meta.url)(kind);
  agents[kind] ??= new web.Agent({ keepAlive: true, timeout: 4000 });
  return new Promise((ok, no) => {
    const why = (e) => (signal?.aborted ? signal.reason : e);
    const req = web.request(url, { method, headers: { ...headers, 'content-length': Buffer.byteLength(body) }, agent: agents[kind], signal, autoSelectFamily: true }, (res) => {
      const parts = [], whole = new Promise((yes, broke) => {
        res.on('data', (d) => parts.push(d));
        res.on('end', () => (res.complete ? yes(Buffer.concat(parts).toString('utf8')) : broke(new Error('cut off'))));
        res.on('error', (e) => broke(why(e)));
      });
      whole.catch(() => {}); // somebody may never ask for the text
      ok({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, headers: { get: (n) => res.headers[n] ?? null }, text: () => whole });
    });
    req.on('error', (e) => no(why(e)));
    req.end(body);
  });
}

/** `hook`: asked by a hook of the agent's program, which does not always say which task it is. `news`: the agent talks to the owner, so it can pass something on. A helper does not. */
export function createConnector({ env: given = process.env, folder = process.cwd(), write = (s) => process.stdout.write(s), log = (s) => process.stderr.write(`${s}\n`), fetchImpl = post, waitMs = WAIT_MS, hook = false, news = !hook } = {}) {
  const cfg = loadConfig(given);
  // The name T3 Code gives this computer, if the one line knew it: then a folder without a repository is one project for both.
  const env = cfg.machine && !given.TENSORBANK_MACHINE ? { ...given, TENSORBANK_MACHINE: cfg.machine } : given;
  const project = chooseProject(folder, env), last = offlineWords(cfg.file, hex(`${cfg.address}\u0000${cfg.token}`).slice(0, 24));
  // A task id that is too long is left out, never cut: a cut one could name another task.
  const thread = env.T3CODE_THREAD_ID && String(env.T3CODE_THREAD_ID).length <= 200 ? String(env.T3CODE_THREAD_ID) : null;
  // T3 Code started it and it does not say which task it is. It may be one that is to know nothing (a model in a test, the Stranger), so without the Square nobody can say what it may be told.
  const unsure = !thread && (hook || !!given.TENSORBANK_MACHINE || !!env.T3CODE_THREAD_ID);
  let downUntil = 0;
  let downWhy = '';
  let blind = false; // told nothing, on purpose
  log(`TensorBank: project ${project.key} (${project.why}).${cfg.problem ? ` ${cfg.problem}` : ''}`);

  const send = (msg) => write(`${JSON.stringify(msg)}\n`);
  const note = (key) => `This connector uses the TensorBank project "${key || project.key}" (${key && key !== project.key ? 'T3 Code says so' : project.why}).`;

  /** What to say when TensorBank cannot answer: for a tool, a plain error the agent can read; otherwise a local answer. */
  function offline(msg, why, away = false) {
    if (msg.id === undefined || msg.id === null) return;
    const ok = (result) => send({ jsonrpc: '2.0', id: msg.id, result }), kept = last.find(thread, project.key), was = unsure ? null : kept, told = away && was?.text;
    blind ||= kept?.text === '';
    // One that was told nothing online is told nothing now, not even that there is a memory. One that nobody knows is told only that it cannot be reached.
    const says = blind ? '' : told ? `${was.text}\n\n${note(was.project)}\n\n${why} So this is what stood on ${new Date(was.at).toISOString().slice(0, 10)}, and nothing can be looked up now.` : `${why} Memory tools will say so when called.${unsure || (thread && !was) ? '' : ` ${note(was?.project)}`}`;
    switch (msg.method) {
      case 'initialize': {
        return ok({ protocolVersion: [PROTOCOL, '2025-03-26', '2024-11-05'].includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : PROTOCOL, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'tensorbank', version: '0.2.0' }, instructions: says });
      }
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({ tools: blind ? [] : TOOLS });
      case 'tools/call':
        if (blind) return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'There is no tool of that name.' } });
        return ok({ content: [{ type: 'text', text: `${why} Carry on without memory, and do not treat this as an answer.` }], isError: true });
      default:
        return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: why } });
    }
  }

  async function handle(msg) {
    if (cfg.problem) return offline(msg, cfg.problem);
    if (Date.now() < downUntil) return offline(msg, downWhy, true);
    const headers = {
      'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${cfg.token}`,
      // A header carries plain ASCII only, and a key or a machine name can hold any letters, so every value is percent-encoded.
      'mcp-protocol-version': PROTOCOL, 'x-tensorbank-encoding': 'uri', 'x-tensorbank-connector': SELF, 'x-tensorbank-project': encodeURIComponent(project.key),
      ...(news ? { 'x-tensorbank-hears': 'news' } : {}),
      ...(thread ? { 'x-t3-thread-id': encodeURIComponent(thread), 'x-tensorbank-machine': encodeURIComponent(machineName(env)) } : {}),
    };
    let res;
    try {
      res = await fetchImpl(`${cfg.address}/mcp`, { method: 'POST', headers, body: JSON.stringify(msg), signal: AbortSignal.timeout(Math.min(waitMs, WAIT_MS)) });
    } catch (e) {
      const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
      downWhy = `TensorBank is not reachable at ${new URL(cfg.address).host} right now (${timedOut ? 'it did not answer in time' : 'no connection; is Tailscale on?'}).`;
      downUntil = Date.now() + DOWN_MS;
      log(downWhy);
      return offline(msg, downWhy, true);
    }
    if (res.status === 202) return;
    let text = '';
    try {
      text = await res.text();
    } catch {
      return offline(msg, 'TensorBank stopped answering partway through.');
    }
    if (res.ok && /text\/event-stream/i.test(res.headers.get('content-type') ?? '')) {
      for (const line of text.split(/\r?\n/)) if (line.startsWith('data:')) write(`${line.slice(5).trim()}\n`);
      return;
    }
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON: a proxy page or similar. Handled below.
    }
    if (res.ok && body && typeof body === 'object' && body.jsonrpc === '2.0') {
      if (msg.method === 'initialize' && body.result) {
        // The Square says which project it was, since the task that asks can belong to another one than the folder. An older Square does not say it, and then nothing is kept.
        const said = body.result.instructions, { forgot = null, project: at, news: more } = body.result._meta ?? {};
        delete body.result._meta;
        // Told nothing on purpose (a stranger's visit, a model in a test): then not even that there is a memory here.
        blind = said === '';
        if (blind) last.silent(thread, at, forgot);
        else if (said && at) last.told(thread, at, said, forgot);
        // What the owner should hear today comes after what is kept, and is not kept.
        body.result.instructions = blind ? '' : `${`${said ?? ''} ${note(at)}`.trim()}${typeof more === 'string' && more ? `\n\n${more}` : ''}`;
      }
      return send(body);
    }
    if (body?.jsonrpc === '2.0' && body.error) return send(body);
    const why = res.status === 401 ? 'TensorBank refused the token. Make a new one in TensorSquare under Connections, and put it in the connector file.'
      : res.status === 403 && body?.error ? `TensorBank said: ${String(body.error).slice(0, 200)}`
      : `TensorBank answered with an error (${res.status}).${body?.error ? ` ${String(body.error).slice(0, 200)}` : ''}`;
    // A machine that answers for a Square that is off (tailscale serve does): the same as no answer.
    offline(msg, why, res.status >= 502 && res.status <= 504);
    // The key was taken back, or may not be used here any more: nothing that came with it stays.
    if (res.status === 401 || res.status === 403) last.drop();
  }

  return { project, handle, config: { address: cfg.address, problem: cfg.problem } };
}

/** Asked by a hook of the agent's program when a session or a helper starts, for the two cases in which the first words of a server do not reach the model by themselves: the helpers of Claude Code (SubagentStart), and Codex (SessionStart and SubagentStart). A helper that only looks around needs no rules. */
async function helper() {
  let input = {};
  try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { /* no word about the folder: this one */ }
  if (/^(?:Explore|explorer|Plan|web-fetch|statusline-setup)$/.test(input?.agent_type ?? '')) return;
  // Behind --helper: the connector file and the machine's name, as T3 Code would hand them over.
  const [, file, machine] = process.argv.slice(2), env = { ...process.env, ...(file ? { TENSORBANK_CONFIG: file } : {}), ...(machine ? { TENSORBANK_MACHINE: machine } : {}) };
  const out = [], c = createConnector({ env, folder: typeof input?.cwd === 'string' ? input.cwd : process.cwd(), write: (s) => out.push(s), log: () => {}, waitMs: 4000, hook: true, news: input?.hook_event_name === 'SessionStart' });
  await c.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL } });
  const said = out.length ? JSON.parse(out[0]).result?.instructions ?? '' : '';
  if (/^- (?:Rule|Decision|Promise)|^For the owner, from TensorSquare:/m.test(said)) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: input?.hook_event_name === 'SessionStart' ? 'SessionStart' : 'SubagentStart', additionalContext: said } }));
}

// ---------- what is put into the settings of other programs ----------
// Used by the one line (src/oneline.ts), by the press in the Square (src/claudehelpers.ts) and by --remove. What is put there is written down, so that exactly that goes again and what was there before stays.

/** The tools that only look something up, as Claude Code names them. The one that changes something (square_do) is never among them. */
export const READS = ['memory_search', 'memory_get', 'memory_brief', 'square_how', 'square_look'].map((x) => `mcp__tensorbank__${x}`);
/** Permissions that go further than those five. Somebody put them there before, so they stay, and are said. */
const broader = (allow) => allow.filter((x) => x === 'mcp__*' || x === 'mcp__tensorbank' || (/^mcp__tensorbank__/.test(x) && !READS.includes(x)));
const ABOUT = 'What TensorBank added on this computer. It takes out these again, and nothing else.';
/** The hooks of ours that start the connector from the place in `mark`. */
const hookFrom = (h, mark) => { const s = JSON.stringify(h); return /tensorbank\.mjs.*--helper/.test(s) && s.includes(mark); };
/**
 * Brings one settings file (JSON) to what `who` wants there, or takes all of that out again (`want` null).
 * A permission is a word among others, so those that were not there before are written down beside the file, for each `who`. A hook says by itself whose it is.
 * Gives back the permissions that go further. Throws when the file cannot be read; it then stays as it is.
 */
export function settings(file, who, mark, want) {
  const before = `${file}.before-tensorbank`, note = join(dirname(file), 'tensorbank-added.json'), had = existsSync(file) ? readFileSync(file, 'utf8') : null, was = had?.trim() ? JSON.parse(had) : {}, now = structuredClone(was);
  if (!was || typeof was !== 'object' || Array.isArray(was)) throw new Error('This is not a settings file.');
  const added = quiet(() => JSON.parse(readFileSync(note, 'utf8')).added) ?? {}, others = Object.entries(added).flatMap(([w, l]) => (w === who ? [] : l)), wanted = want?.allow ?? [];
  /** One list inside one part. A part that this empties goes with it. */
  const put = (part, name, from, to) => {
    if (JSON.stringify(from) === JSON.stringify(to)) return;
    now[part] = { ...now[part], [name]: to };
    if (!to.length) delete now[part][name];
    if (!Object.keys(now[part]).length) delete now[part];
  };
  const list = was.permissions?.allow ?? [], mine = (added[who] ?? []).filter((x) => list.includes(x));
  const left = list.filter((x) => !mine.includes(x) || wanted.includes(x) || others.includes(x)), allow = [...left, ...wanted.filter((x) => !left.includes(x))];
  put('permissions', 'allow', list, allow);
  for (const event of ['SessionStart', 'SubagentStart']) {
    const l = was.hooks?.[event] ?? [], hook = want?.hooks?.[event], rest = l.filter((h) => !hookFrom(h, mark));
    // One is enough, also when somebody else put it there. The same one stays where it is.
    put('hooks', event, l, hook && l.some((h) => JSON.stringify(h) === JSON.stringify(hook)) ? l : hook && !rest.some((h) => hookFrom(h, '')) ? [...rest, hook] : rest);
  }
  if (JSON.stringify(now) !== JSON.stringify(was)) {
    if (want && had !== null && !existsSync(before)) copyFileSync(file, before);
    mkdirSync(dirname(file), { recursive: true });
    // It was not there before, and nothing is left in it.
    if (!Object.keys(now).length && !existsSync(before)) rmSync(file, { force: true });
    else writeFileSync(file, `${JSON.stringify(now, null, 2)}\n`, { mode: 0o600 });
  }
  const own = { ...added, [who]: wanted.filter((x) => !left.includes(x) || mine.includes(x) || others.includes(x)) };
  if (!own[who].length) delete own[who];
  if (Object.keys(own).length) JSON.stringify(own) !== JSON.stringify(added) && writeFileSync(note, `${JSON.stringify({ about: ABOUT, added: own }, null, 2)}\n`, { mode: 0o600 });
  else rmSync(note, { force: true });
  // The copy of how it was has done its work once it is like that again.
  if (!want) quiet(() => JSON.stringify(JSON.parse(readFileSync(before, 'utf8'))) === JSON.stringify(now) && rmSync(before));
  return broader(allow);
}
/** What Claude Code may do with TensorBank without asking, beyond looking something up. */
export const allowedMore = (file) => quiet(() => broader(JSON.parse(readFileSync(file, 'utf8')).permissions?.allow ?? [])) ?? [];

const claudeSettings = () => join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'settings.json'), codexHooks = () => join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'hooks.json');
const slashed = (p) => p.replace(/\\+/g, '/');
/** The programs the one line tells, each with its own order of words. Gemini CLI can trust a server only as a whole, with what changes the Square, so it is not told to. OpenCode has no command that takes one out. */
export async function programs(file) {
  const { spawnSync } = await import('node:child_process'), win = process.platform === 'win32', user = ['--scope', 'user'], add = ['mcp', 'add', 'tensorbank'], remove = ['mcp', 'remove', 'tensorbank'];
  // On Windows they are command files, which only a shell can start. Nothing but these fixed words and a path of this user goes through it.
  const go = (cmd, args) => spawnSync(cmd, win ? args.map((a) => (/[ &()^]/.test(a) ? `"${a}"` : a)) : args, { encoding: 'utf8', shell: win, timeout: 60_000 });
  const shown = (cmd) => { const r = go(cmd, ['mcp', 'get', 'tensorbank']); return r.status === 0 ? r.stdout : ''; };
  // These two have no command that shows one server.
  const stands = (files) => files.map((f) => quiet(() => /"tensorbank"\s*:\s*\{[^}]*/.exec(readFileSync(f, 'utf8'))?.[0]) ?? '').join('');
  const gemini = [join(homedir(), '.gemini', 'settings.json')], opencode = ['opencode.json', 'opencode.jsonc', 'config.json'].map((f) => join(homedir(), '.config', 'opencode', f));
  return [
    { cmd: 'claude', name: 'Claude Code', add: [...add, ...user, '--', 'node', file], remove: [...remove, ...user], has: () => shown('claude') },
    { cmd: 'codex', name: 'Codex', add: [...add, '--', 'node', file], remove, has: () => shown('codex') },
    { cmd: 'gemini', name: 'Gemini CLI', add: ['mcp', 'add', ...user, 'tensorbank', 'node', file], remove: ['mcp', 'remove', ...user, 'tensorbank'], has: () => stands(gemini) },
    { cmd: 'opencode', name: 'OpenCode', add: [...add, '--', 'node', file], remove: null, files: opencode, has: () => stands(opencode) },
  ].map((p) => ({ ...p, go: (args) => go(p.cmd, args), there: () => { const r = go(p.cmd, ['--version']); return !r.error && r.status === 0; } }));
}
/** Takes out what the one line did here, by what it wrote down, then itself and its key:  node ~/.tensorbank/tensorbank.mjs --remove  */
export async function removeHere(dir = join(homedir(), '.tensorbank'), log = console.log) {
  if (!['connector.json', 'added.json'].some((f) => existsSync(join(dir, f)))) return log(`\nThere is no connector of yours in ${dir}.\n`), true;
  const file = join(dir, 'tensorbank.mjs'), note = join(dir, 'added.json'), did = quiet(() => JSON.parse(readFileSync(note, 'utf8')).programs) ?? [], others = [], say = (ok, s) => log(`  ${ok ? 'ok  ' : '--  '}${s}`);
  const starts = (s) => slashed(s ?? '').toLowerCase().includes(slashed(file).toLowerCase()), byHand = (p) => (p.remove ? `${p.cmd} ${p.remove.join(' ')}` : `take “tensorbank” out of ${p.files.find((f) => existsSync(f)) ?? p.files[0]}`);
  for (const p of await programs(file)) {
    if (!p.there()) { if (did.includes(p.cmd)) say(false, `${p.name} does not answer here. If it still has “tensorbank”: ${byHand(p)}`); continue; }
    if (!starts(p.has())) continue;
    if (!did.includes(p.cmd)) { others.push([p.name, byHand(p)]); continue; }
    if (p.remove) p.go(p.remove);
    else for (const f of p.files) quiet(() => { const s = JSON.parse(readFileSync(f, 'utf8')); if (!starts(JSON.stringify(s.mcp?.tensorbank))) return; delete s.mcp.tensorbank; if (!Object.keys(s.mcp).length) delete s.mcp; writeFileSync(f, `${JSON.stringify(s, null, 2)}\n`); });
    const gone = !starts(p.has());
    say(gone, gone ? `${p.name} does not have it any more` : `${p.name} still has it. By hand: ${byHand(p)}`);
  }
  for (const [f, name] of [[claudeSettings(), 'Claude Code'], [codexHooks(), 'Codex']]) {
    if (!existsSync(f)) continue;
    try {
      const more = settings(f, 'line', slashed(file), null);
      say(true, `${name}: what was added to ${f} is out again`);
      if (more.length) say(false, `${more.join(', ')} stands there from before, so it stays`);
    } catch { if (quiet(() => readFileSync(f, 'utf8'))?.includes('tensorbank')) say(false, `${f} could not be read, so it stays as it is. Look there for tensorbank.mjs`); }
  }
  for (const d of [join(homedir(), 'Library', 'Application Support'), process.env.APPDATA, join(homedir(), '.config')]) if (d && starts(quiet(() => readFileSync(join(d, 'Claude', 'claude_desktop_config.json'), 'utf8')))) others.push(['The Claude desktop app', `delete the entry “tensorbank” in ${join(d, 'Claude', 'claude_desktop_config.json')}`]);
  if (others.length) {
    for (const [name, how] of others) say(false, `${name} starts this connector too, and the line did not put it there. To take it out: ${how}`);
    log(`\nThe connector and its key stay in ${dir} until then. After that, run this again.\n`);
    return false;
  }
  dropOffline(join(dir, 'connector.json'));
  for (const f of [join(dir, 'connector.json'), note, file]) rmSync(f, { force: true });
  const left = quiet(() => readdirSync(dir)) ?? [];
  if (!left.length) quiet(() => rmdirSync(dir));
  say(true, left.length ? `the connector and its key are gone. In ${dir} stays what is not from it: ${left.slice(0, 5).join(', ')}` : 'the connector and its key are gone');
  log('\nIn TensorSquare, press Remove beside this computer: Settings, Agents and bots.\n');
  return true;
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--helper') return helper();
  if (args[0] === '--remove') { console.log('\nTaking TensorBank out on this computer'); process.noDeprecation = true; return void (await removeHere(dirname(realpathSync(process.argv[1])))); }
  if (args[0] === '--check') {
    const out = [];
    const c = createConnector({ write: (s) => out.push(s), log: () => {} });
    await c.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_brief', arguments: {} } });
    const r = out.length ? JSON.parse(out[0]) : null;
    process.stdout.write(`Project: ${c.project.key} (${c.project.why})\n`);
    process.stdout.write(r?.result?.isError ? `Not working: ${r.result.content[0].text}\n` : `Working. TensorBank says:\n${r?.result?.content?.[0]?.text ?? JSON.stringify(r)}\n`);
    return;
  }
  const c = createConnector();
  if (args.length) process.stderr.write('TensorBank: command line arguments are ignored. The address and token come from the connector file or the environment.\n');
  let buf = '';
  let pending = 0;
  let ended = false;
  const done = () => ended && pending === 0 && process.exit(0);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'That is not valid JSON.' } })}\n`);
        continue;
      }
      pending++;
      c.handle(msg).catch(() => {}).finally(() => (pending--, done()));
    }
  });
  process.stdin.on('end', () => ((ended = true), done()));
}

// Started by its real name or through a link to it: Node knows a module by its real place, whatever it was called by.
const called = () => { try { return pathToFileURL(realpathSync(process.argv[1])).href; } catch { return null; } };
if (process.argv[1] && import.meta.url === called()) main();
