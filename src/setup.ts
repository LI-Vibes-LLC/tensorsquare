// From just installed to seen to work: what is done, and the one next step. For the first screen, for `tensorsquare setup`, and for the agent that walks the owner through it.
// It looks at what is, each time it is asked. The only thing it keeps is which steps the owner does not need.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ONLY_ME } from './bank/bank.ts';
import type { Connections } from './connections.ts';
import { keyMark } from './copy.ts';
import type { Db } from './core/db.ts';
import { oneOf } from './core/util.ts';
import { createPairingCode, listSessions } from './pairing.ts';
import type { Marks, SettingsStore } from './settings.ts';
import { after, asPlan, type Part, SAY } from './setup-plan.ts';
import type { T3Memory } from './t3memory.ts';
import { findT3, type Is, PORTS, run, type Run, served, tailnet, whatIs } from './t3look.ts';

export const STEPS = ['runs', 'stays', 'address', 'browser', 't3', 'memory', 'rules', 'key', 'nights', 'proof'] as const;
export type StepName = (typeof STEPS)[number];
/** Without these there is nothing to go on with. */
const NEEDED: readonly StepName[] = ['runs', 'browser'];
/** Behind a mark: it was left out at a time when no T3 Code was connected. */
const WITHOUT = ' without T3 Code';
/** The https ports T3 Code may get an address of its own at. */
const DOORS = ['8443', '8444', '8445', '8446'];
export interface Step {
  step: StepName; title: string; done: boolean; skipped: boolean;
  /** For the owner, one or two sentences. */
  say: string;
  /** What to ask the owner before going on. */
  ask?: string;
  /** One line for a terminal on this machine. With sudo it changes the machine and not only TensorSquare, so it needs the owner's yes. `waits`: it may print a link and then stand still until the owner has opened it, so whoever only reads the output at its end would wait for ever. */
  run?: { command: string; sudo: boolean; waits?: true };
  /** A page for the owner to open. */
  open?: string;
  why: string;
  /** What it is in the one plan, as long as it is open. `off`: nobody does anything for it, so whoever says go to the plan leaves it out. More than one thing where a step has two hands in it. */
  plan?: Part[];
}
/** `plan`: everything that is left, for one go (src/setup-plan.ts). Null: nothing is. */
export interface SetupState { version: string; address: string; steps: Step[]; next: StepName | null; left: number; plan: string | null }

/** A way in for the owner's browser. `not checked`: an address the owner set, of which nobody on this machine can say who reaches it. */
export interface Door { where: 'own devices' | 'not checked' | 'this machine'; base: string }
/** What is settled, in force, and heard by a task in one of these projects: what nobody but the owner may see is not, and neither is what holds in a project where no task runs. Null: nobody says where tasks run, so every project counts. */
export function settledFor(db: Db, places: string[] | null): { project: string; name: string; n: number }[] {
  const all = JSON.stringify(places ?? []);
  return db.all(`SELECT f.project, p.name, COUNT(*) n FROM bank_facts f JOIN bank_projects p ON p.key = f.project WHERE f.status = 'current' AND f.level = 'settled' AND f.valid_from <= ? AND f.project != ?
    AND (? OR f.project = 'everywhere' OR f.project IN (SELECT value FROM json_each(?)) OR f.project IN (SELECT b FROM bank_links WHERE a IN (SELECT value FROM json_each(?)))) GROUP BY f.project ORDER BY f.project != 'everywhere', n DESC`, Date.now(), ONLY_ME, Number(!places), all, all) as { project: string; name: string; n: number }[];
}
/** The connection over which tasks on that machine were told something settled, when it was not the one that T3 Code got from here: somebody set it up by hand. */
export const reachedBy = (db: Db, machine: string): string | null => db.get(`SELECT c.name FROM bank_facts f JOIN bank_receipts r ON r.item = f.id JOIN tasks t ON t.machine = ? AND t.thread_id = r.thread JOIN connections c ON c.id = r.connection AND c.kind = 'agent' AND c.revoked IS NULL WHERE f.level = 'settled' LIMIT 1`, machine)?.name ?? null;
/** The cards on Make that ask for the same thing: a step that is not needed is not asked for there either. */
const CARD: Partial<Record<StepName, string>> = { memory: 'trouble:memory', rules: 'trouble:rules', proof: 'trouble:proof' };
/** An account as a line in a shell takes it. One with other signs in its name goes by its number: changed, the name would be somebody else's. */
export const account = (name: string, uid: number): string => (/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name) || uid < 0 ? name : String(uid));
/** What uses the owner's plans, or changes something, without a press. */
const BY_ITSELF = ['nights', 'loop', 'leftovers', 'stranger', 'updates'] as const;

