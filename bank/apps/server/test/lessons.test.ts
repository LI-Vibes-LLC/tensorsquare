import { describe, expect, it } from 'vitest';
import { adoptProposal, declineProposal, LEARN_TASK, listProposals, recordCorrection, releaseProposals, scheduleLessons, setLessonMute, setLessonsPerDay, validateLessons } from '../src/lessons.js';
import { readable } from '../src/memory.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy } from '../src/principals.js';
import { getRecord, insertRecord, ownerEditRecord } from '../src/records.js';
import { nextWork, submitResult } from '../src/work.js';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

function setup() {
  const deps = makeDeps();
  const { db } = deps;
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const everything = JSON.stringify({ read: { everything: true, team: false, allow: [], deny: [] }, write: { project: 'Bot inbox', perHour: 60 } });
  const fenna = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
  setPrincipalPolicy(db, fenna.id, null, everything);
  const juno = createPrincipal(db, { kind: 'agent', name: 'Juno' });
  setPrincipalPolicy(db, juno.id, null, everything);
  // A post Fenna wrote, which the owner corrects.
  const post = insertRecord(db, {
    kind: 'source',
    type: 'note',
    title: 'Launch post',
    project: 'Outreach',
    source: 'fenna',
    bodyMd: 'The launch is in March.\nOur supplier Acme was late.',
    originKind: 'agent',
    originPrincipalId: fenna.id,
    reviewState: 'unreviewed',
  });
  const pb = loadPlaybook(PLAYBOOKS_DIR, LEARN_TASK);
  return { ...deps, chatgpt: getPrincipal(db, chatgpt.id)!, fenna: getPrincipal(db, fenna.id)!, juno: getPrincipal(db, juno.id)!, post, pb };
}

const corrections = (db: ReturnType<typeof makeDeps>['db']) => db.prepare('SELECT * FROM corrections ORDER BY created_at').all() as { status: string; added_text: string; author_principal_id: string; removed_lines: number }[];

