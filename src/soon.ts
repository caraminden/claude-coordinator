import { busySource } from './settled.ts';

/**
 * `fn` once, `ms` after the first of any number of calls (#2832). After a deploy every PC agent reconnects at once, and
 * each connect, report and check used to build the whole machines list and send it to every page, 0.6 to 1.1 s of the
 * server's thread at one go. The wait is counted from the first call, not the last, so a steady stream can't put it off.
 */
export function soon(name: string, ms: number, fn: () => void): () => void {
  let timer: NodeJS.Timeout | null = null;
  busySource(() => (timer ? [name] : []));
  return () => {
    timer ??= setTimeout(() => {
      timer = null; // first, so a call made by fn itself is told too
      try {
        fn();
      } catch (err) {
        console.error(`${name} failed:`, err);
      }
    }, ms).unref();
  };
}
