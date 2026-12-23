import type { DatabaseSync } from 'node:sqlite';
import { counted, type Migration } from '../core/db.ts';
import { cutAt, startsOf, wholeOf } from './search.ts';

export type Kind = 'decision' | 'rule' | 'promise' | 'lesson';
export type Level = 'settled' | 'said' | 'seen' | 'agent' | 'outside';
/** current: settled and in force. suggested: reported, never settled. accepted: a suggestion the owner then settled. */
export type Status = 'current' | 'replaced' | 'retired' | 'suggested' | 'accepted';
export type Source = 'thread' | 'answer' | 'import' | 'bot' | 'web' | 'note';
export type Role = 'owner' | 'agent' | 'outside' | 'tool';
export const KINDS: readonly Kind[] = ['decision', 'rule', 'promise', 'lesson'];
export const SOURCES: readonly Source[] = ['thread', 'answer', 'import', 'bot', 'web', 'note'];
export const ROLES: readonly Role[] = ['owner', 'agent', 'outside', 'tool'];

export interface Standing { id: string; statement: string; value: string | null; exception: string | null; due: number | null }
export interface Fact {
  id: string;
  project: string;
  kind: Kind;
  subject: string;
  statement: string;
  value: string | null;
  exception: string | null;
  /** Why it was decided. */
  because: string | null;
  due: number | null;
  level: Level;
  status: Status;
  /** 'owner' for a settled fact, else who reported it. */
  by: string;
  /** In force from (effective time) and until (null: still in force). at is the same as from. */
  from: number;
  at: number;
  to: number | null;
  /** When TensorBank learned it. */
  recorded: number;
  replaces: string | null;
  /** The fact this one replaced, in brief. */
  previous: { id: string; value: string | null; statement: string } | null;
  /** On a suggestion: the settled one in force on its subject, which settling it would replace. */
  standing?: Standing | null;
  replacedBy: string | null;
  evidenceId: string | null;
  /** Exact words from the evidence, checked to be in it when saved. */
  quote: string | null;
  why: string | null;
}

export interface Evidence {
  id: string;
  project: string;
  source: Source;
  ref: string | null;
  author: string;
  role: Role;
  level: Level;
  /** 'information' for anything from outside: never an instruction. */
  trust: 'owner' | 'information';
  at: number;
  title: string | null;
  text: string;
  /** The question this answers, and who asked it. Someone else's words: never counted as the author's. */
  asked: { by: string; text: string } | null;
}

export interface Hit {
  type: 'fact' | 'passage';
  /** Fact id, or the evidence id for a passage. */
  id: string;
  project: string;
  text: string;
  /** How it matched: exact names, amounts and paths; partial words; or a near spelling. */
  match: 'exact' | 'partial' | 'near';
  at: number;
  who: string;
  level: Level;
  trust: 'owner' | 'information';
  title?: string | null;
  source?: Source;
  ref?: string | null;
  asked?: { by: string; text: string };
  fact?: Fact;
  /** For an outdated hit: what is in force now, and any exception to it. Always present when outdated is true. */
  outdated?: boolean;
  replacement?: Fact | null;
  exception?: string | null;
}

export interface Answer {
  sentence: string;
  state: 'current' | 'reported' | 'conflicting' | 'unknown';
  project: string | null;
  who: string | null;
  when: number | null;
  exception: string | null;
  fact: Fact | null;
  asOf: number | null;
  /** Only when unknown: up to three settled subjects that come near. Not an answer; the owner may pick one (Bank.learn). `head`: the newest version of it, so a pick from an old screen is noticed. */
  close?: { id: string; head: string; project: string; subject: string; statement: string; from: number }[];
  history: { factId: string | null; evidenceId: string | null; statement: string; level: Level; status: Status | 'evidence'; from: number; to: number | null; who: string; quote: string | null }[];
}

