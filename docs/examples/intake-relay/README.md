# Example: a website form relay for a static site (Cloudflare Pages)

A static site has no server side to hold a secret. A **Pages Function** gives it one, at the site's own address:

- `contact.html`: a form that posts to `/api/contact` (the same site, so the site's security policy is unchanged).
- `functions/api/contact.js`: the relay. It refuses a body over 16 KiB before parsing it (the read stops at the chunk
  that crosses the limit). It decodes strictly, checks a hidden honeypot field, keeps only your form's fields, and
  forwards them to your Square with the key it holds as a secret.

**To use it:**
1. Make a form in your Square (Connections → Website forms).
2. Copy both files into your Pages project.
3. Set `INTAKE_URL` (the address your Square shows) and the secret `INTAKE_KEY` (the key, shown once).
4. Edit `FIELDS` in `contact.js` to your form's fields, and `REQUIRED` to the ones a post must have (a survey without
   a `message` field needs its own). Add a line to your privacy notice.
5. Don't ask for passwords, PINs or card numbers on the form. The Square removes only values shaped like real keys or
   tokens.

**How a send is counted, and its limits.** This is an example: these limits are stated, not engineered away.
- **One id per attempt.** The page makes one id (a UUIDv7) per attempt, kept in the tab's `sessionStorage`, and the
  relay sends it as the `Idempotency-Key`, never as a field.
  - A reload, Back or a second press sends the same id, and the Square stores the first that arrives, once.
  - Words edited and sent again within the same attempt count as that same submission: if the first send was stored,
    the edit is not.
  - The answer page ends the attempt, so a new visit, or the cached form shown again with Back, gets a new id.
  - **A duplicated tab** copies the tab's storage, and so the attempt's id. A different message sent from the copy
    while the first is in the same attempt counts as that attempt: if the first was stored, the second is not, and
    the visitor is still thanked. To send another message, use the link on the answer page, or open the form afresh.
- **Without `sessionStorage`** (blocked, or a private window that refuses it), there is no attempt to keep: every
  press of Send makes a new id, and an old one is never reused (so a second message after Back is never mistaken for
  the first). A second press, or Back and Send again, can then store the same words twice.
- **"Thanks" only for the Square's own stored answer:** JSON, with a submission id, stored new or already. Anything
  else (a redirect, a page, an error) asks the visitor to try again later.
- **An expired attempt.** The Square refuses an id more than 6 days old. The visitor is told the page is out of date
  and to send the message again, which starts a new attempt.
- **The honeypot.** A post with the hidden field filled in gets "could not be sent", never a thanks, and nothing reaches
  the Square.
- **No JavaScript, no id.** The relay refuses the post instead of guessing an id from the words, which would merge two
  visitors who wrote the same thing.

This is an example to adapt. It is not part of TensorSquare's own deployment, and it changes no live site.
