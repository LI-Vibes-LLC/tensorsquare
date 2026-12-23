# The prompt that sets it up

Copy this into a new task in T3 Code. Claude Code or Codex in a terminal work too.

```text
Set up TensorSquare for me and walk me through it.
Read https://raw.githubusercontent.com/LI-Vibes-LLC/tensorsquare/main/docs/setup-for-agents.md first and follow it. It is written for you.
It needs a Linux machine: this one, another one linked to T3 Code, or a small server. Look which of these I have, then ask me once which one to use.
Ask me before anything that needs sudo, and never have me paste a key, a password or a token into this chat.
Tell me in plain words what you are doing, and stop when I have seen it work.
```

## What happens then

1. Your agent looks where it is and which machines T3 Code knows, and asks you which one TensorSquare should live on.
2. It downloads one file, the installer, and runs it there under your everyday user. That file comes from GitHub, and your agent looks through it first. It then uses only a TensorSquare that carries our signature, and checks Node against its official checksum.
3. It gives you one link. That signs your browser in and goes on to T3 Code, where you choose what TensorSquare may do.
4. It gives your agents in T3 Code the shared memory, and proposes a few first rules from the `CLAUDE.md` and `AGENTS.md` you have. You say which ones hold, and where: for every project, or for one.
5. You start a new task in a project where they hold, and ask what it knows about how you want to work. When it names your rules, it is done.

You can stop at any point. “Go on with setting up TensorSquare” picks it up where it was, because the state is looked at and not remembered: `tensorsquare setup` shows it to you as well.

By hand instead: [install.md](install.md). What your agent reads: [setup-for-agents.md](setup-for-agents.md).
