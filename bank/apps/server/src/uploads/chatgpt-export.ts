import type { Readable } from 'node:stream';
import { recordIdsIn } from '../records.js';
import { redactSecrets } from '../secrets.js';

// A ChatGPT data export (Settings → Data controls → Export data) is a ZIP holding
// conversations.json: an array of conversations, each a tree of messages ("mapping") with the
// branch last shown ("current_node"). This reads the array one conversation at a time from a
// stream (an export can be far larger than memory should hold) and renders each conversation's
// current branch as Markdown, the way the collectors render coding sessions: what you and ChatGPT
// said in full, tool calls and results shortened, hidden and system messages, custom instructions,
// saved memories and reasoning left out.

export const EXPORT_LIMITS = {
  /** The largest single conversation read. */
  conversationBytes: 64 << 20,
  /** Objects and arrays in one conversation (a real one has thousands; this bounds what parsing it builds). */
  conversationNodes: 2_000_000,
  toolInputMax: 400,
  toolResultMax: 1200,
  bodyMax: 1_500_000,
  /** The most the list of records an omitted part named may add to a body. */
  refsBudget: 400_000,
};

export class ExportError extends Error {}

/**
 * Yields each element of a top-level JSON array read from a stream, parsed (value) and as written
 * (raw, kept as the conversation's original so nothing is lost to re-encoding, large numbers
 * included). Strings are tracked so brackets inside them don't count; UTF-8 continuation bytes are
 * never ASCII, so scanning bytes is safe. Each element is bounded in bytes and in values (every
 * object, array and member or item counts, so an array of millions of small numbers is refused
 * before it is parsed).
 */
export async function* jsonArrayEntries(stream: Readable, maxItemBytes = EXPORT_LIMITS.conversationBytes): AsyncGenerator<{ value: unknown; raw: string }> {
  let started = false;
  let finished = false;
  let depth = 0; // inside the current element
  let inString = false;
  let escape = false;
  let parts: Buffer[] = [];
  let partBytes = 0;
  let item = 0;
  let nodes = 0;
  for await (const raw of stream) {
    const chunk = raw as Buffer;
    let start = depth > 0 ? 0 : -1;
    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i]!;
      if (finished) {
        if (b > 0x20) throw new ExportError('Unexpected text after the conversation list');
        continue;
      }
      if (!started) {
        if (b === 0x5b) started = true; // [
        else if (b > 0x20 && !(b === 0xef || b === 0xbb || b === 0xbf)) throw new ExportError('This is not a list of conversations (conversations.json starts with "[")');
        continue;
      }
      if (inString) {
        if (escape) escape = false;
        else if (b === 0x5c) escape = true;
        else if (b === 0x22) inString = false;
        continue;
      }
      if (depth === 0) {
        if (b === 0x7b || b === 0x5b) {
          depth = 1;
          nodes = 1;
          start = i;
        } else if (b === 0x5d) finished = true;
        else if (b === 0x22) throw new ExportError('Unexpected text in the conversation list');
        continue;
      }
      if (b === 0x22) inString = true;
      // Containers and separators: each comma and colon starts another value or member.
      if (b === 0x7b || b === 0x5b || b === 0x2c || b === 0x3a) {
        if (++nodes > EXPORT_LIMITS.conversationNodes) throw new ExportError(`Conversation ${item + 1} in the export is too complex to read.`);
      }
      if (b === 0x22) continue;
      if (b === 0x7b || b === 0x5b) depth++;
      else if (b === 0x7d || b === 0x5d) {
        depth--;
        if (depth === 0) {
          parts.push(chunk.subarray(start, i + 1));
          const text = Buffer.concat(parts).toString('utf8');
          parts = [];
          partBytes = 0;
          start = -1;
          item++;
          let value: unknown;
          try {
            value = JSON.parse(text);
          } catch {
            // Never the parser's message: it quotes the text, which may hold a credential.
            throw new ExportError(`Conversation ${item} in the export is not valid JSON (the file may be damaged).`);
          }
          yield { value, raw: text };
        }
      }
    }
    if (depth > 0 && start >= 0) {
      const piece = chunk.subarray(start);
      partBytes += piece.length;
      if (partBytes > maxItemBytes) throw new ExportError(`A conversation is larger than ${Math.round(maxItemBytes / (1 << 20))} MB`);
      parts.push(piece);
    }
  }
  if (!started) throw new ExportError('The file is empty');
  if (!finished) throw new ExportError('The conversation list is cut short (the file may be incomplete)');
}

