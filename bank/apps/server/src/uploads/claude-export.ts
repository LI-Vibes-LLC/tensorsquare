import { recordIdsIn } from '../records.js';
import { redactSecrets } from '../secrets.js';
import { EXPORT_LIMITS, finishBody, truncate, type RenderedConversation } from './chatgpt-export.js';

// A Claude.ai data export (Settings → Privacy → Export data) is a ZIP holding conversations.json too,
// but each conversation is a list of messages ("chat_messages"), not ChatGPT's tree. The importer tells
// them apart per conversation (uploads/index.ts) and renders a Claude one the same way: what you and
// Claude said in full, tool calls and results and attachments shortened, thinking left out.

interface ClaudeContent {
  type?: string;
  text?: string;
  name?: string;
  input?: unknown;
  content?: unknown;
}

interface ClaudeMessage {
  uuid?: string;
  parent_message_uuid?: string | null;
  sender?: string;
  text?: string;
  content?: ClaudeContent[];
  created_at?: string;
  attachments?: { file_name?: string; extracted_content?: string }[];
  files?: { file_name?: string }[];
}

export interface ClaudeConversation {
  uuid?: string;
  name?: string;
  created_at?: string;
  updated_at?: string;
  chat_messages?: ClaudeMessage[];
}

/** Whether an exported conversation is Claude.ai's (a message list) rather than ChatGPT's (a tree). */
export function isClaudeConversation(c: unknown): c is ClaudeConversation {
  return !!c && typeof c === 'object' && Array.isArray((c as ClaudeConversation).chat_messages) && !('mapping' in c);
}

const iso = (t: unknown): string | null => {
  if (typeof t !== 'string') return null;
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

/**
 * The branch shown last. Messages that name their parent are followed up from the newest one;
 * older exports list one branch in order.
 */
function currentBranch(messages: ClaudeMessage[]): ClaudeMessage[] {
  if (!messages.some((m) => m.parent_message_uuid)) return messages;
  const byId = new Map(messages.filter((m) => m.uuid).map((m) => [m.uuid!, m]));
  let leaf = messages[messages.length - 1];
  for (const m of messages) if ((iso(m.created_at) ?? '') >= (iso(leaf?.created_at) ?? '')) leaf = m;
  const path: ClaudeMessage[] = [];
  const seen = new Set<string>();
  for (let m = leaf; m && !seen.has(m.uuid ?? ''); m = m.parent_message_uuid ? byId.get(m.parent_message_uuid) : undefined) {
    seen.add(m.uuid ?? '');
    path.push(m);
  }
  return path.reverse();
}

function resultText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : '')).filter(Boolean).join('\n');
  return '';
}

/** Renders one exported Claude.ai conversation; null if nothing was said. */
export function renderClaudeConversation(c: ClaudeConversation): RenderedConversation | null {
  const id = String(c.uuid ?? '').trim();
  if (!id) return null;
  let redactions = 0;
  const red = (s: string) => {
    const r = redactSecrets(s);
    redactions += r.count;
    return r.text;
  };
  const lines: string[] = [];
  let lastRole = '';
  let messages = 0;
  let firstUser = '';
  const named = new Set<string>();
  const push = (heading: string, at: string | null, text: string) => {
    if (heading !== lastRole) {
      lines.push(`### ${heading}${at ? ` · ${at.slice(0, 16).replace('T', ' ')} UTC` : ''}`, '');
      lastRole = heading;
    }
    lines.push(text, '');
  };
  for (const m of currentBranch(c.chat_messages ?? [])) {
    const who = m.sender === 'human' ? 'You' : m.sender === 'assistant' ? 'Claude' : null;
    if (!who) continue;
    const at = iso(m.created_at);
    const said: string[] = [];
    const flushSaid = () => {
      const text = said.join('\n\n').trim();
      said.length = 0;
      if (!text) return;
      for (const rid of recordIdsIn(text)) named.add(rid);
      const shown = red(text);
      if (who === 'You' && !firstUser) firstUser = shown;
      push(who, at, shown);
    };
    const parts = Array.isArray(m.content) && m.content.length ? m.content : [{ type: 'text', text: m.text ?? '' }];
    let spoke = false;
    for (const p of parts) {
      if (!p || typeof p !== 'object') continue;
      if (p.type === 'text' && typeof p.text === 'string') {
        if (p.text.trim()) (said.push(p.text), (spoke = true));
      } else if (p.type === 'tool_use') {
        flushSaid();
        const input = typeof p.input === 'string' ? p.input : JSON.stringify(p.input ?? {});
        for (const rid of recordIdsIn(input)) named.add(rid);
        push('Tool', at, `**Tool: ${red(String(p.name ?? 'tool'))}** \`${red(truncate(red(input), EXPORT_LIMITS.toolInputMax)).replaceAll('`', "'")}\``);
      } else if (p.type === 'tool_result') {
        flushSaid();
        const out = resultText(p.content);
        if (!out.trim()) continue;
        for (const rid of recordIdsIn(out)) named.add(rid);
        const name = p.name ? ` (${red(String(p.name))})` : '';
        push('Tool', at, `> Result${name}: ${red(truncate(red(out), EXPORT_LIMITS.toolResultMax)).replaceAll('\n', '\n> ')}`);
      }
      // thinking and other kinds: left out
    }
    for (const a of m.attachments ?? []) {
      const name = red(String(a.file_name ?? 'attachment'));
      const extract = typeof a.extracted_content === 'string' ? a.extracted_content : '';
      for (const rid of recordIdsIn(extract)) named.add(rid);
      said.push(extract.trim() ? `*[attachment: ${name}]*\n> ${red(truncate(red(extract), EXPORT_LIMITS.toolResultMax)).replaceAll('\n', '\n> ')}` : `*[attachment: ${name}]*`);
      spoke = true;
    }
    for (const f of m.files ?? []) {
      said.push(`*[file: ${red(String(f.file_name ?? 'file'))}]*`);
      spoke = true;
    }
    flushSaid();
    if (spoke) messages++;
  }
  if (messages === 0) return null;
  const titleSource = (c.name ?? '').trim() || firstUser.split('\n')[0]!.replace(/^[#*`>\s]+/, '').slice(0, 90) || 'Claude conversation';
  const title = red(titleSource).slice(0, 200);
  const header = `# ${title}\n\n*Claude.ai conversation \`${red(id)}\` · from your data export*\n\n`;
  const { body, overflow } = finishBody(red(header + lines.join('\n')), named, red);
  return { id, title, body, created: iso(c.created_at), updated: iso(c.updated_at), messages, redactions, overflow };
}
