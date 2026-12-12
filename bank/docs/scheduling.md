# Schedules

**Operations → Schedules** lists everything TensorBank does on a timetable: its own jobs (built in) and
the wakes you add. For each it shows when it runs, when it runs next, and how its last run went.

## Time zone and quiet hours

**Settings → Time and quiet hours** sets the bank's time zone (UTC until you choose one). Schedules
keep wall-clock times in it, so a 06:00 briefing stays at 06:00 when the clocks change. On the night
the clocks go forward, a time that doesn't exist runs that far past the change (02:30 runs at 03:30);
on the night they go back, a repeated time runs once, the first time. A schedule can have its own time
zone.

During quiet hours (22:00 to 07:00 in the bank's time zone, whatever zone a schedule keeps, unless you change or
turn them off) scheduled wakes wait until
they end. TensorBank's own jobs still run.

## A schedule

- **When:** every so many minutes (5 minutes to a week, counted from the last run); at a time of day,
  every day or on chosen weekdays; or a cron rule of five fields (minute, hour, day of month, month,
  day of week, e.g. `0 6 * * 1-5`). A cron rule that names both a day of the month and a weekday runs
  on either, as cron does.
- **A missed run:** when a run fell due while TensorBank wasn't running, it is **caught up once**
  when it comes back (however many were missed) or **skipped**. The run list says which.
- **Jitter:** up to so many seconds are added at random to each run (wakes: 5 minutes unless you
  change it), so wakes don't all land on the minute.
- **Runs a day:** at most so many in a calendar day in the schedule's time zone; a run past the limit is recorded as
  skipped.
- **Run now** runs it at once, whatever its timetable; its next planned run stays.
- **Pause** stops its future runs (resumed, it runs from its next time after now; missed ones aren't
  caught up). Built-in schedules can be paused, retimed and run now, not removed.

Schedules are kept with their next run, so they survive restarts, and each run is claimed before it
starts, so none runs twice.

## Built-in schedules

| Schedule | Default | Does |
| --- | --- | --- |
| Queue AI work | every hour | Queues digests, contradiction checks, bot indexes, commitments and voice guides. |
| Refresh project briefs | every hour | Queues a project's brief when what it is written from changed, at most once a day each ([Project briefs](briefs.md)). |
| Check watched questions | every hour | [Watching](watching.md). |
| Learn from corrections | daily at 06:30 | Shows the day's lessons and sends a batch of your corrections to ChatGPT ([Lessons](lessons.md)). |
| Morning briefing | daily at 06:00 | [Briefings](briefings.md). |
| Weekly review | Mondays at 06:00 | [Briefings](briefings.md). |

## Waking an agent on a schedule

**Wake an agent on a schedule** wakes one of your app connections (ChatGPT, Claude Code, Codex…) at
the times you set, through a **route**:

- **Signed webhook:** one of the webhooks under Operations → Workers → Wake a worker
  ([Waking a worker](triggers.md)), for that same connection. The body carries counts and names only
  (`"event": "tensorbank.wake"`, with the schedule's id).
- **MCP Events:** sent as a `schedule.fired` event to the connection's event subscriptions (a ChatGPT
  Work chat or dot that subscribed: [MCP Events](events.md)). With no live subscription, the run fails
  and says so.
- **No wake:** nothing is sent; the agent sees the work the next time it asks for it (a ChatGPT
  scheduled task, the PC worker). The run is still followed, so you see whether it came.

Each route shows how far it is proven: **live-verified** (seen working against the real service),
**contract-tested** (proven against a stand-in in the tests; it becomes live once your receiver has
answered), or **untested**.

By default a wake goes only when work waits for the connection, and not while one of its runs is still
under way. **Items a run** limits how many items the agent is handed in that run; past it, it is told
the rest waits for the next run.

### What a run says

A wake's run is reported as it went, never as more:

| State | Means |
| --- | --- |
| wake sent | The wake went out; not answered yet (a failed attempt is tried again after 1, 5 and 15 minutes). |
| delivered | The receiver answered 2xx. The agent hasn't taken any work yet. |
| waiting for the agent | No-wake route: nothing was sent; waiting for the agent to ask. |
| started | The agent was handed work in this run. |
| finished | It stopped taking work: nothing was left waiting, or nothing happened for 30 minutes. Says how many items it handed out and how many of those were accepted. |
| failed | The wake was never delivered (the receiver refused it, or every attempt failed), or the connection is gone. |
| no-show | Delivered (or waiting), but no work was taken in the time set after delivery (60 minutes, 12 hours for no wake). |
| skipped | Not run: nothing waited, a run was under way, the daily limit was reached, AI work is paused, or it was missed and the schedule skips missed runs. |
| stopped | You stopped it. |

**Stop this run** ends a run under way: its connection is handed no more work until the schedule's
next run (or a day, or **Allow work again**). TensorBank can't halt an agent mid-task, so one already
working may still finish what it took.

## Wake-up history

Every attempt to wake an agent, from a schedule or a webhook trigger: when, which connection, why,
the route, the attempt, and its outcome (sending, delivered, failed, retrying with the time of the next
try, given up, or cancelled). A wake keeps one id over all its attempts. Each attempt is recorded before
it is sent, so one cut short by a restart is tried again. Before every attempt the wake must still be
wanted: while AI work is paused it waits (no attempt is used up); it is cancelled when its connection is
disabled or removed, its run stopped, its schedule removed, or its webhook turned off or moved to
another connection. (A webhook a schedule uses can't be moved to another connection.)

## For embedders

Every wake goes through one interface (`apps/server/src/wake.ts`). `setWakeDispatcher` replaces how
wakes are delivered (TensorSquare routes them through its own wake queue); the log, the retries and
the run states stay. `registerWakeRoute` adds a route; `registerScheduleKind` (scheduler.ts) adds a
kind of built-in job.
