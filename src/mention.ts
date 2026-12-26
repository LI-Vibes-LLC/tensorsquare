// A new version is said by an agent too, because a gear with a dot is easily missed. One sentence at the start of one task a day at most, whatever comes out meanwhile, and only while Settings says "tell me".
// The owner's no is kept for that very version. The next one is mentioned again.
import type { Marks } from './settings.ts';
import type { Updates } from './updates.ts';
import { UserError } from './core/util.ts';

const DAY = 86_400_000;
/** The connector and the hooks know it by how it begins. */
export const NEWS = 'For the owner, from TensorSquare:';

export class Mention {
  private readonly marks: Marks;
  private readonly view: () => ReturnType<Updates['view']>;
  constructor(marks: Marks, view: Mention['view']) {
    this.marks = marks;
    this.view = view;
  }
  /** The version the owner does not want to hear about, as long as it is the one that is ready. */
  quiet(): string | null {
    const v = this.marks.get('news:quiet');
    return v !== null && v === this.view().ready?.version ? v : null;
  }
  /** `on` false: the owner said no to this one. True takes that back. */
  set(version: string, on: boolean): void {
    const { ready } = this.view();
    if (ready?.version !== version) throw new UserError(ready ? `Version ${ready.version} is out now, not ${version}.` : 'There is no newer version ready.', 409);
    if (on) this.marks.drop('news:quiet');
    else this.marks.set('news:quiet', version);
  }
  /** What the next agent could say, in `room` letters at most, or null. It counts as said only once it went out with something that this agent reads (`said`). */
  next(room: number, now = Date.now()): { text: string; said: () => void } | null {
    const { how, ready: r, doing, version } = this.view();
    // One that went wrong here, or that the owner went back from, is theirs to look at in Settings.
    if (how !== 'tell' || !r || r.failed || doing || this.quiet()) return null;
    if (Math.abs(now - Number(this.marks.get('news:said') ?? 0)) < DAY) return null;
    const no = `square_do updates/quiet {"version":"${r.version}"}`, say = 'Say so in one sentence at the end of your first answer';
    // The rules of the owner come first, whole. This takes what they leave, in as many words as fit, or waits for another task.
    const text = [`${NEWS} version ${r.version} is ready (they have ${version}). ${say}: they install it in Settings, or tell you to (square_do updates/install). If they do not want it: ${no}.`, `${NEWS} version ${r.version} is ready. ${say}. A no: ${no}.`].find((x) => x.length <= room);
    return text ? { text, said: () => this.marks.set('news:said', String(now)) } : null;
  }
}
