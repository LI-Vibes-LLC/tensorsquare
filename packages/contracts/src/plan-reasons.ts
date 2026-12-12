// The ChatGPT plan's reasons (B2 consult 4): every state the plan can stop on or report, with the card's one sentence
// and at most one action. The server's PlanError states, the worker's blocker and the card's status line all type
// against this table, so a state without a sentence can't be written (a property test checks every one is reachable on
// the card). `{model}` and `{cap}` are filled in by the card.
//
// One rule (class U, closed at the post-merge text pass): a reason speaks only about the plan, never about an ask. An ask
// may wait, end or never have started whatever the reason; its own outcome line says which (QC-b4-1, b4-rc-22, b4-rc-24).

export const PLAN_REASONS = {
  signed_out: { tone: 'info', text: 'Not signed in to your ChatGPT plan: sign in below to use it.', action: null },
  confirm: { tone: 'info', text: 'Waiting for you to confirm which ChatGPT account to use, below.', action: null },
  cancelled: { tone: 'info', text: 'The sign-in was cancelled.', action: 'signin' },
  not_enabled: { tone: 'warn', text: 'Plan use isn’t enabled for this sign-in. Enable it in ChatGPT, then sign in again.', action: 'usage' },
  usage_limit: { tone: 'warn', text: 'Your plan’s usage limit for TensorSquare is reached, so plan calls pause.', action: 'usage' },
  not_eligible: { tone: 'warn', text: 'This ChatGPT account can’t use its plan in other apps, so TensorSquare can’t use it.', action: null },
  sign_in_again: { tone: 'warn', text: 'ChatGPT ended this sign-in. Sign in again.', action: 'signin' },
  renew_refused: { tone: 'warn', text: 'OpenAI refused to renew this sign-in, so TensorSquare stopped using it. Sign in again.', action: 'signin' },
  signin_unavailable: { tone: 'info', text: 'OpenAI was unavailable during this sign-in, so it didn’t finish. Sign in again in a few minutes.', action: 'signin' },
  unavailable: { tone: 'info', text: 'OpenAI is unavailable right now, so plan calls pause.', action: null },
  blocked: { tone: 'warn', text: 'OpenAI refused the plan here (a policy or region limit), so plan calls pause.', action: null },
  unsupported: { tone: 'info', text: 'OpenAI doesn’t support that request with the plan.', action: null },
  model_refused: { tone: 'warn', text: 'Your ChatGPT plan doesn’t offer {model} here. Choose another model below; plan calls pause until you do.', action: null },
  route_closed: { tone: 'warn', text: 'OpenAI may have closed the Codex route, so plan calls pause. Consider the official route.', action: null },
  cap: { tone: 'info', text: 'At most {cap} plan calls an hour: plan calls pause until the next hour.', action: null },
  no_model: { tone: 'warn', text: 'Choose a model for your ChatGPT plan below; plan calls pause until you do.', action: null },
  failed: { tone: 'warn', text: 'Something went wrong with the plan, so plan calls pause for a few minutes.', action: null },
} as const satisfies Record<string, { tone: 'info' | 'warn'; text: string; action: 'signin' | 'usage' | null }>;

export type PlanReason = keyof typeof PLAN_REASONS;

/** The sentence for a reason, its placeholders filled. */
export function planReasonText(r: PlanReason, fill: { model?: string | null; cap?: number }): string {
  return PLAN_REASONS[r].text.replace('{model}', fill.model ?? 'that model').replace('{cap}', String(fill.cap ?? ''));
}
