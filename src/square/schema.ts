import type { DatabaseSync } from 'node:sqlite';
import { counted, type Migration } from '../core/db.ts';

/** Questions of the five minutes that an older version may not have: about what is only for the owner (it would read them out, with the answer), and about a list that goes too (bank-4). */
const FIVE = "project = 'only-me' OR (kind = 'missing' AND state = 'open')";

// What an agent said or decided by itself (square/hand.ts). Every version before square-006 takes whatever stands here for the owner's own, and tells other agents so. So nothing that would be read like that is left to it.
const AGENT = "via LIKE 'agent:%'";
/** A test that ended badly says no by itself. */
const NO = `${AGENT} AND state = 'no' AND NOT (json_extract(trial, '$.worked') IS 'no' AND json_extract(trial, '$.stopped') IS NULL)`;
const WISH = `${AGENT} AND status IN ('waiting','running')`;
/** A question that an agent answered, and the answer did not arrive yet. */
const ANSWERED = "state NOT IN ('answered','gone') AND answer IS NOT NULL AND ('mark:by:' || id) IN (SELECT key FROM settings)";
/** What a finding in the diary holds of an agent's: in SQL, because the step that brings it back can be nothing else. */
const FOUND = "json_extract(value, '$.via') LIKE 'agent:%' AND coalesce(json_extract(value, '$.fact'), json_extract(value, '$.said')) IS NOT NULL";
const SAYS = ', an agent, said no: ';
/** When was it decided about, the last time? */
const WHEN = "coalesce(ideas.decided_at, '') || '/' || coalesce(ideas.queued_at, '')";
const DECIDED = `(what TEXT NOT NULL, id TEXT NOT NULL, via TEXT NOT NULL, mark TEXT NOT NULL, state TEXT, worth INTEGER, PRIMARY KEY(what, id)) STRICT`;

/** Undoes square-006. Who decided is kept beside it, as ids and names and never as words, in a table that older versions do not know. What reads like the owner's own decision there is taken back to where nobody had decided, and comes again with this step. */
function nobodyElse(db: DatabaseSync): void {
  db.exec(`
DELETE FROM wishes WHERE ${WISH};
DELETE FROM moves WHERE ${AGENT};
UPDATE ideas SET state = 'found', via = NULL, trial = json_object('note', 'An agent had put this in the queue, so it asks you first.'), since = CAST(unixepoch('subsec') * 1000 AS INTEGER), queued_at = NULL, queued_by = NULL, plan = NULL, knew = NULL, picked = NULL WHERE ${AGENT} AND state = 'queued';
DROP TABLE IF EXISTS decided;
CREATE TABLE decided${DECIDED};
INSERT INTO decided SELECT 'ideas', id, via, ${WHEN}, CASE WHEN ${NO} THEN 'no' WHEN ${AGENT} AND state = 'trying' AND queued_by IS NOT 'auto' THEN 'trying' END, worth FROM ideas WHERE via IS NOT NULL;
INSERT INTO decided(what, id, via, mark) SELECT 'finds', id, via, coalesce(fact, '') FROM finds WHERE via IS NOT NULL;
INSERT INTO decided(what, id, via, mark) SELECT 'moves', id, via, '' FROM moves WHERE via IS NOT NULL;
INSERT INTO decided(what, id, via, mark) SELECT 'wishes', id, via, '' FROM wishes WHERE via IS NOT NULL;
UPDATE ideas SET said = substr(via, 7) || '${SAYS}' || coalesce(said, ''), state = 'later' WHERE ${NO};
UPDATE ideas SET rev = rev - 1 WHERE id IN (SELECT id FROM decided WHERE what = 'ideas' AND state = 'no');
UPDATE ideas SET worth = NULL WHERE ${AGENT};
UPDATE ideas SET queued_by = 'auto' WHERE ${AGENT} AND state = 'trying';
UPDATE finds SET fact = NULL WHERE ${AGENT};
UPDATE looks SET findings = (SELECT json_group_array(CASE WHEN ${FOUND} THEN json(json_remove(json_set(value, '$.kept', json(json_patch('{}', json_object('fact', json_extract(value, '$.fact'), 'said', json_extract(value, '$.said'))))), '$.fact', '$.said')) ELSE json(value) END) FROM json_each(findings)) WHERE findings LIKE '%"via":"agent:%';
UPDATE questions SET state = CASE state WHEN 'later' THEN 'later' ELSE 'open' END, answer = NULL, send_at = NULL, note = 'An agent had answered this, and it was not sent.' WHERE ${ANSWERED};
DELETE FROM settings WHERE key LIKE 'mark:by:%';
DROP TABLE agent_acts;
ALTER TABLE ideas DROP COLUMN via;
ALTER TABLE moves DROP COLUMN via;
ALTER TABLE finds DROP COLUMN via;
ALTER TABLE wishes DROP COLUMN via`);
  if (!db.prepare('SELECT 1 x FROM decided LIMIT 1').get()) db.exec('DROP TABLE decided');
}

