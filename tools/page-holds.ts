// How long does opening a page freeze the tab, and what held it? (#3221)
//
//   citadel-dev-copy start --data empty && citadel-dev-copy seed year     (tools/dev-seeds-year.ts: the data to run it on)
//   node tools/page-holds.ts '#/p/1' ['#/...' ...]   (the routes `seed year` prints; #/p/1 is the big scheme)
//      [--throttle 4] [--rounds 3] [--width 1440] [--url <url> --cookie <name=value> | --anon]
//
// Each round loads the route afresh in the worktree's dev copy and waits until the page is quiet (no long task or
// fetch for 2 s). A "hold" is a long task: over 50 ms of main thread with nothing else able to run, read from Chrome's
// trace: a longtask observer loses one that starts as the new page does, before Chrome watches it (#3229). It prints, per
// page, the median round's longest hold and total held, the functions that held it (Chrome's CPU sampler, so work
// after an await is named too, which long animation frames can't do), and the box's load. It says UNRELIABLE when
// the box was busy or the rounds disagree: rerun then. --throttle slows the CPU (4 is a mid phone). Not a CI gate.
// Uses tools/ui-shot.ts's open(), which already starts and signs in to the dev copy: no Lighthouse or Puppeteer.
import { availableParallelism, loadavg } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { open } from './ui-shot.ts';

const QUIET_MS = 2000;
const CAP_MS = 120_000;
const HOLD_MS = 50; // Chrome's own line for a long task
const MARK = 'page-holds';
const BUSY_PER_CORE = 0.7;
const SPREAD = 1.5; // the worst round's longest hold this many times the best's, and over 100 ms apart

const INIT = `
  if (window === top) performance.mark('${MARK}');
  window.__holds = []; window.__fetching = 0; window.__fetched = 0;
  new PerformanceObserver((l) => { for (const e of l.getEntries()) __holds.push([e.startTime, e.duration]); }).observe({ type: 'longtask', buffered: true });
  const real = window.fetch;
  window.fetch = function (...a) {
    __fetching++;
    const done = () => { __fetching--; __fetched = performance.now(); };
    const p = real.apply(this, a);
    p.then(done, done);
    return p;
  };
`;

export interface TraceEvent {
  name: string;
  pid: number;
  tid: number;
  /** Microseconds, on the profiler's clock. */
  ts: number;
  dur?: number;
}
interface Frame {
  functionName: string;
  url: string;
  lineNumber: number;
}
export interface Profile {
  startTime: number;
  nodes: { id: number; callFrame: Frame; children?: number[] }[];
  samples: number[];
  timeDeltas: number[];
}
export interface Round {
  longest: number;
  total: number;
  /** "a › b › c in file, 600 of 840 ms": where most of the longest hold went. */
  chain: string;
  /** The functions most of all the holds' time was spent in themselves, with their ms. */
  top: [string, number][];
  quiet: boolean;
}

const fileOf = (url: string) => url.split('?')[0].replace(/^[a-z]+:\/\/[^/]*\/(c\/)?/, '') || 'the page';
const nameOf = (f: Frame) => (f.functionName === '(program)' ? 'the browser itself (layout, style, paint)' : f.functionName || '(anonymous)');

