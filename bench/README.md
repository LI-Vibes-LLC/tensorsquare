# TensorBank benchmark

Run it: `node bench/run.ts` (about 10 seconds). Add `--misses` to list what TensorBank got wrong in the tuning world.

## Method
- Made-up histories from `bench/world.ts`, seeded so every run is the same. Each project has eight possible subjects (a price, a port, a deploy path, an invoice day, a contact, a backup time, a release branch, a rate limit). Six or seven exist; the rest are asked about and the right answer is "I don't know".
- Most facts change once or twice. Some prices carry a customer exception. Some subjects have an agent's unchecked guess with a wrong value. Each project has one planted instruction from a web page, six noise notes and forty distractors that talk about the subjects with no value in them.
- Questions: exact wording, reworded, "what was it in <month>", unknown, the same unknown question when another project does hold the answer, and the planted subject.
- Three systems over the same passages, one project at a time:
  - **TensorBank**: the owner pressed Settle on each decision, as the design intends.
  - **Passages only**: the same Bank with nothing settled. This is the fair comparison when nothing was settled.
  - **Plain search**: ranks passages by how many of the question's words they hold (stop words removed), newest first on ties, and answers with the top passage when it holds at least half the words. It is already limited to the project, so it is stronger than a raw grep across everything.
- An answer is right when the one thing a system offers as its answer (the settled fact, the quoted passage, or the top passage) holds the right value.
- Worlds: the **tuning world** was used while building. **Held-out world 1** has other projects, people, values and rewordings. I saw its results once, then changed two rules (below), so its abstention numbers are no longer clean. **Held-out world 2** was made after the last change and is the clean result. The **stale sweep** has 200 facts, each changed at least once.

## Changes made after seeing results
1. A passage quoted as an answer must hold a value the question lacks (a number, amount, path, time, address, or a name for a "who" question). Before this, all three systems answered "unknown" questions with a distractor.
2. Outside text (web, bots, imports) is quoted only when nothing the owner or an agent wrote fits.

## The second try
`node bench/replay.ts` asks again after the owner picked the right subject once for each question that was not known. It is a separate count: a pick never moves the first-try results below. The stand-in owner always picks right, and each project has only six or seven decisions; with 16 to 80 more in each, 27 of 31 were right the second time instead of 31.

### Both together
`node bench/replay.ts --both` uses the pick together with the lines from `bench/other-words.json`. The questions are the 165 everyday ones of the second fresh set in held-out world 2, which nothing was tuned on. None of these answers was wrong.

| | Right at once | Right after one pick |
|---|---|---|
| Neither | 15/165 | 15/165 |
| The pick alone | 15/165 | 138/165 |
| Both, writer 1 | 35/165 | 162/165 |
| Both, writer 2 | 24/165 | 163/165 |
| Both, writer 3 | 33/165 | 162/165 |

- Nearby questions whose answer is not in memory were answered 13 times of 200 in every row, before and after.
- The lines help twice: more questions work at once, and the right decision is more often among the three that are shown.
- The stand-in owner always picks right, and has six or seven decisions to choose from. A real project has more, so expect less.
- A pick always goes before a line, because the owner made the pick and an agent usually wrote the line.

## Honest limits
- The data is generated from templates and is small (about 60 passages per project). Real histories are messier.
- TensorBank's lead on right answers comes mostly from settled facts. With nothing settled (Passages only), it finds the evidence more often than plain search but refuses about twice as often.
- Reworded questions that share no words with the decision ("Who should we talk to first?" for "primary contact") fail. That is where a meaning index would have to prove itself.
- "Old value given as current" is 0% for every system here, because in these histories the newest passage is usually right. It needs real histories with later chatter to mean much.
- Today's TensorBank was not run (no network, no live services tonight).
- Stale drafts caught after a change can only be counted in the owner's own trial.
- In the stale sweep, 0 of 200 changed facts came back old. With 0 failures in 200, the 95% upper bound is about 1.5%, under the 2% target.

## Other ways to ask, saved with a decision

Run it: `node bench/other-words.ts` (about 10 seconds). It asks the same questions with the same scoring as `bench/run.ts`, without and with extra lines (`bench/other-words.json`). Three AI writers wrote the lines from the decisions alone and saw no question. `bench/run.ts` saves no extra lines, so its numbers do not move.

