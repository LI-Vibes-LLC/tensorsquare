# Give a website a mailbox

A site can publish files from the Square and collect votes and messages while the Square is offline. Start with the [kit layout](../../site-kit/README.md) and [owner workflow](../website.md).

## First check

From the repository root run `node site-kit/build.ts site-kit/examples`. The supplied example tree should print `8 files, and all of them fit.` This checks local data and referenced assets. It requires neither a live site nor mailbox credentials. A missing picture or a record that fails validation should stop the check. Fix the named file before trying to deploy.

Next inspect `site-kit/examples/src/data/square/tests/example-paper-boat.json` beside the matching files in `site-kit/examples/public/square/example-paper-boat/`. Follow each public asset path from the site's public root. Compare `site-kit/examples/answers/vote.json` with what a visitor should learn after voting. Keep the mapping from entries to model names on the server while the test is open.

## Build a preview

Copy `shape.ts`, `mailbox.ts` and `build.ts` from `site-kit/` into `src/lib/square/` in the site. Copy the function routes and use the example data and assets on a preview branch. Check for an existing contact route before replacing it.

`site-kit/shape.ts` defines the data under `src/data/square/`. Escape plain text. Render only the Markdown field as Markdown. Keep open test identities out of browser files. The build integration in `site-kit/build.ts` validates records, writes `functions/_files.ts` for server use and checks output for leaks. Keep that generated file out of the repository. Do not bundle `reveals.json` into a browser script.

## Routes and storage

Bind separate D1 databases as `MAIL_DB` for preview and production. Set the bearer secret `SQUARE_KEY` in production only. `site-kit/mailbox.ts` creates tables and checks private requests. See `site-kit/examples/answers/` for response bodies.

| Request | Purpose |
| --- | --- |
| GET or POST `/api/vote` | Read vote information or vote with a browser voter ID |
| POST `/api/contact` | Submit a form using `FIELDS` and `FORM_KINDS` |
| GET `/api/live` | Read the public picture, with null time when absent |
| GET `/api/square/mail?after=<seq>` | Fetch messages after a sequence number |
| POST `/api/square/mail/done` | Acknowledge through `upto` |
| PUT `/api/square/live` | Replace the public picture |

The last three require the bearer key. A missing key disables them. `src/square/site.ts` reads mail before acknowledging it. Preserve the sequence and acknowledge only after storing the messages. Repeating a read can return the same mail. Repeating an acknowledgement is safe.
