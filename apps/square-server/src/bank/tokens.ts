import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureDurable, refuseKeyCreation, writeDurableOnce } from '@tensorsquare/history';

// The key the Square shares with its Bank (TensorBank in Square mode, bank/apps/server/src/square/mode.ts): one file in
// the Square's secrets, read by the Bank as TB_SQUARE_KEY_FILE. From it come the owner token (the Square's proxy sends it
// for the signed-in owner) and the agent tokens (minted per call for one agent, for a few minutes). The derivation must
// match the Bank's; test/bank.test.ts checks it against the fork's own code.

const OWNER_LABEL = 'tensorsquare bank owner v1';
const AGENT_LABEL = 'tensorsquare bank agent v1';
// The Bank's calls to the Square (B16, the vault token source): what the Bank signs, the Square checks.
const CALLBACK_LABEL = 'tensorsquare bank callback v1';
/** The longest a Bank callback token may live: one call, minted just before it. */
export const CALLBACK_TOKEN_MAX_SEC = 60;
export const BANK_KEY_FILE = 'bank.key';
/** How long an agent token lives: long enough for one tool call (the Bank refuses more than 300 s). */
export const AGENT_TOKEN_SEC = 120;
/** What an agent may do in the Bank; its Bank policy (Memory access) then says what it may read and where it saves. */
export const AGENT_SCOPES = ['memory:read', 'memory:write'] as const;
/** An assistant's (assistants and bots, S6): its memory as one of the owner's apps reads it, and TensorBank's AI work. */
export const ASSISTANT_SCOPES = [...AGENT_SCOPES, 'work:read', 'work:write'] as const;

export interface BankKeys {
  ownerToken: string;
  /** Scopes default to a bot's; the Bank grants no more than the principal's kind allows whatever the token says. */
  agentToken: (principalId: string, nowSec: number, scopes?: readonly string[]) => string;
  /**
   * A call from the Bank (B16): `tsbk_<claims>.<mac>`, the claims {u: purpose, n: nonce, exp} signed with the callback
   * key. Its purpose and nonce, if signed with this key and live (at most CALLBACK_TOKEN_MAX_SEC ahead); else null.
   */
  verifyCallback: (token: string, nowSec: number) => { purpose: string; nonce: string } | null;
}

export function bankKeys(key: Buffer): BankKeys {
  if (key.length < 32) throw new Error('The Bank key must be at least 32 bytes');
  const ownerToken = `tssvc_${createHmac('sha256', key).update(OWNER_LABEL).digest('base64url')}`;
  const agentKey = createHmac('sha256', key).update(AGENT_LABEL).digest();
  const callbackKey = createHmac('sha256', key).update(CALLBACK_LABEL).digest();
  return {
    ownerToken,
    agentToken: (principalId, nowSec, scopes = AGENT_SCOPES) => {
      const payload = Buffer.from(JSON.stringify({ p: principalId, s: scopes, exp: nowSec + AGENT_TOKEN_SEC })).toString('base64url');
      return `tssq_${payload}.${createHmac('sha256', agentKey).update(payload).digest('base64url')}`;
    },
    verifyCallback: (token, nowSec) => {
      const m = /^tsbk_([A-Za-z0-9_-]{1,512})\.([A-Za-z0-9_-]{43})$/.exec(token);
      if (!m) return null;
      const want = createHmac('sha256', callbackKey).update(m[1]!).digest();
      const got = Buffer.from(m[2]!, 'base64url');
      if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
      let c: { u?: unknown; n?: unknown; exp?: unknown };
      try {
        c = JSON.parse(Buffer.from(m[1]!, 'base64url').toString('utf8')) as typeof c;
      } catch {
        return null;
      }
      if (typeof c.u !== 'string' || typeof c.n !== 'string' || c.n.length > 64 || typeof c.exp !== 'number') return null;
      if (c.exp < nowSec || c.exp > nowSec + CALLBACK_TOKEN_MAX_SEC) return null;
      return { purpose: c.u, nonce: c.n };
    },
  };
}

/**
 * The Bank key. Under systemd a credential (bank-key, QC64-1: from a root-only file, as the Bank's own unit gets it), and
 * then it must be there. Otherwise (development, tests) the instance's secrets/bank.key, written once (0600) on first use.
 */
export function loadBankKey(secretsDir: string, env: NodeJS.ProcessEnv = process.env): Buffer {
  if (env.CREDENTIALS_DIRECTORY) {
    const f = path.join(env.CREDENTIALS_DIRECTORY, 'bank-key');
    if (!fs.existsSync(f)) throw new Error('The Bank key credential (bank-key) is missing: run deploy/install.sh.');
    const key = Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'base64url');
    if (key.length < 32) throw new Error('The Bank key credential is not a Bank key');
    return key;
  }
  const file = path.join(secretsDir, BANK_KEY_FILE);
  if (!fs.existsSync(file)) {
    refuseKeyCreation(file, env);
    writeDurableOnce(file, `${randomBytes(32).toString('base64url')}\n`); // flushed and published once (QC21-6)
  }
  ensureDurable(file); // on disk before it is used, even one found already there (QC22-1)
  const key = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64url');
  if (key.length < 32) throw new Error(`${file} is not a Bank key`);
  return key;
}
