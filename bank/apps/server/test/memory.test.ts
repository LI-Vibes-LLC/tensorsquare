import { describe, expect, it } from 'vitest';
import { appFetch, appSearch, findSecrets, MEMORY_LIMITS, parseAppQuery, saveMemory } from '../src/memory.js';
import { createPrincipal } from '../src/principals.js';
import { getRecord, ingestSourceItem, setReviewState } from '../src/records.js';
import { makeDeps } from './helpers.js';

const ADMIN = 'http://127.0.0.1:7411';

function setup() {
  const { db } = makeDeps();
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const codex = createPrincipal(db, { kind: 'assistant', name: 'Codex' });
  const doc = ingestSourceItem(db, {
    source: 'files',
    sourceRef: 'notes/lantern.md',
    type: 'note',
    title: 'Lantern launch plan',
    bodyMd: '# Lantern\n\nThe banner ships on **Friday**. Owner: Priya.',
    project: 'Lantern',
  }).recordId;
  return { db, chatgpt, codex, doc };
}

describe('saveMemory', () => {
  it('saves an unreviewed, attributed record with tags, links and a provenance note', () => {
    const { db, chatgpt, doc } = setup();
    const out = saveMemory(db, chatgpt, {
      title: 'Tom prefers dark mode',
      content_md: 'Tom prefers dark themes in every tool he uses.',
      type: 'Preference',
      tags: ['UI', 'preferences'],
      related_record_ids: [doc],
      model: 'gpt-test',
      conversation: 'Theme chat',
    });
    expect(out.status).toBe('saved');
    const id = (out as { record_id: string }).record_id;
    expect(getRecord(db, id)).toMatchObject({
      kind: 'source',
      type: 'preference',
      source: 'chatgpt',
      origin_kind: 'ai',
      origin_principal_id: chatgpt.id,
      review_state: 'unreviewed',
    });
    const rev = db.prepare('SELECT note, actor FROM revisions WHERE record_id = ?').get(id) as { note: string; actor: string };
    expect(rev).toEqual({ note: 'Saved by ChatGPT (gpt-test) from "Theme chat"', actor: chatgpt.id });
    expect(db.prepare('SELECT tag, origin FROM record_tags WHERE record_id = ? ORDER BY tag').all(id)).toEqual([
      { tag: 'preferences', origin: 'ai' },
      { tag: 'ui', origin: 'ai' },
    ]);
    expect(db.prepare("SELECT dst_id FROM edges WHERE src_id = ? AND rel = 'relates_to'").all(id)).toEqual([{ dst_id: doc }]);
  });

  it('ignores an identical save from the same connection but not from another', () => {
    const { db, chatgpt, codex } = setup();
    const m = { title: 'Fact', content_md: 'The sky is blue.' };
    const a = saveMemory(db, chatgpt, m) as { status: string; record_id: string };
    expect(saveMemory(db, chatgpt, { ...m, content_md: '  The sky is blue.\n' })).toEqual({ status: 'duplicate', record_id: a.record_id });
    const c = saveMemory(db, codex, m) as { status: string; record_id: string };
    expect(c.status).toBe('saved');
    expect(getRecord(db, c.record_id)?.source).toBe('codex');
  });

  it('refuses credentials without echoing them', () => {
    const { db, chatgpt } = setup();
    const key = `sk-proj-${'a1B2'.repeat(10)}`;
    const out = saveMemory(db, chatgpt, { title: 'Keys', content_md: `My OpenAI key is ${key}` });
    expect(out.status).toBe('rejected');
    expect(JSON.stringify(out)).not.toContain(key);
    expect(findSecrets('-----BEGIN OPENSSH PRIVATE KEY-----\nabc')).toEqual(['a private key']);
    expect(findSecrets('AKIAIOSFODNN7EXAMPLE')).toEqual(['an AWS access key']);
    expect(findSecrets('Discuss the skeleton key idea and sk-ate plans')).toEqual([]);
    expect((db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n).toBe(1);
  });

  it('refuses credentials in any saved field and keeps search audits free of them', async () => {
    const { db, chatgpt } = setup();
    const gh = `ghp_${'A1b2'.repeat(9)}`;
    expect(saveMemory(db, chatgpt, { title: 'ok', content_md: 'ok', model: gh }).status).toBe('rejected');
    expect(saveMemory(db, chatgpt, { title: 'ok', content_md: 'ok', tags: [gh] }).status).toBe('rejected');
    const bad = saveMemory(db, chatgpt, { title: 'ok', content_md: 'ok', related_record_ids: [gh] });
    expect(JSON.stringify(bad)).not.toContain(gh);
    // A token straddling the 200-character audit cut must not leave a recognisable stub behind.
    await appSearch(db, chatgpt, `${'x'.repeat(161)} ${gh}`, ADMIN);
    const logged = JSON.stringify(db.prepare('SELECT detail FROM audit_log').all());
    expect(logged).not.toContain(gh.slice(0, 20));
  });

  it('validates related ids, lengths and project, and rate-limits per connection', () => {
    const { db, chatgpt } = setup();
    const bad = saveMemory(db, chatgpt, { title: '', content_md: 'x', related_record_ids: ['rec_nope', 'DROP TABLE'] });
    expect(bad.status).toBe('rejected');
    expect((bad as { errors: string[] }).errors).toHaveLength(3);
    expect(saveMemory(db, chatgpt, { title: 't', content_md: 'x', project: 'p'.repeat(81) }).status).toBe('rejected');

    const now = Date.now();
    for (let i = 0; i < MEMORY_LIMITS.perHour; i++) expect(saveMemory(db, chatgpt, { title: `n${i}`, content_md: `body ${i}` }, now).status).toBe('saved');
    const limited = saveMemory(db, chatgpt, { title: 'one more', content_md: 'over the limit' }, now);
    expect(limited.status).toBe('rejected');
    expect((limited as { errors: string[] }).errors[0]).toMatch(/limit/);
  });
});

describe('appSearch and appFetch', () => {
  it('parses filters out of the query', () => {
    expect(parseAppQuery('banner project:"Big Lantern" type:Summary -retro')).toEqual({
      text: 'banner -retro',
      filters: { project: 'Big Lantern', type: 'summary', tag: undefined, source: undefined, kind: undefined },
    });
    expect(parseAppQuery('kind:bogus x').filters.kind).toBeUndefined();
  });

  it('matches all words, falls back to any word, and hides rejected and Gmail records', async () => {
    const { db, chatgpt } = setup();
    const all = await appSearch(db, chatgpt, 'banner friday', ADMIN);
    expect(all).toMatchObject({ total: 1, matched: 'all' });
    expect(all.results[0]).toMatchObject({ title: 'Lantern launch plan', project: 'Lantern', url: `${ADMIN}/library?r=${all.results[0]!.id}` });
    expect(all.results[0]!.snippet).not.toMatch(/[\u0002\u0003]/);

    const any = await appSearch(db, chatgpt, 'banner zeppelin', ADMIN);
    expect(any).toMatchObject({ total: 1, matched: 'any' });
    expect(await appSearch(db, chatgpt, 'zeppelin', ADMIN)).toMatchObject({ total: 0, matched: 'none' });
    expect((await appSearch(db, chatgpt, 'banner project:Other', ADMIN)).total).toBe(0);

    const saved = saveMemory(db, chatgpt, { title: 'Banner colour', content_md: 'The banner is orange.' }) as { record_id: string };
    expect((await appSearch(db, chatgpt, 'banner', ADMIN)).total).toBe(2);
    setReviewState(db, saved.record_id, 'rejected');
    expect((await appSearch(db, chatgpt, 'banner', ADMIN)).total).toBe(1);

    ingestSourceItem(db, { source: 'gmail', sourceRef: 'm1', type: 'email', title: 'Banner email', bodyMd: 'banner banner' });
    expect((await appSearch(db, chatgpt, 'banner', ADMIN)).results.map((r) => r.source)).toEqual(['files']);
    const audit = db.prepare("SELECT detail FROM audit_log WHERE action = 'memory.search' ORDER BY id DESC LIMIT 1").get() as { detail: string };
    expect(JSON.parse(audit.detail)).toMatchObject({ query: 'banner', results: 1 });
  });

  it('returns the full record with provenance and links in both directions', () => {
    const { db, chatgpt, doc } = setup();
    const m = saveMemory(db, chatgpt, { title: 'Launch day', content_md: 'Launch moved to Friday.', related_record_ids: [doc], tags: ['launch'] }) as { record_id: string };
    const mem = appFetch(db, chatgpt, m.record_id, ADMIN)!;
    expect(mem).toMatchObject({ id: m.record_id, title: 'Launch day', text: 'Launch moved to Friday.', url: `${ADMIN}/library?r=${m.record_id}` });
    expect(mem.metadata).toMatchObject({ written_by: 'ChatGPT', review_state: 'unreviewed', tags: ['launch'], links: [{ rel: 'relates_to', id: doc, title: 'Lantern launch plan' }] });
    const src = appFetch(db, chatgpt, doc, ADMIN)!;
    expect(src.metadata).toMatchObject({ written_by: 'source', project: 'Lantern', links: [{ rel: 'related_from', id: m.record_id }] });

    expect(appFetch(db, chatgpt, 'rec_nope', ADMIN)).toBeUndefined();
    const gmail = ingestSourceItem(db, { source: 'gmail', sourceRef: 'm1', type: 'email', title: 'Secret email', bodyMd: 'hi' }).recordId;
    expect(appFetch(db, chatgpt, gmail, ADMIN)).toBeUndefined();
  });
});