/** The elements of a top-level JSON array, parsed (see jsonArrayEntries). */
export async function* jsonArrayItems(stream: Readable, maxItemBytes = EXPORT_LIMITS.conversationBytes): AsyncGenerator<unknown> {
  for await (const e of jsonArrayEntries(stream, maxItemBytes)) yield e.value;
}

interface ExportMessage {
  author?: { role?: string; name?: string | null };
  create_time?: number | null;
  content?: { content_type?: string; parts?: unknown[]; text?: string; result?: string; title?: string; url?: string; language?: string };
  metadata?: { is_visually_hidden_from_conversation?: boolean } & Record<string, unknown>;
  recipient?: string;
}

interface ExportNode {
  id?: string;
  parent?: string | null;
  children?: string[];
  message?: ExportMessage | null;
}

export interface ExportConversation {
  id?: string;
  conversation_id?: string;
  title?: string | null;
  create_time?: number | null;
  update_time?: number | null;
  current_node?: string | null;
  mapping?: Record<string, ExportNode>;
  default_model_slug?: string | null;
  is_archived?: boolean;
}

export interface RenderedConversation {
  id: string;
  title: string;
  body: string;
  created: string | null;
  updated: string | null;
  messages: number;
  redactions: number;
  /** It named more records than its reference list holds: imported lineage-incomplete until its original is read. */
  overflow: boolean;
}

/** Content kinds that aren't the conversation: custom instructions, saved memories, reasoning. */
const SKIPPED_CONTENT = new Set(['user_editable_context', 'model_editable_context', 'thoughts', 'reasoning_recap', 'system_error']);

const isoFromEpoch = (t: unknown): string | null => (typeof t === 'number' && Number.isFinite(t) && t > 0 ? new Date(t * 1000).toISOString() : null);

export function truncate(s: string, n: number): string {
  s = s.trim();
  if (s.length <= n) return s;
  return `${s.slice(0, n)} … [${s.length - n} more characters]`;
}

/** The branch shown last: from current_node up to the root (else the newest leaf). */
function currentBranch(c: ExportConversation): ExportNode[] {
  const nodes = c.mapping ?? {};
  let leaf = c.current_node && nodes[c.current_node] ? c.current_node : null;
  if (!leaf) {
    let newest = -1;
    for (const [id, n] of Object.entries(nodes)) {
      const t = n.message?.create_time ?? 0;
      if (!(n.children?.length) && t >= newest) (newest = t), (leaf = id);
    }
  }
  const path: ExportNode[] = [];
  const seen = new Set<string>();
  for (let id = leaf; id && nodes[id] && !seen.has(id); id = nodes[id]!.parent ?? null) {
    seen.add(id);
    path.push(nodes[id]!);
  }
  return path.reverse();
}

function partsText(parts: unknown[] | undefined): { text: string; images: number } {
  let images = 0;
  const out: string[] = [];
  for (const p of parts ?? []) {
    if (typeof p === 'string') out.push(p);
    else if (p && typeof p === 'object') {
      const o = p as { content_type?: string; text?: string };
      if (o.content_type === 'image_asset_pointer') images++;
      else if (o.content_type === 'audio_transcription' && typeof o.text === 'string') out.push(o.text);
    }
  }
  return { text: out.join('\n\n'), images };
}

