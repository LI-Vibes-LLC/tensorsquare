import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { getPrincipal } from '../principals.js';
import type { Square } from '../square.js';
import { contractFor, loopStatus, mayReadContract } from '../hall/shape/contract.js';
import { acceptRun } from '../hall/shape/loops.js';
import { guarded } from './server.js';

// TensorHall's tools for the owner's agents (H3): listed only while the Hall is on, to the owner's own agents
// whose rules don't deny hall.read. Each reads the agent's own contract or loop run; hall_loop_accept can only end a run
// the agent reviews (H3). None changes a plan, a contract, a cap, a rung or a budget (H-1).

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const END = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export function registerHallTools(server: McpServer, sq: Square, principalId: string): void {
  const me = getPrincipal(sq.db, principalId);
  if (!me || !mayReadContract(sq, me)) return;
  server.registerTool(
    'hall_contract',
    {
      title: 'My contracts in TensorHall',
      description: 'What the owner set for you in their TensorHall plans: your connections (hand-off or question, what context crosses, how messages pass, daily caps), the loops you take part in and their caps, your trust ladder rung (how many questions you may have open at once) and your anti-jobs. Read-only.',
      inputSchema: z.object({}),
      annotations: RO,
    },
    (): Promise<CallToolResult> => guarded(sq, principalId, (who) => contractFor(sq, who))(),
  );
  server.registerTool(
    'hall_loop_status',
    {
      title: 'Where a loop run stands',
      description: 'For a loop run you are a member of (its conversation, thread_id): turns used and left, when its time ends, and what ends it.',
      inputSchema: z.object({ thread_id: z.string().max(40) }),
      annotations: RO,
    },
    (args: { thread_id: string }): Promise<CallToolResult> => guarded(sq, principalId, (who) => loopStatus(sq, who, args.thread_id))(),
  );
  server.registerTool(
    'hall_loop_accept',
    {
      title: 'Accept the work in a loop run',
      description: 'If you are the reviewer of a loop run (its conversation, thread_id) and the work is right, accept it: the run ends there. Only its reviewer can; it ends the run and nothing else.',
      inputSchema: z.object({ thread_id: z.string().max(40) }),
      annotations: END,
    },
    (args: { thread_id: string }): Promise<CallToolResult> =>
      guarded(sq, principalId, (who) => {
        if (!mayReadContract(sq, who)) return { error: 'NOT_FOUND', message: 'There is no Hall contract here.' };
        return acceptRun(sq, who, args.thread_id);
      })(),
  );
}
