# The Square's kit for a website

With this kit a website shows what the Square publishes, and keeps a mailbox for it. It needs nothing installed. What the files look like is in `shape.ts`, field by field; this page says how to put the kit to work. How anything looks is the site's own business.

## What to copy where

| From the kit | To the site | What it is |
| --- | --- | --- |
| `shape.ts` | `src/lib/square/` | What the files look like, and the check of them |
| `mailbox.ts` | `src/lib/square/` | Votes, the form, and what the Square fetches |
| `build.ts` | `src/lib/square/` | Runs the check inside the build |
| `functions/` | `functions/` | One small file for each address. Only `_square.ts` says where the kit lies |
| `examples/src`, `examples/public` | the same places, on a branch only | A made-up test in each state, a showcase, a board, an episode and a page |

`examples/answers/` shows what the mailbox answers. `try.ts` stays here. If your site has a contact form already that sends its messages somewhere else, leave `functions/api/contact.ts` out until you want them to come to the Square: it answers at the same address.

## The check inside the build

```ts
// astro.config.ts
import { square } from './src/lib/square/build';

integrations: [square()],   // after whatever else writes _headers, if something does
```

Add `functions/_files.ts` to `.gitignore`, and look there for a rule like `data/`: it would keep `src/data/square/` out of what you commit. Then every build does this:

1. It reads `src/data/square/`. One file that does not fit, or a picture that is not there, stops the build and says which file and which field.
2. It writes the checked files to `functions/_files.ts`, for the mailbox.
3. At the end it looks for the names of open tests in everything whose address has the test's slug in it. A name there stops the build.
4. It writes `/square.json`, and the line in `_headers` that keeps it out of every cache.

Point 3 cannot know what your lists, your search and your JSON files say about a test. Hand those pieces in: `square((test) => ({ 'the card': cardHtml(test), 'the search line': searchLine(test) }))`. It finds "Opus 5.6" also as `opus-5-6`, but not "Opus" alone.

The Square opens a page by the address your build gives it. Say it as the second argument: ``square(more, (item) => (item.kind === 'test' ? `/tests/${item.slug}/` : null))``. Nothing given is fine, too: then it opens the front page.

If the loops of a test stand in shapes of your own, say which cut each letter needs, as the third argument: `square(more, url, { A: { w: 576, h: 720 }, B: { w: 360, h: 720 } })`. The Square then cuts them like that, and the owner chooses the middle. It learns this from `/square.json`, on a preview, too. Other sizes still come, from before or from another program, so crop what you get around its centre.

**`reveals.json` holds the names.** Pages may read it for tests that are `revealed` or `closed`, at build time, and take only that one test out of it. No script for the browser may import it. An open test's names come from `POST /api/vote`, after the vote.

## The pages

- Read the files with the types from `shape.ts`. Every text in them is plain text, so escape it. Only `markdown` is Markdown, and it holds no HTML.
- **For the privacy page:** a vote is kept with a random name for the browser, no address and nothing about the person. When a test or an episode is over, these names are deleted 30 days after its last vote, and only the numbers stay. The Square's visits are the clock, so while it is off this waits.
- `voter` is a random UUID (`crypto.randomUUID()`) the page keeps in the browser. To show somebody their names again, send the same vote again: it does not count twice.
- The form: which fields and kinds it takes stands in `mailbox.ts` (`FIELDS`, `FORM_KINDS`), and its answers in `WORDS`. For a post without the page's script, hand in your own words: `contact(c.request, c.env, files, { ...WORDS, full: '...' })`.
- **A loop.** An entry can have a `still` and a `loop`: a picture, and an MP4 (H.264) without sound, 15 seconds and 2 MB at most. It is made to play by itself: `<video src poster muted loop playsinline autoplay>`. Show only the `still` to somebody who asked their computer for less motion, and where there is no `loop`. An entry may have neither. Both are neutral files, but nobody can check what a film shows. `example-paper-boat` has one for each letter.
- `GET /api/live` gives `"at": null` when there is no picture. Then, and after 15 minutes without a new one, show the Square at rest.

## The databases and the key

Only the owner can do this, in Cloudflare, in the settings of the Pages project:

1. Make two D1 databases, one for the live site and one for previews. If your site keeps a news list, neither is the one it lies in.
2. Bind the first as `MAIL_DB` for Production, the second as `MAIL_DB` for Preview. The tables make themselves.
3. Add the secret `SQUARE_KEY` for Production. The Square makes it and shows it once. It never goes into the repository. A preview has no key.
4. Build again. Settings count from the next build on.

Until then votes and the form say `not_connected`, everything under `/api/square/` answers 503, and the rest of the site works. If your site has a news list, it stays where it is: `functions/api/square/mail.ts` counts it and gives the number only. Change the two names in that file to yours.

## Try it on this computer

Node 24 is enough. No Cloudflare, no account, and nothing leaves the machine:

```sh
node build.ts examples     # does everything fit? A site's folder works too
node try.ts                # the whole mailbox on http://127.0.0.1:8788, with a database in memory
node try.ts C:\path\to\the\site 8790
```

`try.ts` prints a few lines to paste into another window: a vote, a message, and what the Square then fetches.
