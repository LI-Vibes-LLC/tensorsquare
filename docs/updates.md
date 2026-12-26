# New versions

TensorSquare looks for a new version once a day and tells you in Settings, with a dot on the gear. One of your agents mentions it too, in one sentence at the start of a task, once a day at most, and only where your rules leave room for it. Tell it that you do not want this one, and no agent mentions it again; the next version is mentioned anew. You decide when to install it.

## Installing one

**Settings → New versions → Update now.** Or on the machine itself:

```sh
tensorsquare update
```

Then, by itself:

1. It gets the new version and checks that it is really ours, and whole (see below).
2. While you go on working, it tries the change on a copy of your data: the new version opens the copy, everything has to be there, and the way back to the version you have now has to work too: the same form as before, the same contents, and the same update once more. If not, nothing is changed and Settings says why. When both versions keep your data in the same way there is nothing to try. If there is no room on the disk for a copy, it says so and goes on, because the steps below hold without it.
3. It writes down how to go back. If that is not possible, because the disk is full for example, it changes nothing and says so.
4. It stops TensorSquare and makes a backup.
5. It switches to the new version, starts it, and waits until it answers for your data.
6. If it does not start or answer, it goes back to the version you had. If the new one had already changed how your data is kept, it also puts back the backup it made in step 4. As after every restore, what works by itself at night is off then, and you switch it on again.

The app is away for about half a minute. The trial takes a second or two for most, and about twenty seconds for a memory of 15,000 conversations. For that long it needs up to three times the room of your data on the disk. The page comes back by itself, with the new screens. Settings says how it went, also when it was undone.

**When it is cut off half way** (the power goes, or something stops it), nothing is left half done. The next start of TensorSquare, by itself or with `tensorsquare start`, sees to it first. If the new version had not begun, you have the old one. If it had, it gets two tries to answer, and then the old one comes back.

**What you wrote is never written over.** Once somebody has used the new version, the backup from before is not put back by itself any more, whatever happens. If the new version then does not run, and the old one cannot read the data, TensorSquare says so and names both: where everything is, and which backup holds how it was before the update.

## What it checks

- **A signature.** Every version that `tensorsquare update`, Settings or the installer gets from the internet, and every one you put into the updates folder, has to be signed with a key that is not on GitHub or on any server. Your copy knows the matching public key. What is not signed with it is not used. Two things are not covered by this, because you bring them yourself: the installer file you download the first time (it comes from GitHub over https, and you can read it before you run it), and a folder of TensorSquare that you install from (`tensorsquare upgrade <folder>`, or `bash install.sh` inside it).
- **The package**, against the checksum in the signed notice, and that it is all there and is the version the notice names. Nothing is ever fetched in its place.
- **The direction.** Only a newer version is offered. An old one, sent again by somebody, is not. If the page suddenly names an older version than it did before, Settings says so.
- **That nobody else is at it.** Updates, installs, going back and restores wait for each other or say that one is running. If the version was changed while you were thinking about an answer, the command does nothing and asks you to look again.

## Choosing how

| In Settings | What happens |
|---|---|
| **Tell me, here and through an agent** (to begin with) | It looks once a day and tells you. Nothing is installed until you press, or tell an agent to and say yes. |
| **Install it at night** | It installs a new version in the four hours that begin at the hour you set for the night, after the night's own work. It waits while an agent works for TensorSquare or builds something from the Loop, and asks once more right before it stops the app. |
| **Do not look** | It never looks, and no agent mentions one. **Look now** still works. |

By itself it installs only what the page offers at that moment, or what you put in the updates folder. A version that failed, was cut off, or that you went back from is never installed by itself again. You can still press **Try it again**. One that could only not be downloaded is tried the next night.

Looking is one request for one public file on GitHub. It says nothing about you or your Square, not even which version you have. GitHub sees your address, as with any visitor.

After you put a backup back, **Install it at night** is off and you choose it again.

## Going back

**Settings → New versions → Versions on this machine → Go back.** Or on the machine itself:

```sh
tensorsquare versions          # which ones are here, and what was new in each
tensorsquare go-back           # to the one you had before
tensorsquare go-back 0.2.0     # to this one
```

The version in use and the last three others that ran well are kept. You can go back to any of them, also when the newer one changed how your data is kept, and however long ago that was.

