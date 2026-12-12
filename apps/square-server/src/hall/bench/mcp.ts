import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { guarded } from '../../mcp/server.js';
import type { Square } from '../../square.js';
import { reportUsage, USAGE } from './usage.js';

// TensorHall's tool for the owner's own agents (H5): hall_report_usage. Registered (mcp/server.ts, one line) only
// for an agent of the owner's (never a guest or another Square's agent) and only while the Hall is on; it checks the
// switch again on every call. It records the agent's claim and can change nothing else (H-1, H-6).

export function registerHallBenchTools(server: McpServer, sq: Square, principalId: string): void {
  server.registerTool(
    'hall_report_usage',
    {
      title: 'Report what you used',
      description: `Optional. Tells your owner's TensorHall what you used for a request (request_id) or a conversation (thread_id) you take part in: the model, the effort level, input and output tokens, minutes. It is kept as your own report and shown labelled as reported by you. At most ${USAGE.perDay} reports a day.`,
      inputSchema: z.object({
        request_id: z.string().max(40).optional(),
        thread_id: z.string().max(40).optional(),
        model: z.string().max(80).optional(),
        effort: z.string().max(20).optional(),
        tokens_in: z.number().optional(),
        tokens_out: z.number().optional(),
        minutes: z.number().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (args: Record<string, unknown>): Promise<CallToolResult> =>
      guarded(sq, principalId, (me) => reportUsage(sq, me, Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined))))(),
  );
}
