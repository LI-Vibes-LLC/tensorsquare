import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureDurable, refuseKeyCreation, writeDurableOnce } from '@tensorsquare/history';

// Secrets the Square has to present itself (the credential it sends to an agent's own A2A endpoint), sealed with
// AES-256-GCM under an instance key kept in the secrets directory. B6 replaces this with the credential vault
// (envelope encryption, master key from a systemd credential); the sealed format carries a version for that move.

export interface Sealer {
  seal(plain: string, context: string): string;
  open(sealed: string, context: string): string;
}

/** `dependents`: what is already sealed under the key, if anything; a missing key is then refused, never replaced (QC21-6). */
export function loadSealer(secretsDir: string, dependents: string | null = null): Sealer {
  const file = path.join(secretsDir, 'seal.key');
  if (!fs.existsSync(file)) {
    if (dependents) throw new Error(`The seal key (seal.key) is missing, and ${dependents} sealed under it.`);
    refuseKeyCreation(file);
    writeDurableOnce(file, randomBytes(32).toString('base64')); // flushed and published once (QC21-6)
  }
  ensureDurable(file); // on disk before it is used, even one found already there (QC22-1)
  return sealerFromKey(Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64'));
}

export function sealerFromKey(key: Buffer): Sealer {
  if (key.length !== 32) throw new Error('seal key must be 32 bytes');
  return {
    seal(plain, context) {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, iv);
      c.setAAD(Buffer.from(context));
      const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
      return `v1.${iv.toString('base64url')}.${ct.toString('base64url')}.${c.getAuthTag().toString('base64url')}`;
    },
    open(sealed, context) {
      const [v, iv, ct, tag] = sealed.split('.');
      if (v !== 'v1' || !iv || !ct || !tag) throw new Error('unknown sealed format');
      const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
      d.setAAD(Buffer.from(context));
      d.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
    },
  };
}
