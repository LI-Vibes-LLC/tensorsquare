// Leftovers: a paid plan's weekly allowance that would expire unused goes to a wish the owner approved. Off until switched on.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Row } from '../core/db.ts';
import { id, num, str, UserError } from '../core/util.ts';
import { doer, type Hand, via } from './hand.ts';
import type { Parts } from './parts.ts';
import { noRecall } from './scrub.ts';

const HOUR = 3_600_000;
/** A wish takes some minutes. One started right before the reset would spend the next week. */
const ROOM = 15 * 60_000;
export interface Reading { plan: string; window_min: number; used: number; resets_at: number; at: number; source: string }

/** What each log said last, for as long as nobody writes into it. This is asked every five minutes, and most logs are of work that is over. */
const ends = new Map<string, { as: string; said: Reading[] }>();
/** Codex writes what is left into its own logs after each answer. Only the numbers are read. */
export function readCodexLogs(home = process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), now = Date.now()): Reading[] {
  const files: { f: string; m: number; as: string }[] = [];
  const walk = (dir: string, depth: number) => {
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const n of names) {
      const p = path.join(dir, n.name);
      if (n.isDirectory() && depth < 4) walk(p, depth + 1);
      else if (n.isFile() && n.name.endsWith('.jsonl')) {
        const s = fs.statSync(p), m = s.mtimeMs;
        if (now - m < 8 * 24 * HOUR) files.push({ f: p, m, as: `${m} ${s.size}` });
      }
    }
  };
  walk(path.join(home, 'sessions'), 0);
  const newest = files.sort((a, b) => b.m - a.m).slice(0, 12), all = new Map<string, Reading>();
  for (const f of ends.keys()) if (!newest.some((x) => x.f === f)) ends.delete(f);
  for (const { f, as } of newest) {
    const known = ends.get(f), said = known?.as === as ? known.said : endOf(f);
    ends.set(f, { as, said });
    for (const r of said) if (!all.has(String(r.window_min)) || r.at > all.get(String(r.window_min))!.at) all.set(String(r.window_min), r);
  }
  return [...all.values()];
}
/** The last word on each allowance at the end of one log. */
function endOf(f: string): Reading[] {
  const best = new Map<string, Reading>(), fd = fs.openSync(f, 'r');
  try {
    const size = fs.fstatSync(fd).size, len = Math.min(size, 400_000), buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.includes('"rate_limits"')) continue;
      let o: any;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      const r = o.payload?.rate_limits ?? o.payload?.info?.rate_limits, at = Date.parse(o.timestamp);
      if (!r || !Number.isFinite(at)) continue;
      for (const w of [r.primary, r.secondary]) {
        if (typeof w?.used_percent !== 'number' || !w.window_minutes) continue;
        const resets = w.resets_at ? w.resets_at * 1000 : at + (w.resets_in_seconds ?? 0) * 1000, k = String(w.window_minutes), had = best.get(k);
        if (!had || at > had.at) best.set(k, { plan: 'Codex', window_min: w.window_minutes, used: Math.min(100, Math.max(0, w.used_percent)), resets_at: resets, at, source: 'Codex on this machine' });
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return [...best.values()];
}

/** Which of the agents T3 Code has runs on this plan. The names people use for a plan, and the names agents go by. */
const FAMILIES = [['codex', 'chatgpt', 'openai', 'gpt'], ['claude', 'anthropic'], ['grok', 'xai'], ['gemini', 'google', 'antigravity'], ['cursor'], ['copilot', 'github']];
/** One plan has several names. "ChatGPT" typed by the owner and "Codex" read from its logs are the same allowance. */
export const planKey = (plan: string) => {
  const p = plan.trim().toLowerCase();
  return FAMILIES.find((f) => f.some((w) => p.includes(w)))?.[0] ?? p;
};
export function agentFor(plan: string, agents: { agent: string; name: string }[]): string | null {
  const p = plan.toLowerCase(), says = (a: { agent: string; name: string }) => `${a.agent} ${a.name}`.toLowerCase();
  const exact = agents.find((a) => p.includes(a.name.toLowerCase()) || a.name.toLowerCase().includes(p));
  if (exact) return exact.agent;
  const family = FAMILIES.find((f) => f.some((w) => p.includes(w)));
  return (family && agents.find((a) => family.some((w) => says(a).includes(w)))?.agent) ?? null;
}

export class Leftovers {
  private readonly d: Parts;
  constructor(d: Parts) {
    this.d = d;
    d.hub.onHelper('leftover', (ref, out, error) => {
      if (!error) noRecall(d, [out.title, out.text], ['general']);
      d.db.run(`UPDATE wishes SET status = ?, result = ? WHERE id = ?`, error ? 'failed' : 'done', JSON.stringify(error ? { error } : { title: str(out.title, 'Title', 200), text: d.bank.redact(str(out.text, 'Result', 40_000, { multiline: true })).text }), ref);
      d.bus.emit('make');
    });
  }
  put(r: Reading): void {
    // Two readings of one week name its end a little differently. They are one row, and the newest says when it really ends.
    this.d.db.tx(() => {
      const had = this.d.db.get('SELECT resets_at, at FROM plan_readings WHERE plan = ? AND window_min = ? AND ABS(resets_at - ?) < ? ORDER BY at DESC LIMIT 1', r.plan, r.window_min, r.resets_at, HOUR);
      if (had && had.at > r.at) return;
      if (had) this.d.db.run('DELETE FROM plan_readings WHERE plan = ? AND window_min = ? AND resets_at = ?', r.plan, r.window_min, had.resets_at);
      this.d.db.run('INSERT OR REPLACE INTO plan_readings(plan, window_min, used, resets_at, at, source) VALUES(?,?,?,?,?,?)', r.plan, r.window_min, r.used, Math.round(r.resets_at), r.at, r.source);
    });
  }
  refresh(): void {
    // Codex keeps its own notes on this machine. They are looked at only once the owner uses this: it is on, or a wish waits.
    if (!this.d.settings.get('leftovers') && !this.d.db.get(`SELECT 1 x FROM wishes WHERE status IN ('waiting','running')`)) return;
    for (const r of readCodexLogs()) this.put(r);
    this.d.db.run('DELETE FROM plan_readings WHERE resets_at < ?', Date.now() - 100 * 24 * HOUR);
  }
  /** Typed in by the owner, or said by an agent, for a plan this machine cannot read. */
  type(o: Record<string, unknown>, source = 'Typed by you'): void {
    const r = { plan: str(o.plan, 'Plan', 40), window_min: 10_080, used: num(o.used, 'Percent used', 0, 100), resets_at: Date.now() + num(o.hoursLeft, 'Hours until it resets', 1, 168) * HOUR, at: Date.now(), source };
    this.d.db.tx(() => {
      // What the owner types now replaces what they typed before about the same week.
      for (const x of this.d.db.all(`SELECT plan, window_min, resets_at FROM plan_readings WHERE source = 'Typed by you' AND resets_at > ?`, Date.now())) if (planKey(x.plan) === planKey(r.plan)) this.d.db.run('DELETE FROM plan_readings WHERE plan = ? AND window_min = ? AND resets_at = ?', x.plan, x.window_min, x.resets_at);
      this.put(r);
    });
    this.d.bus.emit('make');
  }
  /** Weekly allowances now, and how much of past weeks expired. */
  state(): { now: Row[]; past: Row[]; wishes: Row[]; wishesTotal: number; next: string | null } {
    const t = Date.now(), weekly = this.d.db.all('SELECT * FROM plan_readings WHERE window_min >= 7000 AND resets_at <= ? ORDER BY resets_at DESC LIMIT 8', t);
    return {
      now: this.latest(t).map((r) => ({ ...r, left: Math.round(100 - r.used) })),
      past: weekly.map((r) => ({ ...r, left: Math.round(100 - r.used) })),
      // Every wish that can still run is here, however many. Of the finished ones, the last ten.
      wishes: [...this.d.db.all(`SELECT * FROM wishes WHERE status IN ('waiting','running') ORDER BY status = 'running' DESC, created_at`), ...this.d.db.all(`SELECT * FROM wishes WHERE status NOT IN ('waiting','running') ORDER BY created_at DESC LIMIT 10`)].map((w) => ({ ...w, result: w.result ? JSON.parse(w.result) : null, helper: w.status === 'failed' ? this.d.hub.helperLink(w.id) : null })),
      wishesTotal: this.d.db.get('SELECT COUNT(*) n FROM wishes')!.n,
      next: this.why(),
    };
  }
  wish(text: unknown, h?: Hand | null): Row {
    const wid = id('wish');
    this.d.db.run(`INSERT INTO wishes(id, text, approved, status, created_at, via) VALUES(?,?,1,'waiting',?,?)`, wid, str(text, 'Your wish', 1500, { multiline: true }), Date.now(), via(h));
    this.d.bus.emit('make');
    return this.d.db.get('SELECT * FROM wishes WHERE id = ?', wid)!;
  }
  drop(wid: string): void {
    if (!this.d.db.run(`DELETE FROM wishes WHERE id = ? AND status != 'running'`, wid).changes) throw new UserError('That one is running or already gone.', 409);
    this.d.bus.emit('make');
  }
  /** The newest reading of each plan. Once the week it speaks of is over, nothing is known until there is a newer one: an older reading never speaks again, whatever it says. */
  private latest(now: number): Row[] {
    const by = new Map<string, Row>();
    for (const r of this.d.db.all('SELECT * FROM plan_readings WHERE window_min >= 7000 ORDER BY at')) by.set(planKey(r.plan), r);
    return [...by.values()].filter((r) => r.resets_at > now).sort((a, b) => a.resets_at - b.resets_at);
  }
  /** Plans about to waste something, the most first. A reading older than six hours is not trusted. */
  private ripe(now = Date.now()): Row[] {
    const s = this.d.settings.all();
    return this.latest(now).filter((r) => r.resets_at > now + ROOM && r.resets_at < now + s.leftoverHours * HOUR && r.at > now - 6 * HOUR && 100 - r.used > s.leftoverReserve + 5).sort((a, b) => a.used - b.used);
  }
  private why(): string | null {
    const s = this.d.settings.all(), r = this.ripe()[0];
    if (!s.leftovers) return 'Off. Nothing runs.';
    if (!this.d.db.get(`SELECT 1 x FROM wishes WHERE status = 'waiting' AND approved = 1`)) return 'Add a wish, and it runs when there is allowance to spare.';
    return r ? `${r.plan} has ${Math.round(100 - r.used)}% left and resets soon. The next wish runs now.` : `Waiting until a plan is within ${s.leftoverHours} hours of its reset with more than ${s.leftoverReserve}% to spare.`;
  }
  /** At most one wish at a time. A wish writes something down. It never changes a project, publishes or spends. */
  async tick(): Promise<boolean> {
    if (!this.d.settings.get('leftovers') || this.d.db.get(`SELECT 1 x FROM wishes WHERE status = 'running'`)) return false;
    const plans = this.ripe(), w = this.d.db.get(`SELECT * FROM wishes WHERE status = 'waiting' AND approved = 1 ORDER BY created_at LIMIT 1`);
    if (!plans.length || !w) return false;
    this.d.db.run(`UPDATE wishes SET status = 'running', ran_at = ? WHERE id = ?`, Date.now(), w.id);
    let on = '';
    try {
      await this.d.hub.helper({
        purpose: 'leftover', ref: w.id,
        still: () => {
          if (!this.d.settings.get('leftovers')) throw new UserError('You switched Leftovers off.', 409);
          if (this.d.db.get(`SELECT text FROM wishes WHERE id = ? AND status = 'running' AND approved = 1`, w.id)?.text !== w.text) throw new UserError('That wish is gone.', 409);
          if (on && !this.ripe().some((r) => planKey(r.plan) === on)) throw new UserError('That plan has nothing to spare any more.', 409);
        }, title: `Leftovers: ${w.text.slice(0, 60)}`,
        // Only on the plan that has something to spare. Never on another one.
        pick: (agents) => {
          for (const r of plans) {
            const a = agentFor(r.plan, agents);
            if (a) {
              on = planKey(r.plan);
              return a;
            }
          }
          throw new UserError(`No agent in T3 Code runs on your ${plans[0]!.plan} plan, so the wish waits.`, 409);
        },
        schema: { type: 'object', additionalProperties: false, required: ['title', 'text'], properties: { title: { type: 'string' }, text: { type: 'string', description: 'The finished result in Markdown, at most 1,500 words.' } } },
        prompt: `Do this for the owner and hand back the finished text as the structured result. It is a side job on spare allowance: be useful, be brief, ask nothing, change no files and contact nobody. If something is uncertain, say so in the text.\n\n${w.via ? `A wish that ${doer(w.via)} wrote down` : "The owner's wish"}:\n${w.text}`,
      });
      return true;
    } catch (e) {
      this.d.db.run(`UPDATE wishes SET status = 'waiting' WHERE id = ? AND status = 'running'`, w.id);
      throw e;
    } finally {
      this.d.bus.emit('make');
    }
  }
}
