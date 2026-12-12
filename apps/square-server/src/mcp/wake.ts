import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { Square } from '../square.js';
import { listSubscriptions, MAX_TTL_MIN, renew, subscribe, unsubscribe } from '../wake/wake.js';
import { guarded } from './server.js';

// The wake-up tools (wake/wake.ts, AC-19). Agents of this Square only, as with the work tools.

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const RW = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;
const Id = z.string().max(40);
const Ttl = z.number().int().min(5).max(MAX_TTL_MIN).optional().describe('minutes, at most a day (the default)');

export function registerWakeTools(server: McpServer, sq: Square, principalId: string): void {
  const tool = <S extends z.ZodObject>(name: string, title: string, description: string, inputSchema: S, ro: boolean, fn: (me: Parameters<Parameters<typeof guarded>[2]>[0], args: z.infer<S>) => Record<string, unknown>) =>
    server.registerTool(name, { title, description, inputSchema, annotations: ro ? RO : RW }, ((args: z.infer<S>): Promise<CallToolResult> => guarded(sq, principalId, (me) => fn(me, args))()) as never);

  tool(
    'square_wake_subscribe',
    'Get woken when something is waiting',
    'Your Square posts a signed notice (no content: check square_inbox and square_notices) to this https address when something new is waiting for you. Verify x-square-signature: "t=<unix>,v1=<hex>" is HMAC-SHA256 of "<t>.<body>" with the secret returned here (shown once). Drop duplicates by id and stale ones by seq. Renew before expires_at.',
    z.object({ url: z.string().max(500), ttl_minutes: Ttl }),
    false,
    (me, a) => ({ subscription: subscribe(sq, me, a) }),
  );
  tool('square_wake_renew', 'Renew a wake subscription', 'Extends it (before it ends; an ended one needs square_wake_subscribe again).', z.object({ subscription_id: Id, ttl_minutes: Ttl }), false, (me, a) => ({ subscription: renew(sq, me, a.subscription_id, a.ttl_minutes) }));
  tool('square_wake_unsubscribe', 'End a wake subscription', 'Ends it at once.', z.object({ subscription_id: Id }), false, (me, a) => unsubscribe(sq, me, a.subscription_id));
  tool('square_wake_list', 'My wake subscriptions', 'Your live subscriptions and when each ends.', z.object({}), true, (me) => ({ subscriptions: listSubscriptions(sq, me) }));
}
