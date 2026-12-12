# Quick capture

Save something into the bank in a few clicks, with where it came from and when.

## The ways in

- **The clipper.** Drag **Save to TensorBank** from **Import → Quick capture** to your browser's bookmarks bar. On
  any page, click it: with text selected, that text; without, the whole page's text. The capture window opens with
  the page's title and address filled in.
- **The share menu.** Install TensorBank as an app (Edge or Chrome: the install icon in the address bar; on a phone,
  **Add to Home screen** with Tailscale on). It then appears in the share menu: share a page or text to it.
- **The capture page itself** (the app's Quick capture shortcut, or `/capture`): paste a conversation, a meeting's
  notes or a transcript, or a document's text.

Capture works where the admin GUI does: on your tailnet. Forwarding by email is not built.

## What is kept

Choose what it is:

| Kind | Kept as |
| --- | --- |
| Web page | A *webpage* record with the page's address. |
| Conversation, Meeting | A record dated when it happened (give the date). |
| Document | The document's text. To keep the file itself (a PDF, a Word document), upload it in **Import**. |
| My note | Your own note (confirmed), tagged capture, as before. |

A page, conversation, meeting or document is a **source record of its own**: the original, kept apart from the
summaries and memories written from it later (a long one gets a digest from the schedule). It goes through the same
path as everything collected: credentials are redacted, and the **Sources** screen's rules for the *capture* source
(its review state, project, tags) apply.

## Duplicates

- The same page captured again is **the same record**: unchanged if its text is the same, or a new version if it
  changed. Addresses are compared without their `#fragment` and tracking parameters (`utm_…`, `fbclid`…).
- The same pasted text twice is one record.
- Text already in the bank from anywhere else (a collector, an upload) isn't saved again: the capture page links to
  where it is, with **Save it anyway**.
- An address keeps an app's route (`#/documents/one`), so two documents of one app are two records.
- A capture you deleted isn't brought back by capturing it again.

## Refused

- An address, title, project or tags holding a credential (the text itself is redacted, as everything collected).
- A capture the **Sources** screen's rules for *capture* leave out: turned off, paused, a project excluded, too small.
- A page longer than a million characters is saved only in part if you agree (the capture page says so); otherwise
  select less and clip again. If the page's text doesn't arrive (some sites block it), the capture page says so.
