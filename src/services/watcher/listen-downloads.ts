import path from 'node:path';
import { readdir, stat } from 'node:fs/promises';
import chokidar, { type FSWatcher } from 'chokidar';
import { createLogger } from '../../lib/logger.js';
import { withTimeout } from '../../lib/with-timeout.js';
import { releaseMemory } from '../../lib/release-memory.js';
import { isAllowedFile } from '../../lib/allowed-extensions.js';
import { detectKind, ocrByKind } from '../ocr/ocr-by-kind.js';
import { type OcrProcessor, TesseractOcrProcessor } from '../ocr/ocr-processor.js';
import { aiExtractFields } from '../ai/ai-extractor.js';
import { parsePdf } from '../firecrawl/firecrawl-service.js';
import { HttpMailService, type MailService } from '../mail/send-mail.js';
import fs from 'node:fs';
import axios from 'axios';
import FormData from 'form-data';
import { DEFAULT_LEDGER_PATH, ProcessedLedger, type ProcessedFile } from './processed-ledger.js';

const logger = createLogger('info').child({ component: 'listen-downloads' });
const WATCH_DIR = process.env.WATCH_DIR || '';
const AI_PROMPT = '. Lấy thông tin số S\\0 (nếu có) và thông tin số B\\L No（bill of lading no）(đã loại bỏ khoảng trắng) trong văn bản và trả về dạng {blNo: string, SO: string}.';
const API_URL = process.env.API_URL || '';
const MAIL_API_URL = process.env.MAIL_API_URL || 'https://vn2.dadaex.cn/api/moneyapi/mail';
const MAIL_TO = process.env.MAIL_TO || '904288354@qq.com';
const FIRECRAWL_API_KEY = process.env.FIRECRAWL_API_KEY || '';

/** How often the watcher reconciles the watch dir against the ledger (ms). 0 disables it. */
export const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
/** A file must be unmodified for this long before the sweep picks it up (ms). */
export const DEFAULT_SETTLE_MS = 5_000;
/** Hard limit for processing one file, end to end (ms). */
export const DEFAULT_ITEM_TIMEOUT_MS = 15 * 60_000;
/**
 * On the very first run there is no ledger, so we cannot tell which of the
 * files already sitting in the folder were handled before. Files older than
 * this are assumed to be old business (skip them); newer ones are left to
 * the sweep.
 */
export const DEFAULT_SEED_GRACE_MS = 6 * 60 * 60_000;
/** Warn when a file waited longer than this before processing started (ms). */
const QUEUE_WAIT_WARN_MS = 30_000;

/** Where a file came from — an fs event, or the periodic reconcile sweep. */
type FileSource = 'event' | 'sweep';

// Upload response schema — kept loose so we can display the full object
// (with all its server-defined fields) in the console without `any`.
export interface UploadResponse {
  id?: string;
  message?: string;
  status?: string | number;
  [key: string]: unknown;
}

// Upload the file to another server
export const uploadToEb = async (
  apiUpload: string,
  filePath: string,
  blNo: string,
): Promise<{ status: number; body: UploadResponse }> => {
  const form = new FormData();
  form.append('file', fs.createReadStream(filePath));
  form.append('blNo', blNo || '');

  const resp = await axios.post(apiUpload, form, {
    headers: form.getHeaders(),
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
    timeout: 60_000,
  });
  return { status: resp.status, body: resp.data as UploadResponse };
};

