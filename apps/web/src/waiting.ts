import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { vendorWords } from './words';

// What waits for the owner in the places the S0-S8 builds added: the cards an assistant drafted that are still open
// (every one, from the Square's list of open cards), each public feed with versions to review or blocked, and how many of
// the agents' recent changes can still be undone. Today shows them as signposts and the palette offers them first
// ("Waiting for you"), so a card, a feed's records and Changes by agents are each one step away. Read once and shared:
// Today and the palette ask within a few seconds of each other. A part that couldn't be read is said so (`failed`), and
// keeps what the read before found: never an empty list that only looks like nothing waits (round-1 QC1-6).

export interface WaitingCard {
  id: string;
  assistant: { id: string; name: string };
  at: string;
  /** What it would change, a line each, as the Square wrote them. */
  changes: string[];
}

export interface WaitingFeed {
  id: string;
  slug: string;
  live: boolean;
  waiting: number;
  blocked: number;
  /** TensorBank couldn't be read for it. */
  unread: boolean;
}

export interface Waiting {
  /** Every open card (empty until a read of them has worked: see `known`). */
  cards: WaitingCard[];
  feeds: WaitingFeed[];
  /** The agents' recent changes that can still be undone (the first page of each list): the count Changes by agents
   * shows at its top, open cards included (undoing one declines it), and what an assistant switched off (it can be
   * switched back on). */
  undoable: number;
  /** That count by where the changes are: the Square's own, and TensorBank's. A read where TensorBank couldn't be read
   * (the Square answers with its own changes and `bank.error`) keeps TensorBank's count from the read before (QC4-4). */
  undoableBy: { square: number; bank: number };
  /** Whether each part has been read whole at least once: until then, an empty list says nothing. */
  known: { cards: boolean; feeds: boolean; undoable: boolean };
  /** The parts the last read couldn't get: what shows of them is from the read before (or nothing, if none worked). */
  failed: { cards: boolean; feeds: boolean; undoable: boolean };
}

interface ChangeRow {
  key: string;
  undo: 'possible' | 'done' | null;
  says: string;
  switch_off?: { id: string; summary: string; undoable: boolean; undone: boolean } | null;
}

/** What history says of a change an assistant made at once with help from the owner's settings (agentchanges.ts). */
export const SWITCHED_OFF = 'switched something off';

/** What an assistant switched off, as its own "Changed with" list holds it: what it was, and whether it can still be
 * switched back on. */
export interface SwitchOff {
  id: string;
  summary: string;
  undoable: boolean;
  undone: boolean;
}

/**
 * The switch-offs among a page of changes, each the exact change it was recorded as (round-1 QC1-4: the Square names it
 * by its id, never by when it happened). Changes by agents lists a switch-off as something that happened, and the way
 * to take it back lives in that assistant's list, so the row can offer it and the count of what can still be undone
 * includes it. One recorded before its id was kept has none: its row links to the assistant's page instead.
 */
export function readSwitchOffs(rows: ChangeRow[]): Map<string, SwitchOff> {
  const out = new Map<string, SwitchOff>();
  for (const r of rows) if (r.says === SWITCHED_OFF && r.switch_off) out.set(r.key, r.switch_off);
  return out;
}

interface FeedRow {
  id: string;
  slug: string;
  state: 'live' | 'paused';
  counts: { published: number; waiting: number; blocked: number; held: number };
  sync_error: string | null;
}

interface CardRow {
  id: string;
  assistant: { id: string; name: string };
  created_at: string;
  changes: string[];
}

const NONE: Waiting = { cards: [], feeds: [], undoable: 0, undoableBy: { square: 0, bank: 0 }, known: { cards: false, feeds: false, undoable: false }, failed: { cards: false, feeds: false, undoable: false } };

async function read(): Promise<Waiting> {
  const [cards, changes, feeds] = await Promise.all([
    api.get<{ cards: CardRow[] }>('/cards').catch(() => null),
    api.get<{ square: { changes: ChangeRow[] }; bank: { changes: ChangeRow[]; error?: string } }>('/agent-changes').catch(() => null),
    api.get<{ feeds: FeedRow[] }>('/feeds').catch(() => null),
  ]);
  const was = last?.data ?? NONE;
  const offs = changes ? readSwitchOffs(changes.square.changes) : null;
  const possible = (rows: ChangeRow[]) => rows.filter((r) => r.undo === 'possible').length;
  // The Square's part of Changes by agents, and TensorBank's: a part that couldn't be read keeps what was known of it,
  // and the whole is said to be incomplete (failed), so Today says so with Retry and it isn't kept as fresh.
  const bankRead = !!changes && !changes.bank.error;
  const undoableBy = {
    square: changes ? possible(changes.square.changes) + [...offs!.values()].filter((o) => o.undoable && !o.undone).length : was.undoableBy.square,
    bank: bankRead ? possible(changes.bank.changes) : was.undoableBy.bank,
  };
  return {
    cards: cards ? cards.cards.map((c) => ({ id: c.id, assistant: c.assistant, at: c.created_at, changes: c.changes.map(vendorWords) })) : was.cards,
    feeds: feeds ? feeds.feeds.map((f) => ({ id: f.id, slug: f.slug, live: f.state === 'live', waiting: f.counts.waiting, blocked: f.counts.blocked, unread: !!f.sync_error })) : was.feeds,
    undoable: undoableBy.square + undoableBy.bank,
    undoableBy,
    known: { cards: !!cards || was.known.cards, feeds: !!feeds || was.known.feeds, undoable: bankRead || was.known.undoable },
    failed: { cards: !cards, feeds: !feeds, undoable: !bankRead },
  };
}

const FRESH_MS = 15_000;
let last: { at: number; data: Waiting } | null = null;
let asking: Promise<Waiting> | null = null;
const watchers = new Set<(w: Waiting) => void>();

/** Reads it again unless it was read within the last few seconds (`force`: always). Everyone watching gets the answer. */
export function loadWaiting(force = false): Promise<Waiting> {
  if (!force && last && Date.now() - last.at < FRESH_MS) return Promise.resolve(last.data);
  asking ??= read()
    .then((data) => {
      // A read that failed in part is tried again on the next ask, not kept as fresh.
      last = { at: data.failed.cards || data.failed.feeds || data.failed.undoable ? 0 : Date.now(), data };
      for (const fn of watchers) fn(data);
      return data;
    })
    .finally(() => {
      asking = null;
    });
  return asking;
}

/** A card was decided, or a feed's version published or held: what was read is out of date. */
export function forgetWaiting(): void {
  if (last) last = { ...last, at: 0 };
}

/** What waits, kept up to date while `active`: read as Today opens and every minute while it shows (`pollMs`); read when
 * the palette opens, unless it was read a moment ago. */
export function useWaiting(active: boolean, pollMs?: number): { data: Waiting | undefined; reload: () => void } {
  const [data, setData] = useState<Waiting | undefined>(last?.data);
  useEffect(() => {
    watchers.add(setData);
    return () => {
      watchers.delete(setData);
    };
  }, []);
  useEffect(() => {
    if (!active) return;
    void loadWaiting(!!pollMs);
    if (!pollMs) return;
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void loadWaiting(true);
    }, pollMs);
    return () => clearInterval(t);
  }, [active, pollMs]);
  const reload = useCallback(() => void loadWaiting(true), []);
  return { data, reload };
}
