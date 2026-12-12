// History's events in plain words. History names each event by a code ("handoff.returned", "mediation.released"): the
// screens that list events (Activity, an agent's Activity, a hand-off's History) say what happened instead, the ones met
// every day by a phrase of their own, the rest by the code spelt out ("Road: paused by peer"). The code itself stays one
// step away (an event's Details), for anyone matching it against an export.

const EVENT_WORDS: Record<string, string> = {
  'message.submitted': 'Message sent',
  'mediation.released': 'Approved by you',
  'mediation.release_aborted': 'Approval stopped: it could not be sent',
  'mediation.rejected': 'Rejected by you',
  'delivery.pushed': 'Sent to the agent',
  'delivery.read': 'Read by the agent',
  'delivery.failed': 'Delivery failed',
  'delivery.answer_refused': 'An answer was refused',
  'thread.read': 'Conversation read',
  'handoff.opened': 'Hand-off opened by the agent it was handed to',
  'handoff.returned': 'Hand-off handed back',
  'request.canceled': 'Request cancelled',
  'request.expired': 'Request expired',
  'principal.added': 'Agent added',
  'principal.updated': 'Agent changed',
  'principal.removed': 'Agent removed',
  'principal.key_rotated': 'Agent given a new key',
  'principal.help_level': 'Help with settings changed',
  'policy.mediation_set': 'Mediation changed',
  'square.paused': 'Everything paused',
  'square.resumed': 'Everything resumed',
  'square.emergency_stop': 'Emergency stop',
  'owner.signed_in': 'You signed in',
  'owner.created': 'Your account was made',
  'history.verified': 'History checked',
  'card.drafted': 'Changes drafted for you',
  'card.confirmed': 'Drafted changes made by you',
  'card.declined': 'Drafted changes declined by you',
  'assistant.switched_off': 'Switched off by an assistant',
  'assistant_change.undone': 'An assistant’s change undone by you',
  'agent_change.undone': 'An agent’s change undone by you',
  'feed.created': 'Public feed made',
  'feed.publishing': 'Feed item about to be published',
  'feed.published': 'Feed item published',
  'feed.publish_aborted': 'Feed item not published after all',
  'feed.blocked': 'Feed item blocked by a rule',
  'feed.updated': 'Public feed changed',
  'feed.deleted': 'Public feed deleted',
  'feed.website_update_starting': 'Website update about to be started',
  'feed.website_update': 'Website update after a feed published',
  'feed.website_update_changing': 'Website update settings about to change',
  'feed.website_update_changed': 'Website update settings changed',
  'feed.website_update_change_aborted': 'Website update settings not changed after all',
  'feed.website_token_storing': 'Website update token about to be stored',
  'feed.website_token_store_aborted': 'Website update token not stored after all',
  'feed.website_token_stored': 'Website update token stored',
  'feed.website_token_removed': 'Website update token removed',
  'helper.created': 'Desktop helper key made',
  'intake.created': 'Website form added',
  'intake.changed': 'Website form changed',
  'intake.key_made': 'Website form key made',
  'intake.key_revoked': 'Website form key revoked',
  'intake.removed': 'Website form removed',
  'intake.submission_received': 'Website form submission received',
  'intake.submission_deleted': 'Website form submission deleted',
  'intake.exported': 'Website form submissions exported',
  'intake.held_releasing': 'Releasing held website form submissions',
  'intake.held_released': 'Website form submissions released after a restore',
  'intake.held_release_aborted': 'Release of held website form submissions stopped',
  'intake.held_deleted': 'Website form submissions deleted after a restore',
  'intake.restored': 'Website forms reset by a restore (keys voided, submissions held, reading taken away)',
  'intake.export_interrupted': 'Website form export interrupted (not complete)',
  'intake.forms_read_by_agent': 'Website forms listed by an agent',
  'intake.read_by_agent': 'Website form submissions read by an agent',
  'plan.assistant_added': 'ChatGPT plan: built-in assistant added',
  'plan.signed_in': 'Signed in to your ChatGPT plan',
  'plan.signed_out': 'Signed out of your ChatGPT plan',
  'plan.sign_in_imported': 'ChatGPT plan sign-in moved here from your computer',
  'plan.sign_out_asked': 'Sign-out of your ChatGPT plan asked',
  'plan.settings_changed': 'ChatGPT plan settings changed',
  'plan.run_asked': 'ChatGPT plan asked to do items now',
  'plan.model_calling': 'TensorBank work sent to your ChatGPT plan',
  'intake.retention_applied': 'Old website form submissions deleted',
  'helper.revoked': 'Desktop helper key revoked',
  'helper.run_started': 'Desktop helper started an agent',
  'helper.run_ended': 'Desktop helper run ended',
  'schedule.fired': 'Schedule due',
  'schedule.created': 'Schedule added',
  'schedule.changed': 'Schedule changed',
  'schedule.deleted': 'Schedule deleted',
  'wake.subscribed': 'Wake address set',
  'wake.renewed': 'Wake address renewed',
  'wake.ended': 'Wake address ended',
  'work.created': 'Work item made',
  'work.started': 'Work item started',
  'work.result_submitted': 'Result submitted',
  'work.reviewed': 'Result reviewed',
  'work.accepted': 'Result accepted',
  'oauth.granted': 'App signed in',
  'oauth.revoked': 'App signed out',
  'backup.created': 'Backup made',
  'backup.unverified': 'Backup didn’t verify',
  'export.created': 'Export made',
  'vault.entry_requested': 'Credential asked for',
  'vault.secret_set': 'Credential entered',
  'connect.requested': 'Request to connect received',
  'connect.approved': 'Request to connect approved',
  'connect.declined': 'Request to connect declined',
  'hall.settings_changed': 'TensorHall switched on or off',
  'hall.layout_changed': 'TensorHall map arranged',
  'hall.layout_reset': 'TensorHall map layout reset',
  'hall.finding_snoozed': 'TensorHall finding snoozed',
  'hall.finding_dismissed': 'TensorHall finding dismissed',
  'hall.finding_reopened': 'TensorHall finding opened again',
  'hall.anti_job_added': 'Anti-job added',
  'hall.anti_job_removed': 'Anti-job removed',
  'hall.thresholds_changed': 'TensorHall check limits changed',
  // TensorHall's bench (H4).
  'hall.task_saved': 'Bench task saved',
  'hall.task_archived': 'Bench task archived',
  'hall.runs_queued': 'Test runs queued',
  'hall.run_started': 'Test run started',
  'hall.run_ended': 'Test run ended',
  'hall.run_canceled': 'Test run stopped',
  'hall.run_graded': 'Test run graded',
  'hall.judge_set': 'Bench judge chosen',
  'hall.thread_marked': 'Conversation marked for TensorHall',
  'hall.failure_changed': 'Failure named',
  'hall.failure_removed': 'Failure taken off the list',
  'hall.note_changed': '“Good at” note set',
  'hall.note_removed': '“Good at” line removed',
  'hall.bench_effect_stopped': 'A change asked for in a test run, never carried out',
  // TensorHall H5.
  'hall.comparison_queued': 'Comparison queued',
  'hall.comparison_canceled': 'Comparison stopped',
  'hall.billing_set': 'Agent’s billing type set',
  'hall.usage_reported': 'An agent reported what it used (its own claim)',
  // TensorHall H7.
  'hall.analyst_set': 'TensorHall’s analyst chosen',
  'hall.job_taken': 'The analyst took a job',
  'hall.job_submitted': 'The analyst returned a job',
  'hall.job_rejected': 'An analyst’s result was refused',
  'hall.job_canceled': 'An analyst job cancelled',
  'hall.dollar_budget_set': 'TensorHall’s dollar budget set',
  'hall.experiment_started': 'Experiment started',
  'hall.experiment_candidates': 'Experiment ideas tried or dropped',
  'hall.experiment_stopped': 'Experiment stopped',
  'hall.experiment_done': 'Experiment ended',
  'hall.suggestion_applied': 'TensorHall suggestion applied',
  'hall.suggestion_undone': 'TensorHall suggestion undone',
  'hall.suggestion_snoozed': 'TensorHall suggestion put off',
  'hall.suggestion_never': 'TensorHall suggestion: never again',
  'hall.suggestion_benched': 'TensorHall suggestion tried on the bench',
};

