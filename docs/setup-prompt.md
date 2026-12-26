# The prompt that sets it up

Copy this into a new task in T3 Code. Claude Code or Codex in a terminal work too.

```text
Set up TensorSquare for me and walk me through it.
Read https://raw.githubusercontent.com/LI-Vibes-LLC/tensorsquare/main/docs/setup-for-agents.md first and follow it. It is written for you.
It needs a Linux machine that stays on: this one, another one linked to T3 Code, or a small server. Look which of these I have and pick the best.
Change nothing yet. Show me one plan first, with every line that needs sudo in it, and start when I say go.
Never have me paste a key, a password or a token into this chat.
Tell me in plain words what you are doing, and stop when I have seen it work.
```

## What happens then

1. Your agent looks at the machine it is on. If that one stays on and fits, it takes it. If not, it names the machines you have and asks you once.
2. It shows you one plan. Until then it has only fetched one file, the installer, to read it: what it will do, with every line that needs `sudo` as it will be run, what only you can do, and what stays off. You say “go”, or what should be different. After that it does not ask about these things again.
3. It runs one file, the installer, under your everyday user. That file comes from GitHub, and your agent looks through it first. It uses only a TensorSquare that carries our signature, and checks Node against its official checksum.
4. It gives you one link. That signs your browser in and goes on to T3 Code, where you choose what TensorSquare may do.
5. It gives your agents in T3 Code the shared memory, and proposes a few first rules from the `CLAUDE.md` and `AGENTS.md` you have. You say which ones hold, and where: for every project, or for one.
6. You start a new task in a project where they hold, and ask what it knows about how you want to work. When it names your rules, it is done.

You can stop at any point. “Go on with setting up TensorSquare” picks it up where it was, because the state is looked at and not remembered: `tensorsquare setup` shows it to you as well, and `tensorsquare setup plan` says what is left as one plan.

Only want to see the plan? `bash tensorsquare-install.sh --plan` prints it and changes nothing ([where that file comes from](install.md#the-one-command)).

By hand instead: [install.md](install.md). What your agent reads: [setup-for-agents.md](setup-for-agents.md).
