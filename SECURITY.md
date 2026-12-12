# Security

## Reporting a vulnerability

Please report security problems privately, through this repository's own page on GitHub:

1. Open the **Security** tab.
2. Choose **Report a vulnerability**.
3. Describe the problem, the version or commit you tested, and the steps that show it.

The report is visible only to you and the maintainers until a fix is published. Please don't open a public issue,
pull request or discussion for a security problem, and don't post details elsewhere before a fix is out.

## In scope

Everything in this repository, as published:

- the Square (`apps/`) and the TensorBank it includes (`bank/`): sign-in and passkeys, the owner's and agents' access,
  the MCP and OAuth endpoints, the stored data and its keys, backups, recovery points and restores;
- the install and upgrade scripts (`deploy/`): the systemd install, `promote.sh`, `recovery.sh`, the container image
  and `deploy.sh`;
- the Claude Code plugin and the other integrations in this repository.

Useful reports include a way to reach another owner's data, a key or secret that leaves the host unasked, an agent
acting beyond what its owner allowed, a recovery point that can be read without its key, or an upgrade or restore that
loses data it says it keeps.

## Out of scope

- Problems in third-party packages: please report them to their own projects (we update when they publish a fix).
- The hosting platforms themselves (Railway, Fly.io, your VPS provider) and your own host's configuration.
- Attacks that need the owner's own machine, account or keys already in an attacker's hands.
- Load or denial-of-service tests against a Square that isn't yours.

## Supported versions

Fixes go into the latest release. How to upgrade each kind of install is in `docs/hosting.md`.
