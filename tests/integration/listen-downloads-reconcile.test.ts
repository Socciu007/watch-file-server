import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { mockWatcher, mockChokidar, mockAxiosPost, mockMail, mockLogger, mockReleaseMemory } = vi.hoisted(() => {
  const listeners: Record<string, Array<(p: string) => void>> = {};

  const w = {
    _listeners: listeners,
    on(event: string, cb: (p: string) => void) {
      (listeners[event] ??= []).push(cb);
      return w;
    },
    emit(event: string, p: string) {
      for (const cb of listeners[event] ?? []) cb(p);
      return true;
    },
    removeAllListeners() {
      for (const k of Object.keys(listeners)) delete listeners[k];
    },
    close: vi.fn(async () => undefined),
  };

  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockReturnValue(logger);

  return {
    mockWatcher: w,
    mockChokidar: { watch: vi.fn(() => w) },
    mockAxiosPost: vi.fn(),
    mockMail: { send: vi.fn().mockResolvedValue(undefined) },
    mockLogger: logger,
    mockReleaseMemory: vi.fn(),
  };
});

vi.mock('chokidar', () => ({
  default: mockChokidar,
}));

vi.mock('axios', () => ({
  default: {
    post: mockAxiosPost,
    create: vi.fn(() => ({ post: vi.fn().mockResolvedValue({ status: 200, data: {} }) })),
  },
}));

vi.mock('form-data', () => ({
  default: class FormDataMock {
    // The real form-data consumes the stream; the mock closes it right away
    // so the file handle does not stay open (Windows refuses to delete an
    // open file, which breaks the temp-dir cleanup).
    append = vi.fn((_name: string, value: unknown) => {
      const stream = value as { destroy?: () => void; on?: (e: string, cb: () => void) => void } | undefined;
      // Swallow stream errors (e.g. the mocked path does not exist on disk)
      // so they do not surface as uncaught exceptions.
      stream?.on?.('error', () => {});
      stream?.destroy?.();
    });
    getHeaders = vi.fn().mockReturnValue({});
  },
}));

vi.mock('../../src/lib/logger.js', () => ({
  createLogger: vi.fn(() => mockLogger),
}));

vi.mock('../../src/lib/release-memory.js', () => ({
  releaseMemory: mockReleaseMemory,
}));

const OLD = new Date(Date.now() - 60_000);

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('waitFor timed out');
}

