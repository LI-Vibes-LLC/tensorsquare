# Collectors

A collector is a small program on a device that reads an approved source and sends it to
TensorBank. The collector reads **Claude Code** and **Codex** (the CLI and the desktop app)
sessions, and names the sessions **T3 Code** runs after their T3 threads. One program, run on a
schedule. On Linux and macOS, `packaging/unix` installs it; on Windows you set it up by hand
(Commands, below).

## What it collects

| Source | Reads | Record source |
|---|---|---|
| Claude Code | `%USERPROFILE%\.claude\projects\<project>\<session>.jsonl` (the main conversation; side-chain transcripts in sub-folders are skipped) | `claude-code` |
| Codex | `%USERPROFILE%\.codex\sessions\YYYY\MM\DD\rollout-*.jsonl` and `archived_sessions\` | `codex` |
| T3 Code | `%USERPROFILE%\.t3\userdata\statev2.sqlite`, read only, for thread names | (none of its own) |

- **When:** each run (every 15 minutes, say, from a scheduled task you register). A session
  is sent only once it has been idle for 15 minutes, so active work isn't re-uploaded constantly.
  A changed session is sent again and becomes a new revision of the same record. Only one run
  works at a time (an OS lock on `collector.lock`, held until the run's process ends); a run that
  finds another still going exits.
- **What it sends:** one record per session, type `conversation`, tagged with its source.
  - **The body:** readable Markdown. Your messages and the agent's replies are kept in full. Tool
    calls are shortened to their name and input, tool results to their first 1,200 characters.
    Private reasoning and system text are left out. Very long sessions keep their beginning and
    end.
  - **The original:** the raw transcript, if it is under 16 MB (larger ones are read as they
    stream and sent as Markdown only).
  - **The project:** the git repository the session worked in (a worktree counts as its main
    repository), else its folder's name. System folders, your home folder, Desktop and
    Downloads, and the Codex app's scratch folder for a thread (`Documents\Codex\<date>\<name>`)
    are no project: the digest step names one later. Rename or merge projects in Projects.
- **Codex specifics:** the context Codex adds to your messages (environment, open pages,
  instructions, browser context) and its system prompts are left out. Sessions Codex runs for
  itself (approval reviewers, spawned helpers) are skipped; their parent session covers them.
  Titles come from Codex's own session names.
- **T3 Code:** T3 runs Claude Code and Codex in threads, and their sessions are already collected
  above, so T3 adds no records of its own (they would be duplicates). Instead, a session a T3
  thread runs takes the thread's **name, project and branch**, and the tag `t3-code`. Renaming a
  thread in T3 updates the record on the next run. The collector opens T3's database read-only
  and reads only its thread, project and provider-reference tables. That database also holds
  T3's sign-in sessions, pairing links and webhook secrets; those are never read.
- **Credentials:** API keys, tokens, private keys, Authorization headers and `password = …`
  style values are replaced with `[REDACTED:…]` **on the PC before sending**. The server applies
  the same rules again.
- **Transport:** each source's batch is piped over your existing pinned SSH connection to
  `tensorbank ingest:batch <source>` on the server. No collector endpoint is exposed on the
  internet. When Tailscale is set up, collectors will enroll with their own scoped credential
  instead.
- **Version:** from 1.6.25 each batch says which collector version sent it
  (`--collector-version=…` over SSH, the `X-Collector-Version` header from a device). Today and
  Connections → Devices point out a collector older than the current release, or one too old to
  say: rebuild it on that computer.

### Files on Windows

| File | Purpose |
|---|---|
| `%LOCALAPPDATA%\TensorBank\bin\tb-collector-claudecode.exe` | The collector, built from `collectors/claudecode` (Go; one dependency, the pure-Go SQLite driver for reading T3) |
| `%LOCALAPPDATA%\TensorBank\bin\collector.json` | SSH settings for your server (no secrets) |
| `%LOCALAPPDATA%\TensorBank\claude-code-state.json`, `codex-state.json` | What has been sent (size, time, record id per session) |
| `%LOCALAPPDATA%\TensorBank\collector.lock` | The run lock: a run holds it (an OS lock) until it ends; the file itself stays between runs |
| `%LOCALAPPDATA%\TensorBank\collector.log` | One line per source per run plus one per change. Rotates at 1 MB |

### Commands

There is no Windows installer yet. Build the collector (`collectors/claudecode`, Go), put it at
`%LOCALAPPDATA%\TensorBank\bin\tb-collector-claudecode.exe`, then either pair it as a device
(`docs/devices.md`; it then needs no SSH settings) or give it SSH settings in `collector.json` beside it.
Over SSH it runs `sudo -n -u tensorbank /srv/tensorbank/bin/tensorbank ingest:batch …` (and `source:due …`) on the
server, so the SSH user must be allowed to run those without a password. The host key is checked strictly against
a known_hosts file you made, never learned.

```powershell
$dir = "$env:LOCALAPPDATA\TensorBank\bin"
# SSH settings (no secrets: the key file stays in your .ssh folder). Use your own user, server, port and file names.
@'
{
  "ssh_exe": "C:\\Windows\\System32\\OpenSSH\\ssh.exe",
  "target": "you@your-server",
  "ssh_args": ["-p", "22", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=yes",
               "-o", "UpdateHostKeys=no", "-o", "UserKnownHostsFile=C:/Users/you/.ssh/tensorbank-known-hosts",
               "-o", "GlobalKnownHostsFile=none", "-o", "ConnectTimeout=10", "-i", "C:/Users/you/.ssh/tensorbank"]
}
'@ | Set-Content -Encoding ascii "$dir\collector.json"

$c = "$dir\tb-collector-claudecode.exe"
Start-Process -Wait $c -ArgumentList '-dry-run','-preview',"$env:TEMP\tb-preview"   # render locally; sends nothing
Start-Process -Wait $c -ArgumentList '-sources','claude-code'                        # one run, one source only

# A run every 15 minutes while you're signed in (a scheduled task of your own; any name):
$a = New-ScheduledTaskAction -Execute $c
$t = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 15)
Register-ScheduledTask -TaskName 'TensorBank collector' -Action $a -Trigger $t
```

To stop collecting, disable that scheduled task (or pass `-sources` in the task to leave one out).
Records already sent stay in TensorBank. You can archive them in the Library (filter Source:
`claude-code` or `codex`).
