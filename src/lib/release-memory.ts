/**
 * Ask V8 to collect the memory a finished file was holding.
 *
 * Why: OCR renders every PDF page into a native canvas — a raw RGBA bitmap
 * of ~32 MB at 288 DPI — that only becomes garbage once pdfjs lets go of it.
 * The native memory behind it is released when V8 collects the JS wrapper,
 * which can be a long time coming. The process then keeps a high RSS, and
 * PM2's `max_memory_restart` kills it in the middle of the next file — the
 * OCR turns into a restart loop.
 *
 * `global.gc()` only exists when node runs with `--expose-gc`. Without it
 * this is a no-op; nothing breaks, the memory is just reclaimed later by
 * the normal GC.
 */
export function releaseMemory(): void {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc !== 'function') return;
  try {
    // Two passes: the first collects the wrapper, the second collects what
    // the first one promoted to the old generation.
    gc();
    gc();
  } catch {
    /* releasing memory is best-effort */
  }
}
