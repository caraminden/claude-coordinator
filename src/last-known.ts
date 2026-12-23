// A page's read on a busy box (#2892): it waits this long for the new answer, then shows the last one.
import { setTimeout as sleep } from 'node:timers/promises';

/** A read that takes 0.1 s on a quiet box takes seconds when its thread waits for a core. */
export const LAST_KNOWN_WAIT_MS = 300;

/** `read`'s answer, or `last`, when there is one, once the wait is over. The read ends behind; its caller keeps the answer for next time. */
export const orLast = <T>(read: Promise<T>, last: T | undefined): Promise<T> => (last === undefined ? read : Promise.race([read, sleep(LAST_KNOWN_WAIT_MS, last, { ref: false })]));
