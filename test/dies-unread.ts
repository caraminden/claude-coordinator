// A child process that dies just before its parent writes to it, so the write meets a closed pipe (EPIPE) every time:
// in real life the child exits early while the parent is busy, which no input size or fake makes certain.
import { ChildProcess } from 'node:child_process';
import type { Writable } from 'node:stream';

/** From here on, a child with `arg` among its arguments is killed at its `nth` stdin write. Returns the undo, which says how many died. */
export function diesUnread(arg: string, nth = 1): () => number {
  const proto = ChildProcess.prototype as ChildProcess & { spawn(o: { args?: string[] }): number };
  const real = proto.spawn;
  let died = 0;
  proto.spawn = function (this: ChildProcess, o) {
    const r = real.call(this, o);
    const stdin: Writable | null = this.stdin;
    if (stdin && this.pid && o.args?.some((a) => a.endsWith(arg))) {
      const write = stdin._write;
      let writes = 0;
      stdin._write = (...a) => {
        if (++writes < nth) return write.apply(stdin, a);
        stdin._write = write;
        died++;
        process.kill(this.pid!, 'SIGKILL'); // from outside: this.kill() would mark it stopped by its parent
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); // its end of the pipe closes; no event runs meanwhile
        write.apply(stdin, a);
      };
    }
    return r;
  };
  return () => ((proto.spawn = real), died);
}

/** NODE_OPTIONS that do the same in a node program a test starts. */
export const diesUnreadIn = (arg: string, nth = 1) => `--import=data:text/javascript,${encodeURIComponent(`import { diesUnread } from ${JSON.stringify(import.meta.url)}; diesUnread(${JSON.stringify(arg)}, ${nth});`)}`;
