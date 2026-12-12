import { describe, expect, it } from 'vitest';
import { findSecrets, redactSecrets } from '../src/secrets.js';

describe('QC round 99', () => {
  it('quoted literals assigned to secret-named settings are redacted whatever their length or mix', () => {
    for (const s of [`DB_PASSWORD='Lemon42!'`, `DB_PASSWORD="correcthorsebatterystaple"`, `password: "hunter2"`, `{\\"api_key\\": \\"abc\\"}`, `client_secret = 'short'`]) {
      const r = redactSecrets(s);
      expect(r.text, s).toContain('[REDACTED:');
      expect(r.text).not.toMatch(/Lemon42|correcthorse|hunter2|"abc|short/);
      expect(findSecrets(s).length, s).toBeGreaterThan(0);
    }
  });

  it('leaves variables, placeholders and non-secret settings', () => {
    for (const s of [
      `DB_PASSWORD="$DB_PASS"`,
      `password: "{{ vault.pass }}"`,
      `token: "<your token>"`,
      `type: 'password'`,
      `password = await ask()`,
      `token: string`,
      `DB_PASSWORD="\${DB_PASS}"`,
      `password: "%DB_PASS%"`,
      `password: "$(cat /run/secrets/pw)"`,
      `password: "{{ .Values.pw | quote }}"`,
    ]) {
      expect(redactSecrets(s).text, s).toBe(s);
    }
  });

  it("QC229-1: PowerShell's quote escapes are read as part of the literal", () => {
    for (const [s, word] of [
      ["$env:DB_PASSWORD = '''BlueSky42!7'", 'BlueSky42'],
      ["$env:DB_PASSWORD = 'Don''tForget42!'", 'Forget42'],
      ['$env:API_TOKEN = "a`"Sky42!7"', 'Sky42'],
      ['$env:API_TOKEN = "say ""Sky42!7"""', 'Sky42'],
    ] as const) {
      const r = redactSecrets(s);
      expect(r.text, s).toContain('[REDACTED:');
      expect(r.text, s).not.toContain(word);
    }
  });

  it('QC230: PowerShell literals ending in a backslash are redacted; unclosed literals are given up on quickly', () => {
    for (const [s, word] of [
      ['$env:DB_PASSWORD = "Blue42!\\"', 'Blue42'],
      ["$dbPassword = 'Blue42!\\'", 'Blue42'],
      // As JSON (a tool input): "$env:DB_PASSWORD = \"Blue42!\\\""
      ['{"command": "$env:DB_PASSWORD = \\"Blue42!\\\\\\""}', 'Blue42'],
    ] as const) {
      const r = redactSecrets(s);
      expect(r.text, s).toContain('[REDACTED:');
      expect(r.text, s).not.toContain(word);
    }
    for (const s of [`password = "${'`'.repeat(20000)}`, `$env:DB_PASSWORD = "${'`'.repeat(20000)}`, `password = \\"${'\\\\'.repeat(10000)}`]) {
      const t0 = performance.now();
      redactSecrets(s);
      findSecrets(s);
      expect(performance.now() - t0, s.slice(0, 30)).toBeLessThan(500);
    }
  });

  it('QC231: $variables of other languages and scoped or braced PowerShell variables are redacted whole', () => {
    for (const [s, word] of [
      ['let $password = "abc\\"Secret42!";', 'Secret42'],
      ['$password = "abc\\"Secret42!"; // PHP', 'Secret42'],
      ['{"code": "let $password = \\"abc\\\\\\"Secret42!\\";"}', 'Secret42'],
      ['$global:DB_PASSWORD = "Blue42!\\"', 'Blue42'],
      ['${env:DB_PASSWORD} = "Blue42!\\"', 'Blue42'],
      ["$script:apiToken = 'Blue42!\\'", 'Blue42'],
      ['$env:DB_PASSWORD = "Blue42!\\"', 'Blue42'],
    ] as const) {
      const r = redactSecrets(s);
      expect(r.text, s).toContain('[REDACTED:');
      expect(r.text, s).not.toContain(word);
    }
  });

  it('QC232: a setting inside another reading is still found; braced names with any characters', () => {
    for (const [s, words] of [
      ['$password = "Blue42!\\"; @{token="Other42!"}', ['Blue42', 'Other42']],
      ['${env:DB-PASSWORD} = "Blue42!"', ['Blue42']],
      ["${db-password} = 'Blue42!'", ['Blue42']],
      ['${script:my db-password} = "Blue42!\\"', ['Blue42']],
    ] as const) {
      const r = redactSecrets(s);
      for (const w of words) expect(r.text, s).not.toContain(w);
      expect(findSecrets(s).length, s).toBeGreaterThan(0);
    }
    // In Markdown too (the rendered-text path).
    const md = redactSecrets('Run `$password = "Blue42!\\"; @{token="Other42!"}` **now**');
    expect(md.text).not.toMatch(/Blue42|Other42/);
    for (const s of ['password = "x'.repeat(20000), `\${${'a'.repeat(20000)}`]) {
      const t0 = performance.now();
      redactSecrets(s);
      expect(performance.now() - t0).toBeLessThan(1000);
    }
  });

  it('QC233: PowerShell here-strings are redacted, as written, in Markdown and JSON-escaped', () => {
    for (const s of [
      "$env:DB_PASSWORD = @'\nBlue42!\n'@",
      '$env:DB_PASSWORD = @"\r\nBlue42!\r\n"@',
      "```powershell\n$dbPassword = @'\nBlue42!\n'@\n```",
      '{"command": "$env:DB_PASSWORD = @\'\\nBlue42!\\n\'@"}',
      '{"command": "$env:DB_PASSWORD = @\\"\\nBlue42!\\n\\"@"}',
    ]) {
      const r = redactSecrets(s);
      expect(r.text, s).not.toContain('Blue42');
      expect(findSecrets(s).length, s).toBeGreaterThan(0);
    }
    const t0 = performance.now();
    redactSecrets(`$env:DB_PASSWORD = @'\n${'x\n'.repeat(20000)}`);
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it('QC234: here-strings assigned to properties and hashtable keys; many openers stay linear', () => {
    for (const s of [
      "$cfg = @{ Password = @'\nBlue42!\n'@\n}",
      '$cfg.Password = @"\nBlue42!\n"@',
      "```powershell\n$cfg = @{ 'ApiKey' = @'\nBlue42!\n'@ }\n```",
      '{"command": "$cfg.Password = @\'\\nBlue42!\\n\'@"}',
      '{"command": "$cfg = @{ Token = @\\"\\nBlue42!\\n\\"@ }"}',
    ]) {
      expect(redactSecrets(s).text, s).not.toContain('Blue42');
      expect(findSecrets(s).length, s).toBeGreaterThan(0);
    }
    for (const s of [`${"$password = @'\n".repeat(100000)}x\n'@`, "$password = @'\n".repeat(100000)]) {
      const t0 = performance.now();
      redactSecrets(s);
      expect(performance.now() - t0).toBeLessThan(2000);
    }
  });

  it('QC235: JSON-escaped quoted keys, and a literal backslash-n inside a here-string, in a JSON command', () => {
    for (const [command, word] of [
      ["$cfg = @{ \"Password\" = @'\nTestOnly42!\n'@\n}", 'TestOnly42'],
      ['$cfg = @{ "Token" = @"\nTestOnly42!\n"@ }', 'TestOnly42'],
      ["$password = @'\nfirst\\n'@inside\nTestTail42!\n'@", 'TestTail42'],
      ['$password = @"\nfirst\\n"@inside\nTestTail42!\n"@', 'TestTail42'],
    ] as const) {
      const s = JSON.stringify({ command });
      expect(redactSecrets(s).text, s).not.toContain(word);
      expect(findSecrets(s).length, s).toBeGreaterThan(0);
    }
  });

  it('QC236: spaces and tabs after a here-string opener, JSON-escaped', () => {
    for (const command of ["$password = @' \nTestOnly42!\n'@", "$password = @'\t\nTestOnly42!\n'@", '$password = @" \t \r\nTestOnly42!\r\n"@']) {
      const s = JSON.stringify({ command });
      expect(redactSecrets(s).text, s).not.toContain('TestOnly42');
      expect(findSecrets(s).length, s).toBeGreaterThan(0);
    }
  });

  it('QC237: tabs around = in JSON-escaped assignments', () => {
    for (const command of [
      "$password =\t@'\nTestOnly42!\n'@",
      "$cfg = @{ Password\t=\t@\"\nTestOnly42!\n\"@ }",
      '$env:DB_PASSWORD\t=\t"TestOnly42!\\"',
      'DB_PASSWORD\t=\t"TestOnly42!"',
    ]) {
      const s = JSON.stringify({ command });
      expect(redactSecrets(s).text, s).not.toContain('TestOnly42');
      expect(findSecrets(s).length, s).toBeGreaterThan(0);
    }
  });

  it('QC238: values on the line after =, and PowerShell properties and hashtable keys with trailing backslashes', () => {
    for (const s of [
      JSON.stringify({ command: "$password =\n@'\nTestOnly42!\n'@" }),
      JSON.stringify({ command: '$password =\r\n"TestOnly42!"' }),
      JSON.stringify({ command: 'DB_PASSWORD =\n"TestOnly42!"' }),
      '$cfg.Password = "TestOnly42!\\"',
      '$cfg = @{ Password = "TestOnly42!\\" }',
      '$cfg = @{ "ApiKey" = "TestOnly42!`"" }',
      JSON.stringify({ command: '$cfg.Password = "TestOnly42!\\"' }),
      JSON.stringify({ command: '$cfg = @{ "Token" = "TestOnly42!\\" }' }),
    ]) {
      expect(redactSecrets(s).text, s).not.toContain('TestOnly42');
      expect(findSecrets(s).length, s).toBeGreaterThan(0);
    }
  });

  it('QC239: literals over lines, and indexed keys', () => {
    for (const [s, word] of [
      ['DB_PASSWORD="Blue\\\nSky42!"', 'Sky42'],
      ['password = "Blue\nSky42!"', 'Sky42'],
      ["db_password='Blue\nSky42!'", 'Sky42'],
      [JSON.stringify({ text: 'DB_PASSWORD="Blue\\\nSky42!"' }), 'Sky42'],
      [JSON.stringify({ command: '$env:DB_PASSWORD = "Blue\nSky42!"' }), 'Sky42'],
      ["$cfg['Password'] = 'hunter2!'", 'hunter2'],
      ['$cfg["Password"] = "hunter2!\\"', 'hunter2'],
      [JSON.stringify({ command: `${' '.repeat(360)}$cfg['Password'] = 'hunter2!'` }), 'hunter2'],
      [JSON.stringify({ command: '$cfg["ApiKey"] = @\'\nhunter2!\n\'@' }), 'hunter2'],
    ] as const) {
      expect(redactSecrets(s).text, s).not.toContain(word);
      expect(findSecrets(s).length, s).toBeGreaterThan(0);
    }
  });

  it('QC240: template literals and ANSI-C quoting', () => {
    for (const s of [
      'const password = `hunter2!`;',
      'const apiKey = `pre-${x}-hunter2!`;',
      "DB_PASSWORD=$'hunter2!\\n'",
      JSON.stringify({ command: 'const password = `hunter2!`;' }),
      JSON.stringify({ command: "export DB_PASSWORD=$'hunter2!'" }),
    ]) {
      expect(redactSecrets(s).text, s).not.toContain('hunter2');
      expect(findSecrets(s).length, s).toBeGreaterThan(0);
    }
    // A template that is nothing but a variable is left, as "$PW" is.
    expect(redactSecrets('const password = `${PW}`;').text).toBe('const password = `${PW}`;');
  });

  it('QC241: escaped delimiters inside JSON-escaped template, ANSI-C and single-quoted literals', () => {
    for (const command of ["export DB_PASSWORD=$'\\'hunter2!'", 'const password = `a\\`hunter2!`;', "password='it\\'s hunter2!'"]) {
      const s = JSON.stringify({ command });
      const once = redactSecrets(s);
      expect(once.text, s).not.toContain('hunter2');
      expect(redactSecrets(once.text).text).not.toContain('hunter2');
      expect(findSecrets(s).length, s).toBeGreaterThan(0);
      expect(redactSecrets(command).text, command).not.toContain('hunter2');
    }
  });

  it('QC242: any depth of JSON encoding', () => {
    const enc = (s: string) => JSON.stringify({ command: s });
    for (const command of ["export DB_PASSWORD=$'\\'hunter2!'", "password='it\\'s hunter2!'", 'const password = `a\\`hunter2!`;']) {
      for (let s = command, depth = 0; depth <= 4; depth++, s = enc(s)) {
        const once = redactSecrets(s);
        expect(once.text, `${depth}: ${s}`).not.toContain('hunter2');
        expect(redactSecrets(once.text).text).not.toContain('hunter2');
        expect(findSecrets(s).length, s).toBeGreaterThan(0);
      }
    }
    const t0 = performance.now();
    redactSecrets(`password='${'\\'.repeat(50000)}`);
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it('QC243: quoted names, whitespace and double-quoted values at any depth', () => {
    const enc = (s: string) => JSON.stringify({ command: s });
    for (const command of [
      `cfg["password"] = 'hunter2!'`,
      'const password = "hunter2!";',
      'const password = "a\\"hunter2!";',
      '$cfg.Password = "hunter2!"',
      'DB_PASSWORD =\n"hunter2!"',
      `{"api_key": "hunter2!"}`,
    ]) {
      for (let s = command, depth = 0; depth <= 4; depth++, s = enc(s)) {
        const once = redactSecrets(s);
        expect(once.text, `${depth}: ${s}`).not.toContain('hunter2');
        expect(redactSecrets(once.text).text).not.toContain('hunter2');
        expect(findSecrets(s).length, `${depth}: ${s}`).toBeGreaterThan(0);
      }
    }
    const t0 = performance.now();
    redactSecrets(`password = \\\\\\"${'\\'.repeat(30000)}x`);
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it("QC244: PowerShell's own escapes and here-strings at every depth", () => {
    const enc = (s: string) => JSON.stringify({ command: s });
    for (const command of [
      '$cfg.Password = """hunter2!"',
      '$cfg.Password = "a""hunter2!"',
      '$cfg.Password = "a`"hunter2!"',
      "$cfg.Password = @'\nhunter2!\n'@",
      '$cfg.Password = @"\nhunter2!\n"@',
      "$password = @' \t\r\nhunter2!\r\n'@",
    ]) {
      for (let s = command, depth = 0; depth <= 4; depth++, s = enc(s)) {
        const once = redactSecrets(s);
        expect(once.text, `${depth}: ${s}`).not.toContain('hunter2');
        expect(redactSecrets(once.text).text).not.toContain('hunter2');
        expect(findSecrets(s).length, `${depth}: ${s}`).toBeGreaterThan(0);
      }
    }
  });

  it('QC245: PowerShell values ending in a literal backslash, at every depth', () => {
    const enc = (s: string) => JSON.stringify({ command: s });
    for (const command of ['$cfg.Password = "hunter2!\\"', '$cfg.Password = "hunter2!`\\"', '$env:DB_PASSWORD = "a\\\\hunter2!\\"']) {
      for (let s = command, depth = 0; depth <= 4; depth++, s = enc(s)) {
        const once = redactSecrets(s);
        expect(once.text, `${depth}: ${s}`).not.toContain('hunter2');
        expect(redactSecrets(once.text).text).not.toContain('hunter2');
        expect(findSecrets(s).length, `${depth}: ${s}`).toBeGreaterThan(0);
      }
    }
  });

  it('QC228-1: a literal that only starts like a placeholder is redacted', () => {
    for (const [s, word] of [
      [`DB_PASSWORD='%blue42!'`, 'blue42'],
      [`password: "$tr0ng!x"`, 'tr0ng'],
      [`token: "<3hunter"`, '3hunter'],
      [`password: "\${PASS:-hunter2}"`, 'hunter2'],
      [`password: "{{x}}abc9"`, 'abc9'],
    ] as const) {
      const r = redactSecrets(s);
      expect(r.text, s).toContain('[REDACTED:');
      expect(r.text, s).not.toContain(word);
    }
  });
});