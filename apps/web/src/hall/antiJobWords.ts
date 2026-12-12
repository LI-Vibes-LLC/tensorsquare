import { vendorName } from '../words';

// TensorHall's anti-jobs (H2): their shape as the Hall's API answers it, and what each enforceable form means in words.
// Shared by the Hall's Settings and the Square's Schedules screen.

export type Enforce = { kind: 'action'; action: string } | { kind: 'tag'; tag: string } | { kind: 'recipient'; target: string };
export interface AntiJob {
  id: string;
  agent_id: string | null;
  agent_name: string | null;
  words: string;
  enforce: Enforce | null;
  rules: { agent_id: string; agent_name: string; present: boolean }[];
  created_ms: number;
}
export interface AntiJobs {
  anti_jobs: AntiJob[];
  /** The next page's cursor (QC-h2-19), or null. */
  next?: string | null;
  limits: { words: number };
}

/** The actions an anti-job can deny outright, in the Square's words (packages/policy actions.ts). */
export const ACTION_CHOICES: [string, string][] = [
  ['message.share_outside', 'Share anything outside this Square'],
  ['message.forward', 'Quote or forward a message'],
  ['message.remember', 'Save to TensorBank'],
  ['connection.send', 'Send or share through a connection'],
  ['connection.write', 'Write through a connection'],
  ['connection.read', 'Read through a connection'],
  ['model.call', 'Call a model endpoint'],
  ['work.create', 'Create work items'],
  ['message.ask', 'Ask anyone anything'],
];
export const TAG_CHOICES: [string, string][] = [
  ['external', 'Anything that leaves this Square'],
  ['share', 'Anything that shares content'],
  ['bank', 'Anything in TensorBank'],
  ['deliver', 'Delivering any message'],
];
export const KIND_CHOICES: [string, string][] = [
  ['kind:guest', 'Guests you invited'],
  ['kind:road_agent', 'Agents on other Squares'],
];

const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

export function enforceWords(e: Enforce | null, names: Map<string, string>): string {
  if (!e) return 'Advice only: nothing stops it. It’s shown wherever a schedule for this agent is made.';
  if (e.kind === 'action') return `Enforced: it may not ${lower(ACTION_CHOICES.find(([a]) => a === e.action)?.[1] ?? e.action)}.`;
  if (e.kind === 'tag') return `Enforced: it may not do ${lower(TAG_CHOICES.find(([t]) => t === e.tag)?.[1] ?? e.tag)}.`;
  const kind = KIND_CHOICES.find(([k]) => k === e.target)?.[1];
  const who = kind ? lower(kind) : e.target.startsWith('vendor:') ? `${vendorName(e.target.slice(7))} agents` : (names.get(e.target) ?? 'that recipient');
  return `Enforced: it may do nothing towards ${who}.`;
}
