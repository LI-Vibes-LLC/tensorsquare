// The colours of a button under the mouse, worked out from app.css the way a browser does it: the more exact rule wins, then the later one.
// The main button once took the pale hover background of every other button, and its white words could not be read on it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const css = fs.readFileSync(new URL('../web/app.css', import.meta.url), 'utf8');
type Rule = { kind: string; hover: boolean; weight: number; body: string };
const rules = (text: string): Rule[] => [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap((m) => m[1]!.split(',').flatMap((s) => {
  const hit = /^\s*\.btn(\.\w+)?(:hover)?(:not\(:disabled\))?\s*$/.exec(s);
  return hit ? [{ kind: hit[1] ?? '', hover: !!hit[2], weight: hit.slice(1).filter(Boolean).length, body: m[2]! }] : [];
}));
const shown = (all: Rule[], kind: string, hover: boolean, name: string) => all.filter((r) => (!r.kind || r.kind === kind) && (hover || !r.hover)).sort((a, b) => a.weight - b.weight)
  .flatMap((r) => new RegExp(`(?:^|;)${name}:([^;]+)`).exec(r.body)?.[1] ?? []).at(-1);

test('the main button keeps its own colours under the mouse', () => {
  const all = rules(css);
  assert.equal(shown(all, '', true, 'background'), 'var(--hover)', 'the check itself finds the rule for every button');
  assert.equal(shown(rules('.btn.main{background:a}.btn:hover:not(:disabled){background:b}'), '.main', true, 'background'), 'b', 'the check itself sees the mistake');
  for (const name of ['background', 'color']) assert.equal(shown(all, '.main', true, name), shown(all, '.main', false, name), name);
  assert.equal(shown(all, '.main', true, 'background'), 'var(--brand)');
});

test('the words on a main button can be read in every look, light and dark', () => {
  const light = (hex: string) => { const [r, g, b] = (hex.length === 4 ? [...hex.slice(1)].map((c) => c + c) : hex.slice(1).match(/../g)!).map((c) => { const v = parseInt(c, 16) / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
  const own = (body: string | undefined, name: string) => new RegExp(`--${name}:(#[0-9a-f]+)`).exec(body ?? '')?.[1];
  const looks = ['', ...new Set([...css.matchAll(/html\[data-look=(\w+)\]\[data-mode/g)].map((m) => m[1]!))];
  assert.ok(looks.length >= 5, looks.join());
  for (const mode of ['light', 'dark']) for (const look of looks) {
    const body = (at: string) => css.split(`${at}{`)[1]?.split('}')[0], base = body(`html[data-mode=${mode}]`), mine = look ? body(`html[data-look=${look}][data-mode=${mode}]`) : '';
    const [a, b] = ['brand', 'ink'].map((n) => light((own(mine, n) ?? own(base, n))!)).sort((x, y) => y - x);
    assert.ok((a! + 0.05) / (b! + 0.05) >= 4.5, `${look || 'the first look'}, ${mode}`);
  }
});
