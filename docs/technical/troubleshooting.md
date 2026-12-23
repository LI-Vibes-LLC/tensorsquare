# Find the cause

Start with `tensorsquare status` and `tensorsquare doctor` on the installation machine. Check the data path, running version, port and latest backup before changing anything. Read the [service log](command-line.md) for the first failure.

## Installation and recovery

| Symptom | Meaning and next step |
| --- | --- |
| Configuration line refused | The shell and service cannot safely share that line. Fix the named assignment using [configuration](configuration.md). |
| Folder refused or another service owns the installation | Check the resolved paths and unit owner. Choose a dedicated directory outside other installations. Do not remove another copy's files. |
| Address in use or bot door failed | Compare configured ports with active listeners. Use distinct free ports and adjust forwarding. |
| Local page works but private address fails | Check the proxy target, scheme and public origin. Confirm that the proxy points at the main port and the address is private. |
| Install, update or restore already running | Another operation holds the lock. Check status and let it finish. |
| Restore cut off | Repeat restore with the same archive. Preserve the staging folder and journal. |
| Different backup key | Find the key saved with that installation. Making a new one cannot open the archive. |
| Missing file, failed seal or failed integrity check | Preserve the originals. Check disk space and verify another copy before restoring. |
| Data written by a newer version | Use the matching or newer release. Use [go-back](updates-and-releases.md) for a planned downgrade. |
| Notice unsigned or package digest wrong | Discard the suspect download. Check source and release pairing. Keep the working copy. |
| No automatic backup | Check the user timer and its service log. Make and verify a manual backup now. |

See `bin/tensorsquare`, `install.sh`, `src/backup.ts` and `src/updates.ts`.

## Browser and MCP

| Status | Check |
| --- | --- |
| 400 | Send a single valid JSON object and a supported protocol version. Read the field error. |
| 401 | Pair the browser again or check the bearer token for that connection. |
| 403 or 421 | Check Host, Origin, proxy setup, door, project and permissions. Avoid forwarding browser cookies to MCP. |
| 404 or 405 | Check path and method. MCP takes POST only. A missing ticket can also mean a different connection or thread. |
| 408 | MCP did not receive the body within ten seconds. Check the client and proxy. |
| 409 | Read current state again. Replace stale fields or request fresh approval. |
| 413 or 415 | Reduce the body or correct Content-Type. Use the upload route for media. |
| 429 | Stop adding work until the queue has room. |
| 500 or failed tool | Inspect the log and the tool text. Check whether any write finished before retrying. |

`src/mcp.ts` uses -32700 for invalid JSON, -32600 for an invalid request, -32601 for an unsupported method and -32602 for an unknown tool or invalid argument container. List tools again. Tool failures can arrive with HTTP 200. See [MCP](mcp.md).

For `src/t3client.ts` errors, check reachability for `offline` and reconnect for `signin`. For `access` compare the grant with the task mode. For `refused` read the returned reason. For `protocol` check the base address and response format. When delivery is uncertain, inspect the task first.
