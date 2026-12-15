# Cutting a release

This page is for the maintainer. It says how a new version of TensorSquare goes out: the version number, the
changelog, the `stable` branch, the tag and the GitHub Release.

## The two branches

- **`main`** is the default branch. It carries work in progress. Pull requests merge into it, and CI
  (`.github/workflows/ci.yml`) builds, typechecks and tests every push and pull request.
- **`stable`** moves only after a release passes review. Every install guide deploys from a clone of `stable`:
  the commit at its head is "the release". An owner writes that commit into `release.env`, and a running Square
  reports it with `tensorsquare version`.

`stable` only ever moves forward. `deploy/container/deploy.sh` treats a new release as an upgrade only when the
release that last ran on the volume is an ancestor of it in the clone's history. So never rewrite `stable` and never
force-push it: an install on the old commit could not upgrade.

## Version numbers

TensorSquare uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the version is 0.x:

- **A patch release** (0.1.0 to 0.1.1) holds fixes only. An owner can upgrade without reading anything first.
- **A minor release** (0.1.x to 0.2.0) adds features, and may change or remove something an install depends on.
  The changelog says so under "Changed" or "Removed", with what the owner has to do.

What an install depends on: the `deploy.sh` commands and their flags, the settings in the settings file, the names
of the MCP tools, and the format of recovery points.

The number is written in these places. Keep them the same:

- `version` in the root `package.json`, and in each `package.json` under `apps/` and `packages/`;
- `SERVER_VERSION` in `apps/square-server/src/version.ts`;
- `MCP_VERSION` in `apps/square-server/src/mcp/server.ts` (what the MCP server announces).

The `package.json` files under `bank/` carry TensorBank's own version. Leave them as they are.

## Steps

**1. Update the changelog.** In `CHANGELOG.md`, rename `## [Unreleased]` to the new version with today's date, for
example `## [0.2.0] - 2027-01-20`, and add a new, empty `## [Unreleased]` above it. Update the two link lines at the
bottom of the file. Each entry is one plain line under Added, Changed, Deprecated, Removed, Fixed or Security.

**2. Change the version number** in the places listed above.

**3. Open a pull request into `main`** with both changes. Every commit is signed off (`git commit -s`), and CI must
pass.

**4. Review the release.** The repository's own checks are in the README, under Develop. The container drill is
`deploy/test/container-drill.sh`.

**5. Move `stable` forward to the release's commit.** The first command stops if the move would not be a
fast-forward.

```sh
git fetch origin
git merge-base --is-ancestor origin/stable <commit> && git push origin <commit>:refs/heads/stable
```

**6. Tag that commit.** The tag is `v` followed by the version. It names the commit at the head of `stable`, the
one installs run.

```sh
git tag -a v0.2.0 <commit> -m "TensorSquare v0.2.0"
git push origin v0.2.0
```

**7. Publish the GitHub Release.** On GitHub, open **Releases > Draft a new release**, choose the tag, give it the
title `TensorSquare v0.2.0`, paste the release notes and publish. Or, with the GitHub CLI:

```sh
gh release create v0.2.0 --title "TensorSquare v0.2.0" --notes-file <your notes file>
```

**8. Check the website.** The project website's "What's new" page reads the GitHub Releases API. A new release
shows there by itself, within about 10 minutes.

## Writing the release notes

The "What's new" page shows the notes as plain text. Line breaks are kept, and Markdown is not rendered. Write them
to read well as they are:

- short lines, with a blank line between paragraphs;
- `-` for bullets;
- bare URLs, not Markdown links;
- headings as plain lines, with no `#`;
- no tables, images or HTML.

Say what the release is, what changed, what an owner must do before or after upgrading, the known limits, and where
to report a problem. Take the changes from the changelog entry.

## What owners do next

An owner moves to the new release with the same deploy command, after `git pull` in their clone of `stable`: see
[Upgrades](guides/user-guide.md#10-upgrades) in the User guide. On Railway, the owner moves their own `deploy`
branch to the release's commit: see [`deploy/railway/README.md`](../deploy/railway/README.md).

Security fixes go into the latest release ([SECURITY.md](../SECURITY.md)).
