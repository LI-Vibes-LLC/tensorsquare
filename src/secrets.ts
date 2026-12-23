// Keys to other services stay out of the database, and so out of every backup.
import fs from 'node:fs';
import path from 'node:path';

export class Secrets {
  private readonly file: string;
  constructor(dataDir: string) {
    const dir = path.join(dataDir, 'keys');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = path.join(dir, 'secrets.json');
  }
  private read(): Record<string, any> {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw e;
    }
  }
  get<T>(k: string): T | null {
    return (this.read()[k] as T) ?? null;
  }
  set(k: string, v: unknown): void {
    const all = this.read();
    if (v === null) delete all[k];
    else all[k] = v;
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
