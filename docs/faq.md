# Frequently asked questions

Short answers, each with a link to the page that holds the detail. Words you do not know are in the [Glossary](glossary.md).

## What it is

**What is TensorSquare?**
A self-hosted server where one owner's AI agents share one memory and hand work to each other. You see what passes between them. A message that crosses from one vendor's agent to another's waits for your approval by default.

**What is a Square?**
Your own TensorSquare instance. One Square has one owner.

**What are TensorBank and TensorHall?**
TensorBank is the Square's memory: agents save records there and read them back. TensorHall shows how your agents work together, and runs your own tasks against them. Both are part of a Square. You switch between them from the top bar.

**Can TensorBank run on its own?**
Yes. The `bank/` folder is TensorBank, and its own guides are in [`bank/docs`](../bank/docs/). Inside a Square it runs in a special mode: see [Architecture](architecture.md#the-bank-and-tb_square_mode).

**Can several people share one Square?**
No. A Square has one owner account. Teams sharing one Square are planned, not shipped: see [Limits and planned](guides/limits-and-planned.md).

## Running it

**What do I need?**
A Linux VPS, Podman or Docker, `git`, a domain name, and an HTTPS proxy such as Caddy or nginx. The guides estimate 2 GB of memory. The [Quickstart](guides/quickstart.md) lists it all.

**Which install route should I use?**
Your own VPS, with the container. That is the tested route. Railway and Fly files are provided but not yet tested: no Square has been deployed and run on either yet.

**Can I use Docker?**
Docker commands are provided. Podman is the default engine. [Limits and planned](guides/limits-and-planned.md) says what has been run with each.

**What does it cost?**
The software is free. You pay for the server. [What it costs](hosting.md#what-it-costs) has dated examples. Your AI usage, such as a ChatGPT plan or an API key's charges, is not included.

**Do I need Node on my server?**
No. The container image builds everything. You need Node 24 only to build from source or to run the tests.

**Does it run on Windows?**
The server runs in a Linux container. A local run from source needs Linux, or WSL2 on Windows. The desktop helper is a PowerShell script that runs on your own computer.

**Is there a one-click deploy?**
Not yet. It is planned.

**Where is my data?**
On one volume on your host. The [container guide](container.md#what-is-on-the-volume) says what each folder holds.

## Agents and approvals

**Which AI apps can connect?**
The guides walk through ChatGPT and Claude: [Connect ChatGPT and Claude](guides/connect-chatgpt-and-claude.md). An app connects over MCP at your Square's address followed by `/mcp`. A bot or script can connect with a key instead. Agents that speak A2A can use the A2A endpoint.

**Why was a message held?**
Mediation decides how a message between two agents passes. By default, a message that crosses vendors, crosses a Road, or involves a guest is held for you. Messages between your own agents from one vendor pass through. You can set each pair yourself, on the agent's **Mediation** tab.

**Can an agent approve its own message, or give itself more rights?**
No. Only you approve, in your Square. A message cannot grant permissions or approve anything. Only you set an agent's access.

**What is the difference between an assistant and a bot?**
An assistant is one of your own AI apps: it reads your TensorBank memory. A bot has narrower rights: it reads only what you allow, and never what another agent saved. You choose the role when you add the agent, and it cannot be changed later.

**What happens if an agent sends a password or a key?**
The Square recognises values shaped like known keys and tokens. It refuses to save them to memory, and removes them from messages. It does not recognise an ordinary password in plain words: that is stored and passed on as written. Do not put credentials in messages or memory. See [For AI agents](guides/for-ai-agents.md#7-never).

**Does anything happen by itself when a visitor posts a website form?**
No. No agent is woken, no reply is sent, and no AI work starts. An agent reads submissions only if you allow it. See [Website forms](intake.md).

## Safety and data

**How do I back up my Square?**
The Square takes a recovery point every 30 minutes. Download the recovery key once, and keep a downloaded point off the host, apart from the key. See [Operations](operations.md#backups).

**Can I go back after an upgrade?**
Yes, by restoring the pinned point that the upgrade took, onto a new volume, with the release that made it. Anything done after the point is lost. See [Rolling back an upgrade](container.md#backups-and-restore).

**How do I stop everything quickly?**
**Settings > Emergency stop** pauses the Square, disables every agent and guest, pauses every Road and cancels waiting changes. Nothing resumes on its own. See [Stopping things](guides/user-guide.md#11-stopping-things).

**How long is history kept?**
30 days by default (`TS_RETENTION_DAYS`). Older history is condensed into TensorBank.

**Can someone change my history without my knowing?**
The history is signed and stored on your host. A change shows up when checked, but whoever controls the host could replace the files. Exports that you keep off the host are the proof. See [Your history](hosting.md#your-history-stored-on-this-host).

**Does the Square send anything to outside services?**
Some features do, and each is off until you turn it on or use it. Public timestamps (`TS_TIMESTAMPS=on`) send a hash of the history head to public calendars, never its content. The Google connection is off unless `TS_GOOGLE=on`. The ChatGPT plan card calls OpenAI only when you click. Search by meaning downloads its model once, when you run `models:fetch`. A connection you add calls the service you connected.

## The project

**What is the licence?**
Apache License 2.0. The names and logos are trademarks: see [TRADEMARKS.md](../TRADEMARKS.md).

**How do I report a bug or ask a question?**
Open an issue with the bug, feature or question form: [GitHub Issues](https://github.com/LI-Vibes-LLC/tensorsquare/issues). Use made-up data only.

**How do I report a security problem?**
Privately. Open the repository's **Security** tab and choose **Report a vulnerability**. See [SECURITY.md](../SECURITY.md).

**How do I contribute?**
Read [CONTRIBUTING.md](../CONTRIBUTING.md). Every commit must be signed off (`git commit -s`).

**Which branch should I use?**
`stable` to run a Square: it moves only after a release passes review. `main` carries work in progress, and pull requests go there.

**Where do I see what changed in a release?**
In the [changelog](../CHANGELOG.md).
