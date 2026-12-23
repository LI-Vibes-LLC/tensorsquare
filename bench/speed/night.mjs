// One look of the nightly clock on a data folder, by itself:  node night.mjs <app folder> <data folder>
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [appDir, dataDir] = process.argv.slice(2), load = (f) => import(pathToFileURL(path.resolve(appDir, f)).href);
const { build } = await load('src/main.ts'), { ScreenBus } = await load('src/app.ts'), { Nightly } = await load('src/nightly.ts');
const bus = new ScreenBus();
bus.emit = () => undefined;
const p = build(dataDir, bus), n = new Nightly(p), ms = [], cpu = [];
for (let i = 0; i < 6; i++) {
  const t = performance.now(), c = process.cpuUsage();
  await n.tick();
  const u = process.cpuUsage(c);
  ms.push(performance.now() - t);
  cpu.push((u.user + u.system) / 1000);
}
p.db.close();
console.log(JSON.stringify({ ms, cpu }));
process.exit(0);