describe('lessons from corrections (D)', () => {
  it('keeps what the owner added to a bot’s work, never what they removed; their own notes are not corrections', () => {
    const { db, post, fenna } = setup();
    ownerEditRecord(db, post, { bodyMd: 'The launch is in April.' });
    const [c] = corrections(db);
    expect(c).toMatchObject({ status: 'pending', author_principal_id: fenna.id, added_text: 'The launch is in April.', removed_lines: 2 });
    expect(c!.added_text).not.toContain('Acme');
    const mine = insertRecord(db, { kind: 'source', type: 'note', title: 'Mine', source: 'manual', bodyMd: 'My note.', originKind: 'owner', reviewState: 'confirmed' });
    ownerEditRecord(db, mine, { bodyMd: 'My note, edited.' });
    expect(corrections(db)).toHaveLength(1);
  });

  it('a batch goes to ChatGPT; its lessons wait for the owner, a few a day, and are adopted only by the owner', () => {
    const { db, post, chatgpt, fenna, juno, pb } = setup();
    ownerEditRecord(db, post, { bodyMd: 'The launch is in April.\nWe never name the supplier.' });
    expect(scheduleLessons(db)).toBeTruthy();
    expect(scheduleLessons(db)).toBeNull(); // one batch at a time
    const work = nextWork(db, pb, 1, { principal: chatgpt }).items[0]!;
    expect((work.params as { corrections: { added: string }[] }).corrections[0]!.added).toContain('never name the supplier');
    setLessonsPerDay(db, 1);
    const out = submitResult(db, pb, chatgpt, {
      work_id: work.work_id,
      playbook_version: pb.version,
      model: 'gpt-6.1-sol',
      title: 'Lessons: launch post',
      summary_md: `Two lessons.\n\n- instruction · everywhere: Never name the supplier in posts. [${post}]\n- fact · agent Fenna: The launch is in April, not March. [${post}]`,
    });
    expect(out).toMatchObject({ status: 'accepted' });
    // One shown today (the allowance), one waiting.
    const l = listProposals(db);
    expect(l.proposals).toHaveLength(1);
    expect(l.waiting).toBe(1);
    expect(l.proposals[0]!.authors.map((a) => a.name)).toEqual(['Fenna']);
    expect(corrections(db)[0]!.status).toBe('done');
    // Adopting the one for Fenna: her record, read by her alone of the bots.
    setLessonsPerDay(db, 10);
    releaseProposals(db); // as the settings route does
    const forFenna = listProposals(db).proposals.find((p) => p.scope_kind === 'agent');
    expect(forFenna).toBeTruthy();
    const rec = adoptProposal(db, forFenna!.id);
    expect(getRecord(db, rec)).toMatchObject({ origin_kind: 'owner', review_state: 'confirmed', type: 'memory' });
    expect(readable(db, fenna, rec)).toBe(true);
    expect(readable(db, juno, rec)).toBe(false);
    expect(readable(db, chatgpt, rec)).toBe(true);
  });

  it('a lesson proposed again counts once more; one declined is never proposed again', () => {
    const { db, post, chatgpt, pb } = setup();
    const learn = (summary: string) => {
      ownerEditRecord(db, post, { bodyMd: `${getRecord(db, post)!.body_md}\nAgain ${Math.random()}.` });
      scheduleLessons(db);
      const w = nextWork(db, pb, 1, { principal: chatgpt }).items[0]!;
      return submitResult(db, pb, chatgpt, { work_id: w.work_id, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'Lessons: posts', summary_md: summary });
    };
    learn(`- preference · project Outreach: Keep posts short. [${post}]`);
    learn(`- preference · project Outreach: Keep posts  short. [${post}]`);
    const [p] = listProposals(db).proposals;
    expect(p).toMatchObject({ times: 2, scope_label: 'project Outreach' });
    declineProposal(db, p!.id);
    learn(`- preference · project Outreach: Keep posts short. [${post}]`);
    expect(listProposals(db).proposals).toEqual([]);
  });

  it('checks each lesson line, and refuses a malformed result', () => {
    const { db, post } = setup();
    const v = validateLessons(db, `Intro.\n- tip · everywhere: x [${post}]\n- fact · agent Nobody: x [${post}]\n- fact · everywhere: No citation.\n- fact · everywhere: Fine. [${post}]`, [post]);
    expect(v.errors).toHaveLength(3);
    expect(v.proposals).toEqual([{ kind: 'fact', text: 'Fine.', scope_kind: 'everywhere', scope_value: null, evidence: [post] }]);
  });

  it('a muted bot’s corrected work is never sent; learning off sends nothing', () => {
    const { db, post, fenna } = setup();
    setLessonMute(db, fenna.id, true);
    ownerEditRecord(db, post, { bodyMd: 'The launch is in April.' });
    expect(corrections(db)[0]!.status).toBe('muted');
    expect(scheduleLessons(db)).toBeNull();
    setLessonMute(db, fenna.id, false);
    recordCorrection(db, { kind: 'external', record_id: post, author_principal_id: fenna.id, added: 'Sign off with the full name, not an initial.' });
    setLessonsPerDay(db, 0);
    expect(scheduleLessons(db)).toBeNull();
  });
});

