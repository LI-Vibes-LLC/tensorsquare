# Import

The admin GUI's **Import** screen adds documents and your ChatGPT history to TensorBank.
Credentials in what you import are replaced with `[REDACTED:…]` before anything is stored (the
same rules as the collectors and saves), and each file is kept as its record's original.

## Files and folders

- **What it reads:** Markdown (`.md`), text (`.txt`, `.log`), HTML, Word (`.docx`), PDF (with a
  text layer; a scan has none and is refused), CSV/TSV and JSON. Up to 50 MB per file.
  - Not yet: `.doc`, `.pptx`, `.xlsx`, `.rtf`. The screen says what to convert them to.
- **How:** drop files on the card, or choose files or a whole folder. A folder upload skips
  hidden files and folders, `node_modules`, `dist`, `build` and unsupported types.
- **What you get:** one record per file, source `upload`, type `document`, tagged `upload` and
  its format (`markdown`, `pdf`, …) plus any tags you enter, in the project you pick (or none).
  The title is the document's own (a Markdown heading, the HTML title, the Word or PDF title),
  else the file name. A file uploaded from a folder notes where it was.
- **Trust:** with "These are mine and correct" ticked (the default) records are saved
  **confirmed**; otherwise they wait in Review → Sources.
- **The same file twice** is recognised by its content and not stored again. A changed file is a
  new record.

## ChatGPT data export

1. In ChatGPT: **Settings → Data controls → Export data**, and confirm.
2. OpenAI emails a download link (valid for 24 hours). Download the ZIP.
3. On the Import screen, choose that ZIP (or the `conversations.json` inside it).

The file is streamed to a private temporary file on the server (never held in memory; exports of
several gigabytes are fine) and imported in the background; the card shows progress and the
result. The temporary file is deleted when the import ends.

- **What it reads:** only `conversations.json` (or numbered `conversations-NNN.json` parts).
  Images, audio and other files in the export are ignored.
- **What you get:** one record per conversation, source `chatgpt-export`, type `conversation`,
  tagged `chatgpt-export`, **unreviewed** (Review → Sources), dated by the conversation. Each
  holds the branch you last saw (edited-away replies are left out): your messages and ChatGPT's
  replies in full, tool calls (search, code, image requests) and their results shortened, images
  as `[image]`. Long conversations get a digest like any long record. No project is set; the
  digest step names one where it can.
- **Left out:** system messages, hidden messages, custom instructions, saved memories (import
  those from Agents → Import ChatGPT memory, which asks ChatGPT for them as confirmed entries),
  and reasoning summaries.
- **Again:** importing the same export changes nothing; a newer export updates the conversations
  that changed (a new revision of the same record).
- The conversation as exported (redacted value by value) is kept as each record's original.

## Claude.ai data export

The same card takes a Claude.ai export: in Claude.ai, **Settings → Privacy → Export data**, then
choose the ZIP from the email. Each conversation in `conversations.json` is recognised as Claude's
(a message list rather than ChatGPT's tree) and becomes one record with source and tag
`claude-export`, on the same terms as above: the newest branch, your messages and Claude's replies
in full, tool calls and results and attachments shortened, thinking left out. Projects, memories and
other files in the export aren't read. Each conversation follows its own source's rule in Sources
(*ChatGPT export uploads* or *Claude.ai export uploads*); one turned off or paused, or shorter than
its smallest kept size, is counted as skipped.

## API (admin, loopback only)

| Route | |
|---|---|
| `POST /api/uploads/file?name=&path=&project=&tags=&confirmed=1` | One file as `application/octet-stream`. Returns `created`, `duplicate` or `rejected` with a reason (422). |
| `POST /api/uploads/chatgpt-export?name=` | The export as `application/octet-stream`. Returns the background job. |
| `GET /api/uploads/jobs`, `GET /api/uploads/jobs/:id` | Import jobs (kept until the service restarts). |

Raw-byte uploads follow the same cross-site protection as JSON mutations: a cross-origin page
can't send a bearer header or this content type without a CORS preflight, which the admin API
never answers.
