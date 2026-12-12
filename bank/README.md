# TensorBank (in `bank/`)

TensorBank is a private, self-hosted memory bank for your AI apps.
- It collects records from your apps, devices and agents and keeps where each came from.
- It organises them into memory: digests, briefs, commitments, people and projects.
- It serves them through its own admin app and over MCP, so ChatGPT, Claude, Codex and your own bots search and save
  memories in one place.

This folder is TensorBank, built into TensorSquare: a Square runs it as its memory module (in Square mode). The changes a
Square needs are recorded in `../docs/fork-ledger.md`.

## Build and test

From the repository root (see `../README.md`): `pnpm install --frozen-lockfile`, `pnpm build`, then the Bank's own
tests with `pnpm --filter @tensorbank/server test`. How each part works is in `docs/`, a guide per feature; its
`docs/runbook.md` is the standalone TensorBank's (inside TensorSquare the Square's guides install, upgrade and back up
the Bank). Use made-up data only while you try it.

## Layout

| Path | What |
|---|---|
| `apps/server` | The server: records, search, the MCP endpoint, OAuth, the AI work queue, backups |
| `apps/web` | The admin app (React) |
| `collectors/claudecode` | A collector for Claude Code, Codex and T3 Code transcripts (Go) |
| `integrations/` | The Claude Code plugin and the OpenAI skill |
| `playbooks/` | The instructions each kind of AI work follows |
| `deploy/`, `packaging/` | The Bank's own systemd install and Unix packages |

## Licence and names

The repository's `LICENSE` and `NOTICE` cover this folder. The names TensorBank, TensorSquare and TensorHall and their
logos are not covered by the licence: see `../TRADEMARKS.md`.
