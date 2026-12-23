// Your block: each person who shaped the work, and said yes, has one block in the Square. It glows while agents work on what they asked for.
import type { Row } from '../core/db.ts';
import { id, oneOf, sha, str, UserError } from '../core/util.ts';
import { localDay } from '../settings.ts';
import { cleanHandle } from './hear.ts';
import { MOVING } from '../t3.ts';
import type { Parts } from './parts.ts';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export class Blocks {
  private readonly d: Parts;
  constructor(d: Parts) {
    this.d = d;
  }
  list(): Row[] {
    return this.d.db.all(`SELECT b.n, b.id, b.handle, b.platform, b.why, b.consent, b.state, b.created_at, b.done_at, b.heard, t.status AS task_status, t.title AS task_title FROM blocks b LEFT JOIN tasks t ON t.machine = b.machine AND t.thread_id = b.thread_id ORDER BY b.n`)
      .map(({ task_status, ...b }) => ({ ...b, light: b.state === 'done' ? 'done' : task_status && (MOVING.includes(task_status) || task_status === 'waiting') ? 'working' : 'on' }));
  }
  /** Nobody is shown without their yes. `consent` is the link or words where they gave it. */
  add(o: { handle: unknown; platform?: unknown; why: unknown; consent: unknown; heard?: unknown }): Row {
    const { db, bus, settings } = this.d;
    // Someone who asked for something is on the platform they asked on. Nobody has to say so again, or can say it wrong.
    const asked = str(o.heard, 'Request', 80, { optional: true }) || null, h = asked ? this.d.hear.get(asked) : null, platform = oneOf(h?.platform ?? o.platform ?? 'x', 'Where', ['x', 'youtube', 'other'] as const);
    const handle = cleanHandle(o.handle), why = str(o.why, 'What they did', 90), consent = str(o.consent, 'Where they said yes', 300), size = settings.get('blockSize');
    if (h?.handle && h.handle.toLowerCase() !== handle.toLowerCase()) throw new UserError(`That request came from @${h.handle}.`, 409);
    if (db.get('SELECT 1 x FROM blocks WHERE platform = ? AND lower(handle) = lower(?)', platform, handle)) throw new UserError(`@${handle} already has a block.`, 409);
    const used = new Set(db.all('SELECT n FROM blocks').map((r) => r.n));
    let n = 1;
    while (used.has(n)) n++;
    if (n > size) throw new UserError('Every block is taken. Make the Square bigger in Settings.', 409);
    db.run(`INSERT INTO blocks(n, id, handle, platform, why, consent, heard, machine, thread_id, state, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`, n, id('block'), handle, platform, why, consent, asked, h?.machine ?? null, h?.thread_id ?? null, h?.status === 'shipped' ? 'done' : 'open', Date.now());
    bus.emit('blocks');
    return this.list().find((b) => b.n === n)!;
  }
  // Gone at once, everywhere here. A page already published elsewhere must be published again.
  /** Takes out one person, by the id of their yes: the place may have gone to someone else since the screen was drawn. Gives back what keeps them out of a restored backup. */
  remove(n: number, bid: unknown): string {
    const b = this.d.db.get('SELECT id FROM blocks WHERE n = ?', n);
    if (!b) throw new UserError('That block is not taken.', 404);
    if (b.id !== bid) throw new UserError('Someone else has that block now. Look again.', 409);
    this.d.db.run('DELETE FROM blocks WHERE id = ?', b.id);
    this.d.bus.emit('blocks');
    return `b:${sha(b.id)}`;
  }
  /** One page with nothing in it but handles, reasons and numbers. The owner publishes it by hand. */
  page(): string {
    const size = this.d.settings.get('blockSize'), side = Math.sqrt(size), title = this.d.settings.get('blockTitle') || 'The people who shaped this', by = new Map(this.list().map((b) => [b.n, b]));
    const cells = Array.from({ length: size }, (_, i) => {
      const b = by.get(i + 1);
      return b ? `<li class="${b.light}"><button><b>${i + 1}</b><span><strong>@${esc(b.handle)}</strong>${esc(b.why)}<em>${b.light === 'working' ? 'Being worked on when this page was made' : b.light === 'done' ? 'Shipped' : 'In the Square'}</em></span></button></li>` : `<li><i>${i + 1}</i></li>`;
    }).join('');
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="index"><title>${esc(title)}</title><style>
*{box-sizing:border-box}body{margin:0;background:radial-gradient(900px 500px at 80% -10%,#0f2440,transparent 70%),#060b14;color:#ecf3fc;font:16px/1.5 Inter,"Segoe UI",system-ui,sans-serif;padding:32px 18px 60px;min-height:100vh}
main{max-width:760px;margin:auto}h1{font-size:clamp(26px,5vw,40px);line-height:1.1;letter-spacing:-.02em;margin:0 0 8px;text-wrap:balance}p{color:#b4c2d6;margin:0 0 22px;max-width:52ch}
ul{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(${side},1fr);gap:clamp(3px,.8vw,7px)}li{aspect-ratio:1;position:relative;border-radius:18%;background:rgba(150,195,255,.06);display:grid;place-items:center}
i{font:500 clamp(8px,1.5vw,12px)/1 ui-monospace,Consolas,monospace;color:rgba(150,195,255,.25)}button{all:unset;position:absolute;inset:0;border-radius:18%;background:#24baff;color:#03131f;display:grid;place-items:center;cursor:pointer}button b{font:700 clamp(9px,1.7vw,14px)/1 ui-monospace,Consolas,monospace}
.working button{background:#7ad6ff;animation:g 1.8s ease-in-out infinite;box-shadow:0 0 22px rgba(36,186,255,.8)}.done button{background:#4cc38a}@keyframes g{50%{box-shadow:0 0 6px rgba(36,186,255,.3)}}@media(prefers-reduced-motion:reduce){.working button{animation:none}}
button:focus-visible{outline:3px solid #fff;outline-offset:2px}span{display:none;position:absolute;z-index:2;top:calc(100% + 8px);left:50%;transform:translateX(-50%);width:200px;background:#0d1626;border:1px solid rgba(150,190,240,.3);border-radius:12px;padding:10px 12px;color:#ecf3fc;font-size:14px;line-height:1.4}
button:hover span,button:focus span{display:block}strong{display:block;font-size:15px}em{display:block;font-style:normal;color:#8fa0b8;font-size:13px;margin-top:2px}li:nth-child(${side}n+1) span,li:nth-child(${side}n+2) span{left:0;transform:none}li:nth-child(${side}n) span,li:nth-child(${side}n-1) span{left:auto;right:0;transform:none}
footer{margin-top:22px;color:#8fa0b8;font-size:14px}</style></head><body><main><h1>${esc(title)}</h1><p>Every lit block is a person whose idea, question or vote became real work. Tap one to see what they started.</p><ul>${cells}</ul><footer>${by.size} of ${size} blocks taken. Updated ${localDay(Date.now(), this.d.settings.get('timeZone')).day}. Made with TensorSquare.</footer></main></body></html>`;
  }
}
