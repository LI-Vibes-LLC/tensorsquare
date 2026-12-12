// The repository's own secret detector over its own files (CI, after `pnpm build`). Exits 1 if a file outside the
// tests and fixtures holds anything shaped like a credential. Prints the file and the kind, never the text.
//   node dev/secret-scan.mjs [<detector module>]
// Tests, fixtures and demos hold made-up credentials on purpose (the detector's own tests need them); so do the
// detector's and redactors' sources, which spell out the patterns. Those are listed below and still reported.
// Limits (QC-a1-5, accepted risk): an extra check, not the main protection, which is GitHub secret scanning with push
// protection on the repository (a setting the owner turns on and checks). It finds only the shapes the detector knows;
// it reads tracked files without NUL bytes as they are now (not history); it never fails on the files listed below, or
// on the STRUCTURAL kinds, even when the value is a real one. It counts what it doesn't fail on per file (once per
// file, without the place), so a new match in a file already counted leaves the summary as it was. The detector stops
// at a file's plain text when that matches, so a file holding a STRUCTURAL kind isn't checked in its decoded or rendered
// forms (QC-a1-verify-13).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const detector = path.resolve(process.argv[2] ?? 'packages/policy/dist/detector/secrets.js');
const { findSecrets } = await import(pathToFileURL(detector).href);
const TEST = /(^|\/)test\/|(^|\/)tests\/|\.test\.ts$|\.spec\.ts$|_test\.go$|^deploy\/test\/|^dev\/demo[^/]*\.mjs$|(^|\/)fixtures?(\/|\.)/;
const PATTERN_SOURCES = new Set([
  'packages/policy/src/detector/secrets.ts',
  'bank/apps/server/src/secrets.ts',
  'apps/server/src/secrets.ts',
  'bank/collectors/claudecode/redact.go',
  'collectors/claudecode/redact.go',
  'apps/square-server/src/connections/egress.ts',
  'bank/apps/server/src/voice.ts',
  'apps/server/src/voice.ts',
  'bank/apps/web/src/screens/GitHubCard.tsx',
  'apps/web/src/screens/GitHubCard.tsx',
  'bank/docs/memory-test.md',
  'docs/memory-test.md',
]);
// Shapes the detector also finds in ordinary code that handles credentials without holding one (a `password =`
// assignment, a `secret` field, an Authorization header built from a variable, a cookie name). Counted, not failed:
// what fails is a value shaped like a real credential (an API key, a token, a private key, a password in a URL).
const STRUCTURAL = new Set([
  'a password or secret assignment',
  'a password or secret field',
  'an HTTP Authorization header',
  'a cookie',
  'a password in a curl command',
  'a bearer token in a curl command',
]);
const files = execFileSync('git', ['ls-files', '-z'], { cwd: root }).toString().split('\0').filter(Boolean);
let failed = 0, expected = 0, structural = 0;
for (const f of files) {
  const buf = fs.readFileSync(path.join(root, f));
  if (buf.includes(0)) continue;
  const kinds = [...new Set(findSecrets(buf.toString('utf8')))];
  if (!kinds.length) continue;
  if (TEST.test(f) || PATTERN_SOURCES.has(f)) { expected++; continue; }
  const real = kinds.filter((k) => !STRUCTURAL.has(k));
  if (!real.length) { structural++; continue; }
  failed++;
  console.log(`${f}\t${real.join(', ')}`);
}
console.log(`secret-scan: ${files.length} files, ${expected} expected (tests, fixtures, pattern sources), ${structural} code-shaped only, ${failed} unexpected`);
process.exit(failed ? 1 : 0);
