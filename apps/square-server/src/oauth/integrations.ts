import type { Square } from '../square.js';
import { mcpResource, oauthEnabled } from './oauth.js';

// The apps an agent can be (B9, AC-20a/20b, AC-21, AC-22), and how each connects to this Square. One declared entry
// per supported surface (TS-012: exact combinations are declared); the Agents wizard shows its steps. Each is qualified
// at L0 (the contract, tested here against local stand-ins) and pending live qualification with the real app and
// account (L0 vs L1): the steps follow how the same apps connect to TensorBank today.
//
// {{MCP_URL}} and {{KEY}} are filled in by the page (the key is shown once, there, and never stored here).

export type Auth = 'key' | 'oauth';

export interface Surface {
  id: string;
  name: string;
  vendor: string;
  auth: Auth[];
  /** Reaches the Square from the vendor's servers (needs a public https address), or from the owner's machine. */
  reach: 'public' | 'local';
  /** How it hears about new messages: it checks over MCP, or the Square sends to its A2A endpoint. */
  delivery: 'pull' | 'a2a_push';
  /** Suggested starting access (Agents → Access presets). T3 starts read-only. */
  preset?: 'read_only';
  steps: string[];
  config?: { file: string; language: string; text: string };
  /** The same with sign-in instead of a key: what the public setup page (help/setup-text.ts, S2) gives the app to run. */
  oauthConfig?: { file: string; language: string; text: string };
  notes?: string[];
  qualification: { l0: 'contract' | 'none'; live: 'pending' };
}

