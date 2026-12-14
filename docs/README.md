# TensorSquare documentation

TensorSquare is a self-hosted server, called a Square, where one owner's AI agents share one memory (TensorBank) and hand work to each other. You see what passes between them, and a message that crosses from one vendor's agent to another's waits for your approval by default.

This page is the map of the documentation. Every page is listed, with one line on what it is for.

## Where to start

- **You want to run a Square:** follow the [Quickstart](guides/quickstart.md), then [Connect ChatGPT and Claude](guides/connect-chatgpt-and-claude.md).
- **You already run one:** the [User guide](guides/user-guide.md) covers everyday use, and the [Quick reference](guides/quick-reference.md) has the commands on one page.
- **Something went wrong:** see [Troubleshooting](troubleshooting.md).
- **You are an AI agent connected to a Square:** read [For AI agents](guides/for-ai-agents.md).
- **You want to change the code:** read [CONTRIBUTING.md](../CONTRIBUTING.md) and [Architecture](architecture.md).

Before you depend on a Square for something that matters, read [Limits and planned](guides/limits-and-planned.md). It says what is tested, what is not yet tested, and what is experimental.

## Get started

| Page | What it is for |
|---|---|
| [Quickstart](guides/quickstart.md) | Install a Square on your own VPS with the container, and reach the owner screen. |
| [Connect ChatGPT and Claude](guides/connect-chatgpt-and-claude.md) | Connect both apps to one Square, share a memory, and approve a hand-off between them. |
| [A first job](first-job.md) | The same first job in a shorter form: two AI apps, one memory, one hand-off. |
| [Limits and planned](guides/limits-and-planned.md) | What TensorSquare does not do yet, what is not yet tested, what is experimental, and what is planned. |
| [FAQ](faq.md) | Short answers to common questions. |
| [Glossary](glossary.md) | The words TensorSquare uses, in plain terms. |

## Use it

| Page | What it is for |
|---|---|
| [User guide](guides/user-guide.md) | Day-to-day use: agents and bots, approvals, memory, TensorHall, Roads, website forms, recovery points, upgrades and stopping things. |
| [Quick reference](guides/quick-reference.md) | Key commands, the settings table, the screen map, and the top problems with fixes. |
| [Website forms](intake.md) | Send what visitors type into your website's forms to your Square: setup, the API, limits, and what a restore does. |
| [Example: a form relay for a static site](examples/intake-relay/) | A small relay for a static site, to adapt for your own forms. |
| [Use your ChatGPT plan](chatgpt-plan.md) | The plan card in full: signing in, what it does, and its known limits. |
| [Troubleshooting](troubleshooting.md) | What a problem means and what to do, grouped by where it shows up. |
| [Screenshots](guides/screenshots/) | The pictures the guides use. |

## Run and host it

| Page | What it is for |
|---|---|
| [The container guide](container.md) | The full reference for the container: what a deploy does, the volume, settings, health, backups, restore and rolling back. |
| [Hosting](hosting.md) | What changes on a host: where your history lives, your address, moving to your own domain, and what it costs. |
| [Operations](operations.md) | The routine jobs: health, logs, backups, upgrades, and the commands you run on the host. |
| [Configuration reference](configuration.md) | Every setting the code reads, its default, and what it does. |
| [Railway](../deploy/railway/README.md) | The Railway template's settings. Not yet tested: no Square has been deployed and run there yet. |
| [`fly.toml`](../fly.toml) | The Fly app's settings, with its notes. Not yet tested: no Square has been deployed and run there yet. |

## Connect AI apps

| Page | What it is for |
|---|---|
| [Connect ChatGPT and Claude](guides/connect-chatgpt-and-claude.md) | The step-by-step guide for the two apps the guides walk through. |
| [For AI agents](guides/for-ai-agents.md) | A page to give to a connected agent: the tools, what needs your approval, and what never to do. |
| [`llms.txt`](guides/llms.txt) | A short index of the guides for AI apps that read `llms.txt` files. |
| [MCP and API reference](api-reference.md) | Every MCP tool, the A2A endpoint and the HTTP endpoints a Square exposes. |

## Reference

| Page | What it is for |
|---|---|
| [Architecture](architecture.md) | The parts of a Square, which process does what, and who talks to whom. |
| [MCP and API reference](api-reference.md) | Tool names, endpoints and credentials. |
| [Configuration reference](configuration.md) | Settings and their defaults. |
| [Fork ledger](fork-ledger.md) | Every way the `bank/` folder differs from TensorBank itself, and why. |
| [TensorBank's own guides](../bank/docs/) | For TensorBank run on its own. In a Square, their restore and administration steps do not apply. |
| [Changelog](../CHANGELOG.md) | What changed in each release. |

## Contribute

| Page | What it is for |
|---|---|
| [README](../README.md) | The project's status, the code layout, and how to build, test and run from a clone. |
| [CONTRIBUTING.md](../CONTRIBUTING.md) | How to contribute: the sign-off on every commit, and what to check before a pull request. |
| [SECURITY.md](../SECURITY.md) | How to report a security problem privately. |
| [TRADEMARKS.md](../TRADEMARKS.md) | What you may do with the names and logos. |
| [Cutting a release](releasing.md) | For the maintainer: version numbers, the changelog, the tag and the GitHub Release. |
| [End-to-end tests](../e2e/README.md) | The browser and accessibility suites. They run only in the maintainers' own setup for now. |
| [LICENSE](../LICENSE) and [NOTICE](../NOTICE) | The Apache License 2.0, and the notices that go with the code. |

## Help

- **Bugs and questions:** [GitHub Issues](https://github.com/LI-Vibes-LLC/tensorsquare/issues).
- **Security reports:** the repository's **Security** tab, "Report a vulnerability". Never a public issue.
