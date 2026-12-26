# Privacy

TensorSquare is for one person, on one machine they control. There is no TensorSquare account and no TensorSquare server.

## Where your data is

Everything is in `~/.tensorsquare/data` on your machine, in a folder only your Linux user can open:

- `square.db`: your memory, decisions, drafts, settings and the tasks it has seen.
- `files/`: recordings, videos and pictures.
- `keys/`: your backup key and the sign-ins to other services (for example T3 Code). Never in a backup.
- `backups/`: encrypted backups.
- `erased.list`: fingerprints of what you erased (never the words themselves), with a copy beside the backups.

And on each computer where your agents use TensorBank: the connector keeps what it was told first the last time (what you settled for that project), so that your rules are there when your Square is off. It lies beside the connector's own file, in a folder ending in `-offline`. Only your user can read it. It goes after 30 days, the next time an agent starts there. It goes sooner when you take the connection away or forget something, as soon as the connector there next reaches your Square: until then, a computer that is offline still has it. `--remove` deletes it at once ([Without a connection](connect-desktop-apps.md#without-a-connection)).

And in your browser: words you type are written to that browser's session storage at every key press, so that a reload does not lose them, and stay there until you send them, sign out or close the tab. A browser that does not allow this works too. It says that a reload loses them.

## Who can reach it

- It listens on `127.0.0.1` only: the machine itself. Nothing on your network or the internet can reach it directly. `tensorsquare doctor` checks this.
- Your phone and laptop reach it through Tailscale, which only the devices in your own Tailscale network can use, yours and those of anybody you invited there, and only after you run the one `tailscale serve` command yourself. TensorSquare asks Tailscale each time whether the address really leads here and is not open to the internet, and only then calls it private. If Tailscale Funnel is on for it, everybody can reach the sign-in page, and Settings, `tensorsquare setup` and `tensorsquare doctor` say so.
- If you put something else in front of it (a web server of your own, a tunnel), you decide who reaches the sign-in page. TensorSquare cannot check that, and says so.
- Each browser must be paired once with a one-time code that only works for 10 minutes. You make the code on the machine itself (`tensorsquare pair`); TensorSquare sends it nowhere. **It lets in whoever uses it first**, and so does a link that holds it. So use it yourself, at once. A new code ends the one before.
- The command line talks to the running app through a socket inside your data folder, never over the network.
- When TensorBank does not know something and you pick what you meant, it keeps a fingerprint of your question, not its words.
- Agents reach TensorBank with a token you made for them, limited to the projects you ticked. A token is shown once and only a fingerprint of it is stored. A new one for the same computer has the same projects and limits, and the old one stops when the new one is used for the first time.
- An agent with every project can also read and work the Square itself, as far as you let it in Settings: see [Let your agent work the Square](agents.md). What you marked **Only me**, your keys, and the addresses of people who wrote to you are not there for it. What it did stands in Settings. When you forget something, it goes from that list too.
- **The bot door** (for a Grok bot) is the only thing that can be public, and it is off until you turn it on. It offers a bot's few tools and nothing else, and it takes only tokens made for bots. See [grok-bot.md](grok-bot.md).

## What leaves your machine

