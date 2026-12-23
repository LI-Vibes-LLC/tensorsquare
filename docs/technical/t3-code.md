# Connect T3 Code

TensorSquare calls T3 Code to show tasks, retrieve questions and send work. A task can also call back through [MCP](mcp.md) for memory. Each direction has its own credentials. Follow the [connection guide](../connect-t3.md) to grant access.

## First check

Use a paired browser on a machine that can open the T3 Code address. Choose **Connect T3 Code**, enter the address and approve **Read only** in T3 Code for an inspection. Return to Make and compare a recent task with the original thread. A connected machine with no tasks can have an empty list. Check the machine in Settings before assuming sign-in failed.

This first check gives the Square a view of work. To test memory in the other direction, configure TensorBank for agents as described in the [guide](../connect-t3.md), then start a new task in a known project. Ask it to call `memory_brief`. Compare the returned project and rules with the project's startup text in TensorBank. An empty project should have no settled rules. An unexpected project calls for checking the repository and machine mapping before saving anything.

## From the Square

`src/t3look.ts` checks local addresses. `src/t3client.ts` accepts HTTPS and local loopback HTTP. It registers an OAuth client, opens the authorization flow with an S256 challenge and exchanges the returned code using the verifier. `src/t3.ts` reads the environment and stores the token and expiry through `src/secrets.ts`.

`T3Hub` uses environment links and project and thread lists to locate work. Thread reads supply activity. `t3_pending_request` lists and reads outstanding requests. With sufficient permission the hub can answer, launch threads, send messages, interrupt and organize work. Check the machine and thread together when tracing a task.

Read only allows inspection. A task above the granted level can refuse changes. The launch modes offered here are `approval-required`, `auto-accept-edits` and `auto`. The ordinary launch fallback asks for approval. Some automated work requests `auto` and a separate worktree for a project. Review automation before enabling it. A worktree separates files and does not isolate credentials. The Square's own [agent restrictions](actions.md) are a separate check.

## From an agent

`src/t3memory.ts` reads and changes T3 Code's MCP server entries with `t3_mcp_servers_read` and `t3_mcp_server_update`. A local connector can use a config file and machine name. A per-project HTTP entry carries a bearer token and project header. Treat that configuration as secret. Local setup can also update helper hooks. See `src/claudehelpers.ts` and the connector for `CLAUDE_CONFIG_DIR` and `CODEX_HOME`. When disconnecting, verify removal on linked machines and revoke any remaining connection.

If a request times out, inspect the thread before repeating it. `T3Error.unsure` marks cases where the reply may have been lost after the action ran.
