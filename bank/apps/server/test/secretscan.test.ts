import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findSecrets, redactSecrets } from '../src/secrets.js';
import { mergeSpans, secretAssignmentSpans } from '../src/secretscan.js';

const corpus = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'secret-corpus.json'), 'utf8')) as {
  redact: { text: string; secret: string }[];
  keep: string[];
};
const enc = (s: string) => JSON.stringify({ command: s });

/** A small seeded generator (mulberry32), so a failing case is the same every run. */
function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('secret scanner: shared corpus', () => {
  it('redacts every case at JSON depths 0-4, finds it, and a second pass leaves nothing', () => {
    for (const c of corpus.redact) {
      for (let s = c.text, depth = 0; depth <= 4; depth++, s = enc(s)) {
        const once = redactSecrets(s);
        expect(once.text, `${depth}: ${s}`).not.toContain(c.secret);
        expect(redactSecrets(once.text).text, `${depth} (2nd pass): ${s}`).not.toContain(c.secret);
        expect(findSecrets(s).length, `${depth} (found): ${s}`).toBeGreaterThan(0);
      }
    }
  });

  it('leaves placeholders and ordinary text as they are, at JSON depths 0-4', () => {
    for (const c of corpus.keep) {
      for (let s = c, depth = 0; depth <= 4; depth++, s = enc(s)) expect(redactSecrets(s).text, `${depth}: ${s}`).toBe(s);
    }
  });
});

describe('secret scanner: generated literals', () => {
  // Each style writes a value the way that language would, escapes included; the value's core (letters and digits only)
  // must be gone from the output whatever surrounds it.
  const NAMES = ['DB_PASSWORD', '$env:API_TOKEN', '$cfg.Password', 'cfg["password"]', "cfg['apiKey']", '${env:DB-PASSWORD}', 'apiKey', '"secret"', 'client_secret', '$global:authToken'];
  const OPS = ['=', ' = ', ': ', ' := ', ' =\n', '\t=\t', ' == '];
  const CHARS = `abcXYZ019 !#%&()*+,-./;<>?@[]^_{|}~"'\`\\$`;
  type Style = (v: string) => string | null;
  const STYLES: Record<string, Style> = {
    shellDouble: (v) => `"${v.replace(/[\\"$`]/g, (c) => `\\${c}`)}"`,
    shellSingle: (v) => (v.includes("'") ? null : `'${v}'`),
    ansiC: (v) => `$'${v.replace(/[\\']/g, (c) => `\\${c}`)}'`,
    psDouble: (v) => `"${v.replace(/[`"$]/g, (c) => (c === '"' ? '""' : `\`${c}`))}"`,
    psSingle: (v) => `'${v.replace(/'/g, "''")}'`,
    jsDouble: (v) => `"${v.replace(/[\\"]/g, (c) => `\\${c}`)}"`,
    jsTemplate: (v) => `\`${v.replace(/[\\`]/g, (c) => `\\${c}`).replace(/\$\{/g, '\\${')}\``,
    hereSingle: (v) => (v.includes("'@") ? null : `@'\n${v}\n'@`),
    hereDouble: (v) => (v.includes('"@') ? null : `@"\n${v.replace(/[`$]/g, (c) => `\`${c}`)}\n"@`),
  };

  it('2,000 random literals in every style and name, at JSON depths 0-3, never leave their core', () => {
    const r = rng(20261026);
    const pick = <T>(a: T[]) => a[Math.floor(r() * a.length)]!;
    let checked = 0;
    for (let n = 0; n < 2000; n++) {
      const core = `Q${Math.floor(r() * 1e9).toString(36)}Z${n}`;
      const noise = () => Array.from({ length: Math.floor(r() * 6) }, () => pick([...CHARS])).join('');
      const value = `${noise()}${core}${noise()}`;
      const styleName = pick(Object.keys(STYLES));
      const lit = STYLES[styleName]!(value);
      if (lit === null) continue;
      const line = `${pick(['', 'echo start; ', '  '])}${pick(NAMES)}${pick(OPS)}${lit}${pick(['', ';', ' # done', '\nnext line'])}`;
      for (let s = line, depth = 0; depth <= 3; depth++, s = enc(s)) {
        const out = redactSecrets(s).text;
        expect(out, `${styleName} depth ${depth}: ${s}`).not.toContain(core);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(5000);
  });
});

