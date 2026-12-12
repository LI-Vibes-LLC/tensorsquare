import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SERVER_VERSION } from '../src/version.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const versionOf = (p: string) => (JSON.parse(fs.readFileSync(path.join(root, p), 'utf8')) as { version: string }).version;

describe('version', () => {
  it('is one number: the server reports what the workspace, server and web packages declare', () => {
    expect([versionOf('package.json'), versionOf('apps/server/package.json'), versionOf('apps/web/package.json')]).toEqual([SERVER_VERSION, SERVER_VERSION, SERVER_VERSION]);
  });
});
