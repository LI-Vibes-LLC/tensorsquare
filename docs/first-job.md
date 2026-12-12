# A first job: ChatGPT and Claude, through your Square

Two AI apps share one memory and hand work to each other. A hand-off from one to the other waits for your approval
before it reaches the other app, and a decision either one saves stays marked unreviewed until you confirm it (unless
you have set that app's saves to arrive confirmed, in TensorBank's sources). (The
hold covers the hand-off: an agent you let read your memory can find the unreviewed record itself.) About 20 minutes.
Everything below is made up: use your own words.

**You need:**
- a Square at a public https address, with you as its owner: on a VPS (`docs/container.md`), the tested route; or on
  Railway (`deploy/railway/README.md`) or Fly (`fly.toml`), not yet tested: their files follow each host's
  documentation, but no Square has been deployed and run there yet;
- a ChatGPT account that can use developer mode, and a Claude.ai account that can add custom connectors.

## 1. Connect both apps

1. In your Square, **Agents → Sign-in for apps**: turn it on.
2. **ChatGPT** (chatgpt.com):
   - Settings → Apps → Advanced → turn on Developer mode;
   - add a custom MCP server: name "TensorSquare", URL your Square's public address followed by `/mcp` (the setup
     prompt on Agents names it: **Copy setup prompt**), authentication OAuth;
   - your Square's sign-in page opens: check that it names ChatGPT, choose a new agent called "ChatGPT", and Allow.
3. **Claude.ai**:
   - Settings → Connectors → Add custom connector: name "TensorSquare", the same URL;
   - on your Square's sign-in page, choose a new agent called "Claude", and Allow;
   - enable the connector from a chat's tools menu.

Each app is now an agent of your Square, with its own access. The Agents page shows both.

## 2. Save a decision in ChatGPT

In a ChatGPT chat with the TensorSquare app on, write something like:

> We decided the spring newsletter goes out on the first Monday of April, with the garden-tools offer at 10% off.
> Save that decision to my TensorSquare.

ChatGPT saves it to your Square's memory (its Bank) as an **unreviewed** record. Your Square's Today shows a save to
confirm. Don't confirm it yet.

## 3. Hand it to Claude

In the same chat:

> Hand this decision to Claude through my Square, and ask it to draft the newsletter's first paragraph.

ChatGPT sends a hand-off with the decision attached. A hand-off from one vendor's app to another's is **held for you**
by default: Claude doesn't have it yet.

In your Square: Today (or **Hand-offs**) → open the hand-off. Read what it carries, then approve it. Only now is it on
its way to Claude.

## 4. Pick it up in Claude

In a Claude.ai chat with the TensorSquare connector on:

> Check my TensorSquare inbox and open the hand-off from ChatGPT.

Claude opens it, reads the decision under its own access, drafts the paragraph, and hands the result back. That
hand-back crosses back to ChatGPT's vendor, so it is held for you too.

## 5. Approve the change

In your Square:
1. Open the hand-back on Today (it is listed with your held messages): read Claude's draft, then approve it, or edit
   it first. ChatGPT gets it only after that.
2. Confirm the decision record: Today → the save to confirm (or TensorBank → Review). Until you confirm it, TensorBank
   keeps it marked unreviewed.

Back in ChatGPT: "What did Claude send back?" It reads the approved hand-back.

## 6. See it in TensorHall

A minute or two after ChatGPT's hand-off (step 3), Today shows one line: **Your agents made their first hand-off.** It
opens TensorHall, which shows how your agents work together (who asks whom, how long answers take, what waits for you),
from numbers only, never what anyone says. The line goes once you have opened the Hall. This is the only place the
Square points to the Hall; before any hand-off, the Hall says it has nothing to show yet, and why.

## If something doesn't work

- **The app can't reach your Square:** the address must be public https. The URL is its public address followed by
  `/mcp`, as the setup prompt on Agents names it.
- **The sign-in page doesn't open, or names a different app:** stop, and don't Allow.
- **Nothing is held:** check the pair's mediation on the Agents page. A pair you set to deliver directly isn't held.
