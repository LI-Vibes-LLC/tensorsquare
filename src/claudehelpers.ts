// Two things in the settings file of Claude Code, put there with the memory and taken out with it. Everything else in the file stays as it is, and a file that cannot be read as JSON is left alone.
// 1. Claude Code does not tell the helpers it starts what a server said first. It has a hook for that moment.
// 2. Where a task asks before it does something, each look into the memory would stop it until a person says yes (seen with T3 Code 0.1.17). The tools that only read may run. The one that changes something (square_do) is never among them.
// How a file is changed, and what was put there written down, stands in the connector: the one line does the same on other computers.
import fs from 'node:fs';
import path from 'node:path';
// @ts-ignore: plain JavaScript, on purpose
import * as tb from '../connector/tensorbank.mjs';

export const READS: string[] = tb.READS;
/** Our hooks start the connector with a key file of that name. `mark`: only those of one Square, or of one machine. */
const ANY = 't3-memory-';
function tell(dir: string | null, file: string, mark: string, want: object | null): boolean {
  if (!dir || !fs.existsSync(dir)) return false;
  mark = mark.replace(/\\/g, '/');
  try {
    const at = path.join(dir, file), hooks: unknown[] = want || !fs.existsSync(at) ? [] : JSON.parse(fs.readFileSync(at, 'utf8')).hooks?.SubagentStart ?? [];
    // Another machine of T3 Code still uses them: then only the hook goes, and looking things up stays allowed.
    const still = hooks.map((h) => JSON.stringify(h)).some((h) => h.includes(ANY) && !h.includes(mark));
    tb.settings(at, 'square', mark, still ? { allow: READS } : want);
    return true;
  } catch { return false; }
}
/** `command` null takes both out. False when there is no Claude Code here, or nothing could be done. */
export const tellClaude = (dir: string | null, command: string | null, mark = ANY): boolean => tell(dir, 'settings.json', mark, command ? { allow: READS, hooks: { SubagentStart: { hooks: [{ type: 'command', command, timeout: 10 }] } } } : null);
/** Codex shows its model one line of what a server says first. Its hooks can hand over all of it, for a session and for a helper. Codex runs a hook only after its owner has looked at it and trusted it (/hooks), so this only puts them there. */
export const tellCodex = (dir: string | null, command: string | null, mark = ANY): boolean => {
  const hook = command && { hooks: [{ type: 'command', command, timeout: 10, statusMessage: 'Reading what you settled' }] };
  return tell(dir, 'hooks.json', mark, hook ? { hooks: { SessionStart: hook, SubagentStart: hook } } : null);
};
/** Permissions that somebody gave Claude Code before, and that go further than looking something up. They stay, so the owner is told. */
export const allowedMore = (dir: string | null): string[] => (dir ? tb.allowedMore(path.join(dir, 'settings.json')) : []);
/** Codex does not start with one server set up in two ways, as a program and by an address (seen with 0.180.0). True when its own settings have a tensorbank with an address, an older one for example. */
export function codexHasAnother(dir: string | null): boolean {
  try {
    const part = dir && fs.readFileSync(path.join(dir, 'config.toml'), 'utf8').split(/^(?=\s*\[)/m).find((x) => /^\s*\[mcp_servers\."?tensorbank"?\]/.test(x));
    return !!part && /^\s*url\s*=/m.test(part);
  } catch { return false; }
}
/** One key file of the connector, with what the connector kept beside it for a time without a connection. */
export function dropKey(file: string): void {
  tb.dropOffline(file);
  fs.rmSync(file, { force: true });
}
/**
 * What this Square put outside its own folder on this machine, found by what lies on the disk: its hooks and permissions, the key files its connector was started with, and what the connector kept. Needs neither the app nor the database.
 * Gives back what could not be cleaned, in words.
 */
export function leaveSettings(dataDir: string, claude: string | null, codex: string | null): string[] {
  const keys = path.join(dataDir, 'keys'), mark = path.join(keys, ANY), left: string[] = [];
  for (const [f, tellIt] of [[claude && path.join(claude, 'settings.json'), tellClaude], [codex && path.join(codex, 'hooks.json'), tellCodex]] as const) if (f && fs.existsSync(f) && !tellIt(path.dirname(f), null, mark) && fs.readFileSync(f, 'utf8').includes('tensorbank')) left.push(`${f} could not be read, so it stays as it is. Look there for tensorbank.mjs.`);
  for (const f of fs.existsSync(keys) ? fs.readdirSync(keys) : []) {
    const m = /^(t3-memory-[\w-]{1,80}?)(?:-offline|\.json)$/.exec(f);
    if (m) dropKey(path.join(keys, `${m[1]}.json`));
  }
  return left;
}