describe('QC394', () => {
  /** A batch learned with one lesson citing `cite`, from corrections of every record in `records`. */
  const learnOne = (s: ReturnType<typeof setup>, cite: string) => {
    expect(scheduleLessons(s.db)).toBeTruthy();
    const w = nextWork(s.db, s.pb, 1, { principal: s.chatgpt }).items[0]!;
    expect(submitResult(s.db, s.pb, s.chatgpt, { work_id: w.work_id, playbook_version: s.pb.version, model: 'gpt-6.1-sol', title: 'Lessons: posts', summary_md: `- fact · everywhere: The launch is in April. [${cite}]` })).toMatchObject({ status: 'accepted' });
    return w;
  };

  it('QC394-1: words added and then taken out leave the correction, and a queued batch is withdrawn', () => {
    const s = setup();
    ownerEditRecord(s.db, s.post, { bodyMd: 'The launch is in April.\nMy home address is 12 Elm Street.' });
    const work = scheduleLessons(s.db)!;
    ownerEditRecord(s.db, s.post, { bodyMd: 'The launch is in April.' });
    expect(corrections(s.db).map((c) => c.added_text).join('\n')).not.toContain('Elm Street');
    const w = s.db.prepare('SELECT status, params FROM work_items WHERE id = ?').get(work) as { status: string; params: string };
    expect(w.status).toBe('cancelled');
    expect(w.params).not.toContain('Elm Street');
    // Queued again without it.
    const again = scheduleLessons(s.db)!;
    expect((s.db.prepare('SELECT params FROM work_items WHERE id = ?').get(again) as { params: string }).params).not.toContain('Elm Street');
  });

  it('QC394-2: a batch with a record being deleted is never handed out', () => {
    const s = setup();
    const other = insertRecord(s.db, { kind: 'source', type: 'note', title: 'Other post', source: 'fenna', bodyMd: 'Second post.', originKind: 'agent', originPrincipalId: s.fenna.id, reviewState: 'unreviewed' });
    ownerEditRecord(s.db, s.post, { bodyMd: 'The launch is in April.' });
    ownerEditRecord(s.db, other, { bodyMd: 'Second post, fixed.' });
    scheduleLessons(s.db);
    requestDeletion(s.db, [other]);
    expect(nextWork(s.db, s.pb, 1, { principal: s.chatgpt }).items).toEqual([]);
    // Queued again from what is left.
    expect(scheduleLessons(s.db)).toBeTruthy();
    const w = nextWork(s.db, s.pb, 1, { principal: s.chatgpt }).items[0]!;
    expect(JSON.stringify(w)).not.toContain('Second post');
  });

  it('QC394-3 and 5: the result is the owner’s only; a lesson rests on every record of its batch', () => {
    const s = setup();
    const other = insertRecord(s.db, { kind: 'source', type: 'note', title: 'Other post', source: 'fenna', bodyMd: 'Second post.', originKind: 'agent', originPrincipalId: s.fenna.id, reviewState: 'unreviewed' });
    ownerEditRecord(s.db, s.post, { bodyMd: 'The launch is in April.' });
    ownerEditRecord(s.db, other, { bodyMd: 'Second post, fixed.' });
    const w = learnOne(s, s.post);
    const result = (s.db.prepare('SELECT result_record_id AS id FROM work_items WHERE id = ?').get(w.work_id) as { id: string }).id;
    expect(readable(s.db, s.juno, result)).toBe(false);
    const [p] = listProposals(s.db).proposals;
    const rec = adoptProposal(s.db, p!.id);
    // It cites both corrected records, though the lesson cited one.
    expect(getRecord(s.db, rec)!.body_md).toContain(other);
    expect(getRecord(s.db, rec)!.body_md).toContain(s.post);
  });

  it('QC394-4, 7 and 8: deleting a record withdraws its lessons, and the purge keeps nothing of it anywhere', () => {
    const s = setup();
    ownerEditRecord(s.db, s.post, { bodyMd: 'The launch is in April, at the Elm Street venue.' });
    const w = learnOne(s, s.post);
    expect(listProposals(s.db).proposals).toHaveLength(1);
    requestDeletion(s.db, [s.post]);
    expect(listProposals(s.db).proposals).toEqual([]);
    purgeDeletions(s.db, { artifactsDir: s.config.artifactsDir, backupsDir: s.config.backupsDir });
    expect((s.db.prepare('SELECT params FROM work_items WHERE id = ?').get(w.work_id) as { params: string }).params).not.toContain('Elm Street');
    expect((s.db.prepare('SELECT COUNT(*) AS n FROM corrections').get() as { n: number }).n).toBe(0);
  });

  it('QC394-8: deleting an adopted lesson keeps nothing of its words in the proposal', () => {
    const s = setup();
    ownerEditRecord(s.db, s.post, { bodyMd: 'The launch is in April.' });
    learnOne(s, s.post);
    const rec = adoptProposal(s.db, listProposals(s.db).proposals[0]!.id);
    requestDeletion(s.db, [rec]);
    purgeDeletions(s.db, { artifactsDir: s.config.artifactsDir, backupsDir: s.config.backupsDir });
    expect((s.db.prepare('SELECT text FROM memory_proposals').get() as { text: string }).text).toBe('');
  });

  it('QC394-6: a long malformed line is refused at once', () => {
    const s = setup();
    const t = Date.now();
    const v = validateLessons(s.db, `- fact | project ${' '.repeat(5000)}X`, [s.post]);
    expect(Date.now() - t).toBeLessThan(200);
    expect(v.errors).toHaveLength(1);
  });

  it('QC394-9: muting a bot, or turning learning off, withdraws a queued batch', () => {
    const s = setup();
    ownerEditRecord(s.db, s.post, { bodyMd: 'The launch is in April.' });
    const w1 = scheduleLessons(s.db)!;
    setLessonMute(s.db, s.fenna.id, true);
    expect((s.db.prepare('SELECT status FROM work_items WHERE id = ?').get(w1) as { status: string }).status).toBe('cancelled');
    expect(nextWork(s.db, s.pb, 1, { principal: s.chatgpt }).items).toEqual([]);
    setLessonMute(s.db, s.fenna.id, false);
    s.db.prepare("UPDATE corrections SET status = 'pending'").run();
    const w2 = scheduleLessons(s.db)!;
    setLessonsPerDay(s.db, 0);
    expect((s.db.prepare('SELECT status FROM work_items WHERE id = ?').get(w2) as { status: string }).status).toBe('cancelled');
  });
});

