import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_POLICY, policyFilter, previewPolicy, type AgentPolicy } from '../src/agents.js';
import { consentPage } from '../src/auth/pages.js';
import { proposeMetadata } from '../src/context.js';
import { renameProject } from '../src/projects.js';
import { appFetch, appSearch, readable, saveMemory, updateMemory } from '../src/memory.js';
import { attachableKinds, createPrincipal, getPrincipal, grantableScopes, setPrincipalPolicy } from '../src/principals.js';
import { addEdge, insertRecord, getRecord, ownerEditRecord, setReviewState } from '../src/records.js';
import { makeDeps } from './helpers.js';

const ADMIN = 'http://127.0.0.1:7411';

function setup() {
  const { db } = makeDeps();
  const scout = createPrincipal(db, { kind: 'agent', name: 'Scout', team: 'research' });
  const writer = createPrincipal(db, { kind: 'agent', name: 'Writer', team: 'research' });
  const outsider = createPrincipal(db, { kind: 'agent', name: 'Herald', team: 'outreach' });
  const note = (title: string, project: string | null, tags: string[] = []) =>
    insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: `${title} body about launches`, originKind: 'owner', project, tags });
  const owner = note('Owner strategy', 'Strategy', ['plan']);
  const pub = note('Public launch notes', 'Public', ['public']);
  const secret = note('Payroll', 'Finance', ['private']);
  const teamWrite = saveMemory(db, writer, { title: 'Competitor launches', content_md: 'Competitor X launches in May.' }) as { record_id: string };
  return { db, scout, writer, outsider, owner, pub, secret, teamWrite: teamWrite.record_id };
}

const setPolicy = (db: ReturnType<typeof makeDeps>['db'], id: string, team: string | null, policy: AgentPolicy) => setPrincipalPolicy(db, id, team, JSON.stringify(policy));

