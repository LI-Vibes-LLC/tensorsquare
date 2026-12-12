import * as z from 'zod';
import { audit } from '../audit.js';
import { MAX_PASSWORD_LENGTH, ownerGeneration, verifyOwnerLogin } from '../auth/owner.js';
import type { DB } from '../db/db.js';
import { RecordError } from '../records.js';

// Step-up: the owner's password and a second factor asked again before a change to the account or the bank (a new
// password, new recovery codes, putting a restore in place). One check for every such action, so they refuse, audit and
// bind to the owner's credentials alike (CQ349-1).

/** The fields a step-up adds to a request body. One password limit with sign-in and creation (QC347-3). */
export const StepUpBody = z.object({ password: z.string().min(1).max(MAX_PASSWORD_LENGTH), code: z.string().trim().min(6).max(40) });

/**
 * Checks the password and code; refused (and counted toward the lockout) like a failed sign-in, with a denied audit
 * entry under `action`. Returns the owner's credential generation it verified: the change must then run inside
 * asVerified (or an owner.ts function that checks it), so a credential change meanwhile voids it.
 */
export async function verifyStepUp(db: DB, body: { password: string; code: string }, action: string, ip: string | undefined): Promise<string> {
  const out = await verifyOwnerLogin(db, body.password, body.code);
  if (!out.ok) {
    audit(db, { actor: 'owner', action, outcome: 'denied', detail: { reason: out.reason }, ip: ip ?? null });
    throw new RecordError(out.reason === 'locked' ? 'Too many attempts: locked for 15 minutes.' : 'The password or code is not right.', 'invalid');
  }
  return out.generation;
}

/** Runs an action only while the owner's credentials are those just verified (one write-locked transaction). */
export function asVerified<T>(db: DB, generation: string, run: () => T): T {
  return db
    .transaction(() => {
      if (ownerGeneration(db) !== generation) throw new RecordError('The owner sign-in changed meanwhile; sign in again.', 'invalid');
      return run();
    })
    .immediate();
}