/** What a code's first part is called on the screens. */
const SUBJECT: Record<string, string> = {
  principal: 'Agent',
  owner: 'Your account',
  mediation: 'Held message',
  policy: 'Permissions',
  square: 'Square',
  oauth: 'App sign-in',
  vault: 'Vault',
  handoff: 'Hand-off',
  bank: 'TensorBank',
  helper: 'Desktop helper',
  connect: 'Request to connect',
  presence: 'Presence',
  agent_change: 'Agent’s change',
  assistant_change: 'Assistant’s change',
  hall: 'TensorHall',
};

/** Events whose words depend on how they ended (QC1-9): a check that found problems, a schedule's run skipped or missed,
 * said as such; anything else, or an event without its payload, by the type's own words. */
function outcomeWords(type: string, payload: unknown): string | null {
  const p = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
  if (!p) return null;
  if (type === 'hall.settings_changed') return p.hall === 'on' ? 'TensorHall switched on' : p.hall === 'off' ? 'TensorHall switched off' : null;
  if (type === 'history.verified') return p.ok === true ? 'History verified' : p.ok === false ? 'History checked: problems found' : null;
  if (type === 'schedule.fired') return p.state === 'sent' ? 'Schedule ran' : p.state === 'skipped' ? 'Schedule run skipped' : p.state === 'missed' ? 'Schedule run missed' : null;
  return null;
}

