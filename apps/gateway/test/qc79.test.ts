import { describe, expect, it } from 'vitest';
import { longUpload } from '../src/gateway.js';

// QC79-5: every spelling of a long import that the Square and the Bank route the same gets the long deadline here too.

describe('QC79-5', () => {
  it('a long import, however it is spelled', () => {
    for (const p of ['/bank/api/uploads/package', '/bank/api/uploads/package/', '/BANK/api/Uploads/ChatGPT-Export', '/bank/api//uploads/chatgpt-export//', '/bank/api/uploads/%70ackage']) {
      expect(longUpload(p), p).toBe(true);
    }
    for (const p of ['/bank/api/uploads/file', '/bank/api/uploads/package/x', '/api/v1/uploads/package', '/bank/api/uploads/%E0%A4%A']) {
      expect(longUpload(p), p).toBe(false);
    }
  });
});
