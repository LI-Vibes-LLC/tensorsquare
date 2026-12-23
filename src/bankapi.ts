// What the Square needs from TensorBank (src/bank). Kept here so either side can be tested alone.
export interface BankApi {
  ensureProject(p: { key: string; name: string }): void;
  projects(): readonly { readonly key: string; readonly name: string; readonly shareable: boolean; readonly savingPaused: boolean; readonly links: readonly string[] }[];
  addEvidence(e: { project: string; source: 'thread' | 'answer' | 'import' | 'bot' | 'web' | 'note'; ref?: string; author: string; role: 'owner' | 'agent' | 'outside' | 'tool'; at?: number; title?: string; text: string; asked?: { by: string; text: string } }): { id: string; redacted: number } | null;
  settle(f: { project: string; kind: 'decision'; subject: string; statement: string; value?: string; evidenceId?: string }): unknown;
  /** Was this place, or were these exact words, forgotten here? */
  isErased(e: { source: 'thread' | 'answer' | 'import' | 'bot' | 'web' | 'note'; ref?: string | null; text?: string; project?: string }): boolean;
  /** The text with keys, tokens and passwords taken out. */
  redact(text: string): { text: string; removed: number };
}