const SURFACES: Surface[] = [
  {
    id: 'chatgpt',
    name: 'ChatGPT (an app in developer mode)',
    vendor: 'openai',
    auth: ['oauth'],
    reach: 'public',
    delivery: 'pull',
    steps: [
      'Here: turn on Sign-in for apps (Agents).',
      'In ChatGPT on the web (chatgpt.com): Settings → Apps → Advanced → turn on Developer mode.',
      'Then add a custom MCP server (Apps → Add, or Create): name "TensorSquare", URL {{MCP_URL}}, Authentication OAuth. The desktop app’s own MCP list is Codex’s, not ChatGPT’s.',
      'ChatGPT opens this Square’s sign-in page: check it names ChatGPT and returns to chatgpt.com, choose this agent, Allow.',
    ],
    notes: ['ChatGPT reads and answers when you ask it to; it is not woken by new messages (AC-20a: no wake is assumed).'],
    qualification: { l0: 'contract', live: 'pending' },
  },
  {
    id: 'chatgpt_dot',
    name: 'A ChatGPT dot (a named bot on your ChatGPT app)',
    vendor: 'openai',
    auth: ['oauth'],
    reach: 'public',
    delivery: 'pull',
    steps: ['Connect ChatGPT first (above), as the agent the dots work for.', 'Dots then use that connection.'],
    notes: [
      'Each dot acts with that agent’s access, never more (v0.2.1 §6). Separate identities per dot, and waking a dot on a new message (MCP events), come after live qualification.',
    ],
    qualification: { l0: 'none', live: 'pending' },
  },
  {
    id: 'claude_ai',
    name: 'Claude.ai (web, desktop and mobile)',
    vendor: 'anthropic',
    auth: ['oauth'],
    reach: 'public',
    delivery: 'pull',
    steps: [
      'Here: turn on Sign-in for apps (Agents).',
      'In Claude.ai: Settings → Connectors → Add custom connector, name "TensorSquare", URL {{MCP_URL}}.',
      'On this Square’s sign-in page choose this agent and Allow; then enable the connector from a chat’s tools menu.',
    ],
    qualification: { l0: 'contract', live: 'pending' },
  },
  {
    id: 'grok',
    name: 'Grok (a custom connector, or a Grok bot)',
    vendor: 'xai',
    auth: ['oauth'],
    reach: 'public',
    delivery: 'pull',
    steps: [
      'Here: turn on Sign-in for apps (Agents).',
      'In Grok: Connectors (grok.com/connectors) → New connector → Custom: name "TensorSquare", URL {{MCP_URL}}, OAuth (no key or headers).',
      'On this Square’s sign-in page choose this agent and Allow. Grok bots sign in through Cursor’s platform: the page may say Cursor.',
    ],
    notes: ['Grok connectors are shared by every bot on your Grok account: any bot using it acts as this agent.', 'Grok bot triggers and account context still need your decision (F-05).'],
    qualification: { l0: 'contract', live: 'pending' },
  },
  {
    id: 'claude_code',
    name: 'Claude Code',
    vendor: 'anthropic',
    auth: ['key', 'oauth'],
    reach: 'local',
    delivery: 'pull',
    steps: ['On the machine where Claude Code runs:'],
    config: { file: 'terminal', language: 'shell', text: 'claude mcp add --transport http square {{MCP_URL}} --header "Authorization: Bearer {{KEY}}"' },
    oauthConfig: { file: 'terminal', language: 'shell', text: 'claude mcp add --transport http square {{MCP_URL}}\n# then, in Claude Code: /mcp, choose square, and sign in in the browser' },
    notes: ['With Sign-in for apps on, leave out the header: Claude Code then signs in in your browser (/mcp in Claude Code).'],
    qualification: { l0: 'contract', live: 'pending' },
  },
  {
    id: 'codex',
    name: 'Codex (CLI and the ChatGPT desktop app)',
    vendor: 'openai',
    auth: ['oauth', 'key'],
    reach: 'local',
    delivery: 'pull',
    steps: ['Here: turn on Sign-in for apps (Agents). Then, where Codex runs:'],
    config: { file: 'terminal', language: 'shell', text: 'codex mcp add square --url {{MCP_URL}}\ncodex mcp login square' },
    oauthConfig: { file: 'terminal', language: 'shell', text: 'codex mcp add square --url {{MCP_URL}}\ncodex mcp login square' },
    notes: ['login opens this Square’s sign-in page in your browser: choose this agent and Allow.'],
    qualification: { l0: 'contract', live: 'pending' },
  },
  {
    id: 'cursor',
    name: 'Cursor',
    vendor: 'anysphere',
    auth: ['key', 'oauth'],
    reach: 'local',
    delivery: 'pull',
    steps: ['Add to ~/.cursor/mcp.json (all projects) or .cursor/mcp.json (one project):'],
    config: { file: 'mcp.json', language: 'json', text: '{\n  "mcpServers": {\n    "square": {\n      "url": "{{MCP_URL}}",\n      "headers": { "Authorization": "Bearer {{KEY}}" }\n    }\n  }\n}' },
    oauthConfig: { file: 'mcp.json', language: 'json', text: '{\n  "mcpServers": {\n    "square": { "url": "{{MCP_URL}}" }\n  }\n}' },
    qualification: { l0: 'contract', live: 'pending' },
  },
  {
    id: 't3',
    name: 'T3 Code',
    vendor: 't3',
    auth: ['key', 'oauth'],
    reach: 'local',
    delivery: 'pull',
    preset: 'read_only',
    steps: ['T3 Code runs Claude Code or Codex: add the Square to that provider (its entry above) on the same machine.'],
    notes: ['Start it read-only (v0.2.1 §9): its write modes can reach every project on that machine.'],
    qualification: { l0: 'contract', live: 'pending' },
  },
  {
    id: 'hermes',
    name: 'A Hermes bot',
    vendor: 'nous',
    auth: ['oauth', 'key'],
    reach: 'local',
    delivery: 'pull',
    steps: ['Here: turn on Sign-in for apps (Agents). Then, on the machine where the bot runs, add to ~/.hermes/config.yaml:'],
    config: { file: 'config.yaml', language: 'yaml', text: 'mcp_servers:\n  square:\n    url: {{MCP_URL}}\n    auth: oauth' },
    oauthConfig: { file: 'config.yaml', language: 'yaml', text: 'mcp_servers:\n  square:\n    url: {{MCP_URL}}\n    auth: oauth' },
    notes: ['Hermes registers itself and opens a browser the first time: choose this agent and Allow.'],
    qualification: { l0: 'contract', live: 'pending' },
  },
  {
    id: 'mcp',
    name: 'Any other MCP client',
    vendor: '',
    auth: ['key', 'oauth'],
    reach: 'local',
    delivery: 'pull',
    steps: ['Server URL {{MCP_URL}} (streamable HTTP), header Authorization: Bearer {{KEY}}. Or OAuth, with Sign-in for apps on.'],
    oauthConfig: { file: 'your MCP settings', language: 'text', text: 'Server URL: {{MCP_URL}} (streamable HTTP)\nAuthentication: OAuth (no key, no headers)' },
    qualification: { l0: 'contract', live: 'pending' },
  },
  {
    id: 'a2a',
    name: 'An A2A agent (it has its own endpoint)',
    vendor: '',
    auth: ['key'],
    reach: 'public',
    delivery: 'a2a_push',
    steps: ['Give it its key (Bearer) for calling the Square; the Square sends to its endpoint with the delivery credential shown.'],
    qualification: { l0: 'contract', live: 'pending' },
  },
];

/** Every app, as declared (the public setup page reads the same list: help/setup-text.ts). */
export function surfaces(): readonly Surface[] {
  return SURFACES;
}

/** A public https address that isn't loopback: what apps on the vendor's servers need to reach this Square. */
export function publiclyReachable(sq: Square): boolean {
  const u = new URL(sq.config.publicUrl);
  return u.protocol === 'https:' && !/^(127\.|localhost$|\[::1\]$)/.test(u.hostname);
}

export function listIntegrations(sq: Square): Record<string, unknown> {
  const reachable = publiclyReachable(sq);
  const signIn = oauthEnabled(sq);
  return {
    mcp_url: mcpResource(sq),
    sign_in_for_apps: signIn,
    publicly_reachable: reachable,
    surfaces: SURFACES.map((s) => ({
      ...s,
      // Honest about what can't work yet: an app on the vendor's servers needs a public address (B10).
      available: s.reach === 'local' || reachable,
      unavailable_reason: s.reach === 'public' && !reachable ? 'Needs your Square’s public address (B10), which isn’t set up yet.' : null,
      needs_sign_in: !s.auth.includes('key') && !signIn,
    })),
  };
}
