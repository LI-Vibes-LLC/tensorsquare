import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { shop } from './square-parts.ts';

// Stand-ins for the four programs, which keep their servers where the real ones do. How the real ones behave is in real-programs.sh.
const FAKE = `import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const [, , who, ...a] = process.argv, at = path.join(os.homedir(), { claude: '.claude.json', codex: '.codex/config.toml', gemini: '.gemini/settings.json', opencode: '.config/opencode/opencode.json' }[who]);
if (a[0] === '--version') { console.log('1'); process.exit(); }
const had = fs.existsSync(at) ? fs.readFileSync(at, 'utf8') : '', put = (s) => { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, s); }, file = a.at(-1);
if (a[1] === 'get') { if (!had.includes('tensorbank')) process.exit(1); console.log(had); }
if (a[1] === 'remove' && had.includes('tensorbank')) put(who === 'codex' ? had.split('[mcp_servers.tensorbank]')[0] : '{}');
if (a[1] === 'add') put(who === 'codex' ? had + '[mcp_servers.tensorbank]\\ncommand = "node"\\nargs = [' + JSON.stringify(file) + ']\\n' : JSON.stringify({ [who === 'opencode' ? 'mcp' : 'servers']: { tensorbank: { command: ['node', file] } } }));
`;
const OLD: Record<string, [string, string]> = { claude: ['.claude.json', '{"mcpServers":{"tensorbank":{"type":"http","url":"https://old.example/mcp"}}}'], codex: ['.codex/config.toml', '[mcp_servers.tensorbank]\nurl = "https://old.example/mcp"\n'], gemini: ['.gemini/settings.json', '{"mcpServers":{"tensorbank":{"httpUrl":"https://old.example/mcp"}}}'], opencode: ['.config/opencode/opencode.json', '{"mcp":{"tensorbank":{"type":"remote","url":"https://old.example/mcp"}}}'] };

/** A computer with the four programs, and the line as it is pasted there. */
async function desk(t: any) {
  const square = await shop(t, { demo: false }) as any, { post, base } = square, home = fs.mkdtempSync(path.join(os.tmpdir(), 'line-')), bin = path.join(home, 'bin'), win = process.platform === 'win32';
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'fake.mjs'), FAKE);
  for (const w of Object.keys(OLD)) fs.writeFileSync(path.join(bin, win ? `${w}.cmd` : w), win ? `@"${process.execPath}" "${path.join(bin, 'fake.mjs')}" ${w} %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'fake.mjs')}" ${w} "$@"\n`, { mode: 0o755 });
  const { CODEX_HOME: _a, CLAUDE_CONFIG_DIR: _b, T3CODE_HOME: _c, PATH: _d, Path: _e, ...rest } = process.env, env = { ...rest, HOME: home, USERPROFILE: home, PATH: [bin, path.dirname(process.execPath), '/bin'].join(path.delimiter) }, read = (f: string) => { try { return fs.readFileSync(path.join(home, f), 'utf8'); } catch { return ''; } };
  const run = (args: string[], stdin = '') => new Promise<string>((done) => { const c = spawn(process.execPath, args, { env, cwd: home }); let out = ''; for (const s of [c.stdout, c.stderr]) s.on('data', (d) => (out += d)); c.on('close', () => done(out)); c.stdin.end(stdin); });
  const line = async (allow = true) => {
    const { unix } = await post('connections/line', { name: 'Desk', allow }), script = (await (await fetch(/curl -fsS (\S+) \|/.exec(unix)![1]!)).text()).replaceAll('https://square.example', base);
    return run(['--input-type=module', '-'], script);
  };
  return { ...square, home, read, line, run, env };
}
test('The one line, run as it is: all four get it, twice in a row too, and an older server of that name stays', async (t) => {
  const { p, get, base, t3, home, read, line } = await desk(t);
  for (const [f, s] of Object.values(OLD)) fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true }), fs.writeFileSync(path.join(home, f), s);
  const first = await line();
  assert.equal(first.match(/has another server called tensorbank/g)?.length, 4, first);
  for (const [f, s] of Object.values(OLD)) assert.equal(read(f), s);
  assert.equal(read('.codex/hooks.json') + read('.claude/settings.json'), '');
  for (const [f] of Object.values(OLD)) fs.rmSync(path.join(home, f));
  // Run as somebody whose T3 Code this is not: the agents in it do not have it, and nothing there changes.
  p.db.run('UPDATE machines SET label = ?', os.hostname());
  const lined = async () => (await get('settings')).memory[0].lined;
  assert.match(await line(), /runs under another user/);
  assert.equal(await lined(), false);
  p.db.run("UPDATE machines SET label = 'Another name'");
  fs.mkdirSync(path.join(home, '.t3', 'userdata'), { recursive: true });
  fs.writeFileSync(path.join(home, '.t3', 'userdata', 'environment-id'), `${t3.environmentId}\n`);
  for (let n = 0; n < 2; n++) {
    const out = await line();
    assert.equal(out.match(/ {2}ok {2}(?:Claude Code|Codex|Gemini CLI|OpenCode) has it/g)?.length, 4, out);
    assert.match(out, /TensorBank answers from here/);
    for (const [f] of Object.values(OLD)) assert.equal(read(f).match(/tensorbank\.mjs/g)?.length, 1, f);
    assert.equal(read('.claude/settings.json').match(/--helper/g)?.length, 1);
    assert.equal(read('.codex/hooks.json').match(/--helper/g)?.length, 2);
    assert.match(read('.codex/config.toml'), /env_vars = \["T3CODE_THREAD_ID"\]/);
  }
  assert.equal(JSON.parse(read('.tensorbank/connector.json')).machine, t3.environmentId);
  assert.equal(await lined(), true);
});
/** Every file of that home, with what is in it. */
const tree = (d: string, at = ''): Record<string, string> => Object.assign({}, ...fs.readdirSync(path.join(d, at), { withFileTypes: true }).filter((e) => e.name !== 'bin').map((e) => (e.isDirectory() ? tree(d, path.join(at, e.name)) : { [path.join(at, e.name).replaceAll('\\', '/')]: fs.readFileSync(path.join(d, at, e.name), 'utf8') })));
const put = (home: string, f: string, v: unknown) => { fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true }); fs.writeFileSync(path.join(home, f), `${JSON.stringify(v, null, 2)}\n`); };