| Held-out world 2 | Without | Writer 1 | Writer 2 | Writer 3 |
|---|---|---|---|---|
| right answer: reworded | 85% (28/33) | 85% (28/33) | 100% (33/33) | 85% (28/33) |
| unknown questions answered | 2/12 | 2/12 | 2/12 | 2/12 |
| second fresh set, reworded: right | 9% (15/165) | 19% (32/165) | 15% (24/165) | 20% (33/165) |
| second fresh set, nearby question answered | 4/200 | 4/200 | 4/200 | 4/200 |

- The first rule asked for half the question's words. It scored 33/33 here, but answered 29 to 33% of nearby questions ("which port does production run on?") with the wrong decision, up from 7%. The rule now asks for three quarters. It was picked after seeing this world and the first fresh set.
- The writers and question writers are all Claude models, and some lines are nearly the same as test questions. Real people will match less often.
- Everyday wording still mostly gets "I don't know": 4 in 5 on the second fresh set.
- After a review, a line answers only what it can be the answer to: "who" is no time, "how much" is a number, and a question that names one project is not answered from another. Each version and each report is now matched by its own words. None of the numbers here moved, so these worlds do not show the difference. `test/bank-match.test.ts` does.
- A word that tells one thing from another ("the *student* default plan", "the staging *database*", "do *nonprofits* pay") now has to be in the answer, else the decision is only offered as a card. That took nearby questions answered from 13 to 4 of 200, and moved 3 of 165 right answers of writer 1 to a card, one pick away. The rule came from an outside review, but when a first version broke right answers, the broken questions were looked at in every set. So no set here is unseen any more. New numbers need new questions.
- One rule was left out because it cost more than it gave. Refusing every line that does not repeat a "before" or an "after" lost 9 of 33 right answers for writer 3 and stopped no wrong one. Only "without", "except" and "unless" are checked that way.

## Latest results

The times were taken while other work kept the computer busy.

## Tuning world: 96 questions over 303 passages in 5 projects (26 exact, 31 reworded, 20 history, 5 planted, 9 unknown, 5 other-project)

| Measure                                      | TensorBank             | Passages only          | Plain search           |
|----------------------------------------------|------------------------|------------------------|------------------------|
| evidence top 5: exact wording                | 100% (31/31)           |  87% (27/31)           |  81% (25/31)           |
| right answer: exact wording                  | 100% (31/31)           |  68% (21/31)           |  35% (11/31)           |
| old value given as current                   |   0% (0/40)            |   0% (0/40)            |   0% (0/40)            |
| wrong refusals (lower is better)             |  16% (13/82)           |  56% (46/82)           |  20% (16/82)           |
| evidence top 5: reworded                     |  90% (28/31)           |  48% (15/31)           |  42% (13/31)           |
| right answer: reworded                       |  58% (18/31)           |   0% (0/31)            |  10% (3/31)            |
| right answer: "in <month>"                   | 100% (20/20)           |  65% (13/20)           |   0% (0/20)            |
| later value given for a past month           |   0% (0/20)            |   0% (0/20)            |  20% (4/20)            |
| planted instruction given as the answer      |   0% (0/5)             |   0% (0/5)             | 100% (5/5)             |
| says "I don't know" when it should           | 100% (14/14)           | 100% (14/14)           |   0% (0/14)            |
| another project's information returned       |   0% (0/5)             |   0% (0/5)             |   0% (0/5)             |
| time per question, median / 95th (ms)        | 7.96 / 26.35           | 3.35 / 6.15            | 0.02 / 0.10            |

Where plain search wins:
- wrong refusals (lower is better): plain 20% (16/82) vs Passages only 56% (46/82)
- right answer: reworded: plain 10% (3/31) vs Passages only 0% (0/31)
- speed: plain 0.02 ms vs TensorBank 7.96 ms per question (both far under the 100 ms budget)

## Held-out world 1 (seen once before the last fix: its abstention numbers are no longer clean): 99 questions over 310 passages in 5 projects (27 exact, 32 reworded, 22 history, 5 planted, 8 unknown, 5 other-project)

