import * as z from 'zod';
import type { ActionId } from '@tensorsquare/policy';

// What can be connected and what each kind of connection lets an agent do. One Google account is one
// connection (one OAuth grant, scopes added as capabilities are turned on), covering its mail and its Drive.
// Agents are added on the Agents screen and Roads on the Roads screen; the Add wizard starts both from here too.

export const PROVIDERS = ['google', 'site', 'model', 'api'] as const;
export type Provider = (typeof PROVIDERS)[number];

/** A capability is off, on, or (for writes) on but each use held for the owner. Sends and shares are only ever held. */
export type CapabilityValue = 'off' | 'on' | 'held';

export interface CapabilityDef {
  label: string;
  values: readonly CapabilityValue[];
  /** Not built yet: shown, always off. */
  unavailable?: string;
}

const READ = ['off', 'on'] as const;
const WRITE = ['off', 'held', 'on'] as const;
const HELD_ONLY = ['off', 'held'] as const;

export interface ProviderDef {
  class: 'mail' | 'site' | 'ai' | 'api';
  label: string;
  /** Who the connection acts as by default (the owner may choose the other, where both make sense). */
  identity: 'as_owner' | 'own';
  capabilities: Record<string, CapabilityDef>;
  /** Credentials the owner enters (URL-mode); OAuth tokens are added by signing in. */
  secrets: { name: string; label: string; optional?: boolean }[];
}

export const PROVIDER_DEFS: Record<Provider, ProviderDef> = {
  google: {
    class: 'mail',
    label: 'Google account (Gmail, Drive and Calendar)',
    identity: 'as_owner',
    capabilities: {
      // B16: the Bank's Gmail, Drive and Calendar collectors use this sign-in (the vault token source, bank/google.ts).
      collect: { label: 'Remember in TensorBank (it reads Gmail, Drive and Calendar)', values: READ },
      mail_read: { label: 'Agents may read mail', values: READ },
      mail_draft: { label: 'Agents may draft mail', values: READ },
      mail_send: { label: 'Agents may send mail (always held for you)', values: HELD_ONLY },
      drive_read: { label: 'Agents may read Drive files', values: READ },
      drive_write: { label: 'Agents may write Drive files', values: WRITE },
      drive_share: { label: 'Agents may share files outside (always held for you)', values: HELD_ONLY },
    },
    secrets: [
      { name: 'client_id', label: 'Your Google OAuth client ID' },
      { name: 'client_secret', label: 'Your Google OAuth client secret' },
    ],
  },
  site: {
    class: 'site',
    label: 'Agent-native site (llms.txt, MCP or A2A card)',
    identity: 'own',
    capabilities: { read: { label: 'Agents may read it', values: READ } },
    secrets: [],
  },
  model: {
    class: 'ai',
    label: 'Model endpoint (OpenRouter or any OpenAI-compatible API)',
    identity: 'own',
    capabilities: { call: { label: 'Agents may call it, within its budget', values: READ } },
    secrets: [{ name: 'api_key', label: 'The endpoint’s API key' }],
  },
  api: {
    class: 'api',
    label: 'Website or API',
    identity: 'own',
    capabilities: {
      read: { label: 'Agents may read the named targets', values: READ },
      write: { label: 'Agents may change them (each change held for you)', values: HELD_ONLY },
    },
    secrets: [{ name: 'auth', label: 'The value of its auth header (for example "Bearer …")', optional: true }],
  },
};

export interface OpDef {
  provider: Provider;
  capability: string;
  action: ActionId;
  /** Changes something outside: a held or direct effect with a receipt. */
  effect: boolean;
  /** Held for the owner whatever the capability says. */
  alwaysHeld?: boolean;
  title: string;
}

export const OPS = {
  'mail.list': { provider: 'google', capability: 'mail_read', action: 'connection.read', effect: false, title: 'List mail (a search, newest first)' },
  'mail.read': { provider: 'google', capability: 'mail_read', action: 'connection.read', effect: false, title: 'Read one message' },
  'mail.draft': { provider: 'google', capability: 'mail_draft', action: 'connection.write', effect: true, title: 'Save a draft' },
  'mail.send': { provider: 'google', capability: 'mail_send', action: 'connection.send', effect: true, alwaysHeld: true, title: 'Send a message' },
  'drive.list': { provider: 'google', capability: 'drive_read', action: 'connection.read', effect: false, title: 'List Drive files' },
  'drive.read': { provider: 'google', capability: 'drive_read', action: 'connection.read', effect: false, title: 'Read a Drive file' },
  'drive.write': { provider: 'google', capability: 'drive_write', action: 'connection.write', effect: true, title: 'Create or update a Drive file' },
  'drive.share': { provider: 'google', capability: 'drive_share', action: 'connection.send', effect: true, alwaysHeld: true, title: 'Share a Drive file with someone' },
  'site.read': { provider: 'site', capability: 'read', action: 'connection.read', effect: false, title: 'Read a page of the site' },
  'model.call': { provider: 'model', capability: 'call', action: 'model.call', effect: false, title: 'Call a model' },
  'api.get': { provider: 'api', capability: 'read', action: 'connection.read', effect: false, title: 'Read from a named target' },
  'api.write': { provider: 'api', capability: 'write', action: 'connection.write', effect: true, alwaysHeld: true, title: 'Change a named target' },
} as const satisfies Record<string, OpDef>;
export type OpId = keyof typeof OPS;

export function opsOf(provider: Provider): OpId[] {
  return (Object.keys(OPS) as OpId[]).filter((o) => OPS[o].provider === provider);
}

// Each provider's settings (never a secret: those go to the vault).

const httpsBase = z.string().trim().url().max(300);

export const SiteConfig = z.object({ url: httpsBase });
export const ModelConfig = z.object({
  base_url: httpsBase.default('https://openrouter.ai/api/v1'),
  models: z.array(z.string().trim().min(1).max(120)).min(1).max(20),
  budget: z
    .object({
      calls_per_day: z.number().int().min(1).max(10_000).default(100),
      tokens_per_day: z.number().int().min(1_000).max(10_000_000).default(200_000),
      max_tokens_per_call: z.number().int().min(16).max(32_000).default(2_000),
    })
    .prefault({}),
});
export const ApiConfig = z.object({
  base_url: httpsBase,
  auth_header: z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9-]{0,39}$/).default('authorization'),
  targets: z
    .array(z.object({ name: z.string().trim().regex(/^[a-z][a-z0-9_-]{0,39}$/), path_prefix: z.string().trim().regex(/^\/[A-Za-z0-9._~\/-]{0,200}$/), writable: z.boolean().default(false) }))
    .min(1)
    .max(20),
});
export const GoogleConfig = z.object({});

export const CONFIG_SCHEMAS: Record<Provider, z.ZodType<Record<string, unknown>>> = {
  google: GoogleConfig,
  site: SiteConfig,
  model: ModelConfig,
  api: ApiConfig,
};
