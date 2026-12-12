# Get started: the guided first workflow

**Get started** (`/start`, and a card on Today until it is done or hidden) takes a new owner to their first useful
result, start to finish, without Google and without copying anything between chats:

1. **Connect an AI app.** Add TensorBank to ChatGPT or Claude as a connector with the server URL shown, and approve it.
   The step completes on its own once an app connection is active.
2. **Give the project its first sources.** Paste a web page's address (TensorBank reads it and saves it as a captured
   page of the project), or upload files (Markdown, text, PDF, Word, HTML, CSV, JSON), as on the Import screen. A brief
   needs at least two sources; research needs one.
3. **Ask for research or a brief.** Research is a question answered from the project's sources (Ask); a brief is the
   project's brief (Projects).
4. **Your app does the work.** If a connection that would be given this work (its status, routing and limits) is
   subscribed to new work of its kind (Operations → Schedules: the `work.pending` event) or has a trigger, it is woken
   and picks the work up; the screen names it. Otherwise the screen shows one line to say to it in a chat where
   TensorBank is connected (also available when it is woken); the app fetches the work itself, so nothing else is copied.
5. **Review and accept it.** The result is shown in place: accepting it confirms it (a brief becomes the project's
   accepted brief), the same as confirming it in Review. Only the version shown is accepted: one replaced or edited
   since is refused, to be looked at again. Rejecting it lets you ask again.

The screen reads the guide again every few seconds while it is open (and when its tab is come back to), so a
connection approved or a file imported elsewhere shows. Each step names the run of the guide it was asked under: after
**Start again** or **Hide the guide** (in another tab, say), a step of the earlier run is refused, and a question it
asked stays in Ask.

When the first result is accepted, the time from starting to accepting is recorded (and kept in the audit log as
`firstrun.accepted`), and shown.

## How it works

- `apps/server/src/firstrun.ts` is the workflow, on top of what each step already is: connections, capture
  (`capture.ts`), uploads, Ask (`askq.ts queueQuestion`), briefs (`digests.ts refreshBriefWork`) and review
  (`records.ts setReviewState`). Only one setting is kept (`firstrun.state`: when it started, its project, what was
  asked, and when the first result was accepted); every step's state is read from the bank, so a step done elsewhere
  counts too.
- Reading a page: only a public `https` address (an `http` one is tried as `https`), through `safefetch.ts safeGet`,
  which resolves the name as it connects and refuses private and local addresses; up to three redirects, each checked
  again; only HTML, plain text or Markdown; at most 2 MB and 15 seconds, and only a whole answer (one longer, or cut
  off before its end, is refused, not saved in part). The page is turned into Markdown and saved by `capture()` (kind
  page, by its address, tagged `first-workflow`), so the source rules, redaction and duplicate checks of every capture
  apply; the records the whole page names, as it came (attributes included), are made its dependencies in the same
  transaction, as for an uploaded file.
- A page is read as sent (one compressed despite being asked not to be is refused) in its own character set (the
  Content-Type's, else the page's meta tag, else UTF-8), strictly: an unknown set or invalid bytes are refused. Its
  title is redacted whole before it is cut to length.
- A question (here or in Ask) that quotes a record deleted later loses those words when the record is purged, and one
  still waiting is withdrawn; a question being matched while a deletion is asked for or done is refused, to be asked
  again.
- The guide follows its project when it is renamed or merged (through its alias), and a brief queued again because what
  it is written from changed (the project's newest brief since it asked). "Picks it up on its own" is said only of a
  connection that this very item would be handed to now.
- Routes (owner only): `GET /api/start`, `POST /api/start/begin {project}`, `/start/page {url}`,
  `/start/ask {kind: ask|brief, question?}`, `/start/decide {decision: accept|reject}`, `/start/dismiss`. Files go
  through `POST /api/uploads/file?project=…`.
- In TensorSquare, the Square's onboarding wraps this: `firstRunView`, `addPageSource` (with its own page getter),
  `askFirst` and `decideFirst` take no standalone-only pieces.
