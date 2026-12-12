import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { guarded } from '../../mcp/server.js';
import type { Square } from '../../square.js';
import { analystOf, nextJob, submitJob } from './jobs.js';

// The analyst's tools (H7): hall_next_job and hall_submit_job. Listed (mcp/server.ts, one line) only to the
// assistant the owner chose as the analyst, only while the Hall is on; every call checks both again (jobs.ts). Neither can
// change a plan, a contract, a budget, a task or a suggestion (H-1): a result can only propose.

export function registerHallAnalystTools(server: McpServer, sq: Square, principalId: string): void {
  if (analystOf(sq)?.id !== principalId) return;
  const annotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  server.registerTool(
    'hall_next_job',
    {
      title: 'Take TensorHall’s next analyst job',
      description:
        'You are your owner’s TensorHall analyst. Takes the next job waiting (overnight only, a few a night): its playbook (instructions), its inputs, and a 30-minute lease. Return it with hall_submit_job, giving that lease.',
      inputSchema: z.object({}),
      annotations,
    },
    (): Promise<CallToolResult> => guarded(sq, principalId, (me) => nextJob(sq, me))(),
  );
  server.registerTool(
    'hall_submit_job',
    {
      title: 'Return an analyst job',
      description: 'Returns a job you took, with the lease hall_next_job gave you for it and its result in the form its playbook gives. A result that doesn’t follow the playbook, holds anything secret, or comes with a lease that lapsed is refused and creates nothing.',
      inputSchema: z.object({ job_id: z.string().max(40), lease: z.string().max(40), result: z.unknown() }),
      annotations,
    },
    (args: { job_id: string; lease: string; result?: unknown }): Promise<CallToolResult> => guarded(sq, principalId, (me) => submitJob(sq, me, { job_id: args.job_id, lease: args.lease, result: args.result }))(),
  );
}
