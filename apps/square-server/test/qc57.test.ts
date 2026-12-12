import express from 'express';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { findSecrets } from '@tensorsquare/policy';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setSetting } from '../src/db.js';
import { createSetupLink } from '../src/ops/setup.js';
import { presenceSettings } from '../src/presence/presence.js';
import { answerRoom, answersInFlight, ANSWERS, inAnswer, mcpAnswerBytes, reserveAnswer } from '../src/uploads.js';
import { harness, type Harness } from './helpers.js';

// QC57: the first of the extra rounds (B14–B17 end to end, and the QC56 re-checks).

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

describe('QC57', () => {
  it('QC57-1: an answer whose response has ended takes no room, so none is left taken', async () => {
    const app = express();
    let ok: boolean | null = null;
    app.get('/x', (_req, res) => {
      const room = answerRoom(res);
      res.destroy();
      setTimeout(() => {
        ok = inAnswer(room, () => reserveAnswer(1000));
      }, 50);
    });
    const s: http.Server = app.listen(0, '127.0.0.1');
    await new Promise((r) => s.once('listening', r));
    const before = answersInFlight();
    await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/x`).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 150));
    expect(ok).toBe(false);
    expect(answersInFlight()).toBe(before);
    await new Promise((r) => s.close(r));
  });

  it('QC57-2: an MCP answer is sized with its escaped text copy', () => {
    const quotes = { text: '"'.repeat(10_000) };
    expect(mcpAnswerBytes(quotes)).toBeGreaterThan(Buffer.byteLength(JSON.stringify(quotes)) * 3);
  });

  it('QC57-3: GetTask with no room to answer leaves the answer unread', async () => {
    const builder = await h.addAgent({ name: 'Builder', vendor: 'openai' });
    const friend = await h.addAgent({ name: 'Friend', vendor: 'openai' });
    await h.api('PUT', '/api/v1/mediation', { from_id: builder.id, to_id: friend.id, mode: 'pass_through' });
    const f = await h.mcp(friend.key);
    const id = ((await h.tool(f, 'square_ask', { to: ['Builder'], text: 'Deploy?' })).requests as { id: string }[])[0]!.id;
    const b = await h.mcp(builder.key);
    await h.tool(b, 'square_inbox');
    await h.tool(b, 'square_reply', { request_id: id, text: 'Deployed.' });
    const keep = { ...ANSWERS };
    try {
      ANSWERS.total = 100;
      const t = await h.a2a(friend.key, builder.id, 'GetTask', { id });
      expect(JSON.stringify(t.body)).not.toContain('Deployed.');
    } finally {
      Object.assign(ANSWERS, keep);
    }
    const items = (await h.tool(f, 'square_inbox')).items as { text: string }[];
    expect(items.map((i) => i.text)).toEqual(['Deployed.']);
  });

  it('QC57-4: a credential split between a conversation’s title and its text is redacted in both', async () => {
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const r = await h.api('POST', '/api/v1/threads', { to: [fable.id], title: 'DB_PASSWORD =', text: '"k8Jq2vLm9Xr4Tz7Wq1"' });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    const stored = JSON.stringify([h.sq.db.prepare('SELECT title FROM threads').all(), h.sq.db.prepare('SELECT body FROM message_versions').all()]);
    expect(stored).not.toContain('k8Jq2vLm9Xr4Tz7Wq1');
  });

  it('QC57-5: setup links are recognised as credentials, new and old', () => {
    // (A new link's form, tssu_, is checked where one is made: b10-ops.test.ts.)
    expect(findSecrets(`join me: https://tom.example.com/setup#tssu_${'A1b2C3d4E5'.repeat(4)}abc`).length).toBeGreaterThan(0);
    expect(typeof createSetupLink).toBe('function');
    expect(findSecrets(`old one: https://tom.example.com/setup#${'A1b2C3d4E5'.repeat(4)}`).length).toBeGreaterThan(0);
  });

  it('QC57-6: removing a Looking-for tag never rechecks the text that stays', async () => {
    const set = await h.api('PUT', '/api/v1/presence', { mode: 'discoverable', profile: { looking_for: { value: { tags: ['agents', 'design'], text: 'Collaborators' }, chip: 'public' } } });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const stored = presenceSettings(h.sq);
    (stored.profile.looking_for.value as { text: string }).text = 'Cookie: session=4f9d8a7b6c5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c';
    setSetting(h.sq.db, 'presence', JSON.stringify(stored));
    const fewer = JSON.parse(JSON.stringify(stored)) as typeof stored;
    (fewer.profile.looking_for.value as { tags: string[] }).tags = ['agents'];
    const r = await h.api('PUT', '/api/v1/presence', { ...fewer, mode: 'stealth' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });
});
