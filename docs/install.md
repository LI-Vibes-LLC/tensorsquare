# Installing TensorSquare

The shortest way is to let an agent do it with you: [setup-prompt.md](setup-prompt.md) has the words to paste. This page is the way by hand, and says exactly what the installer does.

## What you need

- A Linux machine that stays on: a small server, or a computer at home. Tested on **Ubuntu 24.04 LTS** and **26.04 LTS** (x64), also with the settings that [T3OS](https://github.com/pingdotgg/t3os) writes on 26.04. ARM should work but has not been tested.
- Your everyday account on it. **No admin rights**, no sudo.
- About 400 MB of free disk space, and internet for the download of Node.
- `curl` or `wget`. Ubuntu servers have `curl`; if not: `sudo apt install curl`.

Optional:
- [Tailscale](https://tailscale.com/download), to open it from your phone or laptop.
- [T3 Code](https://github.com/pingdotgg/t3code), to see your agents. TensorSquare works without it.

## The one command

As your everyday user. The installer is one file, and it is enough:

```sh
curl -fsSLo tensorsquare-install.sh https://github.com/LI-Vibes-LLC/tensorsquare/releases/latest/download/install.sh
bash tensorsquare-install.sh
```

It gets the newest version from GitHub and uses it only when it is signed with TensorSquare's key and is, byte for byte, the package that was signed. What is not signed is deleted and not used. Both keys to check it stand in the installer itself. So it is this one file that you trust: it comes from GitHub over https, and you can read it before you run it.

From a copy of the TensorSquare folder it installs exactly that copy, and downloads only Node. No signature is checked then, because it is your folder:

```sh
bash install.sh
```

Without internet for GitHub: put the two files of a version (`tensorsquare-update.json` and `tensorsquare-<version>.tar.gz`) into one folder and name the first: `TS_UPDATE_URL=/full/path/tensorsquare-update.json bash tensorsquare-install.sh`. They are checked in the same way.

On a small server it took 9 seconds.

Want to know first what it would do? This looks, changes nothing, and prints one plan, with every line that needs `sudo`:

```sh
bash tensorsquare-install.sh --plan
```

## What it does, step by step

1. **Checks the machine.** Linux, x64 or ARM, enough disk space, not run as root. On anything other than Ubuntu LTS it says so and goes on.
   It also checks where everything goes, before it writes anything (see [Where your data may live](#where-your-data-may-live)), and that the background service files are not another TensorSquare's.
2. **Looks at what is there.** If T3 Code or Tailscale is installed, it says so and leaves them exactly as they are. It never installs, changes, starts or stops either one.
3. **Gets Node 24.24.0**, the version TensorSquare is tested with, from nodejs.org. It checks the download against Node's official checksum (written into the installer) and refuses a download that does not match. This copy of Node is TensorSquare's own; any other Node on the machine is left alone.
4. **Copies the app** to `~/.tensorsquare/releases/<version>`.
5. **Makes your settings and data folder**, once: `~/.tensorsquare/config.env` and `~/.tensorsquare/data`, readable only by you. (For another data folder, give it on the first install: `TS_DATA=/full/path bash install.sh`. From then on `TS_DATA` in `config.env` names it, for the service, the command and every later install and upgrade alike.) It also makes the backup key. Running the installer again never replaces them; it only corrects the private address if Tailscale serves it on another port, or if its port leads to another program now.
6. **Sets up a background service** (a systemd user service), so it starts by itself, plus a daily backup and a service that installs new versions when you ask for one. A service file it did not write is never replaced.
7. **Writes the private address** into `config.env` if Tailscale already knows this machine, then **starts it once**, with every setting in place, and waits until this version answers for this data folder.
8. **Prints** the address, a pairing code, and the Tailscale command for your other devices.

After that, `tensorsquare setup` says what is done and the one next step: staying on after you log out, the private address, your first browser, T3 Code, the memory for your agents, a first rule, the key of your backups, and one look whether it works. It looks at what is so each time, so it is right whoever did a step: a rule counts when a task can hear it, the memory for each T3 Code by itself, the key when you said that it is put away, and the last step when an agent in one of your tasks was really given a rule of yours. `tensorsquare setup link` gives one link that signs a browser in and goes on to T3 Code. `tensorsquare setup skip <step>` leaves one out, and `tensorsquare setup again` brings all of them back. The first screen shows the same list.

It listens on `127.0.0.1` only: nothing on your network or the internet can reach it directly.

## Where everything is

| Path | What |
|---|---|
| `~/.tensorsquare/app` | the version in use (a link into `releases/`) |
| `~/.tensorsquare/node` | its own Node |
| `~/.tensorsquare/config.env` | your settings: port, data folder, private address |
| `~/.tensorsquare/data` | your data: `square.db`, `files/`, `backups/`, `keys/` |
| `~/.tensorsquare/recover.sh` | finishes or undoes an update that was cut off, before TensorSquare starts |
| `~/.local/bin/tensorsquare` | the command |
| `~/.config/systemd/user/tensorsquare*.{service,timer}` | the background service, the daily backup and the updates |

## Where your data may live

The installer, the command and the uninstaller all check the data folder the same way, every time they run, and refuse one that breaks these rules (nothing is written or removed then):

- Its path has only letters, numbers, dots, dashes, underscores and slashes, and is a full path. No spaces, apostrophes, `$` or `#`: the service reads `config.env` without a shell, so such a path could be read two ways.
- Inside `~/.tensorsquare` it may only be `~/.tensorsquare/data`. Anywhere else it must not be, hold or lie inside `~/.tensorsquare`, your home folder itself, `~/.config/systemd/user`, `~/.local/bin`, or another TensorSquare's folders. Links are followed first, so a link that leads into those counts as inside them.
- On the first install it must be new, empty, or an earlier TensorSquare data folder.

`config.env` itself holds only comments and `NAME=value` lines, with no spaces, quotes or `$` in a value. If a line is not like that, the installer and the command name the line and stop until you fix it.

**One TensorSquare per Linux user** gets the background service. A second copy in another folder (`TS_HOME=...`) is refused with the folder of the first one; use that one, or remove it first.

## If it stops part way

Fix what it says, then run the same command again. It picks up where it stopped: what is already done and checked is kept, and a download that was cut off is resumed (and checked again).

## Opening it from your phone or laptop

Both devices need Tailscale, signed in to the same account. The installer prints one command, for example:

```sh
sudo tailscale serve --bg --https=443 http://127.0.0.1:7777
```

This one step needs admin rights, because it changes Tailscale; that is why the installer only prints it. If something else already uses port 443 on Tailscale, the installer picks another port (8444, 8445 or 8446) and leaves the existing one alone. If all four are in use, it says so and prints no command, and sets no address; free one, then run the installer again. Then open `https://<your machine>.<your tailnet>.ts.net` (with the port, if it is not 443) and type the pairing code.

The address is private to your own devices, unless somebody switches Tailscale Funnel on for it: that opens it to the internet, and `tensorsquare setup` then says so and names the line that ends it. To turn the address off: `sudo tailscale serve --https=443 off` (with your port).

An address of another kind (a web server or a tunnel of your own) you set yourself, as `TS_PUBLIC_ORIGIN` in `config.env`. TensorSquare cannot check who reaches that one, and says so wherever it shows it.

**No Tailscale, and the machine is a server you reach with SSH?** From your computer:

```sh
ssh -L 7777:127.0.0.1:7777 you@your-server
```

Then open `http://127.0.0.1:7777` on your computer while that SSH window stays open.

## Pairing a browser

```sh
tensorsquare pair
```

gives a code like `ABCDE-FGHJK`. It works once, for 10 minutes. Type it in the browser you want to use; that browser stays signed in. Each phone or laptop is paired once.

## Answering out loud, on this machine (optional)

The microphone on your phone's keyboard already works in every box. If you would rather record, TensorSquare can hand the recording to a speech program of your own. Nothing is sent anywhere, and none is included.

Write a small program that takes the path of a recording (WebM or MP4 sound) and prints the words, make it executable, and name it in `~/.tensorsquare/config.env`:

```sh
TS_TRANSCRIBE=/home/you/bin/words
```

Restart with `tensorsquare stop` and `tensorsquare start`. A microphone button then appears in your five minutes. It has two minutes per recording.

## When there is no background service

Some machines have no systemd user session (containers, some servers, some minimal installs). The installer says so. Start it by hand:

```sh
tensorsquare start            # runs in this window; Ctrl C stops it, and so does `tensorsquare stop` in another window
tensorsquare start --background   # keeps running after you close the window; what it says is in ~/.tensorsquare/tensorsquare.log
```

There is no daily backup then; run `tensorsquare backup` yourself, or add it to cron.

## On a Mac or on Windows, by hand (an experiment)

The installer is for Linux. On a Mac or Windows the app itself runs too, from its folder, with Node 24 and nothing else:

```sh
git clone https://github.com/LI-Vibes-LLC/tensorsquare
cd tensorsquare
node src/main.ts
```

It prints a link. Open it and you are signed in. It runs as long as that window is open. In another window, in the same folder: `node bin/cli.ts pair` signs in one more browser, `node bin/cli.ts backup` backs up, and `node bin/cli.ts stop` stops it. There is no background service, no daily backup and no update by itself: `git pull` and start it again. Your data is in `.tensorsquare/data` in your home folder.

Tried on Windows 11. Not tried on a Mac yet.

## Keeping it on after you log out

With a service, systemd stops your services when you log out, unless "lingering" is on. The installer and `tensorsquare doctor` tell you if it is off. Turning it on needs admin rights, once:

```sh
sudo loginctl enable-linger $USER
```

## New versions

Settings tells you when there is one, and installs it when you press. It backs up first and goes back by itself if the new version does not start. All of it, also how to go back later, is in [updates.md](updates.md).

A copy you started by hand is not stopped for you: the update refuses until you stop it (`tensorsquare stop`), and changes nothing. The previous version that ran well is kept. Older copies are removed by the names the installer gave them, never a folder it did not make; one that holds a database, key or backup is left and named. If a restore was cut off, TensorSquare does not start until you finish it: run the same `tensorsquare restore` again.

## Something wrong?

```sh
tensorsquare doctor
```

checks Node, the service, the address, that it listens on this machine only, the folder permissions, the backup key, the last backup, free disk space, T3 Code and Tailscale, and says what to fix. The app's own messages:

```sh
journalctl --user -u tensorsquare -n 50 --no-pager
```

## Removing it

See [undo-everything.md](undo-everything.md).
