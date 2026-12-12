import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The worker protocol is written out for each kind of worker (the PC and Mac/Linux launch scripts, the Claude Code
// agent and /tensorbank:work, the OpenAI skill): each copy must keep the rules TensorBank relies on, so a change to the
// protocol can't reach one worker and miss another (CQ345-2).

const root = path.resolve(import.meta.dirname, '../../..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
const scriptPrompt = (rel: string, pattern: RegExp) => {
  const m = read(rel).match(pattern);
  if (!m) throw new Error(`No worker prompt found in ${rel}`);
  return m[1]!;
};

const COPIES: Record<string, () => string> = {
  'dev/tb-worker.ps1': () => scriptPrompt('dev/tb-worker.ps1', /\$prompt = '([^']+)'/),
  'packaging/unix/tb-worker.sh': () => scriptPrompt('packaging/unix/tb-worker.sh', /^prompt='([^']+)'$/m),
  'Claude Code agent': () => read('integrations/claude-code/plugins/tensorbank/agents/tensorbank-worker.md'),
  '/tensorbank:work': () => read('integrations/claude-code/plugins/tensorbank/commands/work.md'),
  'OpenAI skill': () => read('integrations/openai/skills/tensorbank-scheduled-work/SKILL.md'),
};

/** What every copy must say: the tools in their order of use, the playbook receipt, the bounded retry, no credentials. */
const REQUIRED: [string, RegExp][] = [
  ['asks for work', /tensorbank_next_work/],
  ['submits', /tensorbank_submit_result/],
  ['sends the playbook receipt', /playbook_sha256/],
  ['retries a rejection at most twice', /at most twice/i],
  ['sets an item aside', /tensorbank_hold_work/],
  ['reports the run', /tensorbank_report_run/],
  ['never sends a credential', /credential/i],
];

describe('worker protocol copies', () => {
  for (const [name, text] of Object.entries(COPIES)) {
    it(`${name} keeps every rule`, () => {
      const t = text();
      const missing = REQUIRED.filter(([, re]) => !re.test(t)).map(([rule]) => rule);
      expect(missing, `${name} no longer says how a worker ${missing.join(', ')}`).toEqual([]);
    });
  }

  it('the two launch scripts give the agent the same words', () => {
    expect(COPIES['dev/tb-worker.ps1']!()).toBe(COPIES['packaging/unix/tb-worker.sh']!());
  });
});
