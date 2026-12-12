# Opening the private admin GUI

The GUI listens only on the VPS's loopback address, `127.0.0.1:7411`. No public hostname, tunnel
route or firewall rule leads to it. You reach it by forwarding that port over your normal SSH
connection. Tailscale will replace this step once it is set up.

## Before the first sign-in

The owner account must exist. If you haven't created it yet, connect over SSH in your own
terminal session and run:

```bash
sudo -u tensorbank /srv/tensorbank/bin/tensorbank owner:create
```

The GUI then signs you in with the same password and authenticator code as the ChatGPT consent
page. A recovery code also works in place of the authenticator code, and each one works once.

## Open it

Open an SSH tunnel to the server's admin port, then browse to `http://127.0.0.1:7411`; keep the tunnel open while
you use the GUI and press Ctrl+C to close it. On Linux and macOS, `tb-admin.sh` from `packaging/unix` does this for
you (a Windows helper script is not in the public release yet). In PowerShell, the command is:

```powershell
& 'C:\Windows\System32\OpenSSH\ssh.exe' -N -o ExitOnForwardFailure=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o UserKnownHostsFile=C:/Users/you/.ssh/known_hosts -i C:/Users/you/.ssh/id_ed25519 -L 127.0.0.1:7411:127.0.0.1:7411 admin@203.0.113.10
```

## How it is protected

- **Bind address and Host check.** The listener binds to loopback only. Requests whose `Host`
  header isn't `127.0.0.1` or `localhost` are refused, which blocks DNS rebinding and any
  mistaken public route.
- **Sign-in.** Every API call needs an owner session. Sign-in requires your password plus an
  authenticator or recovery code, and it shares the consent page's lockout: 5 failures lock
  sign-in for 15 minutes.
- **Sessions.** A session expires after 1 hour idle or 12 hours total.
  - The browser holds the session token in storage scoped to `http://127.0.0.1:7411` and sends
    it as a header. A cookie would also be sent to every other local service on `127.0.0.1`,
    whatever its port.
  - To sign out everywhere, run `tensorbank sessions:revoke`.
- **Writes.** Changes must be same-origin JSON requests.
- **Browser policy.**
  - The content security policy allows only TensorBank's own scripts and styles.
  - Raw HTML in records is never rendered, and remote images in records are not loaded.
- **Audit.** Every owner change and every sign-in attempt is written to the audit log, which
  you can read under Operations → Health → Activity.

## Finding your way

The sidebar starts with **Daily**, the screens you use most: Today, Ask, Library, Review and
Operations. Today is home: it comes first as shipped and always stays in Daily, but you can move
it down Daily's list (see Customize navigation below). Under Daily are the other sections:
- **Keep track**: Commitments, People, Projects, Watching, Doc Press and Graph.
- **Bring in**: Import and Sources.
- **AI and access**: Connections, Agents, Voice and Access.
- **Admin**: Setup, Overview and Settings.

Each section heading folds its screens away and opens them again. Keep track and Bring in start
open; the other two start folded, with their screens named under the heading. This browser
remembers what you opened or folded. The screen you are on always shows, even in a folded section.

Arrange it to suit you with **Customize navigation**, at the foot of the sidebar. Switch **In
Daily** on to add a screen to Daily, or off to keep it under its own section. Any screen except
Today can leave Daily; Ask, Library and Review then go under Keep track, and Operations under
Admin. The arrows set the order within each section, Today's place in Daily too; the screens you
add to Daily come after Daily's own. **Reset** puts it back as shipped. The
arrangement is kept on the server, so every browser you sign in from shows the same. Screens added
by a later update start in their own sections.

**On a phone** the sidebar becomes a tab bar along the bottom: four screens, then **Menu**. Menu
opens every other screen, Daily first, with Search at the top and Customize navigation, who is
signed in and Sign out at the foot. In Customize navigation on a phone you also choose the tab
bar's four screens; that choice is kept on that phone.

**Operations** groups its tabs:
- **AI work**: Work queue, Handoffs, Submissions and Playbooks.
- **Automation**: Workers, Schedules and Jobs.
- **Quality**: Model Lab and Yield.
- **Health**: Activity, System and Graph health.
- **Data care**: Backups and restore, and Retention.

Ctrl+K (or **Search or jump to**) finds any screen, tab or setting by name, as well as your records.

## Shortcuts

| Key | Action |
|---|---|
| Ctrl+K | Search records, or jump to a screen, tab or setting |
| `/` | Focus the library search |
| `j` / `k` or ↓ / ↑ | Next or previous result |
| Esc | Close the record panel |
| Ctrl+Enter | Save in the editor |

Search syntax:
- words are combined with AND;
- `"exact phrase"`;
- `prefix*`;
- `-exclude`;
- filters, as apps' search reads them: `tag:name`, `project:"Big Project"`, `type:note`, `source:manual`,
  `kind:source` or `kind:derived`. Each becomes the Library's own filter (a chip) once followed by a space, or on Enter.

The Tags list holds the 50 commonest; **Find a tag** above it finds any other by name.

Matching is stemmed, so "interviewing" finds "interview".
