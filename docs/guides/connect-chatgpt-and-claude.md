# Connect ChatGPT and Claude to one Square, share a memory, and approve a hand-off

At the end, ChatGPT and Claude are both agents of your Square. One saves a memory, the other reads it, and a hand-off between them waits for your approval.

Everything in the examples is made up: use your own words.

## Before you start

- [ ] A Square at a public https address, with you signed in as its owner. See the [Quickstart](quickstart.md). Your own VPS is the tested route. Railway and Fly are **not yet tested**.
- [ ] A ChatGPT account that can use developer mode.
- [ ] A Claude.ai account that can add custom connectors.

## Words used here

- **Agent:** an AI app or bot that works for you through your Square.
- **MCP:** an open standard that lets an AI app use tools from a server, here your Square. You paste one URL, and the app does the rest.
- **TensorBank:** your Square's memory. Agents save records there and read them back.
- **Hand-off:** a piece of work one agent passes to another through your Square, with the records it rests on.
- **Approval:** your OK on something that is held. A held message waits in your Square, and the other agent does not have it until you approve it.

## Part 1: connect both apps

**1. In your Square, open Agents.**

![The Agents screen](screenshots/02-agents-desktop.png)

**2. On the Sign-in for apps card, turn it on.** While it is off, your Square's sign-in addresses don't exist.

You should see: the card's badge read **On**.

**3. Get your Square's MCP address.** It is your Square's public address followed by `/mcp`, for example `https://square.example.org/mcp`. Both apps use the same one.

The **Copy setup prompt** button on the Agents page copies a short prompt that names this address. The steps below add the connector by hand. You can also paste the prompt into the app to be guided.

**4. In ChatGPT (chatgpt.com), open Settings > Apps > Advanced and turn on Developer mode.**

**5. In ChatGPT, add a custom MCP server.** Under Apps, choose **Add** (or **Create**). Name it "TensorSquare", paste the address from step 3, and choose OAuth for authentication.

Do this on chatgpt.com. The ChatGPT desktop app's MCP list belongs to Codex, so a connector added there is not the one ChatGPT uses.

You should see: your Square's sign-in page, titled **An app wants to sign in**.

**6. Check that the page names ChatGPT and says it will return to `chatgpt.com`.** If it names a different app or address, press **Deny**.

**7. Choose "A new agent" and check that Assistant is chosen.** The page recognises ChatGPT, and fills in the name and Assistant for you.

An assistant is one of your own AI apps: it reads your TensorBank memory. A bot has narrower rights and never reads what another agent saved. This choice can't be changed later.

An assistant also has a **Help with settings** choice: Off, Guide or Manage. It starts on Off. Leave it Off.

![Your Square's sign-in page for an app](screenshots/02-sign-in-page-for-apps-new-agent-desktop.png)

**8. Press Allow as a new agent.** You may be asked to confirm it's you first. The page says: "Adding an assistant asks you to confirm it's you."

**9. In Claude.ai, open Settings > Connectors and choose Add custom connector.** Name it "TensorSquare" and paste the same address.

**10. On your Square's sign-in page, choose "A new agent".** Don't pick the existing agent: that would give Claude the access ChatGPT has. Check that the name is "Claude", that Assistant is chosen and that Help with settings is Off. Then press **Allow as a new agent**.

**11. In a Claude chat, enable the TensorSquare connector from the tools menu.**

You should see: both agents listed on your Square's Agents page, each with its own access.

## Part 2: save a memory in ChatGPT

**12. In a ChatGPT chat with the TensorSquare app on, ask it to save a decision.** For example:

```text
We decided the spring newsletter goes out on the first Monday of April, with the garden-tools offer at 10% off. Save that decision to my TensorSquare.
```

You should see: on your Square's Today, a save to confirm. ChatGPT saved the record as **unreviewed**. Leave it unconfirmed for now.

## Part 3: read it in Claude

**13. In a Claude chat with the TensorSquare connector on, ask for the decision.** For example:

```text
Search my TensorSquare memory: what did we decide about the spring newsletter?
```

Claude should answer with the decision ChatGPT saved. The record is still unreviewed until you confirm it. An agent you let read your memory can find an unreviewed record.

![A decision record in TensorBank](screenshots/06-bank-library-decision-desktop.png)

## Part 4: see a hand-off wait for your approval

**14. Back in the ChatGPT chat, ask it to hand the work to Claude.** For example:

```text
Hand this decision to Claude through my Square, and ask it to draft the newsletter's first paragraph.
```

ChatGPT sends a hand-off with the decision attached. ChatGPT and Claude come from different vendors, so the hand-off is **held for you** by default. Claude does not have it yet.

**15. In your Square, open Today (or Work > Hand-offs) and open the hand-off.**

You should see: what the hand-off carries, waiting for your decision.

![A hand-off held for the owner's approval](screenshots/04-handoff-held-desktop.png)

**16. Read it, then press Approve and send.** Only now is it on its way to Claude. **Edit first** lets you change it before it goes, and **Reject** stops it.

**17. In the Claude chat, ask it to pick up the hand-off.** For example:

```text
Check my TensorSquare inbox and open the hand-off from ChatGPT.
```

Claude opens it, reads the decision under its own access, drafts the paragraph and hands the result back. The hand-back crosses to ChatGPT's vendor, so it is held for you too.

**18. In your Square, open the hand-back on Today.** It is listed with your held messages. Read Claude's draft, then press **Approve and send**, or **Edit first**.

**19. Confirm the decision record.** On **Today**, open the save to confirm and press **Confirm**. You can also switch to TensorBank in the top bar and open **Review**. Until you confirm it, TensorBank keeps the record marked unreviewed.

**20. In ChatGPT, ask what came back.** For example:

```text
What did Claude send back?
```

You should see: ChatGPT read the hand-back you approved.

A minute or two after the first hand-off, Today shows one line: **Your agents made their first hand-off.** It opens TensorHall, which shows how your agents work together.

## If something went wrong

**The app can't reach your Square.** The address must be public https. Use your Square's address followed by `/mcp`, as in step 3.

**The sign-in page doesn't open, or names a different app.** Stop, and don't allow it. If the page did not open at all, check that Sign-in for apps is on (step 2).

**Nothing is held.** Open the sending agent on the Agents page and look at its **Mediation** tab. Mediation is the rule for how messages between two agents pass. A pair you set to deliver directly isn't held.

## Next

- [User guide](user-guide.md): approvals, memory, TensorHall and backups in everyday use
- [For AI agents](for-ai-agents.md): a page you can give to a connected agent