/** An event's code, as what happened ("Hand-off handed back"; a code with no phrase of its own, spelt out: "Road: paused
 * by peer"). With its payload, as it ended where that matters ("History checked: problems found"). */
export function eventWords(type: string, payload?: unknown): string {
  const ended = outcomeWords(type, payload);
  if (ended) return ended;
  const own = EVENT_WORDS[type];
  if (own) return own;
  const [head = '', ...rest] = type.split('.');
  const subject = SUBJECT[head] ?? head.charAt(0).toUpperCase() + head.slice(1).replace(/_/g, ' ');
  const what = rest.join(' ').replace(/_/g, ' ');
  return what ? `${subject}: ${what}` : subject;
}

/** A conversation's title as the screens write it: one that a hand-off began is titled "Handoff: …" by the tools that
 * made it; the Square calls it a hand-off everywhere. */
export const threadTitle = (title: string): string => title.replace(/^Handoffs?:/i, 'Hand-off:');

// An agent's status has three parts, never mixed, each with its own words, the same wherever it is shown, in the Square
// and in TensorBank (bank/apps/web/src/square/square.tsx writes the first two the same way):
//  - whether it may work at all, the owner's switch: "Enabled" or "Disabled";
//  - whether it has reached the Square: "Connected" (with when it was last seen), "Signed in, hasn’t called yet" (an
//    app signed in as it on the sign-in page, and nothing has come from it since) or "Not connected yet";
//  - what it says it is doing, its own claim: "Says it is working", "Says it needs you", or nothing lately.

/** Whether an agent may work at all, in the words of the control that changes it (Disable, Enable). */
export const ALLOWED_WORDS: Record<string, string> = { active: 'Enabled', disabled: 'Disabled', removed: 'Removed' };

/** Whether an agent has reached the Square, by when it was last seen; one an app has signed in as, without a call since,
 * is said as that (the owner has just allowed it: "Not connected yet" read as if that had failed). */
export const connectionWords = (lastSeen: string | null | undefined, signedIn = false): string => (lastSeen ? 'Connected' : signedIn ? 'Signed in, hasn’t called yet' : 'Not connected yet');

const SAYS: Record<string, string> = { working: 'it is working', needs_you: 'it needs you', done: 'it is done', idle: 'it is idle' };

/** What an agent says it is doing, as a clause after its name ("says it is working"); a claim it hasn't renewed lately,
 * or a state with no words here, is "hasn’t said lately". */
export const saysWords = (state: string): string => (SAYS[state] ? `says ${SAYS[state]}` : 'hasn’t said what it is doing lately');

/** What a new agent may do until the owner changes it on its page (the Square's default rules, packages/policy
 * DEFAULT_AGENT_RULES, in plain words): said wherever a new agent is about to be made, so "a new agent's access" is
 * never left to guess. */