describe('QC395', () => {
  const learn = (s: ReturnType<typeof setup>, summary: string) => {
    expect(scheduleLessons(s.db)).toBeTruthy();
    const w = nextWork(s.db, s.pb, 1, { principal: s.chatgpt }).items[0]!;
    expect(submitResult(s.db, s.pb, s.chatgpt, { work_id: w.work_id, playbook_version: s.pb.version, model: 'gpt-6.1-sol', title: 'Lessons: posts', summary_md: summary })).toMatchObject({ status: 'accepted' });
    return w;
  };
  const twoPosts = (s: ReturnType<typeof setup>) => {
    const other = insertRecord(s.db, { kind: 'source', type: 'note', title: 'Finance post', project: 'Finance', source: 'fenna', bodyMd: 'Budget post.', originKind: 'agent', originPrincipalId: s.fenna.id, reviewState: 'unreviewed' });
    ownerEditRecord(s.db, s.post, { bodyMd: 'The launch is in April.' });
    ownerEditRecord(s.db, other, { bodyMd: 'Budget post, fixed.' });
    return other;
  };

  it('QC395-1: an adopted lesson is kept from a bot denied any record it rests on, and once one is deleted', () => {
    const s = setup();
    const other = twoPosts(s);
    learn(s, `- fact · everywhere: The launch is in April. [${s.post}]`);
    const rec = adoptProposal(s.db, listProposals(s.db).proposals[0]!.id);
    expect(readable(s.db, s.juno, rec)).toBe(true);
    // Juno may not read Finance: the lesson rests on the Finance post too, though it cites only the launch post.
    setPrincipalPolicy(s.db, s.juno.id, null, JSON.stringify({ read: { everything: true, team: false, allow: [], deny: [{ field: 'project', value: 'Finance' }] }, write: { project: 'Bot inbox', perHour: 60 } }));
    expect(readable(s.db, getPrincipal(s.db, s.juno.id)!, rec)).toBe(false);
    expect(readable(s.db, s.fenna, rec)).toBe(true);
    requestDeletion(s.db, [other]);
    expect(readable(s.db, s.fenna, rec)).toBe(false);
  });

  it('QC395-2: a lesson edited before adopting is held to no credentials', () => {
    const s = setup();
    ownerEditRecord(s.db, s.post, { bodyMd: 'The launch is in April.' });
    learn(s, `- fact · everywhere: The launch is in April. [${s.post}]`);
    const key = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;
    expect(() => adoptProposal(s.db, listProposals(s.db).proposals[0]!.id, { text: `Use ${key}` })).toThrow(/credentials/);
  });

  it('QC395-3 and 4: the repair gives a proposal every record of its batch, and keeps earlier results the owner’s', () => {
    const s = setup();
    const other = twoPosts(s);
    const w = learn(s, `- fact · everywhere: The launch is in April. [${s.post}]`);
    const result = (s.db.prepare('SELECT result_record_id AS id FROM work_items WHERE id = ?').get(w.work_id) as { id: string }).id;
    // As a bank before migration 197 had them: dependencies only from what it cited, the result untagged.
    s.db.prepare('DELETE FROM proposal_deps WHERE record_id = ?').run(other);
    s.db.prepare("DELETE FROM record_tags WHERE record_id = ? AND tag = 'owner-only'").run(result);
    const m = MIGRATIONS.find((x) => x.version === 198)!;
    s.db.exec(m.sql);
    m.run!(s.db);
    expect((s.db.prepare('SELECT record_id FROM proposal_deps ORDER BY record_id').all() as { record_id: string }[]).map((r) => r.record_id).sort()).toEqual([s.post, other].sort());
    expect(readable(s.db, s.juno, result)).toBe(false);
  });

  it('QC395-5: a correction kept before trimming sends only what its record still says', () => {
    const s = setup();
    s.db.prepare("INSERT INTO corrections (id, kind, record_id, author_principal_id, added_text, removed_lines, status, created_at) VALUES ('cor_old', 'edit', ?, ?, ?, 0, 'pending', ?)").run(
      s.post,
      s.fenna.id,
      'The launch is in March.\nMy home address is 12 Elm Street.',
      new Date().toISOString(),
    );
    expect(scheduleLessons(s.db)).toBeTruthy();
    const w = nextWork(s.db, s.pb, 1, { principal: s.chatgpt }).items[0]!;
    expect(JSON.stringify(w.params)).not.toContain('Elm Street');
    expect(JSON.stringify(w.params)).toContain('The launch is in March.');
  });

  it('QC395-6: a batch with a record the owner rejected since is withdrawn, and learning goes on without it', () => {
    const s = setup();
    const other = twoPosts(s);
    const first = scheduleLessons(s.db)!;
    s.db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(other);
    const next = scheduleLessons(s.db)!;
    expect(next).not.toBe(first);
    expect((s.db.prepare('SELECT status FROM work_items WHERE id = ?').get(first) as { status: string }).status).toBe('cancelled');
    expect(JSON.parse((s.db.prepare('SELECT input_record_ids FROM work_items WHERE id = ?').get(next) as { input_record_ids: string }).input_record_ids)).toEqual([s.post]);
  });

  it('QC395-7: purging a lesson’s evidence takes its project scope too', () => {
    const s = setup();
    ownerEditRecord(s.db, s.post, { bodyMd: 'The launch is in April.' });
    learn(s, `- preference · project Secret Merger: Keep posts short. [${s.post}]`);
    adoptProposal(s.db, listProposals(s.db).proposals[0]!.id);
    requestDeletion(s.db, [s.post]);
    purgeDeletions(s.db, { artifactsDir: s.config.artifactsDir, backupsDir: s.config.backupsDir });
    expect((s.db.prepare('SELECT scope_value FROM memory_proposals').get() as { scope_value: string | null }).scope_value).toBeNull();
  });

  it('QC395-8: a record named in an escaped form is refused at submission', () => {
    const s = setup();
    const escaped = s.post.replace('_', `${String.fromCharCode(92)}_`); // its underscore escaped, as Markdown writes it
    expect(validateLessons(s.db, `- fact · everywhere: See ${escaped} for it. [${s.post}]`, [s.post]).errors).toHaveLength(1);
  });
});