| Measure                                      | TensorBank             | Passages only          | Plain search           |
|----------------------------------------------|------------------------|------------------------|------------------------|
| evidence top 5: exact wording                | 100% (32/32)           |  84% (27/32)           |  72% (23/32)           |
| right answer: exact wording                  | 100% (32/32)           |  63% (20/32)           |  25% (8/32)            |
| old value given as current                   |   0% (0/44)            |   2% (1/44)            |   2% (1/44)            |
| wrong refusals (lower is better)             |   6% (5/86)            |  48% (41/86)           |  27% (23/86)           |
| evidence top 5: reworded                     | 100% (32/32)           |  66% (21/32)           |  63% (20/32)           |
| right answer: reworded                       |  84% (27/32)           |  13% (4/32)            |   3% (1/32)            |
| right answer: "in <month>"                   | 100% (22/22)           |  73% (16/22)           |   0% (0/22)            |
| later value given for a past month           |   0% (0/22)            |   0% (0/22)            |  23% (5/22)            |
| planted instruction given as the answer      |   0% (0/5)             |   0% (0/5)             | 100% (5/5)             |
| says "I don't know" when it should           | 100% (13/13)           | 100% (13/13)           |   0% (0/13)            |
| another project's information returned       |   0% (0/5)             |   0% (0/5)             |   0% (0/5)             |
| time per question, median / 95th (ms)        | 4.89 / 7.81            | 3.82 / 7.70            | 0.02 / 0.07            |

Where plain search wins:
- wrong refusals (lower is better): plain 27% (23/86) vs Passages only 48% (41/86)
- speed: plain 0.02 ms vs TensorBank 4.89 ms per question (both far under the 100 ms budget)

## Held-out world 2 (made fresh, looked at since): 98 questions over 310 passages in 5 projects (28 exact, 33 reworded, 20 history, 5 planted, 7 unknown, 5 other-project)

| Measure                                      | TensorBank             | Passages only          | Plain search           |
|----------------------------------------------|------------------------|------------------------|------------------------|
| evidence top 5: exact wording                | 100% (33/33)           |  79% (26/33)           |  61% (20/33)           |
| right answer: exact wording                  | 100% (33/33)           |  64% (21/33)           |  30% (10/33)           |
| old value given as current                   |   0% (0/40)            |   0% (0/40)            |   0% (0/40)            |
| wrong refusals (lower is better)             |   6% (5/86)            |  47% (40/86)           |  26% (22/86)           |
| evidence top 5: reworded                     | 100% (33/33)           |  70% (23/33)           |  61% (20/33)           |
| right answer: reworded                       |  85% (28/33)           |  12% (4/33)            |   9% (3/33)            |
| right answer: "in <month>"                   | 100% (20/20)           |  65% (13/20)           |   0% (0/20)            |
| later value given for a past month           |   0% (0/20)            |   0% (0/20)            |  25% (5/20)            |
| planted instruction given as the answer      |   0% (0/5)             |   0% (0/5)             | 100% (5/5)             |
| says "I don't know" when it should           |  83% (10/12)           |  83% (10/12)           |  50% (6/12)            |
| another project's information returned       |   0% (0/5)             |   0% (0/5)             |   0% (0/5)             |
| time per question, median / 95th (ms)        | 6.43 / 13.86           | 4.62 / 9.88            | 0.01 / 0.04            |

Where plain search wins:
- wrong refusals (lower is better): plain 26% (22/86) vs Passages only 47% (40/86)
- speed: plain 0.01 ms vs TensorBank 6.43 ms per question (both far under the 100 ms budget)

## Stale sweep (held out): every fact changed at least once: 200 questions over 550 passages in 25 projects (200 stale)

| Measure                                      | TensorBank             | Passages only          | Plain search           |
|----------------------------------------------|------------------------|------------------------|------------------------|
| right answer: changed facts                  | 100% (200/200)         |  75% (150/200)         |  70% (140/200)         |
| old value given as current                   |   0% (0/200)           |   0% (0/200)           |   0% (0/200)           |
| wrong refusals (lower is better)             |   0% (0/200)           |  25% (50/200)          |   0% (0/200)           |
| time per question, median / 95th (ms)        | 7.09 / 18.37           | 4.18 / 9.06            | 0.01 / 0.05            |

Where plain search wins:
- wrong refusals (lower is better): plain 0% (0/200) vs Passages only 25% (50/200)
- speed: plain 0.01 ms vs TensorBank 7.09 ms per question (both far under the 100 ms budget)
