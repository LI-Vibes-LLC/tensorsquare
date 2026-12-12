# Repeatable jobs

When a run goes well (a question you asked, a project's brief), you can **make it repeatable**: TensorBank keeps it as
a job that runs again on a schedule.

## Making one

- In **Ask**, an answered question has **Make this repeatable**.
- On a project's page, the brief card has **Make this repeatable**.

The job keeps what the run did (the question and its project, or the project whose brief it refreshes), the
connection that did the work, and its own schedule: weekly, Monday at 08:00, until you change it in **Operations →
Schedules**.

## The standing grant

A job runs **only within the grant you give it** in **Operations → Jobs**: so many runs, until a day (at most a year
ahead). Without one, or once it is used up or past its day, each run is refused (and says so). **Withdraw** ends it at
once.

Nothing you approved before carries over: what each run writes is a new answer or brief, unreviewed until you review
it, whatever you thought of the run it came from.

A run is also refused while a connection it needs isn't active, and skipped while its last run is still open, or when
there is nothing to do (no records match its question now, the brief is up to date).

## What a job records

- **Versions.** Editing what a job does (its question) makes a new version; the old ones are kept, and each run says
  which version it ran.
- **Parameters.** A question may name `{parameters}`, each with a default (for example `What did {client} decide?`).
  **Run now** can give other values for that run.
- **Completion criteria.** A run is **met** when its work is done within its deadline (24 hours by default), and
  **missed** if it isn't, or was withdrawn.
- **Budget.** The grant's runs, and the schedule's runs a day.

## Export

**Export** saves a job's definition and every version as a file (connections by name; never this bank's grant, runs or
schedule). There is no workflow language and no branching: a job is one step, the same each time. TensorSquare's
multi-agent templates are its own.

## Deleting and restoring

Renaming a project carries the jobs limited to it to its new name (a new version); moving its records to no project
suspends them and withdraws their grants. A job's words never name a record by its id (an export would carry this bank's
ids). Each run shows its deadline and links to what it wrote.

Deleting a record takes out of every job's question, name and schedule name (in every version) the words that quoted
it; a job whose project a deletion took is suspended and its grant withdrawn (never run over every project); a job left without its
question is refused until you give it another. After a restore, a job's grant is never more than either bank gave it.
