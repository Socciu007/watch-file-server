import { describe, it, expect, vi, afterEach } from 'vitest';

import { releaseMemory } from '../../../src/lib/release-memory.js';

describe('releaseMemory', () => {
  afterEach(() => {
    delete (globalThis as { gc?: unknown }).gc;
  });

  it('calls the V8 collector when it is exposed', () => {
    const gc = vi.fn();
    (globalThis as { gc?: unknown }).gc = gc;

    releaseMemory();

    expect(gc).toHaveBeenCalled();
  });

  it('does nothing (and does not throw) when the collector is not exposed', () => {
    expect(() => releaseMemory()).not.toThrow();
  });

  it('survives a collector that throws', () => {
    (globalThis as { gc?: unknown }).gc = vi.fn(() => {
      throw new Error('gc exploded');
    });

    expect(() => releaseMemory()).not.toThrow();
  });
});