export interface Change {
  id: string;
  at: number;
  kind: 'settle' | 'suggest' | 'retire' | 'forget' | 'project' | 'link' | 'learn' | 'undo';
  project: string | null;
  summary: string;
  undone: boolean;
  canUndo: boolean;
}

/** What the owner keeps from every agent (ONLY_ME in bank.ts). */
const MINE = "project = 'only-me'";
/** Undoes bank-4: every passage has a row of its own again, cut where it was cut, and the two indexes of before are made from those rows. */
function eachPassageAgain(db: DatabaseSync): void {
  // "Only me" is kept by the code of this version and not by the data: a version that does not know it would read those words to every agent, and offer them to bots. So they go, and are named. They are in the backup.
  // What hangs on them goes first. The indexes are made anew below, from what is left.
  db.exec(`
DELETE FROM bank_receipts WHERE item IN (SELECT id FROM bank_facts WHERE ${MINE} UNION SELECT id FROM bank_evidence WHERE ${MINE});
DELETE FROM bank_gaps WHERE ${MINE};
DELETE FROM bank_wordings WHERE ${MINE};
DELETE FROM bank_changes WHERE ${MINE} OR fact IN (SELECT id FROM bank_facts WHERE ${MINE});
DELETE FROM bank_links WHERE a = 'only-me' OR b = 'only-me';
DELETE FROM bank_facts WHERE ${MINE};
DELETE FROM bank_evidence WHERE ${MINE};
DELETE FROM bank_projects WHERE key = 'only-me'`);
  db.exec(`
DELETE FROM bank_words;
DROP TABLE bank_words;
DROP TABLE bank_fts;
CREATE TABLE bank_passages(id INTEGER PRIMARY KEY, evidence TEXT NOT NULL REFERENCES bank_evidence(id) ON DELETE CASCADE,
  project TEXT NOT NULL, seq INTEGER NOT NULL, start INTEGER NOT NULL, at INTEGER NOT NULL, lead INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL) STRICT`);
  const put = db.prepare('INSERT INTO bank_passages(evidence, project, seq, start, at, lead, text) VALUES(?,?,?,?,?,?,?)');
  // In the order in which they came: the older version takes the highest number for the newest.
  for (const e of db.prepare('SELECT id, project, at, asked, text, starts FROM bank_evidence ORDER BY n').iterate() as Iterable<Record<string, any>>) {
    const whole = wholeOf(e), before = e.asked ? e.asked.length + 1 : 0, starts = startsOf(e.starts);
    starts.forEach((start, seq) => { const text = cutAt(whole, starts, seq); put.run(e.id, e.project, seq, start, e.at, Math.max(0, Math.min(text.length, before - start)), text); });
  }
  db.exec(`
CREATE INDEX bank_passages_evidence ON bank_passages(evidence);
CREATE INDEX bank_passages_project ON bank_passages(project, id);
CREATE VIRTUAL TABLE bank_fts USING fts5(text, content='bank_passages', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE bank_tri USING fts5(text, content='bank_passages', content_rowid='id', tokenize='trigram remove_diacritics 1');
INSERT INTO bank_fts(bank_fts) VALUES('rebuild');
INSERT INTO bank_tri(bank_tri) VALUES('rebuild');
CREATE TRIGGER bank_passages_ai AFTER INSERT ON bank_passages BEGIN
  INSERT INTO bank_fts(rowid, text) VALUES(new.id, new.text);
  INSERT INTO bank_tri(rowid, text) VALUES(new.id, new.text);
END;
CREATE TRIGGER bank_passages_ad AFTER DELETE ON bank_passages BEGIN
  INSERT INTO bank_fts(bank_fts, rowid, text) VALUES('delete', old.id, old.text);
  INSERT INTO bank_tri(bank_tri, rowid, text) VALUES('delete', old.id, old.text);
END;
DROP INDEX bank_evidence_n;
ALTER TABLE bank_evidence DROP COLUMN starts;
ALTER TABLE bank_evidence DROP COLUMN n;
ALTER TABLE bank_projects DROP COLUMN n;
ALTER TABLE bank_facts DROP COLUMN because;
DELETE FROM bank_gaps;
DROP TABLE bank_gaps;
ALTER TABLE bank_receipts RENAME TO bank_receipts_was;
CREATE TABLE bank_receipts(item TEXT NOT NULL, machine TEXT NOT NULL, thread TEXT NOT NULL, connection TEXT NOT NULL, op TEXT NOT NULL,
  at INTEGER NOT NULL, PRIMARY KEY(item, machine, thread)) STRICT;
INSERT INTO bank_receipts SELECT item, machine, thread, connection, op, at FROM bank_receipts_was;
DROP TABLE bank_receipts_was`);
}

