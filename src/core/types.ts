// The contract between the parts. Change it only together with every part that uses it.

/** Who is calling, for anything reached over MCP. Made by src/connections.ts from a token, never from what a caller says. */
export interface Caller {
  kind: 'agent' | 'bot';
  connectionId: string;
  name: string;
  /** Project keys this caller may touch. An agent on this owner's own machines may have 'all', but still works in ONE project at a time. */
  projects: 'all' | readonly string[];
  /** The project this call is about. Null: only the "general" project. */
  project: string | null;
  /** The T3 Code task that is asking, when T3 told the connector. */
  task: { machine: string; threadId: string } | null;
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: object;
  /** memory: the four TensorBank tools. work: what your own agents do in the Square. reach: what a bot may bring in. */
  scope: 'memory' | 'work' | 'reach';
  /** Is there anything to do with it now? One that would only be refused is not listed: every tool costs every session its words. */
  when?(caller: Caller): boolean;
  /** How long one call may take, when it is not the usual. */
  ms?: number;
  /** It only reads. Apps that ask before a tool runs, or have a second model decide, are told so. */
  reads?: true;
  run(args: Record<string, unknown>, caller: Caller): unknown | Promise<unknown>;
  /** The same result as a few plain lines. An agent pays for every character it reads, so this goes out instead of the full record. */
  say?(result: any): string;
}

/** Something changed; the screen redraws the named parts. */
export type Topic = 'make' | 'share' | 'hear' | 'learn' | 'bank' | 'five' | 'night' | 'blocks' | 'loop' | 'github' | 'site' | 'tests' | 'packs' | 'settings';
export interface Bus {
  /** `alone`: only something small changed, such as when a task was last written to, and nothing else on the screen follows from it. */
  emit(topic: Topic, alone?: boolean): void;
}