export const NEW_AGENT_ACCESS = 'see who is in your Square, read the conversations it is in, ask your other agents and you, reply, and suggest edits';
/** What a new agent doesn't have, said after what it has. */
export const NEW_AGENT_LIMITS = 'It can’t use any connection (a site, a model, an API) until you allow that one, and it never approves, pauses or changes permissions.';

// ---- One wording per concept (hill climb 2, c5) -------------------------------------------------------------------------

/** The AI apps the setup prompt connects, named once: Agents, the palette and the Add-an-agent dialog all say this list. */
const SETUP_APP_NAMES = ['ChatGPT', 'Claude', 'Grok', 'Cursor', 'Claude Code', 'Codex'];
const listed = (names: string[], last: string) => `${names.slice(0, -1).join(', ')} ${last} ${names.at(-1)}`;
/** "ChatGPT, Claude, Grok, Cursor, Claude Code or Codex". */
export const SETUP_APPS_OR = listed(SETUP_APP_NAMES, 'or');
/** "ChatGPT, Claude, Grok, Cursor, Claude Code and Codex". */
export const SETUP_APPS_AND = listed(SETUP_APP_NAMES, 'and');
/** Which way an agent that runs in a terminal takes, said the same on Agents and on Settings › Desktop helper. */
export const TERMINAL_AGENTS_SAY = 'Claude Code and Codex connect with the setup prompt, like any other app. The desktop helper only starts them on your computer, with a key of its own.';

/** Assistant or bot: the one choice made for good when an agent is added. One label and one description each, on the
 * sign-in page and in the Add-an-agent dialog alike. */
export const ROLE_WORDS: Record<'assistant' | 'bot', { label: string; says: string }> = {
  assistant: { label: 'Assistant', says: 'One of your own AI apps, working as you would. It reads your TensorBank memory, does its AI work, and helps with settings if you allow it.' },
  bot: { label: 'Bot', says: 'An automated agent with narrower rights. In TensorBank it reads only what you allow, never what another agent saved, and it never helps with settings.' },
};
/** Said with the choice, wherever it is made. */
export const ROLE_FOREVER = 'This can’t be changed later.';

/** Who runs an agent, by the company's name. The Square keeps a short id ("openai", "xai"); the screens say the name. */
const VENDOR_NAMES: Record<string, string> = { openai: 'OpenAI', anthropic: 'Anthropic', xai: 'xAI', google: 'Google', cursor: 'Cursor', local: 'Local', nous: 'Nous', mistral: 'Mistral', openrouter: 'OpenRouter', meta: 'Meta', microsoft: 'Microsoft', github: 'GitHub', perplexity: 'Perplexity', deepseek: 'DeepSeek' };
export const vendorName = (id: string | null | undefined): string => {
  const v = (id ?? '').trim();
  return VENDOR_NAMES[v.toLowerCase()] ?? (/^[a-z]/.test(v) ? v.charAt(0).toUpperCase() + v.slice(1) : v);
};

/** A sentence the Square wrote that names a company by its id (why a message is held, a drafted change's name), with the
 * company's name instead: "It crosses from Anthropic to xAI", "Add a bot, Release Watcher (xAI)". */
export function vendorWords(text: string): string {
  return text
    .replace(/\b(crosses from) (an unknown vendor|[a-z0-9-]+(?:\.[a-z0-9-]+)*) to (an unknown vendor|[a-z0-9-]+(?:\.[a-z0-9-]+)*)/, (_m, lead: string, a: string, b: string) => `${lead} ${a.includes(' ') ? a : vendorName(a)} to ${b.includes(' ') ? b : vendorName(b)}`)
    .replace(/\b(Both run on) ([a-z0-9-]+(?:\.[a-z0-9-]+)*)/, (_m, lead: string, a: string) => `${lead} ${vendorName(a)}`)
    .replace(/\((openai|anthropic|xai|google|cursor|local|nous|mistral|openrouter)\)/g, (_m, a: string) => `(${vendorName(a)})`)
    .replace(/\ba (API|SSH|AWS|OpenAI|Anthropic|access)\b/g, 'an $1');
}
