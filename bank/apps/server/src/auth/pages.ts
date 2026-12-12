import { escapeHtml as e } from '../util.js';
import type { Principal } from '../principals.js';
import { attachableKinds, principalKindForClient, SCOPES } from '../principals.js';

const STYLE = `
:root{color-scheme:dark;--bg:#0b0d10;--panel:#12151a;--raised:#171b21;--border:#252a33;--text:#e7e9ec;--muted:#8d95a3;--accent:#7c9cff;--danger:#ff7a7a}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(1100px 560px at 50% -12%,#1b2244 0%,var(--bg) 62%);color:var(--text);font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Inter,sans-serif}
.card{width:min(460px,92vw);background:var(--panel);border:1px solid var(--border);border-radius:14px;padding:28px;box-shadow:0 24px 64px rgba(0,0,0,.5)}
.brand{display:flex;align-items:center;gap:10px;font-weight:600;letter-spacing:.2px;margin-bottom:20px;color:var(--text)}
.mark{width:24px;height:25px;fill:#24baff;filter:drop-shadow(0 0 8px rgba(36,186,255,.45))}
h1{font-size:18px;font-weight:600;margin:0 0 6px}
p{color:var(--muted);margin:0 0 16px}
.meta{background:var(--raised);border:1px solid var(--border);border-radius:10px;padding:12px 14px;margin:0 0 18px;font-size:13px}
.meta div{display:flex;justify-content:space-between;gap:12px;padding:2px 0}
.meta span:first-child{color:var(--muted)}
.meta span:last-child{text-align:right;word-break:break-all}
ul.scopes{margin:0 0 18px;padding:0;list-style:none}
ul.scopes li{padding:6px 0 6px 22px;position:relative;color:var(--text)}
ul.scopes li::before{content:"";position:absolute;left:4px;top:13px;width:7px;height:7px;border-radius:50%;background:var(--accent);box-shadow:0 0 8px var(--accent)}
ul.scopes code{color:var(--muted);font-size:12px;margin-left:6px}
fieldset{border:0;padding:0;margin:0 0 16px}
legend{color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.08em;margin-bottom:8px}
label{display:block;margin:0 0 12px}
label.opt{display:flex;align-items:center;gap:8px;margin:0 0 8px;cursor:pointer}
input[type=text],input[type=password]{width:100%;margin-top:6px;padding:10px 12px;background:var(--bg);border:1px solid var(--border);border-radius:8px;color:var(--text);font:inherit;outline:none}
select{width:100%;margin-top:6px;padding:10px 12px;background:var(--bg);border:1px solid var(--border);border-radius:8px;color:var(--text);font:inherit;outline:none}
select:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(124,156,255,.18)}
optgroup{color:var(--muted);font-style:normal}
option{color:var(--text);background:var(--panel)}
.hint{color:var(--muted);font-size:12px}
input:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(124,156,255,.18)}
.row{display:flex;gap:10px;margin-top:8px}
.row.actions{flex-direction:row-reverse} /* Approve is first in the markup so Enter approves; shown on the right */
button{flex:1;padding:10px 14px;border-radius:8px;border:1px solid var(--border);font:inherit;font-weight:600;cursor:pointer;background:var(--raised);color:var(--text)}
button.primary{background:var(--accent);border-color:var(--accent);color:#0b0d10}
button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.error{background:rgba(255,122,122,.08);border:1px solid rgba(255,122,122,.35);color:var(--danger);border-radius:8px;padding:10px 12px;margin:0 0 16px}
.foot{margin-top:18px;font-size:12px;color:var(--muted)}
@media (prefers-reduced-motion:no-preference){.card{animation:rise .35s ease-out}@keyframes rise{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}}
`;

// The simplified TensorBank mark, from branding/tensorbank-icon-simple-dark.svg (cropped to its paths).
const MARK = `<svg class="mark" viewBox="127 280 302 320" aria-hidden="true"><path d="M337 280C347 280 352 286 352 296V331C352 340 347 345 338 345H232C203 345 191 361 191 388V468C191 483 197 490 212 490H304C314 490 320 495 320 503C320 515 308 523 295 523H202L188 539H176C143 539 127 516 127 482V349C127 307 153 280 191 280Z"/><path d="M364 341C399 341 429 357 429 385V545C429 577 404 600 370 600H229C218 600 211 589 211 576V554C211 542 222 535 239 535H325C341 535 349 526 349 511V408C349 400 344 395 335 395H252C245 395 242 400 242 408V466C242 472 239 475 233 475H221C215 475 212 470 212 464V396C212 374 224 364 246 364H335C347 364 357 355 364 341Z"/></svg>`;

