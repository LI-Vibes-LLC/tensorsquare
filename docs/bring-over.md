# Moving in from an earlier TensorBank

For whoever used TensorSquare 0.1, or a TensorBank that ran on its own. One command reads a copy of the old database, shows you what is in it, and brings over what you choose. The old one is only read, never changed.

## 1. Make a copy of the old database

It is called `tensorbank.db`. If the old TensorBank is still running, do not just copy the file: ask SQLite for a whole copy.

```sh
sqlite3 /path/to/old/data/tensorbank.db ".backup $HOME/old-bank.db"
```

The copy holds everything you ever saved, so keep it readable only for you (`chmod 600 ~/old-bank.db`), and delete it when you are done.

## 2. Look first

```sh
tensorsquare bring-over ~/old-bank.db
```

This changes nothing. It says how much there is of each part, and which project each thing would go to:

| Part | What it is | Comes over |
| --- | --- | --- |
| `notes` | Notes, documents and research, from you and your agents | yes |
| `summaries` | What an assistant wrote about a conversation or a project | yes |
| `decisions` | What was decided and promised, one list for each thing it was read in | yes |
| `voice` | How you sound, if you agreed to a guide there and wrote none here | yes |
| `conversations` | Every question, with the last answer to it | only if you ask |

The app's own diary, reports about conflicts, daily briefings, what you turned down and what you deleted stay behind.

An old project goes to the project of the same name here. If there is none, it gets a new one. To choose another place:

```sh
tensorsquare bring-over ~/old-bank.db --project "Old name=Name here"
```

Is T3 Code not connected yet? Then name the project as T3 Code will: `--project "Old name=github.com/owner/name"`. Its things are waiting there when you connect it.

## 3. Bring it over

```sh
tensorsquare bring-over ~/old-bank.db --go
```

It makes a backup first. Add `--take notes,decisions` for only some parts. Use the same `--project` as when you looked.

- **Nothing of it is settled.** Everything keeps its day and says who wrote it. When an agent asks, it hears "Not settled. Codex wrote on 20 Oct...". You settle what still holds, in TensorBank.
- Nothing counts as your own word unless the old TensorBank knows that you typed it. Conversations do not, because programs also wrote under your name there.
- What a bot or a web page brought stays marked as information from outside.
- What you had forgotten here does not come back, and a project where saving is paused takes nothing.
- Passwords and keys are looked for once more and taken out.

## Again, and back

Run the same command later with a newer copy. It adds what is new, takes again what was changed, and leaves the rest.

```sh
tensorsquare bring-over --undo
```

takes all of it back out, with the projects that were made for it and hold nothing else. What you settled meanwhile stays.
