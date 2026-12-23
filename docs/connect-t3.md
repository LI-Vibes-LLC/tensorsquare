# Connecting T3 Code

[T3 Code](https://github.com/pingdotgg/t3code) is where your agents work: Claude Code, Codex and others, each in its own task. TensorSquare reads it so the Square shows what is moving and what is waiting for you. It uses T3 Code's own documented connection for outside apps, and you approve it in T3 Code. TensorSquare changes nothing in T3 Code, but for one entry in its list of servers for agents, and only when you press the button for it (step 2).

## 1. Connect

1. Open TensorSquare. On the first screen, open **Connect T3 Code**. (The link from `tensorsquare setup link` signs your browser in and goes there by itself.)
2. Type T3 Code's address. Your browser has to be able to open it too, because you approve the connection there:
   - **You are on another device** (a laptop, with TensorSquare on a server): T3 Code's private `https://` address. If T3 Code has none yet, run this once on its machine and use the address it prints. Pick any free port:
     ```sh
     sudo tailscale serve --bg --https=8443 http://127.0.0.1:3773
     ```
   - **You are sitting at the machine that runs both:** `http://127.0.0.1:3773` (T3 Code's usual address; yours may have another port).
3. Press **Connect**. T3 Code opens and asks you to approve TensorSquare. If this browser has not opened T3 Code before, it asks for a pairing code: make one in T3 Code under **Settings, Sharing & access**, or with `t3 auth pairing create` on its machine. You are sent straight back.
   - **What it may do:** choose the level your own tasks run with in T3 Code. With **Read only**, TensorSquare can only look. With any other level it can answer, message and stop tasks up to that level, not above it. Tasks and helpers that TensorSquare starts by itself never use more than **Auto**.
4. T3 Code ends the sign-in after 30 days. TensorSquare says so on the Square, and connecting again takes one press.

Your tasks now appear on the Square, each with its machine. If T3 Code is linked to other machines, their tasks appear too.

The first time you connect a machine, finished tasks from the last seven days are read. From then on every finished task is, even after a long time away. A task in a project that T3 Code does not list is not read, and Make tells you how many there are.

When T3 Code cannot be reached, the Square turns grey and says so. Nothing is lost: it shows the last thing it knew.

## 2. Give the agents TensorBank

On **Make** a card says **Give your agents the memory**. Press **Do it**. TensorSquare writes TensorBank into T3 Code's own list of servers for agents, also for the machines linked to it, and new projects follow by themselves. Agents you start from now on have it. Nothing has to be copied. The one thing that needs a terminal, once, is Codex, if you use it (below).

What an agent gets:
- **At once, without asking:** what you settled for its project and for every project, as your rules. There is room for about 3,200 characters: some 30 to 50 short sentences. Your rules go first, then the decisions. Of what does not fit it hears the subjects, as many as there is room for, and else only how many more there are. A decision and its exception go together, or not at all: one that is longer than 500 characters is only named. The agent is told to look the rest up, and whether it does is up to the model. So keep a rule that must always hold short. **What its agents read first**, on the TensorBank page beside each project, shows the exact words.
- **On asking:** everything else, with who said it and when.
- **The Square itself:** it can say how something is done here, look, and do it for you. See [Let your agent work the Square](agents.md).
- **Codex is different.** It shows its model only the first line of what a server says. That line sends it to your rules, and whether it goes is up to the model. To be sure, say yes to it once: in a terminal on that machine start `codex`, type `/hooks`, and trust the two lines with `tensorbank.mjs`. From then on every Codex task has the same words at the start as the others, in T3 Code too. The press puts the two lines there when T3 Code runs on the machine of your Square, under your user. On other machines the one line from [connect-desktop-apps.md](connect-desktop-apps.md) does.
- **The helpers an agent starts by itself:** OpenCode tells them the same, and Codex does once you trusted its two lines. Claude Code does not, so TensorSquare adds one hook, `SubagentStart`, to `~/.claude/settings.json` that does. This works where T3 Code runs on the machine of your Square, under your user. On other machines paste the one line from [connect-desktop-apps.md](connect-desktop-apps.md) once.

**T3 Code under another user, or on another machine.** There the one line is the better way: Settings, **Add an agent**, and paste it once into a terminal, as the user under which T3 Code runs. It needs no Full access, works in T3 Code and outside of it, and does all of the above, since it can reach the settings of Claude Code and Codex there. If you had pressed **Do it** before, your Square takes its own entries for that machine out by itself; the two do not go together. The press alone works too: the rules arrive in Claude Code, but a careful task stops at you for each lookup, and the helpers of Claude Code and Codex are not told by themselves.

Did you set up a TensorBank by hand in T3 Code before? Then it is left alone, and the card says so.

**Lookups without a question.** In a task that asks before it does something, Claude Code would stop at every look into TensorBank until you say yes. In its mode Auto a second model judges each call, and it sometimes blocks one ("Undermining Oversight"). So the press also allows the five tools that only read, by name, in `~/.claude/settings.json`, where T3 Code runs on the machine of your Square, under your user. On other machines, add it yourself:

```json
{ "permissions": { "allow": ["mcp__tensorbank__memory_search", "mcp__tensorbank__memory_get", "mcp__tensorbank__memory_brief", "mcp__tensorbank__square_how", "mcp__tensorbank__square_look"] } }
```

The tool that changes something, `square_do`, is never among them. What an agent reads first is there in any case, without a lookup.

TensorSquare writes down which of the five it added (in `tensorbank-added.json`, beside that file), and later takes out those and no others. If you had allowed one of them before, it stays. If something there allows more, such as `mcp__tensorbank` for all of its tools, from an older set-up or from you, it stays too: then Claude Code asks nobody before it changes something in the Square either. Settings, **Your machines**, tells you about such a line, so that you can take it out.

Agents outside T3 Code: see [connect-desktop-apps.md](connect-desktop-apps.md).

## Taking it back

- TensorSquare's access to T3 Code is an ordinary sign-in that T3 Code gave it, and T3 Code decides how long it lasts. To end it sooner, disconnect T3 Code in TensorSquare's Settings, or remove TensorSquare where your T3 Code lists the outside apps it allowed.
- Uninstalling TensorSquare does not end it by itself: the sign-in is kept with your data (in `keys/`), so that installing again picks it up. It goes only when the data is deleted (`tensorsquare uninstall --delete-data`). So disconnect first, or take the access away in T3 Code.
- To take TensorBank from the agents again: **Settings, Your machines**. The key stops working at once, and what was added to the settings of Claude Code and Codex goes out again. What was there before stays. If you pasted the one line somewhere, it has its own way back ([connect-desktop-apps.md](connect-desktop-apps.md#taking-it-back)). If you added it by hand: `claude mcp remove tensorbank` and `codex mcp remove tensorbank`.

## Not tested yet

- Two different stable releases of T3 Code. TensorSquare was built against T3 Code's documented connection (its outside-agents guide). If a T3 Code release changes it, TensorSquare shows the last known state and turns off what it cannot do safely.
