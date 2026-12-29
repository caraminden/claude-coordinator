// How starved the box is (#1301, performance P8): one reader of /proc/pressure/cpu, /proc/pressure/memory and (for
// the host samples, #1325) /proc/pressure/io ("some avg60", the same line tools/citadel-heavy gates on), cached for 5 s
// and read asynchronously, so a look never blocks the event loop. The server's background passes (indexers, sweeps,
// kit-sync's look) ask `pressure.gate(name)` and skip a pass while starved; nothing a person or a minion starts asks
// (turn starts never read this). The box's memory level (#1748, src/memory-ease.ts: free memory and reclaim, which PSI
// misses on zram swap) counts too once the server hands it over with `useEase`: easing or tight is starved.
//
// CPU pressure alone isn't starved (#2988): "some" also counts tasks held back by their own cgroup's cpu.max, so one container
// capped at 1 CPU read 97 % with 13 of 16 cores idle. BUSY_SHARE of the cores must also be in use, measured from /proc/stat between
// two looks. Not the load average, which counts tasks, not cores: one burst of 200 kept it over 16 for minutes on a half idle box
// (#3093, docs/adr/0072-*). look_cores in citadel-heavy and deploy.sh and lookCores in tools/test-gate.ts are the same rule
// (test/pressure.test.ts compares them).
//
// Small API: `pressure.read()` (the reading), `pressure.gate(name)` (true: run this pass), `pressure.start()` (the server: keeps the
// cores measured between reads), `createPressure()` (tests).
import { hostText, PROC_STAT, PSI_FILES } from './host-signals.ts';

/** CPU pressure at or above this percent is starved: tools/citadel-heavy's CITADEL_HEAVY_MAX_PRESSURE default. */
export const MAX_CPU_PRESSURE = 50;
/** Less than this share of the cores in use: cores are free, whatever the CPU pressure says (docs/adr/0065-*, docs/adr/0072-*). */
export const BUSY_SHARE = 0.75;
/** Two looks at /proc/stat measure the cores when they are this far apart, in seconds: closer says little, further says nothing of now. */
const LOOK_MIN_S = 5;
const LOOK_MAX_S = 60;
const LOOK_EVERY_MS = 10_000;
/** Memory pressure at or above this percent is starved: CITADEL_HEAVY_MAX_MEM_PRESSURE's default (#1298). */
export const MAX_MEM_PRESSURE = 20;
/** A pass skipped this long in a row runs anyway, so a starved box still indexes eventually. */
export const RUN_ANYWAY_MS = 10 * 60_000;
const CACHE_MS = 5_000;

/** One look: whole percents (null without a PSI file) and whether CPU or memory is at its line; `why` says which, for a log line. IO is recorded, never gated on. */
export interface PressureReading {
  cpu: number | null;
  mem: number | null;
  io: number | null;
  /** At least a quarter of the cores are free, so `cpu` is tasks held to their own caps. False when that isn't measured; a machine doesn't say. */
  idle?: boolean;
  starved: boolean;
  why: string;
}

/** The memory level's look (src/memory-ease.ts MemoryEase.get). */
export type EaseLook = () => { level: 'ok' | 'easing' | 'tight'; why: string };

export interface PressureOptions {
  cpuFile?: string;
  memFile?: string;
  ioFile?: string;
  /** Default /proc/stat; none when `cpuFile` is a stand-in, so a made-up pressure never meets the real box's cores. */
  statFile?: string;
  now?: () => number;
  log?: (line: string) => void;
  maxCpu?: number;
  maxMem?: number;
  runAnywayMs?: number;
  ease?: EaseLook;
}

/** "some avg60=63.21" as a whole percent, like citadel-heavy's read_pressure; null when the file is missing or odd. */
export async function readPsi(file: string): Promise<number | null> {
  try {
    const m = (await hostText(file)).match(/^some .*avg60=([\d.]+)/m);
    return m ? Math.floor(Number(m[1])) : null;
  } catch {
    return null;
  }
}

/** Whether at least a quarter of the cores are free at this share in use (0 to 1); false for no reading. */
export const coresIdle = (busy: number | null): boolean => busy !== null && busy < BUSY_SHARE;

/** The one rule for CPU: pressure at the line and the cores busy. */
export const cpuStarved = (cpu: number | null, busy: number | null, max = MAX_CPU_PRESSURE): boolean => cpu !== null && cpu >= max && !coresIdle(busy);

