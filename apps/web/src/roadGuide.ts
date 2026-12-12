// The Road card's one line of guidance (B4): the step people miss is that a new Road carries nothing
// until each owner picks agents on their own side. Pure, so the server's tests can check it: one sentence, or none
// once both sides show agents and this side accepts some. Wording only; the Road protocol and its defaults don't change.

export interface RoadGuideInput {
  state: 'pending' | 'open' | 'paused' | 'closed';
  waiting_for: 'you' | 'them' | null;
  peer: string;
  /** Saved settings, not the draft: guidance follows what the other side can see now. */
  expose: readonly string[];
  accept: 'all' | readonly string[];
  /** The agents the other owner shows this Square. */
  remote: number;
}

export function roadGuide(r: RoadGuideInput): string | null {
  if (r.state === 'closed' || r.state === 'paused') return null;
  if (r.state === 'pending') {
    // Agents may be picked while pending (QC-b4-rc-19): once both approve, the other side can see those. Whether it may
    // ask them is the Road's separate Asking switch, so seeing is all this says (QC-j1-r1-15).
    if (r.expose.length > 0) {
      return r.waiting_for === 'you'
        ? `Once you approve, ${r.peer} can see the agents you picked. ${r.peer} picks theirs on their side.`
        : `Waiting for ${r.peer} to approve. Once they do, they can see the agents you picked, and they pick theirs.`;
    }
    return r.waiting_for === 'you'
      ? `Once you approve, no agents can be asked over it yet: a new Road shows no agents until each owner picks some. Pick yours below, and ${r.peer} picks theirs.`
      : `Waiting for ${r.peer} to approve. Meanwhile, pick which of your agents they may see and ask: a new Road shows none until each owner picks some.`;
  }
  const mine = r.expose.length > 0;
  const theirs = r.remote > 0;
  if (!mine && !theirs) return `No agents can be asked over this Road yet: a new Road shows no agents until each owner picks some. Tick yours under “Your agents they may see and ask” and save, and ask ${r.peer} to pick theirs.`;
  if (!mine) return `${r.peer} can’t see or ask any of your agents yet: tick the ones they may, under “Your agents they may see and ask”, and save.`;
  if (!theirs) return `${r.peer} shows you no agents yet. They pick theirs in their own Square; “Refresh their agents” shows them once they have.`;
  if (r.accept !== 'all' && r.accept.length === 0) return `You accept none of the agents ${r.peer} shows you: tick the ones you accept, and save.`;
  return null;
}
