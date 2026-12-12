import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findSecrets, redactSecrets } from '../src/secrets.js';

// B17: the Square's credential detector runs the Bank fork's full detector after its own patterns. src/detector is an
// exact copy of the fork's files: when TensorBank's change (a subtree pull), this fails until they are copied again
// (dev/vendor-detector.sh).

const BANK = path.resolve(import.meta.dirname, '../../../bank/apps/server/src');
const OURS = path.resolve(import.meta.dirname, '../src/detector');

describe('B17: the full credential detector', () => {
  for (const f of ['secrets.ts', 'secretscan.ts', 'html-entities.ts', 'textmemo.ts']) {
    it(`detector/${f} is the Bank fork's, unchanged`, () => {
      expect(fs.readFileSync(path.join(OURS, f), 'utf8')).toBe(fs.readFileSync(path.join(BANK, f), 'utf8'));
    });
  }

  it('finds what the high-precision patterns miss, and holds it (uncertain)', () => {
    for (const text of ['connect with postgres://admin:Sup3rS3cretPassw0rd@db.example.com/app', 'Cookie: session=4f9d8a7b6c5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c']) {
      expect(findSecrets(text).length, text).toBeGreaterThan(0);
      const r = redactSecrets(text);
      expect(r.count, text).toBeGreaterThan(0);
      expect(r.uncertain, text).toBe(true);
    }
  });

  it('keeps the Square’s own markers for what its patterns find, sure of them', () => {
    const r = redactSecrets('use ghp_0123456789abcdefghijklmnopqrstuvwxyz to push');
    expect(r.body).toBe('use [REDACTED: GitHub token] to push');
    expect(r.uncertain).toBe(false);
  });

  it('leaves ordinary text alone', () => {
    for (const text of ['The token: string field is typed.', 'password = await ask()', 'See https://example.com/docs?page=2']) {
      expect(findSecrets(text), text).toEqual([]);
      expect(redactSecrets(text).body).toBe(text);
    }
  });
});

describe('QC54-2', () => {
  it('a credential split by markup is redacted whole, not just up to the narrower match', () => {
    const tail = 'b'.repeat(20);
    const r = redactSecrets(`key sk-${'a'.repeat(20)}**${tail}** done`);
    expect(r.body).not.toContain(tail);
    expect(r.count).toBeGreaterThan(0);
  });

  it('a TensorSquare credential gets its own marker, not an unnamed one', () => {
    expect(redactSecrets(`tsak_${'A1b2C3d4E5'.repeat(3)}`).body).toBe('[REDACTED: TensorSquare credential]');
  });
});

describe('QC56-5', () => {
  it('the Bank’s callback tokens are found and redacted', () => {
    const t = `tsbk_${Buffer.from(JSON.stringify({ u: 'google-token', n: 'abc', exp: 1 })).toString('base64url')}.${'A'.repeat(43)}`;
    expect(findSecrets(`here ${t}`).length).toBeGreaterThan(0);
    expect(redactSecrets(`here ${t}`).body).toBe('here [REDACTED: TensorSquare credential]');
  });
});

describe('B3 design-2', () => {
  it('a website form intake key is a TensorSquare credential, for the Square and for the fork’s own detector', async () => {
    const key = `tsi_${'A1b2C3d4E5'.repeat(4)}`;
    expect(findSecrets(`here ${key}`).length).toBeGreaterThan(0);
    expect(redactSecrets(`here ${key}`).body).toBe('here [REDACTED: TensorSquare credential]');
    // The Bank fork's detector (vendored here unchanged): what memory saves, notes, revisions and captures check.
    const bank = await import('../src/detector/secrets.js');
    expect(bank.findSecrets(`note: ${key}`).length).toBeGreaterThan(0);
  });
});
