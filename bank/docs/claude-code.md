# Claude Code

TensorBank ships a Claude Code plugin marketplace in `integrations/claude-code`, with two plugins:

| Plugin | What it adds |
| --- | --- |
| `tensorbank` | The TensorBank MCP connection (your TensorBank's address, from `TENSORBANK_MCP_URL`), the commands `/tensorbank:ask`, `/tensorbank:save`, `/tensorbank:brief` and `/tensorbank:work`, and the `tensorbank-worker` subagent that does AI work by the playbooks. |
| `tensorbank-brief` | Optional: at the start of each session, reminds Claude that TensorBank is there and to check it for context on the project. |

## Install (once, on the PC)

First tell the plugin where your TensorBank is: its public address followed by `/mcp` (Connections →
*Use TensorBank across ChatGPT* shows it). Claude Code reads it from the environment when it starts; with
it unset the plugin's connection does not start.

```powershell
[Environment]::SetEnvironmentVariable('TENSORBANK_MCP_URL', 'https://<your TensorBank>/mcp', 'User')   # then restart Claude Code
```

On Linux or macOS: `export TENSORBANK_MCP_URL=https://<your TensorBank>/mcp` in your shell profile.

On Windows (PowerShell):

```powershell
claude plugin marketplace add "<your TensorSquare clone>\bank\integrations\claude-code"
claude plugin install tensorbank@tensorbank
claude plugin install tensorbank-brief@tensorbank   # optional
```

On Linux or macOS, from the root of your TensorSquare clone:

```sh
claude plugin marketplace add "$PWD/bank/integrations/claude-code"
claude plugin install tensorbank@tensorbank
claude plugin install tensorbank-brief@tensorbank   # optional
```

Then open Claude Code, run `/mcp`, choose `plugin:tensorbank:tensorbank` and sign in. TensorBank asks
you (in its admin sign-in) to approve a new connection; name it **Claude Code**. It is an ordinary
connection: Connections shows it, its access can be limited there, and it can be retired. Claude Code
identifies itself with a client metadata document (`https://claude.ai/oauth/claude-code-client-metadata`,
callbacks on `localhost`), so `claude.ai` is on TensorBank's metadata host list (`TB_CIMD_HOSTS`, default
`chatgpt.com,claude.ai`); without it the sign-in page says "Unknown or disallowed client".

## Claude.ai (web, desktop and mobile apps)

Claude.ai connects as a custom connector: **Settings → Connectors → Add custom connector**, name
*TensorBank*, URL `https://<your TensorBank>/mcp`. Claude registers itself with TensorBank and you
sign in and approve it as a new connection (name it **Claude**). Its callback,
`https://claude.ai/api/mcp/auth_callback` (or the claude.com one), is on TensorBank's allowed list.
In a chat, enable the connector from the tools menu. It can search, fetch and save memories, and do
AI work if you ask it to ("do the pending TensorBank work"). If the sign-in fails, the audit log
(Operations → Activity, `oauth.*`) says why.

## Doing AI work

`/tensorbank:work` hands pending work (summaries, digests, briefings, whatever the playbooks define) to
the worker subagent, which follows each playbook, cites the records it was given and submits the
results. The server checks every result exactly as it does ChatGPT's.

Which connection does which kind of work is set in **Operations → Workers**: an ordered list per task,
with a fallback time after which the next worker may take an item. With no list, any connection may.

## Running it unattended (PC headless worker)

The PC can run the work on a schedule with your Claude Code (or Codex) subscription, starting the agent
only when there is work for it:

On Linux and macOS the collector package installs this worker (`tb-worker.sh`). Build the packages and unpack the one
for this machine ([devices.md](devices.md), Linux and macOS), then, in its `tensorbank-collector` folder, run the
installer with the VPS's pinned SSH settings and `--worker`:

```sh
./install.sh --ssh-target you@your-vps --ssh-key ~/.ssh/tensorbank --ssh-known-hosts ~/.ssh/tensorbank-known-hosts \
  --worker claude --worker-connection "Claude Code"
```

The Windows installer for the scheduled task is not in the public release yet; `dev/tb-worker.ps1` is the worker it
runs.

The "TensorBank AI worker" task asks TensorBank, over the collector's pinned SSH connection, how much
work that connection may take now (`tensorbank work:pending '<connection>'`; it counts the routing, so a
worker that is second in line sees nothing until the fallback time). If there is none, it stops without
starting the agent. Otherwise it runs `claude -p` (with only the TensorBank tools allowed) or
`codex exec --sandbox read-only`, one run at a time, stopped after 40 minutes. It logs to
`worker.log` in the settings folder: `~/.config/TensorBank` on Linux, `~/Library/Application Support/TensorBank` on
macOS, `%LOCALAPPDATA%\TensorBank` on Windows.

The agent must already be signed in to TensorBank (above for Claude Code; `codex mcp login tensorbank`
for Codex), and the connection name must match the one in Connections.
