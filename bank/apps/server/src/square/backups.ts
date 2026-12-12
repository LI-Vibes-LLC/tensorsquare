import fs from 'node:fs';
import path from 'node:path';

// TensorSquare fork (docs/fork-ledger.md): its own file, importing nothing of the Bank's, so backup.ts gains no import
// cycle through it (QC41 run: square/mode.ts would pull principals.ts and through it the admin modules).

/**
 * What an interrupted backup left (QC39-6: a stop, an out-of-memory kill or a reboot mid-backup): its staging directory
 * (backups/.stage-*) and its partial file (backups/nightly/*.tbbk.partial). Called with the cross-process backup lock
 * held (backup.ts runBackup), so none of them belongs to a backup still running. Completed backups are never touched.
 */
export function reclaimInterrupted(backupsDir: string): number {
  let n = 0;
  const rm = (p: string) => {
    try {
      fs.rmSync(p, { recursive: true, force: true });
      n++;
    } catch {
      // gone meanwhile, or not ours to remove: the next backup tries again
    }
  };
  for (const e of fs.existsSync(backupsDir) ? fs.readdirSync(backupsDir) : []) if (e.startsWith('.stage-')) rm(`${backupsDir}/${e}`);
  const nightly = `${backupsDir}/nightly`;
  for (const e of fs.existsSync(nightly) ? fs.readdirSync(nightly) : []) if (e.endsWith('.tbbk.partial')) rm(`${nightly}/${e}`);
  return n;
}

/** A finished backup's bytes flushed to disk before it is published (QC60-4: a power cut can't truncate a reported one). */
export function syncFile(file: string): void {
  const fd = fs.openSync(file, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Its directory flushed, so the new name survives a power cut before older backups are pruned (QC60-4). */
export function syncDirOf(file: string): void {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(path.dirname(file), 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
