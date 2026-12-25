# watch-file-server

Listens to a downloads directory for new files (PDF/image/docx), runs OCR + AI field extraction, and uploads each file to an external EB server using the extracted B/L number.

## Quick start

```bash
# 1. Install dependencies
npm install

# 2. Configure (or edit env vars inline)
cp .env.example .env
# Edit .env to set WATCH_DIR and API_URL

# 3. Run dev server
npm run dev
```

The service watches `WATCH_DIR` (default `C:/Users/Administrator/Downloads`) for any new files matching the allowed extensions (`.png .jpg .jpeg .bmp .tif .tiff .webp .pdf .docx`).

## Architecture

```
DOWNLOADS DIR (chokidar, awaitWriteFinish 2s)
    │ add / change event
    ▼
isAllowedFile (extension filter)
    │
    ▼
queue (serial Promise chain, per-item timeout)
    │
    ▼
detectKind → ocrByKind → [processImage | processPdf | processDocx]
    │
    ▼
aiExtract (with blNo prompt)
    │
    ▼
extractBlNo
    │
    ▼
uploadToEb (POST multipart/form-data to API_URL)
    │
    ▼
log action (file, kind, detectedAt, queueWaitMs, duration)
    │
    ▼
processed-file ledger (storage/processed/ledger.json)

DOWNLOADS DIR ── every 60s ──▶ reconcile sweep
    (readdir → stat → compare with ledger → enqueue anything we missed)
```

## File flow per event

1. **chokidar `add` / `change` event** fires when a file lands in (or is rewritten in) `WATCH_DIR`
2. **`awaitWriteFinish`** (2s stability threshold) prevents processing half-written files
3. **`isAllowedFile`** filters by extension (`.png .jpg .jpeg .bmp .tif .tiff .webp .pdf .docx`) — skipped files are logged with a reason, never dropped silently
4. **Serial queue** (one Promise chain) ensures files are processed one at a time; each item is wrapped in a hard timeout so one stuck file cannot block the rest
5. **`detectKind`** classifies the file as `image | pdf | docx`
6. **`ocrByKind`** dispatches to the right `OcrProcessor` method
7. **`aiExtract`** calls `aiExtractFields(ocrText + prompt)` where the prompt asks the AI for `{ blNo: string }`
8. **`extractBlNo`** safely extracts the blNo string from the AI's JSON response
9. **`uploadToEb`** POSTs the file + blNo as `multipart/form-data` to `API_URL`
10. **Action log** captures everything (file, kind, ocr length, ai result, upload status, `detectedAt`, `queueWaitMs`, duration)
11. **Ledger** records the processed version (path + mtime + size) so the reconcile sweep knows what is still outstanding

## Scripts

| Command | Purpose |
|---------|---------|
| `npm run dev` | Start the watcher (auto-starts on `npm run dev`) |
| `npm test` | Run all unit + integration tests |
| `npm run test:watch` | Vitest watch mode |
| `npm run test:integration` | Integration tests only |
| `npm run typecheck` | TypeScript check |
| `npm run lint` | ESLint |
| `npm run build` | Compile to `dist/` |
| `npm start` | Run compiled `dist/index.js` |

## Configuration (env vars)

| Variable | Default | Purpose |
|----------|---------|---------|
| `WATCH_DIR` | `C:/Users/Administrator/Downloads` | Directory to watch |
| `API_URL` | `http://localhost:3001/vn/file` | Upload endpoint |
| `LOG_LEVEL` | `info` | Pino log level (`trace\|debug\|info\|warn\|error\|fatal`) |

The `OcrProcessor` and `AiExtractor` interfaces are pluggable — the default `DefaultOcrProcessor` and `DefaultAiExtractor` throw "not implemented". In production, wire in real implementations (e.g. tesseract.js for OCR, a real LLM HTTP client for AI) by passing them to `startDownloadsWatcher({ ocr, ai })`.

## Testing

```bash
npm test                # All tests (unit + integration)
npm run test:integration # Integration only
```

Tests use mocks for chokidar, axios, form-data — no real network I/O or file system polling.

