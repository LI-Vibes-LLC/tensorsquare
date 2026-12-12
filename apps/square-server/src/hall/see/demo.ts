import type { DB } from '../../db.js';
import { DAY_MS, utcDay } from '../ingest.js';
import type { DemoAgents } from '../demo.js';

// The demo Square's H1 numbers (dev/demo-hc.mjs only; never a real Square), on top of H0's seeded traffic (hall/demo.ts):
// TensorBank reads and saves per agent and day (memory traffic), wake-ups to Grok (some failing), and when the owner first
// had most held messages on screen (attention). The loops come from H0's ping-pong pair, found by the ingest. SYNTHETIC
// and deterministic.

export function seedSeeDemo(db: DB, a: DemoAgents, now: number, days = 28): void {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const between = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo));
  const bank = db.prepare('INSERT INTO hall_bank_days (day, agent_id, reads, saves) VALUES (?, ?, ?, ?) ON CONFLICT(day, agent_id) DO UPDATE SET reads = reads + excluded.reads, saves = saves + excluded.saves');
  const wake = db.prepare('INSERT INTO hall_agent_days (day, agent_id, wake_attempts, wake_failures) VALUES (?, ?, ?, ?) ON CONFLICT(day, agent_id) DO UPDATE SET wake_attempts = wake_attempts + excluded.wake_attempts, wake_failures = wake_failures + excluded.wake_failures');
  db.transaction(() => {
    for (let d = days; d >= 0; d--) {
      const day = utcDay(now - d * DAY_MS);
      bank.run(day, a.fable, between(4, 14), between(0, 3));
      bank.run(day, a.codex, between(1, 6), 0); // reads only: its ping-pong with ChatGPT brings nothing new (H2)
      if (d % 2 === 0) bank.run(day, a.claudeCode, between(2, 8), between(1, 4));
      if (d % 3 === 0) bank.run(day, a.digest, between(3, 9), 1);
      const tries = between(2, 6);
      wake.run(day, a.grok, tries, d % 6 === 0 ? between(1, tries) : 0);
    }
    // Attention: most held messages were on screen a few minutes to an hour after they began waiting; some never were
    // (decided from a notification, say).
    const rows = db.prepare("SELECT message_id, recipient_id, wait_from_ms, decided_ms FROM hall_owner_time WHERE item = 'held_message' AND seen_ms IS NULL").all() as { message_id: string; recipient_id: string; wait_from_ms: number; decided_ms: number }[];
    const set = db.prepare('UPDATE hall_owner_time SET seen_ms = ? WHERE message_id = ? AND recipient_id = ?');
    for (const r of rows) {
      if (rnd() < 0.2) continue;
      const before = between(1, 12) * 60_000 + between(0, 59) * 1000;
      set.run(Math.max(r.wait_from_ms, r.decided_ms - before), r.message_id, r.recipient_id);
    }
  }).immediate();
}
