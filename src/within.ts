// A time limit on a step that others queue behind (#3085): the wait fails by its limit, so the next one runs.
// The step itself isn't stopped: give the work inside its own limit too (a command's timeout, a request's signal).

/** `work`, or a rejection naming `what` once it has run `ms`. */
export function within<T>(ms: number, what: string, work: PromiseLike<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`${what} ran past ${ms / 1000} s`)), ms).unref()));
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
