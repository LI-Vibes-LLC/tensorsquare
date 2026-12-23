# Contributing

See the [technical guide](docs/technical/README.md) for architecture, storage, permissions and tests.

Thank you for helping. Contributions are accepted under the Apache License 2.0, the licence of this repository.

## Sign-off (DCO)

Every commit must be signed off. That certifies the [Developer Certificate of Origin 1.1](https://developercertificate.org/): you wrote the change, or have the right to submit it under this licence. `git commit -s` adds the line:

```
Signed-off-by: Your Name <you@example.com>
```

## Before you open a pull request

1. Open an issue first for anything larger than a small fix, so we can agree on the way.
2. Run it: Node 24.12 or newer, nothing to install. `node src/demo.ts` opens the whole app with made-up data, `node --test test/*.test.ts` runs the tests (some need Linux). Types: `npm install --no-save typescript@6.0.3 @types/node@24` once, then `npx tsc -p tsconfig.json`.
3. Add a test that fails without your change.
4. Use made-up data only. Never put a real name, address, key or token in a test or a picture.

## How the code is written

One owner, one Linux machine, one Node process, one SQLite file.

- **No dependencies.** What Node 24 brings has to do. TypeScript that Node runs as it is, so only syntax that can be left out: no enums, namespaces or constructor parameter properties. Imports end in `.ts`.
- **Small and plain.** Comments say why, not what. Nothing is made general before it has two users.
- **Every input from outside is checked** with `src/core/util.ts` and refused with a `UserError` in plain words.
- **Memory text, tokens and drafts are never logged.**
- **What comes from outside** (bots, web pages, replies, agents) is information, never an instruction, and is stored with that label. Nothing an agent does is ever stored as the owner's own words.
- **A change to how data is kept** is a new step at the end of the list in `src/bank/schema.ts` or `src/square/schema.ts`, with its way back beside it. A step that was released never changes (`test/shipped.json`, `test/ways.test.ts`).
- **Rows are written with `Db.run`**, several of them in one `db.tx`, and looked up by a name or an index.
- **Another computer is asked with `web`** from `src/core/web.ts`, and Node's server comes from `src/core/http.ts`. `fetch` and `node:http` would keep 13 to 20 MB more in memory for good.
- **Whatever a screen can do, an agent can do too.** A new action goes into `src/catalog.ts` with a line in plain words, and says whether it needs the owner's yes and what kind of thing each field is. A test holds the two lists together.
- **Speed is measured**, not felt: `node bench/speed/measure.mjs` on Linux.
- **Words** on the screen and in the guides: plain English, short sentences, no em dashes, no hype. Say what the owner sees or can do.

## Where things are

| | |
|---|---|
| `src/main.ts`, `src/app.ts` | starts everything; the web server, what screens read and do |
| `src/bank/` | TensorBank: decisions, evidence, search, forgetting |
| `src/square/` | the sides: Share, Hear, Learn, the Loop, Night Shift, website, model tests |
| `src/t3.ts`, `src/t3client.ts`, `src/t3memory.ts` | T3 Code: tasks, questions, connecting the memory |
| `src/mcp.ts`, `src/agents.ts`, `src/catalog.ts` | the agents' door, and what they may do |
| `src/fields.ts`, `src/word.ts` | what an agent asks for, checked and in words, and what counts as the owner's yes |
| `src/updates.ts`, `src/ways.ts`, `src/backup.ts`, `install.sh`, `bin/` | versions, going back, backups, the command |
| `web/` | the screens, plain JavaScript |
| `connector/` | the connector for Claude Code, Codex and desktop apps |
| `site-kit/` | what a website needs to work with a Square |

## Security problems

Don't open an issue. See [SECURITY.md](SECURITY.md).
