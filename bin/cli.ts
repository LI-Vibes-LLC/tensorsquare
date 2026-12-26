// The parts of bin/tensorsquare that need Node: talking to the running app over its control socket, and backups.
// Usage: node bin/cli.ts <pair|setup|backup|backups|latest|verify|restore|restore-cut|running|stop|health|updates|update-run|update-said|update-drop|quiet|agent|bring-over|can-read|versions|ways|back-run|step-back|all-steps|rehearse|address> [args]
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { controlSocket, dataFolderProblem, keyPath, listBackups, pinBackup, restoreBackup, restoreJournal, runBackup, verifyBackup } from '../src/backup.ts';
import { http } from '../src/core/http.ts';
import { UserError } from '../src/core/util.ts';
import { web } from '../src/core/web.ts';
import { goBack, inPlace, install, kept, Shelf, Updates } from '../src/updates.ts';
import type { Door, SetupState } from '../src/setup.ts';
import { PORTS, tailnet, whatIs } from '../src/t3look.ts';
import { PARTS, type Done, type Part, type Plan, USUAL } from '../src/bringover.ts';

const home = process.env.TS_HOME || path.join(process.env.HOME || '', '.tensorsquare');
const dataDir = process.env.TS_DATA || path.join(home, 'data');
const port = Number(process.env.TS_PORT || 7777);
const version = String(JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8')).version);

/** Exit codes the shell side reads: 0 done, 1 failed, 3 the app is not running. */
class NotRunning extends Error {}

function ask(method: string, url: string, body?: object): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: controlSocket(dataDir), method, path: url, timeout: 15 * 60_000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        let j: any;
        try {
          j = JSON.parse(body);
        } catch {
          return reject(new Error('The app sent an answer this command does not understand.'));
        }
        if ((res.statusCode ?? 500) >= 400) return reject(new UserError(j.error ?? 'The app refused.'));
        resolve(j);
      });
    });
    req.on('error', (e: NodeJS.ErrnoException) => reject(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? new NotRunning() : e));
    req.on('timeout', () => req.destroy(new Error('The app did not answer in time.')));
    req.end(body && JSON.stringify(body));
  });
}

