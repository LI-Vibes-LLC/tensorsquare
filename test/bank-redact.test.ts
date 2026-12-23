// Secret removal on many made-up shapes, and ordinary text that must survive.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../src/bank/redact.ts';

const SECRETS: [string, string][] = [
  ['openai key', 'key: sk-proj-Abc123Def456Ghi789Jkl012Mno'],
  ['anthropic key', 'ANTHROPIC=sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZabcd'],
  ['aws access key', 'aws id AKIAABCDEFGHIJKLMNOP here'],
  ['aws secret', 'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY9'],
  ['github token', 'ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789'],
  ['github fine-grained', 'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyzABCDEFGHIJ'],
  ['gitlab', 'glpat-abcdefghij1234567890'],
  ['slack', 'xoxb-123456789012-abcdefghijkl'],
  ['google', 'AIzaSyA1234567890abcdefghijklmnopqrstuv'],
  ['stripe', 'sk_live_51Habcdefghijklmnop1234'],
  ['npm', 'npm_abcdefghijklmnopqrstuvwxyz0123456789'],
  ['huggingface', 'hf_abcdefghijklmnopqrstuvwxyzABCDEF'],
  ['xai', 'xai-abcdefghijklmnopqrstuvwx1234'],
  ['tailscale', 'tskey-auth-kAbCdEf1CNTRL-abcdefghijk'],
  ['webhook', 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'],
  ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'],
  ['tensorsquare token', 'connector token tsak_9f8e7d6c5b4a39281706f5e4d3c2b1a0'],
  ['private key', '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ\n-----END OPENSSH PRIVATE KEY-----'],
  ['auth header', 'curl -H "Authorization: Bearer abc.def.ghi-1234567890"'],
  ['basic auth', 'Authorization: Basic dXNlcjpwYXNzd29yZDEyMw=='],
  ['cookie header', 'Cookie: session=8f7a6b5c4d3e2f1a; theme=dark'],
  ['url password', 'DATABASE_URL=postgres://app:Sup3rS3cret@db.internal:5432/app'],
  ['quoted password', 'DB_PASSWORD="Lemon42!"'],
  ['json secret', '{"client_secret": "a1b2c3d4e5f6g7h8"}'],
  ['env token', 'API_TOKEN=Zx9yW8vU7tS6rQ5p'],
  ['prose password', 'the password is CorrectHorseBattery'],
];
const SAFE = [
  'token: string',
  'password = await ask()',
  'const apiKey = process.env.API_KEY',
  'Set PASSWORD=$DB_PASS in the shell',
  'The password is in the vault.',
  'Pro is $24 a month for 3 seats.',
  'See src/core/db.ts line 42 and https://example.com/docs?page=2',
  'cookie: chocolate chip',
  'sk-short',
  'git commit -m "secret sauce for the recipe"',
];

for (const [name, text] of SECRETS) {
  test(`removes ${name}`, () => {
    const r = redact(text);
    assert.ok(r.count >= 1, `nothing removed from: ${text}`);
    assert.match(r.text, /\[REDACTED:[\w-]+\]/);
  });
}
test('leaves ordinary text and code alone', () => {
  for (const s of SAFE) assert.deepEqual(redact(s), { text: s, count: 0 }, s);
});
test('keeps the user and host of a URL, and is stable when run twice', () => {
  const once = redact('postgres://app:Sup3rS3cret@db.internal:5432/app').text;
  assert.equal(once, 'postgres://app:[REDACTED:password]@db.internal:5432/app');
  assert.deepEqual(redact(once), { text: once, count: 0 });
});
