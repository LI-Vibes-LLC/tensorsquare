# Security

## Reporting a vulnerability

Please report security problems privately, through this repository's own page on GitHub:

1. Open the **Security** tab.
2. Choose **Report a vulnerability**.
3. Describe the problem, the version you tested, and the steps that show it.

Only you and the maintainers see the report until a fix is out. Please don't open a public issue or pull request for a
security problem, and don't post details elsewhere before a fix is out.

## In scope

Everything in this repository: the app, its installer, updater and backups, the connector, and what the setup page tells
an agent to do. Reports we are most glad about:

- a way in for another website, another user of the machine, or a bot beyond what its owner allowed;
- an agent doing more than its owner's settings allow, or getting past the owner's yes;
- words from outside that end up as the owner's own words, rules or decisions;
- a package that is installed without one of our signatures;
- something the owner had forgotten that can still be read, or an update, way back or restore that loses data.

## Known limits, by design

- A program that runs under the same Linux user as TensorSquare can read its files. If you want a wall, give it a user of
  its own ([docs/install.md](docs/install.md)).
- What an agent may do is described, with its limits, in [docs/agents.md](docs/agents.md).

## Out of scope

- Node.js, T3 Code, Tailscale, Claude Code and Codex themselves: please report to their makers.
- Attacks that need the owner's machine, account or keys already in an attacker's hands.
- Load tests against a Square that isn't yours.

## Supported versions

Fixes go into the newest release. It installs from Settings, New versions. Version 0.1 gets no more updates.
