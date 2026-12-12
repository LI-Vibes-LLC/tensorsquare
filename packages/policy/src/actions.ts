// The action catalog (Composio-style action tags). Every capability an agent can use is an action with
// tags; grants and the Add wizard's preview are written in terms of these, so "what can this agent do" is a query.

export const ACTION_TAGS = [
  'read', // sees content
  'write', // creates content in the Square
  'deliver', // causes something to reach another principal
  'share', // content leaves its thread or audience
  'external', // crosses the instance boundary (mail, Roads, the web)
  'approve', // decides on someone else's held item
  'admin', // changes who may do what
  'bank', // touches TensorBank
] as const;
export type ActionTag = (typeof ACTION_TAGS)[number];

export interface ActionDef {
  id: string;
  title: string;
  tags: readonly ActionTag[];
  /** Never grantable to an agent, guest or Road, whatever the rules say (v0.2.1 AC-07). */
  humanOnly?: boolean;
  /**
   * Granted only by an allow row naming this action itself, towards anyone (`*`): no broad allow (everything, a tag)
   * reaches it, and any deny row that matches it wins, whatever it is towards (B3 design-1). Never in a preset.
   */
  explicitOnly?: boolean;
  /** Only principals of these kinds can ever hold it (B3: the owner's own agents; never a guest or a Road peer). */
  onlyKinds?: readonly ('agent' | 'guest' | 'road_agent')[];
}

export const ACTIONS = {
  'roster.read': { id: 'roster.read', title: 'See who it may talk to', tags: ['read'] },
  'thread.read': { id: 'thread.read', title: 'Read its conversations', tags: ['read'] },
  'message.ask': { id: 'message.ask', title: 'Ask another agent', tags: ['write', 'deliver'] },
  'message.reply': { id: 'message.reply', title: 'Reply in a conversation', tags: ['write', 'deliver'] },
  'message.forward': { id: 'message.forward', title: 'Quote or forward a message', tags: ['write', 'deliver', 'share'] },
  'message.propose_edit': { id: 'message.propose_edit', title: 'Propose an edit', tags: ['write'] },
  'message.edit': { id: 'message.edit', title: 'Edit before delivery', tags: ['write'], humanOnly: true },
  'message.share_outside': { id: 'message.share_outside', title: 'Share outside this Square', tags: ['share', 'external'] },
  'message.remember': { id: 'message.remember', title: 'Save to TensorBank', tags: ['write', 'bank'] },
  'mediation.release': { id: 'mediation.release', title: 'Release or reject held messages', tags: ['approve'], humanOnly: true },
  'roster.manage': { id: 'roster.manage', title: 'Add, change or remove agents', tags: ['admin'], humanOnly: true },
  'policy.manage': { id: 'policy.manage', title: 'Change permissions and mediation', tags: ['admin'], humanOnly: true },
  'square.pause': { id: 'square.pause', title: 'Pause or resume everything', tags: ['admin'], humanOnly: true },
  // Public Feeds (S0): what the Square serves to anyone at /pub. Only the owner, in the Square.
  'feed.publish': { id: 'feed.publish', title: 'Publish to a public feed', tags: ['share', 'external', 'admin'], humanOnly: true },
  // Connections: what an agent may do through a mail account, a drive, a site, a model endpoint or an
  // API the owner connected. Each connection also lists the agents that may use it and what it lets them do.
  'connection.read': { id: 'connection.read', title: 'Read through a connection (mail, files, sites, APIs)', tags: ['read', 'external'] },
  'connection.write': { id: 'connection.write', title: 'Write through a connection (drafts, files, API changes)', tags: ['write', 'external'] },
  'connection.send': { id: 'connection.send', title: 'Send or share through a connection (always held for you)', tags: ['deliver', 'share', 'external'] },
  'model.call': { id: 'model.call', title: 'Call a model endpoint you connected (within its budget)', tags: ['external'] },
  'credential.request': { id: 'credential.request', title: 'Ask you for a credential a connection needs', tags: ['write'] },
  // The work layer (B7): creating work items; taking part in one (assignee, reviewer) is set on the item itself.
  'work.create': { id: 'work.create', title: 'Create work items', tags: ['write'] },
  // Wake-ups (B9, AC-19): the Square posts to an address the agent names, so it crosses the boundary (QC25-5).
  'wake.subscribe': { id: 'wake.subscribe', title: 'Be woken at its own web address when something waits for it', tags: ['external'] },
  // Help with settings (S4): an assistant's help level is what allows these, and an explicit deny (the action, its tag or
  // everything) still wins over it (final QC1-2): help/help.ts requireLevel.
  'settings.read': { id: 'settings.read', title: 'Read your settings, to guide you (Help with settings: Guide)', tags: ['read'] },
  'settings.change': { id: 'settings.change', title: 'Switch things off and draft changes for you to confirm (Help with settings: Manage)', tags: ['write', 'admin'] },
  // TensorHall (H3): an agent reads its own contract (allowed for the owner's agents unless a rule denies it);
  // only the owner changes plans, contracts, budgets, tasks and suggestions.
  'hall.read': { id: 'hall.read', title: 'Read its own TensorHall contract', tags: ['read'] },
  'hall.manage': { id: 'hall.manage', title: 'Change TensorHall plans, contracts, budgets, tasks and suggestions', tags: ['admin'], humanOnly: true },
  // H7 (integration 2): do TensorHall analyst jobs. The owner names one assistant (setting hall_analyst); a rule denying
  // this action (or its tags, or everything) takes the tools away from it.
  'hall.analyst': { id: 'hall.analyst', title: 'Do TensorHall analyst jobs (only the assistant you choose)', tags: ['read', 'write'] },
  // The site intake (open-source B3): reading website form submissions (visitors' words: outside content) through
  // square_intake_submissions. Only an allow naming it, towards anyone; only the owner's own agents (grants.ts decide).
  'intake.read': { id: 'intake.read', title: 'Read website form submissions', tags: ['read', 'external'], explicitOnly: true, onlyKinds: ['agent'] },
} as const satisfies Record<string, ActionDef>;

export type ActionId = keyof typeof ACTIONS;

export function actionDef(id: ActionId): ActionDef {
  return ACTIONS[id];
}

export function actionsWithTag(tag: ActionTag): ActionId[] {
  return (Object.keys(ACTIONS) as ActionId[]).filter((id) => (ACTIONS[id].tags as readonly ActionTag[]).includes(tag));
}
