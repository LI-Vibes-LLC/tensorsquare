// Consult 2 J5: the texts hold no deploy lines. Deploying is deploy/container/deploy.sh, which runs the preflight and
// stops at the first failure; a text that spells out its own engine run, build, volume, Compose up, Fly deploy or build
// argument is a second, untested way. Shared by hosts.test.mjs (owner texts) and sheets.test.mjs (run sheets).
export const NO_DEPLOY = [
  [/\b(?:podman|docker)\s+(?:run|build|create|volume\s+create)\b/, 'an engine run, build or volume'],
  // The Compose command (docker compose, podman compose, podman-compose), not a file named compose-<something>.
  [/\bcompose\b(?!-\w)[^\n`|]*\bup\b/, 'a Compose up'],
  [/\bfly\s+deploy\b/, 'a fly deploy'],
  [/--build-arg\b/, 'a build argument'],
];
/** Each line holding a deploy step: [line number, what]. */
export function deployLines(text) {
  const out = [];
  text.split(/\r?\n/).forEach((l, i) => {
    for (const [re, what] of NO_DEPLOY) if (re.test(l)) out.push([i + 1, what, l]);
  });
  return out;
}
