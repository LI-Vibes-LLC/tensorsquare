import { format } from './bank/text.ts';
import { ACTS, type Area, AREAS } from './catalog.ts';
import type { Db } from './core/db.ts';
import { hostZone, num, oneOf, str, UserError } from './core/util.ts';

/** What the owner's agents may do here (src/agents.ts). `all`: everywhere, unless `areas` says otherwise for one part. `acts`: single actions that go their own way. `conns`: agents that may less than the others.
 * `word`: what cannot be taken back, what the world sees and what speaks for the owner wants the owner's word, also where everything is allowed. */
export type Level = 'do' | 'ask' | 'look' | 'none';
export interface Rights { all: Level; areas: Partial<Record<Area, Level>>; acts: Record<string, 'do' | 'ask' | 'none'>; conns: Record<string, 'look' | 'none'>; word: boolean }
const LEVELS = ['do', 'ask', 'look', 'none'] as const;
/** How far one connection may go in one part. The stricter of the two holds: what the owner set for the part, and for that agent. */
export function levelOf(r: Rights, connection: string, area: Area): Level {
  const part = r.areas[area] ?? r.all, limit = r.conns[connection];
  return limit === 'none' || part === 'none' ? 'none' : limit ?? part;
}
const FULL: Rights = { all: 'do', areas: {}, acts: {}, conns: {}, word: true };
function rights(v: unknown): Rights {
  const o = v as Record<string, any>, map = <T extends string>(m: unknown, known: (k: string) => boolean, choices: readonly T[], field: string): Record<string, T> => {
    if (m === undefined) return {};
    if (!m || typeof m !== 'object' || Array.isArray(m) || Object.keys(m).length > 400) throw new UserError(`${field} is not readable.`);
    return Object.fromEntries(Object.entries(m).map(([k, x]) => { if (!known(k)) throw new UserError(`${field}: there is no “${k.slice(0, 40)}”.`); return [k, oneOf(x, field, choices)]; }));
  };
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new UserError('What agents may do is not readable.');
  if (o.word !== undefined && typeof o.word !== 'boolean') throw new UserError('Asking for your word is on or off.');
  return { all: oneOf(o.all ?? 'do', 'Everything', LEVELS), areas: map(o.areas, (k) => Object.hasOwn(AREAS, k), LEVELS, 'A part'), acts: map(o.acts, (k) => Object.hasOwn(ACTS, k), ['do', 'ask', 'none'] as const, 'An action'), conns: map(o.conns, (k) => /^(?:here|cn_[\w-]{4,60})$/.test(k), ['look', 'none'] as const, 'An agent'), word: o.word !== false };
}

/** Everything that can spend an agent's time, or reach outside, starts off. */
const DEFAULTS = {
  ownerName: '', voice: '', neverSay: '',
  look: 'binary', mode: 'auto', motion: true,
  helperAgent: '', helperModel: '', nightlyCap: 6,
  /** How freely a task works that the owner starts here. The one chosen last. */
  startMode: 'approval-required',
  nights: false, nightHour: 3, timeZone: '',
  drafts: true, five: true, night: true, calls: true,
  blocks: true, more: true, leftovers: false, stranger: false, loop: false,
  leftoverReserve: 15, leftoverHours: 12,
  strangerAddress: '', strangerGoal: '',
  followerGoal: 0, homeViewGoal: 0,
  botDoor: false, blockSize: 100, blockTitle: '',
  /** New versions: say so, install them at night, or do not look. */
  updates: 'tell',
  /** The models that run against each other, and guess. */
  contenders: [] as unknown[],
  agentRights: FULL as unknown,
};
/** In the words of T3 Code. Full access is not among them: that is given in T3 Code itself. */
export const FREE = ['approval-required', 'auto-accept-edits', 'auto'] as const;
/** A model the owner lets run against others. `name` is the one people read. */
export interface Contender { name: string; agent: string; model: string }
export type Settings = Omit<typeof DEFAULTS, 'contenders' | 'agentRights'> & { contenders: Contender[]; agentRights: Rights };
const contenders = (v: unknown): Contender[] => {
  if (!Array.isArray(v) || v.length > 6) throw new UserError('Choose six models at most.');
  const all = v.map((x: any) => ({ name: str(x?.name, 'The name of the model', 40).replace(/\s+/g, ' '), agent: str(x?.agent, 'Agent', 80), model: str(x?.model, 'Model', 120) }));
  if (new Set(all.map((x) => x.name.toLowerCase())).size !== all.length) throw new UserError('Two models have the same name.');
  return all;
};
/** A limit of one and a half helpers would let two start. */
const whole = (v: unknown, field: string, min: number, max: number) => {
  const n = num(v, field, min, max);
  if (!Number.isInteger(n)) throw new UserError(`${field} must be a whole number from ${min} to ${max}.`);
  return n;
};

