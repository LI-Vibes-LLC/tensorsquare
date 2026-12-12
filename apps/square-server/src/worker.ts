import { createHash, randomUUID } from 'node:crypto';
import { CONVERSATION_LIMITS, isSquareError, type A2AMessage, type ErrorCode } from '@tensorsquare/contracts';
import { findSecrets, redactSecrets } from '@tensorsquare/policy';
import { a2aCall, A2ACallError } from './a2a/client.js';
import { outboxSink } from './history.js';
import { reconcileEffects } from './connections/connections.js';
import { queueRoadDeliveries, refreshRosters, sendRoadOutbox } from './roads/roads.js';
import { deliveryToken, getPrincipal, type Principal } from './principals.js';
import { pruneExports } from './backup/export.js';
import { dailyBackup } from './backup/backups.js';
import { sweepUnreferencedBlobs } from './work/artifacts.js';
import type { Square } from './square.js';
import { cleanupWakes, queueWakes, sendWakes } from './wake/wake.js';
import { recordLoop, recordTask } from './ops/metrics.js';
import { syncCommons, syncImpressions } from './presence/commons.js';
import { syncBankGoogle } from './bank/google.js';
import { syncBankPause } from './bank/pause.js';
import { syncBankTimeZone } from './bank/timezone.js';
import { runSchedules } from './schedule/schedules.js';
import { syncFeeds } from './feeds/feeds.js';
import { runMonitor } from './presence/monitor.js';
import { runHallIngestPaced } from './hall/ingest.js';
import { runHealth } from './hall/health/weekly.js';
import { runHallShape } from './hall/shape/loops.js';
import { runBenchPass } from './hall/bench/runs.js';
import { benchThreadClosed } from './hall/bench/sendcheck.js';
import { ownerPrincipalId } from './auth/owner.js';
import { applyIntakeRetention } from './intake/intake.js';
import { planPass } from './plan/worker.js';

// The worker process. Separate loops, so nothing slow holds up anything else:
//  - maintenance, every second: seal and ship history to custody, the daily checkpoint, request sweeps;
//  - retention, hourly in its own loop (it waits on Bitcoin block checks);
//  - agents: pushes to agents' own A2A endpoints, polling their long-running tasks, cancelling the remote tasks of
//    removed agents, and taking their answers through the pipeline (kept durably until admitted);
//  - schedules, and wake-ups, each in a loop of its own (broad QC4-4: a slow endpoint never makes a run late);
//  - timestamps: the hourly public stamp and upgrading pending proofs, within a time budget;
//  - presence: the answer-engine monitor when a round is due, and the directory's impressions hourly.
// It shares square.db and history.db with the server (SQLite WAL) and is the only process that pushes; a lease on
// the delivery row keeps a restart from sending one twice at once.

const RETENTION_EVERY_MS = 60 * 60 * 1000;
/** How long a loop busy with one pass still counts as running (QC48-5): longer than a monitor round can take (40 min). */
const BUSY_MAX_MS = 45 * 60_000;
/** Refusals worth retrying: the answer is kept and offered again later. Anything else is final. */
const TRANSIENT: readonly ErrorCode[] = ['CUSTODY_LAG', 'RATE_LIMITED', 'PAUSED'];
/** At most this many parts in an agent's answer; more is refused rather than cut. */
const MAX_PARTS = 64;
/** A push batch starts no new push after this long (broad QC4-4); a call already out keeps its own 15 s deadline. */
export const PUSHES = { batchMs: 60_000 };

export interface TickReport {
  sealed: number;
  shipped: number;
  pushed: number;
  polled: number;
  answers: number;
  cancellations: number;
  expired: number;
  stamped: boolean;
  retention: { pruned: number; refused?: string } | null;
  /** The Bank's agents were brought up to date (bank/link.ts syncPrincipals). */
  bankSynced: boolean;
  /** History summaries filed in the Bank. */
  summariesFiled: number;
  /** Deliveries handed to the Road outbox, and outbox items sent. */
  roadQueued: number;
  roadSent: number;
  /** Wake-ups answered by agents' addresses (B9). */
  woken: number;
  errors: string[];
}

type TaskResult = 'skipped' | { failed: string };

function emptyReport(): TickReport {
  return { sealed: 0, shipped: 0, pushed: 0, polled: 0, answers: 0, cancellations: 0, expired: 0, stamped: false, retention: null, bankSynced: false, summariesFiled: 0, roadQueued: 0, roadSent: 0, woken: 0, errors: [] };
}

type Extracted = { ok: true; text: string; needsInput: boolean; decline: boolean } | { ok: false; why: string } | null;

export class Worker {
  readonly #sq: Square;
  #lastRetention = 0;
  #stopping = false;
  // Each task's last outcome as recorded (ops/metrics.ts), while running as the worker process (run()).
  #recording = false;
  #commonsAfter = 0;
  readonly #outcomes = new Map<string, boolean>();

  constructor(sq: Square) {
    this.#sq = sq;
  }

