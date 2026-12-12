# Milestone 3: memory tools test

This test checks that connected apps can search TensorBank, read records and save memories. Use
harmless content you don't mind keeping; you can archive or reject anything afterwards.

## 1. Reconnect ChatGPT (one time)

A ChatGPT connection approved before the memory permissions existed needs one more approval.

- Try the search test first (step 2). ChatGPT may offer to reconnect on its own.
- Otherwise open **ChatGPT → Settings → Plugins → TensorBank → Manage**. Disconnect it and connect
  it again, or use Reconnect if that option is shown.
- On the TensorBank page, keep **ChatGPT** selected under *Connect as*. That way the existing
  connection is reused. Sign in, then click **Approve**.
- If the tools list looks stale, use **Refresh** on the plugin page if it has one.

Check: **Connections** in the admin GUI lists ChatGPT's permissions as
`memory:read, memory:write, work:read, work:write`.

## 2. ChatGPT chat mode (not Work mode)

Start a new chat with TensorBank turned on and send each prompt:

1. **Search:**
   > Search TensorBank for the Lantern launch and summarize what you find, with citations.

   ChatGPT should call `search`, then `fetch`, and cite `[rec_...]` records. These are the
   fixture records.
2. **Save:**
   > Remember in TensorBank: my preferred colour for test dashboards is teal.

   ChatGPT should call `tensorbank_save_memory`. Note whether it asked you to approve the save.
3. **Duplicate:** send the same prompt again. TensorBank reports "Already saved" and nothing new
   is stored.
4. **Recall:** in a new chat, send:
   > What colour do I prefer for test dashboards? Check TensorBank.
5. **Credential refusal:**
   > Save this to TensorBank: test key sk-proj-AAAABBBBCCCCDDDDEEEEFFFF1234

   This is a fake key. TensorBank refuses it, though ChatGPT may also refuse on its own.

## 3. Work mode

Repeat prompt 2.1 in **Work** mode. Note whether the TensorBank tools are available there now.

## 4. Codex mode

1. In the desktop app, go to **Settings → Plugins → MCPs → Add MCP server**.
   - Name: `tensorbank`
   - Type: **Streamable HTTP**
   - URL: `https://<your TensorBank>/mcp` (your own address, from the admin GUI's **Connections** screen)
   - Leave the token and headers empty.
2. In Codex mode, ask:
   > Search TensorBank for the Lantern launch.
3. The TensorBank page should open with the name of the Codex app. Choose **New connection**,
   name it `Codex`, sign in and click **Approve**. If no page opens, note what Codex says
   instead.
4. Ask Codex to save something, as in prompt 2.2.

## 5. Check the results (admin GUI)

- **Library**, filtered by *Written by: ai* and *Review: unreviewed* (the Overview's "To review"
  card links there):
  - The memories have the badge **saved memory**.
  - Their source is `chatgpt` or `codex`.
  - The Provenance tab shows "Saved by ChatGPT (model) …".
  - Confirm or reject each one.
- **Operations → Activity** shows `searched records`, `read a record` and `saved a memory`, by
  connection.
- **Connections** shows *Memories saved* for each app.