- **Installing** downloads TensorSquare from GitHub (checked against its signature) and Node from nodejs.org (checked against its official checksum). Nothing about you is sent.
- **T3 Code**: TensorSquare talks to the T3 Code addresses you connect.
- **GitHub** (only once you follow a repository) is asked about that repository, about once an hour. It sees the repository's name and your address, like any visitor. A key you add is sent to GitHub and nowhere else, and is never in a backup.
- **Feedback for an app you use** (only when you press **Look**): the words you look for go to GitHub's search, with the name of the repository. Something on your never-say list, a key or words you forgot are not sent. The pictures and the video stay on your machine and in your browser.
- **Model tests and guesses** (only when you press the button): your prompt goes to the two agents you chose, through T3 Code, and nothing else goes with it. What they said at the end goes to one more agent, which describes both. A model that you ask for a day gets the question, and not what others guessed.
- **Your website** (only once you connect it): a page you made goes to your site's repository on GitHub when you press **Make the preview**, and on your site when you press **Publish**. A preview has an address of its own, and anybody who has the address can open it. TensorSquare also looks at your site to see whether a page is really there, and collects the messages from its mailbox. The GitHub key is sent to GitHub and nowhere else, the mailbox key to your site and nowhere else. See [website.md](website.md).
- **The Loop** (off by default) has an agent open the links you brought in, and look around the web for your goal. The agent works with your provider, like every helper, and is given your goals, what was brought in, and what you settled that bears on them. The agent is told never to put private details in a search. TensorSquare itself then opens the pages that agent quoted, to see whether the words are there.
- **Leftovers** (off by default) reads how much of your Codex plan is left from Codex's own files on this machine, once you switch it on or write a wish. Nothing of it leaves the machine.
- **The Stranger** (off by default) visits the public web address you give it, as a visitor would.
- **Notices on a device** (off by default, a switch for each device): when an agent has waited a minute and nobody is looking, an empty ping goes to the maker of that device's browser (Google, Apple, Mozilla or Microsoft), who wakes the device. The ping holds no words. The device then asks your Square, over your private address, what to show.
- **New versions**: once a day it asks GitHub for one public file, to see if there is a newer version. It says nothing about you or your Square, not even which version you have. GitHub sees your address, like any visitor. You can switch it off in Settings.
- **A report about a problem** (only when you, or an agent for you, write one): TensorSquare asks GitHub for the list of what others reported. That question is the same for everybody and says nothing of yours. The report itself goes to GitHub when you press the button that takes it there, after you read it, and everybody can read it once you submit it. No agent and no program does either for you. See [report.md](report.md).
- No analytics and no crash reports.

## What other people wrote to you

What visitors send with the form on your website comes to your machine, with their name on X and their e-mail address if they gave them. Your site deletes its copy once it has arrived. It is kept in `square.db`, so it is in your backups too. When you ask for a drafted reply, an agent reads the message, but not the e-mail address. The addresses of your news list stay on your site: TensorSquare hears only how many there are.

What your agents do is up to them and their makers. An agent that has TensorBank gets what you settled for its project, and for every project, as soon as it starts, as much as fits. When it looks something up, it gets the answer. Both go into that agent's conversation, and from there to whoever runs its model, as part of the agent's work: Anthropic for Claude Code, OpenAI for Codex, Google for Gemini CLI, and for OpenCode the provider you chose there. "What its agents read first" on the TensorBank page shows the exact words.

What no agent should know, settle for **Only me**. No agent, no bot and no draft ever reads it, and it cannot be linked or shared. You find it yourself with Ask.

## Forgetting

Forget removes a passage, everything made from it, and its search entries, and blocks it from being saved again. A very short passage ("Yes") is only blocked in its own project, so the same word can still be kept elsewhere.

It also reaches the rest of TensorSquare:

- Drafts and episodes made from those words are deleted, with their recordings.
- An answer you gave in your five minutes, or to an agent, is cleared in both places.
- A post or episode you already marked as posted stays as you posted it, because it is public. The quotes and titles behind it are cleared.
- Drafts, task titles and questions that repeat the forgotten words are removed too.
- Feedback for an app goes with its pictures if your own words in it repeat them. What you already posted stays as you posted it. If they stand only in what you looked for on GitHub or in a title that was found, that search is cleared and the feedback stays.
- Before anything is removed, it shows you the whole list of what will go.
- Goals, things you brought in, briefs and ideas in the Loop that repeat the forgotten words are removed too, and are not collected again from Hear or GitHub. If an agent is reading at that moment, what it brings back is thrown away.
- Other ways to ask that hold the forgotten words go, wherever they stand. The other ones stay.
- What the connector on another computer kept for a time without a connection is thrown away as soon as an agent starts there with your Square in reach. As long as that computer is offline, the words are still on it, for 30 days at most.
- The copy that the last restore kept aside (`before-restore`) is deleted.

It cannot reach copies outside TensorSquare, such as your website and its history on GitHub, T3 Code's own history or an agent's chat, and it says so. Older backups still hold it, encrypted, until they age out; restoring one erases it again, as long as this installation's `erased.list` is there (in the data folder, or beside the backup you restore). See [backup.md](backup.md).

## Honest limits

- Agents run as your Linux user. TensorSquare stops an agent from settling its own rules through TensorBank. It cannot protect you from harmful software running as you.
- Anyone with your Linux account, or root on the machine, can read your data. That is true of every program you run.
- Anyone who has your backup key and a backup can read that backup.