describe('QC396', () => {
  it('QC396-11: a long added paragraph kept cut to the limit is still sent', () => {
    const s = setup();
    const para = `The launch moves to April because ${'the supplier needs more time and '.repeat(100)}that is final.`;
    ownerEditRecord(s.db, s.post, { bodyMd: para });
    expect(scheduleLessons(s.db)).toBeTruthy();
    const w = nextWork(s.db, s.pb, 1, { principal: s.chatgpt }).items[0]!;
    expect(JSON.stringify(w.params)).toContain('The launch moves to April');
  });

  it('CQ396-1: the repair cites every dependency of an adopted lesson, so a bot denied one can’t read it', () => {
    const s = setup();
    const other = insertRecord(s.db, { kind: 'source', type: 'note', title: 'Finance post', project: 'Finance', source: 'fenna', bodyMd: 'Budget post.', originKind: 'agent', originPrincipalId: s.fenna.id, reviewState: 'unreviewed' });
    ownerEditRecord(s.db, s.post, { bodyMd: 'The launch is in April.' });
    ownerEditRecord(s.db, other, { bodyMd: 'Budget post, fixed.' });
    expect(scheduleLessons(s.db)).toBeTruthy();
    const w = nextWork(s.db, s.pb, 1, { principal: s.chatgpt }).items[0]!;
    submitResult(s.db, s.pb, s.chatgpt, { work_id: w.work_id, playbook_version: s.pb.version, model: 'gpt-6.1-sol', title: 'Lessons: posts', summary_md: `- fact · everywhere: The launch is in April. [${s.post}]` });
    const rec = adoptProposal(s.db, listProposals(s.db).proposals[0]!.id);
    // As a lesson adopted before QC395-1: no citation of the uncited dependency.
    s.db.prepare('DELETE FROM edges WHERE src_id = ? AND dst_id = ?').run(rec, other);
    setPrincipalPolicy(s.db, s.juno.id, null, JSON.stringify({ read: { everything: true, team: false, allow: [], deny: [{ field: 'project', value: 'Finance' }] }, write: { project: 'Bot inbox', perHour: 60 } }));
    expect(readable(s.db, getPrincipal(s.db, s.juno.id)!, rec)).toBe(true);
    MIGRATIONS.find((x) => x.version === 198)!.run!(s.db);
    expect(readable(s.db, getPrincipal(s.db, s.juno.id)!, rec)).toBe(false);
  });
});

