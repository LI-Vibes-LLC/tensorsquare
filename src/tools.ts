// What agents and bots can do in the Square, besides memory. `work` tools are for the owner's own agents, `reach` tools for a bot.
// None of them can post, start work, answer for the owner or settle a fact. How the owner's agents do that, at the owner's word, is in agents.ts.
import type { Tool } from './core/types.ts';
import { id, num, oneOf, str, UserError } from './core/util.ts';
import { KINDS } from './square/share.ts';
import { ACTS } from './square/story.ts';
import { byCaller } from './square/learn.ts';
import { noRecall } from './square/scrub.ts';
import type { Parts } from './square/parts.ts';

const s = (description: string) => ({ type: 'string', description });
const obj = (required: string[], properties: object) => ({ type: 'object', additionalProperties: false, required, properties });

export function squareTools(d: Parts): Tool[] {
  return [
    {
      name: 'square_draft', scope: 'work',
      when: (c) => d.bank.projects().some((p) => p.key === (c.project ?? 'general') && p.shareable),
      description: 'Hand the owner a draft post, article, graphic or drawn video made from real work. It lands in their Share queue; nothing is published. Every number and claim needs a source with an exact quote from the material you pass. For a number, the quote must also say what the number counts, and the claim is the sentence as it stands in your draft. The quote must also be on record: words the owner said, or words from one of the tasks in this project. Notes you saved yourself do not count. Works only in projects the owner marked as shareable.',
      inputSchema: obj(['kind', 'title', 'text', 'material', 'sources'], {
        kind: { type: 'string', enum: [...KINDS] }, title: s('A working title.'), text: s('The post text, or the words that go with the graphic, article or video.'),
        headline: s('Article only.'), markdown: s('Article only: the body in Markdown.'), svg: s('Graphic only: one self-contained SVG, 1080 wide, no scripts, images or links.'), alt: s('Graphic only: what it shows, for people who cannot see it.'), script: s('Video only: the words the owner reads aloud.'),
        beats: { type: 'array', description: 'Video only: 2 to 14 beats.', items: obj(['act', 'line', 'secs'], { act: { type: 'string', enum: [...ACTS] }, line: s('Words on screen.'), small: s('Second line.'), text: s('What the act needs.'), secs: { type: 'number' } }) },
        material: { type: 'array', description: 'What it was made from.', items: obj(['ref', 'text'], { ref: s('A short name for it.'), title: s('Title.'), text: s('The words.') }) },
        sources: { type: 'array', items: obj(['claim', 'ref', 'quote'], { claim: s('The claim in your draft.'), ref: s('Which material.'), quote: s('The exact words that show it.') }) },
        guess: obj(['views', 'because'], { views: { type: 'integer', description: 'Your guess of views after two days.' }, because: s('Why, in one sentence.') }),
      }),
      run: (a, c) => {
        const p = d.share.fromAgent(oneOf(a.kind, 'Kind', KINDS), a, byCaller(c), c.project ?? 'general');
        return { id: p.id, status: p.status, numbersWithoutASource: p.unsourced, ...(p.unsourced.length ? { note: 'The owner will see these marked. If they come from the task you are in, they are checked again once it has finished.' } : {}) };
      },
    },
    {
      name: 'square_ask_owner', scope: 'work',
      description: 'Leave the owner one question for their five minutes a day. Use it for things you would like to know but do not need in order to carry on. You will not get an answer in this call.',
      inputSchema: obj(['question'], { question: s('One clear question, at most 240 characters.') }),
      run: (a, c) => {
        const q = d.bank.redact(str(a.question, 'The question', 240)).text, project = c.project ?? 'general';
        noRecall(d, q, [project], true);
        const open = d.five.asks();
        if (open.some((x) => x.project === project && x.question.toLowerCase() === q.toLowerCase())) return { kept: true, note: 'It was already on the list.' };
        if (open.length >= 20) throw new UserError('The owner has enough questions waiting. Decide yourself and say what you chose.', 429);
        d.marks.set(`ask:${id('a')}`, JSON.stringify({ question: q, by: c.name, project, at: Date.now() }));
        d.bus.emit('five');
        return { kept: true };
      },
    },
    {
      name: 'square_guess', scope: 'work',
      when: () => !!d.db.get(`SELECT 1 x FROM calls WHERE status = 'open'`),
      description: 'Record your guess on an open call, before the result is known. It is locked once made, and scored later.',
      inputSchema: obj(['call', 'guess', 'because'], { call: s('The call id.'), guess: { type: ['number', 'string'], description: 'A number. For a call with the unit "date", a day as YYYY-MM-DD.' }, because: s('Why, in one sentence.') }),
      run: (a, c) => {
        d.learn.guess(str(a.call, 'Call', 80), byCaller(c), a.guess, str(a.because, 'Why', 400));
        return { locked: true };
      },
    },
    {
      name: 'reach_list', scope: 'reach', reads: true,
      description: 'What the owner would like brought in: posts that need numbers, votes to count, account totals, and approved posts the owner opened for your guess before they go up.',
      inputSchema: obj([], {}),
      run: () => ({
        posts: d.db.all(`SELECT p.id, p.body, p.posted_url, p.posted_at, (SELECT MAX(at) FROM measures m WHERE m.piece = p.id) AS last_numbers FROM pieces p WHERE p.status = 'posted' AND p.posted_url IS NOT NULL AND p.posted_at > ? ORDER BY p.posted_at DESC LIMIT 30`, Date.now() - 14 * 86_400_000).map(({ body, ...p }) => ({ ...p, starts: String(JSON.parse(body).text ?? '').split('\n')[0]!.slice(0, 120) })),
        votes: d.night.list().filter((e) => e.status === 'posted' && e.winner === null && e.posted_url).map((e) => ({ id: e.id, url: e.posted_url, a: e.options[0].label, b: e.options[1].label })),
        account: ['followers', 'verified_followers', 'home_views', 'subscribers'].map((name) => ({ name, last: d.db.get('SELECT value, at FROM measures WHERE piece IS NULL AND name = ? ORDER BY at DESC LIMIT 1', name) ?? null })),
        guessOn: d.db.all(`SELECT id FROM pieces WHERE status = 'picked' AND open = 1`).map((r) => d.share.get(r.id)).map((p) => ({ id: p.id, kind: p.kind, text: p.body.text })),
      }),
    },
    {
      name: 'reach_heard', scope: 'reach',
      description: 'Bring in what people said: replies, requests, questions, mentions, or a public conversation worth joining. Up to 50 at once. Sending the same one twice is harmless.',
      inputSchema: obj(['items'], { items: { type: 'array', items: obj(['kind', 'text'], { kind: { type: 'string', enum: ['reply', 'request', 'question', 'conversation', 'mention'] }, platform: { type: 'string', enum: ['x', 'youtube', 'other'] }, handle: s('Who said it.'), url: s('Link to it.'), text: s('Their exact words.'), topic: s('For requests: two or three words naming what they want, the same words for the same wish.'), at: s('When, as an ISO date.') }) } }),
      run: (a, c) => {
        if (!Array.isArray(a.items) || !a.items.length || a.items.length > 50) throw new UserError('Send 1 to 50 items.');
        // One step for all of them, because each step waits for the disk.
        const out = d.db.tx(() => (a.items as any[]).map((x, i) => {
          try {
            return d.hear.add(x ?? {}, c.name);
          } catch (e) {
            if (e instanceof UserError) return { error: `Item ${i + 1}: ${e.message}` };
            throw e;
          }
        }));
        return { added: out.filter((x) => 'isNew' in x && x.isNew).length, alreadyHere: out.filter((x) => 'isNew' in x && !x.isNew).length, errors: out.filter((x) => 'error' in x) };
      },
    },
    {
      name: 'reach_numbers', scope: 'reach',
      description: 'Report numbers as you see them now: views, likes, replies and reposts of a post, or account totals (followers, verified_followers, home_views, subscribers). Report only what you can see. Never estimate.',
      inputSchema: obj(['numbers'], { numbers: { type: 'array', items: obj(['name', 'value'], { post: s('The post id from reach_list, or its link. Leave out for account totals.'), name: { type: 'string', enum: ['views', 'likes', 'replies', 'reposts', 'followers', 'verified_followers', 'home_views', 'subscribers'] }, value: { type: 'number' } }) } }),
      run: (a, c) => {
        if (!Array.isArray(a.numbers) || !a.numbers.length || a.numbers.length > 100) throw new UserError('Send 1 to 100 numbers.');
        d.db.tx(() => {
          for (const n of a.numbers as any[]) d.learn.measure({ piece: n?.post ? d.share.byLink(n.post) : null, name: n?.name, value: n?.value, source: c.name });
        });
        return { kept: a.numbers.length };
      },
    },
    {
      name: 'loop_wants', scope: 'reach', reads: true,
      description: 'What the owner is after and wants brought in: their goals, in their words, and what to look for. Ask this first, then bring bookmarks, posts, articles and pages with loop_bring.',
      inputSchema: obj([], {}),
      run: () => ({ goals: d.db.all('SELECT id, title, look FROM aims WHERE active = 1 AND open = 1 ORDER BY created_at').map((a) => ({ goal: a.id, title: a.title, lookFor: a.look || null })), note: 'Bring what is new and shows something that happened. An agent of the owner reads and sorts it, and the owner approves what is worth a test.' }),
    },
    {
      name: 'loop_bring', scope: 'reach',
      description: 'Bring in raw material for the owner to learn from: posts they bookmarked on X, threads, articles, pages, videos. Up to 50 at once, exact words and link, no summary and no opinion of yours. Sending the same one twice is harmless.',
      inputSchema: obj(['items'], { items: { type: 'array', items: obj([], { goal: s('Which goal it is for, from loop_wants. Leave out for a plain bookmark.'), url: s('Link to it.'), who: s('Who wrote it, as a handle or a name.'), text: s('Their exact words. For something long, the part that matters.') }) } }),
      run: (a, c) => {
        if (!Array.isArray(a.items) || !a.items.length || a.items.length > 50) throw new UserError('Send 1 to 50 items.');
        // One step for all of them, because each step waits for the disk.
        const out = d.db.tx(() => (a.items as any[]).map((x, i) => {
          try {
            return d.loop.bring({ aim: x?.goal, url: x?.url, who: x?.who, text: x?.text }, c.name);
          } catch (e) {
            if (e instanceof UserError) return { error: `Item ${i + 1}: ${e.message}` };
            throw e;
          }
        }));
        return { added: out.filter((x) => 'isNew' in x && x.isNew).length, alreadyHere: out.filter((x) => 'isNew' in x && !x.isNew && !x.lost).length, ...(out.some((x) => 'lost' in x && x.lost) ? { notWanted: out.filter((x) => 'lost' in x && x.lost).length } : {}), ...(out.some((x) => 'bare' in x && x.bare) ? { onlyLinks: out.filter((x) => 'bare' in x && x.bare).length, note: 'X hides posts from the agent that reads them. Send those again with their exact words.' } : {}), errors: out.filter((x) => 'error' in x) };
      },
    },
    {
      name: 'reach_votes', scope: 'reach',
      description: 'Report the vote count so far on a Night Shift episode. Send totals, not additions. Handles are optional and only used to light up blocks of people who already said yes to having one.',
      inputSchema: obj(['episode', 'a', 'b'], { episode: s('The episode id from reach_list.'), a: { type: 'integer' }, b: { type: 'integer' }, names_a: { type: 'array', items: { type: 'string' } }, names_b: { type: 'array', items: { type: 'string' } } }),
      run: (a, c) => {
        d.night.votes(str(a.episode, 'Episode', 80), a, c.name);
        return { kept: true };
      },
    },
    {
      name: 'reach_guess', scope: 'reach',
      description: 'Guess how many views an approved post will have two days after it goes up. Only before it is posted. Scored later against the others.',
      inputSchema: obj(['post', 'views', 'because'], { post: s('The post id from reach_list, under guessOn.'), views: { type: 'integer' }, because: s('Why, in one sentence.') }),
      run: (a, c) => {
        const pid = str(a.post, 'Post', 80);
        if (!d.db.get(`SELECT 1 x FROM pieces WHERE id = ? AND status = 'picked' AND open = 1`, pid)) throw new UserError('That post is not open for guesses.', 409);
        d.learn.guess(`piece:${pid}`, byCaller(c), num(a.views, 'Views', 0, 1e9), str(a.because, 'Why', 400));
        return { kept: true };
      },
    },
  ];
}
