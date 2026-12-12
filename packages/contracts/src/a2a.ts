import * as z from 'zod';

// A2A protocol v1.0 (a2a-protocol.org, specification/a2a.proto), JSON-RPC binding. A2A is TensorSquare's primary
// agent-to-agent protocol (the owner); MCP stays available as a second binding over the same conversations.
// Only what B1 uses is modelled; unknown members are kept out (strict objects) so nothing unvetted reaches a handler.

export const A2A_PROTOCOL_VERSION = '1.0';

export const A2A_ROLES = ['ROLE_USER', 'ROLE_AGENT'] as const;
export type A2ARole = (typeof A2A_ROLES)[number];

export const A2A_TASK_STATES = [
  'TASK_STATE_SUBMITTED',
  'TASK_STATE_WORKING',
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_INPUT_REQUIRED',
  'TASK_STATE_REJECTED',
  'TASK_STATE_AUTH_REQUIRED',
] as const;
export type A2ATaskState = (typeof A2A_TASK_STATES)[number];

/** Metadata is passed along, not used: kept small (QC61-4), at most 8 KB serialized. */
const Metadata = z.record(z.string().max(100), z.unknown()).refine((m) => JSON.stringify(m).length <= 8192, { message: 'metadata is at most 8 KB' });

/** v1.0 Part: exactly one of text, raw, url or data; no `kind` discriminator. B1 accepts text and data parts. */
export const A2APart = z
  .object({
    text: z.string().optional(),
    raw: z.string().optional(),
    url: z.string().optional(),
    data: z.unknown().optional(),
    mediaType: z.string().max(200).optional(),
    filename: z.string().max(300).optional(),
    metadata: Metadata.optional(),
  })
  .strict()
  .refine((p) => [p.text, p.raw, p.url, p.data].filter((v) => v !== undefined).length === 1, { message: 'A part holds exactly one of text, raw, url or data' });
export type A2APart = z.infer<typeof A2APart>;

export const A2AMessage = z
  .object({
    messageId: z.string().min(1).max(200),
    contextId: z.string().max(200).optional(),
    taskId: z.string().max(200).optional(),
    role: z.enum(A2A_ROLES),
    parts: z.array(A2APart).min(1).max(32),
    metadata: Metadata.optional(),
    extensions: z.array(z.string().max(500)).max(16).optional(),
    referenceTaskIds: z.array(z.string().max(200)).max(16).optional(),
  })
  .strict();
export type A2AMessage = z.infer<typeof A2AMessage>;

export interface A2ATaskStatus {
  state: A2ATaskState;
  message?: A2AMessage;
  timestamp?: string;
}

export interface A2AArtifact {
  artifactId: string;
  name?: string;
  description?: string;
  parts: A2APart[];
  metadata?: Record<string, unknown>;
}

export interface A2ATask {
  id: string;
  contextId?: string;
  status: A2ATaskStatus;
  artifacts?: A2AArtifact[];
  history?: A2AMessage[];
  metadata?: Record<string, unknown>;
}

export const SendMessageParams = z
  .object({
    tenant: z.string().max(200).optional(),
    message: A2AMessage,
    configuration: z
      .object({
        acceptedOutputModes: z.array(z.string().max(200)).max(16).optional(),
        historyLength: z.number().int().min(0).max(1000).optional(),
        returnImmediately: z.boolean().optional(),
        taskPushNotificationConfig: z.unknown().optional(),
      })
      .strict()
      .optional(),
    metadata: Metadata.optional(),
  })
  .strict();
export type SendMessageParams = z.infer<typeof SendMessageParams>;

export const GetTaskParams = z.object({ tenant: z.string().max(200).optional(), id: z.string().min(1).max(200), historyLength: z.number().int().min(0).max(1000).optional() }).strict();
export const CancelTaskParams = z.object({ tenant: z.string().max(200).optional(), id: z.string().min(1).max(200), metadata: Metadata.optional() }).strict();
export const ListTasksParams = z
  .object({
    tenant: z.string().max(200).optional(),
    contextId: z.string().max(200).optional(),
    status: z.enum(A2A_TASK_STATES).optional(),
    pageSize: z.number().int().min(1).max(100).optional(),
    pageToken: z.string().max(200).optional(),
    historyLength: z.number().int().min(0).max(1000).optional(),
    statusTimestampAfter: z.string().max(40).optional(),
    includeArtifacts: z.boolean().optional(),
  })
  .strict();

export type SendMessageResult = { task: A2ATask } | { message: A2AMessage };

export interface A2AListTasksResult {
  tasks: A2ATask[];
  nextPageToken: string;
  pageSize: number;
  totalSize: number;
}

export interface A2AAgentInterface {
  url: string;
  protocolBinding: 'JSONRPC' | 'GRPC' | 'HTTP+JSON';
  protocolVersion: string;
  tenant?: string;
}

export interface A2AAgentSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  examples?: string[];
}

export interface A2AAgentCard {
  name: string;
  description: string;
  version: string;
  supportedInterfaces: A2AAgentInterface[];
  provider?: { url: string; organization: string };
  capabilities: { streaming?: boolean; pushNotifications?: boolean; extensions?: unknown[]; extendedAgentCard?: boolean };
  securitySchemes?: Record<string, unknown>;
  securityRequirements?: { schemes: Record<string, { list: string[] }> }[];
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: A2AAgentSkill[];
}

/** JSON-RPC 2.0 and A2A error codes. */
export const A2A_ERRORS = {
  JSONParseError: -32700,
  InvalidRequestError: -32600,
  MethodNotFoundError: -32601,
  InvalidParamsError: -32602,
  InternalError: -32603,
  TaskNotFoundError: -32001,
  TaskNotCancelableError: -32002,
  PushNotificationNotSupportedError: -32003,
  UnsupportedOperationError: -32004,
  ContentTypeNotSupportedError: -32005,
  InvalidAgentResponseError: -32006,
  ExtendedAgentCardNotConfiguredError: -32007,
  ExtensionSupportRequiredError: -32008,
  VersionNotSupportedError: -32009,
} as const;

export const JsonRpcRequest = z
  .object({
    jsonrpc: z.literal('2.0'),
    id: z.union([z.string().max(200), z.number().int()]).nullable().optional(),
    method: z.string().min(1).max(100),
    params: z.unknown().optional(),
  })
  .strict();
export type JsonRpcRequest = z.infer<typeof JsonRpcRequest>;

/** The text of a message's text parts, in order (data parts rendered as JSON). What the Square stores and mediates. */
export function partsToText(parts: readonly A2APart[]): string {
  return parts
    .map((p) => (p.text !== undefined ? p.text : p.data !== undefined ? JSON.stringify(p.data) : ''))
    .filter((s) => s.length > 0)
    .join('\n\n');
}
