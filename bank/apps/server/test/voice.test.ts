import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { presetPolicy } from '../src/agents.js';
import { redactStored } from '../src/maintenance.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy, setReadLimits } from '../src/principals.js';
import {
  createProfile,
  currentGuide,
  decideGuide,
  deleteItem,
  deleteProfile,
  distillParams,
  getItem,
  listItems,
  pairMetrics,
  profilesFor,
  queueDistill,
  recordDrafts,
  recordPosted,
  resolveAmbiguous,
  resolveProfile,
  setAccess,
  updateItem,
  updateProfile,
  VOICE_TASK,
  voiceContext,
  voiceMetrics,
  voiceText,
} from '../src/voice.js';
import { charEditRatio, editClass, ownText, similarity, wordDiff } from '../src/voicediff.js';
import { nextWork, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

function setup() {
  const { db } = makeDeps();
  const fenna = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
  setPrincipalPolicy(db, fenna.id, null, JSON.stringify(presetPolicy('outreach', 'Fenna inbox', true, [])));
  const drafter = createPrincipal(db, { kind: 'agent', name: 'Reply Drafter' });
  setPrincipalPolicy(db, drafter.id, null, JSON.stringify(presetPolicy('outreach', 'Drafter inbox', false, [])));
  const stranger = createPrincipal(db, { kind: 'agent', name: 'Other bot' });
  const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const tom = createProfile(db, { name: 'Tom', channels: ['x-reply', 'x-post', 'reddit-comment'] });
  setAccess(db, tom.id, [
    { principal_id: fenna.id, role: 'writer' },
    { principal_id: drafter.id, role: 'reader' },
  ]);
  return { db, fenna, drafter, stranger, chat, tom };
}

describe('voice diff', () => {
  it('compares what the person wrote: mentions and links dropped, ratios, classes and a diff that joins back', () => {
    expect(ownText('@a @b_c  Hello   world https://x.com/1')).toBe('Hello world');
    expect(charEditRatio('Great point, thanks!', 'Great point, thanks!')).toBe(0);
    expect(editClass(0)).toBe('unchanged');
    expect(editClass(0.1)).toBe('light');
    expect(editClass(0.4)).toBe('moderate');
    expect(editClass(0.8)).toBe('rewrite');
    const draft = 'Great thread! This is a game-changer for agent governance.';
    const final = 'This matters for agent governance. Who audits the audit log?';
    const d = wordDiff(draft, final);
    expect(d.filter((p) => p.op !== 'add').map((p) => p.text).join('')).toBe(draft);
    expect(d.filter((p) => p.op !== 'del').map((p) => p.text).join('')).toBe(final);
    expect(similarity(draft, draft)).toBe(1);
    expect(similarity(draft, 'Completely unrelated words about lunch')).toBeLessThan(0.4);
  });

  it('finds no edit in identical long texts, and counts only the changed middle', () => {
    const long = 'detail '.repeat(1500);
    expect(charEditRatio(long, long)).toBe(0);
    expect(charEditRatio(long, `${long}one more`)).toBeLessThan(0.01);
  });

  it('records one changed word in a long post as an edit, not unchanged', () => {
    const m = pairMetrics('cat '.repeat(4500), `${'cat '.repeat(4499)}dog`);
    expect(m.edit_class).toBe('light');
    expect(m.char_edit_ratio).toBeGreaterThan(0);
  });

  it('sees a change past the first 4,000 words', () => {
    const a = 'cat '.repeat(4500);
    const b = `${'cat '.repeat(4000)}${'dog '.repeat(500)}`;
    expect(charEditRatio(a, b)).toBeGreaterThan(0.05);
    expect(similarity(a, b)).toBeLessThan(1);
  });

  it('stays bounded on long texts', () => {
    const a = 'word '.repeat(20000);
    const b = 'other '.repeat(20000);
    const t0 = performance.now();
    charEditRatio(a, b);
    wordDiff(a, b);
    similarity(a, b);
    expect(performance.now() - t0).toBeLessThan(3000);
  });
});

describe('voice profiles: access', () => {
  it("lets listed bots record (writers) or read (readers); the owner's apps always; others never", () => {
    const { db, fenna, drafter, stranger, chat, tom } = setup();
    expect(profilesFor(db, fenna, 'write').map((p) => p.id)).toEqual([tom.id]);
    expect(profilesFor(db, fenna, 'read').map((p) => p.id)).toEqual([tom.id]);
    expect(profilesFor(db, drafter, 'read').map((p) => p.id)).toEqual([tom.id]);
    expect(profilesFor(db, drafter, 'write')).toEqual([]);
    expect(profilesFor(db, stranger, 'read')).toEqual([]);
    expect(profilesFor(db, chat, 'write').map((p) => p.id)).toEqual([tom.id]);
    expect(() => resolveProfile(db, stranger, undefined, 'read')).toThrow(/may not read any voice profile/);
    expect(() => recordDrafts(db, drafter, tom, { drafts: [{ draft_key: 'D1', channel: 'x-reply', text: 'hi' }] })).toThrow(/may not record/);
    expect(() => setAccess(db, tom.id, [{ principal_id: chat.id, role: 'writer' }])).toThrow(/Only bots/);
  });
});

describe('voice profiles: recording and matching', () => {
  it('matches posts to drafts by key, reply target and similarity, keeps originals and asks about near misses', () => {
    const { db, fenna, tom } = setup();
    const out = recordDrafts(db, fenna, tom, {
      batch_key: 'B-1',
      guide_version_used: 0,
      drafts: [
        { draft_key: 'R01', channel: 'x-reply', text: 'Great point! Agent memory needs provenance or it is just vibes.', reply_target: '111' },
        { draft_key: 'R02', channel: 'x-reply', text: 'Love this thread. Governance for agents is a game-changer for every team.' },
        { draft_key: 'P01', channel: 'x-post', text: 'We are excited to announce our new memory layer for AI agents.' },
        { draft_key: 'P02', channel: 'x-post', text: 'Thinking about how small teams can keep agents honest with an audit trail.' },
      ],
    });
    expect(out.map((o) => o.status)).toEqual(['recorded', 'recorded', 'recorded', 'recorded']);
    // The same key and text again: a duplicate; other text: refused.
    expect(recordDrafts(db, fenna, tom, { drafts: [{ draft_key: 'R01', channel: 'x-reply', text: 'Great point! Agent memory needs provenance or it is just vibes.' }] })[0]!.status).toBe('duplicate');
    expect(recordDrafts(db, fenna, tom, { drafts: [{ draft_key: 'R01', channel: 'x-reply', text: 'something else' }] })[0]).toMatchObject({ status: 'error' });
    expect(recordDrafts(db, fenna, tom, { drafts: [{ draft_key: 'X1', channel: 'tiktok', text: 'x' }] })[0]!.error).toMatch(/channels/);

    const posted = recordPosted(db, fenna, tom, {
      items: [
        { external_id: '900', channel: 'x-reply', reply_target: '111', text: '@someone Agent memory needs provenance, or it is just vibes. https://t.co/x' },
        { external_id: '901', channel: 'x-post', text: 'We are excited to announce a new memory layer for AI agents.', draft_key: 'P01' },
        { external_id: '902', channel: 'x-post', text: 'How do small teams keep agents honest? An audit trail they can read.' },
        { external_id: '903', channel: 'x-post', text: 'Went fishing off Montauk today. Nothing biting.' },
      ],
      rejected: [{ draft_key: 'R02', note: 'too salesy, I would never say game-changer' }],
    });
    const [reply, keyed, similar, original] = posted.items;
    expect(reply).toMatchObject({ status: 'recorded', kind: 'pair', matched_draft_key: 'R01', match_method: 'reply-target' });
    expect(keyed).toMatchObject({ kind: 'pair', matched_draft_key: 'P01', match_method: 'draft-key', match_confidence: 1 });
    expect(similar!.kind === 'pair' || similar!.ambiguous).toBe(true);
    expect(original).toMatchObject({ kind: 'original', ambiguous: false });
    expect(posted.rejected[0]).toMatchObject({ status: 'recorded', kind: 'rejection' });
    // The pair holds the person's own words only, with metrics.
    const pair = getItem(db, reply!.item_id!);
    expect(pair.final_text).toBe('Agent memory needs provenance, or it is just vibes.');
    expect(pair.edit_class).toBe('moderate'); // the opening compliment cut: about a fifth of it
    expect(pair.char_edit_ratio).toBeGreaterThan(0);
    // Sent again: duplicates, nothing new.
    expect(recordPosted(db, fenna, tom, { items: [{ external_id: '900', channel: 'x-reply', text: 'anything' }] }).items[0]!.status).toBe('duplicate');
    // A deleted post is no longer learned from.
    expect(recordPosted(db, fenna, tom, { deleted: ['903'] }).deleted).toBe(1);
    expect(getItem(db, original!.item_id!).learn).toBe(0);
  });

  it('keeps the same post id on two platforms apart, for recording and for deletion', () => {
    const { db, fenna, tom } = setup();
    const out = recordPosted(db, fenna, tom, {
      items: [
        { external_id: '123', channel: 'x-post', text: 'An X post about agent audit trails.' },
        { external_id: '123', channel: 'reddit-comment', text: 'A Reddit comment about something else entirely.' },
      ],
    });
    expect(out.items.map((i) => i.status)).toEqual(['recorded', 'recorded']);
    // Ambiguous by id alone: nothing changes; with its channel: only that platform's post.
    expect(recordPosted(db, fenna, tom, { deleted: ['123'] }).deleted).toBe(0);
    expect(recordPosted(db, fenna, tom, { deleted: [{ channel: 'reddit-comment', external_id: '123' }] }).deleted).toBe(1);
    expect(getItem(db, out.items[0]!.item_id!).learn).toBe(1);
    expect(getItem(db, out.items[1]!.item_id!).learn).toBe(0);
    // Deleted with the same spelling it was recorded with (mixed case, padding): found.
    const mixed = recordPosted(db, fenna, tom, { items: [{ external_id: ' 456 ', channel: 'X-Post', text: 'Another X post, cased oddly.' }] });
    expect(recordPosted(db, fenna, tom, { deleted: [{ channel: ' X-Post ', external_id: ' 456 ' }] }).deleted).toBe(1);
    expect(getItem(db, mixed.items[0]!.item_id!).learn).toBe(0);
  });

  it('deleting a draft takes its text out of what came of it', () => {
    const { db, fenna, tom } = setup();
    const drafts = recordDrafts(db, fenna, tom, {
      drafts: [
        { draft_key: 'D1', channel: 'x-post', text: 'Draft wording one, quite distinctive.' },
        { draft_key: 'D2', channel: 'x-post', text: 'Draft wording two, turned down.' },
      ],
    });
    const posted = recordPosted(db, fenna, tom, { items: [{ external_id: 'p1', channel: 'x-post', draft_key: 'D1', text: 'The post as published.' }], rejected: [{ draft_key: 'D2' }] });
    const pair = posted.items[0]!.item_id!;
    const rejection = posted.rejected[0]!.item_id!;
    const w = queueDistill(db, tom.id).work_id!;
    deleteItem(db, drafts[0]!.item_id!);
    deleteItem(db, drafts[1]!.item_id!);
    expect(getItem(db, pair)).toMatchObject({ kind: 'original', draft_text: null, draft_key: null, edit_class: null });
    expect(db.prepare('SELECT 1 FROM voice_items WHERE id = ?').get(rejection)).toBeUndefined();
    expect(JSON.stringify(voiceContext(db, tom))).not.toMatch(/Draft wording/);
    expect(JSON.stringify(distillParams(db, tom.id).params)).not.toMatch(/Draft wording/);
    expect((db.prepare('SELECT status, params FROM work_items WHERE id = ?').get(w) as { status: string; params: string })).toMatchObject({ status: 'cancelled' });
    expect((db.prepare('SELECT params FROM work_items WHERE id = ?').get(w) as { params: string }).params).not.toMatch(/Draft wording/);
    // The distillation queued afresh holds the surviving post.
    const fresh = db.prepare("SELECT params FROM work_items WHERE task = ? AND status = 'pending'").get(VOICE_TASK) as { params: string } | undefined;
    expect(fresh && (JSON.parse(fresh.params) as { items: { item_id: string }[] }).items.map((x) => x.item_id)).toContain(pair);
  });

  it('keeps a post as written: paragraphs and line breaks stay', () => {
    const { db, fenna, tom } = setup();
    const out = recordPosted(db, fenna, tom, { items: [{ external_id: 'f1', channel: 'x-post', text: '@a @b First paragraph.\n\n\n\nSecond   line one.\nLine two. https://t.co/x' }] });
    expect(getItem(db, out.items[0]!.item_id!).final_text).toBe('First paragraph.\n\nSecond line one.\nLine two.');
  });

  it('matches a post collected after its draft expired, when it was posted within the window', () => {
    const { db, fenna, tom } = setup();
    recordDrafts(db, fenna, tom, { drafts: [{ draft_key: 'OLD', channel: 'x-post', text: 'Small teams need audit trails for their agents.' }] });
    const eightDaysAgo = new Date(Date.now() - 8 * 86400_000).toISOString();
    db.prepare("UPDATE voice_items SET created_at = ? WHERE draft_key = 'OLD'").run(eightDaysAgo);
    const posted = new Date(Date.now() - 7.5 * 86400_000).toISOString();
    const out = recordPosted(db, fenna, tom, { items: [{ external_id: 'late', channel: 'x-post', posted_at: posted, text: 'Small teams need audit trails for their agents.' }] });
    expect(out.items[0]).toMatchObject({ kind: 'pair', matched_draft_key: 'OLD' });
  });

  it('settles a near miss with the owner, refuses credentials, and records nothing while paused', () => {
    const { db, fenna, tom } = setup();
    recordDrafts(db, fenna, tom, { drafts: [{ draft_key: 'P9', channel: 'x-post', text: 'Small teams need agent audit trails they can actually read every week.' }] });
    updateProfile(db, tom.id, { settings: { match: 0.95, ambiguous: 0.3 } });
    const out = recordPosted(db, fenna, tom, { items: [{ external_id: 'a1', channel: 'x-post', text: 'Small teams need audit trails for agents that they can read.' }] });
    expect(out.items[0]).toMatchObject({ kind: 'original', ambiguous: true });
    const it = getItem(db, out.items[0]!.item_id!);
    expect(it.status).toBe('ambiguous');
    const settled = resolveAmbiguous(db, it.id, it.nearest_item_id!);
    expect(settled).toMatchObject({ kind: 'pair', status: 'active', match_method: 'owner', draft_key: 'P9' });
    expect(() => resolveAmbiguous(db, it.id, null)).toThrow(/not waiting/);

    const secret = recordPosted(db, fenna, tom, { items: [{ external_id: 'a2', channel: 'x-post', text: 'my api_key = "sk-live-abcdefghijklmnopqrstuvwx123456"' }] });
    expect(secret.items[0]).toMatchObject({ status: 'error' });
    expect(secret.items[0]!.error).toMatch(/credentials/);

    updateProfile(db, tom.id, { paused: true });
    expect(() => recordPosted(db, fenna, tom, { items: [{ external_id: 'a3', channel: 'x-post', text: 'hello there' }] })).toThrow(/paused/);
  });
});

describe('voice profiles: metrics, distillation and the drafter context', () => {
  function seeded() {
    const s = setup();
    const { db, fenna, tom } = s;
    const drafts = Array.from({ length: 6 }, (_, i) => ({ draft_key: `R${i}`, channel: 'x-reply', text: `Great point! Agent number ${i} needs a memory audit trail, which is a game-changer.` }));
    recordDrafts(db, fenna, tom, { drafts });
    recordPosted(db, fenna, tom, {
      items: [
        ...drafts.slice(0, 5).map((d, i) => ({ external_id: `p${i}`, channel: 'x-reply', draft_key: d.draft_key, text: `Agent number ${i} needs a memory audit trail.` })),
        { external_id: 'o1', channel: 'x-post', text: 'Shipping small, boring tools that keep agents honest. That is the job.' },
      ],
      rejected: [{ draft_key: 'R5', note: 'no compliments to open a reply' }],
    });
    return s;
  }

  it('reports the edit metrics overall and by channel', () => {
    const { db, tom } = seeded();
    const m = voiceMetrics(db, tom.id);
    expect(m.overall).toMatchObject({ pairs: 5, originals: 1, rejections: 1 });
    expect(m.overall.median_edit_ratio).toBeGreaterThan(0.3);
    expect(m.overall.rejection_rate).toBeCloseTo(1 / 6, 2);
    expect(m.by_channel.map((c) => c.channel)).toEqual(['x-post', 'x-reply']);
    expect(m.weekly.length).toBeGreaterThan(0);
  });

  it('refuses a distillation whose model name and guide hold a credential together (QC363-1)', () => {
    const { db, tom, chat } = seeded();
    const q = queueDistill(db, tom.id);
    const pb = loadPlaybook(PLAYBOOKS_DIR, VOICE_TASK);
    nextWork(db, pb, 1, { principal: chat });
    const out = submitResult(db, pb, chat, { work_id: q.work_id!, playbook_version: pb.version, model: 'DB_PASSWORD =', title: 'Guide', summary_md: 'ok', guide_md: '"TestOnly42!AB"', rules: [], exemplars: [] });
    expect(out).toMatchObject({ status: 'rejected' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM voice_guides').get()).toEqual({ n: 0 });
  });

  it('distils through the AI task into a proposed guide the owner confirms, then gives it to drafters in one call', () => {
    const { db, tom, drafter, chat } = seeded();
    const q = queueDistill(db, tom.id);
    expect(q.work_id).toBeTruthy();
    expect(queueDistill(db, tom.id)).toMatchObject({ work_id: q.work_id, reason: 'already queued' });
    const pb = loadPlaybook(PLAYBOOKS_DIR, VOICE_TASK);
    const batch = nextWork(db, pb, 1, { principal: chat });
    expect(batch.items).toHaveLength(1);
    const params = batch.items[0]!.params as { items: { item_id: string; kind: string }[]; next_version: number; signals: { words_removed: [string, number][] } };
    expect(params.next_version).toBe(1);
    expect(params.items.length).toBe(7);
    expect(params.signals.words_removed.map(([w]) => w)).toContain('point');
    const pairs = params.items.filter((x) => x.kind === 'pair').map((x) => x.item_id);
    const original = params.items.find((x) => x.kind === 'original')!.item_id;
    const base = { work_id: q.work_id!, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'Tom voice guide v1', summary_md: 'New: R01 no compliment openers.' };
    // Evidence outside the items given, or a self-confirmed rule: refused / demoted.
    expect(submitResult(db, pb, chat, { ...base, guide_md: '# Guide', rules: [{ text: 'x', kind: 'avoid', status: 'tentative', evidence: ['vi_nope'] }], exemplars: [] })).toMatchObject({ status: 'rejected' });
    const ok = submitResult(db, pb, chat, {
      ...base,
      guide_md: '# Tom voice guide v1\n\n## Avoid\n- R01 Compliment openers.',
      rules: [
        { text: 'Never open a reply with a compliment.', kind: 'avoid', status: 'confirmed', evidence: pairs.slice(0, 3) },
        { text: 'Cut hype words like game-changer.', kind: 'avoid', status: 'tentative', evidence: pairs.slice(1, 4) },
      ],
      exemplars: [{ item_id: original, reason: 'plain, concrete, ends on the point' }],
    });
    expect(ok).toMatchObject({ status: 'accepted' });
    // Proposed, not yet what drafters get.
    expect(currentGuide(db, tom.id)).toBeUndefined();
    expect(voiceContext(db, tom).guide).toBeNull();
    const guide = db.prepare("SELECT * FROM voice_guides WHERE profile_id = ? AND status = 'proposed'").get(tom.id) as { id: string; rules: string };
    expect((JSON.parse(guide.rules) as { status: string }[]).every((r) => r.status === 'tentative')).toBe(true);
    // The owner confirms it, marking the first rule confirmed.
    const rules = JSON.parse(guide.rules) as { status: string }[];
    rules[0]!.status = 'confirmed';
    decideGuide(db, guide.id, 'confirm', { rules });
    expect(() => decideGuide(db, guide.id, 'reject')).toThrow(/already decided/);
    const ctx = voiceContext(db, resolveProfile(db, drafter, undefined, 'read'), { channel: 'x-post', topic: 'agents honest tools' });
    expect(ctx.guide).toMatchObject({ version: 1, status: 'confirmed' });
    expect(ctx.guide!.rules[0]).toMatchObject({ status: 'confirmed', text: 'Never open a reply with a compliment.' });
    expect(ctx.exemplars.map((e) => e.item_id)).toEqual([original]);
    expect(ctx.examples.length).toBeGreaterThan(0);
    expect(ctx.note).toMatch(/Voice only/);
    // As text, all of it (an app that reads only a tool's text drafted from a one-line count): the guide, every rule,
    // every exemplar, past edit and own post.
    const text = voiceText(ctx);
    expect(text).toContain('# Tom voice guide v1');
    for (const r of ctx.guide!.rules) expect(text).toContain(r.text);
    expect(text.indexOf('[confirmed] Avoid: Never open')).toBeLessThan(text.indexOf('[tentative] Avoid: Cut hype'));
    for (const e of ctx.exemplars) expect(text).toContain(e.text);
    expect(text).toContain('plain, concrete, ends on the point');
    for (const e of ctx.examples) {
      expect(text).toContain(e.draft);
      expect(text).toContain(e.posted);
    }
    for (const o of ctx.originals) expect(text).toContain(o.text);
    expect(text).toContain(ctx.note);
    // Nothing new since: nothing to distil.
    expect(queueDistill(db, tom.id).work_id).toBeNull();
  });

  it('never learns from items marked so, and an exemplar must be learnable', () => {
    const { db, tom } = seeded();
    const [first] = listItems(db, tom.id, { kind: 'pair' }).items;
    updateItem(db, first!.id, { learn: false });
    expect(distillParams(db, tom.id).params.items as unknown[]).toHaveLength(6);
    expect(() => updateItem(db, first!.id, { exemplar: true })).toThrow(/exemplar/);
  });

  it('a queued distillation gives up material that changed; a confirmed guide takes only what it learned', () => {
    const { db, tom, chat, fenna } = seeded();
    const q = queueDistill(db, tom.id);
    const pb = loadPlaybook(PLAYBOOKS_DIR, VOICE_TASK);
    const [first] = listItems(db, tom.id, { kind: 'pair' }).items;
    // Deleted after queuing: the old item is withdrawn with its texts, one queued afresh without it.
    deleteItem(db, first!.id);
    const old = db.prepare('SELECT status, params FROM work_items WHERE id = ?').get(q.work_id) as { status: string; params: string };
    expect(old.status).toBe('cancelled');
    expect(old.params).not.toContain(first!.final_text!);
    const batch = nextWork(db, pb, 1, { principal: chat });
    const params = batch.items[0]!.params as { items: { item_id: string }[] };
    expect(params.items.map((x) => x.item_id)).not.toContain(first!.id);
    // Paused: withdrawn, and nothing handed out.
    updateProfile(db, tom.id, { paused: true });
    expect(nextWork(db, pb, 1, { principal: chat }).items).toEqual([]);
    updateProfile(db, tom.id, { paused: false });
    // Confirmed: what it considered is learned; an item arriving meanwhile is still to come.
    const w = queueDistill(db, tom.id).work_id!;
    const given = (nextWork(db, pb, 1, { principal: chat }).items[0]!.params as { items: { item_id: string; kind: string }[] }).items;
    recordPosted(db, fenna, tom, { items: [{ external_id: 'late', channel: 'x-post', text: 'Arrived while the guide was being written.' }] });
    expect(submitResult(db, pb, chat, { work_id: w, playbook_version: pb.version, model: 'm', title: 't', summary_md: 's', guide_md: '# G', rules: [], exemplars: [] })).toMatchObject({ status: 'accepted' });
    const g = db.prepare("SELECT id FROM voice_guides WHERE profile_id = ? AND status = 'proposed'").get(tom.id) as { id: string };
    decideGuide(db, g.id, 'confirm');
    const next = distillParams(db, tom.id).params.items as { item_id: string }[];
    expect(next.map((x) => x.item_id)).not.toContain(given[0]!.item_id);
    expect(next).toHaveLength(1);
  });

  it('refuses a guide too large to leave room for learning more', () => {
    const { db, tom, chat } = seeded();
    const pb = loadPlaybook(PLAYBOOKS_DIR, VOICE_TASK);
    const w = queueDistill(db, tom.id).work_id!;
    const ids = (nextWork(db, pb, 1, { principal: chat }).items[0]!.params as { items: { item_id: string }[] }).items.map((x) => x.item_id);
    const rules = Array.from({ length: 100 }, (_, i) => ({ text: `Rule ${i} ${'x'.repeat(480)}`, kind: 'do', status: 'tentative', evidence: ids }));
    const out = submitResult(db, pb, chat, { work_id: w, playbook_version: pb.version, model: 'm', title: 't', summary_md: 's', guide_md: 'g'.repeat(29_000), rules, exemplars: [] });
    expect(out).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/leave room for the next distillation/)] });
    // Control characters count as the distillation carries them (escaped, six characters each).
    const w2 = (db.prepare("SELECT id FROM work_items WHERE task = ? AND status = 'pending'").get(VOICE_TASK) as { id: string }).id;
    const escaped = submitResult(db, pb, chat, { work_id: w2, playbook_version: pb.version, model: 'm', title: 't', summary_md: 's', guide_md: `# Guide\n${'\u0001'.repeat(26_000)}`, rules: [], exemplars: [] });
    expect(escaped).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/leave room/)] });
  });
  it("keeps a rule confirmed only unchanged: reversed or broadened, it's tentative", () => {
    const { db, tom, chat } = seeded();
    const pb = loadPlaybook(PLAYBOOKS_DIR, VOICE_TASK);
    const run = (rules: unknown[]) => {
      const w = queueDistill(db, tom.id).work_id!;
      const items = (nextWork(db, pb, 1, { principal: chat }).items[0]!.params as { items: { item_id: string }[] }).items.map((x) => x.item_id);
      expect(submitResult(db, pb, chat, { work_id: w, playbook_version: pb.version, model: 'm', title: 't', summary_md: 's', guide_md: '# G', rules: rules.map((r) => ({ ...(r as object), evidence: items.slice(0, 1) })), exemplars: [] })).toMatchObject({ status: 'accepted' });
      return db.prepare("SELECT id, rules FROM voice_guides WHERE profile_id = ? AND status = 'proposed'").get(tom.id) as { id: string; rules: string };
    };
    const v1 = run([{ id: 'R01', text: 'Use emoji', kind: 'avoid', channel: 'x-reply', status: 'tentative' }]);
    decideGuide(db, v1.id, 'confirm', { rules: (JSON.parse(v1.rules) as object[]).map((r) => ({ ...r, status: 'confirmed' })) });
    db.prepare('UPDATE voice_items SET distilled_in = NULL WHERE profile_id = ?').run(tom.id); // material for a second run
    const v2 = run([{ id: 'R01', text: 'Use emoji', kind: 'do', status: 'confirmed' }]);
    expect((JSON.parse(v2.rules) as { status: string }[])[0]!.status).toBe('tentative');
  });

  it('never stores or echoes a credential in any field, nor a password in a link', () => {
    const { db, fenna, tom } = setup();
    const key = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
    const d = recordDrafts(db, fenna, tom, { drafts: [{ draft_key: key, channel: 'x-post', text: 'hello' }] });
    expect(d[0]).toMatchObject({ status: 'error', ref: 'drafts[0]' });
    expect(JSON.stringify(d)).not.toContain(key);
    const p = recordPosted(db, fenna, tom, {
      items: [
        { external_id: key, channel: 'x-post', text: 'one' },
        { external_id: 'u1', channel: 'x-post', text: 'two', posted_url: 'https://tom:hunter2@x.com/1' },
        { external_id: 'u2', channel: 'x-post', text: 'three', reply_target: key },
      ],
    });
    expect(p.items.map((i) => i.status)).toEqual(['error', 'error', 'error']);
    expect(JSON.stringify(p)).not.toContain(key);
    expect(db.prepare('SELECT COUNT(*) AS n FROM voice_items').get()).toEqual({ n: 0 });
    expect(() => resolveProfile(db, fenna, key, 'read')).toThrow(/that name/);
    expect(() => setAccess(db, tom.id, [{ principal_id: key, role: 'reader' }])).toThrow(/no longer exists/);
    try {
      setAccess(db, tom.id, [{ principal_id: key, role: 'reader' }]);
    } catch (e) {
      expect(String(e)).not.toContain(key);
    }
  });

  it('pages through items without skipping any recorded together', () => {
    const { db, fenna, tom } = setup();
    recordPosted(db, fenna, tom, { items: Array.from({ length: 7 }, (_, i) => ({ external_id: `e${i}`, channel: 'x-post', text: `Post number ${i} about something different ${i}` })) });
    const seen: string[] = [];
    let before: string | undefined;
    for (let n = 0; n < 5; n++) {
      const page = listItems(db, tom.id, { limit: 3, ...(before ? { before } : {}) });
      seen.push(...page.items.map((i) => i.id));
      if (!page.next) break;
      before = page.next;
    }
    expect(new Set(seen).size).toBe(7);
    expect(seen).toHaveLength(7);
  });

  it("a corrected stated reason replaces a queued distillation; it isn't marked learned from the old one", () => {
    const { db, tom, chat } = seeded();
    const q = queueDistill(db, tom.id);
    const pb = loadPlaybook(PLAYBOOKS_DIR, VOICE_TASK);
    const [first] = listItems(db, tom.id, { kind: 'pair' }).items;
    updateItem(db, first!.id, { note: 'I cut the compliment because it reads as flattery' });
    expect((db.prepare('SELECT status FROM work_items WHERE id = ?').get(q.work_id) as { status: string }).status).toBe('cancelled');
    const given = (nextWork(db, pb, 1, { principal: chat }).items[0]!.params as { items: { item_id: string; stated_reason: string | null }[] }).items;
    expect(given.find((x) => x.item_id === first!.id)!.stated_reason).toMatch(/flattery/);
  });

  it('a stated reason corrected after its guide was confirmed is learned again', () => {
    const { db, tom, chat } = seeded();
    const pb = loadPlaybook(PLAYBOOKS_DIR, VOICE_TASK);
    const w = queueDistill(db, tom.id).work_id!;
    nextWork(db, pb, 1, { principal: chat });
    submitResult(db, pb, chat, { work_id: w, playbook_version: pb.version, model: 'm', title: 't', summary_md: 's', guide_md: '# G', rules: [], exemplars: [] });
    decideGuide(db, (db.prepare("SELECT id FROM voice_guides WHERE status = 'proposed'").get() as { id: string }).id, 'confirm');
    expect(distillParams(db, tom.id).newItems).toBe(0);
    const [first] = listItems(db, tom.id, { kind: 'pair' }).items;
    updateItem(db, first!.id, { note: 'The real reason: compliments read as filler' });
    const again = distillParams(db, tom.id).params.items as { item_id: string; stated_reason: string }[];
    expect(again.map((x) => x.item_id)).toEqual([first!.id]);
    expect(again[0]!.stated_reason).toMatch(/filler/);
  });

  it('marks learned only what the worker was given; deleted evidence never blocks a confirmation', () => {
    const { db, tom, chat, fenna } = seeded();
    const pb = loadPlaybook(PLAYBOOKS_DIR, VOICE_TASK);
    const cycle = (rules: (ids: string[]) => unknown[]) => {
      const w = queueDistill(db, tom.id).work_id!;
      const ids = (nextWork(db, pb, 1, { principal: chat }).items[0]!.params as { items: { item_id: string }[] }).items.map((x) => x.item_id);
      expect(submitResult(db, pb, chat, { work_id: w, playbook_version: pb.version, model: 'm', title: 't', summary_md: 's', guide_md: '# G', rules: rules(ids), exemplars: [] })).toMatchObject({ status: 'accepted' });
      const g = db.prepare("SELECT id, rules FROM voice_guides WHERE profile_id = ? AND status = 'proposed'").get(tom.id) as { id: string; rules: string };
      decideGuide(db, g.id, 'confirm', { rules: JSON.parse(g.rules) });
      return ids;
    };
    const [old] = listItems(db, tom.id, { kind: 'pair' }).items;
    cycle(() => [{ id: 'R01', text: 'No compliment openers.', kind: 'avoid', status: 'tentative', evidence: [old!.id] }]);
    // The cited item corrected, then 150 newer posts: the correction isn't given next time, and isn't marked learned.
    updateItem(db, old!.id, { note: 'corrected reason' });
    for (const batch of [0, 1]) recordPosted(db, fenna, tom, { items: Array.from({ length: 75 }, (_, i) => ({ external_id: `n${batch}-${i}`, channel: 'x-post', text: `New post ${batch} ${i} on theme ${i}` })) });
    const ids = cycle(() => [{ id: 'R01', text: 'No compliment openers.', kind: 'avoid', status: 'tentative', evidence: [old!.id] }]);
    expect(ids).not.toContain(old!.id);
    expect(getItem(db, old!.id).distilled_in).toBeNull();
    // The cited item deleted: a proposal carrying the rule is still confirmed, with the rules as proposed.
    deleteItem(db, old!.id);
    recordPosted(db, fenna, tom, { items: [{ external_id: 'z1', channel: 'x-post', text: 'One more post to learn from.' }] });
    expect(() => cycle(() => [{ id: 'R01', text: 'No compliment openers.', kind: 'avoid', status: 'tentative', evidence: [old!.id] }])).not.toThrow();
  });

  it('gives drafters the chosen exemplars however many newer posts there are', () => {
    const { db, fenna, tom } = setup();
    const first = recordPosted(db, fenna, tom, { items: [{ external_id: 'ex', channel: 'x-post', text: 'The exemplar post, plain and concrete.' }] }).items[0]!.item_id!;
    updateItem(db, first, { exemplar: true });
    for (let b = 0; b < 6; b++) recordPosted(db, fenna, tom, { items: Array.from({ length: 100 }, (_, i) => ({ external_id: `p${b}-${i}`, channel: 'x-post', text: `Later post ${b} ${i} about ${i}` })) });
    expect(voiceContext(db, tom).exemplars.map((e) => e.item_id)).toEqual([first]);
  });

  it("keeps a distillation's material within its budget; what doesn't fit comes next time", () => {
    const { db, fenna, tom } = setup();
    const long = (i: number, w: string) => `${w} ${i} `.repeat(400).slice(0, 2000);
    for (let b = 0; b < 2; b++) {
      const drafts = Array.from({ length: 50 }, (_, i) => ({ draft_key: `B${b}-${i}`, channel: 'x-post', text: long(i, `draft${b}`) }));
      recordDrafts(db, fenna, tom, { drafts });
      recordPosted(db, fenna, tom, { items: drafts.map((d, i) => ({ external_id: `p${b}-${i}`, channel: 'x-post', draft_key: d.draft_key, text: long(i, `final${b}`), note: 'n'.repeat(900) })) });
    }
    const d = distillParams(db, tom.id);
    expect(JSON.stringify(d.params).length).toBeLessThan(160_000);
    expect((d.params.items as unknown[]).length).toBeLessThan(100);
    expect(d.newItems).toBe(100);
  });

  it('budgets the whole material, signals included, and never queues one without a new item', () => {
    const { db, fenna, tom } = setup();
    // Long texts whose every word is distinct and long: the signals are where an unbounded payload would grow.
    const words = (seed: string) => Array.from({ length: 900 }, (_, i) => `${seed}${i}${'x'.repeat(20)}`).join(' ');
    const drafts = Array.from({ length: 25 }, (_, i) => ({ draft_key: `L${i}`, channel: 'x-post', text: words(`d${i % 2}`) }));
    recordDrafts(db, fenna, tom, { drafts });
    recordPosted(db, fenna, tom, { items: drafts.map((d, i) => ({ external_id: `p${i}`, channel: 'x-post', draft_key: d.draft_key, text: words(`f${i % 2}`) })) });
    expect(JSON.stringify(distillParams(db, tom.id).params).length).toBeLessThanOrEqual(150_000);
    // A guide as large as allowed and 30 large exemplars: still a new item, or no distillation at all.
    db.prepare("INSERT INTO voice_guides (id, profile_id, version, status, guide_md, created_at, decided_at) VALUES ('vg_big', ?, 1, 'confirmed', ?, ?, ?)").run(tom.id, 'g'.repeat(30_000), new Date().toISOString(), new Date().toISOString());
    db.prepare("UPDATE voice_items SET exemplar = 1 WHERE profile_id = ? AND kind = 'pair'").run(tom.id);
    const d = distillParams(db, tom.id);
    const q = queueDistill(db, tom.id);
    expect(d.given > 0 || q.work_id === null).toBe(true);
  });

  it('refuses a credential anywhere in a rule the owner confirms, its channel included', () => {
    const { db, tom, chat } = seeded();
    const pb = loadPlaybook(PLAYBOOKS_DIR, VOICE_TASK);
    const w = queueDistill(db, tom.id).work_id!;
    nextWork(db, pb, 1, { principal: chat });
    submitResult(db, pb, chat, { work_id: w, playbook_version: pb.version, model: 'm', title: 't', summary_md: 's', guide_md: '# G', rules: [], exemplars: [] });
    const g = db.prepare("SELECT id FROM voice_guides WHERE status = 'proposed'").get() as { id: string };
    const key = 'sk-12345678-1234-1234-1234-123456789abc';
    expect(() => decideGuide(db, g.id, 'confirm', { rules: [{ text: 'Short replies.', kind: 'do', status: 'confirmed', channel: key, evidence: [] }] })).toThrow(/credential/);
  });
  it('counts every unlearned item against min_items, past one distillation’s worth', () => {
    const { db, fenna, tom } = setup();
    updateProfile(db, tom.id, { settings: { min_items: 200 } });
    recordPosted(db, fenna, tom, { items: Array.from({ length: 100 }, (_, i) => ({ external_id: `a${i}`, channel: 'x-post', text: `Own post ${i} about topic ${i}` })) });
    recordPosted(db, fenna, tom, { items: Array.from({ length: 100 }, (_, i) => ({ external_id: `b${i}`, channel: 'x-post', text: `Another post ${i} on subject ${i}` })) });
    const d = distillParams(db, tom.id);
    expect(d.newItems).toBe(200);
    expect((d.params.items as unknown[]).length).toBe(150);
  });

  it('matching a large batch of long texts stays bounded', () => {
    const { db, fenna, tom } = setup();
    recordDrafts(db, fenna, tom, { drafts: Array.from({ length: 5 }, (_, i) => ({ draft_key: `L${i}`, channel: 'x-post', text: `alpha${i} `.repeat(3000) })) });
    const t0 = performance.now();
    recordPosted(db, fenna, tom, { items: Array.from({ length: 100 }, (_, i) => ({ external_id: `x${i}`, channel: 'x-post', text: `bravo${i} `.repeat(3000) })) });
    expect(performance.now() - t0).toBeLessThan(10_000);
  });

  it('stored-credential cleanup reaches voice fields, keeping unique ones distinct', () => {
    const { db, fenna, tom } = setup();
    recordPosted(db, fenna, tom, { items: [{ external_id: 'e1', channel: 'x-post', text: 'fine' }, { external_id: 'e2', channel: 'x-post', text: 'also fine' }] });
    const k1 = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
    const k2 = 'ghp_' + 'z9Y8x7W6v5U4t3S2r1Q0p9O8n7M6l5K4j3I2';
    // As an older build could have stored them, before every field was screened.
    db.prepare("UPDATE voice_items SET external_id = ?, reply_target = ? WHERE external_id = 'e1'").run(k1, k1);
    db.prepare("UPDATE voice_items SET external_id = ?, posted_url = ? WHERE external_id = 'e2'").run(k2, `https://x.com/?t=${k2}`);
    db.prepare("INSERT INTO voice_guides (id, profile_id, version, status, guide_md, model, created_at) VALUES ('vg_m', ?, 1, 'proposed', '# G', ?, ?)").run(tom.id, k1, new Date().toISOString());
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-voice-redact-'));
    const out = redactStored(db, { artifactsDir: path.join(dir, 'a'), backupsDir: path.join(dir, 'b') }, { apply: true });
    fs.rmSync(dir, { recursive: true, force: true });
    expect(out.other).toBeGreaterThanOrEqual(4);
    const rows = db.prepare('SELECT external_id, reply_target, posted_url FROM voice_items').all() as Record<string, string | null>[];
    expect(JSON.stringify(rows)).not.toMatch(/ghp_/);
    expect(new Set(rows.map((r) => r.external_id)).size).toBe(2);
    expect((db.prepare("SELECT model FROM voice_guides WHERE id = 'vg_m'").get() as { model: string }).model).not.toMatch(/ghp_/);
  });

  it('deleting a profile or an item leaves no copy of its texts in work history', () => {
    const { db, tom, chat } = seeded();
    const pb = loadPlaybook(PLAYBOOKS_DIR, VOICE_TASK);
    const w = queueDistill(db, tom.id).work_id!;
    nextWork(db, pb, 1, { principal: chat });
    submitResult(db, pb, chat, { work_id: w, playbook_version: pb.version, model: 'm', title: 't', summary_md: 's', guide_md: '# G', rules: [], exemplars: [] });
    const [first] = listItems(db, tom.id, { kind: 'pair' }).items;
    deleteItem(db, first!.id);
    expect((db.prepare('SELECT params FROM work_items WHERE id = ?').get(w) as { params: string }).params).not.toContain(first!.final_text!);
    expect((JSON.parse((db.prepare('SELECT params FROM work_items WHERE id = ?').get(w) as { params: string }).params) as { signals: unknown }).signals).toEqual({ words_removed: [], words_added: [] });
    deleteProfile(db, tom.id);
    const p = JSON.parse((db.prepare('SELECT params FROM work_items WHERE id = ?').get(w) as { params: string }).params) as Record<string, unknown>;
    expect(p).toEqual({ profile_id: tom.id, withdrawn: 'profile deleted' });
  });
  it('a connection the owner limited reads and records no voice', () => {
    const { db, chat, tom } = setup();
    setReadLimits(db, chat.id, JSON.stringify([{ field: 'project', value: 'Public' }]));
    const limited = getPrincipal(db, chat.id)!;
    expect(profilesFor(db, limited, 'read')).toEqual([]);
    expect(() => resolveProfile(db, limited, 'Tom', 'read')).toThrow(/No voice profile/);
    void tom;
  });
});
