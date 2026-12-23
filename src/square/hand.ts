// Whose decision was it? The owner's own press, one an agent made for them at their word, or one an agent made by itself because it may.
// It is kept beside what was decided, and said in every line that later agents read, so that an agent's opinion never passes for the owner's.
export interface Hand { name: string; /** The owner said yes to exactly this, in the task or with a press. */ word: boolean }

/** As it is kept in a row. Nothing: the owner themselves. */
export const via = (h?: Hand | null): string | null => (h ? `${h.word ? 'owner' : 'agent'}:${h.name}` : null);
/** Is it the owner's decision, whoever carried it out? */
export const ofOwner = (v: unknown): boolean => !v || String(v).startsWith('owner:');
/** The agent that carried it out, or null. */
export const byWhom = (v: unknown): string | null => (v ? String(v).replace(/^(?:owner|agent):/, '').replace(/[<>"\n]+/g, ' ').trim() : null);
/** At the start of what is said: "The owner turned it down", "The owner, through Coder, turned it down", "Coder, an agent of the owner, turned it down". */
export const Doer = (v: unknown): string => (!v ? 'The owner' : ofOwner(v) ? `The owner, through ${byWhom(v)},` : `${byWhom(v)}, an agent of the owner,`);
/** The same in the middle of a sentence. */
export const doer = (v: unknown): string => Doer(v).replace(/^The owner/, 'the owner');
/** For a mark that says the owner themselves picked it. */
export const mine = (h?: Hand | null): 1 | null => (!h || h.word ? 1 : null);