/** The counters of the last look that measured, in ticks (100 a second a core), and the share of the cores in use it found (null: not yet). */
export interface CoresLook {
  all: number;
  idle: number;
  busy: number | null;
}

/** The next look from /proc/stat's text and the last one; null when the text is odd. The time between them is the counters' own. */
export function coresLook(text: string, was: CoresLook | null): CoresLook | null {
  const f = (/^cpu +(\d+(?: \d+){7})/m.exec(text)?.[1] ?? '').split(' ').map(Number);
  const cores = text.match(/^cpu\d/gm)?.length;
  if (f.length < 8 || !cores) return null;
  const all = f.reduce((a, b) => a + b, 0);
  const idle = f[3] + f[4];
  const secs = was ? (all - was.all) / cores / 100 : Infinity;
  if (was && Math.abs(secs) < LOOK_MIN_S) return was; // a little back too: two reads can land out of order
  return !was || secs < 0 || secs > LOOK_MAX_S ? { all, idle, busy: null } : { all, idle, busy: 1 - (idle - was.idle) / (all - was.all) };
}

export function createPressure(opts: PressureOptions = {}) {
  const cpuFile = opts.cpuFile ?? process.env.CITADEL_PSI_CPU ?? PSI_FILES.cpu;
  const memFile = opts.memFile ?? process.env.CITADEL_PSI_MEMORY ?? PSI_FILES.memory;
  const ioFile = opts.ioFile ?? process.env.CITADEL_PSI_IO ?? PSI_FILES.io;
  const statFile = opts.statFile ?? (cpuFile === PSI_FILES.cpu ? PROC_STAT : '');
  const maxCpu = opts.maxCpu ?? (Number(process.env.CITADEL_HEAVY_MAX_PRESSURE) || MAX_CPU_PRESSURE);
  const maxMem = opts.maxMem ?? (Number(process.env.CITADEL_HEAVY_MAX_MEM_PRESSURE) || MAX_MEM_PRESSURE);
  const runAnywayMs = opts.runAnywayMs ?? RUN_ANYWAY_MS;
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((line: string) => console.log(line));
  let ease = opts.ease;
  let cached: { at: number; reading: Promise<PressureReading> } | null = null;
  const skipping = new Map<string, number>(); // pass name -> when its current run of skips began

  let cores: CoresLook | null = null;
  const lookCores = async (): Promise<number | null> => {
    const text = statFile ? await hostText(statFile).catch(() => '') : '';
    cores = coresLook(text, cores);
    return cores?.busy ?? null;
  };

  const look = async (): Promise<PressureReading> => {
    const [cpu, mem, io, busy] = await Promise.all([readPsi(cpuFile), readPsi(memFile), readPsi(ioFile), lookCores()]);
    const e = ease?.();
    const why = cpuStarved(cpu, busy, maxCpu) ? `CPU pressure ${cpu}%` : mem !== null && mem >= maxMem ? `memory pressure ${mem}%` : e && e.level !== 'ok' ? `memory ${e.level}: ${e.why}` : '';
    return { cpu, mem, io, idle: coresIdle(busy), starved: why !== '', why };
  };

  /** The current reading, at most 5 s old. */
  const read = (): Promise<PressureReading> => {
    if (!cached || now() - cached.at >= CACHE_MS) cached = { at: now(), reading: look() };
    return cached.reading;
  };

  /**
   * Should this background pass run now? True when the box isn't starved, or when the pass has been skipped for
   * `runAnywayMs` in a row. Logs one line when a pass's stretch of skips begins, not per skipped pass.
   */
  const gate = async (name: string): Promise<boolean> => {
    const r = await read();
    if (!r.starved) {
      skipping.delete(name);
      return true;
    }
    const since = skipping.get(name);
    if (since === undefined) {
      skipping.set(name, now());
      log(`${name} paused: ${r.why}`);
      return false;
    }
    if (now() - since >= runAnywayMs) {
      skipping.delete(name);
      return true;
    }
    return false;
  };

  /** Counts the memory level from now on (the server's MemoryEase). */
  const useEase = (look: EaseLook) => {
    ease = look;
    cached = null;
  };

  /** Keeps the cores measured between reads, which can be minutes apart. */
  const start = () => {
    void lookCores();
    setInterval(() => void lookCores(), LOOK_EVERY_MS).unref();
  };

  return { read, gate, useEase, start };
}

/** The server's one reader. */
export const pressure = createPressure();