describe('QC397', () => {
  it('QC397-6: a line the owner changed since (Ann to Anna) leaves the correction', () => {
    const s = setup();
    ownerEditRecord(s.db, s.post, { bodyMd: 'Send it to Ann.' });
    ownerEditRecord(s.db, s.post, { bodyMd: 'Send it to Anna.' });
    expect(scheduleLessons(s.db)).toBeTruthy();
    const w = nextWork(s.db, s.pb, 1, { principal: s.chatgpt }).items[0]!;
    const sent = (w.params as { corrections: { added: string }[] }).corrections.map((c) => c.added);
    expect(sent).not.toContain('Send it to Ann.');
    expect(sent.join('\n')).toContain('Send it to Anna.');
  });
});

describe('QC398', () => {
  it('QC398-6: once the cut line is gone, an earlier line changed since leaves the correction', () => {
    const s = setup();
    const long = `The supplier ${'needs more time and '.repeat(150)}that is final.`;
    ownerEditRecord(s.db, s.post, { bodyMd: `Send it to Ann.\n${long}` });
    // The long line taken out: the correction is no longer cut.
    ownerEditRecord(s.db, s.post, { bodyMd: 'Send it to Ann.' });
    // Then Ann changed to Anna: Ann's line leaves it.
    ownerEditRecord(s.db, s.post, { bodyMd: 'Send it to Anna.' });
    const kept = (s.db.prepare("SELECT added_text FROM corrections WHERE status IN ('pending', 'queued')").all() as { added_text: string }[]).map((c) => c.added_text).join('\n');
    expect(kept).not.toMatch(/Send it to Ann\.$/m);
  });
});
