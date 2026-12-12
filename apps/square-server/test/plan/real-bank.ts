import fs from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { freePort } from '../helpers.js';

// The real TensorBank fork, in-process in Square mode (as assistants.test.ts and B3's filing tests run it), for every
// plan behaviour that depends on what the Bank hands out (round b2-rc's class rule): the fake Bank only modelled it.

const BANK_SRC = path.resolve(import.meta.dirname, '../../../../bank/apps/server/src');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const bankModule = (file: string): Promise<any> => import(path.join(BANK_SRC, file));

export interface RealBank {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any;
  adminUrl: string;
  mcpUrl: string;
  close: () => Promise<void>;
}

export async function startRealBank(key: Buffer): Promise<RealBank> {
  const { loadConfig: bankConfig } = await bankModule('config.ts');
  const { openDb: bankDb } = await bankModule('db/db.ts');
  const { createAdminApp } = await bankModule('admin/app.ts');
  const { createPublicApp } = await bankModule('app.ts');
  const { OAuthService } = await bankModule('auth/oauth.ts');
  const mode = await bankModule('square/mode.ts');
  mode.setSquareMode(key);
  const [pub, admin] = [await freePort(), await freePort()];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-bank-plan-'));
  const config = bankConfig({ TB_PUBLIC_URL: `http://127.0.0.1:${pub}`, TB_PUBLIC_PORT: String(pub), TB_ADMIN_PORT: String(admin), TB_DATA_DIR: dir, TB_VECTORS: 'off', TB_PLAYBOOKS_DIR: path.resolve(BANK_SRC, '../../../playbooks') });
  config.dbFile = ':memory:';
  const db = bankDb(config.dbFile);
  const deps = { config, db, oauth: new OAuthService(db, config) };
  const servers: Server[] = [createAdminApp(deps).listen(admin, '127.0.0.1'), createPublicApp(deps).listen(pub, '127.0.0.1')];
  await Promise.all(servers.map((s) => new Promise((r) => s.once('listening', r))));
  return {
    db,
    adminUrl: `http://127.0.0.1:${admin}/`,
    mcpUrl: `http://127.0.0.1:${pub}/mcp`,
    close: async () => {
      await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A record in the real Bank: the owner's own, or one an app saved (confirmed by its source rule or not). */
export async function bankRecord(bank: RealBank, o: { origin: 'owner' | 'agent'; confirmed?: boolean; title?: string }): Promise<string> {
  const { insertRecord } = await bankModule('records.ts');
  return insertRecord(bank.db, {
    kind: 'source',
    type: 'note',
    title: o.title ?? `A note ${Math.random().toString(36).slice(2, 8)}`,
    source: o.origin === 'owner' ? 'manual' : 'some-app',
    bodyMd: 'Lantern raised its pricing on Tuesday, and the team agreed to review the plan next week.',
    originKind: o.origin,
    actor: o.origin === 'owner' ? 'owner' : 'system',
    ...(o.confirmed ? { reviewState: 'confirmed' } : {}),
  }) as string;
}

/** A work item in the real Bank, made as its own code makes them. */
export async function bankWork(bank: RealBank, task: string, records: string[], params: Record<string, unknown> | null = null): Promise<string> {
  const { createWorkItem } = await bankModule('work.ts');
  return createWorkItem(bank.db, task, records, false, params) as string;
}
