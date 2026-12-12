# Morning briefing and weekly review

Every morning (06:00 in the bank's time zone, Settings → Time and quiet hours; change the time or the
days under **Operations → Schedules**), if anything changed in the past day, TensorBank queues a
**morning briefing** for ChatGPT's next scheduled run; on Mondays also a **weekly review** of the past
seven days. Each is for the day it fell due on in that time zone, and a briefing missed while
TensorBank was down is queued once when it comes back ([Schedules](scheduling.md)). ChatGPT writes them from
the records added or changed (long ones as their digests), the open commitments due soon, and your
watched questions (playbook `playbooks/briefing.md`): what needs you first, then what moved forward by
project, every point cited.

The latest briefing opens **Today** (Read it all to expand it), with a link to the latest weekly
review. Each new one supersedes the previous one of its kind. They are ordinary AI-written records:
unreviewed until you confirm them, readable by apps and bots only where every record they were
written from is. Briefings are tagged `owner-only` (they repeat your watched questions), so bots never
see them; and a briefing cites the records its commitments came from, so a connection you limited is
handed or shown one only if it may read those too.