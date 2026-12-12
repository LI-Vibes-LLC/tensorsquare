import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// QC78: the B24 round's second QC. The server's parts (QC78-1's stale policy, QC78-2's time zone, QC78-3's refused
// lifecycle) are tested against the real fork in b18.test.ts; here, the rule the Bank's web app reads and the screens'
// wiring (no browser tests: the web apps are checked by their source, as b24.test.ts does).

const root = path.resolve(import.meta.dirname, '../../..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

interface Places {
  SQUARE: boolean;
  inSquareNav(to: string): boolean;
  inSquarePlace(to: string): boolean;
  squareTabBar(bar: string[], fill?: string[]): string[];
}

/** places.ts as a Bank built for a Square has it (vite build --base /bank/), or as plain TensorBank. */
async function places(base: string): Promise<Places> {
  vi.stubEnv('BASE_URL', base);
  vi.resetModules();
  return (await import(path.join(root, 'bank/apps/web/src/square/places.ts'))) as Places;
}

describe('QC78-4: a phone’s kept tab bar in a Square', () => {
  it('drops the screens the Square owns and fills their places with distinct permitted defaults', async () => {
    const p = await places('/bank/');
    expect(p.SQUARE).toBe(true);
    const shipped = p.squareTabBar(['/', '/ask', '/library', '/operations']);
    expect(shipped).toEqual(['/ask', '/library', '/operations', '/review']);
    // Kept before the Square owned these screens.
    expect(p.squareTabBar(['/agents', '/connections', '/setup', '/ask'], shipped)).toEqual(['/ask', '/library', '/operations', '/review']);
    expect(p.squareTabBar(['/review', '/agents', '/library', '/'], shipped)).toEqual(['/review', '/library', '/ask', '/operations']);
    // A kept bar the Square leaves alone stays as it is.
    expect(p.squareTabBar(['/library', '/review', '/ask', '/operations'], shipped)).toEqual(['/library', '/review', '/ask', '/operations']);
    for (const bar of [p.squareTabBar(['/', '/agents', '/access', '/start'], shipped)]) {
      expect(bar).toHaveLength(4);
      expect(new Set(bar).size).toBe(4);
      expect(bar.every(p.inSquareNav)).toBe(true);
    }
    // The Bank's savedTabBar reads its kept bar through the rule, so its tab bar and Customize get it already cleaned.
    expect(read('bank/apps/web/src/destinations.ts')).toContain('return squareTabBar(raw as string[], PHONE_TAB_BAR); // TensorSquare fork');
  });

  it('plain TensorBank keeps its bar as it is', async () => {
    const p = await places('/');
    expect(p.SQUARE).toBe(false);
    expect(p.squareTabBar(['/', '/agents', '/setup', '/ask'], ['/library'])).toEqual(['/', '/agents', '/setup', '/ask']);
  });
});

describe('QC78-2: the Bank’s Time and quiet hours in a Square', () => {
  it('is not a place either palette offers, and its card shows the zone read-only', async () => {
    const p = await places('/bank/');
    expect(p.inSquarePlace('/settings?show=Time%20and%20quiet%20hours')).toBe(false);
    expect(p.inSquarePlace('/settings?show=Briefs')).toBe(true);
    const card = read('bank/apps/web/src/components/ScheduleSettingsCard.tsx');
    expect(card).toContain('readOnly={SQUARE}');
    expect(card).toContain('{SQUARE ? <SquareZone /> : null}');
    expect(card).toContain('...squareZoneChange(tz.trim())');
    expect(read('bank/apps/web/src/square/square.tsx')).toContain('href="/schedules"');
  });
});

describe('QC78-3: the Bank’s Agents screen in a Square', () => {
  it('links to the Square’s Agents for adding, connecting and removing; keeps the memory policy', () => {
    const src = read('bank/apps/web/src/screens/Agents.tsx');
    expect(src.match(/\{SQUARE \? <SquareAddAgent \/> : <Button/g)).toHaveLength(2);
    expect(src).toContain('{q.data && !SQUARE ? (');
    expect(src).toContain("{SQUARE ? null : a.status === 'active' ? (");
    expect(src).toContain('{SQUARE ? <SquareAgentLinks id={a.id} name={a.name} /> : parent ? (');
    // Edit policy is not a lifecycle control.
    expect(src).toContain('{open ? <PolicyEditor a={a} onSaved={onChanged} /> : null}');
    const square = read('bank/apps/web/src/square/square.tsx');
    expect(square).toContain('href="/agents?add=1"');
    expect(square).toContain('href={`/agents/${encodeURIComponent(id)}`}');
    // The Square's agent pages are at /agents/<id> (apps/web Agents.tsx).
    expect(read('apps/web/src/screens/Agents.tsx')).toContain("loc.path.startsWith('/agents/') ? loc.path.slice('/agents/'.length)");
  });
});

describe('QC78-1, QC78-5, QC78-6: the Square’s screens', () => {
  it('QC78-1: Memory access names the policy it was edited from, and a conflict reloads it', () => {
    const src = read('apps/web/src/screens/MemoryAccess.tsx');
    expect(src).toContain('expected_rev: view.policy_rev');
    expect(src).toMatch(/e\.code === 'conflict'[\s\S]{0,400}load\(\);/);
  });

  it('QC78-5: a card jump stops once the address shows another place', () => {
    const src = read('apps/web/src/destinations.ts');
    expect(src).toContain("if (mine !== revealing || placeOf(window.location.href) !== at) return;");
  });

  it('QC78-6: a failed roster says so with Retry on Agents and an agent’s page', () => {
    expect(read('apps/web/src/roster.tsx')).toContain('error: q.loading ? undefined : q.error');
    const src = read('apps/web/src/screens/Agents.tsx');
    expect(src.match(/error \? <ErrorBox error=\{error\} onRetry=\{reload\}[^>]*\/> : <Skeleton/g)).toHaveLength(2);
  });
});
