import * as z from 'zod';

// The Square layer's vocabulary. The server and the web client both read these.

/** B1 creates owner, agent and service principals; the other kinds arrive with invites (B3) and Roads (B4). */
export const PRINCIPAL_KINDS = ['owner', 'member', 'agent', 'sub_agent', 'guest', 'road', 'road_agent', 'service'] as const;
export type PrincipalKind = (typeof PRINCIPAL_KINDS)[number];

export const PRINCIPAL_STATUSES = ['active', 'disabled', 'removed'] as const;
export type PrincipalStatus = (typeof PRINCIPAL_STATUSES)[number];

/** How a recipient learns about something waiting for it. */
export const REACHABILITY = ['pull', 'mcp_events', 'webhook', 'a2a_push', 'runner', 'email', 'none'] as const;
export type Reachability = (typeof REACHABILITY)[number];

export const MEDIATION_MODES = ['pass_through', 'hold', 'owner_edits', 'auto_redact'] as const;
export type MediationMode = (typeof MEDIATION_MODES)[number];

/** `held` is a request whose first message waits in Needs you. */
export const REQUEST_STATES = ['held', 'queued', 'delivered', 'claimed', 'answered', 'declined', 'needs_input', 'expired', 'canceled', 'rejected'] as const;
export type RequestState = (typeof REQUEST_STATES)[number];
export const TERMINAL_REQUEST_STATES: readonly RequestState[] = ['answered', 'declined', 'expired', 'canceled', 'rejected'];

/** Per recipient. `held` waits for the owner; `rejected` was stopped by the owner (or by mediation). */
export const DELIVERY_STATES = ['held', 'queued', 'delivered', 'read', 'failed', 'rejected'] as const;
export type DeliveryState = (typeof DELIVERY_STATES)[number];

/** Why a message version exists. */
export const VERSION_KINDS = ['original', 'owner_edit', 'redaction', 'accepted_proposal'] as const;
export type VersionKind = (typeof VERSION_KINDS)[number];

/** The binding an agent used (or is reached over). A2A is the primary agent-to-agent protocol; MCP stays available. */
export const BINDINGS = ['a2a', 'mcp', 'owner_ui', 'system', 'road'] as const;
export type Binding = (typeof BINDINGS)[number];

/** Request lifecycle defaults. */
export const REQUEST_DEFAULTS = {
  leaseSec: 30 * 60,
  expirySec: 24 * 60 * 60,
  maxNeedsInputRounds: 3,
} as const;

/** Conversation limits. */
export const CONVERSATION_LIMITS = {
  hopLimit: 4,
  fanOut: 8,
  perSenderPerMinute: 30,
  messageBytes: 64 * 1024,
  titleChars: 200,
  /** The same sender, thread and content digest within this window is a loop. */
  loopWindowSec: 10 * 60,
} as const;

/**
 * An agent's role (assistants and bots): an assistant is one of the owner's own AI apps (ChatGPT, Claude,
 * Codex), projected into the Bank as its owner-app kind, reading broadly and doing AI work; a bot is a persona (Fenna,
 * Juno), bound by its policy. Set when the agent is added or adopted, never changed.
 */
export const AGENT_ROLES = ['assistant', 'bot'] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export const NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} ._'-]{0,47}$/u;
export const VENDOR_PATTERN = /^[a-z0-9][a-z0-9.-]{0,39}$/;

export const AgentInput = z.object({
  name: z.string().trim().regex(NAME_PATTERN, 'Use letters, digits, spaces, ".", "_", "\'" or "-" (up to 48).'),
  vendor: z.string().trim().toLowerCase().regex(VENDOR_PATTERN, 'A short vendor id such as anthropic, openai or xai.'),
  description: z.string().trim().max(500).default(''),
  reachability: z.array(z.enum(REACHABILITY)).min(1).max(REACHABILITY.length).default(['pull']),
  /** For a2a_push: the agent's own A2A endpoint (JSON-RPC). */
  a2a_url: z.string().trim().url().max(500).nullable().default(null),
  acts_as: z.enum(['own_identity', 'owner']).default('own_identity'),
  role: z.enum(AGENT_ROLES).default('bot'),
});
export type AgentInput = z.infer<typeof AgentInput>;

export const RelationshipInput = z.object({
  from_id: z.string(),
  to_id: z.string(),
  mode: z.enum(MEDIATION_MODES),
});
export type RelationshipInput = z.infer<typeof RelationshipInput>;

/** What the web client reads about a principal. Never a credential. */
export interface PrincipalView {
  id: string;
  kind: PrincipalKind;
  name: string;
  vendor: string | null;
  description: string;
  status: PrincipalStatus;
  reachability: Reachability[];
  a2a_url: string | null;
  acts_as: 'own_identity' | 'owner';
  /** Meaningful for kind 'agent' only; every other kind is 'bot'. */
  role: AgentRole;
  created_at: string;
  last_seen_at: string | null;
}

export interface VersionView {
  id: string;
  kind: VersionKind;
  body: string;
  author_id: string;
  created_at: string;
  /** For edits and redactions: what changed from the version before. */
  note: string | null;
}

export interface DeliveryView {
  recipient_id: string;
  state: DeliveryState;
  version_id: string | null;
  mode: MediationMode;
  reason: string | null;
  updated_at: string;
}

export interface MessageView {
  id: string;
  thread_id: string;
  sender_id: string;
  binding: Binding;
  hop: number;
  created_at: string;
  request_id: string | null;
  in_reply_to: string | null;
  versions: VersionView[];
  deliveries: DeliveryView[];
}

export interface RequestView {
  id: string;
  thread_id: string;
  /** The message that opened it, or that last continued it (an answer to a request for input). */
  message_id: string;
  asker_id: string;
  recipient_id: string;
  state: RequestState;
  lease_until: string | null;
  expires_at: string;
  needs_input_rounds: number;
  created_at: string;
  updated_at: string;
}

export interface ThreadView {
  id: string;
  context_id: string;
  title: string;
  participants: string[];
  created_at: string;
  updated_at: string;
  held: number;
}
