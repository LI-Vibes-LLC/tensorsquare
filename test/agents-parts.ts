// An agent of the owner, in a task of the stand-in T3 Code, reaching the Square through its real door.
import type { FakeThread } from '../src/demo/fake-t3.ts';
import { KEY, shop } from './square-parts.ts';
import type { TestContext } from 'node:test';

export interface Said { ok: boolean; text: string }
export async function door(t: TestContext, o: Parameters<typeof shop>[1] = {}) {
  const s = await shop(t, o), { t3, p, base } = s, connections = p.connections;
  /** A task the owner began by typing. `calls` asks as the agent in it. */
  const begin = async (title: string, first = 'Hello.', name = title) => {
    const th = t3.add({ title, projectId: 'p1' }, [['you', first]]);
    await p.hub.sync();
    return { ...as(connections.create({ name, kind: 'agent', projects: 'all' }), th), th };
  };
  const as = (c: { id: string; token: string }, th: FakeThread | string | null) => {
    const thread = typeof th === 'string' ? th : th?.threadId, rpc = async (method: string, params: object = {}) => (await (await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json', 'x-tensorbank-project': KEY, ...(thread ? { 'x-t3-thread-id': thread, 'x-tensorbank-machine': t3.environmentId } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as any;
    const call = async (tool: string, args: object): Promise<Said> => {
      const r = await rpc('tools/call', { name: tool, arguments: args });
      return r.error ? { ok: false, text: r.error.message } : { ok: !r.result.isError, text: r.result.content[0].text };
    };
    return {
      id: c.id, rpc, how: (question: string) => call('square_how', { question }), look: (what?: string, more: object = {}) => call('square_look', { ...(what ? { what } : {}), ...more }), do: (action: string, b?: object) => call('square_do', { action, ...(b ? { with: b } : {}) }), ticket: (ticket: string, more: object = {}) => call('square_do', { ticket, ...more }),
      tools: async () => ((await rpc('tools/list')).result.tools as { name: string }[]).map((x) => x.name),
    };
  };
  const ticketOf = (r: Said) => /Ticket: (act_\S+)/.exec(r.text)?.[1] ?? '';
  const says = (th: FakeThread, who: 'you' | 'agent', text: string, from = 'web') => t3.push(th, who, text, undefined, from);
  /** The line that the agent has to show the owner, as the Square gave it. */
  const lineOf = (r: Said) => /The Square looks whether it is there:\n(.+)\n/.exec(r.text)?.[1] ?? '';
  /** The agent shows the owner what would happen, and the owner answers. */
  const answers = (th: FakeThread, asked: Said | Said[], text: string) => { says(th, 'agent', `Here is what I would do:\n\n${[asked].flat().map((r) => `> ${lineOf(r)}`).join('\n')}\n\nMay I?`); says(th, 'you', text); };
  /** Exactly these rights, whatever was set before. */
  const rights = async (r: object) => { p.settings.set({ agentRights: {} }); const x = await s.post('rights/set', { patch: r }); if (x.status !== 200) throw new Error(JSON.stringify(x)); };
  return { ...s, connections, begin, as, ticketOf, says, lineOf, answers, rights };
}
