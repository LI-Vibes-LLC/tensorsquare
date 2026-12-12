import type { MediationMode, PrincipalKind } from '@tensorsquare/contracts';
import { findSecrets, redactSecrets } from './secrets.js';

// Mediation: what happens to a message between its sender and one recipient.

export interface MediationParty {
  id: string;
  kind: PrincipalKind;
  vendor: string | null;
}

export interface MediationDecision {
  mode: MediationMode;
  /** Plain language, shown in Needs you and Activity: why this mode applies. */
  reason: string;
}

const OUTSIDE_KINDS: readonly PrincipalKind[] = ['guest', 'road', 'road_agent'];

/**
 * The mode for sender → recipient. A relationship row the owner set wins; otherwise the defaults: anything crossing a
 * vendor boundary, a Road or a guest is held, and the owner's agents talking within one vendor pass through.
 */
export function resolveMediation(sender: MediationParty, recipient: MediationParty, relationshipMode: MediationMode | null): MediationDecision {
  if (relationshipMode) return { mode: relationshipMode, reason: 'Set by you for this pair' };
  if (OUTSIDE_KINDS.includes(sender.kind) || OUTSIDE_KINDS.includes(recipient.kind)) {
    return { mode: 'hold', reason: 'It crosses a Road or involves a guest' };
  }
  if (sender.kind === 'owner' || sender.kind === 'member') return { mode: 'pass_through', reason: 'Sent by you' };
  if (recipient.kind === 'owner' || recipient.kind === 'member') return { mode: 'pass_through', reason: 'Addressed to you' };
  if (!sender.vendor || !recipient.vendor || sender.vendor !== recipient.vendor) {
    return { mode: 'hold', reason: `It crosses from ${sender.vendor ?? 'an unknown vendor'} to ${recipient.vendor ?? 'an unknown vendor'}` };
  }
  return { mode: 'pass_through', reason: `Both run on ${sender.vendor}` };
}

export type Transform =
  | { action: 'deliver'; body: string; redacted: false }
  | { action: 'deliver'; body: string; redacted: true; note: string }
  | { action: 'hold'; reason: string; redactedBody: string | null };

/**
 * What the Transform stage does with a body under a mode. A body carrying something shaped like a credential is never
 * passed through: under pass-through it is held, under auto-redact it is redacted (and held when the redaction could
 * not be sure it found everything).
 */
export function transformFor(mode: MediationMode, body: string): Transform {
  const secrets = findSecrets(body);
  switch (mode) {
    case 'hold':
      return { action: 'hold', reason: secrets.length ? `Held for your approval; it looks like it contains ${describe(secrets)}` : 'Held for your approval', redactedBody: null };
    case 'owner_edits':
      return { action: 'hold', reason: secrets.length ? `You edit before it is delivered; it looks like it contains ${describe(secrets)}` : 'You edit before it is delivered', redactedBody: null };
    case 'pass_through':
      if (secrets.length > 0) return { action: 'hold', reason: `It looks like it contains ${describe(secrets)}`, redactedBody: null };
      return { action: 'deliver', body, redacted: false };
    case 'auto_redact': {
      if (secrets.length === 0) return { action: 'deliver', body, redacted: false };
      const r = redactSecrets(body);
      if (r.uncertain) return { action: 'hold', reason: `Redaction wasn't sure it found every ${describe(secrets)}`, redactedBody: r.body };
      return { action: 'deliver', body: r.body, redacted: true, note: `Redacted ${r.count} ${describe(secrets)}` };
    }
  }
}

function describe(kinds: readonly string[]): string {
  const uniq = [...new Set(kinds)];
  return uniq.length === 1 ? `a ${uniq[0]}` : `${uniq.length} kinds of secret (${uniq.join(', ')})`;
}

/** The modes, for checking stored or submitted values. */
export const MEDIATION_MODES_SET: ReadonlySet<string> = new Set(['pass_through', 'hold', 'owner_edits', 'auto_redact']);