**What you read before you press.** Everything stays that the older version has a place for: what you settled, your conversations, drafts, ideas and settings, with everything you added since the update. What it has no place for goes, and is named and counted first, such as "2 model tests, with their pictures". It is still in the backup. Your yes is a yes to that list: these kinds, and these very things. It is looked at again right before anything is touched, when TensorSquare has stopped and nothing can be added any more. Is it another one by then, because an agent wrote something in between, then nothing is done, the version you have starts again, and you are shown the new list. (Two lists that your agents write to all day, what they did and what they looked up in vain, may have grown by a line.)

Then, by itself:

1. It tries it on a copy of your data, as an update does. It also looks whether anything that is only for you, or that an agent wrote or decided, would be left where the older version would take it for something else. Then it does not go on.
2. It stops TensorSquare and makes a backup. This one is not cleared away until your next update is over.
3. The version in use takes back, all or none, what it had changed in the way your data is kept.
4. It switches to the older version, starts it, and waits until it answers.
5. If it does not, the version you wanted to leave comes back, with the backup from step 2, so nothing is missing. As after every restore, what works by itself is off then, and your agents may only look until you say otherwise.

When it is cut off half way, the next start sees to it, as with an update. If somebody had already used the older version and it then stops working, the newer one goes on with what is there, and says which backup holds the rest. That backup is kept until your next update is over. What was written since is never written over: something counts as written when you, an agent or a bot changed something, not when a page was only open or an agent asked whether you have answered yet.

The version you left is not installed again by itself. Its own page in Settings offers it again, and one press brings it back.

Good to know:

- **What you marked “Only me” goes as well** when the older version is 0.2.0-alpha.6 or before. Those versions do not know that nobody else may read it, and would give it to your agents. So do the questions of your Five minutes about it, with your answers and recordings. All of it is counted before you press, also what does not hold any more, and it is in the backup.
- **What an agent wrote or decided by itself does not become yours** in one of those versions. They do not know the difference, and would tell your other agents that it was you. So a wish that an agent wrote and that did not run yet goes. An idea that an agent put in the queue asks you first. What an agent turned down, saved or found helpful in the Loop counts as not decided there. Who decided is kept, as a name, and all but the wishes and the queue is back when you update again, unless you decided it yourself meanwhile.
- **To see again what went**, update again first. Then restore that backup: `tensorsquare restore <file>`. That brings back everything as it was at that moment, without what you wrote after it. A backup opens with the version that made it and with newer ones. An older version does not always know its form.
- Versions up to 0.2.0-alpha.6 can only go back when nothing changed in the way data is kept. Going back *to* one of them works.
- After going back to one of those, agents in T3 Code have no TensorBank where you switched it on with one press, until you update again. The screen says so before you press.

## Without the internet, or without the background service

- Put the two files of a version (`tensorsquare-update.json` and `tensorsquare-<version>.tar.gz`) in `~/.tensorsquare/updates/`. Put the package there first and the small file last. They are checked in the same way, and then offered in Settings.
- Without the background service the app cannot restart itself. Stop it, then run `tensorsquare update` in a terminal, and start it again. An update that was cut off is finished or undone when you start it.
- `tensorsquare upgrade <folder>` installs from a folder you put on the machine yourself. That one is not checked for a signature, because it is your folder. It has to be whole all the same.

## If something goes wrong

What the last update said is in `~/.tensorsquare/updates/last.log`. `tensorsquare status` says when a change of version was cut off, and `tensorsquare doctor` checks everything else.

## Making a new version (for whoever looks after TensorSquare)

1. Give it its own number in `package.json`, and write what is new in `CHANGELOG.md`, one line each. Those lines are what people read before they press.
2. A change to how data is kept is always a new step at the end of the list in the code. Steps that were released never change. A test holds you to it (`test/shipped.json`). Every step says how it is undone, and what an older version has no place for (`Back` in `src/core/db.ts`). `test/ways.test.ts` tries that on filled data, and no release is made without it.
3. Commit, run the tests, then `node scripts/release.mjs make <folder with the keys>`. It packs what is committed, signs it, and writes three files to `dist/<version>/`: the package, the signed notice and `install.sh`. It sends nothing.
4. Put all three on the GitHub release `v<version>`. Installed copies and new machines get the newest release that is not marked as a pre-release. So mark one that nobody should get yet.

There are two keys. If one is lost or stolen, sign the next version with the other (`... make <folder> spare`) and replace both in `src/update-keys.ts`.
