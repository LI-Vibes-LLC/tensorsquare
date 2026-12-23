// The clock. Everything it can start is behind a switch, under the daily helper limit, and at most once a day.
import { nightOf } from './settings.ts';
import type { Parts } from './square/parts.ts';
import { UserError } from './core/util.ts';
import { MOVING } from './t3.ts';
import type { Updates } from './updates.ts';

const WEEK = 6.5 * 86_400_000;

export class Nightly {
  private readonly d: Parts;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  /** The night's own work is being given out right now. */
  private giving = false;
  private readonly updates: Updates | null;
  constructor(d: Parts, updates: Updates | null = null) {
    this.d = d;
    this.updates = updates;
  }
  start(): void {
    const go = () => void this.tick().catch(() => undefined);
    this.timer = setInterval(go, 5 * 60_000);
    this.timer.unref();
    setTimeout(go, 5000).unref();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
  /** Is this a moment to stop the app for a new version? In the hours of the night, after its own work, and while nobody works for TensorSquare: no helper, and nothing it had begun or asked T3 Code for. */
  quiet(now = Date.now()): boolean {
    const { db, marks, settings } = this.d, s = settings.all(), night = nightOf(now, s.nightHour, s.timeZone);
    return night !== null && marks.get('night') === night && !this.giving && !this.d.site.moving() && !db.get(`SELECT 1 x FROM model_tests WHERE state = 'running'`) && !db.get(`SELECT 1 x FROM helpers WHERE status = 'running'`)
      && !db.get(`SELECT 1 x FROM ideas i LEFT JOIN tasks t ON t.machine = i.machine AND t.thread_id = i.thread_id WHERE i.attempt IS NOT NULL OR (i.state = 'building' AND t.status IN (${MOVING.map(() => '?').join(',')})) LIMIT 1`, ...MOVING);
  }
  async tick(now = Date.now()): Promise<string[]> {
    if (this.busy) return [];
    this.busy = true;
    const did: string[] = [], began = Date.now();
    try {
      this.d.learn.settleDue(now);
      this.d.share.recheck();
      // Reading public pages costs nobody anything, so it needs no switch: adding a repository was the switch.
      await this.d.github.tick(now);
      await this.d.site.tick(now);
      this.d.loop.gather();
      this.d.loop.follow(now);
      await this.d.loop.recount();
      try {
        this.d.leftovers.refresh();
        if (await this.d.leftovers.tick()) did.push('leftovers');
      } catch (e) {
        this.note(`Leftovers: ${(e as Error).message}`);
      }
      const s = this.d.settings.all(), on = nightOf(now, s.nightHour, s.timeZone), night = on !== null && this.d.marks.get('night') !== on;
      // A night does this itself, after what was approved. So it never runs ahead of one.
      if (!night) await this.d.loop.tellShipped(now);
      if (night) {
        // Marked before it runs: a crash costs one night, never a loop of paid helpers.
        this.d.marks.set('night', on);
        this.giving = true;
        try {
          did.push(...(await this.night(now)));
        } finally {
          this.giving = false;
        }
      }
      // Last, and only in the hours of the night, after its own work: a new version stops the app for a moment.
      // Asked again each time it matters, because the look on the web takes a moment and somebody may have begun to work.
      const to = await this.updates?.tick(now, () => !night && this.quiet(now + Date.now() - began)).catch((e: Error) => void this.note(`New version: ${e.message}`));
      if (to) did.push(`version ${to}`);
    } finally {
      this.busy = false;
    }
    return did;
  }
  private note(text: string): void {
    this.d.marks.set('nightNote', JSON.stringify({ at: Date.now(), text }));
    this.d.bus.emit('settings');
  }
  private async night(now: number): Promise<string[]> {
    const { settings, db, share, night, stranger } = this.d, did: string[] = [], problems: string[] = [];
    // Asked again for each one, and once more as it starts. The owner may have switched it off while the one before was being made.
    const run = async (name: string, on: () => boolean, fn: (still: () => void) => Promise<unknown>) => {
      if (!on()) return;
      try {
        await fn(() => {
          if (!on()) throw new UserError('You switched it off.', 409);
        });
        did.push(name);
      } catch (e) {
        problems.push(`${name}: ${(e as Error).message}`);
      }
    };
    // First what the owner approved. Everything else takes what is left of the day's helpers, and leaves one for what the Loop does after its sort.
    // Whether there is something to do is asked once. As soon as the last idea is being tested, the answer would be no.
    if (this.d.loop.due()) await run('the loop', () => settings.get('loop'), (still) => this.d.loop.night(still));
    const spare = () => settings.get('nightlyCap') - this.d.hub.helpersToday() > this.d.loop.owed();
    const waiting = db.get(`SELECT COUNT(*) n FROM pieces WHERE status IN ('making','check','voice','ready')`)!.n;
    // Five drafts waiting is enough. More would only be noise.
    if (spare()) await run('drafts', () => settings.get('nights') && settings.get('drafts') && waiting < 5, (still) => share.make('post', { count: 2, still }));
    const lastEp = db.get(`SELECT MAX(created_at) t FROM episodes WHERE status != 'none'`)?.t ?? 0;
    if (spare()) await run('episode', () => settings.get('nights') && settings.get('night') && now - lastEp > WEEK, (still) => night.make(still));
    const lastVisit = db.get(`SELECT MAX(at) t FROM visits WHERE status != 'failed'`)?.t ?? 0;
    if (spare()) await run('stranger', () => settings.get('stranger') && !!settings.get('strangerAddress') && now - lastVisit > WEEK, (still) => stranger.visit(still));
    const s = settings.all();
    if (s.nights || s.stranger || s.loop) this.note(problems.length ? problems.join(' ') : did.length ? `Started: ${did.join(', ')}.` : 'Nothing needed making.');
    return did;
  }
}