/** One open step, as it stands in the plan. The cases are those of the step itself, told by what it runs. */
interface Now { service: boolean; install: string; tailscale: 'none' | 'out' | 'on'; /** The Square was told an address. */ told: boolean; /** One leads here already, and the Square was not told. */ served: boolean; serve: string | null; /** The line that gives T3 Code an address of its own. */ door: string | null; /** T3 Code lets us look only, does not answer, can be connected, or is not here. */ t3: 'look' | 'away' | 'asleep' | 'here' | 'none'; /** No agent anywhere has the memory, or could get it by this plan. */ nobody: boolean }
function partsOf(s: Step, at: Now): Part[] {
  const line = s.run?.command ?? '', agent = (say: string, ...lines: (string | null)[]): Part[] => [{ who: 'agent', say, ...(lines.length ? { lines: lines.filter((x) => x !== null) } : {}) }], owner = (say: string): Part[] => [{ who: 'owner', say }], off = (say: string): Part[] => [{ who: 'off', say }];
  switch (s.step) {
    case 'stays': return !line ? off(SAY.noService) : s.run!.sudo ? agent(SAY.keep, line, at.service ? null : at.install) : agent('Sets up the background service, so that it stays on by itself:', line);
    case 'address': return !line ? off(at.tailscale === 'none' && !at.told ? SAY.noPhone : s.say) : line.includes('funnel') ? agent(SAY.shut, line)
      : at.tailscale === 'out' ? agent(SAY.up, line, at.serve) : line === at.install && at.served ? agent('Tells TensorSquare the private address it has already:', line) : line === at.install ? agent(SAY.open, line, at.serve) : agent(SAY.open, line);
    case 'browser': return owner(at.t3 === 'none' ? SAY.linkOnly : SAY.link);
    case 't3': return at.t3 === 'none' ? off(SAY.noT3) : at.t3 === 'asleep' ? owner(SAY.asleep) : at.t3 === 'look' ? off(s.say) : at.t3 === 'away' ? owner(`${s.say} Start it there.`) : [...(at.door ? agent(SAY.t3, at.door) : []), ...owner(SAY.link)];
    case 'memory': return at.t3 === 'look' ? owner('Give your agents the memory with one line from Settings, Add an agent. T3 Code lets TensorSquare only look, so it cannot do that itself.') : at.t3 !== 'none' ? agent(SAY.memory) : off(SAY.noMemory);
    case 'rules': return agent(SAY.rules);
    case 'key': return owner(SAY.key);
    case 'nights': return off(SAY.nights);
    case 'proof': return at.nobody ? off(SAY.noProof) : owner(SAY.proof);
    default: return agent(`${s.title}.`);
  }
}

