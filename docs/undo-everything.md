# Undoing everything

TensorSquare only ever changes things inside your home folder, and it never changes Tailscale. Outside its own folder it changes other programs only in two cases, and both begin with a press of yours:

- **Give your agents the memory** (on the machine of your Square): its own entry in T3 Code's list of servers for agents. When T3 Code runs here under your user, also a hook, `SubagentStart`, and the permission to use the five tools that only read, in `~/.claude/settings.json`, and two hooks in `~/.codex/hooks.json`, which Codex does not run before you trusted them.
- **The one line** you paste into a terminal, on any computer: the folder `~/.tensorbank` with the connector and its key, a server called `tensorbank` in Claude Code, Codex, Gemini CLI and OpenCode, whichever are there, and the same hooks and permissions.

What it adds is written down beside it, and exactly that goes out again. What was there before stays. Here is everything to undo, in order. Skip what you never did.

## 0. First, take the access away

Keeping your data keeps the sign-ins in it. So before you uninstall:

- **The memory in T3 Code:** switch it off in Settings, under Your machines. That takes the entries out of the settings of Claude Code and Codex too. Uninstalling does it as well, also when TensorSquare is not running. If T3 Code does not answer, it names the machine, and you remove `tensorbank` there under Settings, MCP servers.
- **A computer set up with the one line:** in a terminal there, `node ~/.tensorbank/tensorbank.mjs --remove`. It takes out all the line added and says each thing. ([By hand](#by-hand-on-a-computer-with-the-one-line), if that does not run.)
- **T3 Code:** disconnect it in TensorSquare's Settings, or remove TensorSquare where T3 Code lists the outside apps it allowed.
- **Your website:** press **Disconnect** in Settings, then delete the key on GitHub. Pages that are live stay live. To remove one, press **Take it back** first.
- **Apps and bots you connected:** press **Remove** beside each in Settings. (Uninstalling stops them working anyway, since nothing answers; installing again with the same data would let them in again.) What a connector kept on another computer goes the next time it reaches your Square, or after 30 days. `--remove` there deletes it at once.

## 1. Remove TensorSquare, keep your data

```sh
tensorsquare uninstall
```

Takes its entries out of T3 Code, Claude Code and Codex on this machine, whether it was running or not, and names what it could not reach. Then it stops it (a copy you started by hand too), removes the background service and the daily backup, the app, its copy of Node and the `tensorsquare` command. A service file is removed only if this installation made it: one of another TensorSquare, or one someone else wrote, stays and is named. The app's copies are removed by the names the installer gave them, never by emptying a folder; anything else in `~/.tensorsquare` stays and is listed. If `config.env` or the data folder it names breaks the rules in [install.md](install.md#where-your-data-may-live), it stops before removing anything and says what to fix. If the service manager cannot be reached (for example over some remote logins), the service files are removed anyway, and it says what it could not switch off. Your data stays in `~/.tensorsquare/data` (with its backups, `erased.list` and key) and your settings in `~/.tensorsquare/config.env`. Installing again picks them up, sign-ins included.

## 2. Delete your data too

```sh
tensorsquare uninstall --delete-data
```

Asks you to type `delete`, then deletes everything TensorSquare made, every backup included, with its keys and what its connector kept. If the one line was pasted on this machine under this user, that goes too. Other computers are out of its reach: it names each one that still has a connector, with the line to run there. Write the names down, since the list goes with the data. It deletes only files it knows by their exact names, folder by folder (a recording is `f_` and a 12-character id with one of the app's own file types, so a `files/f_notes.txt` of yours stays). Anything else (a note of yours in `backups/`, another key in `keys/`) stays, with the folder it is in, and it lists each one so you can decide. Copy `~/.tensorsquare/data/backups` (the backups, with `erased.list` beside them) and `~/.tensorsquare/data/keys/backup.key` somewhere else first if you might want them back.

If you already uninstalled and kept the data: `bash ~/.tensorsquare/uninstall.sh --delete-data` (the uninstaller leaves that copy of itself behind for this).

## 3. Things you may have done by hand

These needed admin rights or another app, so TensorSquare did not do them and cannot undo them. The commands below assume the ports the installer printed; use yours.

| If you ran | Undo with |
|---|---|
| `sudo tailscale serve --bg --https=443 http://127.0.0.1:7777` | `sudo tailscale serve --https=443 off` |
| `sudo tailscale funnel --bg --https=10000 http://127.0.0.1:7778` | `sudo tailscale funnel --https=10000 off` |
| `sudo loginctl enable-linger $USER` | `sudo loginctl disable-linger $USER` (only if nothing else of yours needs it) |
| `claude mcp add tensorbank ...` | `claude mcp remove tensorbank --scope user` |
| `codex mcp add tensorbank ...` | `codex mcp remove tensorbank` |
| Added TensorBank to the Claude desktop app | Delete the `tensorbank` entry from `claude_desktop_config.json` |
| Put the connector on a computer | `node ~/.tensorbank/tensorbank.mjs --remove` on that computer. It deletes the connector and its key, and names an app that still has it |
| Connected T3 Code | Disconnect it in TensorSquare first, or remove TensorSquare where T3 Code lists the outside apps it allowed |
| Made a GitHub key for your website | Delete it on GitHub, under Settings, Developer settings, Fine-grained tokens |
| Put `SQUARE_KEY` in your site's hosting | Delete that secret there. On Cloudflare Pages: your project, Settings, Variables and Secrets |
| Added a Grok connector | Remove it in Grok |

### By hand, on a computer with the one line

Only if `--remove` does not run there, for example because Node is gone:

1. `claude mcp remove tensorbank --scope user`, `codex mcp remove tensorbank`, `gemini mcp remove --scope user tensorbank`, and take `tensorbank` out of `~/.config/opencode/opencode.json` (or `.jsonc`).
2. In `~/.codex/hooks.json`: the two entries with `tensorbank.mjs`.
3. In `~/.claude/settings.json`: the `SubagentStart` hook with `tensorbank.mjs`, and the permissions that `~/.claude/tensorbank-added.json` lists. Then delete that list. How the settings were before stands beside them, as `settings.json.before-tensorbank`.
4. Delete `~/.tensorbank`.

## What stays elsewhere

- Pages on your website, and their history in its repository. They are yours, in the folders `src/data/square/` and `public/square/`.
- What your agents were told is part of their conversations, in T3 Code, Claude or ChatGPT. TensorSquare cannot reach those copies.
- Copies of backups or the key that you made yourself.
