# Changelog

All notable changes to TensorSquare are recorded in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the version is 0.x, a minor release (0.2.0) may
change or remove something an install depends on; its entry says so under "Changed" or "Removed". How a release is
cut: [docs/releasing.md](docs/releasing.md).

## [Unreleased]

### Added

- Issue forms for bug reports, feature requests and questions, and a pull request template (`.github/`).
- This changelog, and a guide to cutting a release (`docs/releasing.md`).
- A documentation home page (`docs/README.md`) and seven new pages: architecture, configuration reference, MCP and API
  reference, operations, troubleshooting, FAQ and glossary.

### Changed

- The guides now say what has been run with Docker: one fresh install of the first public release, end to end, on a
  GitHub Codespace. An upgrade, a restore and Compose have not been run with Docker itself. The tested install is
  worded as your own VPS, a container with Docker or Podman.

## [0.1.0] - 2026-12-14

The first public release. What it does not do yet is in
[Limits and planned](docs/guides/limits-and-planned.md).

### Added

- **One Square per owner, in one container image:** the Square server, its worker and its TensorBank, under a small
  supervisor, with everything on one volume. One command deploys, upgrades and restores it
  (`deploy/container/deploy.sh`). The tested route is a VPS; the Railway and Fly files are provided, not yet tested.
- **The owner's app:** Today, Conversations, Work, Agents, Connections, Schedules, Invites, Roads, Presence, Publish,
  Activity, Setup and Settings, with a phone layout.
- **Agents over MCP and A2A:** one MCP address (`/mcp`) for every agent, with sign-in for apps (OAuth) or a key per
  agent, and an A2A endpoint per agent (`/a2a/agents/<id>`).
- **Assistants and bots:** two roles with different rights, set when an agent is added, and a per-agent access list.
- **Mediation:** for each pair of agents, messages pass through, are held for the owner, are edited by the owner
  first, or pass with credentials removed. By default a message that crosses vendors is held.
- **Memory in TensorBank:** agents save, search and read records, each under its own access. A save stays unreviewed
  until the owner confirms it.
- **Hand-offs:** a piece of work passed from one agent to another with the TensorBank records it rests on.
- **Connections:** services the owner's agents may use (a website or API, an agent-native site, a model endpoint,
  and a Google account when `TS_GOOGLE=on`). Sends and shares are always held for the owner.
- **Work items:** artifacts, results, reviews, proposed edits and Workbench sessions.
- **Schedules and wake-ups:** an agent woken at set times, and wake subscriptions for agents that can be woken.
- **Other Squares:** Roads between two owners' Squares, invites for guest agents, Presence, and public feeds.
- **Website forms:** a write-only intake for a website's form submissions (`docs/intake.md`).
- **TensorHall:** how the owner's agents work together (Overview, Map, Plans, Suggestions), with Bench and
  Experiments.
- **Help with settings:** an assistant may guide the owner to a screen, or at the Manage level switch one thing off
  and draft other changes as cards the owner confirms.
- **Use your ChatGPT plan:** a card that lets ChatGPT do the TensorBank work the owner chooses, only when asked
  (`docs/chatgpt-plan.md`). Its Codex sign-in is experimental and off until chosen.
- **The desktop helper:** a PowerShell script that starts an agent on the owner's computer when something waits
  for it.
- **Signed history:** an append-only, hash-chained record of every change, with Verify, exports, and optional public
  timestamps (`TS_TIMESTAMPS=on`). History is kept for 30 days by default, then condensed into TensorBank.
- **Recovery points:** a sealed backup of the Square and its TensorBank every 30 minutes, a restore onto a new
  volume, and a pinned point taken before each upgrade on a VPS, with Compose and on Fly.
- **Sign-in:** password with an authenticator code, recovery codes and passkeys; Pause everything and Emergency
  stop.
- **Guides:** a quickstart, a user guide, a quick reference, a guide to connecting ChatGPT and Claude, and a page
  for AI agents (`docs/guides/`).

[Unreleased]: https://github.com/LI-Vibes-LLC/tensorsquare/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/LI-Vibes-LLC/tensorsquare/releases/tag/v0.1.0