test('--remove takes out what the line added, in all four and in both settings files, and leaves what was there before', async (t) => {
  const { home, line, read, run } = await desk(t), out = () => run([path.join(home, '.tensorbank', 'tensorbank.mjs'), '--remove']);
  const claude = { model: 'opus', permissions: { allow: ['mcp__tensorbank__memory_get', 'Bash(ls)', 'mcp__tensorbank'], deny: ['Read(.env)'] }, hooks: { SubagentStart: [{ hooks: [{ type: 'command', command: 'mine' }] }] } }, codex = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'beep' }] }] } };
  put(home, '.claude/settings.json', claude);
  put(home, '.codex/hooks.json', codex);
  const before = tree(home), said = await line();
  assert.match(said, /mcp__tensorbank stood in that file before, so it stays/, said);
  assert.match(said, /tensorbank\.mjs" --remove/);
  const allow = JSON.parse(read('.claude/settings.json')).permissions.allow;
  assert.deepEqual([allow.includes('mcp__tensorbank'), allow.filter((x: string) => x === 'mcp__tensorbank__memory_get').length, allow.length], [true, 1, 7]);
  assert.deepEqual(JSON.parse(read('.tensorbank/added.json')).programs, ['claude', 'codex', 'gemini', 'opencode']);
  // Again without the switch: what the line had allowed goes again, what the owner had allowed stays.
  await line(false);
  assert.deepEqual(JSON.parse(read('.claude/settings.json')).permissions, claude.permissions);
  assert.match(read('.claude/settings.json'), /--helper/);
  await line();
  const gone = await out();
  assert.equal(gone.match(/ {2}ok {2}(?:Claude Code|Codex|Gemini CLI|OpenCode) does not have it any more/g)?.length, 4, gone);
  assert.match(gone, /mcp__tensorbank stands there from before, so it stays/);
  assert.match(gone, /the connector and its key are gone/);
  const after = tree(home);
  assert.deepEqual([after['.claude/settings.json'], after['.codex/hooks.json']], [before['.claude/settings.json'], before['.codex/hooks.json']]);
  assert.doesNotMatch(JSON.stringify(after), /tensorbank\.mjs|tsak_/);
  assert.deepEqual(Object.keys(after).filter((f) => /tensorbank/.test(f)), []);
});
test('What somebody set up by hand is named and stays, and with it the connector it starts', async (t) => {
  const { home, line, run } = await desk(t), file = path.join(home, '.tensorbank', 'tensorbank.mjs'), out = () => run([file, '--remove']);
  await line();
  const app = path.join(...(process.platform === 'darwin' ? ['Library', 'Application Support'] : ['.config']), 'Claude', 'claude_desktop_config.json');
  put(home, app, { mcpServers: { tensorbank: { command: 'node', args: [file] } } });
  const said = await out();
  assert.match(said, /The Claude desktop app starts this connector too, and the line did not put it there/);
  assert.ok(fs.existsSync(file) && fs.existsSync(path.join(home, '.tensorbank', 'connector.json')));
  fs.rmSync(path.join(home, app));
  assert.match(await out(), /the connector and its key are gone/);
  assert.equal(fs.existsSync(path.join(home, '.tensorbank')), false);
});
