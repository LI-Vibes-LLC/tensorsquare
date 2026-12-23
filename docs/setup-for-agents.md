# Setting up TensorSquare for somebody (written for the agent that does it)

The owner asked you to set up TensorSquare. It is a private web app that runs beside T3 Code on one Linux machine: a home screen for their agents, and TensorBank, a memory all of their agents share. This page is the whole job. Read it once, then begin with part 1.

**How you work here**

- Say in a few plain words what you do next, then do it. The owner may not be a programmer.
- One question at a time, and only the ones named here.
- **Ask before every line with `sudo`.** Show the line and what it is for. If it wants a password, the owner types it in a terminal of theirs, never in this chat.
- **No keys, passwords, tokens or pairing codes from the owner in this chat.** The one-time link in part 3 is yours to give to them, once.
- Never pipe a web page into a shell, and never into a root shell. Download, look, then run.
- If a signature or a checksum is refused, stop and say so. Do not look for a way around it.
- Never delete `~/.tensorsquare`: it holds the owner's data. Do not change T3 Code or Tailscale beyond the lines shown to you.

## 1. Find the place

It needs Linux with systemd that stays on: x64, 400 MB of disk, no admin rights. Ubuntu LTS is what it was tested on. Look at the machine you are on:

```sh
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
uname -sm; id -un; systemctl --user show-environment >/dev/null 2>&1 && echo "services: yes"; df -h ~ | tail -1; command -v t3 tailscale; ls -d ~/.t3 ~/.tensorsquare/app/bin/tensorsquare 2>/dev/null
```

- Is `~/.tensorsquare/app/bin/tensorsquare` there? Then it is installed already: go to part 3. A `~/.tensorsquare` without it is what an uninstall or a stopped install left, with the owner's data: part 2 takes it up again.
- **No `services: yes`?** Where `/run/systemd/system` exists, this user has no services of its own yet, as is usual after `su` or `sudo -iu`. With the owner's yes, once: `sudo loginctl enable-linger <user>`. Look again; still missing? Sign in as that user with SSH. Without systemd it runs only as long as somebody keeps it running: say so, and suggest another machine.

If you have tools of T3 Code, one of them lists the machines linked to it (`t3_environment_links`, or a name like it). Then ask the owner **once**, naming what you found: *“Where should TensorSquare live: here on this machine, on <the other ones>, or on a server you rent?”* Recommend the Linux machine that stays on and where T3 Code runs, under the same user as T3 Code.

- **This machine:** part 2.
- **Another linked machine:** move this conversation there with `t3_thread_handoff`, and put into it: “Go on setting up TensorSquare on this machine, from part 2 of https://raw.githubusercontent.com/LI-Vibes-LLC/tensorsquare/main/docs/setup-for-agents.md.” Then end your turn. Or start a task there with `t3_thread_launch` and the same words.
- **One that is not linked yet:** `t3_environment_link` shows the owner a card for it. End your turn; its answer comes by itself. Without such tools: does the owner reach it with SSH from here (`~/.ssh/config`)? Then work through that, as their everyday user there.
- **A server to rent:** any provider, Ubuntu 24.04 LTS, x64, 1 GB of memory is enough. The owner buys it. If it only has `root`, ask, then make an everyday user on it: `adduser --disabled-password --gecos '' <name>`, the owner's `~/.ssh/authorized_keys` copied to that user, and `loginctl enable-linger <name>`. Then sign in with SSH as that user and work as that one, not with `su`.
- **Only Windows or a Mac:** the app runs there by hand, without a background service, as an experiment (`docs/install.md` in the source). For real use suggest a small server. Ubuntu in WSL was not tested: say so if they choose it.

## 2. Install

As the owner's everyday user, not as root:

```sh
curl -fsSLo tensorsquare-install.sh https://github.com/LI-Vibes-LLC/tensorsquare/releases/latest/download/install.sh
```

Look through the file. It should do what its first lines say: everything under `~/.tensorsquare`, a service of this user, no sudo. Then:

```sh
bash tensorsquare-install.sh
```

It takes about a minute. It gets its own Node, then the newest TensorSquare, and uses both only if checksum and signature are right. It ends with `== Done`. If it says `Stopped:`, that line says why; fix it and run the same command again, it picks up where it was. Its pairing code is not needed.

The command is `~/.local/bin/tensorsquare`. A new terminal knows it as `tensorsquare`; use the full path until then. Did it say that it cannot run in the background? Then part 3 names the line that changes that.