/** What a way in is called, before its link. Of an address that nobody here can check, nobody says that it is private. */
const WAY: Record<Door['where'], string> = { 'own devices': 'On your own devices:', 'not checked': 'At the address you set (nobody here can check who reaches it):', 'this machine': 'On this machine:' };
const when = (t: number) => new Date(t).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
const size = (b: number) => (b > 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b > 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.ceil(b / 1e3)} KB`);

/** The steps a release knows, by its folder. */
const stepsOf = async (folder: string): Promise<Set<string>> => new Set(((await import(pathToFileURL(path.join(path.resolve(folder), 'src', 'main.ts')).href)).migrations as [string, string][]).map((m) => m[0]));
/** What every version since alpha.3 says about a folder of data: can it be read by that release? Asked of its own code. */
const readable = (folder: string, dir: string) => new Promise<boolean>((ok) => execFile(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(folder, 'bin', 'cli.ts'), 'can-read', folder], { env: { ...process.env, TS_HOME: home, TS_DATA: dir }, timeout: 120_000 }, (e) => ok(!e)));

async function backupOnce(): Promise<{ file: string; at: number; bytes: number }> {
  try {
    return await ask('POST', '/backup');
  } catch (e) {
    if (!(e instanceof NotRunning)) throw e;
  }
  // Not running: nothing else writes, so this process may read the database itself.
  const file = path.join(dataDir, 'square.db');
  if (!fs.existsSync(file)) throw new UserError(`There is no data to back up yet (${file} does not exist).`);
  const raw = new DatabaseSync(file);
  try {
    return await runBackup({ raw }, dataDir, keyPath(dataDir));
  } finally {
    raw.close();
  }
}

async function main(cmd: string, args: string[]): Promise<number> {
  // Whatever reads or writes the data checks the data folder by the installer's rules first (TensorSquare runs on Linux).
  if (['backup', 'verify', 'restore'].includes(cmd) && process.platform !== 'win32') {
    const place = dataFolderProblem(dataDir, home);
    if (place) throw new UserError(`The data folder ${dataDir} cannot be used: ${place}. Set TS_DATA in ${path.join(home, 'config.env')} to a folder of its own.`);
  }
  switch (cmd) {
    case 'pair': {
      const r = await ask('POST', '/pair');
      if (args.includes('--code-only')) console.log(r.code);
      else {
        console.log(`Pairing code: ${r.code}`);
        console.log(`It works once, until ${new Date(r.expiresAt).toLocaleTimeString('en-GB', { timeStyle: 'short' })} (10 minutes).`);
        // The part after # never leaves the browser, so the code is in no log on the way.
        for (const d of r.doors as Door[]) console.log(`${WAY[d.where].padEnd(20)} ${d.base}/#pair=${r.code}`);
      }
      return 0;
    }
    case 'setup': {
      // What is done and the one next step. For a person, and with --json for an agent that walks one through it.
      const [what = '', which = ''] = args.filter((a) => !a.startsWith('--')), asJson = args.includes('--json');
      if (!['', 'plan', 'link', 'skip', 'again'].includes(what)) throw new UserError('Write it like this: tensorsquare setup [plan | link | skip <step>,<step> | again] [--json]');
      if (what === 'link') {
        const r = (await ask('POST', '/setup/link')) as { expiresAt: number; links: { where: Door['where']; url: string }[]; note: string | null };
        if (asJson) console.log(JSON.stringify(r, null, 2));
        else {
          console.log(`Open one of these once, yourself: it lets in whoever opens it first. It signs that browser in, and goes on to T3 Code. It works until ${new Date(r.expiresAt).toLocaleTimeString('en-GB', { timeStyle: 'short' })} (10 minutes).`);
          for (const l of r.links) console.log(`  ${WAY[l.where].padEnd(20)}  ${l.url}`);
          if (r.note) console.log(`\n${r.note}`);
        }
        return 0;
      }
      const s = (await ask('POST', what === 'skip' ? `/setup/skip?step=${encodeURIComponent(which)}` : what === 'again' ? '/setup/again' : '/setup').catch((e) => {
        // What should be written down is not written down by anybody while nothing runs.
        if (!(e instanceof NotRunning) || what === 'skip' || what === 'again') throw e;
        return { version, address: `http://127.0.0.1:${port}`, steps: [{ step: 'runs', title: 'Start it', done: false, skipped: false, say: 'TensorSquare is installed and not running.', run: { command: 'tensorsquare start --background', sudo: false }, why: 'Everything else builds on this. If it does not start: tensorsquare doctor' }], next: 'runs', left: 1, plan: 'TensorSquare is installed and does not run, so nobody can say what is left. Start it first: tensorsquare start --background' };
      })) as SetupState;
      if (asJson) return console.log(JSON.stringify(s, null, 2)), 0;
      if (what === 'plan') return console.log(!s.plan ? 'Nothing is left to do.' : s.steps[0]?.done ? `What is left on this machine, in one plan. Nothing has been changed for it yet.\n\n${s.plan}` : s.plan), 0;
      console.log(`TensorSquare ${s.version} at ${s.address}\n`);
      for (const x of s.steps) console.log(`  ${x.done ? 'done ' : x.skipped ? 'left ' : x.step === s.next ? 'next ' : '     '} ${x.title}${x.done ? `. ${x.say}` : x.skipped ? ' (not needed)' : ''}`);
      const n = s.steps.find((x) => x.step === s.next);
      if (!n) return console.log('\nNothing is left to do.'), 0;
      console.log(`\nNext: ${n.title}\n  ${n.say}`);
      if (n.ask) console.log(`  ${n.ask}`);
      if (n.run) console.log(`\n  ${n.run.command}${n.run.sudo ? '     (needs admin rights)' : ''}${n.run.waits ? '\n  It may print a link and wait until you have opened it.' : ''}`);
      if (n.open) console.log(`\n  Open: ${n.open}`);
      console.log(`\n  ${n.why}\n\nLook again afterwards: tensorsquare setup${['runs', 'browser'].includes(n.step) ? '' : `      Not needed: tensorsquare setup skip ${n.step}`}`);
      return 0;
    }
    case 'backup': {
      let r;
      try {
        r = await backupOnce();
      } catch (e) {
        // A file removed in the moment between the two copies: one more try sees a settled folder.
        if (!(e instanceof UserError) || !/Try again in a minute/.test(e.message)) throw e;
        await new Promise((ok) => setTimeout(ok, 5000));
        r = await backupOnce();
      }
      // --pin: a change of version needs this very one until it is over. --path: says which file it is, and nothing else.
      if (args.includes('--pin')) pinBackup(dataDir, r.file);
      if (args.includes('--path')) console.log(r.file);
      else if (!args.includes('--quiet')) console.log(`Backed up and checked: ${r.file} (${size(r.bytes)}).`);
      return 0;
    }
    case 'backups': {
      const all = listBackups(dataDir);
      if (!all.length) console.log('No backups yet. Make one with: tensorsquare backup');
      for (const b of all) console.log(`${when(b.at)}   ${size(b.bytes).padStart(8)}   ${b.file}`);
      return 0;
    }
    case 'latest': {
      const b = listBackups(dataDir)[0];
      if (b) console.log(`${b.file}\t${b.at}`);
      return b ? 0 : 1;
    }
    case 'verify': {
      const r = await verifyBackup(args[0] ?? '', process.env.TS_BACKUP_KEY || keyPath(dataDir), dataDir);
      console.log(`Opens with your key and is whole: the database and ${r.files - 1} files, made ${when(r.at)}.`);
      return 0;
    }
    case 'restore': {
      const file = args[0];
      if (!file) throw new UserError('Say which backup to restore.');
      const r = await restoreBackup(path.resolve(file), dataDir, process.env.TS_BACKUP_KEY || keyPath(dataDir));
      if (r.resumed) console.log(`A restore of ${r.restoredFrom} had been cut off. It is finished now.`);
      console.log(`Restored the backup made ${when(r.madeAt)} (${r.files} files).`);
      for (const f of r.foreign) console.log(`${f} belongs to another TensorSquare, not to the one this backup came from, so nothing on it was used. It is kept in ${path.join(dataDir, 'before-restore')}.`);
      if (r.clean) {
        if (r.foreign.length) console.log('With a list of another TensorSquare in the way, the history of this backup cannot be trusted. So:');
        else console.log(`No whole history of this backup was found: no complete erased.list of its installation in ${dataDir} or in ${path.dirname(path.resolve(file))}, made since its last recovery, and no database of it. So:`);
        console.log('  - Things you made TensorSquare forget after this backup was made may be back. Forget them again.');
        console.log('  - Every connected app and bot is disconnected, and every browser and phone signed out. Pair again with: tensorsquare pair');
        console.log('Next time, copy erased.list with the backup: the backups folder holds a current copy beside them.');
      } else if (r.doors) console.log(`${r.doors} tokens or browsers you had shut out since then stay shut out.`);
      if (r.erasedAgain) console.log(`${r.erasedAgain} things you had erased since then were erased again.`);
      if (r.helpersCarried) console.log(`${r.helpersCarried} helper runs from the last two days were kept, so today's limit still counts them.`);
      if (r.switchedOff.length) console.log(`These were on in the backup and are now off: ${r.switchedOff.join(', ')}. Switch them on again in the app, if you want them.`);
      if (r.previous) console.log(`What was there before is kept in ${r.previous} until the next restore.`);
      return 0;
    }
    case 'running': {
      try {
        await ask('GET', '/status');
        return 0;
      } catch (e) {
        if (e instanceof NotRunning) return 3;
        throw e;
      }
    }
    case 'ready': {
      // ready <version or -> <port>: this data folder's copy answers on its socket, is that version, serves this data
      // folder and that port, and the port answers /healthz. Anything less is not ready (an old copy still running, say).
      const want = args[0] || '-', p = Number(args[1] || port);
      let s: any;
      try {
        s = await ask('GET', '/status');
      } catch {
        return 1;
      }
      if (want !== '-' && s.version !== want) return 1;
      if (s.data !== undefined && s.data !== fs.realpathSync(dataDir)) return 1;
      if (s.port !== undefined && s.port !== p) return 1;
      try {
        const r = await web(`http://127.0.0.1:${p}/healthz`, { signal: AbortSignal.timeout(3000) });
        return r.ok && (await r.text()).trim() === 'ok' ? 0 : 1;
      } catch {
        return 1;
      }
    }
    case 'restore-cut': {
      // A restore that was cut off: the app must not start on half-swapped data. Prints the backup it was restoring.
      try {
        const j = JSON.parse(fs.readFileSync(restoreJournal(dataDir), 'utf8'));
        console.log(String(j?.from ?? ''));
        return 0;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 1;
        console.log('');
        return 0;
      }
    }
    case 'leave': {
      // Asked by the uninstaller, whether the app runs or not: nothing of it stays in the settings of another program here, and what could not be reached is named.
      // --all: the data goes too, and with it the connector that the one line put here for this Square.
      const { leaveAll } = await import('../src/leaving.ts');
      for (const x of await leaveAll({ dataDir, home, port, origin: process.env.TS_PUBLIC_ORIGIN || null, all: args.includes('--all'), ask: () => ask('POST', '/leave').catch((e) => { if (e instanceof NotRunning) return null; throw e; }) })) console.log(x);
      return 0;
    }
    case 'stop': {
      // Works for a copy started by hand in another window too. Done only when nothing answers on this data folder's socket.
      await ask('POST', '/stop');
      for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 200));
        try {
          await ask('GET', '/status');
        } catch (e) {
          if (e instanceof NotRunning) return 0;
        }
      }
      throw new UserError('It was asked to stop, and is still running after 20 seconds.');
    }
    case 'health': {
      const p = Number(args[0] || port);
      try {
        const r = await web(`http://127.0.0.1:${p}/healthz`, { signal: AbortSignal.timeout(3000) });
        return r.ok && (await r.text()).trim() === 'ok' ? 0 : 1;
      } catch {
        return 1;
      }
    }
    case 'updates': {
      // Looks for a new version. What there is to say goes to the screen (stderr), the version alone to stdout. 4: nothing new.
      const u = new Updates(version, home, { how: () => 'tell', changed: () => undefined, url: process.env.TS_UPDATE_URL });
      if (!args.includes('--known')) await u.look();
      const v = u.view();
      if (v.trouble && !args.includes('--known')) console.error(v.trouble);
      if (!v.ready) {
        if (!args.includes('--known')) console.error(`This is version ${version}. Nothing newer is ready.`);
        return 4;
      }
      if (!args.includes('--known')) {
        console.error(`Version ${v.ready.version} is ready (this is ${version}). What is new:`);
        for (const n of v.ready.notes) console.error(`  - ${n}`);
        if (v.ready.failed) console.error(`Something went wrong with it on ${when(v.ready.tried!)}: ${v.ready.why}`);
      }
      console.log(v.ready.version);
      return 0;
    }
    case 'update-run': {
      // Installs one version. With --wanted: the one asked for in the app, by the owner or by the night. TS_LOCK_FD: the open file of the one lock for changes of version, which bin/tensorsquare holds.
      const want = args[0] === '--wanted' ? new Shelf(home).wanted() : { to: args[0], by: undefined, back: undefined, seen: undefined }, lock = Number(process.env.TS_LOCK_FD || NaN);
      if (!want?.to) throw new UserError('Nobody asked for a new version.');
      if (want.back) return main('back-run', [want.to, want.seen ?? '']);
      const s = await install({ home, version, to: want.to, by: want.by, lock: Number.isInteger(lock) ? lock : undefined, log: (x) => console.log(x) });
      if (s.later) {
        console.log('An agent began to work just now, so nothing was changed. It is asked again in a quieter moment of the night.');
        return 0;
      }
      if (s.step === 'done') {
        console.log(`TensorSquare is now version ${want.to}.`);
        return 0;
      }
      // Said only when it was looked at: what stands there, and whether it answers.
      const here = inPlace(home), runs = await ask('GET', '/status').then((x) => String(x.version), () => null);
      throw new UserError(`Version ${want.to} is not installed. ${s.why} ${!here ? 'Nobody can say which version is in place now. See: tensorsquare doctor' : `Version ${here} is in place${runs === here ? ' and answers.' : runs ? `, and version ${runs} answers. See: tensorsquare doctor` : ', and nothing answers. See: tensorsquare doctor'}`}`);
    }
    case 'agent': {
      // For an agent with a shell here: how something is done, what the Square shows, and doing it. The same three as its tools have, and the same rights.
      const [tool, ...rest] = args, flag = (n: string) => { const i = rest.indexOf(`--${n}`); return i < 0 ? undefined : rest.splice(i, 2)[1] ?? ''; };
      if (!['how', 'look', 'do'].includes(tool ?? '')) throw new UserError('Write it like this:\n  tensorsquare agent how "How do I start a task?"\n  tensorsquare agent look make\n  tensorsquare agent do settings/set --with \'{"patch":{"mode":"dark"}}\'\n  tensorsquare agent do --ticket act_...\nWith --with - the fields are read from what is piped in.');
      // The fields may stand right after the name too: `do bank/settle '{...}'`, or - for what comes in.
      const plain = tool !== 'how' && /^\s*(\{|-$)/.test(rest[1] ?? '') ? rest.splice(1, 1)[0] : undefined, said = flag('with') ?? plain, path = flag('path'), from = flag('from'), ticket = flag('ticket');
      let fields: unknown;
      if (said !== undefined) try { fields = JSON.parse(said === '-' ? fs.readFileSync(0, 'utf8') : said); } catch { throw new UserError('The fields have to be JSON, such as \'{"id":"..."}\'.'); }
      const first = rest.join(' ').trim(), sent = tool === 'how' ? { question: first } : tool === 'look' ? { ...(first ? { what: first } : {}), ...(fields === undefined ? {} : { with: fields }), ...(path === undefined ? {} : { path }), ...(from === undefined ? {} : { from: Number(from) }) } : { ...(first ? { action: first } : {}), ...(fields === undefined ? {} : { with: fields }), ...(ticket === undefined ? {} : { ticket }) };
      // T3 Code says in which task it runs. With that the Square can read the owner's yes there by itself.
      console.log((await ask('POST', '/agent', { tool, args: sent, thread: process.env.T3CODE_THREAD_ID ?? '' })).text);
      return 0;
    }
    case 'bring-over': {
      // From an earlier TensorBank. Without --go it only says what is there and where it would go.
      const file = args.find((a) => !a.startsWith('--') && !['--take', '--project'].includes(args[args.indexOf(a) - 1] ?? '')), say: Record<string, string> = {};
      args.forEach((a, i) => {
        if (a !== '--project') return;
        const [old, to] = String(args[i + 1] ?? '').split(/=(.*)/s);
        if (!old || !to) throw new UserError('Write it like this: --project "Old name=New name"');
        say[old] = to;
      });
      if (args.includes('--undo')) {
        const r = await ask('POST', '/bring-over/undo');
        console.log(`Taken back: ${r.removed} things${r.projects ? `, and ${r.projects} projects that held nothing else` : ''}${r.voice ? ', and how you sound' : ''}.`);
        return 0;
      }
      if (!file) throw new UserError('Say where the copy of the old database is: tensorsquare bring-over <file>');
      const take = args.includes('--take') ? String(args[args.indexOf('--take') + 1] ?? '') : '', q = `file=${encodeURIComponent(path.resolve(file))}&projects=${encodeURIComponent(JSON.stringify(say))}&take=${encodeURIComponent(take)}`;
      const name: Record<Part, string> = { notes: 'Notes, documents and research', summaries: 'Summaries of conversations and projects', decisions: 'Lists of what was decided and promised', conversations: 'Conversations, as question and last answer', voice: 'How you sound, for drafts' };
      if (!args.includes('--go')) {
        const p = (await ask('POST', `/bring-over/look?${q}`)) as Plan, day = (t: number | null) => (t === null ? '?' : new Date(t).toLocaleDateString('en-GB', { dateStyle: 'medium' }));
        console.log(`In that TensorBank, from ${day(p.from)} to ${day(p.to)}:\n`);
        for (const x of p.parts) console.log(`  ${x.part.padEnd(14)}${String(x.n).padStart(6)}  ${name[x.part].padEnd(44)}${size(x.letters).padStart(9)}${USUAL.includes(x.part) ? '' : '   not unless you ask for it'}`);
        console.log('\nWhere it goes:');
        for (const x of p.projects) console.log(`  ${String(x.n).padStart(6)}  ${x.old ?? 'Without a project'}  ->  ${x.name}${x.isNew ? ' (new)' : ''}`);
        if (p.left.length) console.log(`\nStays there: ${p.left.map(([k, n]) => `${n} ${k}`).join(', ')}.`);
        console.log(`\nNothing was changed. To bring it over: tensorsquare bring-over ${file} --go\n  --take ${USUAL.join(',')}    the parts you want (these are the usual ones; there are ${PARTS.join(', ')})\n  --project "Old name=New name"    another place for one project, as often as you like`);
        return 0;
      }
      const b = await backupOnce();
      console.log(`Backed up first: ${b.file}`);
      const r = (await ask('POST', `/bring-over/go?${q}`)) as Done;
      console.log(`Brought over: ${r.added} new${r.changed ? `, ${r.changed} that had changed` : ''}${r.here ? `, ${r.here} were here already` : ''}.`);
      if (r.refused) console.log(`${r.refused} were not taken: you had them forgotten here, or saving is paused for their project.`);
      if (r.secrets) console.log(`${r.secrets} things that looked like passwords or keys were taken out on the way.`);
      if (r.voice) console.log(r.voice === 'taken' ? 'How you sound is in Settings now.' : 'You wrote down here how you sound, so that stays.');
      console.log('Nothing of it is settled. It says who wrote it and when. To take all of it back: tensorsquare bring-over --undo');
      return 0;
    }
    case 'can-read': {
      // Whether another release (its folder) knows everything in this data. 0 yes, 4 no.
      const { migrations } = await import(pathToFileURL(path.join(path.resolve(args[0] ?? ''), 'src', 'main.ts')).href);
      const file = path.join(dataDir, 'square.db');
      if (!fs.existsSync(file)) return 0;
      const raw = new DatabaseSync(file, { readOnly: true }), known = new Set((migrations as [string, string][]).map((m) => m[0]));
      try {
        return (raw.prepare('SELECT id FROM migrations').all() as { id: string }[]).every((r) => known.has(r.id)) ? 0 : 4;
      } finally {
        raw.close();
      }
    }
    case 'update-said': {
      // update-said <version to stay on> <version> <why> [--back]: something went wrong with a version, or the owner went back from it. No night installs it again.
      // --back: it was the way back to an older one that went wrong. The version to stay on was not left after all.
      const shelf = new Shelf(home), [from, to, why, back] = args as [string, string, string, string?];
      if (back) shelf.leave(from, null);
      else shelf.leave(to, why);
      shelf.note({ step: 'failed', from, to, at: Date.now(), why, ...(back ? { back: true } : {}) });
      return 0;
    }
    case 'versions': {
      const all = kept(home);
      if (!all.length) console.log(`This is version ${version}. It runs from its source folder, so no others are kept.`);
      for (const v of all) {
        console.log(`${v.version}${v.now ? ', in use' : ''}${v.at ? ` since ${when(v.at)}` : ''}${v.why ? `. ${v.why}` : v.now ? '' : `. Go back to it with: tensorsquare go-back ${v.version}`}`);
        for (const n of v.notes) console.log(`  - ${n}`);
      }
      return 0;
    }
    case 'ways': {
      // ways [version or release] [--json]: what going back to it would mean. Without a name: the last older one that was in use. For the terminal the words go to stderr, and the version and the name of that list to stdout. 4: there is none, or it cannot be.
      // --seen <name>: is it still that list? 0 yes, 5 no. Asked by the installer.
      const json = args.includes('--json'), at = args.indexOf('--seen'), seen = at < 0 ? null : args.splice(at, 2)[1] ?? '', name = args.find((a) => !a.startsWith('--')), all = kept(home), k = name ? all.find((x) => !x.now && (x.release === name || x.version === name)) : all.find((x) => x.can);
      if (!k?.can) {
        if (name === version) console.error(`Version ${version} is the one in use.`);
        else console.error(k?.why ? `${k.version}: ${k.why}` : name ? `Version ${name} is not kept here. See which ones are: tensorsquare versions` : 'No earlier version is kept here, so there is nothing to go back to.');
        return 4;
      }
      const [{ migrations }, { wayBack }] = await Promise.all([import('../src/main.ts'), import('../src/ways.ts')]), theirs = await stepsOf(path.join(home, 'releases', k.release)), file = path.join(dataDir, 'square.db');
      let w = { from: version, to: k.version, can: true, why: null as string | null, stays: 'There is no data yet.', goes: [] as string[], seen: '-' };
      if (fs.existsSync(file)) {
        const raw = new DatabaseSync(file, { readOnly: true });
        try { w = wayBack(raw, migrations, theirs, version, k.version); } finally { raw.close(); }
      }
      if (json) {
        console.log(JSON.stringify(w));
        return 0;
      }
      if (seen !== null) return w.can && w.seen === seen ? 0 : 5;
      if (!w.can) {
        console.error(`Version ${w.to} cannot take over. ${w.why} Nothing was changed.`);
        return 4;
      }
      console.error(`Back from version ${w.from} to version ${w.to}.`);
      if (w.goes.length) console.error(`Version ${w.to} has no place for this. What goes is still in the backup that is made first:\n${w.goes.map((g) => `  - ${g}`).join('\n')}`);
      console.error(w.stays);
      console.log(`${w.to} ${w.seen}`);
      return 0;
    }
    case 'back-run': {
      // back-run <version> <the name of the list of what goes that was read>
      const lock = Number(process.env.TS_LOCK_FD || NaN), to = args[0] ?? '', s = await goBack({ home, version, to, seen: args[1], lock: Number.isInteger(lock) ? lock : undefined, log: (x) => console.log(x) });
      if (s.step === 'done') {
        console.log(`TensorSquare is version ${to} again.`);
        return 0;
      }
      // 5: somebody has to read it once more. The words are the installer's, and stand above already.
      if (s.again) return 5;
      throw new UserError(`It did not go back. ${s.why}`);
    }
    case 'step-back': {
      // step-back <folder of a release>: undoes what that one does not know. Asked by the installer, with TensorSquare stopped and a backup made.
      const file = path.join(dataDir, 'square.db');
      if (!fs.existsSync(file)) return 0;
      const [{ migrations }, { stepBack }] = await Promise.all([import('../src/main.ts'), import('../src/ways.ts')]);
      for (const f of stepBack(file, migrations, await stepsOf(args[0] ?? ''))) if (/^[\w.-]+$/.test(f)) fs.rmSync(path.join(dataDir, 'files', f), { force: true });
      return 0;
    }
    case 'all-steps': {
      // Is the data as this version keeps it? 0 yes, 4 no: some step was undone, or not taken yet.
      const file = path.join(dataDir, 'square.db');
      if (!fs.existsSync(file)) return 0;
      const { migrations } = await import('../src/main.ts'), raw = new DatabaseSync(file, { readOnly: true });
      try {
        const there = new Set((raw.prepare('SELECT id FROM migrations').all() as { id: string }[]).map((r) => r.id));
        return migrations.every(([id]) => there.has(id)) ? 0 : 4;
      } finally {
        raw.close();
      }
    }
    case 'rehearse': {
      // rehearse <folder of the other release> [--back]: tries the change on a copy of the data while the app goes on. 0: it works, or there is nothing to try. 3: no room for a copy.
      const [{ failed, NoRoom, rehearse }, { clearAbandoned }] = await Promise.all([import('../src/ways.ts'), import('../src/backup.ts')]), folder = path.resolve(args[0] ?? '');
      try {
        clearAbandoned(dataDir);
      } catch { /* a restore is under way, and the installer says so */ }
      try {
        const { migrations } = await import('../src/main.ts'), r = await rehearse({ dataDir, ours: migrations, theirs: await stepsOf(folder), back: args.includes('--back'), reads: (dir) => readable(folder, dir) });
        console.log(r.tried ? `Tried on a copy of your data first: it works, there and back (${(r.ms / 1000).toFixed(1)} s).` : 'Both versions keep your data in the same way.');
        return 0;
      } catch (e) {
        if (!(e instanceof NoRoom)) throw failed(e);
        console.log(`${e.message} Going on without it: the backup is made in any case, and the version in use comes back if the other one does not start.`);
        return 3;
      }
    }
    case 'update-drop': {
      new Shelf(home).drop();
      return 0;
    }
    case 'quiet': {
      // Asked by the installer just before it stops the app for an update nobody pressed for. 1: somebody works, or it is not the time.
      try {
        return (await ask('GET', '/quiet')).quiet ? 0 : 1;
      } catch (e) {
        if (e instanceof NotRunning) return 0;
        throw e;
      }
    }
    case 'address': {
      // address <port>: what Tailscale on this machine says about it, one thing a line, for the installer. name: this machine there. mine: the https port that leads to that port of ours, and is: what that address is (src/t3look.ts). free: one that nobody uses, and that is the one the app was told before if it can be.
      const own = Number(args[0]), n = await tailnet(), here = n.serves.filter((x) => x.to === own && (!n.name || new URL(x.at).hostname === n.name)), at = (here.find((x) => !x.open) ?? here[0])?.at, told = process.env.TS_PUBLIC_ORIGIN, was = told && URL.canParse(told) && new URL(told).hostname === n.name ? [new URL(told).port || '443'] : [], free = n.read ? [...was, ...PORTS].find((p) => !n.taken.includes(p)) : null;
      if (n.name && /^[a-z0-9.-]+$/i.test(n.name)) console.log(`name=${n.name}`);
      if (at) console.log(`mine=${new URL(at).port || 443}\nis=${whatIs(at, own, n)}`);
      if (free) console.log(`free=${free}`);
      if (!n.read) console.log('unread=yes');
      return 0;
    }
    default:
      throw new UserError(`Unknown command: ${cmd}`);
  }
}

main(process.argv[2] ?? '', process.argv.slice(3)).then(
  (code) => process.exit(code),
  (e) => {
    if (e instanceof NotRunning) {
      console.error('TensorSquare is not running. Start it with: tensorsquare start --background');
      process.exit(3);
    }
    console.error(e instanceof UserError ? e.message : `Something went wrong: ${(e as Error).message}`);
    process.exit(1);
  },
);
