# Google: Gmail, Drive and Calendar

TensorBank reads Gmail, Google Drive and Google Calendar through the owner's own Google Cloud OAuth client (a
Workspace **Internal** app, DEC-11), **read-only**: it never sends, changes or deletes anything in
Google. Set it up in the admin GUI under **Import → Google: Gmail, Drive and Calendar**.

## One-time setup (the Workspace admin, about ten minutes)

1. At console.cloud.google.com, create a project named *TensorBank*.
2. **APIs & Services → Library**: enable the **Gmail API**, the **Google Drive API** and the **Google Calendar API**.
3. **OAuth consent screen**: user type **Internal**, app name TensorBank, your email as support
   contact. Internal apps aren't reviewed by Google, only your Workspace's accounts can sign in,
   and their sign-ins don't expire after a week the way an external app's test sign-ins do.
4. **Credentials → Create credentials → OAuth client ID**, application type **Desktop app**.
   Download its JSON.
5. In TensorBank: **Upload the client JSON**, then **Sign in with Google**. Choose the Workspace
   account and allow read-only Gmail, Drive and Calendar. Google sends the browser back to
   `http://127.0.0.1:7411/google/callback`, the admin GUI over the SSH tunnel, so keep the tunnel
   open while signing in. Signed in to the GUI over Tailscale instead, Google opens in a new tab and
   its last page won't load (it returns to that loopback address): copy that tab's whole address and
   paste it into the box TensorBank shows, then **Finish sign-in**. The same Desktop app client works
   either way.

The client secret and the refresh token are stored **sealed** (AES-256-GCM) in the database
under a key in `/srv/tensorbank/config/connectors.key`. `deploy/install.sh` creates that key once
as `root:tensorbank 0440`: the service can read it, can't change it, and it isn't in the data
folder or its backups. If it is ever lost, upload the client file and sign in again.

Disconnecting (or removing the client) revokes the sign-in at Google and deletes it here. It can
also be removed at myaccount.google.com → Security → Third-party access. Signing in again as the same
account keeps your label and folder choices; signing in as a **different** account starts them
afresh (nothing collected or shared), and mail collected from the earlier account stays private.

## Gmail (DEC-10)

- **Off by default.** Nothing is collected until a label is turned on (**Collect**). The list
  offers your labels plus Inbox, Sent, Starred and Important (not spam, trash, drafts or
  categories).
- **Private by default.** Collected mail is readable only by you in the admin GUI: ChatGPT and
  other apps can't search or fetch it, and it is never sent to them for digests or briefs, unless
  you also tick **Share with apps** for its label. Bots never read Gmail.
- **What you get:** one record per thread (source `gmail`, type `email-thread`), each message with
  its sender, recipients and date, plain text preferred (HTML converted), quoted earlier messages
  trimmed, attachments listed by name (not downloaded). Tagged `gmail` and each of its labels as
  `gmail/<label>`. Credentials in mail are redacted like everything else.
- **How much:** every sync reads the newest threads in each label; older mail is collected a page
  per sync until 3,000 threads per label. A thread is fetched again only when it changes.
- **Staying current:** each sync reads Gmail's change history (new mail, labels added or removed)
  and re-checks a rotating set of known threads. A label you remove from threads in Gmail (or a
  deleted message) stops sharing them at the first sync that sees the change, however many there
  are; the re-checks then restore what still holds. When the history is too long to read or too
  old for Gmail to answer, sharing fails closed: every thread in a shared label is private until
  it has been checked again. A thread that couldn't be fetched is retried first next time.
- **Names:** label, file and folder names are redacted like everything else before they are
  stored or shown.

## Drive

- **Subfolders**: for each folder you add, collect everything under it, only the subfolders you tick
  (each with everything under it; files directly in the folder itself aren't taken), or everything except
  the ones you tick. Browse into subfolders to tick deeper ones. Records already collected from a
  subfolder you later leave out stay; remove them in the Library if you don't want them.
- How often Drive (and Gmail and Calendar) sync is set per source in **Sources**.

- Add folders (search by name, or browse the top level), optionally with a project for their
  records. Everything under them is collected: Google Docs (as Markdown), Sheets (first sheet as
  CSV), Slides (as text), and PDF, Word, text, HTML, CSV and JSON files (as Import reads them).
  Other Google formats (Forms, Drawings) and files over 50 MB are skipped and listed as skipped.
- One record per file (source `gdrive`, type `document`), with a link back to Drive, updated
  (a new revision) when the file changes in Drive. Drive records follow the normal rules: apps may
  read them; they start unreviewed.

## Sync

Every 15 minutes (DEC-01), the first two minutes after the service starts, and on **Sync now**.
Up to 150 threads and 100 files are fetched per sync; the rest follow on the next. Errors are shown
on the card; a sign-in that Google revoked or expired asks you to connect again.

Items removed in Gmail or Drive are kept in TensorBank (DEC-01).

## Calendar

- **Load calendars** lists the calendars the account can read; **Add** one (optionally with a
  project for its events). Nothing is collected until a calendar is added.
- Each event from a week ago to two months ahead becomes a record (source `gcal`, type `event`,
  tagged `calendar`): when, where, the calendar, the organizer, attendees and their replies (rooms
  left out), the video call link, a link back to Google Calendar, and the description as plain text.
  Credentials are redacted like everything else. The record's date is the event's start, so
  retention rules by age (Operations → Retention) apply to past events.
- **Staying current:** every sync reads events changed since the last one; once a day, the whole
  window again (events that slid into it unchanged); a known event that look didn't return (moved out of the
  window, or deleted) is fetched by ID. A changed event updates its record, and its date when it is
  rescheduled; a cancelled one is archived (and made active again if it is reinstated). All-day events
  begin and end at midnight in the calendar's own time zone.
- **Private by default:** events are tagged `owner-only`, so your own apps (ChatGPT, Codex) can read
  them but bots can't, nor anything built on them. Tick **Bots may read** for a calendar to let bots
  read its events under their own policies.
- **Today** shows events under way or in the next day and a half.
- A sign-in made before Calendar was added doesn't include it: **Disconnect Google**, then **Sign in
  with Google** again (your label, folder and calendar choices are kept for the same account).