export function layout(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${e(title)} · TensorBank</title><style>${STYLE}</style></head>
<body><main class="card"><div class="brand">${MARK}TensorBank</div>${body}</main></body></html>`;
}

export function errorPage(message: string): string {
  return layout('Error', `<h1>Can't continue</h1><p>${e(message)}</p>`);
}

export interface ConsentView {
  /** signin: password and code only. choose: after sign-in, pick or name the connection. */
  stage: 'signin' | 'choose';
  requestId: string;
  clientName: string;
  clientId: string;
  redirectUri: string;
  scopes: string[];
  principals: Principal[];
  error?: string;
}

export function consentPage(v: ConsentView): string {
  const redirectHost = new URL(v.redirectUri).host;
  const scopeItems = v.scopes
    .map((s) => `<li>${e(SCOPES[s] ?? s)}<code>${e(s)}</code></li>`)
    .join('');
  // Offer only connections this kind of app may use (principals.ts attachableKinds): for ChatGPT, its own connections,
  // the owner's other app connections and bots; for any other app, app connections and bots.
  const clientKind = principalKindForClient(v.clientId);
  const kinds = attachableKinds(clientKind);
  const offered = v.principals.filter((p) => kinds.includes(p.kind) && p.status === 'active' && !p.parent_id);
  // A bot being onboarded right now comes first and is chosen. Otherwise bots are never the default: the first
  // connection of the app's own kind is, or a new connection.
  const waiting = offered.find((p) => p.waiting && p.kind === 'agent');
  const defaultId = waiting?.id ?? offered.find((p) => p.kind === clientKind)?.id;
  const option = (p: Principal) => {
    const label =
      p.kind === 'agent'
        ? `${p.name} (bot${p.team ? `, team ${p.team}` : ''}${p === waiting ? ', connecting now' : ''})`
        : p.kind !== clientKind
          ? `${p.name} (made by another app; no memory imports)`
          : p.name;
    return `<option value="${e(p.id)}"${p.id === defaultId ? ' selected' : ''}>${e(label)}</option>`;
  };
  // A list, however many connections and bots there are (a long list of choices didn't fit the page).
  const apps = offered.filter((p) => p.kind !== 'agent').sort((a, b) => Number(b.kind === clientKind) - Number(a.kind === clientKind));
  const bots = [...(waiting ? [waiting] : []), ...offered.filter((p) => p.kind === 'agent' && p !== waiting)];
  const existing = [apps.length ? `<optgroup label="Your apps">${apps.map(option).join('')}</optgroup>` : '', bots.length ? `<optgroup label="Bots">${bots.map(option).join('')}</optgroup>` : ''].join('');
  const newChecked = defaultId ? '' : ' selected';
  // Connection names are shown only after the owner has signed in (step 2).
  const fields =
    v.stage === 'signin'
      ? `<fieldset><legend>Owner sign-in</legend>
<label>Password<input type="password" name="password" autocomplete="current-password" required autofocus></label>
<label>Authenticator code or recovery code<input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" required></label></fieldset>
<div class="row actions"><button class="primary" type="submit" name="action" value="approve">Continue</button><button type="submit" name="action" value="deny" formnovalidate>Deny</button></div>`
      : `<fieldset><legend>Connect as</legend>
<label>Connection<select name="principal" required>${existing}<option value="new"${newChecked}>New connection…</option></select></label>
<label>Name for a new connection <span class="hint">(only if you chose New connection)</span><input type="text" name="new_name" value="${e(v.clientName.slice(0, 60))}" maxlength="60"></label></fieldset>
<div class="row actions"><button class="primary" type="submit" name="action" value="approve">Approve</button><button type="submit" name="action" value="deny" formnovalidate>Deny</button></div>`;
  return layout(
    'Authorize',
    `<h1>Connect ${e(v.clientName)}</h1>
<p>${v.stage === 'signin' ? `An app is asking to access your TensorBank. Continue only if you just started connecting ${e(v.clientName)} yourself.` : 'Signed in. Choose which connection this app uses.'}</p>
${v.error ? `<div class="error" role="alert">${e(v.error)}</div>` : ''}
<div class="meta"><div><span>Client</span><span>${e(v.clientId)}</span></div><div><span>Returns to</span><span>${e(redirectHost)}</span></div></div>
<ul class="scopes">${scopeItems}</ul>
<form method="post" action="/oauth/authorize" autocomplete="off">
<input type="hidden" name="request_id" value="${e(v.requestId)}">
${fields}
</form>
<p class="foot">You can disable a connection at any time under Connections in the TensorBank admin GUI.</p>`,
  );
}
