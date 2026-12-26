# Decide who may use it

The Square is one owner's workspace. A paired browser acts as that owner. Use a separate Linux account if other people or programs should have no access. A program running as the installer can read the data, use the local control socket and change the installed code. Agent permissions cannot contain an agent with those shell rights.

## Before installing

Review `install.sh` before running it. It can fetch Node and release files, create an installation under `~/.tensorsquare`, add a command under `~/.local/bin` and write [user services](command-line.md). It probes Tailscale for an address. Review [installation](../install.md) for path choices and [removal](../undo-everything.md) for changes that survive uninstall. The installer itself is part of the [update trust decision](updates-and-releases.md).

`src/main.ts` binds to 127.0.0.1. A proxy can extend access beyond the machine. Keep the main port private. `src/app.ts` checks Host against loopback names and the configured public host. Browser API writes require a matching Origin and, if supplied, same-origin Fetch Metadata. Preserve the expected Host and scheme through a trusted proxy.

## Who can do what

| Caller | What the app grants | Where the boundary is |
| --- | --- | --- |
| Owner in a paired browser | Read the workspace, grant access, approve changes and use connected services. | A stolen session gives the holder that browser's access until removed or expired. T3 Code still enforces its grant. |
| Agent with every project | Use project memory and request reads or actions across the Square. | Area, action and connection rules apply. Some operations always require the owner in the app. |
| Agent with some projects | Use permitted memory, submit a draft in a shareable project, ask a question and, when allowed, guess on a known open call. | The general how, look and do tools require all projects. Project selection alone does not restrict every work tool to a project. |
| Bot | Read and suggest memory in selected projects and use reach tools. | No owner screens or work tools on its listener. The agent permissions panel does not control bot access. |
| Helper launched by the Square | Work on the prompt and material sent to T3 Code. | Recognized internal work cannot operate the whole Square. Certain tasks also get no memory tools. Identification depends on task context. |
| Program under the same Linux user | Read files, call local controls and run the installed command. | Treat it as trusted with the installation, even if its own MCP connection has narrow rights. |
| Another website | Can direct a browser to an address. | The same-origin policy, Strict cookie and request checks limit reading data and submitting changes. A script running in the app's own origin is different. |
| Someone on the private network with the address | Can reach the forwarded listener if network policy permits. | The address alone gives no owner session. A pairing link includes a credential and is different from a plain address. |

`src/main.ts` checks `mustNotKnow` before exposing agent tools. For example, while a comparison runs, a caller without a thread in that project can also lose access. `src/agents.ts` checks whether the caller can operate the Square. Neither check controls files a helper can read independently through its execution environment.

## Assumptions to check

* The Linux account and paired devices are under the owner's control. If either is shared or lost, revoke sessions and tokens from a trusted device. If the account is compromised, assume the backup key and service credentials were readable too.
* The proxy keeps the main address private and forwards the intended Host. A wrong target can expose the owner sign-in surface or send a client to another service. Check the target before pairing or pasting a token. Loopback HTTP relies on the machine being trusted.
* The source of an approval can be identified. T3 Code supplies the task history for chat approvals. A client that cannot establish that history needs approval in the app. If another person controls the owner's T3 account, their messages can appear to be the owner's.
* Installed verification keys and the code using them are trustworthy. A replaced installer can change both. Inspect the downloaded file before execution. Saving it first also avoids running the beginning of a download that later fails. Never pipe an installer download into a shell.
* A recovery copy includes a recent erasure list and the key is safe elsewhere. Loss of the key can make a perfectly intact archive unreadable. Loss of recent erasure history can restore forgotten content.

## Credentials

`src/pairing.ts` issues a one-use code for ten minutes. A new code replaces the previous one. Ten wrong attempts remove it. The session token goes into an HttpOnly, SameSite=Strict cookie with a 90-day maximum age and Secure on the configured HTTPS origin. The server stores a digest and extends its expiry on use after an hour since the last recorded visit. Remove lost devices in Settings.

Each [MCP door](mcp.md) is a separate entry point for programs. `src/connections.ts` stores token digests. The client needs the original bearer token. `src/mcp.ts` checks host, rejects unapproved browser origins and separates token kinds. A bot can read and add memory in selected projects. Reach tools also show shared work such as open goals and posts awaiting predictions. Review that material before granting access. Close the bot door or revoke its token to stop it.