export class Setup {
  private readonly o: {
    db: Db; marks: Marks; settings: SettingsStore; connections: Connections; version: string; demo: boolean;
    proven: () => boolean; /** The projects in which a task can run, when T3 Code says it. */ projects?: () => string[]; machines: () => Record<string, any>[]; memory: () => ReturnType<T3Memory['state']>;
    /** TensorSquare's own folder, or null for a copy that runs from its source. */
    home: string | null; publicOrigin: string | null; port: () => number; run?: Run; t3?: typeof findT3; /** T3 Code is installed for this user, whether it runs or not. */ t3here?: () => boolean;
    /** Linux runs systemd here, whether this user has services of its own or not. */
    systemd?: () => boolean;
    /** The address is another thing than it was at the last look. */
    changed?: () => void;
  };
  private seen: { is: Is | null; at: number } = { is: null, at: 0 };
  constructor(o: Setup['o']) {
    this.o = o;
  }
  private skipped(s: StepName): boolean {
    return this.o.marks.get(`setup:${s}`) !== null || (!!CARD[s] && this.o.marks.get(CARD[s]!) !== null);
  }
  /** `door`: the line that gives T3 Code an address of its own, and not the step it belongs to. One step, or several with commas between them: all of them, or none when one is not a step. */
  skip(step: unknown): void {
    const all = String(step ?? '').split(',').map((x) => oneOf(x.trim(), 'Step', [...STEPS.filter((y) => !NEEDED.includes(y)), 'door'] as const)), without = !this.o.machines().length;
    for (const s of all) for (const k of [`setup:${s}`, s === 'door' ? undefined : CARD[s]]) if (k) this.o.marks.set(k, `${Date.now()}${without ? WITHOUT : ''}`);
  }
  again(): void {
    for (const s of [...STEPS, 'door'] as const) for (const k of [`setup:${s}`, s === 'door' ? undefined : CARD[s]]) if (k) this.o.marks.drop(k);
  }
  /** T3 Code was connected. What was left out because there was none is asked for after all. */
  connected(): void {
    for (const s of ['t3', 'memory', 'proof'] as const) for (const k of [`setup:${s}`, CARD[s]]) if (k && this.o.marks.get(k)?.endsWith(WITHOUT)) this.o.marks.drop(k);
  }
  /** Where the owner opens it, and what the address it was told really is just now. */
  private async places() {
    const { publicOrigin: origin } = this.o, port = this.o.port(), net = await tailnet(this.o.run ?? run), is = origin ? whatIs(origin, port, net) : null, was = this.seen;
    this.seen = { is, at: Date.now() };
    if (was.at && was.is !== is) this.o.changed?.();
    return { here: `http://127.0.0.1:${port}`, net, is, origin, own: origin && is !== 'off' && is !== 'taken' ? origin : null, served: served(port, net) };
  }
  /** The projects in which a task can run, or null when nobody says that. A task without a project is in General. */
  rooms(): string[] | null {
    const all = this.o.projects?.() ?? [];
    return all.length ? [...all, 'general'] : null;
  }
  /** What the address was at the last look, for a page that cannot wait for one. An old look is followed by a new one. Null: there is no address, or nobody looked yet. */
  known(): Is | null {
    if (!this.o.publicOrigin || this.o.demo) return null;
    if (!/\.ts\.net(:|$)/.test(this.o.publicOrigin)) return 'unchecked'; // that takes no look
    if (Date.now() - this.seen.at > 60_000) {
      this.seen = { ...this.seen, at: Date.now() };
      void this.places().catch(() => undefined);
    }
    return this.seen.is;
  }
  /** The ways in, the best one first. One that is open to the whole internet is not offered: whoever has the link first is in. */
  async doors(): Promise<Door[]> {
    return this.ways(await this.places());
  }
  private ways(at: Awaited<ReturnType<Setup['places']>>): Door[] {
    return [...(at.is === 'private' ? [{ where: 'own devices' as const, base: at.origin! }] : at.is === 'unchecked' ? [{ where: 'not checked' as const, base: at.origin! }] : []), { where: 'this machine', base: at.here }];
  }
  /** One link: it signs a browser in and goes on to T3 Code. A new one ends the one before. */
  async link(): Promise<{ expiresAt: number; links: { where: Door['where']; url: string }[]; note: string | null }> {
    const at = await this.places(), { code, expiresAt } = createPairingCode(this.o.db), links = this.ways(at).map((d) => ({ where: d.where, url: `${d.base}/#pair=${code}&t3=1` }));
    if (at.is === 'private') return { expiresAt, links, note: null };
    // T3 Code sits on the same machine, mostly. From another computer its page has to come through the same way.
    const near = (await (this.o.t3 ?? findT3)()).here, port = near && new URL(near).port, line = `ssh -L ${this.o.port()}:127.0.0.1:${this.o.port()}${port ? ` -L ${port}:127.0.0.1:${port}` : ''} ${os.userInfo().username}@<this machine>`;
    const why = at.is === 'public' ? `Everybody on the internet can reach your Square at ${at.origin}, because Tailscale Funnel is on for it, so no link is made for that address. This one opens only on the machine it runs on` : at.is === 'unchecked' ? `Nobody on this machine can check who reaches ${at.origin}. The link lets in whoever opens it first, so use it yourself, now. The other one opens only on the machine it runs on` : 'Your Square has no private address yet, so this link opens only on the machine it runs on';
    return { expiresAt, links, note: `${why}. From another computer, open a way there first and leave it open: ${line}. Then the same link works there and signs that browser in.${port ? ' It does not go on to T3 Code by itself that way: press Connect on the first screen.' : ''}` };
  }

