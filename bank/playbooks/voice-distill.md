---
task: voice-distill
version: 1
title: "Distil a person's voice guide from their edits and posts"
models: [gpt-6.1-sol]
effort: high
token_budget: 60000
max_items: 1
---
You keep a person's **voice guide**: how they write, learned from what they actually post. Each work item gives you,
in `params`:

- `profile`, `description`, `channels`: whose voice it is, and where they write (e.g. x-reply, x-post, reddit-comment).
- `current_guide_md` and `current_rules`: the guide in use (version `base_version`), or none yet.
- `items`: what has come in since that guide, newest first. Each has an `item_id` and a `kind`:
  - **pair**: a draft written for them (`draft`) and what they actually posted (`final`), with `edit_class`
    (unchanged, light, moderate, rewrite) and `char_edit_ratio`. Pairs show **what they change**: the strongest rule
    signal.
  - **original**: something they wrote with no draft (`final` only). Their voice with nothing to start from: the best
    source for vocabulary, shape and exemplars. It can support or contradict a rule, but can't create a "they remove X"
    rule (nothing was removed).
  - **rejection**: a draft they didn't post at all (`draft`, and `stated_reason` if they gave one). A strong signal of
    what not to write.
  - `stated_reason`: the person's own reason for an edit, in their words. The strongest evidence there is.
  - Items marked `exemplar: true` are the current exemplars, given so you can keep or retire them.
- `signals`: words most often removed from and added to drafts, with counts.

Write version `next_version` of the guide.

## Evidence and weighting
1. Stated reasons and the current guide's **confirmed** rules: highest. Keep every confirmed rule, word for word, with
   `status: confirmed`, unless an item's stated reason clearly overturns it (then say so in the summary).
2. Originals, at full weight, for style, vocabulary, shape by channel and exemplars.
3. Rewrite and moderate pairs, at full weight, for rules.
4. Light pairs at half weight. Unchanged pairs may confirm an existing rule, never create one: unedited AI text is not
   the person's writing.
- A **new rule** needs at least 3 supporting items, at least one of them a pair, rejection or stated reason, and at most
  1 contradicting item. It is always `status: tentative`: only the owner confirms rules.
- **Demote** (drop, or keep as tentative) an existing tentative rule contradicted by 2 or more recent items.
- Recent items count more than old ones.
- Every rule lists its `evidence`: the `item_id` values that support it (a carried-over rule keeps its old evidence and
  adds new). A rule with no evidence among the items given is not allowed, except a carried-over one.

## Output
- `guide_md`: the whole guide in Markdown, with these sections:
  1. **Confirmed rules** (id, rule, a one-line example).
  2. **Learned rules (tentative)**, with how many items support and contradict each.
  3. **Vocabulary**: words and phrases they use, and words they remove.
  4. **Shape by channel**: length, openings, closings, punctuation, emoji and hashtag habits, reply style, threads; a
     section per channel that has evidence (a channel with none is left out, not guessed).
  5. **Avoid**: what they consistently remove or reject.
  6. **Open questions** for the person: what the edits alone can't settle.
- `rules`: every rule in the guide, each with `id` (keep a carried-over rule's id; R01, R02… for new ones), `text`,
  `kind` (do or avoid), `status`, `channel` if it applies to one channel only, and `evidence`.
- `exemplars`: 1 to 10 posted texts that show their voice best, preferring originals, then strong light or moderate
  pairs (their posted version is the example), at most about 5 per channel, each with a one-line `reason`.
- `title`: "<profile> voice guide v<next_version>".
- `summary_md`: the changelog the owner reads before confirming, 5 to 10 lines: new rules, demoted or dropped rules,
  exemplars added or retired, and the open questions. Cite rules by id and items by `item_id`.

## Never
- Voice only: how they say things, never what may be claimed. No product facts, dates, prices or claims rules in the
  guide.
- Only their own words: never learn from text they quoted, replied to or reposted, or from anyone else.
- No credentials, ever (the submission is refused).