  // A task says 'skipped' when this pass didn't really try (it waits out a backoff), or { failed } when it ran without
  // throwing yet didn't do its job (retention refused): neither is a success (QC34-4).
  async #attempt(report: TickReport, what: string, fn: () => Promise<void | TaskResult> | void | TaskResult): Promise<void> {
    try {
      const r = await fn();
      if (r === 'skipped') return;
      if (r && typeof r === 'object') {
        report.errors.push(`${what}: ${r.failed.slice(0, 200)}`);
        return this.#outcome(what, r.failed.slice(0, 200));
      }
      this.#outcome(what, null);
    } catch (e) {
      const msg = e instanceof Error ? e.message.slice(0, 200) : 'failed';
      report.errors.push(`${what}: ${msg}`);
      this.#outcome(what, msg);
    }
  }

  /**
   * A task's outcome, kept until the task itself runs again (QC33-10): a pass that skips it (retention between its hourly
   * runs, say) never clears a failure. Written on a failure and when a task first succeeds or recovers.
   */
  #outcome(what: string, error: string | null): void {
    if (!this.#recording) return;
    if (error === null && this.#outcomes.get(what) === true) return;
    this.#outcomes.set(what, error === null);
    try {
      recordTask(this.#sq.db, what, this.#sq.now(), error);
    } catch {
      this.#outcomes.delete(what);
    }
  }

  /** History to custody only (the closed phase of a cutover). */
  async custody(report = emptyReport()): Promise<TickReport> {
    const sq = this.#sq;
    await this.#attempt(report, 'custody', async () => {
      report.sealed += sq.journal.sealDue().length;
      report.shipped += await sq.journal.shipPending();
      await sq.journal.checkpoint();
    });
    return report;
  }

  /** History and housekeeping: never waits on an agent or a calendar. */
  async maintain(report = emptyReport()): Promise<TickReport> {
    const sq = this.#sq;
    await this.#attempt(report, 'custody', async () => {
      report.sealed += sq.journal.sealDue().length;
      report.shipped += await sq.journal.shipPending();
      await sq.journal.checkpoint();
    });
    await this.#attempt(report, 'requests', () => {
      report.expired += sq.sweepRequests().expired;
    });
    await this.#attempt(report, 'effects', () => {
      // Changes left running by a process that stopped: unknown, never run again (QC16-18).
      reconcileEffects(sq);
    });
    return report;
  }

  /**
   * Retention (hourly): condensing and expiring history past its 30 days. Its own loop: it verifies the range first,
   * Bitcoin block checks included, and that network wait must never hold up sealing and shipping (QC13-2).
   */
  async retention(report = emptyReport()): Promise<TickReport> {
    const sq = this.#sq;
    if (sq.now() - this.#lastRetention >= RETENTION_EVERY_MS) {
      await this.#attempt(report, 'retention', async () => {
        const r = await sq.journal.applyRetention(outboxSink(sq.db));
        // A summary covers a bounded batch: while there is a backlog, the next pass takes the next batch (QC6-5).
        if (r.pruned === 0) this.#lastRetention = sq.now();
        report.retention = { pruned: r.pruned, ...(r.refused ? { refused: r.refused } : {}) };
        if (r.refused) return { failed: r.refused };
      });
      // Exports are kept a day, whether or not another is made (QC22-13).
      await this.#attempt(report, 'exports', () => {
        pruneExports(sq);
      });
      // A backup a day (B10, backup/backups.ts).
      await this.#attempt(report, 'backup', async () => {
        // Verified whole, its history too (M1-5), before any older one is removed; one that doesn't verify is reported.
        const r = await dailyBackup(sq);
        if (r && !r.verified) return { failed: `the new backup ${r.backup.id} doesn’t verify: ${r.problems[0] ?? ''}` };
      });
      // Finished wakes and ended subscriptions a week old (QC25-15).
      await this.#attempt(report, 'wakes', () => {
        cleanupWakes(sq);
      });
      // Artifact files nothing names (QC23-6).
      await this.#attempt(report, 'blobs', () => {
        sweepUnreferencedBlobs(sq);
      });
    }
    return report;
  }

  /**
   * Presence's own loop (QC48-5): the answer-engine monitor (B14), a round of up to 15 model calls when one is due, and
   * the directory's impressions (B15), read back hourly. Apart from retention, so neither waits behind the other, and a
   * withdrawal from the directory (its own loop) never waits behind either.
   */
  /**
   * The site intake's retention (B3, verify-15): a sweep that fails is a failed task, kept until one succeeds, with fixed
   * words (never a table name or what a visitor typed).
   */
  async intake(report = emptyReport()): Promise<TickReport> {
    await this.#attempt(report, 'intake', () => {
      try {
        applyIntakeRetention(this.#sq);
      } catch (e) {
        console.error(JSON.stringify({ level: 'error', msg: 'intake retention', error: e instanceof Error ? e.name : 'unknown' }));
        return { failed: 'website form retention failed' };
      }
    });
    return report;
  }

  /** The ChatGPT plan's pass (B2): one item at most per pass, under its own cross-process lock. */
  async plan(report = emptyReport()): Promise<TickReport> {
    await this.#attempt(report, 'plan', async () => {
      const r = await planPass(this.#sq);
      if (r.why === 'error') return { failed: 'the ChatGPT plan pass failed' };
      if (!r.ran) return 'skipped';
    });
    return report;
  }

  async presence(report = emptyReport()): Promise<TickReport> {
    const sq = this.#sq;
    await this.#attempt(report, 'monitor', async () => {
      // (No owner account yet: nothing to ask for.)
      const id = ownerPrincipalId(sq.db);
      const owner = id ? getPrincipal(sq.db, id) : null;
      if ((await runMonitor(sq, owner && owner.kind === 'owner' ? owner : null)) === null) return 'skipped';
    });
    await this.#attempt(report, 'impressions', async () => {
      if ((await syncImpressions(sq)) === 'unchanged') return 'skipped';
    });
    return report;
  }

  /**
   * Everything that talks to agents, one after another (tests and `worker:once`). The worker process (run) gives the
   * three parts loops of their own (broad QC4-4), so a slow A2A endpoint never makes a schedule's run late.
   */
  async network(report = emptyReport()): Promise<TickReport> {
    await this.pushes(report);
    await this.schedules(report);
    await this.wakes(report);
    return report;
  }

  /**
   * Agents' own A2A endpoints: their removed tasks cancelled, answers taken, what is due pushed (in a batch bounded in
   * time, PUSHES.batchMs), long-running tasks polled. A slow endpoint holds up only this loop.
   */
  async pushes(report = emptyReport()): Promise<TickReport> {
    const sq = this.#sq;
    await this.#attempt(report, 'cancellations', async () => {
      report.cancellations += await this.#cancelRemoteTasks();
    });
    if (!sq.paused()) {
      await this.#attempt(report, 'answers', async () => {
        report.answers += this.#admitAnswers();
      });
      await this.#attempt(report, 'push', async () => {
        report.pushed += await this.#pushDue();
      });
      await this.#attempt(report, 'poll', async () => {
        report.polled += await this.#pollRemoteTasks();
      });
    }
    return report;
  }

  /**
   * Schedules (B21): due runs give their agents notices (database work only), which the wake-ups then send. In a loop of
   * its own (broad QC4-4): no endpoint's slowness delays a run past its time (a 'skip' schedule would lose it as missed).
   */
  async schedules(report = emptyReport()): Promise<TickReport> {
    const sq = this.#sq;
    if (sq.paused()) return report;
    await this.#attempt(report, 'schedules', async () => {
      runSchedules(sq);
    });
    return report;
  }

  /** Wake-ups (B9, wake/wake.ts): queued when something new is waiting, sent signed, retried, never piling up. */
  async wakes(report = emptyReport()): Promise<TickReport> {
    const sq = this.#sq;
    if (sq.paused()) return report;
    await this.#attempt(report, 'wake', async () => {
      queueWakes(sq);
      report.woken += await sendWakes(sq);
    });
    return report;
  }

  /**
   * The Bank (on loopback), in its own loop so a slow or stuck Bank never delays agents or history: its agents kept the
   * Square's, paused or not (a disabled agent must be disabled there too), and the condensed history it keeps after the
   * Square's 30 days.
   */
  async bank(report = emptyReport()): Promise<TickReport> {
    const sq = this.#sq;
    if (!sq.bank) return report;
    // The Bank's Google link (bank/google.ts, B16), first: an unlink never waits behind the rest.
    await this.#attempt(report, 'bank google', async () => {
      if ((await syncBankGoogle(sq)) === 'unchanged') return 'skipped';
    });
    // The owner's time zone (bank/timezone.ts, B21): the Bank's briefings keep it.
    await this.#attempt(report, 'bank time zone', async () => {
      if ((await syncBankTimeZone(sq)) === 'unchanged') return 'skipped';
    });
    // The Square's pause (bank/pause.ts, B18): the Bank's own AI work stops with it.
    await this.#attempt(report, 'bank pause', async () => {
      if ((await syncBankPause(sq)) === 'unchanged') return 'skipped';
    });
    await this.#attempt(report, 'bank agents', async () => {
      report.bankSynced = (await sq.bank!.syncPrincipals(sq.db)) === 'synced';
    });
    await this.#attempt(report, 'bank summaries', async () => {
      report.summariesFiled += await sq.bank!.deliverSummaries(sq.db);
      // Summaries still waiting out a refusal: this pass didn't retry them, so it settles nothing (QC34-4).
      if (sq.db.prepare('SELECT 1 FROM bank_outbox WHERE delivered_at IS NULL AND attempts > 0 LIMIT 1').get()) return 'skipped';
    });
    return report;
  }

  /**
   * Public Feeds (feeds/feeds.ts, S0): each feed brought up to date with the Bank every five minutes (its records are
   * one a day), in a loop of its own so a removal never waits behind other work.
   */
  async feeds(report = emptyReport()): Promise<TickReport> {
    const sq = this.#sq;
    if (!sq.bank) return report;
    await this.#attempt(report, 'feeds', async () => {
      if ((await syncFeeds(sq, 5 * 60_000)) === 0) return 'skipped';
    });
    return report;
  }

  /**
   * TensorHall's record (hall/ingest.ts, H0), every minute: each state change the triggers marked folded into its hop,
   * new messages' hops, schedule runs, the day rollups; bounded batches from cursors. Numbers only. It runs whether the
   * Hall is on or off (spec Q5), and while the Square is paused: it is bookkeeping, not Hall work (none exists in H0).
   */
  async hall(report = emptyReport()): Promise<TickReport> {
    const sq = this.#sq;
    await this.#attempt(report, 'hall', async () => {
      const r = await runHallIngestPaced(sq);
      const health = runHealth(sq); // H2: the detectors and the weekly check, when due (Hall on, Square not paused)
      if (!r.messages && !r.marks && !r.scheduleRuns && !r.days && !r.pruned && !health.detected && !health.report) return 'skipped';
    });
    return report;
  }

  /**
   * TensorHall's plans at work (hall/shape/loops.ts, H3), every minute, only while the Hall is on and the Square isn't
   * paused (H-9): loop runs past their time or at their round cap ended (the owner told on Today), scheduled loops started.
   */
  async hallShape(report = emptyReport()): Promise<TickReport> {
    const sq = this.#sq;
    await this.#attempt(report, 'hall_shape', () => {
      const r = runHallShape(sq);
      if (!r.ended && !r.started) return 'skipped';
    });
    return report;
  }

  /**
   * TensorHall's bench (hall/bench/runs.ts, H4), every minute: runs started inside the test budget overnight, followed to
   * their end, graded, judged. Nothing while the Square is paused (H-9); with the Hall off, running runs stop.
   */
  async hallBench(report = emptyReport()): Promise<TickReport> {
    const sq = this.#sq;
    await this.#attempt(report, 'hall bench', async () => {
      const r = await runBenchPass(sq);
      if (!r.started && !r.ended && !r.asked && !r.graded) return 'skipped';
    });
    return report;
  }

  /** Roads (roads/roads.ts): deliveries for other Squares' agents into the outbox, the outbox sent, remote rosters kept current. */
  async roads(report = emptyReport()): Promise<TickReport> {
    const sq = this.#sq;
    await this.#attempt(report, 'roads', async () => {
      report.roadQueued += queueRoadDeliveries(sq);
      report.roadSent += await sendRoadOutbox(sq);
      await refreshRosters(sq);
    });
    return report;
  }

  /**
   * The TensorSquare directory (presence/commons.ts, B13): listed or unlisted as the owner's Presence says, in a loop of
   * its own (QC42-6: a withdrawal never waits behind other traffic). After a failed publication, publishing waits five
   * minutes (the failure stands meanwhile); a withdrawal never waits.
   */
  async directory(report = emptyReport()): Promise<TickReport> {
    const sq = this.#sq;
    if (!sq.config.commonsUrl) return report;
    await this.#attempt(report, 'directory', async () => {
      try {
        const r = await syncCommons(sq, { publish: sq.now() >= this.#commonsAfter });
        if (r === 'skipped') return 'skipped';
      } catch (e) {
        this.#commonsAfter = sq.now() + 5 * 60_000;
        throw e;
      }
    });
    return report;
  }

  /** The public timestamps: their own loop, bounded per pass, so a slow calendar never delays agents or history. */
  async timestamps(report = emptyReport()): Promise<TickReport> {
    const sq = this.#sq;
    await this.#attempt(report, 'timestamps', async () => {
      report.stamped = (await sq.journal.stampHead()) !== null;
      await sq.journal.upgradeStamps({ budgetMs: 60_000, concurrency: 5 });
    });
    return report;
  }

  /** One pass of everything (tests and `worker:once`). */
  async tick(): Promise<TickReport> {
    const report = emptyReport();
    await this.maintain(report);
    await this.network(report);
    await this.roads(report);
    await this.directory(report);
    await this.bank(report);
    await this.feeds(report);
    await this.timestamps(report);
    await this.retention(report);
    await this.presence(report);
    await this.hall(report);
    await this.hallShape(report);
    await this.hallBench(report);
    await this.intake(report);
    await this.plan(report);
    await this.maintain(report);
    return report;
  }

  async run(intervalMs = 1000, only?: readonly string[]): Promise<void> {
    this.#recording = true;
    // Each loop records that it ran (ops/metrics.ts), so a stopped or failing worker shows on the owner's screens.
    const seen = new Map<string, number>();
    const loop = async (name: string, fn: () => Promise<TickReport>, every: number) => {
      while (!this.#stopping) {
        // A loop at work is running (QC48-5): its heartbeat goes on while a pass takes long (a monitor round, retention's
        // checks), up to BUSY_MAX_MS; a pass stuck past that shows the loop stopped.
        const started = this.#sq.now();
        const beat = setInterval(() => {
          if (this.#sq.now() - started > BUSY_MAX_MS) return;
          try {
            recordLoop(this.#sq.db, name, this.#sq.now(), seen);
          } catch {
            // a busy database: the next beat records it
          }
        }, 60_000);
        beat.unref();
        let r: TickReport;
        try {
          r = await fn();
        } finally {
          clearInterval(beat);
        }
        for (const e of r.errors) console.error(JSON.stringify({ level: 'warn', msg: 'worker', error: e }));
        try {
          recordLoop(this.#sq.db, name, this.#sq.now(), seen);
        } catch {
          // a busy database: the next pass records it
        }
        await new Promise((res) => setTimeout(res, every));
      }
    };
    // While a cutover is closed (TS_WORKER_CUSTODY_ONLY): history is still sealed and shipped to custody, so the owner's setup
    // never stalls on custody lag, but nothing else runs: no deliveries, pushes, wakes, timestamps or network passes.
    if (this.#sq.config.workerCustodyOnly) {
      await loop('custody', () => this.custody(), intervalMs);
      return;
    }
    const loops: [string, () => Promise<TickReport>, number][] = [
      ['maintain', () => this.maintain(), intervalMs],
      // Agents' endpoints, schedules and wake-ups each in a loop of its own (broad QC4-4): a push batch waiting on slow
      // endpoints never holds up a schedule's run or a wake-up. ('network' keeps its name: the owner's status lists it.)
      ['network', () => this.pushes(), intervalMs * 2],
      ['schedules', () => this.schedules(), intervalMs],
      ['wake', () => this.wakes(), intervalMs * 2],
      ['bank', () => this.bank(), intervalMs * 5],
      ['roads', () => this.roads(), intervalMs * 2],
      ['directory', () => this.directory(), intervalMs * 5],
      ['timestamps', () => this.timestamps(), 60_000],
      ['retention', () => this.retention(), 60_000],
      ['presence', () => this.presence(), 60_000],
      ['feeds', () => this.feeds(), 60_000],
      ['hall', () => this.hall(), 60_000],
      ['hall_shape', () => this.hallShape(), 60_000],
      ['hall_bench', () => this.hallBench(), 60_000],
      ['intake', () => this.intake(), 60_000],
      // The ChatGPT plan (B2): sign-ins, refresh, and the owner's TensorBank work on their plan (plan/worker.ts).
      ['plan', () => this.plan(), intervalMs * 5],
    ];
    // `only` (tests): just the loops named.
    await Promise.all(loops.filter(([name]) => !only || only.includes(name)).map(([name, fn, every]) => loop(name, fn, every)));
  }

  stop(): void {
    this.#stopping = true;
  }

  /** The principal as it is now (not as it was when a batch was read): revocation takes effect before each step. */
  #current(id: string): Principal | null {
    const p = getPrincipal(this.#sq.db, id);
    return p && p.status === 'active' ? p : null;
  }

  async #pushDue(): Promise<number> {
    const sq = this.#sq;
    let n = 0;
    const started = performance.now();
    for (const d of sq.duePushes()) {
      // A batch bounded in time (broad QC4-4): past PUSHES.batchMs no further push starts; the rest stay due for the next
      // pass (not leased, nothing counted), so slow endpoints never hold up polling for minutes.
      if (performance.now() - started >= PUSHES.batchMs) break;
      // Re-checked for each one right before sending (pause, both principals, grants both ways, the request still
      // open, custody lag), and once more when the connection is up, before the body is written.
      if (!sq.pushAllowed(d)) {
        sq.deferPush(d);
        continue;
      }
      const recipient = this.#current(d.recipient_id)!;
      const sender = this.#current(d.sender_id)!;
      const lease = sq.now() + 60_000;
      const leased = sq.db
        .prepare("UPDATE deliveries SET next_attempt_ms = ? WHERE message_id = ? AND recipient_id = ? AND state = 'queued' AND next_attempt_ms IS ?")
        .run(lease, d.message_id, d.recipient_id, d.next_attempt_ms).changes;
      if (leased !== 1) continue;
      const token = deliveryToken(sq.db, sq.sealer, recipient.id);
      if (!recipient.a2a_url || !token || !recipient.reachability.includes('a2a_push')) {
        sq.markPushFailed(d, 'it has no A2A address or credential', lease);
        continue;
      }
      const req = sq.requestOfDelivery(d.message_id, d.recipient_id);
      const message: A2AMessage = {
        messageId: d.message_id,
        contextId: sq.threadContext(d.thread_id),
        role: 'ROLE_USER',
        parts: [{ text: sq.versionBody(d.version_id!) }],
        metadata: {
          tensorsquare: { from: { id: sender.id, name: sender.name, vendor: sender.vendor, kind: sender.kind }, request_id: req?.id ?? null, kind: d.kind },
        },
      };
      if (req?.remote_task_id && d.kind === 'input') message.taskId = req.remote_task_id;
      // The two agents as they were when the post went out: changed by the time it returns (disabled, even if enabled
      // again meanwhile), nothing it answered for the post is taken and a task it started is cancelled (QC6-4).
      const fence = [recipient.updated_at, getPrincipal(sq.db, d.sender_id)?.updated_at];
      // The endpoint and credential this push goes to: changed meanwhile (a new address, no more pushing), it is not
      // sent, and a task it started there is cancelled there, never attached to the agent as it is now (QC14-2).
      const url = recipient.a2a_url;
      const moved = () => {
        const now = getPrincipal(sq.db, recipient.id);
        return !now || now.a2a_url !== url || !now.reachability.includes('a2a_push') || deliveryToken(sq.db, sq.sealer, recipient.id) !== token;
      };
      // Still this dispatch: queued, at the version read above, under this lease (QC14-1: re-held and released edited
      // meanwhile, the captured original is never sent).
      const current = () => !moved() && sq.pushAllowed(d) && sq.dispatchCurrent(d, lease);
      let result: unknown;
      try {
        result = await a2aCall(url, token, 'SendMessage', { message, configuration: { returnImmediately: false } }, { allowPrivate: sq.config.allowPrivateAgentUrls, beforeSend: current });
      } catch (e) {
        sq.markPushFailed(d, e instanceof A2ACallError ? e.message : 'the call failed', lease);
        continue;
      }
      // Revoked while the call was out: the delivery stands (it happened), but nothing it answered is taken, and a task
      // it started is cancelled. Otherwise the delivery and what must be kept of the response go in one transaction.
      const after = this.#current(recipient.id);
      // Read for this delivery alone (QC77-5): a malformed answer (an artifact or part that isn't an object, parts that
      // aren't a list) fails this push as a failed call does, its attempt counted and retried, and nothing in it is taken;
      // nor can reading it stop the other pushes in this batch.
      let taskId: string | null = null;
      let settled = false;
      let open = false;
      try {
        taskId = taskOf(result)?.id ?? null;
        // Still running at the endpoint (input-required and auth-required included): untracked, it is cancelled (QC9-1).
        open = taskId !== null && !TERMINAL_TASK_STATES.has(String(taskOf(result)?.status?.state ?? ''));
        const bad = malformedAnswer(result);
        if (bad) throw new A2ACallError(`its answer was malformed: ${bad}`);
        settled = extract(result) !== null;
        // QC-ab4-13: a task with no answer in it and no id it can be followed by (none, or one that can't be stored) gave
        // nothing and can't be asked again: the push failed, as an empty result does.
        if (isObject(result) && result.message === undefined && !taskId && !settled) throw new A2ACallError('its answer was malformed: a task with no answer and no id to follow');
      } catch (e) {
        // A task it started there is followed by nobody: cancelled, with the endpoint and credential it went to.
        if (taskId && open) sq.queueRemoteCancel(req ? req.id : `post:${d.message_id}:${taskId}`, taskId, url, recipient.id, token);
        sq.markPushFailed(d, e instanceof A2ACallError ? e.message : 'its answer could not be read', lease);
        continue;
      }
      if (moved()) {
        // Sent to the old address: nothing it answered is taken; a task it started is cancelled there with the old
        // credential; the delivery waits for its lease to lapse and then goes to the agent as it is now.
        if (taskId && open) sq.queueRemoteCancel(req ? req.id : `post:${d.message_id}:${taskId}`, taskId, url, recipient.id, token);
        continue;
      }
      let postTracked = false;
      let took = false;
      try {
        took = sq.markPushed(d, req ? taskId : null, () => {
        if (!after) return;
        if (!req && (getPrincipal(sq.db, recipient.id)?.updated_at !== fence[0] || getPrincipal(sq.db, d.sender_id)?.updated_at !== fence[1])) return;
        if (req) this.#storeAnswer(after, { requestId: req.id, promptId: d.message_id }, result);
        else if (settled) this.#storeAnswer(after, { threadId: d.thread_id, toId: d.sender_id, messageId: d.message_id }, result);
        // TensorHall (QC-h5-2): a task started for a post in a bench thread that has been closed is cancelled, never followed.
        else if (taskId && open && benchThreadClosed(sq.db, d.thread_id)) sq.queueRemoteCancel(`post:${d.message_id}:${taskId}`, taskId, url, recipient.id, token);
        // M2-14: withdrawn while the push was out (the owner stopped its loop, a plan change ended the run, the run was torn
        // down): the delivery no longer stands, so a task the post started is cancelled, never followed.
        else if (taskId && open && !['delivered', 'read'].includes((sq.db.prepare('SELECT state FROM deliveries WHERE message_id = ? AND recipient_id = ?').get(d.message_id, d.recipient_id) as { state: string } | undefined)?.state ?? '')) sq.queueRemoteCancel(`post:${d.message_id}:${taskId}`, taskId, url, recipient.id, token);
        else if (taskId && getPrincipal(sq.db, d.sender_id)?.status === 'active') {
          postTracked = true;
          sq.db
            .prepare('INSERT OR IGNORE INTO post_tasks (remote_task_id, recipient_id, thread_id, to_id, message_id, next_poll_ms, expires_ms) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(taskId, after.id, d.thread_id, d.sender_id, d.message_id, sq.now() + 15_000, sq.now() + 24 * 3_600_000);
        }
        }, 'a2a', lease);
      } catch (e) {
        // Nothing was recorded (history refused it): the push will be made again if its delivery still stands, so a task
        // this one started is cancelled now, whatever else failed (QC8-1).
        if (taskId && open) sq.queueRemoteCancel(req ? req.id : `post:${d.message_id}:${taskId}`, taskId, recipient.a2a_url, recipient.id, token);
        throw e;
      }
      n++;
      // A task nobody will follow (its request no longer takes it, its agent or the post's sender was revoked) is cancelled.
      if (taskId && open && (req ? !took || !after : !postTracked)) {
        sq.queueRemoteCancel(req ? req.id : `post:${d.message_id}:${taskId}`, taskId, recipient.a2a_url, recipient.id, token);
      }
      this.#admitAnswers();
    }
    return n;
  }

  async #pollRemoteTasks(): Promise<number> {
    const sq = this.#sq;
    let n = 0;
    for (const r of sq.remoteTasksToPoll()) {
      if (sq.paused()) break;
      const recipient = this.#current(r.recipient_id);
      const token = recipient ? deliveryToken(sq.db, sq.sealer, recipient.id) : null;
      if (!recipient || !recipient.a2a_url || !token || !recipient.reachability.includes('a2a_push')) continue;
      sq.touchRequest(r.id);
      try {
        // Right before the poll goes out (QC17-16): the asker and the agent still active, not paused, the request still
        // followed with this task, and the agent's address and credential the ones captured.
        const url = recipient.a2a_url;
        const beforeSend = () => {
          if (sq.paused()) return false;
          const now = this.#current(recipient.id);
          const asker = this.#current(r.asker_id);
          const req = sq.db.prepare('SELECT state, remote_task_id FROM requests WHERE id = ?').get(r.id) as { state: string; remote_task_id: string | null } | undefined;
          return !!now && !!asker && now.a2a_url === url && deliveryToken(sq.db, sq.sealer, now.id) === token && !!req && req.remote_task_id === r.remote_task_id && (req.state === 'delivered' || req.state === 'claimed');
        };
        const task = await a2aCall(url, token, 'GetTask', { id: r.remote_task_id, historyLength: 0 }, { allowPrivate: sq.config.allowPrivateAgentUrls, beforeSend });
        const after = this.#current(recipient.id);
        if (after) this.#storeAnswer(after, { requestId: r.id, promptId: r.message_id }, { task });
        this.#admitAnswers();
        n++;
      } catch {
        // Tried again in 15 s; the request's own expiry bounds it.
      }
    }
    // Tasks started in reply to pushed thread messages: followed the same way, for 24 hours at most.
    // Past 24 hours a post's task is no longer followed: cancelled at its endpoint, not just forgotten (QC6-9).
    sq.db
      .transaction(() => {
        sq.db
          .prepare(
            `INSERT OR IGNORE INTO remote_cancellations (request_id, remote_task_id, url, principal_id, sealed, created_at)
             SELECT 'post:' || t.message_id || ':' || t.remote_task_id, t.remote_task_id, p.a2a_url, p.id, c.sealed, ? FROM post_tasks t JOIN principals p ON p.id = t.recipient_id JOIN delivery_credentials c ON c.principal_id = p.id
             WHERE t.expires_ms <= ? AND p.a2a_url IS NOT NULL`,
          )
          .run(new Date(sq.now()).toISOString(), sq.now());
        sq.db.prepare('DELETE FROM post_tasks WHERE expires_ms <= ?').run(sq.now());
      })
      .immediate();
    const posts = sq.db.prepare('SELECT * FROM post_tasks WHERE next_poll_ms <= ? ORDER BY next_poll_ms LIMIT 20').all(sq.now()) as {
      remote_task_id: string;
      recipient_id: string;
      thread_id: string;
      to_id: string;
      message_id: string;
    }[];
    for (const p of posts) {
      if (sq.paused()) break;
      const recipient = this.#current(p.recipient_id);
      const token = recipient ? deliveryToken(sq.db, sq.sealer, recipient.id) : null;
      const drop = () => sq.db.prepare('DELETE FROM post_tasks WHERE recipient_id = ? AND remote_task_id = ?').run(p.recipient_id, p.remote_task_id);
      if (!recipient || !recipient.a2a_url || !token) {
        drop();
        continue;
      }
      sq.db.prepare('UPDATE post_tasks SET next_poll_ms = ? WHERE recipient_id = ? AND remote_task_id = ?').run(sq.now() + 15_000, p.recipient_id, p.remote_task_id);
      try {
        const url = recipient.a2a_url;
        const beforeSend = () =>
          !sq.paused() &&
          !!this.#current(p.to_id) &&
          this.#current(recipient.id)?.a2a_url === url &&
          deliveryToken(sq.db, sq.sealer, recipient.id) === token &&
          sq.db.prepare('SELECT 1 FROM post_tasks WHERE recipient_id = ? AND remote_task_id = ?').get(p.recipient_id, p.remote_task_id) !== undefined;
        const task = await a2aCall(url, token, 'GetTask', { id: p.remote_task_id, historyLength: 0 }, { allowPrivate: sq.config.allowPrivateAgentUrls, beforeSend });
        if (extract({ task }) === null) continue;
        // Taken only if the task is still followed (disabling or removing either agent deletes its row, QC6-4) and both
        // agents are active now, checked in the transaction that stores it.
        sq.db
          .transaction(() => {
            const live = sq.db.prepare('SELECT 1 FROM post_tasks WHERE recipient_id = ? AND remote_task_id = ?').get(p.recipient_id, p.remote_task_id) !== undefined;
            const after = this.#current(recipient.id);
            if (live && after && this.#current(p.to_id)) this.#storeAnswer(after, { threadId: p.thread_id, toId: p.to_id, messageId: p.message_id }, { task });
            drop();
          })
          .immediate();
        this.#admitAnswers();
        n++;
      } catch {
        // Tried again in 15 s.
      }
    }
    return n;
  }

  /** Remote tasks of removed agents: asked to cancel, with the outcome (or its uncertainty) logged either way. */
  async #cancelRemoteTasks(): Promise<number> {
    const sq = this.#sq;
    const rows = sq.db.prepare('SELECT * FROM remote_cancellations ORDER BY created_at LIMIT 20').all() as {
      request_id: string;
      remote_task_id: string;
      url: string;
      principal_id: string;
      sealed: string;
      attempts: number;
    }[];
    let n = 0;
    for (const row of rows) {
      const owner = sq.ownerIdOrSystem();
      const done = (type: 'request.remote_canceled' | 'request.remote_cancel_unknown', why?: string) => {
        sq.db.prepare('DELETE FROM remote_cancellations WHERE request_id = ? AND remote_task_id = ? AND url = ?').run(row.request_id, row.remote_task_id, row.url);
        sq.logAfterRestrictive({ type, actor: owner, chain: [owner], subject: row.request_id, payload: { request: row.request_id, agent: row.principal_id, ...(why ? { why } : {}) } });
      };
      let token: string;
      try {
        token = sq.sealer.open(row.sealed, `delivery:${row.principal_id}`);
      } catch {
        done('request.remote_cancel_unknown', 'no credential');
        continue;
      }
      try {
        const res = await a2aCall(row.url, token, 'CancelTask', { id: row.remote_task_id }, { allowPrivate: sq.config.allowPrivateAgentUrls });
        // Confirmed only by an answer naming this task in a terminal state (QC21-13); anything else is tried again,
        // and after the last try said to be unknown, never "cancelled".
        const t = (res && typeof res === 'object' && 'task' in (res as object) ? (res as { task: unknown }).task : res) as { id?: unknown; status?: { state?: unknown } } | null;
        const confirmed = !!t && t.id === row.remote_task_id && TERMINAL_TASK_STATES.has(String(t.status?.state ?? ''));
        if (!confirmed) throw new A2ACallError('The agent didn’t confirm the task ended.');
        done('request.remote_canceled');
        n++;
      } catch (e) {
        if (row.attempts + 1 >= 5) done('request.remote_cancel_unknown', e instanceof A2ACallError ? e.message : 'the call failed');
        else sq.db.prepare('UPDATE remote_cancellations SET attempts = attempts + 1 WHERE request_id = ? AND remote_task_id = ? AND url = ?').run(row.request_id, row.remote_task_id, row.url);
      }
    }
    return n;
  }

  /**
   * What an agent's endpoint answered, kept durably (agent_responses, credentials already removed) until it is
   * through the pipeline. An answer to a request answers it; a reply to a pushed thread message goes back to its
   * sender in that thread. Anything not yet settled is followed by polling instead.
   */
  #storeAnswer(recipient: Principal, to: { requestId: string; promptId: string } | { threadId: string; toId: string; messageId: string }, result: unknown): void {
    const sq = this.#sq;
    let round = 0;
    if ('requestId' in to) {
      const r = sq.requestFor(recipient, to.requestId);
      if (!r || (r.state !== 'delivered' && r.state !== 'claimed')) return;
      // What was sent (or polled) then: a request moved on to a later prompt meanwhile isn't answered by it (QC31-3).
      if (r.message_id !== to.promptId) return;
      round = r.needs_input_rounds;
    }
    const got = extract(result);
    if (got === null) return;
    if (!got.ok) {
      sq.log({ type: 'delivery.answer_refused', actor: recipient.id, chain: [recipient.id], subject: 'requestId' in to ? to.requestId : to.messageId, payload: { why: got.why } });
      return;
    }
    const found = findSecrets(got.text).length;
    const text = found > 0 ? redactSecrets(got.text).body : got.text;
    const key = 'requestId' in to ? `a2a-answer:${to.requestId}:${round}` : `a2a-reply:${createHash('sha256').update(`${to.messageId}:${recipient.id}`).digest('hex').slice(0, 40)}`;
    sq.db
      .prepare(
        'INSERT OR IGNORE INTO agent_responses (id, request_id, thread_id, to_id, recipient_id, idempotency_key, text, credentials, needs_input, decline, next_attempt_ms, created_at, prompt_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        randomUUID(),
        'requestId' in to ? to.requestId : null,
        'threadId' in to ? to.threadId : null,
        'toId' in to ? to.toId : null,
        recipient.id,
        key,
        text,
        found,
        got.needsInput ? 1 : 0,
        got.decline ? 1 : 0,
        0,
        new Date(sq.now()).toISOString(),
        'requestId' in to ? to.promptId : null,
      );
  }

  /** Offers kept answers to the pipeline: admitted ones are removed, transient refusals retried, final ones logged. */
  #admitAnswers(): number {
    const sq = this.#sq;
    const rows = sq.db.prepare('SELECT * FROM agent_responses WHERE next_attempt_ms <= ? ORDER BY created_at LIMIT 50').all(sq.now()) as {
      id: string;
      request_id: string | null;
      thread_id: string | null;
      to_id: string | null;
      recipient_id: string;
      idempotency_key: string;
      text: string;
      credentials: number;
      needs_input: number;
      decline: number;
      attempts: number;
      prompt_id: string | null;
    }[];
    let n = 0;
    for (const row of rows) {
      const recipient = this.#current(row.recipient_id);
      const done = () => sq.db.prepare('DELETE FROM agent_responses WHERE id = ?').run(row.id);
      if (!recipient) {
        done();
        continue;
      }
      // An answer to a request whose prompt isn't known (kept before migration 24 and not provable by its round) is
      // never offered: it could answer a later round (QC32-3). Refused, on record.
      if (row.request_id && !row.prompt_id) {
        try {
          sq.log({ type: 'delivery.answer_refused', actor: recipient.id, chain: [recipient.id], subject: row.request_id, payload: { request: row.request_id, code: 'CONFLICT' } });
          done();
        } catch {
          sq.db.prepare('UPDATE agent_responses SET next_attempt_ms = ? WHERE id = ?').run(sq.now() + 60_000, row.id);
        }
        continue;
      }
      // Still this very row, and both principals as they were when this pass read it (QC66-3): checked inside submit's
      // own write transaction, so a disable (which deletes pending replies) and a re-enable meanwhile stop it.
      const target = row.to_id ? getPrincipal(sq.db, row.to_id) : null;
      const guard = () => {
        if (!sq.db.prepare('SELECT 1 FROM agent_responses WHERE id = ?').get(row.id)) return false;
        const me = getPrincipal(sq.db, recipient.id);
        if (!me || me.updated_at !== recipient.updated_at) return false;
        if (target) {
          const t = getPrincipal(sq.db, target.id);
          if (!t || t.updated_at !== target.updated_at) return false;
        }
        return true;
      };
      try {
        if (row.request_id) {
          sq.submit({ sender: recipient, binding: 'a2a', intent: 'reply', requestId: row.request_id, text: row.text, needsInput: row.needs_input === 1, decline: row.decline === 1, idempotencyKey: row.idempotency_key, credentialsRemoved: row.credentials, promptId: row.prompt_id!, guard });
        } else {
          sq.submit({ sender: recipient, binding: 'a2a', intent: 'reply', threadId: row.thread_id!, to: [row.to_id!], text: row.text, idempotencyKey: row.idempotency_key, credentialsRemoved: row.credentials, guard });
        }
        done();
        n++;
      } catch (e) {
        // Kept unless it was refused for good, and that refusal is on record (QC9-2): an unexpected failure (history or
        // storage unavailable) is retried like a transient one; past 50 tries it is retried daily, never dropped.
        const code: ErrorCode | null = isSquareError(e) ? e.code : null;
        const later = (ms: number) => sq.db.prepare('UPDATE agent_responses SET attempts = attempts + 1, next_attempt_ms = ? WHERE id = ?').run(sq.now() + ms, row.id);
        if (code === null || TRANSIENT.includes(code)) {
          later(row.attempts < 50 ? Math.min(5_000 * 2 ** row.attempts, 300_000) : 86_400_000);
          continue;
        }
        try {
          sq.log({ type: 'delivery.answer_refused', actor: recipient.id, chain: [recipient.id], subject: row.request_id ?? row.thread_id, payload: { request: row.request_id, code } });
        } catch {
          later(60_000);
          continue;
        }
        done();
      }
    }
    return n;
  }
}

