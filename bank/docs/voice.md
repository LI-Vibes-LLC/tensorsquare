# Voice profiles

A voice profile is how one person writes, learned from what they actually post. Bots that draft for
them (Fenna, for example) record their drafts; later they read back what was posted and record that
too. TensorBank compares each post with the drafts, keeps the edits, and distils a style guide the
owner confirms. Drafters then ask for the guide before they write. Open it from **Voice** in the
sidebar.

TensorBank never reads from or posts to X, Reddit or anywhere else: the bots do that, and hand
TensorBank only the texts.

## Profiles and who may use them

Create a profile with a name, a description and its channels (x-reply, x-post, reddit-comment…).
Under **Settings**, list the bots that may use it: a **writer** records drafts and posts and may
read the guide; a **reader** may only read it. The owner's own apps (ChatGPT, Codex, Claude Code)
may always do both. **Pause** a profile to stop recording and distilling; drafters keep the last
confirmed guide.

## What bots record

- `tensorbank_voice_drafts`: a drafting run's drafts, each with its own `draft_key`, the channel and
  the guide version it was written with.
- `tensorbank_voice_posted`: the texts actually posted, read back. Each is matched to a draft: by
  the `draft_key` if the bot knows it, else by the post it replies to, else by similarity among the
  channel's open drafts of the last `window_days`. A match becomes a **pair** (draft and post, with
  how much was changed: unchanged, light, moderate or rewrite); no match is an **original**. A near
  miss is kept as an original marked **ambiguous** for the owner to settle in **Review**. Drafts the
  person turned down are recorded as **rejections**; posts since deleted stop being learned from. A post's id
  is its platform's (a channel's platform is its name up to the first -: x-reply and x-post are x), so the same
  id on two platforms names two posts; give a deleted post's channel with its id.

Leading @mentions and links are left out of every comparison. Texts that contain a credential are
refused.

## The guide

A distillation (task `voice-distill`, playbook `playbooks/voice-distill.md`, for ChatGPT, never
OpenRouter) reads the items since the current guide and proposes the next version: rules (each
citing the items behind it), vocabulary, shape by channel, what to avoid, exemplars and open
questions. It runs on Sundays when at least `min_items` new items came in, or from **Overview** →
**Distil now**. Every proposal waits for the owner: confirm it (editing the text or marking rules
confirmed first) or reject it. Only the owner confirms a rule; the AI's new rules are always
tentative.

## What drafters read

`tensorbank_voice` returns, in one call, the confirmed guide (confirmed rules first), the exemplars
closest to the channel, pillar and topic asked about, past edits that show what the person changes,
their own posts on the topic, and the recent edit metrics. It's voice only: never a source of facts
or claims.

## Review and metrics

**Review** lists ambiguous posts and the proposed guide. **Items** shows every draft, pair, original
and rejection, with a word diff for pairs; mark an item not to learn from, give the person's stated
reason, flag a claims problem, or make it an exemplar. **Overview** shows the median edit ratio,
the share of light or unchanged edits, the rewrite and rejection rates, and a weekly trend, overall
and per channel: as the guide improves, the edits should get lighter.