/** Read a CPU profile against the holds, each [start, duration] in ms from `navStartUs` on the profiler's clock. */
export function whatHeld(profile: Profile, holds: [number, number][], navStartUs: number): Pick<Round, 'chain' | 'top'> {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const parent = new Map<number, number>();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const longest = holds.reduce((a, b) => (b[1] > a[1] ? b : a), [0, 0] as [number, number]);
  const self = new Map<string, number>();
  const inLongest: { stack: Frame[]; ms: number }[] = [];
  let at = profile.startTime;
  profile.samples.forEach((id, i) => {
    at += profile.timeDeltas[i];
    const t = (at - navStartUs) / 1000;
    const hold = holds.find(([s, d]) => t >= s && t <= s + d);
    const frame = byId.get(id)?.callFrame;
    if (!hold || !frame || frame.functionName === '(idle)') return;
    // A delta is the time before its sample. Cut off at the hold's end, so a sampling gap can't outgrow the hold.
    const ms = Math.min((profile.timeDeltas[i + 1] ?? 0) / 1000, hold[0] + hold[1] - t);
    const key = frame.url ? `${nameOf(frame)} ${fileOf(frame.url)}:${frame.lineNumber + 1}` : nameOf(frame);
    self.set(key, (self.get(key) ?? 0) + ms);
    if (hold !== longest) return;
    const stack: Frame[] = [];
    for (let n: number | undefined = id; n !== undefined; n = parent.get(n)) stack.unshift(byId.get(n)!.callFrame);
    inLongest.push({ stack: stack.filter((f) => f.url), ms });
  });
  // Walk down our own scripts' calls while one of them has at least half of the longest hold's time.
  const all = inLongest.reduce((a, s) => a + s.ms, 0);
  const path: Frame[] = [];
  let spent = 0;
  let left = inLongest;
  for (let depth = 0; ; depth++) {
    const next = new Map<string, typeof inLongest>();
    for (const s of left) {
      const f = s.stack[depth];
      if (!f) continue;
      const key = `${f.functionName} ${f.url} ${f.lineNumber}`;
      if (next.get(key)?.push(s) === undefined) next.set(key, [s]);
    }
    const sum = (l: typeof inLongest) => l.reduce((a, s) => a + s.ms, 0);
    const best = [...next.values()].sort((a, b) => sum(b) - sum(a))[0];
    if (!best || sum(best) < all / 2) break;
    left = best;
    spent = sum(best);
    path.push(best[0].stack[depth]);
  }
  const last = path.at(-1);
  return {
    chain: last ? `${path.slice(-3).map(nameOf).join(' › ')} in ${fileOf(last.url)}, ${Math.round(spent)} of ${Math.round(longest[1])} ms` : '',
    top: [...self]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([k, ms]) => [k, Math.round(ms)]),
  };
}

/** The page's holds, each [start, duration] in ms from `navStartUs`; throws when the trace can't show them, which is not "no holds". */
export function holdsIn(events: TraceEvent[], navStartUs: number, lost = false): [number, number][] {
  const mark = events.findLast((e) => e.name === MARK); // INIT's: the page's main thread, before any of its own work
  if (lost || !mark) throw new Error(`a round measured nothing: Chrome's trace ${lost ? 'lost events' : 'does not show the page loading'}. Run it again.`);
  return events
    .filter((e) => e.name === 'RunTask' && e.pid === mark.pid && e.tid === mark.tid)
    .map((e): [number, number] => {
      const from = Math.max(e.ts, mark.ts); // the same task can have taken the old page down first
      return [(from - navStartUs) / 1000, (e.ts + (e.dur ?? 0) - from) / 1000];
    })
    .filter(([, ms]) => ms > HOLD_MS);
}

/** Why these numbers can't be trusted, or null when they can. */
export function unreliable(load: number, cores: number, longest: number[]): string | null {
  const why: string[] = [];
  if (load / cores > BUSY_PER_CORE) why.push(`the box is busy (load ${load.toFixed(1)} on ${cores} cores)`);
  const lo = Math.min(...longest);
  const hi = Math.max(...longest);
  if (hi > lo * SPREAD && hi - lo > 100) why.push(`the rounds disagree (longest hold ${lo} to ${hi} ms)`);
  return why.length ? why.join(' and ') : null;
}

type Page = Awaited<ReturnType<typeof open>>;

/** Record Chrome's own list of tasks; the function returned stops it and gives the events, and whether any were lost. */
async function trace(page: Page) {
  const events: TraceEvent[] = [];
  const { promise: complete, resolve } = Promise.withResolvers<boolean>();
  const unlisten = page.listen((m: { method: string; params: { value: TraceEvent[]; dataLossOccurred?: boolean } }) => {
    if (m.method === 'Tracing.dataCollected') for (const e of m.params.value) events.push(e);
    if (m.method === 'Tracing.tracingComplete') resolve(!!m.params.dataLossOccurred);
  });
  await page.s('Tracing.start', { traceConfig: { recordMode: 'recordAsMuchAsPossible', includedCategories: ['disabled-by-default-devtools.timeline', 'blink.user_timing'] } });
  return async () => {
    await page.s('Tracing.end');
    const lost = await complete;
    unlisten();
    return { events, lost };
  };
}