describe('secret scanner: linear time on hostile input', () => {
  const within = (label: string, s: string, ms: number) => {
    const t0 = performance.now();
    redactSecrets(s);
    findSecrets(s);
    expect(performance.now() - t0, `${label} (${s.length} chars)`).toBeLessThan(ms);
  };
  it('stays fast on near-matches, unclosed openers, backslash runs and deep escapes', () => {
    within('repeated unclosed double', 'password = "x'.repeat(50000), 3000);
    within('repeated sites, no operator', 'password password '.repeat(50000), 3000);
    within('here-string openers', "$password = @'\n".repeat(50000), 3000);
    within('one unclosed backtick run', `password = "${'`'.repeat(100000)}`, 3000);
    within('backslash run', `password = '${'\\'.repeat(100000)}`, 3000);
    within('deep escapes', '\\'.repeat(200000), 3000);
    within('mixed', `token: '${"a\\'".repeat(30000)}`, 3000);
    within('PowerShell comment openers', 'password = <# '.repeat(50000), 3000);
    within('PowerShell casts', 'password = [string]'.repeat(40000), 3000);
    within('YAML block headers on one line', 'password: | '.repeat(20000), 3000);
    within('YAML block headers with comments on one line', 'password: | # c '.repeat(15000), 3000);
    within('commented YAML headers, then one long body line', `${'password: | # c '.repeat(40000)}\n  ${'x'.repeat(1_000_000)}`, 6000);
    within('nested YAML block headers', Array.from({ length: 30000 }, (_, i) => `${' '.repeat(i % 300)}password: |`).join('\n'), 6000);
    within('PowerShell openers sharing one closer, then a deep cast chain', `${'password = <# '.repeat(20000)}#> ${'[string]'.repeat(20000)}'x'`, 6000);
    within('PowerShell openers sharing one closer, then a long value', `${'password = <# '.repeat(50000)}#> "${'x'.repeat(50000)}"`, 6000);
    within('PowerShell openers sharing one closer, then a long gap', `${'password = <# '.repeat(50000)}#>${' '.repeat(50000)}"x"`, 6000);
  }, 30_000); // many inputs of up to 750 KB: each has its own budget above

  it('spans merge and map back to the original at every depth', () => {
    const raw = "$cfg.Password = 'Blue42!'";
    for (let s = raw, depth = 0; depth <= 5; depth++, s = enc(s)) {
      const spans = mergeSpans(secretAssignmentSpans(s));
      expect(spans.length, `${depth}`).toBeGreaterThan(0);
      expect(spans.some((sp) => s.slice(sp.start, sp.end).includes('Blue42')), `${depth}: ${s}`).toBe(true);
    }
  });
});

describe('QC251: scanner edge cases', () => {
  it('a value whose closer lies past the limit, or after a long gap, still goes', () => {
    const long = `password = '\n${'x'.repeat(4100)}\nhunter2Q'`;
    expect(findSecrets(long).length).toBeGreaterThan(0);
    expect(redactSecrets(long).text.slice(0, 200)).toContain('[REDACTED:');
    const gap = `password =${' '.repeat(201)}'hunter2Q'`;
    expect(redactSecrets(gap).text).not.toContain('hunter2Q');
    expect(redactSecrets(`password = \n${'\t'.repeat(5000)}"hunter2Q"`).text).not.toContain('hunter2Q');
  });

  it("source escapes aren't decoded as JSON: text after a closed literal stays", () => {
    const src = 'const password = "abc\\\\";\n// release notes: shipped the fix\nconst status = "ready";';
    const out = redactSecrets(src).text;
    expect(out).toContain('release notes: shipped the fix');
    expect(out).toContain('const status = "ready";');
    expect(out).not.toContain('abc');
    // The same inside JSON: still only the value.
    const json = JSON.stringify({ command: src });
    const jout = redactSecrets(json).text;
    expect(jout).toContain('release notes: shipped the fix');
    expect(jout).toContain('ready');
  });

  it("a JSON object's other fields stay", () => {
    const out = redactSecrets('{"password":"x1Q","user":"bob","note":"hi"}').text;
    expect(out).not.toContain('x1Q');
    expect(out).toContain('"user":"bob"');
    expect(out).toContain('"note":"hi"');
  });
});

describe('QC252: scanner edge cases', () => {
  it('spans stay inside the text, whatever its last character', () => {
    for (const s of ['password=""abc\\', "password=''x\\", 'password="\\', 'PASSWORD=pre"x\\', 'password: "a" =', 'password = r"" "']) {
      for (let t = s, depth = 0; depth <= 3; depth++, t = enc(t)) {
        for (const sp of secretAssignmentSpans(t)) {
          expect(sp.start, t).toBeGreaterThanOrEqual(0);
          expect(sp.end, t).toBeLessThanOrEqual(t.length);
          expect(sp.end, t).toBeGreaterThan(sp.start);
        }
      }
    }
  });

  it('a value after thousands of line continuations still goes', () => {
    for (const cont of ['\\\n', '`\n', '^\r\n']) {
      const s = `password =${` ${cont}`.repeat(2100)}"hunter2Q"`;
      expect(redactSecrets(s).text).not.toContain('hunter2Q');
      expect(redactSecrets(enc(s)).text).not.toContain('hunter2Q');
    }
  });

  it("an escaped value's neighbours stay: the decoded JSON's own quotes are gone", () => {
    const keep = JSON.stringify({ command: 'DB_PASSWORD="$DB_PASS"', note: 'keep me' });
    expect(redactSecrets(keep).text).toBe(keep);
    const json = JSON.stringify({ command: 'DB_PASSWORD="hunter2Q"', note: 'keep me' });
    const out = redactSecrets(json).text;
    expect(out).not.toContain('hunter2Q');
    expect(out).toContain('"note":"keep me"');
  });

  it('a long value goes whole, closed or not', () => {
    const v = 'x'.repeat(6000);
    expect(redactSecrets(`password = "${v}Qtail" and then`).text).not.toContain('Qtail');
    expect(redactSecrets(`password = "${v}Qtail`).text).not.toContain('Qtail');
  });

  it('stays fast on hostile adjacent literals, types and joined words', () => {
    const within = (label: string, s: string) => {
      const t0 = performance.now();
      redactSecrets(s);
      expect(performance.now() - t0, `${label} (${s.length} chars)`).toBeLessThan(3000);
    };
    within('adjacent', 'password = "" '.repeat(30000));
    within('adjacent sites', '"password = " '.repeat(30000));
    within('types', 'password: "a" '.repeat(30000));
    within('joined', `PASSWORD=${'a"b"'.repeat(30000)}`);
    within('joined sites', 'PASSWORD=a"'.repeat(30000));
  });
});

describe('QC253: scanner edge cases', () => {
  it("joined contents past the limit can't pass as a placeholder", () => {
    for (const n of [505, 506, 507, 508, 509, 510, 600]) {
      const p = `{{${'A'.repeat(n)}}}`;
      for (const s of [`PASSWORD='${p}'hunter2Q`, `password = "${p}" "hunter2Q"`, `password = '${p}' + 'hunter2Q'`]) {
        for (let t = s, depth = 0; depth <= 2; depth++, t = enc(t)) expect(redactSecrets(t).text, `${n} ${depth}`).not.toContain('hunter2Q');
      }
    }
  });

  it('stays fast on raw-literal openers and concatenation chains', () => {
    const within = (label: string, s: string) => {
      const t0 = performance.now();
      redactSecrets(s);
      expect(performance.now() - t0, `${label} (${s.length} chars)`).toBeLessThan(3000);
    };
    within('rust raw', 'password = r#"'.repeat(30000));
    within('c++ raw', 'password = R"x('.repeat(30000));
    within('concatenation', `password = ${'"a" + '.repeat(30000)}`);
    within('comments in parens', `password = (${'"" # c\n'.repeat(30000)}`);
    within('annotations', 'password: "a" = '.repeat(30000));
  });
});

describe('QC254: scanner edge cases', () => {
  it('stays fast on distinct raw delimiters, escape hints, comments and annotations', () => {
    const within = (label: string, s: string) => {
      const t0 = performance.now();
      redactSecrets(s);
      expect(performance.now() - t0, `${label} (${s.length} chars)`).toBeLessThan(3000);
    };
    within('distinct c++ delimiters', Array.from({ length: 32000 }, (_, n) => `password = R"x${n}( ) `).join(''));
    within('rust hashes', Array.from({ length: 2000 }, (_, n) => `password = r${'#'.repeat(n % 255)}"a" `).join(''));
    within('c# raw quotes', Array.from({ length: 2000 }, (_, n) => `password = $"${'"'.repeat(3 + (n % 200))}a `).join(''));
    within('escape hints', '"pass\\x77ord" \\x41 '.repeat(40000));
    within('block comments', 'password = /* '.repeat(40000));
    within('annotation brackets', `password: ${'['.repeat(100)} `.repeat(5000));
    within('bare line breaks', `password = ""\n${'"a"\n'.repeat(40000)}`);
  });

  it('a raw closer is found exactly, however many hashes or quotes', () => {
    for (const n of [1, 16, 17, 100, 255]) {
      const h = '#'.repeat(n);
      expect(redactSecrets(`let password = r${h}"a"${'#'.repeat(n - 1)} hunter2Q"${h}; ok`).text).not.toContain('hunter2Q');
      expect(redactSecrets(`let password = r${h}"hunter2Q"${h}; keep me`).text).toContain('; keep me');
    }
    expect(redactSecrets('var password = $$"""a"" hunter2Q"""; keep me').text).not.toContain('hunter2Q');
    expect(redactSecrets('var password = $$"""a"" hunter2Q"""; keep me').text).toContain('; keep me');
  });
});

describe('QC255: scanner edge cases', () => {
  it('stays fast on comment chains and escaped quotes after annotations', () => {
    const within = (label: string, s: string) => {
      const t0 = performance.now();
      const out = redactSecrets(s).text;
      expect(performance.now() - t0, `${label} (${s.length} chars)`).toBeLessThan(3000);
      return out;
    };
    const n = 8000;
    const chain = within('comment chain', `${'password = /* '.repeat(n)}*/${' /* ok */'.repeat(n)} "hunter2Q"`);
    expect(chain).not.toContain('hunter2Q');
    within('escaped quotes after annotations', 'password: \\" = '.repeat(n * 4));
    within('line comments after operators', 'password = // c\n'.repeat(n * 4));
    within('nested parentheses', `password = ${'('.repeat(n * 4)}"x"`);
    within('interpolations', `password = \`${'${`'.repeat(n * 2)}`);
    within('quoted names', '"pass\\x77ord" '.repeat(n * 4));
  });

  it("a Go raw string's backslash doesn't run the value to the end", () => {
    const out = redactSecrets('password := `hunter2Q\\`; fmt.Println("keep me")').text;
    expect(out).not.toContain('hunter2Q');
    expect(out).toContain('fmt.Println("keep me")');
  });

  it('C# raw strings past 256 quotes or dollars close exactly', () => {
    const q = (n: number) => '"'.repeat(n);
    const s = `var password = $${q(258)}a${q(256)} hunter2Q ${q(258)}; keep me`;
    expect(redactSecrets(s).text).not.toContain('hunter2Q');
    expect(redactSecrets(s).text).toContain('; keep me');
    expect(redactSecrets(`var password = ${'$'.repeat(300)}"""hunter2Q""";`).text).not.toContain('hunter2Q');
  });

  it('stays fast on many nested assignment templates (QC256)', () => {
    for (const n of [2000, 8000]) {
      const s = `${'password = `${'.repeat(n)}'x'${'}`'.repeat(n)}`;
      const t0 = performance.now();
      redactSecrets(s);
      expect(performance.now() - t0, `${n} sites`).toBeLessThan(3000);
    }
    for (const [label, open, close] of [
      ['python', 'password = f"{', '}"'],
      ['c#', 'password = $"{', '}"'],
      ['c# verbatim', 'password = $@"{', '}"'],
    ] as const) {
      const n = 8000;
      const s = `${open.repeat(n)}'x'${close.repeat(n)}`;
      const t0 = performance.now();
      redactSecrets(s);
      expect(performance.now() - t0, `${label} ${n} nested sites`).toBeLessThan(3000);
    }
    const unclosed = 'password = `${'.repeat(16000);
    const t0 = performance.now();
    redactSecrets(unclosed);
    expect(performance.now() - t0).toBeLessThan(3000);
  });

  it('stays fast on unclosed regex classes and $ runs inside interpolations (QC258)', () => {
    for (const s of ['password = `${' + ' /['.repeat(16000) + '}abc`', 'var password = $"{' + '$'.repeat(32000) + '}"', 'var password = $"{' + ' $@'.repeat(16000) + '}"']) {
      const t0 = performance.now();
      redactSecrets(s);
      expect(performance.now() - t0, `${s.slice(0, 20)} (${s.length} chars)`).toBeLessThan(3000);
    }
  });

  it('stays fast when the regex budget runs out under nested sites, and on long C# raw delimiters (QC259)', () => {
    const n = 4000;
    const q = (k: number) => '"'.repeat(k);
    const raw = `var password = $${q(20000)}${Array.from({ length: 8 }, () => `a${q(19999)}`).join('')}b`;
    const m = 32000;
    const braces = `var password = ${'$'.repeat(m)}"""${'{'.repeat(m)}${`${'}'.repeat(m - 1)}x`.repeat(4)}`;
    for (const s of ['password = `${'.repeat(n) + ' /['.repeat(n) + '}abc`', raw, braces]) {
      const t0 = performance.now();
      redactSecrets(s);
      expect(performance.now() - t0, `${s.slice(0, 20)} (${s.length} chars)`).toBeLessThan(3000);
    }
  });

  it('a quoted name with many non-ASCII characters before the escape is still a name', () => {
    expect(redactSecrets(`cfg["${'é'.repeat(60)}pass\\x77ord"] = "hunter2Q"`).text).not.toContain('hunter2Q');
  });
});
