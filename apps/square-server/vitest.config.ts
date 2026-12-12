import { defineConfig } from 'vitest/config';

// The Square server's suite (TensorHall H8: the flaky tests). Under a full run on a busy machine, a test that makes many
// requests (thirty sends, an export and a restore, a hundred messages) can outlast vitest's 5-second default without
// anything being wrong; what each test proves is unchanged. Timing the tests depend on is the Square's injected clock
// and explicit waits on conditions, never this.
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
