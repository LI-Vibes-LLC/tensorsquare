// The command line's way into the running app: a socket only this user can open, which makes pairing codes and backups.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { controlSocket, listBackups } from '../src/backup.ts';
import { startControl } from '../src/control.ts';
import { Db } from '../src/core/db.ts';
import { migrations } from '../src/main.ts';

const ask = (data: string, method: string, url: string) =>
  new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = http.request({ socketPath: controlSocket(data), method, path: url }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(b) }));
    });
    req.on('error', reject);
    req.end();
  });

test('stop reaches a copy that was started by hand in another window', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-stop-')), data = path.join(dir, 'data'), root = path.join(import.meta.dirname, '..');
  const env = { ...process.env, HOME: dir, TS_HOME: dir, TS_DATA: data, TS_PORT: '0', TS_BOT_PORT: '0' };
  const cli = (...a: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'bin', 'cli.ts'), ...a], { env, encoding: 'utf8', timeout: 30_000 });
  const app = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'src', 'main.ts')], { env, stdio: 'ignore' }), gone = new Promise<number | null>((r) => app.on('exit', r));
  try {
    for (let i = 0; i < 100 && cli('running').status !== 0; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(cli('running').status, 0);
    const s = cli('stop');
    assert.equal(s.status, 0, s.stderr);
    assert.equal(await gone, 0, 'it ended by itself, cleanly');
    assert.notEqual(cli('running').status, 0);
  } finally {
    app.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pair and backup over the control socket, which only this user can open', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-control-'));
  const data = path.join(dir, 'data');
  fs.mkdirSync(data, { mode: 0o700 });
  const db = new Db(path.join(data, 'square.db'), migrations);
  const server = await startControl(db, data);
  try {
    assert.equal(fs.statSync(path.dirname(controlSocket(data))).mode & 0o777, 0o700);
    assert.equal(fs.statSync(controlSocket(data)).mode & 0o777, 0o600);
    const p = await ask(data, 'POST', '/pair');
    assert.equal(p.status, 200);
    assert.match(p.body.code, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    assert.ok(p.body.expiresAt > Date.now());
    const b = await ask(data, 'POST', '/backup');
    assert.equal(b.status, 200);
    assert.equal(listBackups(data)[0]!.file, b.body.file);
    assert.equal((await ask(data, 'GET', '/nothing')).status, 404);
    // Who answers, so an upgrade can tell the new copy from an old one still running on this data folder.
    const st = (await ask(data, 'GET', '/status')).body;
    assert.equal(st.version, JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8')).version);
    assert.equal(st.data, fs.realpathSync(data));
    assert.equal(typeof st.port, 'number');
    await assert.rejects(startControl(db, data), /already running/);
  } finally {
    await new Promise((r) => server.close(r));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
