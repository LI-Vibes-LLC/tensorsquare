// Harness v2, evidence only (never a gate): touch-target sizes on the phone. For every captured phone page
// (tests/hc.ts PAGES, dark, opened and acted on as its screenshot is), every interactive element that can be tapped
// (links, buttons, form fields, summaries, ARIA widgets, anything focusable by Tab) and is rendered, not disabled and not
// inert or aria-hidden: its hit area as rendered (its bounding box; for a checkbox or radio, together with its label,
// which takes the tap too), in CSS px. Counted per page: smaller than 24×24 (WCAG 2.2 AA 2.5.8's minimum) and smaller than
// 44×44 (the comfortable size: WCAG 2.5.5 AAA, Apple's guideline). Noted for each small one: whether it is a link inline
// in a sentence (exempt under 2.5.8) and whether it passes 2.5.8's spacing exception (a 24 px circle centred on it meets
// no other target and no other small target's circle). Results: e2e/out/parts/targets-phone/*.json, merged into
// e2e/out/targets-phone.json, and a section in summary.md (e2e/teardown.ts).
import path from 'node:path';
import { openCapturedOnly, outDir, PAGES, test, writeJson } from './hc';

interface Target {
  role: string;
  name: string;
  w: number;
  h: number;
  x: number;
  y: number;
  inline: boolean;
  spacingOk: boolean;
  withLabel?: boolean;
}

test('ix touch targets (phone)', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone', 'phone only');
  test.setTimeout(15 * 60_000);
  for (const [i, p] of PAGES.entries()) {
    if (p.only === 'desktop') continue;
    let result: Record<string, unknown>;
    let undo = async () => {};
    try {
      undo = await openCapturedOnly(page, p, 'dark');
      const all = await page.evaluate(() => {
        const SEL =
          'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=checkbox], [role=radio], [role=switch], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=option], [role=combobox], [role=slider], [role=spinbutton], [role=treeitem], [tabindex]:not([tabindex="-1"])';
        const els = Array.from(document.querySelectorAll<HTMLElement>(SEL));
        const usable = (el: HTMLElement) => {
          if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') return false;
          if (el.closest('[inert], [aria-hidden="true"]')) return false;
          const cv = (el as HTMLElement & { checkVisibility?: (o: object) => boolean }).checkVisibility;
          if (cv && !cv.call(el, { checkOpacity: true, checkVisibilityCSS: true })) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        // An element inside another counted one (a span with tabindex in a button) is that one's target, not its own.
        const kept = els.filter(usable);
        const set = new Set(kept);
        const outer = kept.filter((el) => {
          for (let a = el.parentElement; a; a = a.parentElement) if (set.has(a)) return false;
          return true;
        });
        const implicit: Record<string, string> = { A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button' };
        const out = outer.map((el) => {
          const r = el.getBoundingClientRect();
          let box = { l: r.left, t: r.top, r: r.right, b: r.bottom };
          let withLabel = false;
          const input = el as HTMLInputElement;
          if (el.tagName === 'INPUT' && (input.type === 'checkbox' || input.type === 'radio') && input.labels?.length) {
            for (const lab of Array.from(input.labels)) {
              const lr = lab.getBoundingClientRect();
              if (lr.width > 0 && lr.height > 0) {
                box = { l: Math.min(box.l, lr.left), t: Math.min(box.t, lr.top), r: Math.max(box.r, lr.right), b: Math.max(box.b, lr.bottom) };
                withLabel = true;
              }
            }
          }
          const role =
            el.getAttribute('role') ||
            (el.tagName === 'INPUT' ? (['checkbox', 'radio', 'range'].includes(input.type) ? input.type : 'textbox') : implicit[el.tagName] || el.tagName.toLowerCase());
          const lb = el.getAttribute('aria-labelledby');
          const byId = lb ? lb.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ') : '';
          const labels = input.labels ? Array.from(input.labels).map((l) => l.textContent ?? '').join(' ') : '';
          const name = (el.getAttribute('aria-label') || byId || labels || el.textContent || input.placeholder || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 70);
          // A link inline in a sentence: displayed inline, inside a block that has text of its own besides the link.
          let inline = false;
          if (el.tagName === 'A' && getComputedStyle(el).display === 'inline') {
            const block = el.parentElement;
            const own = (el.textContent ?? '').trim().length;
            inline = !!block && (block.textContent ?? '').trim().length > own + 10;
          }
          return { role, name, box, withLabel, inline };
        });
        // 2.5.8's spacing exception, for the small ones: a 24 px circle centred on the target's box meets no other target's
        // box and no other small target's circle.
        const small = (b: { l: number; t: number; r: number; b: number }) => b.r - b.l < 24 || b.b - b.t < 24;
        const centre = (b: { l: number; t: number; r: number; b: number }) => ({ x: (b.l + b.r) / 2, y: (b.t + b.b) / 2 });
        return out.map((t, i) => {
          let spacingOk = true;
          if (small(t.box)) {
            const c = centre(t.box);
            for (let j = 0; j < out.length && spacingOk; j++) {
              if (j === i) continue;
              const o = out[j]!.box;
              const dx = Math.max(o.l - c.x, 0, c.x - o.r);
              const dy = Math.max(o.t - c.y, 0, c.y - o.b);
              if (Math.hypot(dx, dy) < 12) spacingOk = false;
              else if (small(o)) {
                const oc = centre(o);
                if (Math.hypot(oc.x - c.x, oc.y - c.y) < 24) spacingOk = false;
              }
            }
          }
          return {
            role: t.role,
            name: t.name,
            w: Math.round((t.box.r - t.box.l) * 10) / 10,
            h: Math.round((t.box.b - t.box.t) * 10) / 10,
            x: Math.round(t.box.l),
            y: Math.round(t.box.t),
            inline: t.inline,
            spacingOk,
            ...(t.withLabel ? { withLabel: true } : {}),
          };
        });
      });
      const under24 = all.filter((t: Target) => t.w < 24 || t.h < 24);
      const under44 = all.filter((t: Target) => t.w < 44 || t.h < 44);
      const notExempt = under24.filter((t: Target) => !t.inline && !t.spacingOk);
      result = {
        page: p.name,
        url: p.url,
        targets: all.length,
        under24: under24.length,
        under24Inline: under24.filter((t: Target) => t.inline).length,
        under24SpacingOk: under24.filter((t: Target) => !t.inline && t.spacingOk).length,
        under24NotExempt: notExempt.length,
        under44: under44.length,
        small: under44.sort((a: Target, b: Target) => Math.min(a.w, a.h) - Math.min(b.w, b.h) || a.w * a.h - b.w * b.h),
      };
    } catch (e) {
      result = { page: p.name, url: p.url, error: String((e as Error).message ?? e).split('\n')[0]!.slice(0, 200) };
    }
    writeJson(path.join(outDir(info, 'parts', 'targets-phone'), `${String(i).padStart(2, '0')}-${p.name}.json`), result);
    // Only this page's stub: never page.unrouteAll, which would take the read-only routes away too.
    await undo().catch(() => undefined);
  }
});