export class SettingsStore {
  private readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }
  all(): Readonly<Settings> {
    return this.db.kept('settings', ['settings'], () => {
      const out: Record<string, unknown> = { ...DEFAULTS };
      for (const r of this.db.all('SELECT key, value FROM settings')) if (r.key in DEFAULTS) out[r.key] = JSON.parse(r.value);
      out.timeZone ||= hostZone();
      return out as unknown as Settings;
    });
  }
  /** Did the owner ever set this, or is it what it was to begin with? */
  chosen(k: keyof Settings): boolean {
    return !!this.db.get('SELECT 1 x FROM settings WHERE key = ?', k);
  }
  get<K extends keyof Settings>(k: K): Settings[K] {
    return this.all()[k];
  }
  /** These settings as they would be kept, or why not. */
  check(patch: Record<string, unknown>): Record<string, unknown> {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (!Object.hasOwn(DEFAULTS, k)) throw new UserError(`There is no setting called ${k.slice(0, 40)}.`);
      const d = DEFAULTS[k as keyof Settings];
      if (k === 'contenders') clean[k] = contenders(v);
      else if (k === 'agentRights') clean[k] = rights(v);
      else if (k === 'look') clean[k] = oneOf(v, 'Look', ['binary', 'sound', 'aurora', 'rain', 'ember']);
      else if (k === 'mode') clean[k] = oneOf(v, 'Mode', ['auto', 'light', 'dark']);
      else if (k === 'startMode') clean[k] = oneOf(v, 'How freely', FREE);
      else if (k === 'updates') clean[k] = oneOf(v, 'New versions', ['tell', 'night', 'off']);
      else if (k === 'nightHour') clean[k] = whole(v, 'Hour', 0, 23);
      else if (k === 'nightlyCap') clean[k] = whole(v, 'Helper limit', 0, 20);
      else if (k === 'leftoverReserve') clean[k] = whole(v, 'Reserve', 5, 90);
      else if (k === 'leftoverHours') clean[k] = whole(v, 'Hours before the reset', 1, 72);
      else if (k === 'blockSize') clean[k] = oneOf(String(v), 'Block count', ['100', '225', '400']) as unknown;
      else if (k === 'timeZone') {
        try {
          new Intl.DateTimeFormat('en', { timeZone: String(v) });
        } catch {
          throw new UserError('That time zone is not known.');
        }
        clean[k] = String(v);
      } else if (k === 'strangerAddress') {
        const t = str(v, 'Address', 300, { optional: true });
        if (t && !/^https:\/\/[^\s/@]+\.[^\s@]+$/i.test(t)) throw new UserError('Use the public https:// address a visitor would open.');
        clean[k] = t;
      } else if (typeof d === 'boolean') {
        if (typeof v !== 'boolean') throw new UserError(`${k} is on or off.`);
        clean[k] = v;
      } else if (typeof d === 'number') clean[k] = whole(v, k, 0, 1e9);
      else clean[k] = str(v, k, k === 'voice' ? 6000 : 1000, { optional: true, multiline: k === 'voice' });
      if (k === 'blockSize') {
        clean[k] = Number(v);
        const last = this.db.get('SELECT MAX(n) n FROM blocks')?.n ?? 0;
        if (last > Number(v)) throw new UserError(`Block ${last} is taken, so the Square cannot be that small.`, 409);
      }
    }
    return clean;
  }
  set(patch: Record<string, unknown>): Settings {
    const clean = this.check(patch);
    this.db.tx(() => {
      for (const [k, v] of Object.entries(clean)) this.db.run('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, JSON.stringify(v));
    });
    return this.all();
  }
}

/** Small internal notes the owner never edits (last night run, and so on). */
export class Marks {
  private readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }
  get(k: string): string | null {
    const r = this.db.get('SELECT value FROM settings WHERE key = ?', `mark:${k}`);
    return r ? JSON.parse(r.value) : null;
  }
  set(k: string, v: string): void {
    this.db.run('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', `mark:${k}`, JSON.stringify(v));
  }
  drop(k: string): void {
    this.db.run('DELETE FROM settings WHERE key = ?', `mark:${k}`);
  }
}

/** A night lasts this long, counted from the hour it begins. */
const NIGHT = 4;
/** The day the night that is on right now began, on the owner's clock, or null outside of it. One that begins at 23:00 is one night, over midnight. */
export function nightOf(now: number, nightHour: number, timeZone: string): string | null {
  const since = (localDay(now, timeZone).hour - nightHour + 24) % 24;
  return since < NIGHT ? localDay(now - since * 3_600_000, timeZone).day : null;
}
/** The owner's own calendar day, as YYYY-MM-DD, and hour. */
export function localDay(at: number, timeZone: string): { day: string; hour: number } {
  const p = Object.fromEntries(format('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(at).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}