  async state(): Promise<SetupState> {
    const o = this.o, ask = o.run ?? run;
    if (o.demo) return { version: o.version, address: `http://127.0.0.1:${o.port()}`, steps: [], next: null, left: 0, plan: null };
    const me = os.userInfo(), user = account(me.username, me.uid), mine = o.machines().filter((m) => !m.via), known = mine.length > 0;
    const systemd = o.systemd ?? (() => fs.existsSync('/run/systemd/system'));
    const [at, active, linger, near] = await Promise.all([this.places(), o.home ? ask('systemctl', ['--user', 'is-active', 'tensorsquare.service']) : null, o.home ? ask('loginctl', ['show-user', user, '-p', 'Linger', '--value']) : null, known ? null : (o.t3 ?? findT3)()]);
    const url = at.own ?? at.here, steps: Step[] = [], put = (step: StepName, [todo, did]: [string, string], done: boolean, x: Omit<Step, 'step' | 'title' | 'done' | 'skipped'>) => steps.push({ step, title: done ? did : todo, done, skipped: !done && this.skipped(step), ...x });

    const service = /^(active|activating|reloading)$/.test(active?.out ?? '');
    put('runs', ['Start it', 'It runs'], true, { say: `TensorSquare ${o.version} is installed and answers.`, why: 'Everything else builds on this.' });
    if (o.home) {
      const setUp = `bash ${o.home}/app/install.sh`;
      if (service) put('stays', ['Keep it on', 'It stays on'], linger?.out === 'yes', linger?.out === 'yes' ? { say: 'It keeps running when you log out, and starts by itself with the machine.', why: 'Your agents and your phone need it there.' }
        : { say: 'It stops when you log out of this machine. One line with admin rights keeps it on.', ask: 'May it keep running after you log out? That is one line with sudo, once.', run: { command: `sudo loginctl enable-linger ${user}`, sudo: true }, why: 'Linux ends a user’s programs when that user logs out, unless this is on.' });
      else if (systemd()) put('stays', ['Keep it on', 'It stays on'], false, linger?.out === 'yes'
        ? { say: 'Your user can have background services now, and the installer sets one up. Your Square is away for a few seconds.', run: { command: `tensorsquare stop; ${setUp}`, sudo: false }, why: 'Until then it runs only as long as somebody keeps it running, without a daily backup.' }
        : { say: 'Your user has no background services on this machine yet, so it runs only as long as somebody keeps it running.', ask: 'May your user have services that stay on? That is one line with sudo, once.', run: { command: `sudo loginctl enable-linger ${user}`, sudo: true }, why: 'Linux gives a user services with its first real sign-in, or for good with this line. Look here again afterwards.' });
      else put('stays', ['Keep it on', 'It stays on'], false, { say: 'This machine has no background service for your user, so it runs only as long as somebody keeps it running.', ask: 'Is that all right, or do you want it on a Linux machine with systemd?', why: 'Without it there is no daily backup and no update by itself either. “tensorsquare start --background” starts it by hand.' });
      // The app answers only to the address it was told, and the installer is the one that tells it. It takes a port that nobody uses.
      const again = { command: setUp, sudo: false }, full = PORTS.every((p) => at.net.taken.includes(p)), port = o.publicOrigin ? new URL(o.publicOrigin).port || '443' : '', place = (done: boolean, x: Parameters<typeof put>[3], did = 'It opens on your phone and laptop') => put('address', ['Open it on your phone and laptop', did], done, x);
      const none = { say: SAY.full, ask: 'Which of them may go? Or do you not need to open it from other devices?', why: '“tailscale serve status” lists what each of them serves. When one is free, look here again.' };
      if (at.is === 'private') place(true, { say: `Your own devices reach it at ${at.origin}. Nobody outside your Tailscale network does.`, why: 'The address belongs to your Tailscale network. Tailscale said just now that it leads here, and that it is not open to the internet.' });
      else if (at.is === 'public') place(false, { say: `Everybody on the internet can reach the sign-in page of your Square at ${at.origin}: Tailscale Funnel is on for it.`, ask: 'Shall it be for your own devices only? That is one line with sudo.', run: { command: `sudo tailscale funnel --https=${port} off`, sudo: true }, why: 'Nobody gets in without a code from this machine, but a private address is what this is made for. If the address is gone after that, the next line brings it back as a private one.' });
      else if (at.is === 'unchecked' && (at.net.state === 'none' || !at.net.read) && /\.ts\.net(:|$)/.test(at.origin!)) place(false, { say: `Your Square was told the address ${at.origin}, and Tailscale ${at.net.state === 'none' ? 'was not found on this machine' : 'does not say what it serves here'}. So nobody here can check whether that address leads here, or who reaches it.`, ask: 'Does it open there on your phone? Then this step is not needed.', ...(at.net.state === 'none' ? { open: 'https://tailscale.com/download' } : {}), why: 'Tailscale is what leads your other devices to this machine.' });
      else if (at.is === 'unchecked') place(true, { say: `It has the address ${at.origin}, which you set yourself. Nobody on this machine can check whether it leads here, or who reaches it.${at.net.name && /\.ts\.net(:|$)/.test(at.origin!) ? ` In Tailscale this machine is called ${at.net.name}.` : ''}`, why: 'Whoever reaches that address sees the sign-in page, and gets in only with a code from this machine. Who that is depends on what you put in front of it.' }, 'It has an address of your own');
      else if (at.net.state === 'none') place(false, { say: 'Only this machine can open it now. With Tailscale, a private network for your own devices, your phone and laptop can too.', ask: 'Do you want to open it from your phone or from another computer?', open: 'https://tailscale.com/download', why: 'Install Tailscale here and on that device, with the same account. Then look here again.' });
      else if (at.net.state === 'out') place(false, { say: 'Tailscale is on this machine, but it is switched off or not signed in.', ask: 'May Tailscale be switched on here? It shows you a page to sign in, if it needs that.', run: { command: 'sudo tailscale up', sudo: true, waits: true }, why: 'Your phone and laptop reach this machine through it. If it prints a link, it waits until you have signed in there.' });
      // Its port leads to somebody else. That one stays as it is.
      else if (at.is === 'taken' && !at.served.length && !full) place(false, { say: `${at.origin} leads to another program now, and that one stays as it is. Your Square gets another address, and is away for a few seconds.`, run: again, why: 'The installer finds a port that nobody uses and writes the new address down. Then look here again for the line that opens it.' });
      else if ((!at.origin || at.is === 'taken') && !at.served.length && full) place(false, none);
      // The installer cannot find out more than this, so running it again would lead nowhere.
      else if (!at.net.read && !at.served.length) place(false, { say: SAY.silent, ask: 'Look with “tailscale serve status”. Or do you not need to open it from other devices?', why: 'Without that, a line that takes an address could take it away from something else. When it answers again, look here once more.' });
      else if (!at.origin || at.served.length) place(false, { say: 'Tailscale is here, and your Square has to be told its address. It is away for a few seconds.', run: again, why: 'The installer finds the address and writes it down. Everything else stays as it is.' });
      else place(false, { say: `One line with admin rights opens it for your own devices, at ${at.origin}. Nobody outside your Tailscale network can reach it.`, ask: 'May I run that one line with sudo?', run: { command: `sudo tailscale serve --bg --https=${port} ${at.here}`, sudo: true, waits: true }, why: 'It changes Tailscale and not TensorSquare. If it prints a link, open that once: it switches https on for your network, and the line waits until then.' });
    }
    const browsers = listSessions(o.db).length;
    put('browser', ['Sign your browser in', 'Your browser is signed in'], browsers > 0, browsers ? { say: `${browsers === 1 ? 'One browser is' : `${browsers} browsers are`} signed in.`, why: 'Only a browser you let in can open your Square.' }
      : { say: 'Open one link. It signs that browser in, and goes on to T3 Code by itself.', run: { command: 'tensorsquare setup link', sudo: false }, why: 'The link works once, for ten minutes. Nobody else should get it.' });

    const on = mine.filter((m) => m.signedIn && m.status === 'ok'), out = mine.find((m) => !m.signedIn), only = on.length > 0 && on.every((m) => m.canAct === false), first = browsers ? { open: `${url}/#t3=1` } : { run: { command: 'tensorsquare setup link', sudo: false } };
    const shut = o.marks.get('setup:door') !== null;
    const free = DOORS.find((p) => !at.net.taken.includes(p) && !(at.origin && new URL(at.origin).port === p)); // nor the one that is meant for the Square
    put('t3', ['Connect T3 Code', 'T3 Code is connected'], on.length > 0 && !only, on.length && !only ? { say: `Connected to ${on.map((m) => m.label).join(' and ')}.`, why: 'It runs your agents, and the Square shows them.' }
      : only ? { say: 'T3 Code lets the Square look, and nothing more. So you cannot answer an agent or start a task from it.', ask: 'Do you want to connect again and choose the level your own tasks use?', ...first, why: 'Looking alone is fine too. Then this step is not needed.' }
      : known && !out ? { say: `T3 Code on ${mine[0]!.label} does not answer now.`, ask: 'Is it running there? Start it and look again, or leave this out for now.', why: 'It connects again by itself as soon as T3 Code runs.' }
      : out ? { say: `T3 Code on ${out.label} wants you to sign in again.`, ...first, why: 'T3 Code ends a sign-in after 30 days.' }
      : near?.here && at.own && !near.private && !shut && at.net.state === 'on' && at.net.read ? { say: 'T3 Code runs on this machine, and no other device can open it at a private address yet.', ask: 'Do you open T3 Code from another computer or phone? Then one line with sudo gives it an address of its own.', ...(free ? { run: { command: `sudo tailscale serve --bg --https=${free} ${near.here}`, sudo: true, waits: true as const } } : {}), why: 'You approve the connection in T3 Code itself, so your browser has to be able to open it. If you already open it at an address of its own, type that one into the first screen of the Square.' }
      : near?.here ? { say: 'T3 Code was found on this machine. It asks you once what TensorSquare may do: choose the level your own tasks use.', ...first, why: `With Full access it can also give your agents the memory in one press. You can take it back in T3 Code.${at.own ? '' : ` Whoever comes here through ssh -L presses Connect on the first screen instead, and needs -L ${new URL(near.here).port}:127.0.0.1:${new URL(near.here).port} in that line as well.`}` }
      : { say: 'No T3 Code was found on this machine.', ask: 'At which address do you open T3 Code? Type it into the first screen of the Square.', ...(browsers ? { open: `${url}/#make` } : first), why: 'It may run on another machine of yours. TensorSquare works without it too, for agents in a terminal.' });

    // Each machine and each connection by itself: that some other app has the memory says nothing about the tasks in T3 Code.
    const memory = o.memory().map((m) => ({ ...m, other: m.on ? null : reachedBy(o.db, m.machine) })), off = memory.find((m) => !m.on && !m.other), used = o.connections.list().filter((c) => !c.revoked && c.kind === 'agent' && !c.name.startsWith('T3 Code on ') && (c.lastUsed ?? 0) > Date.now() - 14 * 86_400_000), names = (l: string[]) => l.length < 2 ? l.join('') : `${l.slice(0, -1).join(', ')} and ${l.at(-1)}`, has = memory.length ? !off : used.length > 0;
    const others = used.length ? names(used.slice(0, 3).map((c) => `“${c.name}”${c.projects === 'all' ? '' : ` (for ${c.projects.length === 1 ? 'one project' : `${c.projects.length} projects`} only)`}`)) : '';
    put('memory', ['Give your agents the memory', 'Your agents have the memory'], has, has ? { say: memory.length ? `Agents you start from now on in ${names(memory.map((m) => `${m.label}${m.other ? ` (over “${m.other}”)` : ''}`))} are told what you settled, and can look the rest up.` : `${others} ${used.length === 1 ? 'uses' : 'use'} it: ${used.length === 1 ? 'it is' : 'they are'} told what you settled, and can look the rest up.`, why: 'TensorBank is the memory they share.' }
      : off ? { say: `One step gives every agent in ${off.label} the shared memory. It adds TensorBank to T3 Code’s own list, and to the settings of Claude Code and Codex when they run here under your user.${others ? ` ${others} ${used.length === 1 ? 'has' : 'have'} it already. The agents in ${off.label} do not.` : ''}`, ask: 'May I give your agents in T3 Code the memory?', ...(/^[\w:.-]+$/.test(off.machine) ? { run: { command: `tensorsquare agent do t3/memory '{"machine":"${off.machine}"}'`, sudo: false } } : {}), open: `${url}/#make`, why: 'T3 Code allows this only with Full access. Without it, Settings has one line to paste that does the same. All of it can be taken back in Settings.' }
      : { say: 'For agents outside T3 Code, Settings has one line to paste where they run: Claude Code, Codex, Gemini CLI or OpenCode.', open: `${url}/#settings`, why: 'With T3 Code connected it takes one press instead.' });

    const rules = settledFor(o.db, this.rooms()), settled = rules.reduce((n, r) => n + r.n, 0), where = rules.some((r) => r.project === 'everywhere') ? null : rules[0]?.name, unheard = !settled && !!o.db.get(`SELECT 1 x FROM bank_facts WHERE status = 'current' AND level = 'settled' LIMIT 1`);
    put('rules', ['Settle a first rule', 'A first rule is settled'], settled > 0, settled ? { say: `${settled === 1 ? 'One thing is' : `${settled} things are`} settled that your agents can hear: ${names(rules.slice(0, 3).map((r) => `${r.n} ${r.project === 'everywhere' ? 'for every project' : `in ${r.name}`}`))}${rules.length > 3 ? ', and more' : ''}.`, why: 'What you settle once, every agent that works there is told when it starts.' }
      : { say: `${unheard ? 'What is settled so far reaches no task: it is for you alone, begins later, or stands in a project where no agent works.' : 'Nothing is settled yet.'} What you settle for every project, every agent is told when it starts.`, ask: 'Which rules should every agent keep? I can read the CLAUDE.md and AGENTS.md in your projects and propose a few.', open: `${url}/#bank`, why: 'A memory that is empty helps nobody. Three to seven good rules are enough to begin with.' });

    // The owner says that it is put away. That the app gave it out proves nothing, and one for another key is none.
    const kept = o.marks.get('keykept'), key = kept !== null && kept === keyMark(path.dirname(o.db.file));
    put('key', ['Put the key of your backups in a safe place', 'You put the key of your backups away'], key, key ? { say: 'You said that the key of your backups is kept somewhere else.', why: 'Without it a backup opens for nobody.' }
      : { say: 'Every backup is sealed with a key that lies on this machine only. In Settings, under This Square, press Copy the key, put it in your password manager, and press that it is there. Then press Save a copy on this device.', open: `${url}/#settings`, why: 'If this disk dies, a backup without its key is lost. The key never goes through a chat, so only you can do this.' });

    const chosen = BY_ITSELF.filter((k) => o.settings.chosen(k));
    put('nights', ['Decide what runs by itself', 'What runs by itself is decided'], chosen.length > 0, chosen.length ? { say: 'You decided what runs by itself. Settings shows it.', why: 'Each of these uses your own plans.' }
      : { say: 'Nothing works by itself yet: no drafts at night, no ideas tried in the Loop. New versions are announced, not installed.', ask: 'Shall it write two drafts a night, try ideas for you, or install new versions at night? Or does all of that stay off?', open: `${url}/#settings`, why: 'Each of these uses your own plans, with a daily limit. Off is a good answer: then this step is not needed.' });

    const proven = o.proven(), asleep = !known && !near?.here && !!o.t3here?.(), t3 = known || !!near?.here || asleep || this.rooms() !== null, nobody = !t3 && !used.length;
    put('proof', ['See it work', 'You saw it work'], proven, proven ? { say: 'An agent in one of your tasks was given what you settled.', why: 'That is all it is for.' }
      : { say: `${settled ? '' : 'Settle something first. '}${settled ? 'Start' : 'Then start'} a new ${t3 ? `task in T3 Code${settled && where ? `, in “${where}”,` : ''}` : 'agent that has the memory, in a terminal,'} and ask: “What do you know about how I want you to work here, from before I wrote this?” It should name what you settled.`, ...(t3 ? {} : { ask: 'Did it name them? Nobody here sees its answer. If it did, this step is not needed any more.' }), ...(on[0]?.base ? { open: String(on[0].base) } : {}), why: 'An agent that ran before the memory was connected does not have it. A new one does.' });

    const open = steps.filter((s) => !s.done && !s.skipped);
    // Once for all of it. What a later step will run is worked out from how things stand now, by the installer's own rule for the port. Comes it out differently, then it is another line, and asked for by itself.
    const { net, origin } = at, told = origin && new URL(origin).hostname === net.name ? [new URL(origin).port || '443'] : [], idle = (l: string[]) => (net.read ? l.find((p) => !net.taken.includes(p)) : undefined), line = (port: string | undefined, to: string) => (port ? `sudo tailscale serve --bg --https=${port} ${to}` : null);
    // The port the Square will take counts as taken only while it has none.
    const way = open.find((s) => s.step === 'address')?.run?.command, port = way ? idle([...told, ...PORTS]) : undefined, opens = !!at.own || (!!way && !!port && !way.includes('funnel')), door = near?.here && !near.private && !shut && opens && net.state !== 'none' ? line(idle(DOORS.filter((p) => p !== port && !told.includes(p))), near.here) : null;
    const now: Now = { service, install: `bash ${o.home}/app/install.sh`, tailscale: net.state, told: !!origin, served: at.served.length > 0, serve: line(port, at.here), door, t3: only ? 'look' : known && !out ? 'away' : asleep ? 'asleep' : t3 ? 'here' : 'none', nobody };
    for (const s of open) s.plan = partsOf(s, now);
    const rest = open.filter((s) => s.plan!.every((p) => p.who === 'off')).map((s) => s.step), said = asPlan(open.flatMap((s) => s.plan!));
    // T3 Code has to be reachable before the one link leads there, so its line comes before the link.
    const next = (browsers ? null : open.find((s) => s.step === 't3' && s.run?.sudo)) ?? open[0];
    return { version: o.version, address: url, steps, next: next?.step ?? null, left: open.length, plan: said && rest.length ? `${said}\n\n${after(rest)}` : said };
  }
}
