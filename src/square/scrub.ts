// Forgetting means everywhere in this app. TensorBank erases its own copies; this clears the other places the same words sat.
// Runs after every Forget and at every start, so a restored backup cannot bring them back. The same rules, only looked at, say beforehand what a Forget would take along.
// Two things lead here: where words came from (each draft and question remembers), and the words themselves, for text that was made from them without saying so.
import type { Bank } from '../bank/bank.ts';
import { isStop, runsIn, words } from '../bank/text.ts';
import type { Db, Row } from '../core/db.ts';
import { sha, UserError } from '../core/util.ts';
import type { Files } from './files.ts';
import type { Source } from './share.ts';

interface Ref { ref: string; title?: string; from?: string; lines?: number[] }
/** What goes with the forgotten words. `drafts` by title, `posted` stay up but lose their sources, `copies` of the words in `projects`, `other` in plain words, `stay`: messages and settled facts that say something alike and are left. `seen` names exactly this list. */
export interface Along { drafts: string[]; posted: number; recordings: number; other: string[]; copies: number; projects: string[]; stay: number; seen: string }
type Target = { evidenceId?: string; factId?: string };
/** What stands in the place of a finding that went. `idea` says that nothing is left to answer. */
const GONE = { gone: true, idea: 'gone', says: '', means: '', quote: '', source: 'No link', ref: '', url: null, checked: '' };

/** Said on a page that is on the owner's website and holds forgotten words. Nobody but the owner takes it down. */
export const STILL_UP = 'You forgot words that stand on this page, and it is still on your site. Take it back, or change it. GitHub keeps them in its history.';

/** Somebody took back their yes, or was taken out of the Square. The list of what agents did does not name them either. */
export function unnamed(db: Db, handle: string): void {
  db.run(`UPDATE agent_acts SET line = 'About somebody who is not in the Square any more', input = NULL, full = NULL, more = NULL, word = NULL, why = NULL, undo = NULL, state = CASE WHEN state = 'asks' THEN 'old' ELSE state END WHERE action LIKE 'blocks/%' AND instr(lower(line || COALESCE(input, '') || COALESCE(full, '')), lower(?))`, handle);
}
export function scrub(db: Db, files: Files, bank: Bank): number {
  const p = plan(db, bank), fresh = !!db.get('SELECT 1 x FROM bank_gone');
  db.tx(() => {
    p.act.forEach((go) => go(files));
    for (const m of p.marks) db.run('INSERT OR IGNORE INTO bank_erased(hash, at) VALUES(?, ?)', m, Date.now());
  });
  const labels = p.labels();
  // Out of the index and the log as well, not only out of the tables. Once, because it writes the whole index anew. The words themselves go last, so whatever is cut off before that is done again at the next start.
  if (fresh || labels) bank.clean(() => db.run('DELETE FROM bank_gone'));
  else if (p.act.length) bank.clean(undefined, false);
  return p.act.length;
}
/** The same, before it happens. Without `stay` nobody counts what is alike and stays: that is only shown, and every text is read for it. */
export function along(db: Db, bank: Bank, target: Target, stay = true): Along {
  return plan(db, bank, target, stay).along;
}