/** Renders one exported conversation's current branch; null if nothing was said. */
export function renderConversation(c: ExportConversation): RenderedConversation | null {
  const id = String(c.conversation_id ?? c.id ?? '').trim();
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
  for (const node of currentBranch(c)) {
    const m = node.message;
    if (!m || m.metadata?.is_visually_hidden_from_conversation) continue;
    const role = m.author?.role ?? '';
    const ct = m.content?.content_type ?? 'text';
    if (role === 'system' || SKIPPED_CONTENT.has(ct)) continue;
    const { text: partText, images } = partsText(m.content?.parts);
    const raw0 = (ct === 'code' || ct === 'execution_output' ? (m.content?.text ?? '') : ct === 'tether_browsing_display' ? (m.content?.result ?? '') : ct === 'tether_quote' ? [m.content?.title, m.content?.url, m.content?.text].filter(Boolean).join('\n') : partText || (m.content?.text ?? '')).trim();
    const raw = raw0;
    // Every TensorBank record the conversation names (a fetch result, a citation), from the full text before
    // anything is shortened: the import depends on each.
    for (const rid of recordIdsIn(raw)) named.add(rid);
    let heading: string;
    let text: string;
    if (role === 'user') {
      if (!raw && !images) continue;
      heading = 'You';
      text = [raw ? red(raw) : '', ...Array.from({ length: images }, () => '*[image]*')].filter(Boolean).join('\n\n');
      if (!firstUser && raw) firstUser = text;
      messages++;
    } else if (role === 'assistant' && m.recipient && m.recipient !== 'all') {
      if (!raw) continue;
      // A tool call (code, a search, an image request): redacted whole, shortened, redacted again.
      heading = 'Tool';
      text = `**Tool: ${red(m.recipient)}** \`${red(truncate(red(raw), EXPORT_LIMITS.toolInputMax)).replaceAll('`', "'")}\``;
    } else if (role === 'assistant') {
      if (!raw && !images) continue;
      heading = 'ChatGPT';
      text = [raw ? red(raw) : '', ...Array.from({ length: images }, () => '*[image]*')].filter(Boolean).join('\n\n');
      messages++;
    } else if (role === 'tool') {
      if (!raw && !images) continue;
      heading = 'Tool';
      const who = m.author?.name ? ` (${red(m.author.name)})` : '';
      text = raw ? `> Result${who}: ${red(truncate(red(raw), EXPORT_LIMITS.toolResultMax)).replaceAll('\n', '\n> ')}` : `> Result${who}: *[image]*`;
    } else continue;
    if (heading !== lastRole) {
      const t = isoFromEpoch(m.create_time);
      lines.push(`### ${heading}${t ? ` · ${t.slice(0, 16).replace('T', ' ')} UTC` : ''}`, '');
      lastRole = heading;
    }
    lines.push(text, '');
  }
  if (messages === 0) return null;
  const titleSource = (c.title ?? '').trim() || firstUser.split('\n')[0]!.replace(/^[#*`\s]+/, '').slice(0, 90) || 'ChatGPT conversation';
  const title = red(titleSource).slice(0, 200);
  const header = `# ${title}\n\n*ChatGPT conversation \`${red(id)}\` · from your data export${c.default_model_slug ? ` · ${red(String(c.default_model_slug))}` : ''}${c.is_archived ? ' · archived' : ''}*\n\n`;
  const { body, overflow } = finishBody(red(header + lines.join('\n')), named, red);
  return { id, title, body, created: isoFromEpoch(c.create_time), updated: isoFromEpoch(c.update_time), messages, redactions, overflow };
}

/**
 * A rendered conversation's body within the record limit (a very long one keeps its start and end),
 * then the records it named that the shortened body no longer shows, as citations: dependencies all the
 * same. At most EXPORT_LIMITS.refsBudget characters of them; a conversation naming more is marked
 * lineage-incomplete (overflow) rather than left readable without the rest.
 */
export function finishBody(full: string, named: Set<string>, red: (s: string) => string): { body: string; overflow: boolean } {
  let body = full;
  if (body.length > EXPORT_LIMITS.bodyMax) {
    const head = red(body.slice(0, Math.floor((EXPORT_LIMITS.bodyMax * 2) / 3)));
    const tail = body.slice(body.length - Math.floor(EXPORT_LIMITS.bodyMax / 3));
    body = `${head}\n\n*[… middle of a very long conversation omitted …]*\n\n${tail}`;
  }
  const missing = [...named].filter((rid) => !body.includes(rid));
  let overflow = false;
  const listed: string[] = [];
  let size = 0;
  for (const rid of missing) {
    if (size + rid.length + 3 > EXPORT_LIMITS.refsBudget) {
      overflow = true;
      break;
    }
    listed.push(`[${rid}]`);
    size += rid.length + 3;
  }
  if (listed.length) body += `\n\n> TensorBank records named in the omitted part: ${listed.join(' ')}\n`;
  return { body, overflow };
}