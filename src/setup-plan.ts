// One plan, one "go". Before an agent changes anything on a machine, the owner reads all of it at once: what the agent does, with every line that needs sudo as it will be run,
// what only the owner can do, and what stays off. Their go covers exactly the lines that stood there. A line that comes out differently is asked for by itself.
// The installer says the same before anything is here (`install.sh --plan`), in the same sentences: test/setup-plan.test.ts holds the two together.

/** One thing in the plan. `lines`: what is run for it, word for word. */
export interface Part { who: 'agent' | 'owner' | 'off'; say: string; lines?: string[] }
export const FOR_AGENT = 'For your agent, after the go: tensorsquare setup skip';
/** The last line of a plan is for the agent alone: what to put away once the owner said go. The steps are named here, as they were in the plan that was read, and not worked out anew later. */
export const after = (steps: string[]): string => (steps.length ? `(${FOR_AGENT} ${steps.join()})` : '');

export const SAY = {
  keep: 'Keeps it running after you log out:',
  open: 'Opens it for your phone and laptop, inside your private Tailscale network:',
  up: 'Switches Tailscale on, which shows you a page to sign in if it needs that, and opens TensorSquare for your phone and laptop, inside your private Tailscale network:',
  t3: 'Opens T3 Code for them in the same way, so that you can approve the connection from there (leave this out if you open T3 Code another way):',
  memory: 'Gives your agents in T3 Code the shared memory.',
  rules: 'Reads the CLAUDE.md and AGENTS.md in your projects and shows you up to seven rules. Only the ones you say yes to count.',
  link: 'Open one link. It signs your browser in and goes on to T3 Code, where you choose what TensorSquare may do.',
  linkOnly: 'Open one link. It signs your browser in.',
  asleep: 'Start T3 Code here. It is installed and does not answer, and TensorSquare is connected to it while it runs.',
  key: 'Put the key of your backups into your password manager. It never goes through the chat.',
  proof: 'Ask a new task what it knows about how you work. When it names your rules, it is done.',
  shut: 'Closes it to the internet, so that only your private Tailscale network reaches it:',
  silent: 'Tailscale is here and does not say what it serves, so no address is set up for your phone. “tailscale serve status” shows why.',
  full: 'Tailscale is here, but 443, 8444, 8445 and 8446 all serve something else. TensorSquare needs one of them for your phone.',
  noProof: 'Seeing it work needs an agent that has the memory. For one in a terminal, Settings has one line under Add an agent.',
  nights: 'Nothing works by itself at night, and a new version waits for your press.',
  noService: 'This machine has no background service, so TensorSquare runs only as long as somebody keeps it running.',
  noPhone: 'It opens on this machine only. With Tailscale here and on your phone, the phone gets in too.',
  noMemory: 'Agents outside T3 Code get the memory with one line from Settings.',
  noT3: 'No T3 Code was found here. TensorSquare works without it, for agents in a terminal.',
  go: 'Say “go”, or what should be different.',
} as const;
export const HEADS = { agent: 'Your agent', owner: 'You', off: 'Stays off, or as it is' } as const;

/** The whole plan as the owner reads it, or null when there is nothing left to say go to. The same sentence twice is one. */
export function asPlan(parts: Part[]): string | null {
  const of = (who: Part['who']) => parts.filter((p, i) => p.who === who && parts.findIndex((q) => q.who === who && q.say === p.say && String(q.lines) === String(p.lines)) === i);
  if (!of('agent').length && !of('owner').length && !of('off').length) return null;
  const lines = (p: Part, pad: string) => (p.lines ?? []).map((l) => `\n${pad}  ${l}`).join('');
  return [
    ...(of('agent').length ? [`${HEADS.agent}\n${of('agent').map((p, i) => ` ${i + 1}. ${p.say}${lines(p, '    ')}`).join('\n')}`] : []),
    ...(of('owner').length ? [`${HEADS.owner}\n${of('owner').map((p) => ` - ${p.say}`).join('\n')}`] : []),
    ...(of('off').length ? [`${HEADS.off}\n${of('off').map((p) => ` - ${p.say}`).join('\n')}`] : []),
    ...(of('agent').length || of('owner').length ? [SAY.go] : []),
  ].join('\n\n');
}
