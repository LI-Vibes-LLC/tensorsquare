import assert from 'node:assert/strict';
import { test } from 'node:test';
import { said } from '../src/t3.ts';

test('Refusals of T3 Code that a person can do something about are in a person’s words', () => {
  // Word for word as the real 0.1.17 said them.
  const all = ['Could not read the project\'s current branch for the new worktree. No thread was created. Retry, or pass workspaceStrategy.',
    'Model claude-none is not advertised by provider claudeAgent. Advertised models: claude-opus-5-6, claude-sonnet-5-6 and 8 more; orchestrator_capabilities with search finds them.',
    'Provider instance "opencode" is disabled for project mcp:03bd0849-2158-480d-aaad-d7119355bc4e.'].map(said);
  assert.match(all[0]!, /Git repository/);
  assert.match(all[1]!, /claude-none any more/);
  assert.match(all[2]!, /switched off in T3 Code/);
  for (const x of all) assert.doesNotMatch(x, /workspaceStrategy|orchestrator|advertised|mcp:|instance/);
  assert.equal(said('Anything else.'), 'Anything else.');
});
