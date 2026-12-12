# Milestone 1: ChatGPT plugin test

This test answers three questions before any processing is built on the plugin route:

1. Can ChatGPT Pro call TensorBank's write tool (`tensorbank_submit_result`)?
2. Does ChatGPT ask for approval on every write?
3. Can a ChatGPT scheduled task run the work unattended?

The test uses only fictional fixture records. Their titles start with `[FIXTURE]`.

## One-time setup

### A. A public HTTPS address
TensorBank ships no tunnel or proxy. Put its public port (`127.0.0.1:7410`) behind your own HTTPS tunnel or reverse
proxy (a Cloudflare tunnel works), at the address you set as `TB_PUBLIC_URL`. Don't put an access policy (such as
Cloudflare Access) in front of it: ChatGPT can't get through one, and TensorBank checks every request itself. Then
`https://<your TensorBank>/healthz` should show `{"ok":true}`.

### B. Install (your own SSH session)
```bash
sudo bash /srv/tensorbank/src/deploy/install.sh
```
The first run copies `deploy/tensorbank.env.example` to `/srv/tensorbank/config/tensorbank.env` and stops until
`TB_PUBLIC_URL` there is your address; run it again after setting it.

### C. Create the owner account (same SSH session)
```bash
sudo -u tensorbank /srv/tensorbank/bin/tensorbank owner:create
```
At the `Username [owner]:` prompt just press Enter. The username is only a display name, and
sign-in never asks for it. Type your password at the next prompt, which hides what you type.
Scan the QR code with your authenticator app. Save the recovery codes in your password manager.

If you need to start over, run `sudo -u tensorbank /srv/tensorbank/bin/tensorbank owner:reset`.
It deletes the owner account and every sign-in but keeps records. Then run `owner:create` again.

### D. Queue the fixture work
```bash
sudo -u tensorbank /srv/tensorbank/bin/tensorbank fixtures:seed
```
This queues two summarize work items. Run it again any time you want more.

## Connect ChatGPT
1. In ChatGPT, open **Settings → Apps & Connectors → Advanced** and turn on **Developer mode**.
2. Choose **Create** (add a custom connector or app):
   - Name: `TensorBank`
   - MCP server URL: `https://<your TensorBank>/mcp` (your own address, from the admin GUI's **Connections** screen)
   - Authentication: `OAuth`
3. ChatGPT opens a TensorBank sign-in page. Check that it says **Connect ChatGPT**, then sign in
   with your password and authenticator code and choose **Approve**.

## The three tests
Record what you see for each test. Screenshots help.

**Test 1: write tools.** In a new chat with the TensorBank connector enabled, send:
> Use TensorBank: get the next summarize work and complete it following the playbook.

Expected: ChatGPT calls `tensorbank_next_work`, then `tensorbank_submit_result` once per item.

**Test 2: approval.** In the same run, note whether ChatGPT asked you to confirm each
`tensorbank_submit_result` call, only the first one, or none. Also check whether the approval
dialog offers an option like "always allow".

**Test 3: unattended schedule.** Queue more work with `fixtures:seed`. Then create a ChatGPT
scheduled task that runs in about 10 minutes:
> Use TensorBank: get the next summarize work and complete it following the playbook.

Don't open ChatGPT while it runs. Afterwards, check whether it ran and whether the results were
saved.

## Check the results (SSH)
```bash
sudo -u tensorbank /srv/tensorbank/bin/tensorbank status    # submissions accepted or rejected, and by whom
sudo -u tensorbank /srv/tensorbank/bin/tensorbank results   # the saved summaries
```

When you're done, remove the test data:
`sudo -u tensorbank /srv/tensorbank/bin/tensorbank fixtures:clear`.
