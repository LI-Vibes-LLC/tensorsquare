import { describe, expect, it } from 'vitest';
import { BRIEFING_TASK, latestBriefings, scheduleBriefings } from '../src/briefings.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal } from '../src/principals.js';
import { ingestSourceItem } from '../src/records.js';
import { nextWork, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

describe('briefings', () => {
  it('queues a morning briefing once a day after the hour (and a weekly review on Mondays) when something changed', () => {
    const { db } = makeDeps();
    const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const pb = loadPlaybook(PLAYBOOKS_DIR, BRIEFING_TASK);
    const monday = new Date('2026-10-26T11:00:00Z');
    db.prepare('UPDATE records SET updated_at = updated_at').run();
    expect(scheduleBriefings(db, monday)).toEqual([]); // nothing changed
    const rec = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'b1', type: 'note', title: 'Acme call', bodyMd: 'Agreed the renewal at 12k.' }).recordId;
    db.prepare("UPDATE records SET updated_at = '2026-10-26T08:00:00.000Z' WHERE id = ?").run(rec);
    expect(scheduleBriefings(db, new Date('2026-10-26T09:00:00Z'))).toEqual([]); // before the hour
    expect(scheduleBriefings(db, monday)).toHaveLength(2); // morning + weekly (a Monday)
    expect(scheduleBriefings(db, monday)).toEqual([]); // once a day
    const items = nextWork(db, pb, 1).items;
    expect(items[0]!.params).toMatchObject({ kind: expect.stringMatching(/morning|weekly/), date: '2026-10-26' });
    for (const w of nextWork(db, pb, 1).items.concat(nextWork(db, pb, 1).items).slice(0, 1)) {
      expect(
        submitResult(db, pb, chatgpt, { work_id: w.work_id, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'Morning briefing: 2026-10-26', summary_md: `## Needs you\n- Renewal agreed at 12k [${rec}].` }).status,
      ).toBe('accepted');
    }
    const latest = latestBriefings(db);
    expect(latest.morning ?? latest.weekly).toBeTruthy();
  });
});
