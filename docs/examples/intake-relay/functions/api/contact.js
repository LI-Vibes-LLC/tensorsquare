// Example only: a Cloudflare Pages Function that relays a website form to a TensorSquare intake.
//
// Your page's form posts here (same site, so the page's security policy stays as it is). This function, on your site's
// own server side, holds the intake key as a secret and forwards the fields to your Square. The key never reaches a
// browser.
//
// Set in the Pages project (Settings -> Variables and Secrets):
//   INTAKE_URL  your Square's intake address, e.g. https://square.example.com/api/v1/intake/submissions
//   INTAKE_KEY  the form's key (a secret), tsi_...
//
// Licence: the same as TensorSquare (Apache-2.0). Change it freely for your site.

const MAX_BYTES = 16 * 1024;
const FIELDS = ['name', 'email', 'message']; // the fields your form has; anything else is dropped
const REQUIRED = ['message']; // the fields a post must have: change it with FIELDS (a survey's own questions, say)
// The page's id for this submission: a UUIDv7 (contact.html makes it), sent to the Square as its Idempotency-Key.
const UUID7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The body, read a chunk at a time and refused once it passes MAX_BYTES (the chunk that crosses it is read), before any parsing. */
async function readCapped(request) {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

// A small page that ends this attempt in the visitor's tab (contact.html keeps the attempt's id in sessionStorage).
function page(status, title, text) {
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><p>${text}</p><p><a href="/contact.html">Back to the form</a></p><script>try{sessionStorage.removeItem('intake-id')}catch{}</script>`;
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
}

/** True only for the Square's own stored answer: JSON, a submission id, stored new or already. */
async function stored(res) {
  if (res.status !== 200 && res.status !== 201) return false;
  if (!(res.headers.get('content-type') ?? '').startsWith('application/json')) return false;
  try {
    const b = await res.json();
    return typeof b?.id === 'string' && /^isb_[0-9a-z]{26}$/.test(b.id) && (b.stored === 'new' || b.stored === 'already');
  } catch {
    return false;
  }
}

export async function onRequestPost({ request, env }) {
  const back = (status, text) => new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  if (Number(request.headers.get('content-length') ?? '0') > MAX_BYTES) return back(413, 'Too long.');
  if (!(request.headers.get('content-type') ?? '').startsWith('application/x-www-form-urlencoded')) return back(415, 'Not a form.');
  const body = await readCapped(request);
  if (body === null) return back(413, 'Too long.');
  // Strict, as the Square is: invalid UTF-8, before or after percent-decoding, is refused, never replaced.
  const form = new Map();
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    for (const part of text.split('&')) {
      if (!part) continue;
      const i = part.indexOf('=');
      const dec = (s) => decodeURIComponent(s.replace(/\+/g, ' '));
      const [k, v] = i < 0 ? [dec(part), ''] : [dec(part.slice(0, i)), dec(part.slice(i + 1))];
      if (!form.has(k)) form.set(k, v);
    }
  } catch {
    return back(400, 'Please send the form again from its page.');
  }
  // A hidden field real visitors leave empty: bots fill it in. Nothing is sent, and nothing says it was.
  if ((form.get('website') ?? '') !== '') return back(400, 'This form could not be sent.');
  const fields = {};
  for (const name of FIELDS) {
    const value = form.get(name);
    if (typeof value === 'string' && value.trim()) fields[name] = value.trim().slice(0, 8000);
  }
  if (!REQUIRED.every((name) => fields[name])) return back(400, 'Please fill in the required fields.');
  // The page's id for this attempt (contact.html). No id (its script didn't run): refused, never guessed from the words.
  // It goes as a header, never among the fields.
  const id = form.get('submission_id') ?? '';
  if (!UUID7.test(id)) return back(400, 'Please send the form from its page (it needs JavaScript).');
  let res;
  try {
    res = await fetch(env.INTAKE_URL, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.INTAKE_KEY}`, 'idempotency-key': id },
      body: JSON.stringify(fields),
    });
  } catch {
    return back(502, 'Sorry, that did not go through. Please try again later.');
  }
  if (await stored(res)) return page(200, 'Thanks', 'Thanks! We got your message.');
  // Refused for good (an id too old, say): this attempt is over, so the visitor starts again rather than retrying.
  if (res.status === 400) return page(400, 'Please send it again', 'This form page is out of date. Please send your message again.');
  if (res.status === 429) return back(429, 'Too many messages right now. Please try again later.');
  return back(502, 'Sorry, that did not go through. Please try again later.');
}