describe('agent policy', () => {
  it("by default reads only its own team's writes", async () => {
    const { db, scout, outsider, owner, teamWrite } = setup();
    expect(readable(db, scout, teamWrite)).toBe(true);
    expect(readable(db, scout, owner)).toBe(false);
    expect(readable(db, outsider, teamWrite)).toBe(false);
    const found = await appSearch(db, scout, 'launches', ADMIN);
    expect(found.results.map((r) => r.id)).toEqual([teamWrite]);
    expect(appFetch(db, scout, owner, ADMIN)).toBeUndefined();
  });

  it('extends reading with allow rules; deny wins', async () => {
    const { db, scout, pub, secret, owner, writer, teamWrite } = setup();
    setPolicy(db, scout.id, 'research', {
      ...DEFAULT_AGENT_POLICY,
      read: { team: true, allow: [{ field: 'project', value: 'Public' }, { field: 'tag', value: 'private' }], deny: [{ field: 'project', value: 'Finance' }] },
    });
    const p = getPrincipal(db, scout.id)!;
    expect(readable(db, p, pub)).toBe(true);
    expect(readable(db, p, secret)).toBe(false); // allowed by tag, denied by project
    expect(readable(db, p, owner)).toBe(false);
    expect((await appSearch(db, p, 'launches', ADMIN)).results.map((r) => r.id).sort()).toHaveLength(2);
    const preview = previewPolicy(db, JSON.parse(p.policy!) as AgentPolicy, p);
    expect(preview.readable).toBe(2);
    expect(preview.total).toBe(4);
    // Previewing a move to a new, empty team still counts the bot's own writes.
    expect(previewPolicy(db, DEFAULT_AGENT_POLICY, { id: writer.id, team: 'brand-new-team' }).sample.map((s) => s.id)).toContain(teamWrite);
    // The preview counts what the bot can actually fetch: archived records too.
    db.prepare("UPDATE records SET lifecycle_state = 'archived' WHERE id = ?").run(pub);
    expect(readable(db, p, pub)).toBe(true);
    expect(previewPolicy(db, JSON.parse(p.policy!) as AgentPolicy, p).readable).toBe(2);
  });

  it('a project deny rule does not hide allowed records that have no project', () => {
    const { db, scout } = setup();
    const loose = insertRecord(db, { kind: 'source', type: 'note', title: 'Loose public note', source: 'manual', bodyMd: 'x', originKind: 'owner', tags: ['public'] });
    setPolicy(db, scout.id, 'research', { ...DEFAULT_AGENT_POLICY, read: { team: true, allow: [{ field: 'tag', value: 'public' }], deny: [{ field: 'project', value: 'Finance' }] } });
    expect(readable(db, getPrincipal(db, scout.id)!, loose)).toBe(true);
  });

  it('hides links to unreadable records and refuses linking them', () => {
    const { db, scout, owner, teamWrite, writer } = setup();
    addEdge(db, teamWrite, owner, 'relates_to', { origin: 'system' });
    expect(appFetch(db, scout, teamWrite, ADMIN)!.metadata.links).toEqual([]);
    // A record being deleted is hidden from links too, in both directions.
    const other = saveMemory(db, writer, { title: 'Second lead', content_md: 'More.' }) as { record_id: string };
    addEdge(db, teamWrite, other.record_id, 'relates_to', { origin: 'system' });
    addEdge(db, other.record_id, teamWrite, 'cites', { origin: 'system' });
    expect(appFetch(db, scout, teamWrite, ADMIN)!.metadata.links).toHaveLength(2);
    db.prepare("UPDATE records SET lifecycle_state = 'deletion_pending' WHERE id = ?").run(other.record_id);
    expect(appFetch(db, scout, teamWrite, ADMIN)!.metadata.links).toEqual([]);
    const out = saveMemory(db, scout, { title: 'Link attempt', content_md: 'x', related_record_ids: [owner] });
    expect(out.status).toBe('rejected');
  });

  it('writes go to the inbox project with a team tag, under the bot rate limit', () => {
    const { db, scout } = setup();
    const out = saveMemory(db, scout, { title: 'Found a lead', content_md: 'Lead details.', project: 'Strategy' }) as { record_id: string };
    expect(getRecord(db, out.record_id)).toMatchObject({ project: 'Agent inbox', origin_kind: 'agent', review_state: 'unreviewed', source: 'scout' });
    expect((db.prepare('SELECT tag FROM record_tags WHERE record_id = ?').all(out.record_id) as { tag: string }[]).map((t) => t.tag)).toContain('team/research');
    setPolicy(db, scout.id, 'research', { ...DEFAULT_AGENT_POLICY, write: { project: 'Scout inbox', perHour: 1 } });
    expect(saveMemory(db, getPrincipal(db, scout.id)!, { title: 'Second', content_md: 'More.' }).status).toBe('rejected');
  });

  it('a read-only bot proposes no metadata either', () => {
    const { db, scout, teamWrite } = setup();
    expect(proposeMetadata(db, scout, teamWrite, { tags: ['launch'] }).status).toBe('proposed');
    setPolicy(db, scout.id, 'research', { ...DEFAULT_AGENT_POLICY, write: { project: 'Agent inbox', perHour: 0 } });
    expect(proposeMetadata(db, getPrincipal(db, scout.id)!, teamWrite, { tags: ['launch'] })).toEqual({ status: 'rejected', errors: ['This bot can read TensorBank but not save to it.'] });
  });

  it('a bot updates only its own saves, as revisions, back to review; never over the owner', () => {
    const { db, writer, scout, teamWrite, owner } = setup();
    setReviewState(db, teamWrite, 'confirmed');
    const out = updateMemory(db, writer, { record_id: teamWrite, append_md: 'Confirmed by two sources.' });
    expect(out).toMatchObject({ status: 'updated', record_id: teamWrite, revision: 2 });
    expect(getRecord(db, teamWrite)).toMatchObject({ body_md: 'Competitor X launches in May.\n\nConfirmed by two sources.', review_state: 'unreviewed' });
    expect(updateMemory(db, writer, { record_id: teamWrite, content_md: 'Competitor X launches in May.\n\nConfirmed by two sources.' }).status).toBe('unchanged');
    // Not someone else's (scout can read it), not the owner's, not with both or neither text.
    const notMine = { status: 'rejected', errors: ['That is not a memory this connection saved and can still read.'] };
    expect(updateMemory(db, scout, { record_id: teamWrite, content_md: 'Mine now.' })).toEqual(notMine);
    expect(updateMemory(db, writer, { record_id: owner, content_md: 'Mine now.' })).toEqual(notMine);
    // An import by this connection (it has a source reference) is not a save it may update.
    const imported = insertRecord(db, { kind: 'source', type: 'note', title: 'Imported', source: 'writer', sourceRef: 'imp/1', bodyMd: 'From an import.', originKind: 'agent', originPrincipalId: writer.id });
    expect(updateMemory(db, writer, { record_id: imported, content_md: 'Changed.' })).toEqual(notMine);
    expect(updateMemory(db, writer, { record_id: teamWrite }).status).toBe('rejected');
    expect(updateMemory(db, writer, { record_id: teamWrite, content_md: 'password = "hunter2hunter2Q"' }).status).toBe('rejected');
    // After the owner's edit the owner's text stands.
    ownerEditRecord(db, teamWrite, { bodyMd: 'Owner wording.' });
    expect(updateMemory(db, writer, { record_id: teamWrite, content_md: 'Bot wording.' }).status).toBe('rejected');
    expect(getRecord(db, teamWrite)!.body_md).toBe('Owner wording.');
    // A read-only bot updates nothing.
    const mine = saveMemory(db, writer, { title: 'Log', content_md: 'Day 1.' }) as { record_id: string };
    setPolicy(db, writer.id, 'research', { ...DEFAULT_AGENT_POLICY, write: { project: 'Agent inbox', perHour: 0 } });
    expect(updateMemory(db, getPrincipal(db, writer.id)!, { record_id: mine.record_id, append_md: 'Day 2.' }).status).toBe('rejected');
  });

  it('a bot updates a memory only while it may still save to its project', () => {
    const { db, scout } = setup();
    setPolicy(db, scout.id, 'research', { ...DEFAULT_AGENT_POLICY, write: { project: 'Agent inbox', perHour: 60, projects: ['Tom Voice'] } });
    const out = saveMemory(db, getPrincipal(db, scout.id)!, { title: 'Guide', content_md: 'Guide text.', project: 'Tom Voice' }) as { record_id: string };
    expect(updateMemory(db, getPrincipal(db, scout.id)!, { record_id: out.record_id, append_md: 'More.' }).status).toBe('updated');
    setPolicy(db, scout.id, 'research', { ...DEFAULT_AGENT_POLICY, read: { team: true, allow: [{ field: 'project', value: 'Tom Voice' }], deny: [] }, write: { project: 'Agent inbox', perHour: 60 } });
    expect(updateMemory(db, getPrincipal(db, scout.id)!, { record_id: out.record_id, append_md: 'Again.' })).toEqual({ status: 'rejected', errors: ['That memory is in a project this bot may no longer save to.'] });
  });
  it("a renamed project keeps a bot's permission to save there", () => {
    const { db, scout } = setup();
    setPolicy(db, scout.id, 'research', { ...DEFAULT_AGENT_POLICY, write: { project: 'Agent inbox', perHour: 60, projects: ['Tom Voice'] } });
    insertRecord(db, { kind: 'source', type: 'note', title: 'x', source: 'manual', bodyMd: 'x', originKind: 'owner', project: 'Tom Voice' });
    renameProject(db, 'Tom Voice', 'Voice: Tom');
    const out = saveMemory(db, getPrincipal(db, scout.id)!, { title: 'Guide', content_md: 'Guide text.', project: 'Voice: Tom' }) as { record_id: string };
    expect(getRecord(db, out.record_id)!.project).toBe('Voice: Tom');
  });

  it('search pages through the results, ten at a time', async () => {
    const { db } = setup();
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    for (let i = 0; i < 21; i++) insertRecord(db, { kind: 'source', type: 'note', title: `Launch plan ${i}`, source: 'manual', bodyMd: `Plan ${i} about launches`, originKind: 'owner', project: 'Public' });
    const pages = [await appSearch(db, chat, 'launches', ADMIN), await appSearch(db, chat, 'launches', ADMIN, undefined, undefined, 2), await appSearch(db, chat, 'launches', ADMIN, undefined, undefined, 3)];
    expect(pages.map((p) => p.results.length)).toEqual([10, 10, 5]);
    expect(pages.map((p) => p.next_page)).toEqual([2, 3, null]);
    expect(new Set(pages.flatMap((p) => p.results.map((r) => r.id))).size).toBe(25);
    // Past the last page: nothing, and no further page; out-of-range page numbers are clamped.
    expect(await appSearch(db, chat, 'launches', ADMIN, undefined, undefined, 4)).toMatchObject({ results: [], next_page: null });
    expect((await appSearch(db, chat, 'launches', ADMIN, undefined, undefined, 0)).next_page).toBe(2);
  });

  it('a duplicate save reveals nothing about a record the bot can no longer read', () => {
    const { db, scout } = setup();
    const first = saveMemory(db, scout, { title: 'Lead', content_md: 'Lead details.' }) as { record_id: string };
    db.prepare("UPDATE records SET project = 'Finance' WHERE id = ?").run(first.record_id);
    setPolicy(db, scout.id, 'research', { ...DEFAULT_AGENT_POLICY, read: { team: true, allow: [], deny: [{ field: 'project', value: 'Finance' }] } });
    const again = saveMemory(db, getPrincipal(db, scout.id)!, { title: 'Lead', content_md: 'Lead details.' }) as { status: string; record_id: string };
    expect(again.status).toBe('saved');
    expect(again.record_id).not.toBe(first.record_id);
    // The hidden older copy must not mask the readable newer one.
    const third = saveMemory(db, getPrincipal(db, scout.id)!, { title: 'Lead', content_md: 'Lead details.' });
    expect(third).toEqual({ status: 'duplicate', record_id: again.record_id });
  });

  it('rules match regardless of case', () => {
    const { db, scout, secret, pub, teamWrite } = setup();
    setPolicy(db, scout.id, 'research', {
      ...DEFAULT_AGENT_POLICY,
      read: { team: true, allow: [{ field: 'project', value: 'PUBLIC' }, { field: 'tag', value: 'Private' }], deny: [{ field: 'project', value: 'finance' }] },
    });
    const p = getPrincipal(db, scout.id)!;
    expect(readable(db, p, pub)).toBe(true);
    expect(readable(db, p, secret)).toBe(false);

    // Non-ASCII letters too: a deny on 'ÉQUIPE' hides a team record filed under 'Équipe'.
    db.prepare("UPDATE records SET project = 'Équipe' WHERE id = ?").run(teamWrite);
    setPolicy(db, scout.id, 'research', { ...DEFAULT_AGENT_POLICY, read: { team: true, allow: [], deny: [{ field: 'project', value: 'ÉQUIPE' }] } });
    expect(readable(db, getPrincipal(db, scout.id)!, teamWrite)).toBe(false);
  });

  it('a bot with no team reads only its own writes; an empty policy reads nothing', () => {
    const { db } = setup();
    const loner = createPrincipal(db, { kind: 'agent', name: 'Loner' });
    const mine = saveMemory(db, loner, { title: 'Mine', content_md: 'Mine.' }) as { record_id: string };
    expect(readable(db, loner, mine.record_id)).toBe(true);
    const f = policyFilter({ ...DEFAULT_AGENT_POLICY, read: { team: false, allow: [], deny: [] } }, loner);
    expect(f.sql).toBe('0');
  });

  it('bots get memory scopes only and appear on the approval page, never as the default', () => {
    const { db, scout } = setup();
    expect(grantableScopes('agent')).toEqual(['memory:read', 'memory:write']);
    // A ChatGPT dot connects through a ChatGPT app; ChatGPT may also use a connection another app made (Codex's, say).
    expect(attachableKinds('chatgpt')).toEqual(['chatgpt', 'assistant', 'agent']);
    expect(attachableKinds('assistant')).toEqual(['assistant', 'agent']); // no other app ever becomes a ChatGPT connection
    const principals = db.prepare('SELECT * FROM principals').all() as Parameters<typeof consentPage>[0]['principals'];
    const view = { stage: 'choose' as const, requestId: 'r', clientName: 'Hermes', redirectUri: 'http://127.0.0.1:9/cb', scopes: ['memory:read'], principals };
    expect(consentPage({ ...view, stage: 'signin', clientId: 'tb_dcr_client' })).not.toContain(scout.id); // nothing before sign-in
    const forApp = consentPage({ ...view, clientId: 'tb_dcr_client' });
    expect(forApp).toContain(`value="${scout.id}">Scout (bot, team research)</option>`);
    expect(forApp).toMatch(/value="new" selected/); // bots are never the default choice
    const forChatGpt = consentPage({ ...view, clientId: 'https://chatgpt.com/oauth/client.json' });
    expect(forChatGpt).toContain(`value="${scout.id}">Scout (bot, team research)</option>`);
    expect(forChatGpt).toMatch(/value="new" selected/);
  });

  it("offers ChatGPT the owner's other app connections, labelled, but its own kind first and by default", () => {
    const { db } = setup();
    const codex = createPrincipal(db, { kind: 'assistant', name: 'ChatGPT Work / Codex' });
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT (Chat)' });
    const principals = db.prepare('SELECT * FROM principals').all() as Parameters<typeof consentPage>[0]['principals'];
    const view = { stage: 'choose' as const, requestId: 'r', clientName: 'ChatGPT', redirectUri: 'https://chatgpt.com/cb', scopes: ['memory:read'], principals };
    const forChatGpt = consentPage({ ...view, clientId: 'https://chatgpt.com/oauth/client.json' });
    expect(forChatGpt).toContain(`<option value="${chat.id}" selected>ChatGPT (Chat)</option>`);
    expect(forChatGpt).toContain(`<option value="${codex.id}">ChatGPT Work / Codex (made by another app; no memory imports)</option>`);
    expect(forChatGpt.indexOf(chat.id)).toBeLessThan(forChatGpt.indexOf(codex.id));
    // Codex is never offered a ChatGPT connection.
    const forCodex = consentPage({ ...view, clientId: 'https://chatgpt.com/oauth/codex/client.json' });
    expect(forCodex).not.toContain(chat.id);
    expect(forCodex).toContain(`<option value="${codex.id}" selected>ChatGPT Work / Codex</option>`);
  });
});
