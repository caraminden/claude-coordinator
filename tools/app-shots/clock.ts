// The one date every page of a nightly screenshot run sees (#2725), so an app that shows "today", relative times or a
// week grid only alerts on a real change. A Wednesday at noon Pacific, mid-month and outside daylight saving, so no day,
// week or month edge is near in Pacific time or UTC. In the past on purpose: the fake Citadel signs on the real clock, and a sign-in
// that expires in the pinned clock's past would be refused.
export const PINNED_AT = Date.parse('2026-01-14T12:00:00-08:00');

// Run in each page before its own scripts, and in a Node app's server before its own. The clock ticks on from
// PINNED_AT, so code that waits on elapsed time still finishes. Page workers, SQLite's 'now' and other runtimes stay real.
export const PIN_CLOCK = `(() => {
  const Real = Date, realNow = Real.now.bind(Real), skew = ${PINNED_AT} - realNow();
  const now = () => realNow() + skew;
  Real.now = now;
  globalThis.Date = new Proxy(Real, {
    construct: (T, args, New) => Reflect.construct(T, args.length ? args : [now()], New),
    apply: () => new Real(now()).toString(),
  });
  Real.prototype.constructor = globalThis.Date;
  // Intl's formatters, given no date, read the engine's clock rather than Date.now.
  const F = Intl.DateTimeFormat.prototype;
  const format = Object.getOwnPropertyDescriptor(F, 'format').get, parts = F.formatToParts;
  Object.defineProperty(F, 'format', { configurable: true, get() { const f = format.call(this); return (d) => f(d === undefined ? now() : d); } });
  F.formatToParts = function (d) { return parts.call(this, d === undefined ? now() : d); };
  const T = globalThis.Temporal;
  if (!T) return;
  const instant = () => T.Instant.fromEpochMilliseconds(now());
  const zoned = (zone = T.Now.timeZoneId()) => instant().toZonedDateTimeISO(zone);
  Object.assign(T.Now, {
    instant,
    zonedDateTimeISO: zoned,
    plainDateTimeISO: (zone) => zoned(zone).toPlainDateTime(),
    plainDateISO: (zone) => zoned(zone).toPlainDate(),
    plainTimeISO: (zone) => zoned(zone).toPlainTime(),
  });
})();`;
