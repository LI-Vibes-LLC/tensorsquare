# TensorSquare

**The home screen for your AI coding agents, and the memory they share.**

You run Claude Code and Codex in [T3 Code](https://github.com/pingdotgg/t3code). Every new task starts from nothing: the price, the rule about tests, the name you dropped last week. TensorSquare sits beside T3 Code on your own Linux machine, keeps what you settled, tells it to every agent before it starts, and shows you in one place what waits for you.

![The Square, with what needs you beside it](docs/shots/square.png)

- **Your agents know your rules.** Settle "Every bug fix comes with a test" once. Every agent hears it when it starts, and so do the helpers it starts ([how much fits, and the one yes Codex wants](docs/connect-t3.md#2-give-the-agents-tensorbank)). When you change your mind, you see which agents still had the old one.
- **One list of what waits for you.** An agent that is stuck asks here, on your phone too. If you settled the matter before, that stands beside the question.
- **Ask your agent to do it.** "How do I go back to an older version in TensorSquare?" "Make a post from what we finished today." Your agents can do nearly everything you can press. You set how far they go, part by part, and what cannot be taken back waits for your yes.
- **It is yours.** Your own machine, one database file for what you decided, no account, no dependencies, nothing is sent home. Updates from the internet are signed and tried on a copy of your data first, and you can go back.

## Install

**Let an agent do it.** Copy this into a new task in T3 Code. Claude Code or Codex in a terminal work too.

```text
Set up TensorSquare for me and walk me through it.
Read https://raw.githubusercontent.com/LI-Vibes-LLC/tensorsquare/main/docs/setup-for-agents.md first and follow it. It is written for you.
It needs a Linux machine that stays on: this one, another one linked to T3 Code, or a small server. Look which of these I have and pick the best.
Change nothing yet. Show me one plan first, with every line that needs sudo in it, and start when I say go.
Never have me paste a key, a password or a token into this chat.
Tell me in plain words what you are doing, and stop when I have seen it work.
```

**Or by hand,** as your everyday user on the Linux machine that will run it. No admin rights, nothing outside your home folder:

```sh
curl -fsSLo tensorsquare-install.sh https://github.com/LI-Vibes-LLC/tensorsquare/releases/latest/download/install.sh
bash tensorsquare-install.sh
```

It takes well under a minute and ends with a link that signs your browser in. `tensorsquare setup` says what is done and what is next. To open it on your phone you need [Tailscale](https://tailscale.com); the installer prints the one command. Everything it does: [docs/install.md](docs/install.md).

**Only want to look?** The demo is the whole app with a made-up company in it. Installed already: `tensorsquare demo`. Without installing, with [Node](https://nodejs.org) 24.12 or newer (tried on Linux and Windows 11):

```sh
git clone https://github.com/LI-Vibes-LLC/tensorsquare
cd tensorsquare
node src/demo.ts
```

## The four sides, and more

A new Square shows the four sides and the memory. **Settings, Show or hide, Everything** adds the rest.

| | |
|---|---|
| **Make** | What your agents do, on every machine T3 Code knows. Answer them, start tasks, see what was really done. |
| **Share** | Drafts of posts, graphics, articles and short films, made from work that really finished. A number without a source is marked. You post them yourself; the app cannot. |
| **Hear** | What people said back. A request becomes a task in one press. |
| **Learn** | You guess before you post, and see how far off you were. |
| **TensorBank** | The memory: what you decided, why, and who was told. It says so when it does not know. |
| **[The Loop](docs/the-loop.md)** | Paste what you saved, or say what you are after. Agents sort it, build the smallest version in a copy of your project, and count before and after. You say yes or no. |

Also: five questions a day that unstick agents, [your website from here](docs/website.md), [two models on the same job](docs/model-tests.md) with a blind vote, [feedback for an app you use](docs/feedback.md), and [a door for a bot](docs/grok-bot.md). Everything that runs by itself is off to begin with, uses your own plans, and has a daily limit.

![The Loop: the brief, sorted by what to do with it, and the queue](docs/shots/loop.png)

## Everyday

```
tensorsquare status     is it running, where, and the last backup
tensorsquare setup      what is done, and the one next step (setup plan: all of it at once)
tensorsquare pair       a code to sign in another browser or phone
tensorsquare update     look for a new version, and install it if you say yes
tensorsquare go-back    return to an older version that is kept here
tensorsquare doctor     check everything and say what to fix
```

[Every day in the Square](docs/everyday.md) · [Let your agent work it](docs/agents.md) · [Connect T3 Code](docs/connect-t3.md) · [Claude Code, Codex and the desktop apps](docs/connect-desktop-apps.md) · [Updates and going back](docs/updates.md) · [Backup](docs/backup.md) · [Privacy](docs/privacy.md) · [Undo everything](docs/undo-everything.md) · [Known problems](docs/known.md)

[Technical guide](docs/technical/README.md) for installation, operation, integrations and development.

## This is an early version

0.2 is a new, much smaller product than [0.1](https://github.com/LI-Vibes-LLC/tensorsquare/releases/tag/v0.1.0), and still an alpha. An update never replaces 0.1 by itself. Coming from there, or from an earlier TensorBank: [docs/bring-over.md](docs/bring-over.md). The 0.1 code stays on the [`stable`](https://github.com/LI-Vibes-LLC/tensorsquare/tree/stable) branch.

What was tested, and what was not, is in [docs/tested.md](docs/tested.md). In short: Ubuntu 24.04 and 26.04 on x64 and the real T3 Code, Claude Code and Codex, yes. ARM, other Linux systems, and a Mac or Windows as the machine that runs it, no. A computer set up with [T3OS](https://github.com/pingdotgg/t3os) should be a good home for it: 26.04 with the settings T3OS writes was tested, a whole T3OS computer was not.

Found something? Tell an agent of yours: “Report this problem with TensorSquare.” It looks through the [known problems](docs/known.md), writes the report without your private things, and you read and [send it](docs/report.md). Or [open an issue](https://github.com/LI-Vibes-LLC/tensorsquare/issues) yourself. A security problem goes to the [private report](SECURITY.md). Want to help? [CONTRIBUTING.md](CONTRIBUTING.md).

Apache-2.0. TensorSquare is not made by, or connected with, the makers of T3 Code, Claude Code or Codex.
