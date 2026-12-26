# Setting up TensorSquare for somebody (written for the agent that does it)

The owner asked you to set up TensorSquare. It is a private web app that runs beside T3 Code on one Linux machine: a home screen for their agents, and TensorBank, a memory all of their agents share. This page is the whole job. Read it once, then begin with part 1.

**How you work here**

- **Look, show one plan, get one “go”, then do it.** Nothing is changed before the go. It covers what stood in the plan, and every line with `sudo` exactly as it stood there. Do not ask about any of that again.
- A line with `sudo` that did not stand in the plan, or came out differently (another port, say), needs a yes of its own. Show it, and say what it is for.
- Small things you decide yourself, and say what you decided. Say in a few plain words what you do next, then do it. The owner may not be a programmer.
- sudo wants a password? The owner runs that line in a terminal of theirs. **No keys, passwords, tokens or pairing codes from the owner in this chat.** The one-time link in part 4 is yours to give to them, once.
- Never pipe a web page into a shell, and never into a root shell. Download, look, then run.
- If a signature or a checksum is refused, stop and say so. Do not look for a way around it.
- Never delete `~/.tensorsquare`: it holds the owner's data. Do not change T3 Code or Tailscale beyond the lines in the plan.

## 1. Look

It needs Linux with systemd that stays on: x64, 400 MB of disk, no admin rights. Ubuntu 24.04 and 26.04 LTS are what it was tested on. Look at the machine you are on:

```sh
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
uname -sm; id -un; systemctl --user show-environment >/dev/null 2>&1 && echo "services: yes"; df -h ~ | tail -1; command -v t3 tailscale; ls -d ~/.t3 ~/.tensorsquare/app/bin/tensorsquare /etc/t3os 2>/dev/null
```

- Is `~/.tensorsquare/app/bin/tensorsquare` there? Then it is installed already: `tensorsquare setup plan` prints what is left as one plan. Show that in place of the one in part 2, and after the go run its last line and go on with part 4. An older version answers that it does not know `plan`: ask whether you may update it (`tensorsquare update --yes`; it backs up first), and only then go on. A `~/.tensorsquare` without it is what an uninstall or a stopped install left, with the owner's data: the installer takes it up again.
- **No `services: yes`?** Where `/run/systemd/system` exists, this user has no services of its own yet, as is usual after `su` or `sudo -iu`. The plan has the line that changes that. Without systemd it runs only as long as somebody keeps it running: another machine is better.
- **`/etc/t3os`?** That is a computer set up with T3OS, for agents only. A good place: it stays on, and T3 Code runs there. What its own notes tell you holds as well. sudo asks for no password there, and the plan still names every line.

**Which machine?** This one, if it is Linux with systemd and stays on, best where T3 Code runs, under the same user. Then there is nothing to ask. If it is not fit, ask the owner once, naming what there is (`t3_environment_links`, or a tool with a name like it, lists the machines linked to T3 Code) and which one you would take:

- **Another linked machine:** after their yes, move this conversation there with `t3_thread_handoff`, and put into it: “Go on setting up TensorSquare on this machine, from part 1 of https://raw.githubusercontent.com/LI-Vibes-LLC/tensorsquare/main/docs/setup-for-agents.md.” Then end your turn. Or start a task there with `t3_thread_launch` and the same words.
- **One that is not linked yet:** `t3_environment_link` shows the owner a card for it. End your turn; its answer comes by itself. Without such tools: does the owner reach it with SSH from here (`~/.ssh/config`)? Then work through that, as their everyday user there.
- **A server to rent:** any provider, Ubuntu LTS, x64, 1 GB of memory is enough. The owner buys it. If it only has `root`, ask, then make an everyday user on it: `adduser --disabled-password --gecos '' <name>`, the owner's `~/.ssh/authorized_keys` copied to that user, and `loginctl enable-linger <name>`. Then sign in with SSH as that user and work as that one, not with `su`.
- **Only Windows or a Mac:** the app runs there by hand, without a background service, as an experiment (`docs/install.md` in the source). For real use suggest a small server. Ubuntu in WSL was not tested: say so if they choose it.

## 2. The plan

On that machine, as the owner's everyday user, not as root:

```sh
f="$(mktemp -d)/tensorsquare-install.sh"; curl -fsSLo "$f" https://github.com/LI-Vibes-LLC/tensorsquare/releases/latest/download/install.sh; echo "$f"
```

That puts one new file into a new folder for temporary files, and it is all that is written before the go. Look through it. It should do what its first lines say: everything under `~/.tensorsquare`, a service of this user, no sudo. Then, with the path it printed:

```sh
bash <that file> --plan
```

This changes nothing. It prints the plan: what you do, with every sudo line, what only the owner does, and what stays off. Send the owner all of it as it stands, from “Your agent” to “Say go”, with one sentence before it: which machine, and why that one. The line in brackets at its end is for you. Then end your turn.

- **“Go”, or a yes in other words:** part 3, and no more questions about it.
- **Something different:** change that, say in one line what is different now, and go on. They need not say go twice.
- **`Stopped:`** says why this machine will not do. Fix it, or go back to part 1.

## 3. Install

```sh
bash <that file>
```

