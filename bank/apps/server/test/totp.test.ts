import { describe, expect, it } from 'vitest';
import { base32Decode, base32Encode, hotp, verifyTotp } from '../src/auth/totp.js';

describe('totp', () => {
  // RFC 6238 Appendix B, SHA-1 seed "12345678901234567890".
  const seed = Buffer.from('12345678901234567890', 'ascii');
  const secret = base32Encode(seed);

  it('round-trips base32', () => {
    expect(base32Decode(secret).equals(seed)).toBe(true);
    expect(secret).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  });

  it('matches the RFC 6238 test vectors (8 digits)', () => {
    expect(hotp(seed, Math.floor(59 / 30), 8)).toBe('94287082');
    expect(hotp(seed, Math.floor(1111111109 / 30), 8)).toBe('07081804');
    expect(hotp(seed, Math.floor(2000000000 / 30), 8)).toBe('69279037');
  });

  it('accepts ±1 step of drift and rejects replays', () => {
    const now = 1_700_000_000_000;
    const step = Math.floor(now / 30_000);
    const code = hotp(seed, step);
    expect(verifyTotp(secret, code, 0, now)).toBe(step);
    expect(verifyTotp(secret, hotp(seed, step - 1), 0, now)).toBe(step - 1);
    expect(verifyTotp(secret, hotp(seed, step - 2), 0, now)).toBeNull();
    expect(verifyTotp(secret, code, step, now)).toBeNull();
    expect(verifyTotp(secret, 'abcdef', 0, now)).toBeNull();
  });
});
