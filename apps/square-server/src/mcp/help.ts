import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { gettingStarted } from '../ops/setup.js';
import type { Square } from '../square.js';
import { cardStatus, draftCard, helpLevel, requireLevel, settingsOverview, switchOff } from '../help/help.js';
import { guarded } from './server.js';

// "Help with settings" (S4): the tools an assistant gets at Guide (read) and Manage (switch off, draft a card). Listed
// only when the session starts at that level; every call checks the level again, so a level lowered mid-session counts
// at once. Annotations are hints to the app, never a safeguard.

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const RW = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

export function registerHelpTools(server: McpServer, sq: Square, principalId: string): void {
  const level = helpLevel(sq, principalId);
  if (level === 'off') return;
  server.registerTool(
    'square_settings',
    {
      title: 'Read the owner’s settings',
      description:
        'The owner’s settings, with no secrets: agents and what each may do, approval rules, schedules, connections, how agents are woken, what waits for the owner, and setup. Each section has the link to its screen: to change something, send the owner there (or, at Manage, use square_switch_off or square_draft_change).',
      inputSchema: z.object({}),
      annotations: RO,
    },
    (): Promise<CallToolResult> => guarded(sq, principalId, () => settingsOverview(sq, requireLevel(sq, principalId, 'guide')))(),
  );
  server.registerTool(
    'square_setup_status',
    { title: 'What is set up', description: 'What is set up in the owner’s Square, what is next, and the link for each step.', inputSchema: z.object({}), annotations: RO },
    (): Promise<CallToolResult> => guarded(sq, principalId, () => (requireLevel(sq, principalId, 'guide'), gettingStarted(sq) as unknown as Record<string, unknown>))(),
  );
  if (level !== 'manage') return;
  const change = z.record(z.string(), z.unknown()).describe('One change: {"kind": …, …}. Kinds: pause_square; disable_agent {agent_id}; narrow_agent {agent_id, rules}; schedule_off {schedule_id}; end_wake_route {subscription_id}; describe_agent {agent_id, description}; schedule_settings {time_zone?, quiet?}; schedule_create {agent_id, name, prompt, rule}; schedule_edit {schedule_id, …}; add_bot {name, vendor, description?}; change_agent_rules {agent_id, rules}.');
  server.registerTool(
    'square_switch_off',
    {
      title: 'Switch something off now',
      description:
        'Switch one thing off at once: pause_square, disable_agent, narrow_agent (only narrower rules), schedule_off or end_wake_route. Never yourself. The owner is told at once and can undo it in one tap, except end_wake_route: it has no Undo, and the agent whose route it was registers it again (square_wake_subscribe) if the owner wants it back. Anything else is a card (square_draft_change).',
      inputSchema: z.object({ change }),
      annotations: { ...RW, destructiveHint: true },
    },
    (args: { change: Record<string, unknown> }): Promise<CallToolResult> => guarded(sq, principalId, () => switchOff(sq, principalId, args.change))(),
  );
  server.registerTool(
    'square_draft_change',
    {
      title: 'Draft a change for the owner to confirm',
      description:
        'Draft one to ten changes as a card the owner confirms in their Square (never in this chat). Returns the card’s link: pass it to the owner. Your explanation is shown apart, as your words. You learn only whether it was applied (square_card_status).',
      inputSchema: z.object({ changes: z.array(change).min(1).max(10), explanation: z.string().max(1000).optional() }),
      annotations: RW,
    },
    (args: { changes: Record<string, unknown>[]; explanation?: string }): Promise<CallToolResult> => guarded(sq, principalId, () => draftCard(sq, principalId, { changes: args.changes, explanation: args.explanation ?? '' }))(),
  );
  server.registerTool(
    'square_card_status',
    { title: 'Was my card applied', description: 'Whether a card you drafted is open, applied, declined or expired.', inputSchema: z.object({ card_id: z.string().max(40) }), annotations: RO },
    (args: { card_id: string }): Promise<CallToolResult> => guarded(sq, principalId, () => cardStatus(sq, principalId, args.card_id))(),
  );
}
