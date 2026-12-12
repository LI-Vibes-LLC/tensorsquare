# TensorBank collector for Linux and macOS

This package collects your Claude Code, Codex and T3 Code sessions into TensorBank. It runs as you, with no sudo and no
system services. It can also copy TensorBank's encrypted backups to this machine, and run TensorBank's AI work with
Claude Code or Codex on your subscription.

## Install

1. Unpack the package for this machine:
   - Linux: `linux-amd64` or `linux-arm64`.
   - Mac: `darwin-arm64` for Apple silicon, `darwin-amd64` for Intel.
2. In the unpacked `tensorbank-collector` folder, run:

   ```sh
   ./install.sh
   ```

   This copies everything to `~/.local/share/tensorbank` and runs the collector every 5 minutes. On Linux it uses a
   systemd user timer; on macOS, a LaunchAgent.
3. In TensorBank, open **Devices**, add this machine, and run the pair command it shows here.

To copy backups here, give the installer the VPS's SSH settings too. These are your SSH key and a known_hosts file
holding the VPS's host key, which is checked strictly and never learned:

```sh
./install.sh --ssh-target you@your-vps --ssh-key ~/.ssh/tensorbank --ssh-known-hosts ~/.ssh/tensorbank-known-hosts
```

To run the AI worker as well, add `--worker` (`claude` or `codex`), the connection's name as it is in Connections
(`--worker-connection`) and how often it checks, in minutes (`--worker-minutes`). For admin access over Tailscale, add
`--admin-url` with your TensorBank's tailnet address. A complete example:

```sh
./install.sh --ssh-target you@your-vps --ssh-key ~/.ssh/tensorbank --ssh-known-hosts ~/.ssh/tensorbank-known-hosts \
  --worker claude --worker-connection "Claude Code" --worker-minutes 15 \
  --admin-url "https://tensorbank.example.ts.net"
```

With those set:
- **Backups** are copied daily at 11:00, and after you log in, into `~/TensorBankBackup`. Each one is checked against
  the backup key, which is fetched once into the settings folder. That file is readable only by you; keep a second copy
  in your password manager.
- **The AI worker** checks for pending work every `--worker-minutes`, and starts Claude Code or Codex only when there
  is some.
- **Admin access:** `~/.local/share/tensorbank/tb-admin.sh` opens the admin GUI. It goes over Tailscale when
  `--admin-url` is set, otherwise through an SSH tunnel.

## Files

| What | Where |
| --- | --- |
| The collector and the scripts | `~/.local/share/tensorbank` |
| Settings, logs, the device token and the backup key, all readable only by you | Linux: `~/.config/TensorBank`; macOS: `~/Library/Application Support/TensorBank` |
| The schedules | Linux: `~/.config/systemd/user/tensorbank-*.timer`; macOS: `~/Library/LaunchAgents/com.tensorbank.*.plist` |

On Linux the timers run while you're logged in. To keep them running when you're not, run
`sudo loginctl enable-linger $USER`.

The macOS builds are signed ad hoc, not notarised. The installer clears the quarantine flag macOS puts on downloaded
files, so they run without a Gatekeeper prompt.

## Uninstall

```sh
~/.local/share/tensorbank/install.sh --uninstall
```

This removes the schedules. Your files and settings stay where they are until you delete them.

## Building the packages

`packaging/unix/build.sh` builds them, on Linux: it uses GNU `tar`, `sha256sum` and `stat`, which a stock Mac doesn't
have. If you distribute a package you built, include with it the licence texts and notices of the Go modules compiled
into the collector (listed in `collectors/claudecode/go.sum`) and of the Go standard library, besides `LICENSE` and
`NOTICE`.
