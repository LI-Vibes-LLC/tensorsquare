# What was tested, and what was not

As of 0.2.0-alpha.8 (26 December 2026).

**On Ubuntu 24.04 and 26.04 (x64), in fresh containers, before each release**

- About 130 checks of the installer ([test/install-container.sh](../test/install-container.sh)): install, running it again, a bad download, a changed package, `status`, `doctor`, backup and restore, update, a version that does not start, an update or a way back that is cut off, uninstall with and without the data, and starting by hand where there is no service. T3 Code and Tailscale files stayed byte for byte the same.
- About 1,000 tests of the app, with made-up data only.
- The installer with a real systemd ([test/install-systemd.sh](../test/install-systemd.sh)), on one of GitHub's machines: install, a killed app that comes back by itself, the daily backup, an update, the way back pressed in the app, a version that does not start, uninstall.
- With the real T3 Code, Claude Code and Codex, and a stand-in for the services of their makers ([test/real-programs.sh](../test/real-programs.sh)): rules reach the agent, its helpers and the next task; an answer given in the Square reaches the agent; an agent settles something only after its owner's yes; nothing is left behind after uninstalling. These programs change every week, so this is run before each release.
- From 0.2.0-alpha.3 to this version and back, with the old version's own code.
- On 26.04 with the settings files that [T3OS](https://github.com/pingdotgg/t3os) writes for Claude Code and Codex: its notes and your rules both reach the agent, and nothing of ours is left after uninstalling.
- An agent that had nothing but the setup prompt installed it on an empty machine and walked its owner through every step. The owner, Tailscale and systemd were played by us.

**Not tested yet**

- ARM (a Raspberry Pi, an ARM server). It should work.
- Other Linux systems than Ubuntu.
- A whole computer set up with T3OS, with its firewall and its private screens. Only its settings files were tried, in containers.
- 26.04 with a real systemd. Its containers have a stand-in; the real one was tried on 24.04.
- A Mac or Windows as the machine that runs it. By hand it starts on both in principle; there is no background service there. The connector for desktop apps does run on Windows, macOS and Linux.
- Notices on a real phone.
- A bot through the bot door from outside.
- The ChatGPT desktop app in an ordinary chat. Codex threads in it should work.
- Publishing to a real website from start to end, with real votes.

If you try one of these, [tell us how it went](https://github.com/LI-Vibes-LLC/tensorsquare/issues).