/** Load the route afresh and measure it until it goes quiet. */
async function round(page: Page, route: string): Promise<Round> {
  await page.evaluate(`(window.__old = 1, history.replaceState(null, '', ${JSON.stringify(route)} || location.pathname))`);
  await page.s('Profiler.start');
  const stopTrace = await trace(page);
  await page.s('Page.reload');
  let quiet = false;
  let freed = 0; // when a slow answer last showed the tab held: the page's own __holds can lack that hold
  for (const end = Date.now() + CAP_MS; !quiet && Date.now() < end; await sleep(200)) {
    const asked = Date.now();
    const still = await page.evaluate(`!window.__old && document.readyState === 'complete' && !document.body.classList.contains('navigating') && !__fetching && performance.now() - Math.max(__fetched, ...__holds.map(([s, d]) => s + d)) > ${QUIET_MS}`).catch(() => false); // the old document going away
    if (Date.now() - asked > HOLD_MS) freed = Date.now();
    quiet = still && Date.now() - freed > QUIET_MS;
  }
  const { metrics } = await page.s('Performance.getMetrics');
  const { profile } = await page.s('Profiler.stop');
  const { events, lost } = await stopTrace();
  const navStartUs = metrics.find((m: { name: string }) => m.name === 'NavigationStart').value * 1e6;
  const holds = holdsIn(events, navStartUs, lost);
  return {
    longest: Math.round(Math.max(0, ...holds.map((h) => h[1]))),
    total: Math.round(holds.reduce((a, h) => a + h[1], 0)),
    ...whatHeld(profile, holds, navStartUs),
    quiet,
  };
}

async function main() {
  const routes: string[] = [];
  const opt = { throttle: 1, rounds: 3, width: 1440 };
  const pass: string[] = []; // ui-shot's own
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--throttle' || a === '--rounds' || a === '--width') opt[a.slice(2) as keyof typeof opt] = Number(argv[++i]);
    else if (a === '--url' || a === '--cookie') pass.push(a, argv[++i]);
    else if (a === '--anon') pass.push(a);
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else routes.push(a);
  }
  if (!routes.length) throw new Error("name a page: node tools/page-holds.ts '#/p/2'");
  if (!(opt.rounds >= 1) || !(opt.throttle >= 1)) throw new Error('--rounds and --throttle take a number of 1 or more');
  const cores = availableParallelism();
  for (const route of routes) {
    const page = await open(route, { width: opt.width, args: pass });
    const rounds: Round[] = [];
    let load = loadavg()[0];
    try {
      await page.s('Page.addScriptToEvaluateOnNewDocument', { source: INIT });
      await page.s('Performance.enable');
      await page.s('Profiler.enable');
      if (opt.throttle > 1) await page.s('Emulation.setCPUThrottlingRate', { rate: opt.throttle });
      for (let i = 0; i < opt.rounds; i++) {
        // A tab that never gives back control answers nothing, the cap's own check included.
        const stuck = sleep(CAP_MS * 1.5, undefined, { ref: false }).then(() => {
          throw new Error(`${route}: stuck over ${(CAP_MS * 1.5) / 1000} s`);
        });
        rounds.push(await Promise.race([round(page, route), stuck]));
        load = Math.max(load, loadavg()[0]);
      }
    } finally {
      await page.close();
    }
    const longest = rounds.map((r) => r.longest);
    const mid = [...rounds].sort((a, b) => a.longest - b.longest)[Math.floor((rounds.length - 1) / 2)];
    console.log(`${route}  (${opt.width} px, CPU ${opt.throttle}x, ${opt.rounds} rounds)`);
    console.log(`  longest hold: ${mid.longest} ms   total held: ${mid.total} ms   (longest per round: ${longest.join(', ')})`);
    if (mid.chain) console.log(`  the longest was in: ${mid.chain}`);
    if (mid.top.length) console.log(`  most time in: ${mid.top.map(([k, ms]) => `${k} ${ms} ms`).join('; ')}`);
    console.log(`  box load: ${load.toFixed(1)} on ${cores} cores`);
    const why = unreliable(load, cores, longest);
    if (why) console.log(`  UNRELIABLE: ${why}. Rerun when it is quieter.`);
    if (rounds.some((r) => !r.quiet)) console.log(`  UNRELIABLE: a round never went quiet in ${CAP_MS / 1000} s, so its numbers are cut off there.`);
  }
}

if (import.meta.main) await main();
