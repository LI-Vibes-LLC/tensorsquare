import type { DB } from './db/db.js';
import { ingestSourceItem } from './records.js';
import { createWorkItem } from './work.js';

// Fictional records for testing the ChatGPT plugin. Always flagged is_fixture=1, titled [FIXTURE],
// and removable with `tensorbank fixtures:clear`. Never mix real data in here.
const FIXTURES: { group: string; title: string; type: string; body: string }[] = [
  {
    group: 'lantern-meetings',
    title: '[FIXTURE] Project Lantern kickoff notes',
    type: 'note',
    body: `# Project Lantern kickoff

Attendees: Priya (design), Marco (engineering), Lee (ops).

- Goal: ship a lightweight status page for the fictional Lantern service by the end of Q1.
- Marco proposed a static site rebuilt every five minutes instead of a live dashboard.
- Lee asked for an incident banner that ops can toggle without a deploy.
- Decision: start with the static site; revisit live updates after launch.
- Open question: who owns the incident banner copy?`,
  },
  {
    group: 'lantern-meetings',
    title: '[FIXTURE] Project Lantern design review',
    type: 'note',
    body: `# Lantern design review

Priya showed two layouts. The team picked the single-column layout because it reads well on phones.

- The incident banner sits above the fold and uses the warning color only during incidents.
- Marco confirmed the five-minute rebuild keeps hosting costs under $5 a month.
- Lee will write the banner copy guidelines, which closes the ownership question.
- Action: Priya to deliver final mockups by Friday.`,
  },
  {
    group: 'lantern-meetings',
    title: '[FIXTURE] Project Lantern launch retro',
    type: 'note',
    body: `# Lantern launch retro

The status page launched two days late because DNS propagation took longer than expected.

- What went well: the incident banner was used once during launch week and worked as intended.
- What to improve: add a DNS checklist to the launch template.
- Users asked for email alerts; the team agreed to scope them next quarter.
- Marco noted the static rebuild never missed a cycle.`,
  },
  {
    group: 'tide-research',
    title: '[FIXTURE] Tide app competitor scan',
    type: 'research',
    body: `# Competitor scan for the fictional Tide app

- Three competitors offer tide charts; only one shows sunrise and sunset on the same screen.
- Two competitors require an account before showing any data, which reviewers dislike.
- Average rating across competitors is 4.1 stars; the most common complaint is ads covering the chart.`,
  },
  {
    group: 'tide-research',
    title: '[FIXTURE] Tide app user interviews',
    type: 'research',
    body: `# Tide user interviews (5 fictional participants)

- Four of five check tides before surfing or fishing, usually the night before.
- Participants want a widget that shows the next high and low tide at a glance.
- Two participants said they would pay a small one-time fee to remove ads.
- Nobody wanted social features.`,
  },
  {
    group: 'tide-research',
    title: '[FIXTURE] Tide app pricing notes',
    type: 'research',
    body: `# Tide pricing notes

- Proposed model: free with a single banner ad, plus a $4.99 one-time upgrade that removes ads and unlocks the widget.
- Subscription pricing was rejected because interviewees disliked recurring fees for a simple utility.
- Risk: a one-time price limits long-term revenue; revisit after six months of sales data.`,
  },
];

export function fixturesPresent(db: DB): boolean {
  return db.prepare('SELECT 1 FROM records WHERE is_fixture = 1 LIMIT 1').get() !== undefined;
}

/** Creates the fixture records once, then queues one summarize work item per group on every call. */
export function seedFixtures(db: DB): { createdRecords: number; workItems: string[] } {
  return db.transaction(() => {
    let createdRecords = 0;
    if (!fixturesPresent(db)) {
      for (const [i, f] of FIXTURES.entries()) {
        ingestSourceItem(db, {
          source: 'fixture',
          sourceRef: `${f.group}/${i + 1}`,
          type: f.type,
          title: f.title,
          project: f.group,
          bodyMd: f.body,
          tags: ['fixture', f.group.split('-')[0]!],
          isFixture: true,
        });
        createdRecords++;
      }
    }
    const groups = db
      .prepare(
        "SELECT project AS grp, json_group_array(id) AS ids FROM (SELECT * FROM records WHERE is_fixture = 1 AND kind = 'source' ORDER BY source_ref) GROUP BY project",
      )
      .all() as { grp: string; ids: string }[];
    const workItems = groups.map((g) => createWorkItem(db, 'summarize', JSON.parse(g.ids), true));
    return { createdRecords, workItems };
  })();
}

/** Removes every fixture record, derived fixture output and fixture work item. */
export function clearFixtures(db: DB): { records: number; workItems: number } {
  return db.transaction(() => {
    const workItems = db.prepare('DELETE FROM work_items WHERE is_fixture = 1').run().changes;
    const records = db.prepare('DELETE FROM records WHERE is_fixture = 1').run().changes;
    return { records, workItems };
  })();
}
