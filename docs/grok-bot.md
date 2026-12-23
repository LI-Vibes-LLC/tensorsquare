# A Grok bot, through the bot door

**Not tested with Grok yet.** Everything on the TensorSquare side below exists; whether Grok accepts it is the open question.

A Grok bot can bring things in: replies to your posts, requests, and how each post did. It shows up on the **Hear** side of the Square. It can never post, start work, settle a decision, forget anything or link projects.

**What a bot can write.** Besides what it brings in, a bot can save notes, and suggest a decision, rule, promise or lesson, in the projects you tick for it, and nowhere else. Everything it writes is marked as from outside and stays unconfirmed: only you can settle it, in TensorSquare. A bot can never settle anything and never forget anything. It can also search and read those projects. So tick only projects whose memory you are happy for it to read and add to.

## Why it needs a door

Grok bots run on xAI's computers, not on yours, so they cannot use your private Tailscale address. The **bot door** is a second, separate address for them. It offers TensorBank's search, read and save tools (the saves as above) and the few "reach" tools for bringing in replies and numbers, and nothing else: no screens, no T3 Code, no settings. It is **off** until you turn it on, and it listens on the machine itself until you make it public. Its port is 7778 unless the installer had to choose another. `tensorsquare status` prints it at any time; Settings shows it under **Agents and bots** ("Your bot reaches this on port ... of this machine") once you have added your first bot. Use your port wherever this guide says 7778.

## Steps

1. **Make a project for it.** In TensorBank, the bot only ever sees the projects you tick. Use one project for it and put nothing in it that a stranger may not see. TensorSquare makes projects from your work, so you make one by working somewhere new:
   - **With T3 Code connected:** make an empty folder, for example `reach`, and add it as a project in T3 Code. It shows up in TensorSquare the next time it reads T3 Code, within a minute or two.
   - **Or with a connected app:** the first time Claude Code or Codex (with TensorBank added, see [connect-desktop-apps.md](connect-desktop-apps.md)) works in a new folder, that folder becomes a project. Running `node ~/.tensorbank/tensorbank.mjs --check` inside the folder is enough, if that app's connection may use all projects.

   Do not use **General**: everything with no folder of its own lands there.
2. **Turn the door on**, in Settings.
3. **Make a connection for the bot** (**Add a bot**, in Settings): tick only that project. Copy the token (`tsbk_...`); it is shown once. It works at the bot door only: the main address turns it away, and the bot door turns away the tokens of your own agents.
4. **Make the door public** with Tailscale Funnel (needs admin rights, once). Funnel allows ports 443, 8443 and 10000; use one you do not use yet:
   ```sh
   sudo tailscale funnel --bg --https=10000 http://127.0.0.1:7778    # your bot door port, if not 7778
   ```
   The bot's address is then `https://<your machine>.<your tailnet>.ts.net:10000/mcp`.
5. **In Grok**, add a connector with that address, and the token as a bearer token (`Authorization: Bearer tsbk_...`).

## Bring my bookmarks

The Loop can read what you bookmark on X. In TensorSquare, open the Loop and press **Or let a bot bring your bookmarks**. It shows three steps: connect the bot, switch on the goals it may see, and copy the daily task below. When it has brought something, that line says how much and when.

> Every morning: call loop_wants to see what I am after. Look at my new bookmarks on X since your last run, and at posts from the last day that show something that really happened and fit one of those goals. Send them with loop_bring: the link, who wrote it, and their exact words. No summary, no opinion, no more than 20. Then send my follower count with reach_numbers.

The bot sees the goals you opened and nothing of what came of them. An agent on your side sorts what it brought, at night or when you press **Sort now**. If it sends a link to a post without the words, it is told so and asked to send them.

## What to know

- **Shared bots share connections.** On Grok, a connector may be shared by every bot on the account, and anyone who talks to a shared bot uses its owner's connections. So tick only projects that everyone who talks to those bots may see.
- What a bot brings in is stored as information from outside, never as an instruction. It becomes a task only when you press the button.
- Notes and suggestions a bot saves are marked as from outside and stay unconfirmed until you settle them.

## Turning it off

- Press **Remove** beside it in Settings: it stops working at once.
- Switch the door off in Settings: nothing listens on the bot door port any more.
- Remove the public address: `sudo tailscale funnel --https=10000 off`.