## Operational notes

- **chokidar `awaitWriteFinish`** with 2s stability threshold prevents reading files that are still being written
- **Serial queue** means files are processed one at a time. Concurrent processing would require redesigning the queue.
- **Every network step has a timeout** — mail 15s, Firecrawl 60s, OCR 5 min, AI/upload 60s, plus a 15-minute hard limit per file. Without these a single hung request would stall every file behind it.
- **Upload errors are logged but don't break the queue** — the next file is still processed.

### Missed file events (reconcile sweep)

A chokidar `add` event can be missed — Windows' directory-notification buffer can overflow, the machine can sleep, or the file can land while the process is restarting. Because the watcher only reacted to `add`, a missed file sat in the folder for hours until some unrelated event happened to touch it again.

The watcher now reconciles the folder against a **processed-file ledger** (`storage/processed/ledger.json`, JSON: path → mtime + size):

- every **60s** the watcher lists `WATCH_DIR`, stats each allowed file and enqueues anything the ledger does not know about
- a file whose content changed (new mtime/size) is processed again
- on the **first run** there is no ledger, so files older than 6 hours are recorded as already handled (no reprocessing of months of history) and everything newer is left to the sweep
- the ledger also covers files that arrived while the watcher was down

Tunables (all optional, `StartDownloadsOptions`):

| Option | Default | Purpose |
|--------|---------|---------|
| `sweepIntervalMs` | `60000` | Reconcile interval; `0` disables the sweep |
| `settleMs` | `5000` | A file must be unmodified this long before the sweep picks it up |
| `itemTimeoutMs` | `900000` | Hard limit for processing one file, end to end |
| `seedGraceMs` | `21600000` | On the first run, files older than this are assumed already handled |
| `ledgerPath` | `storage/processed/ledger.json` | Where the ledger is stored |

### Reading the logs

Each processed file logs `detectedAt` (when the watcher noticed it), `queueWaitMs` (how long it waited in the queue) and `durationMs` (how long the work took). A large `queueWaitMs` means the queue was blocked by an earlier file; a large `detectedAt → now` gap means the file was not noticed until the reconcile sweep found it.

### Memory

OCR is the memory-hungry part of the pipeline. Rendering a PDF page at 288 DPI produces a native canvas of ~32 MB, and Tesseract needs a few hundred MB on top of it while it reads the image. Measured on real B/L PDFs:

| | peak RSS per file | RSS after the file | time |
|---|---|---|---|
| render scale 6 | ~620 MB | 613 MB (kept) | ~13 s |
| render scale 4 (current) | ~440 MB | ~77 MB | ~10 s |

Two things keep that in check:

- **the render scale stays at 4** (288 DPI). Scale 6 reads the B/L No identically but costs ~30% more peak memory and ~25% more time — and the peak is what kills the process (see below).
- **the memory is released after every file** (`src/lib/release-memory.ts`): the native canvas only becomes collectable once pdfjs drops it, so the watcher calls `global.gc()` once the file is done. That needs `--expose-gc`, which is already set in `ecosystem.config.cjs` (`node_args`), in `scripts/start-watch-service.bat` and in `npm start`.

The `Memory released:` log line prints the RSS after each file — it should stay flat. If it climbs, something is retaining memory.

**PM2's `max_memory_restart` must stay above the peak.** It was `512M` while a single OCR peaked at ~620 MB, so PM2 killed the app in the middle of every OCR and the file was retried from scratch on the next start — a restart loop that looked like "the program keeps restarting". It is now `1G`, comfortably above the ~440 MB peak.


## Windows path note

**If running on Windows**, use uppercase drive letter in your shell:

```bash
cd /E/projectVN/watch-file-server   # NOT cd /e/projectVN/watch-file-server
```

Lowercase cwd (`/e/...`) causes a vitest internal module-loading bug where vite and Node.js resolve module URLs to different cases (`E:/...` vs `e:/...`), causing module instances to mismatch. This is a known Windows-specific vite issue. Using uppercase `/E/...` works around it.