export interface StartDownloadsOptions {
  ocr?: OcrProcessor; // Override the OCR processor (e.g. wire in a tesseract.js impl in production).
  apiUpload?: string; // Override the API UPLOAD FILE to another server
  watchDir?: string; // Override the watch directory
  /** Provide a custom MailService. If not provided, a default HttpMailService is auto-constructed using `mailApiUrl`. */
  mail?: MailService;
  mailTo?: string; // Optional override for mail recipient.
  /**
   * Override the Firecrawl fast-path parser. Pass a function to enable for
   * PDFs, or `null` to force-disable even when FIRECRAWL_API_KEY is set.
   * Default: enabled iff FIRECRAWL_API_KEY is set in env.
   */
  firecrawl?: typeof parsePdf | null;
  /** Where the processed-file ledger is stored (JSON). */
  ledgerPath?: string;
  /**
   * How often to reconcile the watch dir against the ledger (ms).
   * This is the safety net for files whose `add` event was missed —
   * without it a missed file waits for an unrelated event to touch it.
   * Set to 0 to disable.
   */
  sweepIntervalMs?: number;
  /** A file must be unmodified for this long before the sweep picks it up (ms). */
  settleMs?: number;
  /** Hard limit for processing one file, end to end (ms). */
  itemTimeoutMs?: number;
  /** On the first run, files older than this are assumed to be already handled (ms). */
  seedGraceMs?: number;
}