const meant = (w: string[]) => w.filter((x) => !isStop(x) && (x.length > 2 || /\p{N}/u.test(x))).length;
const flat = (s: string) => words(s).join(' ');
/** Without the quotes and brackets that somebody put around it. */
const bare = (s: string) => s.replace(/^[“"'(\[]+|[”"')\],;:]+$/g, '');
/** Every piece of text in a stored value. */
const strings = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []);
/** What was looked at already, for as long as nothing more is forgotten. The same texts are asked about again with every look at the screen. */
const looked = new WeakMap<Db, { at: string; known: Map<string, string | null> }>();
/** Words the owner forgot do not come back, whoever brings them and whatever stands around them: "Message from Tuesday: ..." is the same words. The one check for everything that comes in, that an agent hands back, and that goes out to one.
 * Gives the first of them in these values. Five words or more are found inside a text too, a shorter line only when it is all there is. */
export function recalled(d: { db: Db; bank: Bank }, v: unknown, projects: string[]): string | null {
  const last = d.db.get('SELECT rowid AS n, hash FROM bank_erased ORDER BY rowid DESC LIMIT 1');
  if (!last) return null;
  const at = `${last.n} ${last.hash} ${projects.join(' ')}`;
  let seen = looked.get(d.db);
  if (seen?.at !== at || seen.known.size > 2000) looked.set(d.db, (seen = { at, known: new Map() }));
  for (const s of strings(v).map((x) => x.trim())) {
    if (!s) continue;
    const key = sha(s);
    if (!seen.known.has(key)) seen.known.set(key, find(d, s, projects));
    const hit = seen.known.get(key);
    if (hit) return hit;
  }
  return null;
}
function find({ db, bank }: { db: Db; bank: Bank }, s: string, projects: string[]): string | null {
  if (!db.get(`SELECT 1 x FROM bank_erased WHERE hash LIKE 't:%' LIMIT 1`)) return null;
  const known = (s: string) => projects.some((p) => bank.forgotten(s, p)), sizes = bank.erasedLengths();
  if (!sizes && known(s)) return s;
  if (sizes) {
    // Only a run of as many words as something forgotten has can be it.
    const text = bank.redact(s).text, w = [...text.matchAll(/\S+/g)], parts: string[] = [];
    if (sizes.includes(w.length) && known(s)) return s;
    for (const [a, n] of bank.mayBeForgotten(w.map((x) => x[0]))) parts.push(bare(text.slice(w[a]!.index, w[a + n - 1]!.index! + w[a + n - 1]![0].length)));
    return bank.forgottenAny(parts, projects);
  }
  // A list from before lengths were kept: runs of up to six sentences, and in a short text every run of words.
  const at = [0, ...[...s.matchAll(/(?<=[.!?…])\s+|\n+/g)].map((m) => m.index! + m[0].length), s.length];
  for (let i = 0; i + 1 < at.length; i++) for (let j = i + 1; j < at.length && j <= i + 6; j++) {
    const part = s.slice(at[i], at[j]).trim();
    if (words(part).length >= 5 && known(part)) return part;
  }
  if (s.length <= 4000) for (let i = 0; i + 1 < at.length; i++) {
    const line = bank.redact(s.slice(at[i], at[i + 1])).text, w = [...line.matchAll(/\S+/g)].slice(0, 80), parts: string[] = [];
    for (let a = 0; a < w.length; a++) for (let b = a + 4; b < w.length; b++) parts.push(bare(line.slice(w[a]!.index, w[b]!.index! + w[b]![0].length)));
    const hit = bank.forgottenAny(parts, projects);
    if (hit) return hit;
  }
  return null;
}
/** The same as a refusal. `theirs`: the one who wrote it hears which words. Where the answer is kept, it does not say them. */
export function noRecall(d: { db: Db; bank: Bank }, v: unknown, projects: string[], theirs = false): void {
  const w = recalled(d, v, projects);
  if (w) throw new UserError(theirs ? `The owner had these words forgotten here, so they cannot come back. Take them out: “${w.length > 200 ? `${w.slice(0, 200)}…` : w}”` : 'It repeated words you asked to forget, so it was not kept.', 409);
}
/** Does a text repeat something forgotten? Five words in a row of which three mean something, or the whole of a shorter one. `part`: is a short label only a piece of it? */
function echo(texts: string[]) {
  const runs = new Set<string>(), whole = texts.map((t) => ` ${flat(t)} `), rare = new Set<string>();
  for (const t of texts) {
    const w = words(t);
    for (const x of w) if (!isStop(x) && x.length > 3) rare.add(x);
    if (w.length < 5) {
      if (meant(w) >= 2) runs.add(w.join(' '));
    } else for (let i = 0; i + 5 <= w.length; i++) if (meant(w.slice(i, i + 5)) >= 3) runs.add(w.slice(i, i + 5).join(' '));
  }
  const repeats = runsIn(runs);
  return {
    repeats, any: (v: unknown) => texts.length > 0 && strings(v).some(repeats),
    part: (s: string) => meant(words(s)) >= 2 && whole.some((t) => t.includes(` ${flat(s)} `)),
    shares: (s: string) => words(s).some((x) => rare.has(x)),
  };
}

function plan(db: Db, bank: Bank, next?: Target, stay = true): { act: ((files: Files) => void)[]; marks: Set<string>; labels: () => number; along: Along } {
  const act: ((files: Files) => void)[] = [], marks = new Set<string>(), seen: unknown[] = [], other = new Map<string, number>();
  const out: Along = { drafts: [], posted: 0, recordings: 0, other: [], copies: 0, projects: [], stay: 0, seen: '' };
  const ahead = next ? bank.forgetPlan(next) : null, took = new Set(ahead?.evidence.map((e) => e.id)), facts = new Set(ahead?.facts);
  // Looking ahead, only the new ones count. What is erased already has had its turn.
  const erased = new Set(ahead ? ahead.evidence.filter((e) => e.ref).map((e) => `r:${sha(`${e.source}:${e.ref}`)}`) : db.all('SELECT hash FROM bank_erased').map((r) => r.hash as string));
  const none = { act, marks, labels: () => 0, along: out };
  const texts = ahead ? ahead.texts : db.all('SELECT text FROM bank_gone').map((r) => r.text as string), e = echo(texts);
  if (!erased.size && !texts.length && !ahead) return none;
  if (ahead) {
    out.copies = ahead.evidence.length;
    out.projects = [...new Set(ahead.evidence.map((e) => e.project))];
    seen.push(ahead.evidence.map((e) => e.id).sort(), [...facts].sort());
  }
  const gone = (source: 'answer' | 'thread', ref: string) => erased.has(`r:${sha(`${source}:${ref}`)}`), was = (kind: string, id: string) => erased.has(`x:${sha(`${kind}:${id}`)}`);
  /** One thing that goes. Marked by its own id, so a backup from before today loses it again. */
  const go = (kind: string, row: Row, what: string | null, fn: (files: Files) => void, owner?: string) => {
    seen.push([kind, row.id, sha(JSON.stringify(row))]);
    marks.add(`x:${sha(`${kind}:${row.id}`)}`);
    if (what) other.set(what, (other.get(what) ?? 0) + 1);
    if (owner) {
      const f = db.all('SELECT id FROM files WHERE owner = ? ORDER BY id', owner).map((x) => x.id);
      // Pictures go with what they belong to. Only what was spoken or filmed is counted by itself.
      if (!owner.startsWith('pic_')) out.recordings += f.length;
      seen.push(f);
    }
    act.push(fn);
  };
  const blanked = new Set<string>(), label = (s: string) => blanked.add(flat(s).slice(0, 200));

  // The name of a task is often its first words.
  for (const t of db.all('SELECT machine, thread_id, title, kept FROM tasks')) {
    const at = `${t.machine}/${t.thread_id}`, mark = `r:${sha(`thread:title:${at}`)}`;
    if (t.title === 'A task') continue;
    const own = () => {
      if (ahead) return ahead.evidence.some((x) => x.ref && (x.ref.startsWith(`${at}#`) || x.ref.startsWith(`${at}?`)));
      for (let i = 0; i <= t.kept; i++) if (gone('thread', `${at}#${i}`)) return true;
      return false;
    };
    if (!erased.has(mark) && !(texts.length && (e.repeats(t.title) || e.part(t.title) || (e.shares(t.title) && own())))) continue;
    label(t.title);
    marks.add(mark);
    go('task', { ...t, id: at }, 'the name of a task', () => void db.run(`UPDATE tasks SET title = 'A task' WHERE machine = ? AND thread_id = ?`, t.machine, t.thread_id));
  }
  const titles = [...blanked];
  const names = (s: string) => titles.length > 0 && titles.some((x) => ` ${flat(s)} `.includes(` ${x} `));

  // An answer still on its way is stopped, and the question asks again.
  const unanswer = (id: string) => act.push(() => void db.run(`UPDATE questions SET answer = NULL, said = NULL, state = CASE WHEN state = 'sending' THEN 'open' ELSE state END, note = CASE WHEN state = 'sending' THEN 'You forgot that answer before it was sent.' ELSE note END, send_at = NULL WHERE id = ?`, id));
  // One answer can sit in two places: the five minutes, and the task it was passed on to. Forgetting it in one forgets it in both.
  const dropped = new Set<string>();
  for (const f of db.all('SELECT * FROM five WHERE answer IS NOT NULL')) if (gone('answer', `five/${f.id}`)) {
    dropped.add(f.id);
    go('answer', f, null, (files) => {
      files.remove(f.id);
      db.run(`UPDATE five SET answer = NULL, audio = NULL, became = NULL, state = 'gone' WHERE id = ?`, f.id);
    }, f.id);
    for (const q of db.all('SELECT id FROM questions WHERE said = ? AND answer IS NOT NULL', f.id)) unanswer(q.id);
  }
  for (const q of db.all('SELECT id, machine, thread_id, asked FROM questions WHERE answer IS NOT NULL AND said IS NULL')) if ((JSON.parse(q.asked) as unknown[]).some((_, i) => gone('answer', `${q.machine}/${q.thread_id}?${q.id}#${i}`))) unanswer(q.id);

  // What an agent asked can repeat it. An answered one keeps the owner's answer. One that waits is answered in T3 Code, which still has the words.
  for (const q of db.all(`SELECT * FROM questions WHERE asked LIKE '%"question":"_%'`)) {
    const asked = JSON.parse(q.asked) as Row[];
    if (!was('question', q.id) && !e.any(asked)) continue;
    asked.forEach((a) => label(a.question));
    const waits = ['open', 'later', 'unsure', 'sending'].includes(q.state);
    if (waits) marks.add(`r:${sha(`thread:ask:${q.machine}/${q.request_id}`)}`);
    go('question', q, waits ? 'a question that waits (answer it in T3 Code)' : 'an old question', () => void db.run(`UPDATE questions SET asked = ?, state = CASE WHEN ? THEN 'gone' ELSE state END, note = CASE WHEN ? THEN 'You forgot words in it. Answer it in T3 Code.' ELSE note END, send_at = NULL WHERE id = ?`, JSON.stringify(asked.map((a) => ({ ...a, header: '', question: '', options: [] }))), +waits, +waits, q.id));
  }
  // So can the questions this app puts together itself, from the name of a task or from two facts that disagree.
  const missing = (id: string) => facts.has(id) || (!ahead && !db.get('SELECT 1 x FROM bank_facts WHERE id = ?', id));
  for (const f of db.all(`SELECT * FROM five WHERE text != ''`)) {
    const [kind, a, b] = String(f.ref ?? '').split(':'), about = kind === 'promise' ? [a!] : kind === 'conflict' ? [a!, b].filter((x) => x !== undefined) : [];
    if (!was('five', f.id) && !about.some((x) => missing(x!)) && !e.any([f.text, f.why]) && !names(f.text) && !names(f.why)) continue;
    label(f.text);
    const keeps = f.state === 'answered' && !dropped.has(f.id);
    go('five', f, 'a question from your five minutes', (files) => {
      if (!keeps) files.remove(f.id);
      db.run(`UPDATE five SET text = ?, why = '', state = CASE WHEN ? THEN state ELSE 'gone' END WHERE id = ?`, keeps ? 'A question about something you forgot' : '', +keeps, f.id);
    }, keeps || dropped.has(f.id) ? undefined : f.id);
  }
  for (const m of db.all(`SELECT key AS id, value FROM settings WHERE key LIKE 'mark:ask:%'`)) if (was('ask', m.id) || e.any(JSON.parse(JSON.parse(m.value)).question)) go('ask', m, 'a question an agent left', () => void db.run('DELETE FROM settings WHERE key = ?', m.id));
  for (const g of db.all('SELECT id, text FROM bank_gaps')) if (was('gap', g.id) || e.any(g.text)) go('gap', g, 'a question an agent asked', () => void db.run('DELETE FROM bank_gaps WHERE id = ?', g.id));
  // The line about what an agent did can repeat it, and so can the owner's answer to that. What was done stays done, without the words.
  for (const a of db.all('SELECT id, action, line, input, full, more, word, why, undo, state FROM agent_acts')) if (was('act', a.id) || e.any([a.line, a.input, a.full, a.more, a.word, a.why, a.undo])) {
    const clear = () => void db.run(`UPDATE agent_acts SET line = 'Something you forgot', input = NULL, full = NULL, more = NULL, word = NULL, why = NULL, undo = NULL, state = CASE WHEN state = 'asks' THEN 'old' ELSE state END WHERE id = ?`, a.id);
    // An agent that asks for this very Forget says what it is about. That line goes too, and is no news to whoever looked before it was written.
    if (a.action === 'bank/forget') marks.add(`x:${sha(`act:${a.id}`)}`), act.push(clear);
    else go('act', a, 'a line about what an agent did', clear);
  }
  // Someone who took back their yes is not shown again.
  if (!ahead) for (const b of db.all('SELECT * FROM blocks')) if (erased.has(`b:${sha(b.id)}`)) act.push(() => { db.run('DELETE FROM blocks WHERE id = ?', b.id); unnamed(db, String(b.handle)); });

  /** Were these the words that are now forgotten? */
  const lost = (m: Ref) => {
    if (m.from?.startsWith('five/')) return gone('answer', m.from);
    if (!m.from?.startsWith('thread:')) return false;
    return (m.lines ?? []).some((i) => gone('thread', `${m.from!.slice(7)}#${i}`));
  };
  /** A source of forgotten words goes whole: its quote, and what was claimed from it, which may never have been public. */
  const hit = (s: Row) => e.any([s.quote, s.claim, s.shows]), keep = <T extends { ref: string; quote: string }>(list: T[], bad: Set<string>) => list.filter((s) => s.ref === 'owner' || !(bad.has(s.ref) || hit(s)));
  const cleared = (refs: Ref[], bad: Set<string>) => refs.map((r) => (bad.has(r.ref) || e.any(r.title) ? { ref: r.ref, title: 'Forgotten' } : names(r.title ?? '') ? { ...r, title: 'A task' } : r));

  // A draft made from forgotten words, or repeating them anywhere, goes. What is already posted is public: its own text stays, its sources go.
  for (const p of db.all('SELECT * FROM pieces')) {
    const o = JSON.parse(p.origin), refs = (o.refs ?? []) as Ref[], bad = new Set(refs.filter(lost).map((r) => r.ref)), sources = JSON.parse(p.sources) as Source[];
    if (o.agent !== undefined) {
      // A draft an agent handed over was checked against TensorBank, so it is checked against it again.
      const mine = sources.filter((s) => s.ok && s.ref !== 'owner' && s.quote), on = mine.length ? bank.onRecord(mine.map((s) => s.quote), [o.project], ahead ? { without: [...took] } : {}) : [], had = ahead && mine.length ? bank.onRecord(mine.map((s) => s.quote), [o.project]) : null;
      mine.forEach((s, i) => !on[i] && (!had || had[i]) && bad.add(s.ref));
    }
    const says = e.any([p.title, JSON.parse(p.body), sources.filter((s) => s.ref !== 'owner'), JSON.parse(p.guessed), o]);
    if (p.status !== 'posted') {
      if (!bad.size && !says && !was('piece', p.id)) continue;
      out.drafts.push(p.title);
      go('piece', p, null, (files) => {
        files.remove(p.id);
        db.run('DELETE FROM calls WHERE ref = ?', `piece:${p.id}`);
        db.run('DELETE FROM pieces WHERE id = ?', p.id);
      }, p.id);
    } else if (bad.size || was('posted', p.id) || sources.some((s) => s.ref !== 'owner' && hit(s)) || e.any([p.title, JSON.parse(p.guessed), refs.map((r) => r.title)])) {
      out.posted++;
      go('posted', p, null, () => {
        const t = e.any(p.title) || e.part(p.title) ? 'A post' : p.title;
        db.run('UPDATE pieces SET title = ?, sources = ?, guessed = \'[]\', origin = ? WHERE id = ?', t, JSON.stringify(keep(sources, bad)), JSON.stringify({ ...o, refs: cleared(refs, bad) }), p.id);
        if (t !== p.title) db.run('UPDATE calls SET what = ? WHERE ref = ?', t, `piece:${p.id}`);
      });
    }
  }
  for (const x of db.all('SELECT * FROM episodes')) {
    const f = JSON.parse(x.facts), plans = JSON.parse(x.options) as { label: string; task: string }[], refs = (f.refs ?? f.material ?? []) as Ref[], bad = new Set(refs.filter(lost).map((r) => r.ref));
    if (x.status !== 'posted') {
      if (!bad.size && !was('episode', x.id) && !e.any([x.title, JSON.parse(x.beats), JSON.parse(x.options), f])) continue;
      out.drafts.push(x.title);
      go('episode', x, null, (files) => {
        files.remove(x.id);
        db.run('DELETE FROM episodes WHERE id = ?', x.id);
      }, x.id);
    } else if (bad.size || was('told', x.id) || (f.list ?? []).some((s: Row) => s.ref !== 'owner' && hit(s)) || e.any([x.title, plans.map((o) => o.task), refs.map((r) => r.title)])) {
      out.posted++;
      go('told', x, null, () => void db.run('UPDATE episodes SET title = ?, options = ?, facts = ? WHERE id = ?', e.any(x.title) || e.part(x.title) ? 'An episode' : x.title, JSON.stringify(plans.map((o) => (e.any(o.task) ? { ...o, task: o.label } : o))), JSON.stringify({ ...f, list: keep(f.list ?? [], bad), refs: cleared(refs, bad) }), x.id));
    }
  }
  // Pages for the website. One that is on it is public: it is named, and stays until the owner takes it back. What is not out goes, and so does an older version that taking it back would bring up again.
  for (const i of db.all('SELECT * FROM site_items')) {
    const up = JSON.parse(i.up) as Row[], top = up.at(-1), says = (x: Row) => e.any([x.title, String(x.slug).replaceAll('-', ' '), x.body]), at = (x: Row) => ({ id: `${i.id}:${x.rev}`, title: x.title });
    const from = !!i.piece && (was('piece', i.piece) || marks.has(`x:${sha(`piece:${i.piece}`)}`)), own = was('site', i.id) || was('change', at(i).id) || from || says({ ...i, body: JSON.parse(i.body) });
    const shown = !!top && (was('shown', at(top).id) || says(top) || (own && i.rev === top.rev)), old = up.slice(0, -1).filter((x) => was('older', at(x).id) || says(x));
    old.forEach((x, n) => go('older', at(x), 'an earlier version of a page on your website', () => void (n || db.run('UPDATE site_items SET up = ? WHERE id = ?', JSON.stringify(up.filter((y) => !old.includes(y))), i.id))));
    if (own && !top && i.state !== 'publishing') {
      go('site', { id: i.id, title: i.title, rev: i.rev }, i.branch_sha ? 'a page at a preview address (the preview itself is deleted where your site is hosted)' : 'a page for your website', (files) => {
        files.remove(i.id);
        if (i.branch_sha) db.run(`UPDATE site SET old = json_insert(old, '$[#]', json_object('branch', ?, 'sha', ?))`, i.branch, i.branch_sha);
        db.run('DELETE FROM site_items WHERE id = ?', i.id);
      }, i.id);
      continue;
    }
    if (shown || (own && i.state === 'publishing')) go('shown', at(shown ? top! : i), 'a page that is still on your website (take it back there)', () => void db.run('UPDATE site_items SET error = ? WHERE id = ?', STILL_UP, i.id));
    // Known again when it was taken back: then nothing keeps these words here.
    if (own && (shown || i.state === 'publishing')) marks.add(`x:${sha(`change:${at(i).id}`)}`);
    else if (own) go('change', at(i), 'a change to a page on your website', () => {
      if (i.branch_sha) db.run(`UPDATE site SET old = json_insert(old, '$[#]', json_object('branch', ?, 'sha', ?))`, i.branch, i.branch_sha);
      db.run(`UPDATE site_items SET title = ?, slug = ?, body = ?, rev = rev + 1, state = CASE state WHEN 'leaving' THEN state ELSE 'live' END, landed = CASE state WHEN 'leaving' THEN landed END, error = NULL, piece_rev = NULL, branch = NULL, branch_sha = NULL WHERE id = ?`, top!.title, top!.slug, JSON.stringify(top!.body), i.id);
    });
  }
  // Model tests. The page that was made from one is in the list above, so what is public is named there and stays until the owner takes it back.
  for (const t of db.all('SELECT * FROM model_tests')) if (was('test', t.id) || e.any([t.title, t.question, t.prompt, t.error, ...['words', 'media', 'notes', 'checked', 'asked', 'runs'].map((k) => JSON.parse(t[k] ?? 'null'))])) go('test', { id: t.id, title: t.title, prompt: t.prompt, words: t.words, checked: t.checked }, 'a model test', (files) => {
    files.remove(`pic_${t.id}`);
    // An agent that still works on it is stopped at the next look at T3 Code (src/square/tests.ts), and whoever wished for it waits again.
    db.run('DELETE FROM model_tests WHERE id = ?', t.id);
    db.run(`UPDATE heard SET status = 'new' WHERE id = ? AND status = 'task' AND thread_id IS NULL`, t.heard);
  }, `pic_${t.id}`);
  // Feedback for an app. One that waits goes whole, with its pictures, if the owner's own words are in it. One that is out is public, its post, its reply and its video: that stays.
  // What was looked for on GitHub, and the titles of strangers that were found, go by themselves.
  for (const p of db.all('SELECT * FROM packs')) {
    const ideas = JSON.parse(p.ideas) as Row[], own = ideas.map(({ looked, ...i }) => [i, i.title.join(' ')]);
    if (!p.posted_at && (was('pack', p.id) || e.any([p.app, p.repo, p.who, p.intro, p.ask, own]))) {
      // Its pictures are in the row, so the list that was shown names exactly these.
      go('pack', p, `your feedback for ${p.app}${own.some(([i]) => (i as Row).beats.some((b: Row) => b.shot || b.to)) ? ' with its pictures' : ''}`, (files) => {
        files.remove(p.id);
        db.run('DELETE FROM packs WHERE id = ?', p.id);
      });
      continue;
    }
    // Known by its own moment: the next look for the same idea is another one.
    const name = (i: Row) => `${i.id}:${i.looked.at}`;
    for (const i of ideas) if (i.looked && (was('lookup', name(i)) || e.any([i.looked.words, i.looked.hits.map((h: Row) => h.title)]))) go('lookup', { id: name(i), looked: i.looked }, 'what you looked for on GitHub', () => {
      // Of one that is out the links stay: they stand in its reply. One that waits is looked for again.
      const now = JSON.parse(db.get('SELECT ideas FROM packs WHERE id = ?', p.id)!.ideas) as Row[], rest = (l: Row) => (p.posted_at ? { ...l, words: 'Forgotten', hits: l.hits.map((h: Row) => ({ ...h, title: 'Forgotten' })) } : null);
      db.run('UPDATE packs SET ideas = ?, rev = rev + 1 WHERE id = ?', JSON.stringify(now.map((x) => (x.id === i.id ? { ...x, looked: rest(x.looked) } : x))), p.id);
    });
  }
  // The small places: guesses, wishes and drafted replies.
  for (const c of db.all(`SELECT * FROM calls WHERE ref IS NULL OR ref NOT LIKE 'piece:%' OR substr(ref, 7) NOT IN (SELECT id FROM pieces)`)) if (was('call', c.id) || e.any(c.what)) go('call', c, 'the name of a guess', () => void db.run(`UPDATE calls SET what = 'A guess' WHERE id = ?`, c.id));
  for (const g of db.all(`SELECT call_id || ' ' || actor AS id, call_id, actor, because FROM guesses WHERE because IS NOT NULL`)) if (was('why', g.id) || e.any(g.because)) go('why', g, 'the reason for a guess', () => void db.run('UPDATE guesses SET because = NULL WHERE call_id = ? AND actor = ?', g.call_id, g.actor));
  for (const w of db.all('SELECT * FROM wishes')) if (was('wish', w.id) || e.any([w.text, w.result ? JSON.parse(w.result) : null])) go('wish', w, 'a wish', () => void db.run('DELETE FROM wishes WHERE id = ?', w.id));
  for (const h of db.all('SELECT id, reply FROM heard WHERE reply IS NOT NULL')) if (was('reply', h.id) || e.any(JSON.parse(h.reply))) go('reply', h, 'a drafted reply', () => void db.run('UPDATE heard SET reply = NULL WHERE id = ?', h.id));

  // The Loop: goals, what was brought in, and ideas.
  for (const a of db.all('SELECT * FROM aims')) if (was('aim', a.id) || e.any([a.title, a.look, a.proof])) go('aim', a, 'a goal in the Loop', () => void db.run('DELETE FROM aims WHERE id = ?', a.id));
  for (const f of db.all('SELECT * FROM finds')) if (was('find', f.id) || e.any([f.text, f.who, f.why])) {
    // Known again by its own name too, so Hear, GitHub and a bot do not bring it back as something new (src/square/loop.ts).
    for (const name of [f.dedupe, f.ref]) if (name) marks.add(`x:${sha(`drop:${name}`)}`);
    go('find', f, 'something brought in for the Loop', () => void db.run('DELETE FROM finds WHERE id = ?', f.id));
  }
  for (const m of db.all('SELECT * FROM moves')) if (was('move', m.id) || e.any(m.words)) go('move', m, 'something you put elsewhere in the Loop', () => void db.run('DELETE FROM moves WHERE id = ?', m.id));
  /** What something that goes rested on. If nothing else came of one of these, it is read once more. */
  const freed = new Set<string>();
  // Only what holds the words goes. What else the same agent found on the same day has nothing to do with them.
  for (const l of db.all('SELECT * FROM looks')) {
    // An agent that is out with them comes back to nothing, so what it says is not kept either.
    if (l.run) { if (was('look', l.id) || e.any([l.goal, JSON.parse(l.run)])) go('look', l, 'a look in the Loop', () => void db.run('DELETE FROM looks WHERE id = ?', l.id)); continue; }
    const found = JSON.parse(l.findings) as Row[], name = (f: Row) => `${l.id}:${sha(JSON.stringify([f.says, f.quote]))}`, bad = found.map((f, n) => [f, n] as const).filter(([f]) => !f.gone && (was('finding', name(f)) || e.any([f.says, f.means, f.quote])));
    // Its place in the list stays, empty: what was said about the others goes by their place.
    for (const [f, n] of bad) {
      if (f.ref) freed.add(f.ref);
      go('finding', { id: name(f) }, 'something an agent found for the Loop', () => void db.run(`UPDATE looks SET findings = json_set(findings, '$[${n}]', json(?)) WHERE id = ?`, JSON.stringify(GONE), l.id));
    }
    // What it said about the whole of its reading.
    if (was('look', l.id) || e.any([l.goal, l.note, l.skipped, l.error])) go('look', { id: l.id, goal: l.goal, note: l.note, skipped: l.skipped, error: l.error }, 'what an agent said about its reading', () => void db.run(`UPDATE looks SET goal = CASE WHEN ? THEN 'A goal' ELSE goal END, note = '', skipped = '', error = CASE WHEN error IS NULL THEN NULL ELSE 'It did not work.' END WHERE id = ?`, +(e.any(l.goal) || (was('look', l.id) && !!l.aim)), l.id));
  }
  for (const i of db.all('SELECT * FROM ideas')) if (was('idea', i.id) || e.any([i.title, i.what, i.why, i.hopes, i.said, JSON.parse(i.evidence), JSON.parse(i.tries), i.trial ? JSON.parse(i.trial) : null, i.again ? JSON.parse(i.again) : null])) {
    for (const x of JSON.parse(i.evidence) as Row[]) if (x.ref) freed.add(x.ref);
    go('idea', i, 'an idea in the Loop', () => {
      db.run('DELETE FROM ideas WHERE id = ?', i.id);
      // A finding that had become this idea has no answer again.
      for (const l of db.all('SELECT id, findings FROM looks WHERE instr(findings, ?) > 0', i.id)) db.run('UPDATE looks SET findings = ? WHERE id = ?', JSON.stringify((JSON.parse(l.findings) as Row[]).map((f) => (f.idea === i.id ? { ...f, idea: undefined } : f))), l.id);
    });
  }
  if (freed.size) act.push(() => {
    const has = (refs: string[]) => refs.some((r) => db.get(`SELECT 1 x FROM ideas, json_each(ideas.evidence) e WHERE json_extract(e.value, '$.ref') = ? UNION SELECT 1 FROM looks, json_each(looks.findings) f WHERE json_extract(f.value, '$.ref') = ?`, r, r));
    for (const r of freed) for (const f of db.all(`SELECT id, ref FROM finds WHERE state = 'used' AND fact IS NULL AND (id = ? OR ref = ?)`, r, r)) if (!has([f.id, f.ref].filter(Boolean))) db.run(`UPDATE finds SET state = 'new', why = NULL, reads = 0, look = NULL WHERE id = ?`, f.id);
  });

  // Other ways to ask, written down with a decision that stays. Only the lines that hold these words go, and each is known again by itself: a line that stayed stays the next time as well, also in a backup from before.
  for (const r of db.all('SELECT id, asks FROM bank_facts WHERE asks IS NOT NULL')) if (!facts.has(r.id)) {
    const name = (x: string) => `${r.id}:${sha(x)}`, all = (r.asks as string).split('\n'), bad = all.filter((x) => was('line', name(x)) || e.repeats(x));
    bad.forEach((x, n) => go('line', { id: name(x) }, n ? null : 'another way to ask about a decision', n ? () => undefined : () => void db.run('UPDATE bank_facts SET asks = ? WHERE id = ?', all.filter((y) => !bad.includes(y)).join('\n') || null, r.id)));
  }

  // What was saved there in our own words, from an agent or the Loop, and rests on no message that stays. A decision the owner settled is theirs.
  for (const f of db.all(`SELECT id, subject, statement, value, exception, quote, because FROM bank_facts WHERE level != 'settled' AND evidence IS NULL`)) if (!facts.has(f.id) && !bank.spared(f.id) && (was('fact', f.id) || e.any([f.subject, f.statement, f.value, f.exception, f.quote, f.because]))) go('fact', f, 'a report in TensorBank', () => bank.dropReport(f.id));

  // A decision stays when words behind it are forgotten. A reason beside it that repeats them does not.
  for (const f of db.all(`SELECT id, because FROM bank_facts WHERE because IS NOT NULL`)) if (!facts.has(f.id) && (was('because', f.id) || e.any(f.because))) go('because', f, 'the reason beside a decision', () => void db.run('UPDATE bank_facts SET because = NULL WHERE id = ?', f.id));
  // Labels on other people's words in TensorBank: the title and the question beside them. The words themselves are someone's own and stay.
  const mark = (s: string) => `l:${sha(flat(s).slice(0, 200))}`, some = [...erased].some((x) => x.startsWith('l:')), bad = (s: string) => {
    if (!(blanked.size && blanked.has(flat(s).slice(0, 200))) && !(some && erased.has(mark(s))) && !e.any(s)) return false;
    marks.add(mark(s));
    return true;
  };
  const labels = () => {
    const n = bank.clearLabels(bad, { clean: false });
    db.tx(() => marks.forEach((m) => db.run('INSERT OR IGNORE INTO bank_erased(hash, at) VALUES(?, ?)', m, Date.now())));
    return n;
  };
  if (ahead) {
    const n = bank.clearLabels(bad, { dry: true }) - ahead.evidence.filter((x) => {
      const r = db.get('SELECT title, asked FROM bank_evidence WHERE id = ?', x.id)!;
      return (r.title && bad(r.title)) || (r.asked && bad(r.asked));
    }).length;
    if (n > 0) other.set('the label on another message', n);
    if (stay && texts.length) for (const r of db.all('SELECT id, text FROM bank_evidence')) if (!took.has(r.id) && e.repeats(r.text)) out.stay++;
    // A decision the owner settled is theirs, also when it began with these words.
    if (texts.length) for (const r of db.all('SELECT id, statement, value, exception FROM bank_facts')) if (!facts.has(r.id) && !marks.has(`x:${sha(`fact:${r.id}`)}`) && e.any([r.statement, r.value, r.exception])) out.stay++;
    seen.push(n);
  }
  const few: Record<string, string> = { 'a model test': '# model tests', 'what you looked for on GitHub': 'what you looked for on GitHub, # times', 'another way to ask about a decision': 'other ways to ask about # decisions', 'a look in the Loop': '# looks in the Loop', 'something an agent found for the Loop': '# things agents found for the Loop', 'what an agent said about its reading': 'what agents said about # readings', 'the name of a task': 'the names of # tasks', 'a question that waits (answer it in T3 Code)': '# questions that wait (answer them in T3 Code)', 'an old question': '# old questions', 'a question from your five minutes': '# questions from your five minutes', 'a question an agent left': '# questions agents left', 'the name of a guess': 'the names of # guesses', 'the reason for a guess': 'the reasons for # guesses', 'a wish': '# wishes', 'a goal in the Loop': '# goals in the Loop', 'something brought in for the Loop': '# things brought in for the Loop', 'something you put elsewhere in the Loop': '# things you put elsewhere in the Loop', 'an idea in the Loop': '# ideas in the Loop', 'a drafted reply': '# drafted replies', 'an earlier version of a page on your website': '# earlier versions of pages on your website', 'a page at a preview address (the preview itself is deleted where your site is hosted)': '# pages at preview addresses (the previews themselves are deleted where your site is hosted)', 'a page for your website': '# pages for your website', 'a page that is still on your website (take it back there)': '# pages that are still on your website (take them back there)', 'a change to a page on your website': '# changes to pages on your website', 'a report in TensorBank': '# reports in TensorBank', 'the label on another message': 'the labels on # other messages' };
  out.other = [...other].map(([k, n]) => (n === 1 ? k : few[k]?.replace('#', String(n)) ?? `${k} (${n} times)`));
  out.seen = sha(JSON.stringify(seen)).slice(0, 16);
  return { act, marks, labels, along: out };
}
