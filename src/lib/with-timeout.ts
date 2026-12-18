/**
 * Reject with a timeout error when `promise` does not settle within `ms`.
 *
 * Why this exists: every step of the file pipeline runs inside a serial
 * queue. A single request that never answers (a hung mail API, a Tesseract
 * worker that never returns) would otherwise block every file behind it —
 * for hours — with nothing in the log to show why.
 *
 * The underlying promise is NOT cancelled (there is no portable way to do
 * that); it keeps running in the background, but the caller stops waiting.
 */
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    // Don't hold the event loop open just for the deadline.
    (timer as unknown as { unref?: () => void }).unref?.();

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
