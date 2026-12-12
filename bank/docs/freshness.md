# Freshness in search

Search ranks by relevance first. Among relevant results, fresher information ranks higher: an old record
that matches exactly still beats a fresh one that barely matches (freshness changes a score by at most 30%).

**How old a record is** is reckoned from when its information last changed at its source (or was created),
or a later time you confirmed it. Importing, indexing or reading it never makes it younger. A record with no
date of its own shows *date unknown* and counts as neither fresh nor stale.

**Classes** (how quickly a record counts as old):

| Class | Half-life | Default for |
| --- | --- | --- |
| Fades fast | 14 days | Gmail threads, calendar events |
| Ordinary | 90 days | Everything else |
| Doesn't fade | — | Your own confirmed notes, and confirmed decisions, preferences, facts |

Change the half-lives in **Settings → Freshness**, a source's class in **Sources**, and one record's class
(or a *valid until* date, after which it counts as expired) on the record. Freshness is shown on each
search result and record.

**As of a date** (Library filter; `as_of` in `tensorbank_context`): only what existed then, superseded
records included, with freshness reckoned from that date. A record changed since is matched and shown by its text
of that date (its newest version by then, timed by the source's own modification time where it sent one), matched
by the keyword index's rules (words, stems, phrases, prefixes): a word added later doesn't find it, an excluded word
(`-word`) in that text leaves it out, and its title, passage and context pack excerpt are the earlier ones. Gmail threads and
Calendar events changed since are left out of an as-of context pack (apps may read them only as they are now).
A record the bank first collected after the date, but known changed at its source since then, has no text of that
date here and is left out of as-of results. Freshness as of a date is reckoned from the version shown (and a
verification only if it came by then). Search by meaning is off for as-of searches (vectors hold today's text). Two
limits: the keyword index holds today's text, so a record whose matching words were *removed* since may be missed;
and project, type and tags have no history, so they are today's.
