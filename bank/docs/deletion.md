# Deleting records

**Delete** (on a record, or for many at once in the Library's bulk actions) is for data you no longer
want kept. It is different from the gentler choices:

| Action | What happens |
| --- | --- |
| **Archive** | The record stays, out of the way. You can bring it back. |
| **Pause a source** (Sources) | Nothing new arrives from it; what is stored stays. |
| **Delete** | The record and its content go for good, as below. |

When you delete a record:

1. **At once:** it disappears from search, the Library, exports, every app and bot, and anything built on it
   (summaries, answers, digests) becomes unreadable to apps and bots and is marked stale.
2. **Within moments** (if it fails, retried hourly a few times, then daily, never given up; choosing Delete again retries at once): its text and title, every earlier version, tags, search
   entries, vectors, people mentions (with the names and quotes it gave People; a person only it mentioned goes,
   and one still mentioned elsewhere keeps only the names other records use), commitments taken from it, watch hits on it, the copies of its title and text in queued and finished AI work, and its
   original files (unless another record shares them; deleted only when no backup is running) are removed.
3. **A tombstone stays:** no content, just enough to know that source item was deleted, so the next collection
   doesn't bring it back. To let the source send it again, use **Allow re-import** (Settings → Deletions). Drive reads
   the file again at its next sync; the PC collector sends the session again at its next run (collector 1.3.6 and later);
   Gmail, Calendar and GitHub items come back when they next change at the source.

Copies in backups remain until those backups age out (the newest 14 nightly backups are kept by default).
Restoring a backup made before a deletion makes the deletion again (Restore from a backup, under Operations → Data care → Backups and restore).

Settings → Deletions shows what is pending, done or failed.
