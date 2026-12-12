import { describe, expect, it } from 'vitest';
import { slug } from '../src/exporter.js';

describe('QC143', () => {
  it('export folder names never use names Windows reserves', () => {
    expect(slug('AUX')).toBe('aux-');
    expect(slug('Con')).toBe('con-');
    expect(slug('com1')).toBe('com1-');
    expect(slug('Console')).toBe('console');
  });
});