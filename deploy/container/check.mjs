// The image's steps that need the products' own code (A2, QC-a2-13): run by the supervisor as a child process under the
// target user, with the environment it built (no NODE_* from the host), never in the supervisor itself (root).
//   node check.mjs settings-square   the Square's configuration loader, on exactly the environment it will get
//   node check.mjs settings-bank     the Bank's
//   node check.mjs init-square       first start: the Square's databases, by its own entry point (openSquare migrates)
//   node check.mjs init-bank         first start: the Bank's database, by its own entry point (openDb migrates)
// Exit 0: done. Exit 1: one line on stderr naming the setting or the step, never a value.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const load = (rel) => import(pathToFileURL(path.join(APP, rel)).href);
const fail = (line) => {
  fs.writeSync(2, `${line}\n`);
  process.exit(1);
};

const what = process.argv[2];
try {
  if (what === 'settings-square') {
    (await load('apps/square-server/dist/config.js')).loadConfig(process.env);
  } else if (what === 'settings-bank') {
    (await load('bank/apps/server/dist/config.js')).loadConfig(process.env);
  } else if (what === 'init-square') {
    const { openSquare, closeSquare } = await load('apps/square-server/dist/boot.js');
    closeSquare(openSquare((await load('apps/square-server/dist/config.js')).loadConfig(process.env)));
  } else if (what === 'init-bank') {
    const config = (await load('bank/apps/server/dist/config.js')).loadConfig(process.env);
    (await load('bank/apps/server/dist/db/db.js')).openDb(config.dbFile).close();
  } else {
    fail('unknown step');
  }
} catch (e) {
  // The loaders' own messages name the setting or the key; a value is never added here.
  const who = what.endsWith('bank') ? "The Bank's" : "The Square's";
  fail(what.startsWith('init') ? `${who} first start failed: ${e instanceof Error ? e.message : 'error'}` : `${who} settings: ${e instanceof Error ? e.message : 'invalid'}`);
}
process.exit(0);
