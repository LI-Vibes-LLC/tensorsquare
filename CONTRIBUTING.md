# Contributing

Thank you for helping. Contributions are accepted under the Apache License 2.0, the licence of this repository.

## Sign-off (DCO)

Every commit must be signed off. A sign-off certifies the [Developer Certificate of Origin 1.1](https://developercertificate.org/): you wrote the change, or have the right to submit it under this licence. Add it with `git commit -s`, which appends:

```
Signed-off-by: Your Name <you@example.com>
```

Pull requests with unsigned commits can't be merged: CI's `sign-off` check fails on any commit without the line, and the default branch's protection rules require that check.

Limit of that check: it runs the workflow as the pull request has it, so a pull request that changes `.github/workflows/ci.yml` could pass it without its commits being examined. Until the repository requires a sign-off check that pull requests can't edit (GitHub's DCO app, or a required ruleset on the default branch), a maintainer reads every change to the workflows before merging.

## Before you open a pull request

1. Open an issue first for anything larger than a small fix, so we can agree the approach.
2. Build and test from a clean clone, as in the README: install, build, typecheck and the tests must all pass.
3. Add a test that fails without your change.
4. Use made-up data only. Never put a real name, address, key or token in a test, a fixture or a screenshot.

CI also runs `dev/secret-scan.mjs`, the repository's own credential detector. It is an extra check with limits: it
knows only the detector's patterns; reads tracked files without NUL bytes as they are now, not history; never fails
on tests, fixtures, demos or six whole kinds of match (assignments, fields, headers, cookies and curl credentials),
even real ones; stops looking at a file once its plain text matches, so a file holding one of those six kinds isn't
checked in its decoded or rendered forms, where another credential could show; and counts what it passes once per
file, without saying where. The repository's GitHub secret scanning, with push
protection, is the main check, once the owner has turned it on. A green run does not mean a
change holds no secret: check your own diff.

## Changes under `bank/`

The `bank/` folder holds TensorBank, built into TensorSquare. Changes there follow `docs/fork-ledger.md`: a change that only a Square needs is gated by `TB_SQUARE_MODE` and recorded in the ledger.

## Security problems

Don't open an issue. See `SECURITY.md`.
