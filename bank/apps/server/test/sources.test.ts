import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ingestBatch } from '../src/ingest.js';
import { saveMemory } from '../src/memory.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { getRecord, getTags } from '../src/records.js';
import { claimRun, projectMatches, saveSourceRule, SourceRuleError } from '../src/sources.js';
import { makeDeps } from './helpers.js';

const item = (ref: string, project: string | null, body = 'A session about the work in some detail.') =>
  JSON.stringify({ source: 'codex', source_ref: ref, type: 'conversation', title: `Session ${ref}`, body_md: body, project });

describe('source rules', () => {
  it('collectors: off, paused, project patterns and minimum size decide what is stored', () => {
    const d = makeDeps();
    d.config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-src-'));
    const { db, config } = d;
    saveSourceRule(db, 'codex', { include: ['Orbit*', '(none)'], exclude: ['Orbit scratch'], min_chars: 20 });
    const out = ingestBatch(db, config, [item('a', 'Orbit app'), item('b', 'Orbit scratch'), item('c', 'Blender'), item('d', null), item('e', 'Orbit app', 'tiny')].join('\n'), 'codex');
    expect(out.map((r) => r.status)).toEqual(['created', 'skipped', 'skipped', 'created', 'skipped']);
    saveSourceRule(db, 'codex', { mode: 'paused' });
    expect(ingestBatch(db, config, item('f', 'Orbit app'), 'codex')[0]!.status).toBe('deferred');
    saveSourceRule(db, 'codex', { mode: 'off' });
    expect(ingestBatch(db, config, item('g', 'Orbit app'), 'codex')[0]!.status).toBe('skipped');
  });

  it('new records get their source defaults: project, tags, privacy and review state', () => {
    const d = makeDeps();
    d.config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-src-'));
    const { db, config } = d;
    saveSourceRule(db, 'codex', { default_project: 'Inbox', tags: ['agent-work'], privacy: 'owner-only', review: 'confirmed' });
    const id = ingestBatch(db, config, item('a', null), 'codex')[0]!.record_id!;
    expect(getRecord(db, id)).toMatchObject({ project: 'Inbox', review_state: 'confirmed' });
    expect(getTags(db, id).map((t) => t.tag).sort()).toEqual(['agent-work', 'owner-only']);
    const kept = ingestBatch(db, config, item('b', 'Orbit'), 'codex')[0]!.record_id!;
    expect(getRecord(db, kept)!.project).toBe('Orbit'); // its own project wins
  });

  it('saves by an app whose source is off are refused', () => {
    const { db } = makeDeps();
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    saveSourceRule(db, 'chatgpt', { mode: 'off' });
    expect(saveMemory(db, getPrincipal(db, chat.id)!, { title: 'Note', content_md: 'Something to keep.' })).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/turned off/)] });
  });

  it('schedules: a source runs once its interval has passed, never while paused', () => {
    const { db } = makeDeps();
    const t = Date.parse('2026-10-24T12:00:00Z');
    expect(claimRun(db, 'codex', t)).toBe(true);
    expect(claimRun(db, 'codex', t + 5 * 60_000)).toBe(false); // default every 15 minutes
    expect(claimRun(db, 'codex', t + 15 * 60_000)).toBe(true);
    saveSourceRule(db, 'codex', { interval_minutes: 60 });
    expect(claimRun(db, 'codex', t + 45 * 60_000)).toBe(false);
    expect(claimRun(db, 'codex', t + 76 * 60_000)).toBe(true);
    saveSourceRule(db, 'codex', { mode: 'paused' });
    expect(claimRun(db, 'codex', t + 600 * 60_000)).toBe(false);
    expect(() => saveSourceRule(db, 'codex', { interval_minutes: 1 })).toThrow(SourceRuleError);
    expect(() => saveSourceRule(db, 'upload', { interval_minutes: 30 })).toThrow(/schedule/);
  });

  it('project patterns: case-insensitive wildcards, and (none) for no project', () => {
    expect(projectMatches('orbit*', 'Orbit App')).toBe(true);
    expect(projectMatches('Or?it', 'Orbit')).toBe(true);
    expect(projectMatches('Orbit', 'Orbital')).toBe(false);
    expect(projectMatches('(none)', null)).toBe(true);
    expect(projectMatches('a.b', 'axb')).toBe(false);
  });
});
