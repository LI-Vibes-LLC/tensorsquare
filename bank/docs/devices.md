# Devices (private network)

Collectors on your machines can send to TensorBank over a private network (Tailscale) instead of SSH, each
with its own credential that you can pause or revoke. Until it is set up, a collector keeps using SSH.

## Setting up the private network (once)

1. Create a Tailscale account with your own sign-in, and install Tailscale on the server and on this computer.
   Both join your tailnet.
2. On the server, set TensorBank's device address to the VPS's Tailscale address, in
   `/srv/tensorbank/config/tensorbank.env`: `TB_DEVICE_HOST=100.x.y.z` (and `TB_DEVICE_PORT=7412` if you want a
   different port), then restart TensorBank. The device listener answers only Tailscale addresses, and serves
   nothing but the device API (no admin, no MCP). Nothing is exposed publicly.

## Adding a device

1. **Connections → Devices → Add device**: name it and choose its operating system. TensorBank shows a pairing
   code (single use, valid 15 minutes) and the command to run on that device.
2. On the device, run the command (Windows):
   `& "$env:LOCALAPPDATA\TensorBank\bin\tb-collector-claudecode.exe" pair --server http://100.x.y.z:7412 --code XXXX-XXXX-XXXX`
   The collector exchanges the code for its own token (kept with Windows DPAPI, readable only by your account)
   and switches to device mode. A scheduled task you registered for it (`docs/collectors.md`) carries on as before.
   On Linux or macOS, install the collector package first (below), then run
   `~/.local/share/tensorbank/tb-collector-claudecode pair --server http://100.x.y.z:7412 --code XXXX-XXXX-XXXX`.
   The token is kept in a file only your account can read (mode 0600, in a 0700 folder).
3. The device appears in Connections; the wizard waits for a first sample to arrive and be searchable.

## Linux and macOS

`packaging/unix/build.sh` builds the packages into `dist/collector`, on Linux (it uses GNU `tar`, `sha256sum` and
`stat`; run the collector's tests, `go test ./...` in
`collectors/claudecode`, and `packaging/unix/test.sh` first). There is
one package per machine type: `linux-amd64`, `linux-arm64`, `darwin-arm64` (Apple silicon) and `darwin-amd64` (Intel).

On the machine, unpack its package and run `./install.sh` (as yourself, no sudo). The package's README covers the
options:
- the pinned SSH settings for the backup copy and the AI worker;
- `--worker`;
- `--admin-url` for admin access over Tailscale.

The collector then runs every 5 minutes, from a systemd user timer on Linux or a LaunchAgent on macOS. Pair it as
above. The Mac builds are signed ad hoc, not notarised: the installer clears the download quarantine flag.

## Each device

- **Sources:** which of Claude Code and Codex it may send (items of any other source are refused).
- **Pause / Resume:** a paused device's items wait on the device and are sent once resumed.
- **Revoke:** final. Its token stops working at once, whatever the network says; the device must pair again.
- **Schedule:** each source's interval (Sources) applies to each device on its own: two machines sending Codex
  sessions each run every interval, without taking each other's turn. Pausing all collection (Settings) stops them all.
- A batch is read only after the device's token and its permission for that source are checked, a couple at a time,
  and holds at most 2000 items (the collector sends at most 500).
- Records show the device they came from; the Library can filter by device.

Tailscale identity never grants access by itself: TensorBank checks the device's own token on every request.
