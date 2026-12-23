// Five minutes a day: up to three spoken questions about what really happened. No AI picks them, so it works with everything off.
import type { Row } from '../core/db.ts';
import { id, str, UserError } from '../core/util.ts';
import { keyOf } from '../bank/search.ts';
import { localDay } from '../settings.ts';
import { timesOff } from './learn.ts';
import type { Ask } from '../t3.ts';
import type { Parts } from './parts.ts';

interface Pick { kind: string; text: string; why: string; ref: string | null; weight: number; project: string }
interface Use { what: string; ok: boolean | null; id?: string; q?: string }
const DAY = 86_400_000;
const ASK_DAYS = 14;

export class Five {
  private readonly d: Parts;
  constructor(d: Parts) {
    this.d = d;
  }
  private today(): string {
    return localDay(Date.now(), this.d.settings.get('timeZone')).day;
  }
  private candidates(): Pick[] {
    const { db, hub, bank, share } = this.d, out: Pick[] = [], used = new Set(db.all('SELECT ref FROM five WHERE ref IS NOT NULL').map((r) => r.ref));
    const add = (p: Pick) => {
      if (!p.ref || !used.has(p.ref)) out.push(p);
    };
    // 1. An agent is standing still.
    for (const q of hub.openQuestions()) {
      if (q.state !== 'open' || q.asked.length !== 1) continue;
      const a = q.asked[0] as Ask, hours = (Date.now() - q.first_at) / 3_600_000;
      add({ kind: 'question', text: a.question, why: `${q.agent ?? 'An agent'} is waiting for this in “${q.title ?? 'a task'}”`, ref: `question:${q.id}`, weight: 100 + Math.min(20, hours), project: hub.projectOf(q.machine, q.thread_id) });
    }
    // 2. A guess that was far off.
    for (const c of db.all(`SELECT c.*, g.value AS mine FROM calls c JOIN guesses g ON g.call_id = c.id AND g.actor = 'owner' WHERE c.status = 'closed' AND c.unit != 'date' AND c.closed_at > ? ORDER BY c.closed_at DESC LIMIT 5`, Date.now() - 4 * DAY)) {
      const off = timesOff(c.mine, c.result);
      if (off >= 2) add({ kind: 'surprise', text: `You guessed ${c.mine.toLocaleString('en-US')} ${c.unit} for “${c.what}”. It got ${c.result.toLocaleString('en-US')}. What do you think happened?`, why: 'The answer teaches the next guess', ref: `call:${c.id}`, weight: 70 + Math.min(20, off), project: c.ref?.startsWith('piece:') ? share.projectOf(c.ref.slice(6)) : 'general' });
    }
    // 3. A promise that is nearly due. By the owner's calendar day: due today is not late at five in the afternoon.
    const today = bank.dayOf(Date.now()), due = (at: number) => (bank.dayOf(at) < today ? 'It was due' : bank.dayOf(at) === today ? 'It is due today' : 'It is due within two days');
    for (const f of bank.facts({ kind: 'promise' }) as any[]) if (f.due && f.due < Date.now() + 2 * DAY && f.due > Date.now() - 14 * DAY) add({ kind: 'promise', text: `You promised: ${f.statement} Where does it stand?`, why: due(f.due), ref: `promise:${f.id}:${f.due}`, weight: 80, project: f.project });
    // 4. Something you have said two ways.
    for (const c of this.conflicts()) add({ kind: 'conflict', text: `Two answers are on record for ${c.subject}: ${c.values.slice(0, 2).join(', or ')}. Which is right?`, why: 'Your agents could be told either one', ref: `conflict:${c.id}:${c.settled}`, weight: 75, project: c.project });
    // 5. Work with a story in it.
    const open = new Set(bank.projects().filter((p) => p.shareable).map((p) => p.key));
    for (const t of db.all(`SELECT * FROM tasks WHERE helper = 0 AND title != 'A task' AND status IN ('completed','idle') AND updated_at > ? ORDER BY updated_at DESC LIMIT 20`, Date.now() - 2 * DAY)) {
      if (!open.has(t.project)) continue;
      add({ kind: 'story', text: `“${t.title}” is finished. What was the hard part, or what surprised you?`, why: 'Your words become the start of a post or video', ref: `task:${t.machine}/${t.thread_id}`, weight: 50, project: t.project });
    }
    // 6. A question from outside.
    for (const h of db.all(`SELECT * FROM heard WHERE status = 'new' AND kind = 'question' ORDER BY at DESC LIMIT 3`)) add({ kind: 'heard', text: `Someone asked you: “${h.text.slice(0, 220)}” How would you answer?`, why: h.handle ? `From @${h.handle}` : 'From your replies', ref: `heard:${h.id}`, weight: 60, project: 'general' });
    // 7. What three tasks or more looked up and nobody had told them. One where something near is settled needs a pick in TensorBank, not an answer.
    for (const g of bank.missing()) if (g.tasks > 2 && !g.near.length) add({ kind: 'missing', text: `Your agents looked this up and found nothing: “${g.text}” What should they know?`, why: `${g.tasks} tasks asked. Your answer is there for the next one`, ref: `gap:${g.id}`, weight: 65, project: g.project });
    // 8. Something an agent wanted to ask, but did not need to stop for.
    for (const a of this.asks()) add({ kind: 'agent', text: a.question, why: `${a.by} would like to know. Nothing is waiting`, ref: a.ref, weight: 40, project: a.project });
    return out.sort((a, b) => b.weight - a.weight);
  }
  /** What agents would like to know. Answered and skipped ones leave the list, and so does anything two weeks old. */
  asks(): { ref: string; question: string; by: string; at: number; project: string }[] {
    const all = this.d.db.all(`SELECT key, value FROM settings WHERE key LIKE 'mark:ask:%'`).map((r) => ({ project: 'general', ref: r.key.slice(5) as string, ...JSON.parse(JSON.parse(r.value)) }));
    for (const a of all) if (a.at < Date.now() - ASK_DAYS * DAY) this.d.db.run('DELETE FROM settings WHERE key = ?', `mark:${a.ref}`);
    return all.filter((a) => a.at >= Date.now() - ASK_DAYS * DAY).sort((a, b) => a.at - b.at);
  }
  /** The settled value and something newer that says otherwise. */
  conflicts(): { id: string; settled: string; project: string; subject: string; values: string[] }[] {
    const by = new Map<string, any[]>();
    for (const f of this.d.bank.facts({}) as any[]) {
      const k = `${f.project}|${keyOf(f.subject)}`;
      by.set(k, [...(by.get(k) ?? []), f]);
    }
    const out = [];
    for (const g of by.values()) {
      const now = g.find((f) => f.status === 'current'), said = (f: any) => String(f.value ?? f.statement), other = now && g.find((f) => f.status === 'suggested' && f.recorded > now.recorded && said(f).toLowerCase() !== said(now).toLowerCase());
      if (other) out.push({ id: other.id, settled: now.id, project: now.project, subject: now.subject, values: [said(now), said(other)] });
    }
    return out;
  }
  /** Today's questions. Chosen once, kept for the day, never more than three, and never two of a kind if it can be helped. One that was begun and not sent comes along from the day before: with a recording, or named in `begun` because words for it stand on a screen. */
  day(begun: string[] = []): { day: string; questions: Row[]; left: number } {
    const { db, bank, share } = this.d, day = this.today(), holds = (fid: string) => !!db.get('SELECT 1 x FROM files WHERE owner = ?', fid);
    for (const f of db.all(`SELECT id FROM five WHERE day < ? AND state = 'open'`, day)) if (holds(f.id) || begun.includes(f.id)) db.run('UPDATE five SET day = ? WHERE id = ?', day, f.id);
    let rows = db.all('SELECT * FROM five WHERE day = ? ORDER BY ord', day);
    if (rows.length < 3 && !rows.some((r) => r.state !== 'open')) {
      const have = new Set(rows.map((r) => r.ref)), kinds = new Set(rows.map((r) => r.kind)), c = this.candidates().filter((p) => !have.has(p.ref));
      const chosen: Pick[] = [];
      for (const p of c) if (chosen.length + rows.length < 3 && !kinds.has(p.kind)) {
        chosen.push(p);
        kinds.add(p.kind);
      }
      for (const p of c) if (chosen.length + rows.length < 3 && !chosen.includes(p)) chosen.push(p);
      if (chosen.length) {
        db.tx(() => chosen.forEach((p, i) => db.run(`INSERT INTO five(id, day, ord, kind, text, why, ref, project, state) VALUES(?,?,?,?,?,?,?,?,'open')`, id('five'), day, rows.length + i, p.kind, bank.redact(p.text).text, p.why, p.ref, p.project)));
        rows = db.all('SELECT * FROM five WHERE day = ? ORDER BY ord', day);
      }
    }
    // A question answered elsewhere since this morning is not asked again, unless the owner has already spoken to it.
    for (const r of rows) if (r.state === 'open' && !holds(r.id) && !begun.includes(r.id) && r.ref?.startsWith('question:') && !db.get(`SELECT 1 x FROM questions WHERE id = ? AND state IN ('open','later')`, r.ref.slice(9))) {
      db.run(`UPDATE five SET state = 'gone' WHERE id = ?`, r.id);
      r.state = 'gone';
    }
    return { day, questions: rows.filter((r) => r.state !== 'gone').map((r) => ({ ...r, became: r.became ? (JSON.parse(r.became) as Use[]).map((u) => this.now(u, r.id)) : null, closed: share.closed(r.project), waits: !!r.ref?.startsWith('question:') && !!db.get(`SELECT 1 x FROM questions WHERE id = ? AND state IN ('open','later')`, r.ref.slice(9)), recording: r.state === 'open' ? db.get('SELECT id FROM files WHERE owner = ? ORDER BY created_at DESC LIMIT 1', r.id)?.id ?? null : null })), left: rows.filter((r) => r.state === 'open').length };
  }
  /** What came of a use, as it stands now. "On its way" is never shown as done, and another answer that arrived is not this one. */
  private now(u: Use, fid: string): Use {
    if (u.q) {
      const q = this.d.db.get('SELECT state, note, said FROM questions WHERE id = ?', u.q);
      if (q && q.said !== fid && ['answered', 'sending', 'unsure'].includes(q.state)) return { ...u, what: 'Not sent. You gave the agent another answer under Make', ok: false };
      if (q?.state === 'answered') return { ...u, what: 'The agent that was waiting has your answer', ok: true };
      if (q?.state === 'sending') return { ...u, what: 'On its way to the agent that was waiting', ok: null };
      if (q?.state === 'unsure') return { ...u, what: 'Sent, but T3 Code has not confirmed it yet', ok: null };
      return { ...u, what: q?.state === 'open' || q?.state === 'later' ? `The agent does not have it yet. ${q.note ?? 'You took it back.'} Your words are kept under Make` : `The agent did not get it. ${q?.note ?? 'The question is not there any more.'}`, ok: false };
    }
    if (u.id?.startsWith('make')) {
      const p = this.d.db.get('SELECT status, origin FROM pieces WHERE id = ?', u.id), error = p ? JSON.parse(p.origin).error : null;
      if (!p) return { ...u, what: 'You put the draft in the bin', ok: true };
      if (p.status === 'making') return { ...u, what: 'A post is being drafted from your words', ok: null };
      return error ? { ...u, what: `No draft: ${error}`, ok: false } : { ...u, what: 'A draft from your words is in Share', ok: true };
    }
    return u;
  }
  private find(fid: string): Row {
    const f = this.d.db.get('SELECT * FROM five WHERE id = ?', fid);
    if (!f) throw new UserError('That question is not here.', 404);
    return f;
  }
  skip(fid: string): void {
    this.closeAsk(this.find(fid));
    if (this.d.db.run(`UPDATE five SET state = 'skipped', at = ? WHERE id = ? AND state = 'open'`, Date.now(), fid).changes) this.d.files.remove(fid);
    this.d.bus.emit('five');
  }
  /** The owner throws away what they said. The question stays. */
  unrecord(fid: string): void {
    if (this.find(fid).state !== 'open') throw new UserError('That one is sent already.', 409);
    this.d.files.remove(fid);
    this.d.bus.emit('five');
  }
  /** A recording for one question. It may have been skipped while the bytes were on their way. */
  took(fid: string, file: Row): { file: string } {
    if (this.find(fid).state !== 'open') throw new UserError('That question is not open any more.', 409);
    this.d.bus.emit('five'); // so another open screen shows it too
    return { file: file.id };
  }
  private closeAsk(f: Row): void {
    if (f.ref?.startsWith('ask:')) this.d.db.run('DELETE FROM settings WHERE key = ?', `mark:${f.ref}`);
  }
  /** Whose question it was, and their exact words. Never stored as the owner's. */
  private asker(f: Row): { by: string; text: string } {
    const [kind, ref] = [String(f.ref ?? '').split(':')[0], String(f.ref ?? '').split(':').slice(1).join(':')];
    if (kind === 'heard') {
      const h = this.d.db.get('SELECT handle, text FROM heard WHERE id = ?', ref);
      return { by: h?.handle ? `@${h.handle}` : 'Someone', text: h?.text ?? f.text };
    }
    if (kind === 'question') return { by: this.d.db.get('SELECT t.agent FROM questions q JOIN tasks t ON t.machine = q.machine AND t.thread_id = q.thread_id WHERE q.id = ?', ref)?.agent ?? 'An agent', text: f.text };
    if (kind === 'ask') return { by: this.asks().find((a) => a.ref === f.ref)?.by ?? 'An agent', text: f.text };
    return { by: 'TensorSquare', text: f.text };
  }
  /** One answer, up to three uses. The owner sees each use before pressing Done, and each can be switched off. */
  async answer(fid: string, o: { text: unknown; audio?: Row | null; tell?: boolean; lesson?: unknown; draft?: boolean }): Promise<Row> {
    const { db, hub, bank, share, bus } = this.d, f = this.find(fid);
    if (f.state !== 'open') throw new UserError('You already answered that one.', 409);
    if (o.audio && o.audio.owner !== fid) throw new UserError('That recording belongs to another question. Record this one again.', 409);
    // Said before anything is kept, so the owner can switch it off and press again.
    const no = o.draft ? share.closed(f.project) : null;
    if (no) throw new UserError(`No post can start here. ${no}`, 409);
    const text = str(o.text, 'Your answer', 6000, { multiline: true }), lesson = str(o.lesson, 'The lesson', 400, { optional: true }), became: Use[] = [], asked = this.asker(f);
    // Asking for a post is what lets later drafts use these words. Without it they stay between the owner and TensorBank.
    db.run(`UPDATE five SET state = 'answered', answer = ?, audio = ?, share = ?, at = ? WHERE id = ?`, text, o.audio?.id ?? null, o.draft ? 1 : 0, Date.now(), fid);
    // Takes that were not used go with the question.
    for (const x of db.all('SELECT id FROM files WHERE owner = ? AND id != ?', fid, o.audio?.id ?? '')) this.d.files.drop(x.id);
    this.closeAsk(f);
    const project = f.project as string;
    const kept = bank.addEvidence({ project, source: 'answer', ref: `five/${fid}`, author: 'You', role: 'owner', asked, text });
    became.push(kept ? { what: 'Kept in TensorBank', ok: true } : { what: 'Not kept in TensorBank. Saving is paused for this project, or you forgot these words before', ok: false });
    if (f.ref?.startsWith('question:') && o.tell !== false) {
      const qid = f.ref.slice(9);
      try {
        const q = db.get('SELECT asked FROM questions WHERE id = ?', qid), a = JSON.parse(q!.asked)[0] as Ask;
        hub.answer(qid, { [a.id]: text }, fid);
        became.push({ what: 'On its way to the agent that was waiting', ok: null, q: qid });
      } catch (e) {
        became.push({ what: `Not sent to the agent: ${(e as Error).message}`, ok: false });
      }
    }
    if (lesson) {
      // Named after its own words, so two lessons never replace each other and nobody else's words name it.
      try {
        const fact = bank.settle({ project, kind: 'lesson', subject: lesson.length > 80 ? `${lesson.slice(0, 79).replace(/\s+\S*$/, '')}…` : lesson, statement: lesson });
        became.push({ what: 'Saved as a lesson', ok: true, id: fact.id });
      } catch (e) {
        became.push({ what: `Lesson not saved: ${(e as Error).message}`, ok: false });
      }
    }
    if (o.draft) {
      try {
        const pid = await share.make('post', { five: fid });
        became.push({ what: 'A post is being drafted from your words', ok: null, id: pid });
      } catch (e) {
        became.push({ what: `No draft: ${(e as Error).message}`, ok: false });
      }
    }
    db.run('UPDATE five SET became = ? WHERE id = ?', JSON.stringify(became), fid);
    bus.emit('five');
    return { ...this.find(fid), became: became.map((u) => this.now(u, fid)) };
  }
}
