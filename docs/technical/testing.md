# Change the code

Use Node 24.12 or later in the 24 series. Work with made-up data. See [contributing](../../CONTRIBUTING.md) for the full suite and type dependencies. The [tested systems](../tested.md) page records platform coverage.

## First check

From the repository root run `node --test test/reference.test.ts`. Expect one passing test. It reads the reference pages and checks the generated sections without changing them. If it fails, inspect the changed definitions first. After regenerating, review the diff so you can spot a missing field or an unintended change in permissions.

## Choose a test group

These names are under `test/`. Start with the closest case, then check the boundaries your change crosses.

| File or group | What to examine |
| --- | --- |
| `bank.test.ts` and `bank-*.test.ts` | Storing, searching, matching, redacting and forgetting memory, plus connector behavior. |
| `agents-*.test.ts` and `waits-for-a-yes.test.ts` | Catalogue coverage, permissions, exact approval wording, races and recorded outcomes. |
| `mcp.test.ts`, `t3client.test.ts`, `opens-in-t3.test.ts` | Tool requests, the outside client and opening work in T3 Code. |
| `night-*.test.ts` | Regression cases across memory, visibility, agents, notifications, installation and drafts. Read the individual test titles to locate the behavior. |
| `square-*.test.ts` | Application services, drafts, source checks, the Loop, the website and model comparisons. |
| `screens-*.test.ts`, `web.test.ts` | Browser behavior, including setup, waiting tasks, access and changing screens. |
| `backup*.test.ts`, `bringover.test.ts`, `leaving.test.ts` | Recovery, local control, older data and disconnecting integrations. |
| `first-install.test.ts`, `install-places.test.ts`, `shell.test.ts`, `setup.test.ts`, `setup-plan.test.ts` | Installer paths, command behavior, setup state and the one plan. |
| `news.test.ts`, `report.test.ts` | Who hears of a new version, and what a problem report holds. |
| `keys.test.ts`, `updates.test.ts`, `versions.test.ts`, `ways.test.ts`, `recover.test.ts` | Release trust, switching versions, migration rehearsal and interrupted changes. |
| `site-kit.test.ts` | Website data and mailbox agreement. |
| `guides.test.ts`, `setup-pages.test.ts`, `plain-words.test.ts`, `reference.test.ts` | Links, command examples, setup text, wording and generated tables. |

## Check outside the Node suite

`test/install-container.sh` uses throwaway Ubuntu 24.04 containers under rootless Podman, or 26.04 with `UBUNTU=26.04`. One exercises installation without a service manager. The other uses a stand-in for `systemctl` that runs unit commands, with `systemd-analyze` checking unit files. This does not exercise a running systemd manager. `test/install-systemd.sh` covers that separate case. Use a disposable Linux environment because these scripts exercise installation and removal.

`test/real-programs.sh` installs T3 Code, Claude Code and Codex in a disposable Linux environment. A local service records requests that would otherwise go to models and returns test responses. Inspect those requests to see which instructions and tools actually reached a client. This test needs package downloads. It does not prove what a live model will do. `test/real-programs-other-user.sh` covers a separate user setup.

On GitHub, `.github/workflows/ci.yml` runs on pushes and pull requests. The `square` job checks types and the Node suite on Ubuntu 24.04. The `collector` job runs the systemd installer test. On pull requests, `sign-off` compares the author email of each commit with its Git sign-off trailers. The container and real-program scripts are separate from those workflow steps.

## Add an action

1. Start with a failing test for a permitted request and a refused one. Add the operation to the appropriate service in `src/square/` or `src/bank/`. Validate outside input with `src/core/util.ts`.
2. Wire the handler in `src/app.ts`. Add the matching entry to `ACTS` or `LOOKS` in `src/catalog.ts`. For an owner-only operation give the reason in `ALONE` or `ALONE_READS`. Describe required fields with a leading star and classify IDs and stamps.
3. Check `src/fields.ts` for parsing and the words shown to the owner. Check `src/agents.ts` for rights, stale state, outside text and the result of an asynchronous start. Test a changed request after approval. Refresh affected topics in both open browsers.
4. For a preference, add its default and validation in `src/settings.ts`. Follow `settings/set` through the app and the browser. Review `settingWord` in the catalogue for effects that need approval. Test an existing installation with no saved value.

## Change storage

Append a unique migration in `src/bank/schema.ts` or `src/square/schema.ts`. Leave shipped SQL intact. Supply `back.run` to undo it, `goes` to identify lost records and `changes` for permitted differences. See `src/core/db.ts` and `src/ways.ts`. Exercise both fresh and existing databases and the reverse path in `test/ways.test.ts`. Review [release checks](updates-and-releases.md) before recording shipped hashes.

## Keep the reference current

Run from the repository root.

```sh
node scripts/reference.mjs
node --test test/reference.test.ts test/guides.test.ts test/setup-pages.test.ts
```

Edit explanations outside the reference marks. The script reads the catalogue, tool factories, command wrapper, installer template and settings store. Update its examples when fields change. The test runs the generator in check mode and fails on a difference. Keep owner guides directly in `docs/` and technical material here so `src/how.ts` only sees owner guides.