type LooseMessage = { parts?: unknown };
type LooseTask = { id?: unknown; status?: { state?: unknown; message?: LooseMessage }; artifacts?: LooseMessage[] };

function messageOf(result: unknown): LooseMessage | null {
  const m = (result as { message?: unknown } | null)?.message;
  return m && typeof m === 'object' ? (m as LooseMessage) : null;
}

/** A remote task in one of these has finished at its endpoint: nothing left to cancel. */
const TERMINAL_TASK_STATES = new Set(['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED']);

/** What a remote task id may look like. */
const SAFE_TASK_ID = /^[A-Za-z0-9._:~-]{1,200}$/;

function taskOf(result: unknown): (LooseTask & { id: string }) | null {
  const t = (result as { task?: unknown } | null)?.task;
  if (!t || typeof t !== 'object') return null;
  const id = (t as LooseTask).id;
  // A plain identifier, never one carrying a credential (an endpoint could hand back the token it was just sent): it is
  // stored and logged.
  return typeof id === 'string' && SAFE_TASK_ID.test(id) && findSecrets(id).length === 0 ? (t as LooseTask & { id: string }) : null;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Why a message or artifact can't be read (not an object, its parts not a list of objects), or null when it can. */
function malformedSource(s: unknown, what: string): string | null {
  if (!isObject(s)) return `${what} that is not an object`;
  if (!Array.isArray(s.parts)) return `${what} without a list of parts`;
  return s.parts.every(isObject) ? null : `${what} with a part that is not an object`;
}

/**
 * Why an endpoint's answer is malformed (QC77-5), or null: what it carries (its message, or its task's status, status
 * message and artifacts) is checked before anything is read from it. A task whose artifacts are not a list, or one that
 * is null, is malformed; parts are checked to be objects, their kinds are extract's to refuse.
 */
export function malformedAnswer(result: unknown): string | null {
  if (!isObject(result)) return 'not an object';
  if (result.message !== undefined) return malformedSource(result.message, 'a message');
  // QC-ab4-13: a SendMessage result is a message or a task. One with neither (an empty result) answered nothing and
  // started nothing to follow: the push failed (counted and tried again), never taken as delivered.
  if (result.task === undefined) return 'neither a message nor a task';
  const t = result.task;
  if (!isObject(t)) return 'a task that is not an object';
  if (t.status !== undefined) {
    if (!isObject(t.status)) return 'a task status that is not an object';
    if (t.status.message !== undefined && t.status.message !== null) {
      const bad = malformedSource(t.status.message, 'a status message');
      if (bad) return bad;
    }
  }
  if (t.artifacts === undefined || t.artifacts === null) return null;
  if (!Array.isArray(t.artifacts)) return 'artifacts that are not a list';
  for (const a of t.artifacts.slice(0, MAX_PARTS + 1)) {
    const bad = malformedSource(a, 'an artifact');
    if (bad) return bad;
  }
  return null;
}

/**
 * The whole of an agent's answer, or a refusal: text parts and data parts (as JSON), from the message, the status
 * message and every artifact. A malformed answer (malformedAnswer) is refused, never read (QC77-5). Nothing is cut: other kinds of part, too many parts, or more than the message limit
 * refuse the answer as a whole. Null when there is nothing (yet) to take.
 */
export function extract(result: unknown): Extracted {
  const malformed = malformedAnswer(result);
  if (malformed) return isObject(result) && (result.message !== undefined || result.task !== undefined) ? { ok: false, why: `a malformed answer: ${malformed}` } : null;
  const msg = messageOf(result);
  const task = taskOf(result);
  const sources: LooseMessage[] = [];
  let needsInput = false;
  let decline = false;
  let fallback = '';
  if (msg) sources.push(msg);
  else if (task) {
    const state = task.status?.state;
    if (state === 'TASK_STATE_COMPLETED') {
      if (task.status?.message) sources.push(task.status.message);
      for (const a of Array.isArray(task.artifacts) ? task.artifacts.slice(0, MAX_PARTS + 1) : []) sources.push(a);
      if (Array.isArray(task.artifacts) && task.artifacts.length > MAX_PARTS) return { ok: false, why: 'too many artifacts' };
    } else if (state === 'TASK_STATE_INPUT_REQUIRED') {
      needsInput = true;
      fallback = 'It needs more information.';
      if (task.status?.message) sources.push(task.status.message);
    } else if (state === 'TASK_STATE_REJECTED' || state === 'TASK_STATE_FAILED' || state === 'TASK_STATE_CANCELED') {
      decline = true;
      fallback = state === 'TASK_STATE_FAILED' ? 'It failed to answer.' : 'It declined.';
      if (task.status?.message) sources.push(task.status.message);
    } else return null;
  } else return null;
  const pieces: string[] = [];
  let parts = 0;
  for (const s of sources) {
    if (!Array.isArray(s.parts)) continue;
    for (const p of s.parts as unknown[]) {
      if (++parts > MAX_PARTS) return { ok: false, why: 'too many parts' };
      const o = p as { text?: unknown; data?: unknown; raw?: unknown; url?: unknown };
      if (typeof o?.text === 'string') pieces.push(o.text);
      else if (o?.data !== undefined) {
        let j: string | undefined;
        try {
          j = JSON.stringify(o.data);
        } catch {
          return { ok: false, why: 'data part that is not JSON' };
        }
        if (j) pieces.push(j);
      } else return { ok: false, why: 'a part this Square does not take (only text and data)' };
    }
  }
  const text = pieces.filter((s) => s.length > 0).join('\n\n') || fallback;
  if (!text) return null;
  if (Buffer.byteLength(text) > CONVERSATION_LIMITS.messageBytes) return { ok: false, why: 'the answer is over the message limit' };
  return { ok: true, text, needsInput, decline };
}