export const squareMigrations: Migration[] = [['square-001', `
CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE pairing(code_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE TABLE sessions(hash TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, last_at INTEGER NOT NULL, expires_at INTEGER NOT NULL) STRICT;

-- T3 Code, as last seen. A machine is the T3 Code we signed in to, or one linked to it.
CREATE TABLE machines(id TEXT PRIMARY KEY, label TEXT NOT NULL, via TEXT, base TEXT, status TEXT NOT NULL, last_ok INTEGER, last_error TEXT) STRICT;
CREATE TABLE tasks(machine TEXT NOT NULL, thread_id TEXT NOT NULL, t3_project TEXT, project TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
  waiting INTEGER NOT NULL DEFAULT 0, agent TEXT, model TEXT, link TEXT, settled INTEGER NOT NULL DEFAULT 0, helper INTEGER NOT NULL DEFAULT 0, kept INTEGER NOT NULL DEFAULT -1, read_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY(machine, thread_id)) STRICT;
CREATE INDEX tasks_by_time ON tasks(updated_at DESC);
CREATE TABLE questions(id TEXT PRIMARY KEY, machine TEXT NOT NULL, thread_id TEXT NOT NULL, request_id TEXT NOT NULL, asked TEXT NOT NULL, first_at INTEGER NOT NULL,
  state TEXT NOT NULL, answer TEXT, said TEXT, send_at INTEGER, answered_at INTEGER, note TEXT, later_until INTEGER, UNIQUE(machine, request_id)) STRICT;
-- said: the five-minute answer that was passed on as this one, if it was. Then the words are kept there, once.
-- What this app sent on. T3 Code sees it arrive from a program, so this is how we know whose words they are.
-- own: how many of its first characters the owner typed. NULL is all of it. The rest is this app's, or something it quoted.
CREATE TABLE typed(machine TEXT NOT NULL, thread_id TEXT NOT NULL, hash TEXT NOT NULL, own INTEGER, PRIMARY KEY(machine, thread_id, hash)) STRICT, WITHOUT ROWID;
-- Agents this app starts for itself. They hand back a checked shape, never free action.
CREATE TABLE helpers(id TEXT PRIMARY KEY, purpose TEXT NOT NULL, ref TEXT, machine TEXT, thread_id TEXT, status TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER, error TEXT) STRICT;

-- Share
-- open: the owner lets bots read a picked post and guess on it before it goes up.
CREATE TABLE pieces(id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, open INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL, sources TEXT NOT NULL DEFAULT '[]',
  guessed TEXT NOT NULL DEFAULT '[]', origin TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, posted_at INTEGER, posted_url TEXT) STRICT;
CREATE TABLE files(id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, bytes INTEGER NOT NULL, sha TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE measures(id INTEGER PRIMARY KEY, piece TEXT, name TEXT NOT NULL, value REAL NOT NULL, at INTEGER NOT NULL, source TEXT NOT NULL) STRICT;
CREATE INDEX measures_by_piece ON measures(piece, name, at);

-- Hear
CREATE TABLE heard(id TEXT PRIMARY KEY, kind TEXT NOT NULL, platform TEXT NOT NULL, handle TEXT, url TEXT, text TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL, topic TEXT,
  machine TEXT, thread_id TEXT, reply TEXT, source TEXT NOT NULL, dedupe TEXT NOT NULL UNIQUE) STRICT;

-- Learn: guesses made before, results after
CREATE TABLE calls(id TEXT PRIMARY KEY, what TEXT NOT NULL, unit TEXT NOT NULL, family TEXT NOT NULL, ref TEXT, closes_at INTEGER NOT NULL, status TEXT NOT NULL, result REAL, closed_at INTEGER, created_at INTEGER NOT NULL) STRICT;
-- actor says who guessed: owner, writer, or conn:<connection>. who is only the name shown. stale: the post was rewritten since, and the owner has not said yet whether this still stands.
CREATE TABLE guesses(call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE, actor TEXT NOT NULL, who TEXT NOT NULL, value REAL NOT NULL, because TEXT, at INTEGER NOT NULL, stale INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(call_id, actor)) STRICT;

-- Five minutes a day. share: the owner asked for a post from this answer, so later drafts may use it too.
CREATE TABLE five(id TEXT PRIMARY KEY, day TEXT NOT NULL, ord INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, why TEXT NOT NULL, ref TEXT, project TEXT NOT NULL DEFAULT 'general', share INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, answer TEXT, audio TEXT, became TEXT, at INTEGER) STRICT;

-- The Night Shift
CREATE TABLE episodes(id TEXT PRIMARY KEY, n INTEGER NOT NULL, title TEXT NOT NULL, beats TEXT NOT NULL, options TEXT NOT NULL, facts TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL, voice TEXT, video TEXT, posted_url TEXT, posted_at INTEGER,
  votes TEXT NOT NULL DEFAULT '{}', votes_at INTEGER, winner INTEGER, machine TEXT, thread_id TEXT, created_at INTEGER NOT NULL) STRICT;

-- Your block. Places are used again, so each yes has its own id. Taking someone out ends that yes for good, in a restored backup too.
CREATE TABLE blocks(n INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, handle TEXT NOT NULL, platform TEXT NOT NULL, why TEXT NOT NULL, consent TEXT NOT NULL, heard TEXT, machine TEXT, thread_id TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL, done_at INTEGER) STRICT;
-- The same name on two platforms can be two people.
CREATE UNIQUE INDEX blocks_by_person ON blocks(platform, lower(handle));

-- Leftovers
CREATE TABLE wishes(id TEXT PRIMARY KEY, text TEXT NOT NULL, approved INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, result TEXT, created_at INTEGER NOT NULL, ran_at INTEGER) STRICT;
CREATE TABLE plan_readings(plan TEXT NOT NULL, window_min INTEGER NOT NULL, used REAL NOT NULL, resets_at INTEGER NOT NULL, at INTEGER NOT NULL, source TEXT NOT NULL, PRIMARY KEY(plan, window_min, resets_at)) STRICT;

-- The Stranger
CREATE TABLE visits(id TEXT PRIMARY KEY, address TEXT NOT NULL, goal TEXT NOT NULL, status TEXT NOT NULL, report TEXT, at INTEGER NOT NULL) STRICT;

-- The Loop. aims: what the owner is after. open: bots may see it and bring things for it. proof: how it is measured, in words or as a command. repo: whose issues and pull requests belong to it. auto: what it recommends is tested without asking first. project: its project in TensorBank, kept for when the machine is gone. rev: counts up with every change, so a press on an old screen is known.
CREATE TABLE aims(id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, look TEXT NOT NULL DEFAULT '', proof TEXT NOT NULL DEFAULT '', machine TEXT, t3_project TEXT, repo TEXT, auto INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, open INTEGER NOT NULL DEFAULT 0,
  looked_at INTEGER, project TEXT, rev INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL) STRICT;
CREATE TRIGGER aims_rev AFTER UPDATE OF kind, title, look, proof, machine, t3_project, repo, auto, active, open ON aims BEGIN UPDATE aims SET rev = rev + 1 WHERE id = new.id; END;
-- looks: the diary, one row for each time an agent read or looked. No aim: it sorted what was brought in, for all goals. run: what it went out with, while it is out. findings: what was worth knowing, each with the words it rests on, the goal it is for, and what the owner said to it. made: the ideas that came of it.
CREATE TABLE looks(id TEXT PRIMARY KEY, aim TEXT, goal TEXT NOT NULL, at INTEGER NOT NULL, night INTEGER NOT NULL DEFAULT 0, run TEXT, read INTEGER NOT NULL DEFAULT 0, findings TEXT NOT NULL DEFAULT '[]', made TEXT NOT NULL DEFAULT '[]', note TEXT NOT NULL DEFAULT '', skipped TEXT NOT NULL DEFAULT '', error TEXT) STRICT;
-- finds: what was brought in to be read. fact: the line in TensorBank it was saved as, by the owner's own press. mine: by the owner, whatever it says about who wrote it. ref: the request under Hear or the issue on GitHub that it is. state: new, then used if something came of it or none if not, with why. look: who read it. reads: how often it went to an agent that said nothing about it.
CREATE TABLE finds(id TEXT PRIMARY KEY, aim TEXT, source TEXT NOT NULL, url TEXT, who TEXT, mine INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL, by TEXT NOT NULL, state TEXT NOT NULL, ref TEXT, why TEXT, look TEXT, read_at INTEGER, reads INTEGER NOT NULL DEFAULT 0, fact TEXT, at INTEGER NOT NULL, dedupe TEXT NOT NULL UNIQUE) STRICT;
CREATE INDEX finds_by_ref ON finds(ref);
-- moves: what the owner put somewhere else than the agent did, in words, with both places and both goals. project: whose words they are, so that they go along only with goals of that project. The next sort learns from it.
CREATE TABLE moves(id TEXT PRIMARY KEY, item TEXT NOT NULL, words TEXT NOT NULL, was TEXT NOT NULL, put TEXT NOT NULL, was_goal TEXT, goal TEXT, project TEXT, at INTEGER NOT NULL) STRICT;
-- ideas: each goes once round. mark names it in a pull request. format: what a words idea becomes. on_: where it is tried and built. machine and thread_id: the task that builds it. repo: whose pull requests may move it. pr_by: 'You' when the owner said which one it is.
-- again: what the second agent counted. worth: what the owner said at the end. rec: the agent recommends it. against: something settled that it goes against, or ? if the agent named one that is not there. rules: what was settled that the agent had before it when it said so. queued_by: You, or auto for a goal that needs no asking. ord: its place in the queue.
-- since: when it last came before the owner. facts: every line TensorBank got about how it went, the last one last. owed: what it should know and does not yet, and why. project: whose it is in TensorBank, for good. plan: the goal as it was when this was approved, all of it if it was approved by itself, and what a test rests on if the owner did it.
-- knew: what was settled near it and stood beside it when the owner approved it. picked: the owner said yes to it themselves, whoever put it in the queue. tries: every finished test before the one in trial, so that a new one never takes the place of an old result.
-- attempt: the name under which its build was asked for, and attempt_at when, until T3 Code says it began or that it never did. rev: counts up with every change that somebody would want to see before pressing.
CREATE TABLE ideas(id TEXT PRIMARY KEY, mark TEXT NOT NULL UNIQUE, aim TEXT, kind TEXT NOT NULL, title TEXT NOT NULL, what TEXT NOT NULL, why TEXT NOT NULL, effort TEXT NOT NULL, hopes TEXT NOT NULL, evidence TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL, trial TEXT, again TEXT, format TEXT, public INTEGER NOT NULL DEFAULT 0,
  on_machine TEXT, on_project TEXT, machine TEXT, thread_id TEXT, repo TEXT, pr INTEGER, pr_by TEXT, piece TEXT, said TEXT, worth INTEGER, rec INTEGER NOT NULL DEFAULT 0, against TEXT, look TEXT, rules TEXT, project TEXT, plan TEXT, knew TEXT, picked INTEGER, tries TEXT NOT NULL DEFAULT '[]', attempt TEXT, attempt_at INTEGER, facts TEXT NOT NULL DEFAULT '[]', owed TEXT, rev INTEGER NOT NULL DEFAULT 1, queued_at INTEGER, queued_by TEXT, ord REAL, since INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, tried_at INTEGER, decided_at INTEGER, shipped_at INTEGER, told_at INTEGER, done_at INTEGER) STRICT;
CREATE TRIGGER ideas_rev AFTER UPDATE OF kind, title, what, why, hopes, format, state, aim, on_machine, on_project, project, repo, against, evidence, trial, again, plan ON ideas BEGIN UPDATE ideas SET rev = rev + 1 WHERE id = new.id; END;

-- GitHub, read only. open: GitHub said it is public the last time it was asked. seen_at: when the owner last looked at it here. mine: by someone who may write there. lane: where the owner put it on the roadmap here.
-- sha: what a pull request holds now. checked_sha: what its checks were read for, so that an old "passed" never stands beside new code.
CREATE TABLE repos(id TEXT PRIMARY KEY, about TEXT NOT NULL DEFAULT '{}', open INTEGER NOT NULL DEFAULT 0, seen_at INTEGER, read_at INTEGER, next_at INTEGER NOT NULL DEFAULT 0, error TEXT, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE gh_items(repo TEXT NOT NULL, n INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, who TEXT NOT NULL, mine INTEGER NOT NULL, state TEXT NOT NULL, draft INTEGER NOT NULL DEFAULT 0, labels TEXT NOT NULL DEFAULT '[]', comments INTEGER NOT NULL DEFAULT 0, reactions INTEGER NOT NULL DEFAULT 0,
  checks TEXT, sha TEXT, checked_sha TEXT, checked_at INTEGER, mark TEXT, lane TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_at INTEGER, merged_at INTEGER, PRIMARY KEY(repo, n)) STRICT;
CREATE TABLE gh_releases(repo TEXT NOT NULL, tag TEXT NOT NULL, title TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(repo, tag)) STRICT;
-- One row a day. NULL is not known, which is not the same as none.
CREATE TABLE gh_days(repo TEXT NOT NULL, day TEXT NOT NULL, stars INTEGER, views INTEGER, visitors INTEGER, clones INTEGER, PRIMARY KEY(repo, day)) STRICT;
`], ['square-002', `
-- Your website, one for now. address: what visitors open. preview: where a branch can be seen, with {branch} in it. main: the branch the site is built from. speaks: its /square.json answered in our form the last time. signups: how many get its news. mail_ok: it takes the key for the mailbox.
-- trouble: what is wrong with the mailbox. key_error: what is wrong with the key for GitHub. old: branches nobody needs any more, each with the commit we left it on. again: a backup was put back, so what is there has to be read once more.
CREATE TABLE site(id INTEGER PRIMARY KEY CHECK (id = 1), repo TEXT NOT NULL, address TEXT NOT NULL, preview TEXT NOT NULL, main TEXT NOT NULL DEFAULT 'main', speaks INTEGER NOT NULL DEFAULT 0, signups INTEGER, mail_at INTEGER, mail_ok INTEGER NOT NULL DEFAULT 0, trouble TEXT, key_error TEXT, old TEXT NOT NULL DEFAULT '[]', again INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL) STRICT;
-- What the Square makes for it. rev: counts up with every change of the words, and wrote is when. piece, piece_rev: the draft in Share it was made from, as it was then. projects: whose work is in it. state: draft, sending, preview, publishing, live, leaving, back or failed, and since when. at: what it was doing when it failed. seen: the rev that stood at its preview.
-- up: every version that is on main or under it, the newest last, each with its words and the names git gives its files. landed: the commit is there, and the site is still being built. branch, branch_sha: its preview, and our last commit on it. path: where the site says the page is.
CREATE TABLE site_items(id TEXT PRIMARY KEY, kind TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, rev INTEGER NOT NULL DEFAULT 1, title TEXT NOT NULL, body TEXT NOT NULL, piece TEXT, piece_rev TEXT, projects TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL, at TEXT, seen INTEGER, up TEXT NOT NULL DEFAULT '[]', branch TEXT, branch_sha TEXT, landed TEXT, path TEXT,
  error TEXT, votes TEXT, votes_at INTEGER, wrote INTEGER NOT NULL, since INTEGER NOT NULL, published_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
-- What people write on the website may come with an address to answer to. It is for the owner only, and goes along to no agent.
ALTER TABLE heard ADD COLUMN email TEXT;
`, {
  run: `DELETE FROM files WHERE owner IN (SELECT id FROM site_items); DELETE FROM site_items; DROP TABLE site_items; DELETE FROM site; DROP TABLE site; UPDATE heard SET email = NULL; ALTER TABLE heard DROP COLUMN email;`,
  changes: { files: { rows: 'owner IN (SELECT id FROM site_items)' } },
  goes: (db) => [
    ...counted(db, 'SELECT id FROM site', 'The connection to your website. The site itself stays as it is. Its keys stay on this machine, for when you update and connect it again.', ''),
    ...counted(db, 'SELECT id FROM site_items', 'One page for your website, as it is kept here, with its picture. What is on your site stays there.', '# pages for your website, as they are kept here, with their pictures. What is on your site stays there.'),
    ...counted(db, 'SELECT id FROM heard WHERE email IS NOT NULL', 'The e-mail address of one person who wrote on your website.', 'The e-mail addresses of # people who wrote on your website.'),
  ],
}], ['square-003', `
-- Model tests: the same words to two models, one after the other. machine, t3_project: where, or no project. project: whose it is in TensorBank. heard: the wish under Hear it came from. asked: the name and the page of who asked, if the owner names them. minutes: the most one may take.
-- runs: one for each model, under its letter, with its turn and what T3 Code said about it. words: what is said about each, and what that rests on. media: what each made, as links, words or pictures. checked: numbers the owner looked at. tries: how often both began. state: draft, running, stopped, writing or ready.
-- page: how far it ever came on the website: open, revealed or closed. It never goes back, because people know by then. votes: the last count, once the vote is over. rev: counts up with every change, so that a press on an old screen is known.
CREATE TABLE model_tests(id TEXT PRIMARY KEY, title TEXT NOT NULL, question TEXT NOT NULL, prompt TEXT NOT NULL DEFAULT '', minutes INTEGER NOT NULL DEFAULT 60, machine TEXT, t3_project TEXT, project TEXT NOT NULL DEFAULT 'general', heard TEXT, asked TEXT, runs TEXT NOT NULL DEFAULT '[]', words TEXT NOT NULL DEFAULT '{}', media TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '[]',
  checked TEXT NOT NULL DEFAULT '[]', tries INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL, page TEXT NOT NULL DEFAULT 'open', votes TEXT, error TEXT, rev INTEGER NOT NULL DEFAULT 1, started_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
-- Each go of a model by the name it was asked for, written down before it is. T3 Code shows the end of that name in the title, so one whose answer got lost is still known as ours, and one that works for no test any more is stopped.
CREATE TABLE model_goes(id TEXT PRIMARY KEY, machine TEXT NOT NULL, thread TEXT, at INTEGER NOT NULL) STRICT;
-- shown: this guess is on the board on the website. market: the address of the one market on Polymarket that asks the same.
ALTER TABLE calls ADD COLUMN shown INTEGER NOT NULL DEFAULT 0;
ALTER TABLE calls ADD COLUMN market TEXT;
`, {
  // A wish that became a test waits again. A model that is still at it works for nobody then: what it makes is not asked for.
  run: `UPDATE heard SET status = 'new' WHERE status = 'task' AND thread_id IS NULL AND id IN (SELECT heard FROM model_tests);
UPDATE helpers SET status = 'failed', finished_at = started_at, error = 'You went back to a version that does not know this work.' WHERE status = 'running' AND purpose IN ('report','guess');
UPDATE tasks SET helper = 1 WHERE thread_id IN (SELECT thread FROM model_goes);
DELETE FROM files WHERE owner IN (SELECT id FROM model_tests) OR owner IN (SELECT 'pic_' || id FROM model_tests);
DELETE FROM model_tests; DROP TABLE model_tests; DROP TABLE model_goes; ALTER TABLE calls DROP COLUMN market; ALTER TABLE calls DROP COLUMN shown;`,
  changes: { files: { rows: "owner IN (SELECT id FROM model_tests) OR owner IN (SELECT 'pic_' || id FROM model_tests)" }, heard: { columns: ['status'] }, helpers: { columns: ['status', 'finished_at', 'error'] }, tasks: { columns: ['helper'] } },
  goes: (db) => [
    ...counted(db, 'SELECT id FROM model_tests', 'One model test, with its pictures.', '# model tests, with their pictures.'),
    ...counted(db, "SELECT id FROM calls WHERE unit = 'date'", 'One guess at a day stays, but its day is shown as a plain number.', '# guesses at a day stay, but their days are shown as plain numbers.'),
    ...counted(db, 'SELECT id FROM calls WHERE shown != 0 OR market IS NOT NULL', 'That one guess stands on the board of your website, and its address on Polymarket.', 'Which # guesses stand on the board of your website, and their addresses on Polymarket.'),
  ],
}], ['square-004', `
-- Feedback for an app the owner uses and did not make. repo: where that app keeps its issues. who, intro, ask: the first and last words of the post.
-- ideas: up to three, each with its lines, its numbers there, what GitHub had when the owner looked, its scenes with their pictures, and what came of it. rev: counts up with every change, so that a press on an old screen is known.
CREATE TABLE packs(id TEXT PRIMARY KEY, app TEXT NOT NULL, repo TEXT, who TEXT NOT NULL DEFAULT '', intro TEXT NOT NULL, ask TEXT NOT NULL, ideas TEXT NOT NULL DEFAULT '[]', posted_url TEXT, posted_at INTEGER,
  rev INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
`, {
  run: 'DELETE FROM files WHERE owner IN (SELECT id FROM packs); DELETE FROM packs; DROP TABLE packs;',
  changes: { files: { rows: 'owner IN (SELECT id FROM packs)' } },
  goes: (db) => counted(db, 'SELECT id FROM packs', 'One post with feedback for an app you use, with its pictures.', '# posts with feedback for apps you use, with their pictures.'),
}], ['square-005', `
-- What a finished task did after its last change (square/tried.ts), and for which state of the task that was read. Counts and one word, never words of the work.
ALTER TABLE tasks ADD COLUMN tried TEXT;
ALTER TABLE tasks ADD COLUMN tried_at INTEGER NOT NULL DEFAULT 0;
-- The agent's last words, when they end with a question. The words themselves stand in TensorBank only, so forgetting them there is enough.
ALTER TABLE tasks ADD COLUMN asks TEXT;
-- The helpers an agent started by itself were counted as tasks until now.
UPDATE tasks SET helper = 1 WHERE thread_id LIKE 'thread:subagent:%';
-- What a helper was started for, and what a guess is about, are asked for with every card on the page.
CREATE INDEX helpers_by_ref ON helpers(ref);
CREATE INDEX calls_by_ref ON calls(ref);
-- Asked for with every look at T3 Code: the few tasks that move or wait, the few that nobody read yet, and what waits for an answer. The words after WHERE stand in the questions too (src/t3.ts), or SQLite does not use these.
CREATE INDEX tasks_moving ON tasks(machine) WHERE status IN ('preparing','queued','starting','running','waiting');
CREATE INDEX tasks_unread ON tasks(machine, updated_at) WHERE helper = 0 AND read_at < updated_at;
CREATE INDEX questions_by_state ON questions(machine, state);
`, {
  // Of the tasks everything here is read from T3 Code again when this step is taken once more.
  run: `DROP INDEX helpers_by_ref; DROP INDEX calls_by_ref; DROP INDEX tasks_moving; DROP INDEX tasks_unread; DROP INDEX questions_by_state;
DELETE FROM files WHERE owner IN (SELECT id FROM five WHERE ${FIVE});
DELETE FROM five WHERE ${FIVE};
ALTER TABLE tasks DROP COLUMN asks; ALTER TABLE tasks DROP COLUMN tried_at; ALTER TABLE tasks DROP COLUMN tried;`,
  changes: { files: { rows: `owner IN (SELECT id FROM five WHERE ${FIVE})` }, five: { rows: FIVE }, tasks: { columns: ['helper'] } },
  goes: (db) => [
    ...counted(db, "SELECT id FROM five WHERE project = 'only-me'", 'One question of your Five minutes about something that is only for you, with what you said to it.', '# questions of your Five minutes about things that are only for you, with what you said to them.'),
    ...counted(db, "SELECT id FROM five WHERE project != 'only-me' AND kind = 'missing' AND state = 'open'", 'One open question of your Five minutes about something your agents looked up in vain.', '# open questions of your Five minutes about things your agents looked up in vain.'),
    // Nothing of the data. But the connector of the versions before does not start by the name under which T3 Code asks for it (app/connector).
    ...counted(db, "SELECT id FROM connections WHERE revoked IS NULL AND name LIKE 'T3 Code on %'", 'TensorBank for the agents in T3 Code, where you switched it on with one press. It works again as soon as you update again.', 'TensorBank for the agents in T3 Code, where you switched it on with one press. It works again as soon as you update again.'),
  ],
}], ['square-006', `
-- What the owner's agents did here, or want to do (src/agents.ts). conn, who: which connection. thread: the task that asked. line: what it is, in one line, with names in the place of ids. code: four signs behind that line, so that no two that wait look alike. areas: every part of the Square something in it comes from, so that it is not read where one of them is closed.
-- Only while it waits for the owner's word: input, its fields. full: all of it, when the line could not hold it. more: what had to be looked up elsewhere for it.
-- state: asks, doing, done, failed, no, old or undone. pos: where the task ended when it was asked, so that only what the owner typed after it counts, or where their own line stood that it rests on. until: how long it waits. word: the owner's line it rests on. why: why it asked, or why it did not work. undo: how it is taken back.
-- ref: the answer that is on its way to T3 Code for it, by its question and the moment it was sent. It is done when that arrived.
CREATE TABLE agent_acts(id TEXT PRIMARY KEY, at INTEGER NOT NULL, conn TEXT NOT NULL, who TEXT NOT NULL, machine TEXT, thread TEXT, action TEXT NOT NULL, line TEXT NOT NULL, code TEXT, areas TEXT NOT NULL DEFAULT '', input TEXT, full TEXT, more TEXT, state TEXT NOT NULL, pos INTEGER,
  until INTEGER NOT NULL, word TEXT, why TEXT, undo TEXT, ref TEXT, ended INTEGER) STRICT;
CREATE INDEX agent_acts_by_time ON agent_acts(at);
-- Whose decision it was, where an agent carried it out (src/square/hand.ts): owner:<agent> at the owner's word, agent:<agent> by itself. Nothing: the owner themselves, or nobody.
ALTER TABLE ideas ADD COLUMN via TEXT;
ALTER TABLE moves ADD COLUMN via TEXT;
ALTER TABLE finds ADD COLUMN via TEXT;
ALTER TABLE wishes ADD COLUMN via TEXT;
-- Somebody was here before and went back: who had decided what then, wherever nobody decided anew since (nobodyElse).
CREATE TABLE IF NOT EXISTS decided${DECIDED};
UPDATE ideas SET via = d.via, worth = d.worth, queued_by = CASE d.state WHEN 'trying' THEN d.via ELSE ideas.queued_by END, said = CASE d.state WHEN 'no' THEN nullif(substr(ideas.said, length(d.via) + ${SAYS.length - 5}), '') ELSE ideas.said END, state = CASE d.state WHEN 'no' THEN 'no' ELSE ideas.state END
  FROM decided d WHERE d.what = 'ideas' AND d.id = ideas.id AND ideas.worth IS (CASE WHEN d.via LIKE 'agent:%' THEN NULL ELSE d.worth END) AND d.mark = ${WHEN} AND (d.state IS NOT 'no' OR ideas.state = 'later');
UPDATE ideas SET rev = rev - 1 WHERE via IS NOT NULL;
UPDATE finds SET via = d.via, fact = CASE WHEN d.via LIKE 'agent:%' AND d.mark IN (SELECT id FROM bank_facts) THEN d.mark ELSE finds.fact END FROM decided d WHERE d.what = 'finds' AND d.id = finds.id AND finds.state = 'used' AND coalesce(finds.fact, '') = CASE WHEN d.via LIKE 'agent:%' THEN '' ELSE d.mark END;
UPDATE moves SET via = d.via FROM decided d WHERE d.what = 'moves' AND d.id = moves.id;
UPDATE wishes SET via = d.via FROM decided d WHERE d.what = 'wishes' AND d.id = wishes.id;
UPDATE looks SET findings = (SELECT json_group_array(CASE WHEN json_extract(value, '$.kept') IS NULL THEN json(value) WHEN coalesce(json_extract(value, '$.fact'), json_extract(value, '$.said')) IS NOT NULL THEN json(json_remove(value, '$.kept', '$.via')) ELSE json(json_remove(json_patch(value, json_extract(value, '$.kept')), '$.kept')) END) FROM json_each(findings)) WHERE findings LIKE '%"kept":%';
DROP TABLE decided;
`, {
  run: nobodyElse,
  changes: {
    wishes: { rows: WISH }, moves: { rows: AGENT }, settings: { rows: "key LIKE 'mark:by:%'" }, questions: { some: ANSWERED, columns: ['state', 'answer', 'send_at', 'note'] },
    ideas: { some: `${AGENT} AND (state IN ('queued','trying','no') OR worth IS NOT NULL)`, columns: ['state', 'said', 'worth', 'trial', 'since', 'queued_at', 'queued_by', 'plan', 'knew', 'picked', 'rev'] },
    finds: { some: AGENT, columns: ['fact'] }, looks: { some: "findings LIKE '%\"via\":\"agent:%'", columns: ['findings'] },
  },
  goes: (db) => [
    // What asks for a yes is named one by one, and the rest is a list that grows by itself. The one that asks for this very thing does not count.
    ...counted(db, "SELECT id FROM agent_acts WHERE state != 'asks' AND action != 'updates/back'", 'The list of what your agents did here (1)', 'The list of what your agents did here (#)', true),
    ...counted(db, "SELECT id FROM agent_acts WHERE state = 'asks' AND action != 'updates/back'", 'One thing that an agent wants to do and that waits for your yes.', '# things that agents want to do and that wait for your yes.'),
    ...counted(db, `SELECT id FROM wishes WHERE ${WISH}`, 'One wish that an agent wrote and that did not run yet. An older version would take it for yours.', '# wishes that agents wrote and that did not run yet. An older version would take them for yours.'),
    ...counted(db, `SELECT id FROM ideas WHERE ${AGENT} AND state = 'queued'`, 'The place of one idea in the queue, where an agent put it. There it asks you first.', 'The places of # ideas in the queue, where agents put them. There they ask you first.'),
    ...counted(db, `SELECT id FROM ideas WHERE ${AGENT} AND (worth IS NOT NULL OR (${NO})) UNION ALL SELECT id FROM finds WHERE ${AGENT} AND fact IS NOT NULL UNION ALL SELECT looks.id || '#' || j.key FROM looks, json_each(looks.findings) j WHERE looks.findings LIKE '%"via":"agent:%' AND ${FOUND.replaceAll('(value,', '(j.value,')}`, 'One decision that an agent made by itself in the Loop. In that version nobody has decided it yet, and it is back when you update again.', '# decisions that agents made by themselves in the Loop. In that version nobody has decided them yet, and they are back when you update again.'),
    ...counted(db, `SELECT id FROM moves WHERE ${AGENT}`, 'That an agent put one thing somewhere else in the Loop. The thing itself stays where it is.', 'That agents put # things somewhere else in the Loop. The things themselves stay where they are.'),
    ...counted(db, `SELECT id FROM questions WHERE ${ANSWERED}`, 'One answer that an agent gave and that has not arrived. The question waits for you again.', '# answers that agents gave and that have not arrived. The questions wait for you again.'),
  ],
}]];
