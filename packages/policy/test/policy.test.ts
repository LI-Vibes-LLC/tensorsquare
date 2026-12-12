import { describe, expect, it } from 'vitest';
import { allowedActions, decide, DEFAULT_AGENT_RULES, findSecrets, parseRules, redactSecrets, resolveMediation, transformFor, type Party } from '../src/index.js';

const owner: Party = { id: 'prn_owner0000000000000000000000', kind: 'owner', vendor: null };
const fable: Party = { id: 'prn_fable0000000000000000000000', kind: 'agent', vendor: 'anthropic' };
const claude: Party = { id: 'prn_claude000000000000000000000', kind: 'agent', vendor: 'anthropic' };
const grok: Party = { id: 'prn_grok00000000000000000000000', kind: 'agent', vendor: 'xai' };
const guest: Party = { id: 'prn_guest0000000000000000000000', kind: 'guest', vendor: 'openai' };

describe('grants', () => {
  it('lets the owner do anything', () => {
    expect(decide(owner, [], 'mediation.release', null).allowed).toBe(true);
  });

  it('never lets an agent approve or administer, whatever the rules say', () => {
    const rules = parseRules([{ effect: 'allow', action: '*', target: '*' }]);
    expect(decide(fable, rules, 'mediation.release', null)).toEqual({ allowed: false, reason: 'human_only' });
    expect(decide(fable, rules, 'policy.manage', null)).toEqual({ allowed: false, reason: 'human_only' });
    expect(decide(fable, rules, 'message.edit', grok)).toEqual({ allowed: false, reason: 'human_only' });
  });

  it('denies win over allows, by tag or by target', () => {
    const rules = parseRules([...DEFAULT_AGENT_RULES, { effect: 'deny', action: 'tag:deliver', target: 'vendor:xai' }]);
    expect(decide(fable, rules, 'message.ask', claude).allowed).toBe(true);
    expect(decide(fable, rules, 'message.ask', grok)).toEqual({ allowed: false, reason: 'denied' });
  });

  it('denies what no rule allows', () => {
    expect(decide(fable, DEFAULT_AGENT_RULES, 'message.share_outside', grok)).toEqual({ allowed: false, reason: 'not_granted' });
  });

  it('refuses rules it does not understand', () => {
    expect(() => parseRules([{ effect: 'allow', action: 'everything', target: '*' }])).toThrow(/unknown action/);
    expect(() => parseRules([{ effect: 'allow', action: 'tag:magic', target: '*' }])).toThrow(/unknown action/);
    expect(() => parseRules([{ effect: 'maybe', action: '*', target: '*' }])).toThrow(/effect/);
    expect(() => parseRules([{ effect: 'allow', action: '*', target: 'prn_x' }])).toThrow(/target/);
  });

  it('previews what an agent can do', () => {
    const a = allowedActions(fable, DEFAULT_AGENT_RULES, [owner, claude, grok]);
    expect(a).toContain('message.ask');
    expect(a).not.toContain('mediation.release');
  });
});

describe('mediation', () => {
  it('holds cross-vendor traffic and passes same-vendor traffic', () => {
    expect(resolveMediation(fable, grok, null).mode).toBe('hold');
    expect(resolveMediation(fable, claude, null).mode).toBe('pass_through');
  });

  it('holds anything involving a guest, and lets the owner override', () => {
    expect(resolveMediation(guest, fable, null).mode).toBe('hold');
    expect(resolveMediation(fable, grok, 'pass_through')).toEqual({ mode: 'pass_through', reason: 'Set by you for this pair' });
  });

  it('holds a credential even under pass-through', () => {
    const t = transformFor('pass_through', 'here is the key sk-proj-abcdefghijklmnopqrstuvwx');
    expect(t.action).toBe('hold');
  });

  it('redacts under auto-redact, and holds when unsure', () => {
    const sure = transformFor('auto_redact', 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789 ok');
    expect(sure).toMatchObject({ action: 'deliver', redacted: true });
    expect(sure.action === 'deliver' && sure.body).toContain('[REDACTED: GitHub token]');
    const unsure = transformFor('auto_redact', 'password = hunter2hunter22');
    expect(unsure.action).toBe('hold');
  });

  it('finds kinds, never values', () => {
    expect(findSecrets('AKIAABCDEFGHIJKLMNOP')).toEqual(['AWS access key']);
    expect(redactSecrets('AKIAABCDEFGHIJKLMNOP').body).toBe('[REDACTED: AWS access key]');
  });
});
