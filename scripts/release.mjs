// Makes a new version: checks it, packs it, signs it. Nothing is sent anywhere. For whoever looks after TensorSquare; it is not installed.
//   node scripts/release.mjs keys <folder>         once: makes the two signing keys there, and puts their public halves in src/update-keys.ts
//   node scripts/release.mjs make <folder> [spare] packs and signs what is committed now, into dist/<version>/
// The folder holds release-key.pem and release-key-spare.pem. Keep it out of every repository, off every server, and in a backup of your own.
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..'), [cmd, folder, which] = process.argv.slice(2);
const at = (...p) => path.join(root, ...p), stop = (why) => { console.error(why); process.exit(1); };
const git = (...a) => execFileSync('git', ['-C', root, '-c', 'core.autocrlf=false', ...a], { maxBuffer: 200e6 });
const pub = (key) => createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64');

if (cmd === 'keys' && folder) {
  const files = ['release-key.pem', 'release-key-spare.pem'].map((n) => path.join(folder, n));
  if (files.some((f) => fs.existsSync(f))) stop('There are keys in that folder already. Installed copies trust those, so they are not replaced.');
  fs.mkdirSync(folder, { recursive: true });
  const keys = files.map((f) => {
    const { privateKey } = generateKeyPairSync('ed25519');
    fs.writeFileSync(f, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
    return pub(privateKey);
  });
  const file = at('src', 'update-keys.ts'), text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, text.replace(/KEYS: readonly string\[\] = \[[^\]]*\];/, `KEYS: readonly string[] = [\n${keys.map((k) => `  '${k}',\n`).join('')}];`));
  console.log(`Two keys made in ${folder}. Their public halves are in src/update-keys.ts.`);
} else if (cmd === 'make' && folder) {
  const { PURPOSE, readNotice, NOTICE, isVersion } = await import('../src/updates.ts'), { KEYS } = await import('../src/update-keys.ts'), { migrations } = await import('../src/main.ts');
  const { version } = JSON.parse(fs.readFileSync(at('package.json'), 'utf8')), key = createPrivateKey(fs.readFileSync(path.join(folder, which === 'spare' ? 'release-key-spare.pem' : 'release-key.pem')));
  if (!isVersion(version)) stop(`${version} is not a version.`);
  if (!KEYS.includes(pub(key))) stop('This key is not one that installed copies trust (src/update-keys.ts).');
  // What changed, in the owner's words: the part of CHANGELOG.md under this version.
  const part = fs.readFileSync(at('CHANGELOG.md'), 'utf8').split(/^## /m).find((p) => p.startsWith(`${version} `) || p.startsWith(`${version}\n`)), notes = [...(part ?? '').matchAll(/^- (.+)$/gm)].map((m) => m[1]);
  if (!notes.length) stop(`CHANGELOG.md says nothing about ${version}. Write what is new, one line each, under "## ${version} (day)".`);
  // From its first release on, a step that changed the data stays as it was. Installed copies have run it already.
  const file = at('test', 'shipped.json'), shipped = JSON.parse(fs.readFileSync(file, 'utf8')), sum = (s) => createHash('sha256').update(s).digest('hex');
  for (const [id, was] of Object.entries(shipped)) if (!migrations.some(([i, sql]) => i === id && sum(sql) === was)) stop(`${id} was released, and is different or gone now. Put it back, and add a new step after it.`);
  const stuck = migrations.filter(([id, , back]) => !back?.run && !['bank-1', 'bank-2', 'bank-3', 'connections-1', 'square-001'].includes(id)).map(([id]) => id);
  if (stuck.length) stop(`${stuck.join(', ')} cannot be undone, so nobody who runs this version could go back. Say how, beside the step.`);
  // Whoever installs from the internet gets nothing older than this one, whatever the page offers (install.sh).
  const inst = at('install.sh'), script = fs.readFileSync(inst, 'utf8'), low = /^LOWEST=(\S+)$/m.exec(script)?.[1], raised = low !== version;
  if (!low) stop('install.sh does not say which version is the lowest it takes (LOWEST=).');
  if (raised) fs.writeFileSync(inst, script.replace(/^LOWEST=.*$/m, `LOWEST=${version}`));
  const all = { ...shipped, ...Object.fromEntries(migrations.map(([id, sql]) => [id, sum(sql)])) };
  if (Object.keys(all).length !== Object.keys(shipped).length) {
    fs.writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`);
    stop(`test/shipped.json now lists the new steps that change the data${raised ? `, and install.sh takes nothing older than ${version}. Commit both` : '. Commit it'}, then run this again.`);
  }
  if (raised) stop(`install.sh now takes nothing older than ${version}. Commit it, then run this again.`);
  if (git('status', '--porcelain').length) stop('There are changes that are not committed. Commit them first: only what is committed is packed.');
  // A file that git was told to leave out is on this computer and in no package, so every test here is green and the first server fails.
  const left = git('ls-files', '--others', '--ignored', '--exclude-standard', '--directory').toString().split('\n').filter((f) => f && !/^(node_modules|data|dist)\/$|\.log$|(^|\/)\.DS_Store$/.test(f));
  if (left.length) stop(`.gitignore keeps these out of the package: ${left.join(', ')}. Name them there by their full path, or take them away.`);
  const name = `tensorsquare-${version}`, out = at('dist', version);
  if (fs.existsSync(path.join(out, NOTICE))) stop(`dist/${version} is there already. A version is made once: give the next one its own number.`);
  fs.mkdirSync(out, { recursive: true });
  const pack = git('archive', '--format=tar.gz', `--prefix=${name}/`, 'HEAD');
  const signed = JSON.stringify({ app: 'tensorsquare', version, at: Date.now(), file: `${name}.tar.gz`, url: `https://github.com/LI-Vibes-LLC/tensorsquare/releases/download/v${version}/${name}.tar.gz`, sha256: sum(pack), bytes: pack.length, notes });
  const text = `${JSON.stringify({ signed, signature: sign(null, Buffer.from(PURPOSE + signed, 'utf8'), key).toString('base64') })}\n`;
  readNotice(text); // as an installed copy reads it
  fs.writeFileSync(path.join(out, `${name}.tar.gz`), pack);
  fs.writeFileSync(path.join(out, NOTICE), text);
  // The installer on its own, for a new machine: the very one of this version.
  fs.writeFileSync(path.join(out, 'install.sh'), git('show', 'HEAD:install.sh'));
  console.log(`dist/${version}: ${name}.tar.gz (${Math.round(pack.length / 1000)} KB), ${NOTICE} and install.sh, from ${git('rev-parse', '--short', 'HEAD').toString().trim()}.`);
} else stop('node scripts/release.mjs keys <folder> | make <folder> [spare]');
