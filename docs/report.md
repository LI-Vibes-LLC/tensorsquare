# When something in TensorSquare does not work

Tell any agent of yours in T3 Code: **“Report this problem with TensorSquare.”** Or press **Settings, This Square, Report a problem**, and write it yourself.

1. It looks first whether the problem is known: in [the list that came with your version](known.md), and among what others reported on GitHub.
2. If it is not, the agent writes the report: what happened, the steps, and what was printed. How you run TensorSquare and which version it is, the app adds itself.
3. What is private is taken out and named in brackets: keys, passwords and codes, your name, your user, your folders, your machines and other addresses, your projects, connections and people, what you settled, and your never-say list. It cannot know every private word, so read it.
4. You see all of it in your Square, at `#report`. **Nothing was sent.** One press takes the text to GitHub's own form. **From that press on GitHub has it**, also when you do not go on there. When you press Submit, with your GitHub account, everybody can read it. Or you change it, copy it, or drop it.

No agent and no program sends it for you. What an agent wrote waits in the memory of the running program only, for a day at most. It is in no backup and no list, and it goes when you forget anything. What you write yourself stays in that window and goes when you close it. The agent hears where its report waits, and not what was taken out of it.

## For the agent

- `square_do report/make` with `what` (what was done, expected, and what happened instead), `steps` (numbered, the shortest way to show it), `area` (screens, memory, connecting, agents, install, docs or unsure) and `logs` (only the lines that matter). In a shell: `tensorsquare agent do report/make -` reads the fields from its input.
- Look before you write: `tensorsquare doctor --share` says much of it, and the answer to `report/make` names what is known. If it is one of those, tell the owner that, and that no report is needed.
- Say what you saw, not what you guess. Made-up data in the steps, no names. Then give the owner the link that comes back, and stop: they read it and send it.
- A security problem never goes there. It goes to the private report on GitHub (Security tab).

## When it does not even start

```sh
tensorsquare doctor --share
```

prints what the doctor says without your user, your machine's name, your folders and your addresses. Read it, then put it into [the form](https://github.com/LI-Vibes-LLC/tensorsquare/issues/new?template=bug.yml) yourself.