export function startDownloadsWatcher(
  opts: StartDownloadsOptions = {},
): FSWatcher | undefined {
  const ocr: OcrProcessor = opts.ocr ?? new TesseractOcrProcessor();
  const apiUpload = opts.apiUpload ?? API_URL;
  const watchDir = opts.watchDir ?? WATCH_DIR;
  const mailTo = opts.mailTo ?? MAIL_TO;
  const mail: MailService = opts.mail ?? new HttpMailService({ apiUrl: MAIL_API_URL });
  const firecrawlForPdf = opts.firecrawl === null
    ? null : opts.firecrawl ?? (FIRECRAWL_API_KEY ? parsePdf : null);

  const ledgerPath = opts.ledgerPath ?? DEFAULT_LEDGER_PATH;
  const sweepIntervalMs = opts.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
  const settleMs = opts.settleMs ?? DEFAULT_SETTLE_MS;
  const itemTimeoutMs = opts.itemTimeoutMs ?? DEFAULT_ITEM_TIMEOUT_MS;
  const seedGraceMs = opts.seedGraceMs ?? DEFAULT_SEED_GRACE_MS;

  if (!watchDir) return;

  logger.info({ watchDir, apiUpload }, 'Listen file watching:');

  const ledger = new ProcessedLedger(ledgerPath);

  /**
   * Serial queue: each enqueued file waits for the previous to settle before
   * running. Errors do not break the chain (they are caught and logged).
   *
   * `inFlight` keeps a path from being queued twice — an `add`/`change`
   * event and the reconcile sweep can both notice the same file.
   */
  let queue: Promise<void> = Promise.resolve();
  const inFlight = new Set<string>();

  const statVersion = async (
    filePath: string,
  ): Promise<{ mtimeMs: number; size: number } | null> => {
    try {
      const st = await stat(filePath);
      return { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      return null;
    }
  };

  const markProcessed = async (
    filePath: string,
    version: { mtimeMs: number; size: number },
  ): Promise<void> => {
    try {
      await ledger.mark(filePath, version.mtimeMs, version.size);
    } catch (err: unknown) {
      logger.warn({ file: filePath, err }, 'Could not update the processed-file ledger:');
    }
  };

  /** The actual per-file pipeline: OCR → AI → upload → notify. */
  const runPipeline = async (
    filePath: string,
    source: FileSource,
    detectedAt: number,
    t0: number,
    queueWaitMs: number,
  ): Promise<void> => {
    const kind = detectKind(filePath);
    const baseName = path.basename(filePath);

    let ocrText = '';
    try {
      // Fast-path: Firecrawl parses text-layer PDFs in one HTTP call;
      // only scanned PDFs fall through to Tesseract inside ocrByKind.
      ocrText = await ocrByKind(filePath, kind, ocr, { firecrawl: firecrawlForPdf });
    } catch (ocrErr: unknown) {
      const msg = ocrErr instanceof Error ? ocrErr.message : String(ocrErr);
      logger.error({ file: filePath, message: msg }, 'OCR failed:');
      await mail.send({
        subject: `[FILE] ${baseName}`,
        text: `OCR failed for ${filePath}: ${msg}`,
        to: mailTo,
      });
      return;
    }

    let aiResult: Record<string, unknown> | null = null;
    try {
      aiResult = await aiExtractFields(ocrText + AI_PROMPT);
      console.log(`aiResult: ${JSON.stringify(aiResult)}`);
    } catch (aiErr: unknown) {
      const msg = aiErr instanceof Error ? aiErr.message : String(aiErr);
      logger.error({ file: filePath, message: msg }, 'AI extract failed:');
      await mail.send({
        subject: `[FILE] ${baseName}`,
        text: `AI extract failed for ${filePath}: ${msg}\n\nOCR preview:\n${ocrText}`,
        to: mailTo,
      });
      return;
    }

    let upload: { status: number; body: UploadResponse } | null = null;
    let uploadError: string | null = null;
    const blNo = (typeof aiResult.SO === 'string' && aiResult.SO.slice(0, 2) === 'SX') ? aiResult.SO : (aiResult?.blNo as string) || '';
    if (blNo) {
      try {
        upload = await uploadToEb(apiUpload, filePath, blNo);
      } catch (upErr: unknown) {
        uploadError = upErr instanceof Error ? upErr.message : String(upErr);
        logger.error({ file: filePath, blNo, message: uploadError }, 'Upload failed:');
        await mail.send({
          subject: `[FILE] ${baseName}`,
          text: `Upload failed for ${filePath} (blNo=${blNo}): ${uploadError}`,
          to: mailTo,
        });
      }
    }

    if (blNo && upload && !uploadError) {
      await mail.send({
        subject: `[FILE] ${baseName}`,
        text: `Upload file ${baseName} with (blNo=${blNo}): ${upload?.body?.message}`,
        to: mailTo,
      });
    }

    logger.info(
      {
        file: baseName,
        fullPath: filePath,
        kind,
        ocrLength: ocrText.length,
        ai: aiResult,
        upload: upload ? upload.body.message : null,
        uploadError,
        detectedAt: new Date(detectedAt).toISOString(),
        queueWaitMs,
        durationMs: Date.now() - t0,
        source,
      },
      'Listen file action:',
    );
  };

  /**
   * Process one file. Wrapped in a hard timeout so a single file that never
   * finishes cannot stall the whole queue — the next file starts right away.
   */
  const processFile = async (
    filePath: string,
    source: FileSource,
    detectedAt: number,
  ): Promise<void> => {
    const t0 = Date.now();
    const queueWaitMs = t0 - detectedAt;
    const baseName = path.basename(filePath);

    if (queueWaitMs > QUEUE_WAIT_WARN_MS) {
      logger.warn({ file: baseName, queueWaitMs, source }, 'File waited in queue:');
    }

    // Remember which version of the file we are about to read, so the ledger
    // can tell us later whether the file changed while we worked on it.
    const version = await statVersion(filePath);

    try {
      await withTimeout(
        runPipeline(filePath, source, detectedAt, t0, queueWaitMs),
        itemTimeoutMs,
        `Processing ${baseName}`,
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ file: filePath, message: msg }, 'Processing failed:');
      await mail.send({
        subject: `[FILE] ${baseName}`,
        text: `Processing failed for ${filePath}: ${msg}`,
        to: mailTo,
      });
    } finally {
      // Mark the file as handled either way — otherwise the sweep would keep
      // picking it up and retrying a file that cannot succeed.
      if (version) await markProcessed(filePath, version);
      // Hand the memory the file used back to the OS. OCR holds a native
      // canvas of tens of MB per page; without this the RSS stays at the
      // high-water mark and PM2's max_memory_restart kills the process
      // during the next file.
      releaseMemory();
      logger.info(
        { file: baseName, rssMb: Math.round(process.memoryUsage().rss / 1_048_576) },
        'Memory released:',
      );
    }
  };

  const enqueue = (filePath: string, source: FileSource, detectedAt: number): void => {
    if (inFlight.has(filePath)) return;
    inFlight.add(filePath);
    queue = queue
      .then(() => processFile(filePath, source, detectedAt))
      .catch(() => {})
      .finally(() => {
        inFlight.delete(filePath);
      });
  };

  /**
   * Load the ledger. On the very first run there is nothing to compare
   * against, so old files are recorded as already handled (we must not
   * reprocess months of history) while recent ones are left for the sweep.
   */
  const bootstrap = async (): Promise<void> => {
    await ledger.load();
    if (!ledger.isFirstRun) return;

    const seeded: ProcessedFile[] = [];
    try {
      const entries = await readdir(watchDir, { withFileTypes: true });
      const now = Date.now();
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!isAllowedFile(entry.name)) continue;
        const full = path.join(watchDir, entry.name);
        let st;
        try {
          st = await stat(full);
        } catch {
          continue;
        }
        if (now - st.mtimeMs < seedGraceMs) continue; // recent → let the sweep handle it
        seeded.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
      }
    } catch (err: unknown) {
      logger.warn({ watchDir, err }, 'Could not list the watch dir for ledger seeding:');
    }

    try {
      await ledger.seed(seeded);
      logger.info({ count: seeded.length }, 'Seeded processed-file ledger (first run):');
    } catch (err: unknown) {
      logger.warn({ err }, 'Could not seed the processed-file ledger:');
    }
  };

  const ready = bootstrap().catch((err: unknown) => {
    logger.warn({ err }, 'Ledger bootstrap failed:');
  });

  /**
   * Reconcile the watch dir against the ledger: anything allowed that we have
   * not processed yet gets queued. This is what rescues a file whose `add`
   * event was missed — it no longer has to wait for an unrelated event to
   * touch it.
   */
  const sweep = async (): Promise<void> => {
    await ready;
    let entries;
    try {
      entries = await readdir(watchDir, { withFileTypes: true });
    } catch (err: unknown) {
      logger.warn({ watchDir, err }, 'Reconcile sweep could not read the watch dir:');
      return;
    }

    const now = Date.now();
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!isAllowedFile(entry.name)) continue;
      const full = path.join(watchDir, entry.name);
      let st;
      try {
        st = await stat(full);
      } catch {
        continue;
      }
      if (now - st.mtimeMs < settleMs) continue; // still being written
      if (ledger.matches(full, st.mtimeMs, st.size)) continue; // already handled
      enqueue(full, 'sweep', now);
    }
  };

  const watcher = chokidar.watch(watchDir, {
    ignored: /(^|[\\/])\../, // ignore dotfiles
    persistent: true,
    ignoreInitial: true,
    depth: 0,
    awaitWriteFinish: { stabilityThreshold: 2000, pollInterval: 100 },
  });

  const onFileEvent = (event: 'add' | 'change') => (filePath: string): void => {
    const detectedAt = Date.now();
    if (!isAllowedFile(filePath)) {
      logger.info(
        { file: path.basename(filePath), event, reason: 'extension-not-allowed' },
        'Skipped file:',
      );
      return;
    }
    void ready.then(async () => {
      const version = await statVersion(filePath);
      if (version && ledger.matches(filePath, version.mtimeMs, version.size)) {
        logger.debug({ file: path.basename(filePath) }, 'Already processed, skipping:');
        return;
      }
      enqueue(filePath, 'event', detectedAt);
    });
  };

  watcher.on('add', onFileEvent('add'));
  watcher.on('change', onFileEvent('change'));

  watcher.on('error', (err: unknown) => {
    logger.error({ err }, 'Listen file watcher error:');
  });

  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  if (sweepIntervalMs > 0) {
    void sweep();
    sweepTimer = setInterval(() => {
      void sweep();
    }, sweepIntervalMs);
    sweepTimer.unref?.();
  }

  // Stop the sweep and flush the ledger when the watcher shuts down.
  const originalClose = watcher.close.bind(watcher);
  watcher.close = async (): Promise<void> => {
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = undefined;
    }
    try {
      // Wait for the ledger to be loaded — saving before that would replace
      // a ledger we have not read yet with an empty one.
      await ready;
      await ledger.save();
    } catch {
      /* ignore — the ledger is a cache, not the source of truth */
    }
    await originalClose();
  };

  return watcher;
}