export const bankMigrations: Migration[] = [
  [
    'bank-1',
    `
CREATE TABLE bank_projects(key TEXT PRIMARY KEY, name TEXT NOT NULL, shareable INTEGER NOT NULL DEFAULT 0,
  saving_paused INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL) STRICT;
INSERT INTO bank_projects(key, name, created) VALUES('general', 'General', 0);
CREATE TABLE bank_links(a TEXT NOT NULL REFERENCES bank_projects(key), b TEXT NOT NULL REFERENCES bank_projects(key), PRIMARY KEY(a, b)) STRICT;

CREATE TABLE bank_evidence(id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES bank_projects(key), source TEXT NOT NULL, ref TEXT,
  author TEXT NOT NULL, role TEXT NOT NULL, level TEXT NOT NULL, trust TEXT NOT NULL, at INTEGER NOT NULL, recorded INTEGER NOT NULL,
  title TEXT, text TEXT NOT NULL, asked TEXT, asked_by TEXT, hash TEXT NOT NULL) STRICT;
CREATE INDEX bank_evidence_hash ON bank_evidence(project, hash);
CREATE INDEX bank_evidence_ref ON bank_evidence(ref);
-- lead: how many characters at the front are the question that was asked, not the author's words.
CREATE TABLE bank_passages(id INTEGER PRIMARY KEY, evidence TEXT NOT NULL REFERENCES bank_evidence(id) ON DELETE CASCADE,
  project TEXT NOT NULL, seq INTEGER NOT NULL, start INTEGER NOT NULL, at INTEGER NOT NULL, lead INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL) STRICT;
CREATE INDEX bank_passages_evidence ON bank_passages(evidence);
CREATE INDEX bank_passages_project ON bank_passages(project, id);
-- Words for exact and partial matches; trigrams for near spellings. Both are rebuilt from bank_passages if lost.
CREATE VIRTUAL TABLE bank_fts USING fts5(text, content='bank_passages', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE bank_tri USING fts5(text, content='bank_passages', content_rowid='id', tokenize='trigram remove_diacritics 1');
CREATE TRIGGER bank_passages_ai AFTER INSERT ON bank_passages BEGIN
  INSERT INTO bank_fts(rowid, text) VALUES(new.id, new.text);
  INSERT INTO bank_tri(rowid, text) VALUES(new.id, new.text);
END;
CREATE TRIGGER bank_passages_ad AFTER DELETE ON bank_passages BEGIN
  INSERT INTO bank_fts(bank_fts, rowid, text) VALUES('delete', old.id, old.text);
  INSERT INTO bank_tri(bank_tri, rowid, text) VALUES('delete', old.id, old.text);
END;

CREATE TABLE bank_facts(id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES bank_projects(key), kind TEXT NOT NULL, subject TEXT NOT NULL,
  key TEXT NOT NULL, statement TEXT NOT NULL, value TEXT, exception TEXT, due INTEGER, level TEXT NOT NULL, status TEXT NOT NULL,
  by TEXT NOT NULL, valid_from INTEGER NOT NULL, valid_to INTEGER, recorded INTEGER NOT NULL, replaces TEXT, replaced_by TEXT,
  evidence TEXT REFERENCES bank_evidence(id) ON DELETE SET NULL, quote TEXT, why TEXT) STRICT;
CREATE INDEX bank_facts_key ON bank_facts(project, key);
-- One settled decision in force per subject and project. A change that starts later is still the one current row; the one before it is 'replaced' and stays in force until then.
CREATE UNIQUE INDEX bank_facts_one_current ON bank_facts(project, key) WHERE status = 'current' AND level = 'settled';
CREATE INDEX bank_facts_evidence ON bank_facts(evidence);

-- Who was given which version (A13). The thread is what the connector reported, not proof that the agent read it.
CREATE TABLE bank_receipts(item TEXT NOT NULL, machine TEXT NOT NULL, thread TEXT NOT NULL, connection TEXT NOT NULL, op TEXT NOT NULL,
  at INTEGER NOT NULL, PRIMARY KEY(item, machine, thread)) STRICT;

CREATE TABLE bank_changes(id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, project TEXT, summary TEXT NOT NULL,
  data TEXT NOT NULL, fact TEXT, prev TEXT, undone INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE INDEX bank_changes_fact ON bank_changes(fact);
CREATE INDEX bank_changes_prev ON bank_changes(prev);

-- What was forgotten, as digests only, so it is never imported or suggested again.
CREATE TABLE bank_erased(hash TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT;

-- The words of the last Forget, for one moment only: the clean-up that finds them elsewhere in the app deletes these rows
-- in the same transaction. Nothing else reads or returns this table.
CREATE TABLE bank_gone(id INTEGER PRIMARY KEY, text TEXT NOT NULL) STRICT;
`,
  ],
  // Other ways a person might ask about a fact, one per line. Search reads them; they are never shown, quoted or proof.
  ['bank-2', 'ALTER TABLE bank_facts ADD COLUMN asks TEXT'],
  [
    'bank-3',
    `
-- A question the owner matched to a decision. Only a digest of the question is kept, and it goes when that decision is forgotten.
-- Matched again to another one, the first stays: it is still the answer for its own time.
CREATE TABLE bank_wordings(project TEXT NOT NULL, hash TEXT NOT NULL, fact TEXT NOT NULL REFERENCES bank_facts(id) ON DELETE CASCADE,
  at INTEGER NOT NULL, PRIMARY KEY(project, hash, fact)) STRICT;
CREATE INDEX bank_wordings_fact ON bank_wordings(fact);
`,
  ],
  [
    'bank-4',
    `
-- What the owner's own agents looked up and TensorBank could not answer. Joined by the words they share; tasks are digests. gone: the owner let it go, so it stays quiet when it is asked again.
CREATE TABLE bank_gaps(id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES bank_projects(key), text TEXT NOT NULL, words TEXT NOT NULL,
  n INTEGER NOT NULL, tasks TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL, gone INTEGER NOT NULL DEFAULT 0) STRICT;
-- Why it was decided, in the owner's words. It belongs to this one decision: the next one on the subject has its own.
ALTER TABLE bank_facts ADD COLUMN because TEXT;
-- One index of words, and the text once. What is found by a passage's number is read from the thing it belongs to:
-- n is that thing's number, starts says where its passages begin, and the number of a passage is n * 4096 + which one it is.
ALTER TABLE bank_projects ADD COLUMN n INTEGER;
UPDATE bank_projects SET n = (SELECT count(*) FROM bank_projects x WHERE x.rowid <= bank_projects.rowid);
ALTER TABLE bank_evidence ADD COLUMN n INTEGER;
ALTER TABLE bank_evidence ADD COLUMN starts TEXT;
UPDATE bank_evidence SET n = s.n, starts = s.starts FROM (SELECT evidence, row_number() OVER (ORDER BY min(id)) n, group_concat(start, ' ' ORDER BY seq) starts FROM bank_passages GROUP BY evidence) s WHERE s.evidence = bank_evidence.id;
UPDATE bank_evidence SET n = (SELECT coalesce(max(n), 0) FROM bank_evidence) + 1, starts = '' WHERE n IS NULL;
CREATE UNIQUE INDEX bank_evidence_n ON bank_evidence(n);
DROP TRIGGER bank_passages_ai;
DROP TRIGGER bank_passages_ad;
DROP TABLE bank_tri;
DROP TABLE bank_fts;
-- Every passage carries the mark of its project as one more word (a sign no text here can hold, U+E000, and the project's number).
CREATE VIRTUAL TABLE bank_fts USING fts5(text, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2');
INSERT INTO bank_fts(rowid, text) SELECT e.n * 4096 + p.seq, replace(p.text, char(57344), ' ') || ' ' || char(57344) || j.n
  FROM bank_passages p JOIN bank_evidence e ON e.id = p.evidence JOIN bank_projects j ON j.key = e.project ORDER BY 1;
INSERT INTO bank_fts(bank_fts) VALUES('optimize');
DROP TABLE bank_passages;
-- Every word that stands in the index, once, for near spellings. The index can list its words too, but it reads all their places for that.
CREATE TABLE bank_words(word TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;
CREATE VIRTUAL TABLE temp.bank_was USING fts5vocab('main', 'bank_fts', 'row');
INSERT INTO bank_words SELECT term FROM temp.bank_was WHERE length(term) > 2 AND substr(term, 1, 1) != char(57344);
DROP TABLE temp.bank_was;
-- Who was given what: the longest list there will be, with a line for each result of each search in a task. Kept in one place, not in a table and an index with the same words.
ALTER TABLE bank_receipts RENAME TO bank_receipts_was;
CREATE TABLE bank_receipts(item TEXT NOT NULL, machine TEXT NOT NULL, thread TEXT NOT NULL, connection TEXT NOT NULL, op TEXT NOT NULL,
  at INTEGER NOT NULL, PRIMARY KEY(item, machine, thread)) STRICT, WITHOUT ROWID;
INSERT INTO bank_receipts SELECT item, machine, thread, connection, op, at FROM bank_receipts_was ORDER BY item, machine, thread;
DROP TABLE bank_receipts_was;
`,
    {
      run: eachPassageAgain,
      changes: {
        bank_passages: { columns: ['id'] }, bank_projects: { rows: "key = 'only-me'" }, bank_links: { rows: "a = 'only-me' OR b = 'only-me'" }, bank_facts: { rows: MINE }, bank_evidence: { rows: MINE }, bank_wordings: { rows: MINE },
        bank_changes: { rows: `${MINE} OR fact IN (SELECT id FROM bank_facts WHERE ${MINE})` }, bank_receipts: { rows: `item IN (SELECT id FROM bank_facts WHERE ${MINE} UNION SELECT id FROM bank_evidence WHERE ${MINE})` },
      },
      goes: (db) => [
        // Also what does not hold any more: it goes as well, and an agent could read it as well.
        ...counted(db, `SELECT id FROM bank_facts WHERE ${MINE} UNION ALL SELECT id FROM bank_evidence WHERE ${MINE} AND id NOT IN (SELECT evidence FROM bank_facts WHERE ${MINE} AND evidence IS NOT NULL)`, 'One thing that you marked “Only me”. An older version would show it to your agents.', '# things that you marked “Only me”, with what you changed or retired there since. An older version would show them to your agents.'),
        ...counted(db, `SELECT id FROM bank_facts WHERE because IS NOT NULL AND NOT (${MINE})`, 'The reason beside one decision.', 'The reasons beside # decisions.'),
        ...counted(db, 'SELECT id FROM bank_gaps', 'One question that your agents asked and TensorBank could not answer.', '# questions that your agents asked and TensorBank could not answer.', true),
      ],
    },
  ],
];
