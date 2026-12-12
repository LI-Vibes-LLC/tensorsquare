# Digests, project briefs and project names

TensorBank keeps long histories navigable with two kinds of AI-written record, both written by
ChatGPT (GPT-6.1 Sol) through the scheduled "do all pending TensorBank work" task. Both are queued
hourly by the server and appear in the Library as unreviewed derived records.

## Digests

Every record of 6,000 characters or more (mostly Claude Code session transcripts) gets a
**digest**: its outcome, decisions, what was done and verified, and open items
(`playbooks/digest.md`).

- A record up to 100,000 characters is digested in one work item.
- A longer one is digested in **parts** (100,000 characters each, cut between messages), then the
  parts are **combined**. Parts are kept archived: readable by id, not searched.
- When a record changes (a session grows), only parts whose text changed are written again, at
  most once a day per record. The new digest supersedes the old one.
- Fetching a long record (search's `fetch`) starts with a pointer to its digest.
- A session that started outside a project folder has no project; its digest names the project
  it was about.

## Project briefs

Each project with two or more records gets a **brief** (`playbooks/brief.md`): the current state,
decisions in force, open items, and **baselines** (earlier plans the project has moved past), each
claim dated and cited. It is written from the project's digests (not raw transcripts), decisions,
notes and imported memories, plus the previous brief for continuity. It waits until the project's
digests are done, is rewritten when the project's records change (at most daily), and supersedes
the previous brief. Bot inbox projects get none. The Projects screen links each project's brief.

Bot indexes now start from briefs, then digests, then other summaries.

## Project names

Collectors used folder names as project names; `system32` (sessions started in the Windows
folder) is not a project. Now:

- The Claude Code collector names a session's project after its git repository (a worktree counts
  as its main repository) and gives none for system and home folders.
- The server maps arriving names through **aliases**. Folder names such as system32, tmp and
  desktop map to no project (migration 20 also cleared them on existing records).
- **Projects → Rename** renames a project, merges it into another, or moves its records to no
  project. Bot policy rules naming it follow; the old name becomes an alias, so records arriving
  under it later land in the right place. The aliases are listed at the bottom of the screen.
