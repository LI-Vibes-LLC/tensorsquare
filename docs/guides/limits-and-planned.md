# Limits and planned

This page says what TensorSquare does not do at launch, what is provided but not yet tested, what is experimental, and what is planned. Read it before you depend on a Square for something that matters.

## Tested

- **The tested install is your own VPS: a container with Docker or Podman,** following [the container guide](../container.md). The [Quickstart](quickstart.md) walks through it.
- **What has run with each engine.** Podman is the default, and the engine the release's drill runs on. With Docker, one fresh install of the first public release has been run end to end, from the first deploy to the owner screen, on a GitHub Codespace (a Linux machine with its own Docker), reached at `127.0.0.1` through a forwarded port. Not yet run with Docker: a public address behind a proxy, Compose, an upgrade and a restore.

## Limits

- **One owner per Square.** A Square has one owner account. There are no teams yet.
- **Plan work runs only when you click.** The ChatGPT plan card does nothing in the background in this release.
- **A restore can bring back deleted website submissions.** A recovery point holds submissions as they were when it was made. Restored submissions come back held, for you to release or delete again. See [the website forms guide](../intake.md).
- **The end-to-end test suites (UI and accessibility) are maintainer-only for now.** You can build and run the other tests from a clone.
- **Hosts that only allow non-root images aren't supported.** The image starts as the container's root so the Square and TensorBank can run as two separate users.
- **The older systemd install is for existing installs.** Its fresh-VPS guide is not written yet. New installs use the container. Its toolchain scripts install x86-64 builds only, so an ARM64 VPS can't use them.
- **Recovery points live on the Square's own volume.** They protect against mistakes, not against losing the volume. Keep a downloaded point and the recovery key off the host, apart from each other.
- **A restored Square comes back paused and signed out.** Agents' keys, apps' sign-ins, invitations and website form keys are void, and every Road is held. You set each up again.
- **Your signed history is stored on your host.** A change shows up when checked, but whoever controls the host could replace the files. Exports kept elsewhere are the proof.
- **After a reboot, a Square on Podman does not start by itself.** You run the deploy command again, or set up Podman's restart service once.
- **Passkeys belong to an address.** A passkey made at one address is not offered at another.

The container guide lists more, under "Limits of recovery, accepted" and "Limits on a host, accepted".

## Not yet tested

- **Railway.** Files are provided, **not yet tested**: no Square has been deployed and run there yet.
  - You deploy from a `deploy` branch in your own fork, never from `stable`. Deployed from the template, you make that your service's source before the first owner, and never apply a template update.
  - Before each new image, you take and download a recovery point, then move the `deploy` branch.
  - There is no rollback in place on Railway.
  - See [Railway in the User guide](user-guide.md#railway-and-fly).
- **Fly.** Files are provided, **not yet tested**: no Square has been deployed and run there yet.
  - There is no rollback in place on Fly.

## Experimental

- **The Codex sign-in on the ChatGPT plan card.** The card has two sign-in routes: OpenAI's official one, and a Codex sign-in. The Codex sign-in is **experimental**, not approved by OpenAI, and off until you choose it.

## Planned

Nothing in this list is shipped.

- **Planned: a one-click deploy button.**
- **Planned: teams sharing one Square.**
- **Planned: an automatic pinned recovery point before an upgrade on Railway.** Until then you take it yourself.

## Building from source

You need Node 24 LTS and the pnpm version that `package.json` names. Clone the `stable` branch of [github.com/LI-Vibes-LLC/tensorsquare](https://github.com/LI-Vibes-LLC/tensorsquare). The repository's README has the steps for a local run.

A VPS install with the container does not need Node: the image builds everything.

## Help

- **Bugs and questions:** [GitHub Issues](https://github.com/LI-Vibes-LLC/tensorsquare/issues).
- **Security reports:** the repository's private vulnerability reporting (Security tab, "Report a vulnerability").

Back to the [User guide](user-guide.md).
