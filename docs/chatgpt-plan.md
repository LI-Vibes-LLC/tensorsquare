# Use your ChatGPT plan

The card under **Connections → Use your ChatGPT plan** lets ChatGPT do the TensorBank work you choose with the plan you
already pay for. TensorSquare never checks which plan you have.

## Signing in

- **On this computer** (the Square open at `http://127.0.0.1:<port>`): **Continue with ChatGPT**. OpenAI sends you back
  to the Square's own loopback address. The Square counts as local only when its configured address
  (`TS_PUBLIC_URL`) is `http://127.0.0.1:<port>`, the request names exactly that, and no proxy says it passed the
  request on.
- **A hosted Square:** first set up the desktop helper on your computer (**Settings → Desktop helper**) and run it
  once, so it has your Square's address and has saved its key. Then press **Sign in with the desktop helper** (it asks
  you to confirm it's you). Within 10 minutes, run this in PowerShell on your computer and sign in when your browser
  opens (`helper.ps1` isn't on your PATH, so the command names its folder):
  `powershell -NoProfile -ExecutionPolicy Bypass -File $env:LOCALAPPDATA\TensorSquare\helper.ps1 plan-signin`
  - The helper sends only the refresh token and the client id, for that one attempt, and keeps no copy. It never
    follows a redirect.
  - The Square refreshes the sign-in at once, so the helper's copy stops working. OpenAI's ID token names the account.
  - The card then asks **Use this ChatGPT account?** Nothing runs on it until you say so.
- **Codex sign-in** (experimental, not approved by OpenAI; off until you choose it, and you tick the risk first): a device code to enter at OpenAI's page.
  **Cancel** ends it.
- **Sign out** revokes where OpenAI allows it. It also ends every sign-in still under way, so a late approval signs
  nothing back in.

## What it does

- **Only what you ask for.** Nothing runs on your plan by itself. The card lists every waiting item TensorBank shows it,
  ten at a time, oldest first. **Do this now with my plan** asks for one; **Do all shown with my plan** asks for the
  ten on the page. Your plan does them one at a time.
  - An ask is one attempt. When its turn comes the plan takes the item from TensorBank once (TensorBank's newer
    version of it, if its records changed since) and does it. The ask then ends, and the card lists it (all of them, ten
    a page) with how it stands, read from the plan's call record each time:
    - **Done**: TensorBank took the answer;
    - **Sending**: answered, waiting for TensorBank to take it;
    - **Not done**, with the reason: answers rejected (three tries at most), TensorBank refusing the result, not offered
      by TensorBank right now (done, withdrawn, held by another worker, or its AI work paused), or a call that may
      have used your plan.

    To try again, ask again. "Last 30 days" counts asks, not calls: each ask is done or not done once.
  - An ask waits, untried, while the plan can't work: signed out, Square paused, the hourly cap reached, OpenAI's usage
    limit or an outage, or a model your plan doesn't offer.
  - The plan never sets an item aside in TensorBank. One it couldn't do stays waiting for you or another worker.
- **No background work in this release.** TensorBank doesn't record who or what made an item due, so the Square can't
  tell your work from work an app's or bot's activity set going. Until TensorBank records that, the plan does only what
  you click.
- **No other payer:** the plan never falls back to a paid key. The card warns (**Paid**) for every task of an item
  shown that OpenRouter (paid) is on for, or may be, unless TensorBank proved the task is the plan's alone: its route
  names only the plan, and the plan's TensorBank connection is known to have no read limits. Anything TensorBank didn't
  answer about counts as not proven, and the card says what it couldn't check.
  - **Only my plan does …** sets TensorBank's routing for that task to the plan alone.
  - It isn't offered while the plan's connection has read limits (TensorBank's Access screen), or while TensorBank
    doesn't answer about them (an answer missing the field counts as no answer). It reports success only when TensorBank's
    routes, read back, show the task routed to the plan alone. With limits, TensorBank leaves the plan out of the route for items with your context, and
    a route left empty is anyone's, so it couldn't keep the work for the plan.
- **Pay once:** each call is journalled, with the ask it serves, before it is sent.
  - An answer cut short, a call cut by a restart, or a gateway error after OpenAI took the request may have used your
    plan. That ask ends; the card offers **Try again with my plan**, which is a new ask.
  - An answer TensorBank hasn't taken yet is kept and submitted later, with no new call, before anything else. One
    TensorBank still hasn't taken after a day is dropped.
  - Right before each request the plan checks everything again: your settings and sign-in, the cap, your Square's
    rules for the built-in assistant (a "no saving to TensorBank" rule ends the ask before anything is paid), and
    TensorBank's item, looked at without taking it again. A withdrawn or changed item is never sent.
- **Limits:** at most 30 plan calls an hour by default, which you can change. After OpenAI's usage limit or an outage,
  the plan waits (OpenAI's Retry-After when it gives one). It refreshes its sign-in only when work is due.
- **The model:** one field on the card, shown whenever you're signed in, on both routes. It suggests the models your
  plan offers (the official sign-in asks OpenAI; the Codex sign-in suggests its default), and you can type another.
  **Use the default** goes back to the default.
  - Your choice belongs to the sign-in it was made under (route, account and workspace). Signing in another way
    starts from that sign-in's default; signing in the same way again brings your choice back.
  - If OpenAI says your plan doesn't offer the model, the card says so and nothing more is sent until you choose
    another. No item is marked failed for it; the item the plan had just taken stays held from other workers for up to
    30 minutes (TensorBank's lease).
- **One reason at a time.** The card shows the one reason the plan can't work now, the same one the plan stops on:
  - signed out, with why when a sign-in failed or ended (for example plan use not enabled, an account that can't use its
    plan elsewhere, or OpenAI refusing to renew the sign-in), until you start another. These end the sign-in: the plan
    never retries them on its own;
  - a wait after OpenAI's usage limit or an outage (it ends when its time passes);
  - a model not offered, or no model;
  - the hourly cap.

  The usage-limit line says nothing moves to a paid key only when OpenRouter is known to be off. Otherwise it says
  OpenRouter may take some of the work meanwhile: TensorBank lists only its 200 newest items, and another connected
  agent may pay with its own key, so nothing narrower can be promised.
- **Where the sign-in lives.** Only the plan's background job opens the sign-in. The web server never reads it, not
  even to show the card: it reads what the job reports (signed in or not, the account, the last error).
- **Changing how you sign in** (official or Codex) signs the old one out.

## Known limits

- **A refresh whose answer is lost.** OpenAI rotates refresh tokens and voids the whole sign-in if an old one is used
  again. If the Square sends a refresh and the answer never arrives (the connection drops just then), its next refresh
  uses the old token, and OpenAI ends the sign-in. The card then says **Sign in again**; nothing is lost but the sign-in.
  This is accepted (round b2, QC-b2-14).
- **Who asked.** TensorBank's work items don't name who or what made them due. Background work comes back once they
  do (an upstream change); until then the plan runs only what you click.
- **TensorBank's list.** The card sees the 200 newest items TensorBank lists. Older waiting items are in TensorBank's
  own work queue. A paged list is an upstream item.
- **A typed model.** A typo shows as "your plan doesn't offer that model" on the first call; nothing is marked failed.
- **Two workspaces of one account on the official sign-in** share a model choice: OpenAI's official sign-in doesn't
  name the workspace (backlog).

## After a restore

A restored Square holds no ChatGPT sign-in: `secrets/plan/` is not carried. The restore step ends every sign-in that
was under way, fails calls that were in flight, and clears your asks and their outcomes. The card says **Signed out after a
restore. Sign in again.**
