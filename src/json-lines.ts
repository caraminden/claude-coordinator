import type { Readable } from 'node:stream';

/** Far over the biggest real line (a tool's screenshot). */
const MAX_LINE = 64 << 20;

/**
 * Each JSON value a stream carries, one a line, as it arrives. Blank lines and lines that aren't JSON are skipped: a CLI
 * prints other things too. A CLI's shim runs this in a container, so it imports nothing of Citadel's.
 */
export function jsonLines<T>(stream: Readable, on: (m: T) => void, maxLine = MAX_LINE): void {
  // The unfinished line's pieces, joined only once it ends: searching a growing string again per chunk costs size²/chunk.
  let parts: string[] = [];
  let held = 0;
  let skip = false;
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    let from = 0;
    let nl;
    while ((nl = chunk.indexOf('\n', from)) >= 0) {
      const line = parts.join('') + chunk.slice(from, nl);
      parts = [];
      held = 0;
      from = nl + 1;
      if (skip) {
        skip = false;
        continue;
      }
      let m: T;
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      on(m);
    }
    if (from === chunk.length || skip) return;
    parts.push(chunk.slice(from));
    held += chunk.length - from;
    // A child that never ends its line would fill memory: the line is dropped, up to its newline.
    if (held <= maxLine) return;
    skip = true;
    parts = [];
  });
}
