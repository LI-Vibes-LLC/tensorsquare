import { describe, expect, it } from 'vitest';
import { redactSecrets } from '../src/secrets.js';

describe('QC round 100', () => {
  it('a quoted secret goes whole: backslashes, the other quote, long literals, JSON-escaped', () => {
    const cases: [string, string][] = [
      [String.raw`DB_PASSWORD='pa\ss'`, 'pa'],
      [`DB_PASSWORD="don'tforget"`, 'forget'],
      [`DB_PASSWORD='it"s here'`, 's here'],
      [`password: "${'x'.repeat(300)}y"`, 'xy'],
      [String.raw`{\"password\":\"don't\\forget\"}`, 'forget'],
    ];
    for (const [s, leak] of cases) {
      const out = redactSecrets(s).text;
      expect(out, s).toContain('[REDACTED:');
      expect(out, s).not.toContain(leak);
    }
  });
});