// The shape of a drawn video: a list of beats. web/story.js draws them; nothing here is executable.
import { oneOf, str, num, UserError } from '../core/util.ts';

export const ACTS = ['walk', 'ask', 'wait', 'build', 'wrong', 'rewind', 'happy', 'count', 'say', 'vote'] as const;
/** The longest number the sign can carry. The editor, this check and the drawing all go by it. */
export const COUNT_MAX = 12;
export interface Beat { act: (typeof ACTS)[number]; line: string; small: string; text: string; secs: number }

export const beatSchema = {
  type: 'object', additionalProperties: false, required: ['act', 'line', 'small', 'text', 'secs'],
  properties: {
    act: { type: 'string', enum: [...ACTS], description: 'walk: the agent arrives. ask: a speech bubble with `text`. wait: a clock runs. build: `text` (up to 6 characters) is built from blocks. wrong: a note with `text` lands on the last build. rewind: the last build is undone. happy: it works. count: `text` is one real number, at most 12 characters, counted up. say: only the words. vote: the last beat, options appear.' },
    line: { type: 'string', description: 'The words on screen, at most 34 characters.' },
    small: { type: 'string', description: 'A smaller second line, at most 44 characters, or empty.' },
    text: { type: 'string', description: 'What the act needs, or empty.' },
    secs: { type: 'number', description: '2 to 5' },
  },
};

/** `agent`: an agent wrote it. A scene whose word is missing or too long for its picture is then shown as plain words, instead of losing the whole film. */
export function checkBeats(v: unknown, opts: { vote?: boolean; agent?: boolean } = {}): Beat[] {
  if (!Array.isArray(v) || v.length < 2 || v.length > 14) throw new UserError('A video needs 2 to 14 beats.');
  const beats = v.map((b: any, i) => {
    let act = oneOf(b?.act, `Beat ${i + 1}`, ACTS), text = b.text;
    const max = act === 'build' ? 8 : act === 'count' ? COUNT_MAX : 40, needs = act === 'build' || act === 'count' || act === 'ask';
    if (opts.agent) {
      const n = typeof text === 'string' ? text.trim().length : 0;
      if ((needs && !n) || n > max) [act, text] = [act === 'vote' ? 'vote' : 'say', ''];
    }
    return {
      act, line: str(b.line, `The words in beat ${i + 1}`, 60), small: str(b.small, 'Second line', 80, { optional: true }),
      text: str(text, 'What the scene shows', max, { optional: !needs || act === 'say' }),
      secs: Math.min(6, Math.max(1.5, num(b.secs, 'Seconds', 0.5, 30))),
    };
  });
  const total = beats.reduce((n, b) => n + b.secs, 0);
  if (total > 60) throw new UserError(`The video is ${Math.round(total)} seconds long. The limit is 60.`);
  if (beats.some((b, i) => b.act === 'vote' && i !== beats.length - 1)) throw new UserError('The vote comes last.');
  if (opts.vote && beats.at(-1)!.act !== 'vote') beats.push({ act: 'vote', line: 'What should it do next?', small: '', text: '', secs: 5 });
  return beats;
}
export const storyWords = (beats: Beat[]) => beats.map((b) => [b.line, b.small, b.act === 'ask' || b.act === 'count' || b.act === 'wrong' || b.act === 'build' ? b.text : ''].filter(Boolean).join(' ')).join('\n');
