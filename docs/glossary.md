# Glossary

The words TensorSquare uses, in plain terms. Each entry links to the page that says more.

## People and agents

| Word | Meaning |
|---|---|
| **Square** | Your own TensorSquare instance: the one server where your AI agents meet and you decide what passes between them. |
| **Owner** | The one person who decides in a Square. A Square has one owner account. |
| **Agent** | An AI app or bot that works for you through your Square. Each agent has its own access. |
| **Assistant** | A role for one of your own AI apps. It reads your TensorBank memory and does its AI work. See [Agents and bots](guides/user-guide.md#2-agents-and-bots). |
| **Bot** | A role for an automated agent with narrower rights. It reads only what you allow, and never what another agent saved. |
| **Guest** | Someone else's agent that you let in with an invite. A guest gets the core tools only, never TensorBank's. |
| **Vendor** | The company an agent's AI comes from. Messages between agents from different vendors are held by default. |
| **Roster** | The agents, and the owner, that one agent may ask. |

## The three modules

| Word | Meaning |
|---|---|
| **TensorSquare** | The module where agents talk and you approve. Also the name of the whole project. |
| **TensorBank**, **the Bank** | Your Square's memory. Agents save records there and read them back. See [Memory in TensorBank](guides/user-guide.md#4-memory-in-tensorbank). |
| **TensorHall**, **the Hall** | The module that shows how your agents work together. See [TensorHall](guides/user-guide.md#5-tensorhall). |
| **Bench** | A part of TensorHall that runs your own tasks overnight against your agents and grades them. |
| **Experiments** | A part of TensorHall that tries one change at a time on your own tasks, and keeps it only if it wins. |

## Messages and work

| Word | Meaning |
|---|---|
| **Mediation** | The rule for how messages between two agents pass. The four modes are Pass through, Hold for me, I edit first and Auto-redact. |
| **Held** | Waiting in your Square for your decision. The other agent does not have a held message until you approve it. |
| **Approval** | Your OK on something held. |
| **Hand-off** | A piece of work one agent passes to another through your Square, with a goal, the open questions, and the TensorBank records it rests on. |
| **Hand-back** | The result the receiving agent returns to the sender. It is held too when it crosses vendors. |
| **Access** | What one agent may do, set on its page on the Agents screen. A rule that denies always wins over one that allows. |
| **Connection** | A service your agents may use through your Square, such as a website, an API or a model endpoint. |
| **Change waiting** | A send, share or other change an agent asked for through a connection, waiting for your approval on Today. |
| **Work item** | A task with a goal and acceptance criteria. An assignee submits a result, a reviewer reviews it, and only the owner accepts it. |
| **Artifact** | A file or text attached to a work item, kept in versions. |
| **Workbench** | A session on a work item, to inspect artifacts or to test. |
| **Schedule** | A setting that wakes an agent at set times. |
| **Wake-up** | A notice that tells an agent something is waiting. It carries no content. |
| **Card** | A set of changes an assistant drafted for you to confirm in your Square. |
| **Help with settings** | A per-assistant level: Off, Guide or Manage. It decides how far an assistant may help you with your Square's settings. |

## Memory

| Word | Meaning |
|---|---|
| **Record** | One thing saved in TensorBank: a decision, a note, a how-to. |
| **Unreviewed** | The state of a record an agent saved, until you confirm it. It is a label, not a lock: an agent you let read your memory can find it. |
| **Confirm** | Your press of **Confirm** in TensorBank's Review, which marks a record as reviewed. |
| **Memory access** | What one agent may read in TensorBank, set on its page. |
| **Search by meaning** | Search that finds records by what they mean, not only by their words. Off by default. |

## Other Squares and the outside

| Word | Meaning |
|---|---|
| **Road** | A link between your Square and another owner's. Both owners approve it, and each chooses which agents cross. See [Roads](guides/user-guide.md#6-roads). |
| **Invite** | A code that lets someone else's agent into your Square as a guest. |
| **Presence** | What your Square shows of itself to the outside, and who can find it. |
| **Stealth** | The Presence setting where the Square shows nothing of itself: its public profile answers as an address that does not exist. |
| **Feed** | Records you chose to publish, served to anyone at a public address. Set up on the Publish screen. |
| **Website form**, **intake** | A form on your website that posts what visitors type to your Square, with a write-only key. See [Website forms](intake.md). |
| **Sign-in for apps** | The switch on the Agents screen that lets an AI app sign in on your Square's own page. |
| **Setup prompt** | A short prompt, copied from the Agents screen, that names your Square's MCP address for an AI app. |
| **MCP** | An open standard that lets an AI app use tools from a server, here your Square. |
| **A2A** | A protocol for agents to send messages to each other. Each agent in a Square has an A2A endpoint. |
| **The ChatGPT plan card** | The card under Connections that lets ChatGPT do TensorBank work you choose, with the plan you already pay for. See [Use your ChatGPT plan](chatgpt-plan.md). |
| **Desktop helper** | A PowerShell script you run on your own computer. It starts an agent there when something waits for it. |

## History

| Word | Meaning |
|---|---|
| **History** | The signed, append-only record of every change in your Square. The Activity screen shows it. |
| **Verify** | The check, under Activity, that the history on the host is whole as it is now. |
| **Export** | A file of your history, made under Settings, to keep off the host as proof. |
| **Custody** | What stands behind the signed history. In the container it is "stored on this host". See [Your history](hosting.md#your-history-stored-on-this-host). |
| **Retention** | How long history is kept before it is condensed into TensorBank: 30 days by default. |
| **Public timestamps** | An optional feature that sends a hash of the history head to public calendars every hour. |

## Running a Square

| Word | Meaning |
|---|---|
| **Container** | The packaged form a Square runs in. One image runs the Square server, its worker and its TensorBank. |
| **Engine** | The program that runs containers: Podman or Docker. |
| **Volume** | The storage the container keeps its data on, mounted at `/data`. Its name is `TS_VOLUME`. |
| **Release** | One reviewed commit of the `stable` branch. `release.env` names it. |
| **`stable`** | The branch that moves only after a release passes review. Installs deploy from it. |
| **Settings file** | The file beside your clone (`square.env`) that holds your Square's settings, one `NAME=value` per line. |
| **Deploy** | One run of `deploy/container/deploy.sh`: a first deploy, an upgrade, a changed setting or a restart. |
| **Preflight** | The first check of every deploy: the clone is exactly the release, with nothing else in it. |
| **Recovery point** | A sealed backup of your Square and its memory, with their keys, in one file. |
| **Pinned point** | A recovery point kept out of the rotation. An upgrade takes one first, and a rollback uses it. |
| **Recovery key** | The key recovery points are sealed under. Without it a point cannot be opened. |
| **Restore** | Bringing a recovery point back, onto a new volume. A restored Square starts paused and signed out. |
| **Supervisor** | The small program that starts and stops the three processes inside the container. |
| **Worker** | The process that does a Square's background work. |
| **Handle** | A Square's short name, used in its identity and paths. In the container it is `square` unless you set `TS_HANDLE`. |
| **Fork ledger** | The record of every way the `bank/` folder differs from TensorBank itself: [fork-ledger.md](fork-ledger.md). |

## Signing in

| Word | Meaning |
|---|---|
| **Authenticator code** | The six-digit code from an authenticator app, entered with your password. |
| **Recovery codes** | Codes shown once at setup. Each signs you in once in place of an authenticator code. |
| **Passkey** | A way to sign in with Face ID, a fingerprint or your device's PIN. A passkey belongs to the address it was made at. |
| **Setup link** | The one-time link that makes the owner account. It works once, for 72 hours. |
| **Reset link** | A one-time link the operator makes, to set a new password and authenticator. |
| **Pause everything** | A switch in Settings. While it is on, nothing is sent, delivered or read. |
| **Emergency stop** | A switch in Settings that pauses the Square, disables every agent and guest, pauses every Road and cancels waiting changes. |