## 3. The walk

```sh
tensorsquare setup --json
```

says what is so on this machine right now. `steps` holds all of them, `next` names the one to do. For that one:

| Field | What you do |
|---|---|
| `say` | Tell the owner this, in your own words. |
| `ask` | Ask it, and wait for the answer. |
| `run.command` | Run it here. With `run.sudo: true` only after a yes. If sudo wants a password, the owner runs the line in a terminal of theirs on this machine. |
| `run.waits` | This line may print a link and then stand still until the owner has opened it. Do not wait for its end: see below. |
| `open` | Give the owner this link to open. |
| `why` | For you, and for the owner if they wonder. |

Then ask it again, until `next` is `null`. Not wanted now? `tensorsquare setup skip <step>`, when the owner says so. `tensorsquare setup again` brings back what was left out. The same step comes back unchanged? Do not run its line a third time: tell the owner, and ask. What needs more than its own words:

- **A line with `waits`:** run it in the background, with what it prints in a file, and read that:

  ```sh
  nohup <the line> > ~/tensorsquare-setup.log 2>&1 &
  sleep 8; cat ~/tensorsquare-setup.log
  ```

  Is there a link in it? Give it to the owner and end your turn. When they have opened it, ask `tensorsquare setup --json` again.
- **browser, t3:** `tensorsquare setup link` prints a link that works once, for ten minutes, for whoever opens it first: the owner. “On your own devices” is the right one, unless they sit at this very machine. “At the address you set” nobody here can check: ask whether only they reach it. If there is neither, the `address` step is still open: do that first, or give them the `ssh -L` line it prints. It runs on the computer they sit at and stays open. The link signs their browser in and goes on to T3 Code, which asks what TensorSquare may do. Through `ssh -L` it does not go on by itself: the owner presses **Connect** on the first screen. Tell them before they press: *the level your own tasks use; with Full access it can also give your agents the memory in one step.* Then end your turn, and look again when they are back. It ran out? Make a new one.
- **memory:** afterwards, if they use Codex: once, in a terminal on this machine, they start `codex`, type `/hooks` and trust the two lines with `tensorbank.mjs`.
- **key:** only the owner does this, in Settings. Never read the key yourself.
- **nights:** “off” is a good answer.

## 4. The first rules

An empty memory helps nobody. With the owner's yes, look for `CLAUDE.md`, `AGENTS.md` and `~/.claude/CLAUDE.md` in the projects they name. Pick **at most seven** things that should hold for every agent: how they want work done, names, limits, things never to do. Short sentences, close to their words. No secrets, nothing about other people.

Show the list and ask which ones hold, and whether each is for every project or for one. Settle only those:

```sh
tensorsquare agent do bank/settle '{"project":"everywhere","kind":"rule","subject":"Tests","statement":"Every fix comes with a test."}'
```

`kind` is `rule` or `decision`, `because` (their reason) is optional. The key of one project is in `tensorsquare agent look bank`. The answer is a ticket and one line that says what would happen, or `Done`, when the owner had just typed that very sentence here. Put the lines of all other rules into your last message, each on a line of its own, exactly as they stand, and ask there for one yes. TensorSquare reads in T3 Code whether you showed them. After the yes, once for each: `tensorsquare agent do --ticket <ticket>`. Outside T3 Code it cannot read the answer: then the owner presses **Yes to all** in their Square, under Make. With quotes in the text, `tensorsquare agent do bank/settle -` reads the same from its input.

## 5. Show that it works

The owner starts a **new** task in T3 Code (an older one has no memory yet), in a project where a rule from part 4 holds, and asks: *“What do you know about how I want you to work here, from before I wrote this?”* It should name the rules from part 4. `tensorsquare setup` then shows the last step as done, because that agent was given one of their rules. If not: `tensorsquare doctor`, and in the Square, Settings, Your machines.

## 6. Tell the owner, then stop

- Their Square is at the `address` that `tensorsquare setup --json` names. A phone gets in with a new `tensorsquare setup link`.
- From now on they can ask any agent in T3 Code: “How do I … in TensorSquare?” or “Do … in TensorSquare for me.” What agents may do there is in Settings.
- New versions show up in Settings and are installed when they press. Going back is one press too, or `tensorsquare go-back`.
- To remove it: `tensorsquare uninstall` keeps their data, and `~/.tensorsquare/app/docs/undo-everything.md` lists the rest, such as the two sudo lines.

Do not go on to use it for other things unless they ask.