It takes about a minute. It gets its own Node, then the newest TensorSquare, and uses both only if checksum and signature are right. It ends with `== Done`. If it says `Stopped:`, that line says why; fix it and run the same command again, it picks up where it was. Its pairing code is not needed. The command is `~/.local/bin/tensorsquare`. A new terminal knows it as `tensorsquare`; use the full path until then.

Then the line that stood in brackets under the plan, such as `tensorsquare setup skip nights`: what the plan leaves off does not come up again. Leave out what the owner wanted different, and add `door` when they did not want the line for T3 Code. It says that nothing runs? `tensorsquare start --background`, then once more.

## 4. The walk

```sh
tensorsquare setup --json
```

says what is so on this machine right now. `steps` holds all of them, `next` names the one to do now, and `plan` is what is left, as one plan. For the next one:

| Field | What you do |
|---|---|
| `plan` | Who does it. `agent`: you, and its `lines` are covered when they stood in the plan the owner said go to. `owner`: only they can. `off`: nobody. |
| `say` | Tell the owner this, in your own words. |
| `run.command` | Run it here. With `run.sudo: true` only when this very line was in the plan, or after a yes to it. |
| `run.waits` | This line may print a link and then stand still until the owner has opened it. Do not wait for its end: see below. |
| `open` | Give the owner this link to open. |
| `ask` | Only for what the plan did not settle. |
| `why` | For you, and for the owner if they wonder. |

Then ask it again, until `next` is `null`. Not wanted after all? `tensorsquare setup skip <step>`, when the owner says so. `tensorsquare setup again` brings back what was left out. The same step comes back unchanged? Do not run its line a third time: tell the owner, and ask. What needs more than its own words:

- **A line with `waits`:** run it in the background, with what it prints in a file, and read that:

  ```sh
  nohup <the line> > ~/tensorsquare-setup.log 2>&1 &
  sleep 8; cat ~/tensorsquare-setup.log
  ```

  Is there a link in it? Give it to the owner and end your turn. When they have opened it, ask `tensorsquare setup --json` again.
- **browser, t3:** `tensorsquare setup link` prints a link that works once, for ten minutes, for whoever opens it first: the owner. “On your own devices” is the right one, unless they sit at this very machine. “At the address you set” nobody here can check: ask whether only they reach it. If there is neither, give them the `ssh -L` line it prints. It runs on the computer they sit at and stays open. The link signs their browser in and goes on to T3 Code, which asks what TensorSquare may do. Through `ssh -L` it does not go on by itself: the owner presses **Connect** on the first screen. Tell them before they press: *the level your own tasks use; with Full access it can also give your agents the memory in one step.* Then end your turn, and look again when they are back. It ran out? Make a new one.
- **memory:** afterwards, if they use Codex: once, in a terminal on this machine, they start `codex`, type `/hooks` and trust the two lines with `tensorbank.mjs`.
- **key:** only the owner does this, in Settings. Never read the key yourself.

## 5. The first rules

An empty memory helps nobody. Look for `CLAUDE.md`, `AGENTS.md` and `~/.claude/CLAUDE.md` in the projects T3 Code knows, or the ones the owner names. Pick **at most seven** things that should hold for every agent: how they want work done, names, limits, things never to do. Short sentences, close to their words. No secrets, nothing about other people.

This is the one thing that needs a second yes: a rule speaks for the owner. Say for each whether you mean it for every project or for one, and ask for it like this:

```sh
tensorsquare agent do bank/settle '{"project":"everywhere","kind":"rule","subject":"Tests","statement":"Every fix comes with a test."}'
```

`kind` is `rule` or `decision`, `because` (their reason) is optional. The key of one project is in `tensorsquare agent look bank`. The answer is a ticket and one line that says what would happen, or `Done`, when the owner had just typed that very sentence here. Put the lines of all other rules into your last message, each on a line of its own, exactly as they stand, and ask there for one yes. TensorSquare reads in T3 Code whether you showed them. After the yes, once for each: `tensorsquare agent do --ticket <ticket>`. Outside T3 Code it cannot read the answer: then the owner presses **Yes to all** in their Square, under Make. With quotes in the text, `tensorsquare agent do bank/settle -` reads the same from its input.

## 6. Show that it works

The owner starts a **new** task in T3 Code (an older one has no memory yet), in a project where a rule from part 5 holds, and asks: *“What do you know about how I want you to work here, from before I wrote this?”* It should name them. `tensorsquare setup` then shows the last step as done, because that agent was given one of their rules. If not: `tensorsquare doctor`, and in the Square, Settings, Your machines.

## 7. Tell the owner, then stop

- Their Square is at the `address` that `tensorsquare setup --json` names. A phone gets in with a new `tensorsquare setup link`.
- From now on they can ask any agent in T3 Code: “How do I … in TensorSquare?” or “Do … in TensorSquare for me.” What agents may do there is in Settings.
- One of their agents mentions a new version when there is one, and it is installed when they say so or press in Settings. Going back is one press too, or `tensorsquare go-back`.
- Something does not work? “Report this problem with TensorSquare.” An agent writes the report, they read all of it, and they send it.
- To remove it: `tensorsquare uninstall` keeps their data, and `~/.tensorsquare/app/docs/undo-everything.md` lists the rest, such as the two sudo lines.

Do not go on to use it for other things unless they ask.
