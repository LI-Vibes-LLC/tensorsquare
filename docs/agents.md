# Let your agent work the Square

Your agents in T3 Code can do nearly everything here that you can do with a click. Ask them in your own words:

- "How do I add a rule for all my projects in TensorSquare?"
- "Put the request about dark mode on the roadmap."
- "Make a post from what we finished today, and show me the draft."
- "Which of my agents wait for an answer?"

They have three tools for it: one says how something is done, one reads what the Square shows, one does it. An agent has them as soon as it has TensorBank ([Connecting T3 Code](connect-t3.md)). Tasks that were running before get them when they start anew.

## What they may do

**Settings → What your agents may do.** To begin with: everything. You can set each part of the Square to

| | |
|---|---|
| **Everything** | They look, and they do. |
| **Ask me** | They look. Whatever they want to do waits for your yes. |
| **Look only** | They read, and change nothing. |
| **Nothing** | It is not there for them. |

Under each part you find its single actions, in case one should go its own way. **Agent by agent** limits a single connection to looking, or keeps it out.

This holds for the memory too, not only for the pages of the Square. Set **TensorBank** to **Nothing**, or one agent to **Not at all**, and that agent hears no rules when it starts and finds nothing in the memory. With **Look only** it reads, and saves no notes. With **Ask me** it still saves notes, because a note only proposes: it counts for nothing until you settle it. An agent that is working already keeps what it has read.

What you close is not named elsewhere either: not in the list of what agents did, not beside something in another part, and not when an agent asks about an old request again. Text that was copied from there into a draft or a test belongs to that draft or test.

## Your word

Some things cannot be taken back, are seen by the world, speak in your name, or start an agent that asks nobody: publishing a page, forgetting, settling a rule, throwing a draft away, answering another agent, a model test, a trial in the Loop, installing a version, opening the bot door. For those an agent needs your word, even where it may do everything:

1. It asks for it. Nothing happens yet.
2. It shows you one line that says exactly what would happen. The line ends with four signs of its own, such as `[K7Q2]`, so that no two look alike.
3. You answer in that same task, or press **Yes** in the Square, under **Make**.

The line names all that matters: the date, the address and version of a page, each question with its answer, and what a new rule replaces, with its exception. The Square reads both in T3 Code itself: your answer, and that the line stood in the one message right before it, word for word. So a yes counts for what you saw and for nothing else. When the agent has said something more since, it has to show the line again. What the agent says about your answer does not count, nor does anything a program sent. When one message shows several of these lines, one yes is enough for all of them.

Some things are too long for a line, or hold signs that a chat does not show, such as the address behind a link. Then a yes in the chat is not enough. You read all of it under **Make** and press **Yes** there.

A yes is a yes when it is all you say: "yes", "ok, go ahead", "yes to both", 👍. "Yes, but change the title first" is not, and neither is a yes with a sign or a word that is not plainly a yes. Then the agent has to ask again. A no is a no, and so is 👎. It waits for a day.

Before anything is done, the Square looks once more. If you took the right away meanwhile, removed the agent, or something the line names has changed, nothing happens and the agent has to ask anew.

There is one short way, for rules. If the last thing you wrote in that task is nothing but the rule, with words before it that say so, it is your word already, and the agent settles it at once, exactly as you wrote it and named by words that stand in it: "From now on every fix comes with a test", "Remember: we ship on Mondays", "Rule: orders under $50 pay for shipping". It has to be for the project of that task, and nothing may be settled on that subject yet. In every other case you are asked. An agent that waits for an answer never gets one this way.

The switch **Wait for my yes when it counts** turns this off. Then only those parts and actions ask that you set to **Ask me** yourself.

## What always stays with you

Changing what agents may do. Keys and tokens. Signing in a browser. Saying "I checked this number" or "that is my voice". The five minutes a day, because your drafts are made from those words. How you sound and what may never go out can be changed by an agent only at your word.

## Who gets in

- **Your own agents**, connected as agents with every project. They get all of it, as far as you let them.
- **An agent for some projects only** gets the memory of those projects, and can hand you a draft or leave you a question. It can also make a guess on an open call if it knows the call and has permission to guess. The tools for working the whole Square need every project. What you set for TensorBank and the other parts, and for that one agent, holds for it too.
- **Not** bots: they have [their own door](grok-bot.md), with the projects you ticked for each. What you set here is for your own agents and changes nothing for a bot. To stop one, close the door or remove the bot.
- **Not** the tasks the Square starts by itself, such as the ones that read replies and web pages at night. What a stranger writes there finds no hands to use.
- **Not** the helpers inside a task, as far as T3 Code tells them apart. The task you talk to can do it for them. Claude Code runs its own helpers under the name of the task, so those count as that task.

## What they did

**Settings → What agents did here** lists it, newest first: who, in which task, what, and the word of yours it rests on. **Started** means that it goes on by itself, such as a page that is going live. An answer to an agent is **On its way** until T3 Code took it, and says so when it did not arrive. **Undo** stands beside whatever can be taken back in one step. It brings back what was there before, and only as long as nobody changed it since.

Nothing an agent does here is kept as something you said. A guess it makes is its guess, a number it writes down carries its name, and a rule it settled for you says "owner, through" and the name of the agent. An idea it turned down or a source it passed on in the Loop is its opinion: it says so, it is not settled, and the next agent hears whose it was. A message it sends to another task begins with who it is from.

## What they tell you by themselves

One of your agents mentions a new version when there is one, in one sentence, once a day at most ([New versions](updates.md)). And when something here does not work, tell an agent “Report this problem with TensorSquare”: it writes the report, and you read and send it ([how](report.md)).

## From a terminal

An agent with a shell on the machine of the Square can do the same without T3 Code:

```sh
tensorsquare agent how "How do I start a task?"
tensorsquare agent look make
tensorsquare agent do settings/set --with '{"patch":{"mode":"dark"}}'
```

It stands in the list as **On this machine**, and what you set for that holds.

## Honest limits

- These rights hold for whoever comes in through these doors. A program that runs under the same Linux user as the Square could read its database directly, and no setting here can stop that. If you want a wall, run the Square under a user of its own ([Installing](install.md)).
- The line you are shown is the Square's, but the words around it are the agent's. Read the line. The card under **Make**, and the list afterwards, show it too.
- Said "yes" to an agent, and it says it needs the line again? Then the line did not stand word for word in its last message before your yes. That is on purpose.
- Which task is asking comes from the connector. For agents in the desktop apps nobody says, so their yes is given in the Square. In a terminal, while the Square's own helpers work, whoever does not say which task it is waits until they are done.
- T3 Code may ask you once more before an agent uses the tool that does things. That is T3 Code's own question. The two that only look are allowed when you connect.
