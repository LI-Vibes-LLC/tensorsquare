# Doc Press

Doc Press keeps a document (a user guide, a technical document) up to date with a code repository on GitHub.

## How it works

1. **Make a press** (sidebar → Doc Press → New press):
   - the repository and branch;
   - the starting document, as a file in the repository (read at the branch's latest commit) or pasted Markdown;
   - when to press: each new release, each new tag, or only when you press.

   The document is kept as **version 1**, up to date with that commit.
2. **A release is pressed** when it appears (checked every 15 minutes) or when you press **Press now** (everything on
   the branch since the version in use). TensorBank reads what changed from the version's commit to the release
   (GitHub's compare) and keeps it as a **release record**:
   - every commit (short id, date, author, message);
   - the issues and pull requests the messages name;
   - every file changed;
   - the changes themselves for the files the press reads.

   Tests, lockfiles, built and generated files and images are left out by default; change the patterns on the press.
3. **Your AI worker does the work** (task `doc-press`). It reads the document and the release, and proposes edits
   **section by section**. Each edit rests on at least one commit or `#number` of the release, and TensorBank refuses
   any that names one the release doesn't have. The worker also writes a **change brief**: what changed in the document
   and why. TensorBank applies the edits itself, so nothing outside the edited sections changes.
4. **You decide.** The proposed version shows with its brief and the differences, line by line.
   - **Accept:** it becomes the version in use. The previous version is kept, superseded (shown *stale*), and the press
     is up to date with the release.
   - **Reject:** the proposal is archived and the press stays where it was. Pressing again redoes the release.

   You can edit the proposal in the Library before accepting it. A release that needs no change to the document (only
   internal changes) moves the press on by itself, with a brief saying why.

Every version, brief and release is a record, so they appear in the Library and in search, can be cited, and follow
your deletion and retention rules. If the version in use is deleted, start the press again from a file.

Doc Press follows the **doc-press** source in Sources: turned off or paused there (or collection paused in Settings),
nothing is read or stored. A check GitHub answers after you change the press (its patterns, pausing it) or disconnect
GitHub stores nothing. Accepting a proposal is refused if you edited the version in use after it was written (reject
it and press again), or if the proposal changed since you opened it.

## GitHub access

Doc Press uses the GitHub token from Import → GitHub. Besides what issues and pull requests need, it must be able to
read the repository's contents (a fine-grained token's **Contents: read**). The press shows GitHub's refusal if it
can't.

## Limits

| What | Limit |
| --- | --- |
| Presses | 20 |
| A document | 300,000 characters |
| A heading in a document | 2,000 characters (so every section can be named by an edit) |
| A new heading an edit writes | 300 characters |
| One file's changes shown in a release | 6,000 characters (the rest is noted) |
| A release record | 150,000 characters (files beyond it are listed by name) |
| Edits per proposal | 60 |

GitHub's compare lists at most 250 commits and 300 files; press more often for very large releases.
