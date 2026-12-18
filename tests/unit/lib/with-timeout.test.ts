import { describe, it, expect } from 'vitest';

import { withTimeout } from '../../../src/lib/with-timeout.js';

describe('withTimeout', () => {
  it('resolves with the value when the promise settles in time', async () => {
    await expect(withTimeout(Promise.resolve('ok'), 1_000, 'OCR')).resolves.toBe('ok');
  });

  it('rejects with a timeout error when the promise never settles', async () => {
    const never = new Promise<string>(() => {});
    await expect(withTimeout(never, 20, 'OCR')).rejects.toThrow(/OCR.*timed out/i);
  });

  it('rejects with the original error when the promise rejects first', async () => {
    await expect(
      withTimeout(Promise.reject(new Error('boom')), 1_000, 'OCR'),
    ).rejects.toThrow('boom');
  });

  it('does not reject when the promise settles just before the deadline', async () => {
    await expect(
      withTimeout(new Promise((r) => setTimeout(() => r('late'), 5)), 200, 'OCR'),
    ).resolves.toBe('late');
  });
});