describe('watcher reconciliation (missed add event recovery)', () => {
  let dir: string;
  let ledgerDir: string;
  let ledgerPath: string;

  const makeOcr = () => ({
    processImage: vi.fn().mockResolvedValue('IMG'),
    processPdf: vi.fn().mockResolvedValue('PDF_TEXT'),
    processDocx: vi.fn().mockResolvedValue('DOCX'),
  });

  const start = (ocr: ReturnType<typeof makeOcr>, extra: Record<string, unknown> = {}) => {
    const { startDownloadsWatcher } = watcherModule;
    return startDownloadsWatcher({
      ocr,
      apiUpload: 'http://test/upload',
      mail: mockMail,
      watchDir: dir,
      ledgerPath,
      sweepIntervalMs: 20,
      settleMs: 0,
      itemTimeoutMs: 1_000,
      ...extra,
    });
  };

  let watcherModule: typeof import('../../src/services/watcher/listen-downloads.js');

  beforeEach(async () => {
    vi.clearAllMocks();
    mockWatcher.removeAllListeners();
    dir = await mkdtemp(path.join(tmpdir(), 'watch-reconcile-'));
    ledgerDir = await mkdtemp(path.join(tmpdir(), 'watch-ledger-'));
    ledgerPath = path.join(ledgerDir, 'ledger.json');
    mockAxiosPost.mockImplementation(async (url: string) => {
      if (String(url).includes('chatAll')) {
        return { data: { res1: { kwargs: { content: '{"blNo":"BL-1"}' } } } };
      }
      return { status: 200, data: { message: 'ok' } };
    });
    watcherModule = await import('../../src/services/watcher/listen-downloads.js');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(ledgerDir, { recursive: true, force: true });
  });

  it('processes a file that chokidar never reported (missed add event)', async () => {
    const file = path.join(dir, 'BL-missed.pdf');
    await writeFile(file, 'x');
    await utimes(file, OLD, OLD);

    const ocr = makeOcr();
    const watcher = start(ocr);

    await waitFor(() => ocr.processPdf.mock.calls.length > 0);
    expect(ocr.processPdf).toHaveBeenCalledWith(file);

    await watcher?.close();
  });

  it('does not process the same file twice on later sweeps', async () => {
    const file = path.join(dir, 'BL-once.pdf');
    await writeFile(file, 'x');
    await utimes(file, OLD, OLD);

    const ocr = makeOcr();
    const watcher = start(ocr);

    await waitFor(() => ocr.processPdf.mock.calls.length > 0);
    await new Promise((r) => setTimeout(r, 150));
    expect(ocr.processPdf).toHaveBeenCalledTimes(1);

    await watcher?.close();
  });

  it('processes a file again when its content changed (new mtime)', async () => {
    const file = path.join(dir, 'BL-changed.pdf');
    await writeFile(file, 'x');
    await utimes(file, OLD, OLD);

    const ocr = makeOcr();
    const watcher = start(ocr);

    await waitFor(() => ocr.processPdf.mock.calls.length === 1);

    await writeFile(file, 'changed content');
    await utimes(file, new Date(Date.now() + 1_000), new Date(Date.now() + 1_000));

    await waitFor(() => ocr.processPdf.mock.calls.length === 2);
    expect(ocr.processPdf).toHaveBeenCalledTimes(2);

    await watcher?.close();
  });

  it('leaves a file alone while it is still being written (settle window)', async () => {
    const file = path.join(dir, 'BL-writing.pdf');
    await writeFile(file, 'x'); // mtime = now, inside the settle window

    const ocr = makeOcr();
    const watcher = start(ocr, { settleMs: 60_000 });

    await new Promise((r) => setTimeout(r, 150));
    expect(ocr.processPdf).not.toHaveBeenCalled();

    await watcher?.close();
  });

  it('a stalled file does not block the files queued behind it', async () => {
    const stall = path.join(dir, 'BL-stall.pdf');
    const next = path.join(dir, 'BL-next.pdf');
    await writeFile(stall, 'x');
    await writeFile(next, 'x');
    await utimes(stall, OLD, OLD);
    await utimes(next, OLD, OLD);

    const ocr = makeOcr();
    ocr.processPdf.mockImplementation(async (p: string) => {
      if (p === stall) return new Promise<string>(() => {}); // never settles
      return 'PDF_TEXT';
    });

    const watcher = start(ocr, { itemTimeoutMs: 50 });

    await waitFor(() => ocr.processPdf.mock.calls.length >= 2);
    expect(ocr.processPdf).toHaveBeenCalledWith(next);

    await watcher?.close();
  });

  it('reports how long the file waited in the queue', async () => {
    const file = path.join(dir, 'BL-timing.pdf');
    await writeFile(file, 'x');
    await utimes(file, OLD, OLD);

    const ocr = makeOcr();
    const watcher = start(ocr);

    await waitFor(() => ocr.processPdf.mock.calls.length > 0);
    await waitFor(() =>
      mockLogger.info.mock.calls.some(
        (c) => c[0] && typeof c[0] === 'object' && 'queueWaitMs' in (c[0] as object),
      ),
    );

    const entry = mockLogger.info.mock.calls.find(
      (c) => c[0] && typeof c[0] === 'object' && 'queueWaitMs' in (c[0] as object),
    );
    const payload = entry?.[0] as Record<string, unknown>;
    expect(typeof payload.queueWaitMs).toBe('number');
    expect(payload.detectedAt).toBeDefined();
    expect(payload.source).toBe('sweep');

    await watcher?.close();
  });

  it('processes a file reported by a change event', async () => {
    const ocr = makeOcr();
    const watcher = start(ocr);

    mockWatcher.emit('change', 'C:/fake/changed.png');
    await new Promise((r) => setTimeout(r, 100));

    expect(ocr.processImage).toHaveBeenCalledWith('C:/fake/changed.png');

    await watcher?.close();
  });

  it('does not reprocess files that were processed before a restart', async () => {
    const file = path.join(dir, 'BL-persisted.pdf');
    await writeFile(file, 'x');
    await utimes(file, OLD, OLD);

    const first = makeOcr();
    const watcher = start(first);
    await waitFor(() => first.processPdf.mock.calls.length === 1);
    await watcher?.close();

    const second = makeOcr();
    const watcher2 = start(second);
    await new Promise((r) => setTimeout(r, 150));

    expect(second.processPdf).not.toHaveBeenCalled();

    await watcher2?.close();
  });

  it('processes a file that appeared while the watcher was down', async () => {
    const preExisting = path.join(dir, 'BL-old.pdf');
    await writeFile(preExisting, 'x');
    // Older than the seed grace → assumed to be old business on the first run.
    const ancient = new Date(Date.now() - 2 * 24 * 60 * 60_000);
    await utimes(preExisting, ancient, ancient);

    // First run creates the ledger and seeds the files that were already there.
    const first = makeOcr();
    const watcher = start(first);
    await new Promise((r) => setTimeout(r, 120));
    expect(first.processPdf).not.toHaveBeenCalled();
    await watcher?.close();

    // A file shows up while the watcher is down.
    const arrived = path.join(dir, 'BL-arrived-while-down.pdf');
    await writeFile(arrived, 'x');
    await utimes(arrived, OLD, OLD);

    const second = makeOcr();
    const watcher2 = start(second);
    await waitFor(() => second.processPdf.mock.calls.length > 0);
    expect(second.processPdf).toHaveBeenCalledWith(arrived);
    expect(second.processPdf).not.toHaveBeenCalledWith(preExisting);

    await watcher2?.close();
  });

  it('releases the memory used by the file once it is done', async () => {
    const file = path.join(dir, 'BL-memory.pdf');
    await writeFile(file, 'x');
    await utimes(file, OLD, OLD);

    const ocr = makeOcr();
    const watcher = start(ocr);

    await waitFor(() => ocr.processPdf.mock.calls.length > 0);
    await waitFor(() => mockReleaseMemory.mock.calls.length > 0);

    expect(mockReleaseMemory).toHaveBeenCalled();

    await watcher?.close();
  });

  it('logs files that are skipped because of their extension', async () => {
    const ocr = makeOcr();
    const watcher = start(ocr);

    mockWatcher.emit('add', 'C:/fake/notes.txt');
    await new Promise((r) => setTimeout(r, 50));

    expect(
      mockLogger.info.mock.calls.some(
        (c) => c[0] && typeof c[0] === 'object' && 'reason' in (c[0] as object),
      ),
    ).toBe(true);

    await watcher?.close();
  });
});
