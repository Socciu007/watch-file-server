import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

describe('ProcessedLedger', () => {
  let dir: string;
  let ledgerPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'ledger-'));
    ledgerPath = path.join(dir, 'ledger.json');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('remembers a processed file across instances (survives a restart)', async () => {
    const { ProcessedLedger } = await import(
      '../../../../src/services/watcher/processed-ledger.js'
    );

    const first = new ProcessedLedger(ledgerPath);
    await first.load();
    await first.mark('C:/d/file.pdf', 1_000, 500);

    const second = new ProcessedLedger(ledgerPath);
    await second.load();
    expect(second.matches('C:/d/file.pdf', 1_000, 500)).toBe(true);
  });

  it('treats a changed mtime as a new version of the file', async () => {
    const { ProcessedLedger } = await import(
      '../../../../src/services/watcher/processed-ledger.js'
    );

    const ledger = new ProcessedLedger(ledgerPath);
    await ledger.load();
    await ledger.mark('C:/d/file.pdf', 1_000, 500);

    expect(ledger.matches('C:/d/file.pdf', 2_000, 500)).toBe(false);
  });

  it('treats a changed size as a new version of the file', async () => {
    const { ProcessedLedger } = await import(
      '../../../../src/services/watcher/processed-ledger.js'
    );

    const ledger = new ProcessedLedger(ledgerPath);
    await ledger.load();
    await ledger.mark('C:/d/file.pdf', 1_000, 500);

    expect(ledger.matches('C:/d/file.pdf', 1_000, 900)).toBe(false);
  });

  it('returns false for a file it has never seen', async () => {
    const { ProcessedLedger } = await import(
      '../../../../src/services/watcher/processed-ledger.js'
    );

    const ledger = new ProcessedLedger(ledgerPath);
    await ledger.load();
    expect(ledger.matches('C:/d/unknown.pdf', 1_000, 500)).toBe(false);
  });

  it('seed() marks the given files as processed', async () => {
    const { ProcessedLedger } = await import(
      '../../../../src/services/watcher/processed-ledger.js'
    );

    const ledger = new ProcessedLedger(ledgerPath);
    await ledger.load();
    await ledger.seed([{ path: 'C:/d/old.pdf', mtimeMs: 10, size: 20 }]);

    expect(ledger.matches('C:/d/old.pdf', 10, 20)).toBe(true);
  });

  it('writes the ledger to disk as JSON', async () => {
    const { ProcessedLedger } = await import(
      '../../../../src/services/watcher/processed-ledger.js'
    );

    const ledger = new ProcessedLedger(ledgerPath);
    await ledger.load();
    await ledger.mark('C:/d/file.pdf', 1_000, 500);

    const raw = await readFile(ledgerPath, 'utf8');
    expect(JSON.parse(raw)).toMatchObject({
      files: { 'C:/d/file.pdf': { mtimeMs: 1_000, size: 500 } },
    });
  });

  it('starts empty when the ledger file does not exist yet', async () => {
    const { ProcessedLedger } = await import(
      '../../../../src/services/watcher/processed-ledger.js'
    );

    const ledger = new ProcessedLedger(ledgerPath);
    await ledger.load();
    expect(ledger.matches('C:/d/file.pdf', 1_000, 500)).toBe(false);
  });

  it('ignores a corrupted ledger file instead of crashing', async () => {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(ledgerPath, 'not json at all');

    const { ProcessedLedger } = await import(
      '../../../../src/services/watcher/processed-ledger.js'
    );
    const ledger = new ProcessedLedger(ledgerPath);
    await expect(ledger.load()).resolves.toBeUndefined();
    expect(ledger.matches('C:/d/file.pdf', 1_000, 500)).toBe(false);
  });

  it('does not overwrite a ledger it could not read with an empty one', async () => {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(ledgerPath, 'not json at all');

    const { ProcessedLedger } = await import(
      '../../../../src/services/watcher/processed-ledger.js'
    );
    const ledger = new ProcessedLedger(ledgerPath);
    await ledger.load();
    await ledger.save();

    // Clobbering it here would make the next start think every file in the
    // folder is unprocessed and reprocess months of history.
    expect(await readFile(ledgerPath, 'utf8')).toBe('not json at all');
  });

  it('keeps the ledger bounded, dropping the oldest entries first', async () => {
    const { ProcessedLedger } = await import(
      '../../../../src/services/watcher/processed-ledger.js'
    );

    const ledger = new ProcessedLedger(ledgerPath, { maxEntries: 5 });
    await ledger.load();
    for (let i = 0; i < 12; i++) {
      await ledger.mark(`C:/d/file-${i}.pdf`, i, i);
    }

    expect(ledger.size).toBe(5);
    // The most recent entries survive.
    expect(ledger.matches('C:/d/file-11.pdf', 11, 11)).toBe(true);
    expect(ledger.matches('C:/d/file-0.pdf', 0, 0)).toBe(false);
  });
});
