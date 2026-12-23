# Connecting Claude Code, Codex and the desktop apps

Any of these can use TensorBank, the shared memory, through a small program called the **connector**:

| App | Works? |
|---|---|
| Claude Code in a terminal | Yes |
| The Claude desktop app | Yes |
| Codex in a terminal | Yes |
| The ChatGPT desktop app | Codex threads: yes. Ordinary chats: not tested yet |

The connector is one file, `connector/tensorbank.mjs` in the TensorSquare folder. It runs on the computer where the app runs (Windows, macOS or Linux) and needs Node 18 or newer there. It reaches TensorSquare over Tailscale, so nothing is public.

## The short way: one line

For Claude Code, Codex, Gemini CLI and OpenCode, on Windows, macOS or Linux. Node 18 or newer has to be there.

1. In TensorSquare, open **Settings** and press **Add an agent**. Say what that computer is called, and press **Make the line**.
2. Paste the line into a terminal on that computer. It works once, for ten minutes.

It says each thing it does:

- It puts the connector into `~/.tensorbank`, tells each of the four that is there about it, and looks whether TensorBank answers. Claude Code, Gemini CLI and OpenCode then tell their models what you settled, with the first message: as much as fits, rules first, and the rest by name or by number ([how much that is](connect-t3.md#2-give-the-agents-tensorbank)).
- **Codex** shows its models only the first line of it, which says where the rules are. So the line also adds a hook to `~/.codex/hooks.json`. Codex runs a hook only after you have looked at it: start Codex once, type `/hooks`, and trust the two lines with `tensorbank.mjs`.
- **Claude Code** does not tell its own helpers what TensorBank said first. So the line adds a hook, `SubagentStart`, to `~/.claude/settings.json`, and they hear it. If you left the switch on, it also adds the five tools that only read to what Claude Code may do without asking. What saves or changes something still asks, unless that file already allowed more, such as `mcp__tensorbank` for all of them: then it stays, and the line says so. It keeps a copy of how that file was, and writes down what it added.
- **Another server called `tensorbank`**, from an older TensorBank for example, stays as it is. The line tells you how to remove it. Then make a new line.
- **T3 Code under another user** on the same computer is not reached. The line says so. Make a new one and paste it as that user.

The rest of this page is the long way, for the desktop apps and for doing it by hand.

## 1. Make a connection in TensorSquare

In TensorSquare, open **Settings**, press **Add an agent** and make one for this computer. Give it a name you will recognise ("Laptop"), and choose which projects it may use. You get a token starting with `tsak_`. **It is shown once**: copy it now. You can switch a connection off at any time in the same place.

## 2. Put the connector on the computer

1. Copy `connector/tensorbank.mjs` to `~/.tensorbank/tensorbank.mjs` (on Windows: `C:\Users\<you>\.tensorbank\tensorbank.mjs`).
2. Make `~/.tensorbank/connector.json`, with your private address and the token:
   ```json
   { "address": "https://<your machine>.<your tailnet>.ts.net", "token": "tsak_..." }
   ```
   On macOS and Linux, make it readable only by you: `chmod 600 ~/.tensorbank/connector.json`.
   On the machine TensorSquare runs on, the address can be `http://127.0.0.1:7777`.

The token is never put on a command line, so it never shows up in a list of running programs.

## 3. Add it to your app

Use the full path to the file.

**Claude Code (terminal):**
```sh
claude mcp add tensorbank --scope user -- node ~/.tensorbank/tensorbank.mjs
```

**Claude desktop app:** Settings, Developer, Edit Config, then in `claude_desktop_config.json`:
```json
{ "mcpServers": { "tensorbank": { "command": "node", "args": ["/Users/<you>/.tensorbank/tensorbank.mjs"] } } }
```

**Codex (terminal) and the ChatGPT desktop app** (both read `~/.codex/config.toml`):
```sh
codex mcp add tensorbank -- node ~/.tensorbank/tensorbank.mjs
```
If Codex also runs inside T3 Code on that computer, add `env_vars = ["T3CODE_THREAD_ID"]` below `[mcp_servers.tensorbank]` in that file. Then TensorBank knows which task is asking.

## 4. Check it

```sh
node ~/.tensorbank/tensorbank.mjs --check
```

It says which project it picked and whether TensorBank answers.

## Which project's memory?

The connector picks the project from the folder the app has open: its git address, else the folder itself, by name and place, so two folders called `site` are two projects. (Move such a folder and it becomes a new project. Link the two in TensorBank to keep the old memory.) With no folder (a plain chat, or your home folder) it uses **General**, and it never guesses a client. Each project's memory is separate unless you link two in TensorSquare.

Outside T3 Code, TensorBank knows less. Every lookup sees the decision as it stands now, so a changed decision shows up the next time the app asks. But it keeps a record of who was told what only when a T3 Code task asks (T3 Code says which task is asking). So outside T3 Code there is no list of which apps heard an older decision, and it cannot send them a "please revise" message.

## Without a connection

If TensorBank cannot be reached (your Square is off, the computer is offline, or Tailscale is off), every question gets a plain answer within 8 seconds, so your agent never hangs. Nothing can be looked up then.

The connector keeps what TensorBank told it first the last time, for at most 30 days, so that an agent still begins with your rules. It says how old they are. It is careful with them:

- They are kept for one key and one project. A new key, or another project, begins with nothing.
- A session you start yourself gets them, and so does a task of T3 Code that was told them before, when it goes on.
- **A task that T3 Code starts while your Square is off does not get them**, and neither does a helper in a terminal session. The connector cannot know then whether it is one that is to know nothing, such as a model in a test. The task is told only that TensorBank cannot be reached. Give it the rules that matter yourself.
- A task that was told nothing on purpose is told nothing then either.
- They are thrown away when your Square refuses the key, when it tells that project nothing for a while (during a model test), or when you made it forget something. The connector learns of all three only the next time it reaches your Square. So a computer that stays offline keeps them until the 30 days are over.

## Taking it back

**After the one line:** in a terminal on that computer, as the same user:

```sh
node ~/.tensorbank/tensorbank.mjs --remove
```

It takes out what the line added, and says each thing: the server in Claude Code, Codex, Gemini CLI and OpenCode, the hooks, the permissions that were not there before, what the connector kept, its key, and itself. What was there before stays. If another program still starts the connector, because you added it there by hand, it names that and stays until you took it out.

Then press **Remove** beside that computer in TensorSquare, under Settings. The key stops working at once. If you only do that, the entries on the computer stay: an agent there is told that the key was refused.

**After doing it by hand:**

- In TensorSquare, Settings: press **Remove** beside the connection.
- In the app: `claude mcp remove tensorbank --scope user`, or `codex mcp remove tensorbank`, or delete the entry from the desktop app's config.
- `node ~/.tensorbank/tensorbank.mjs --remove` deletes the connector, its key and what it kept. It names an app that still has it.
