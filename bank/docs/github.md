# GitHub

**Import → GitHub** collects issues and pull requests, with their comments, from repositories you
choose. Each one becomes a record (source `github`, type `issue` or `pull_request`, tagged `github` and
`issue`/`pull-request`), titled `owner/repo#123: title`, in a project named after the repository unless
you set one. A record is updated (a new revision) when its issue changes.

## Setting it up

1. On GitHub: **Settings → Developer settings → Fine-grained tokens → Generate new token**. Choose
   the repositories, and give read-only access to *Issues*, *Pull requests* and *Metadata*. Add
   *Contents* (read-only) too if [Doc Press](doc-press.md) will read these repositories' releases and docs.
2. Paste the token into the card and **Save token**. TensorBank checks it with GitHub (`/user`),
   then stores it sealed under the connector key. It is never shown again or logged. **Remove**
   deletes it, and the records already collected stay.
3. Choose repositories from the list the token can read and **Collect**. For each one you can turn
   issues, pull requests, or the whole repository off. **Stop** removes the repository; its records
   stay.

## How it runs

The GitHub source runs as often as its rule in Sources says (every 30 minutes by default, at most every
10). **Sync now** runs it at once. Each run reads what changed since the last complete scan, newest
change first, fetching up to 100 issues or pull requests per repository; an unfinished scan carries on
next run, and the checkpoint moves only once a scan is complete, so an issue edited mid-scan is never
skipped. Comments are read
up to 300 per item, each cut to 4,000 characters; bodies are redacted before they're stored. The
rule's projects, smallest kept size, default tags, privacy and review state apply as for any source.
A refused token stops the run and shows under Alerts.
