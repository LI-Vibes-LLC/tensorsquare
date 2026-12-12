import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { startGrokFixture } from '../src/fixtures.js';

// QC-a1-verify-19: a fixture that can't take its port must fail to start. Otherwise a demo announces it is ready and
// sends the fixture's delivery credential to whatever process already listens there.
describe('Grok Fixture startup', () => {
  it('rejects when its port is already taken, and starts on a free one', async () => {
    const other = net.createServer();
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', () => r()));
    const taken = (other.address() as net.AddressInfo).port;
    try {
      await expect(startGrokFixture(taken, 'token')).rejects.toThrow(/EADDRINUSE/);
    } finally {
      other.close();
    }
    const s = await startGrokFixture(0, 'token');
    expect((s.address() as net.AddressInfo).port).toBeGreaterThan(0);
    s.close();
  });
});
