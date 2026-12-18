import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Ledger of files the watcher has already processed.
 *
 * Why: chokidar's `add` event is the only trigger the watcher had, and that
 * event can be missed (Windows notification-buffer overflow, machine sleep,
 * a file that lands while the process is restarting). A missed event meant
 * the file sat in the folder for hours until some unrelated event happened
 * to touch it again.
 *
 * The ledger records the exact version of each file we processed (mtime +
 * size). The reconcile sweep compares the folder against the ledger, so a
 * file that was never processed is picked up within one sweep interval —
 * while a file we already handled is left alone, and a file whose content
 * changed is processed again.
 */

/** One file's recorded state. */
export interface LedgerEntry {
  /** mtime of the file when we processed it. */
  mtimeMs: number;
  /** Size in bytes when we processed it. */
  size: number;
  /** When we processed it (epoch ms). */
  processedAt: number;
}

/** A file to seed into the ledger (used for the first-run bootstrap). */
export interface ProcessedFile {
  path: string;
  mtimeMs: number;
  size: number;
}

interface LedgerFile {
  version: number;
  files: Record<string, LedgerEntry>;
}

/**
 * Default location: `<project-root>/storage/processed/ledger.json`.
 *
 * Resolved from this module's own URL so it works the same whether the app
 * runs from `src/` (tsx/vitest) or `dist/` (compiled).
 */
export const DEFAULT_LEDGER_PATH = fileURLToPath(
  new URL('../../../storage/processed/ledger.json', import.meta.url),
);

export interface ProcessedLedgerOptions {
  /**
   * Maximum number of entries to keep. The oldest are dropped first, so the
   * ledger file cannot grow without bound. 0 = unlimited.
   */
  maxEntries?: number;
}

/** Default cap on the number of entries in the ledger. */
export const DEFAULT_MAX_LEDGER_ENTRIES = 5_000;

export class ProcessedLedger {
  private files: Record<string, LedgerEntry> = {};
  /** True when a ledger file was successfully read from disk. */
  private loaded = false;
  private readonly maxEntries: number;

  constructor(private readonly filePath: string, opts: ProcessedLedgerOptions = {}) {
    this.maxEntries = opts.maxEntries ?? DEFAULT_MAX_LEDGER_ENTRIES;
  }

  /**
   * Read the ledger from disk. A missing or corrupted file is not an error —
   * it just means "we have no history", and the caller decides what to do
   * (see `isFirstRun`).
   */
  async load(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as LedgerFile;
      if (parsed && typeof parsed === 'object' && parsed.files && typeof parsed.files === 'object') {
        this.files = parsed.files;
        this.loaded = true;
      }
    } catch {
      // Missing file (first run) or corrupted JSON — start from scratch.
      this.files = {};
      this.loaded = false;
    }
  }

  /**
   * True when there was no usable ledger on disk — i.e. this is the first
   * run of a fresh install and we cannot tell which files were already
   * handled.
   */
  get isFirstRun(): boolean {
    return !this.loaded;
  }

  /**
   * Has this exact version of the file already been processed?
   * A changed mtime or size means the file has new content → not processed.
   */
  matches(filePath: string, mtimeMs: number, size: number): boolean {
    const entry = this.files[filePath];
    return !!entry && entry.mtimeMs === mtimeMs && entry.size === size;
  }

  /** Record a file as processed and persist the ledger. */
  async mark(filePath: string, mtimeMs: number, size: number): Promise<void> {
    this.files[filePath] = { mtimeMs, size, processedAt: Date.now() };
    await this.save();
  }

  /** Record several files at once (first-run bootstrap) and persist. */
  async seed(files: ProcessedFile[]): Promise<void> {
    const processedAt = Date.now();
    for (const file of files) {
      this.files[file.path] = { mtimeMs: file.mtimeMs, size: file.size, processedAt };
    }
    this.loaded = true;
    await this.save();
  }

  /** Number of files currently recorded. */
  get size(): number {
    return Object.keys(this.files).length;
  }

  /** Drop the oldest entries so the ledger stays bounded. */
  private prune(): void {
    if (this.maxEntries <= 0) return;
    const entries = Object.entries(this.files);
    if (entries.length <= this.maxEntries) return;
    entries.sort((a, b) => a[1].processedAt - b[1].processedAt);
    for (const [key] of entries.slice(0, entries.length - this.maxEntries)) {
      delete this.files[key];
    }
  }

  /**
   * Write the ledger to disk atomically (temp file + rename) so a crash
   * mid-write cannot leave a half-written ledger behind.
   */
  async save(): Promise<void> {
    // If we never managed to read a ledger, writing now would replace a
    // ledger we could not parse with an empty one — and the next start would
    // then treat every file in the folder as unprocessed.
    if (!this.loaded && Object.keys(this.files).length === 0) return;

    this.prune();
    const payload: LedgerFile = { version: 1, files: this.files };
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    await writeFile(tmpPath, JSON.stringify(payload), 'utf8');
    await rename(tmpPath, this.filePath);
    this.loaded = true;
  }
}