## Data leaving the machine

The table covers application traffic and actions that can cause another program to send data. A destination can see network metadata such as timing and the connecting address even when the request contains no workspace text.

| Recipient | What it receives | When | How to stop it |
| --- | --- | --- | --- |
| Release host and Node distribution host or mirror | Requests for the installer, notice, package and runtime by name | Installation or upgrade when files are needed | Use reviewed local sources and a local runtime mirror, or skip the installation. |
| Update source and package host | Notice request and, on installation, selected archive request | Automatic checks and requested updates | Set updates to off and avoid manual checks. |
| Browser or device | Session responses, displayed work, files and requested exports | Opening the app, refreshing or downloading | Sign out that session and remove its network route if needed. Existing downloads remain. |
| Connected agent or bot | Authorized tool results and project memory. Reach can include posts, questions for votes and open goals. | Initialization and calls | Revoke the connection. Close the bot door for all bots. Review any cached copies. |
| Computer running connector setup | Connector code, configuration and credentials for that connection | Redemption of a setup line | Keep the line private. Revoke the resulting connection and remove its local setup. |
| T3 Code environments | OAuth requests, tool arguments, thread and project identifiers, messages, answers and helper prompts | Connecting, polling and running work | Disconnect the environment. Stop existing work in T3 Code separately. |
| Agent's model service | Material the client passes on, potentially including rules, evidence and tool results | Running an agent, comparison or prediction | Review the client and its provider before starting. Disable automatic jobs and stop existing tasks. |
| GitHub repository API | Followed repository names, issue and release queries and configured GitHub credentials | Following and refreshing repositories | Remove the followed repository and revoke unused credentials. |
| Issue list of the TensorSquare repository | One request that is the same for everybody. No text of the report | Writing a problem report | Do not write one. |
| GitHub issue form | The whole masked report, as parts of the address | The owner presses the button under the preview. GitHub has the text from then on, and it is public after Submit | Copy the text or drop the report in the preview. |
| GitHub search | Repository and search words for feedback | Pressing Look in feedback | Skip the lookup. Pictures and recordings are separate from this query. |
| Website repository and preview host | Page files, media and branch changes. A preview can be visible to anyone with its URL. | Sending a preview, publishing or taking content back | Avoid sending private material. Disconnect the site and remove existing remote copies separately. |
| Connected site | Availability and page checks, authenticated mail reads and acknowledgements, public live data | Site synchronization | Disconnect the site and revoke the mailbox key. |
| Pages and search services reached by the Loop or Stranger | Requests for links, search terms an agent chooses and page checks for quoted words | Research, trial visits and checking results | Turn off the relevant automatic switch and avoid manual runs. Stop any active agent separately. |
| Browser push service | An empty wake-up request for a subscribed endpoint | A question waits while the owner is away | Switch off notifications on that device. |
| Optional transcription program and any service it uses | A local file path and access to the recording | Requesting transcription | Remove `TS_TRANSCRIBE` and restart. Check the program's own retention policy. |

Leftovers reads allowance locally. An approved wish that starts work still uses the T3 Code and model paths above. A network proxy or private network also has its own routing and logging settings. Check those separately.

For search and page checks follow `src/square/packs.ts`, `src/square/github.ts`, `src/square/loop.ts` and `src/square/stranger.ts`. The one-line connector setup is in `src/oneline.ts`. Review `src/square/leftovers.ts` for the local plan files.

### Where to inspect the senders

* [T3 Code](t3-code.md) receives task messages and helper prompts. A connected agent can pass the results to its model. Connector caches can outlive a revocation while offline.
* `src/square/github.ts` handles repository requests. `src/square/site.ts` exchanges site data and messages. Review public files and [website access](website-kit.md) before publishing.
* `src/push.ts` contacts browser push endpoints when enabled. `src/updates.ts` checks for releases according to Settings. An optional transcriber receives the recording path. What that program sends depends on the executable you choose.

Treat replies, repository text and search hits as evidence, meaning source material. They cannot authorize an action. `src/mcp.ts` labels information and `src/bank/redact.ts` filters sensitive patterns. Neither makes arbitrary text safe. Review the exact [approval request](actions.md) and check drafts for private material. See [privacy](../privacy.md) for copies left on other devices.
