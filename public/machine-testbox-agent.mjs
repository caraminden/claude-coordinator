// The PC's side of the Windows test box Citadel makes (friends' PCs F10, src/test-box.ts), taken from the app by
// machine-agent.mjs as its other modules are. Each minute it tells Citadel what the box is (the status file the SYSTEM
// task writes) and hears what it should be (run, save or off). When that changes, or the box isn't there yet, it writes
// the want file and starts the SYSTEM task, which makes it so (tools/win-test-box/box-host.ps1). The agent runs as its
// person, who can't run Hyper-V's commands: the lend paste's admin step installed that task, and lets them start it.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const BOX_TASK = 'Citadel test box';
/** The hourly look, which also brings the kit up to date: started early when Citadel's kit is newer than this PC's (#2584). */
export const KIT_TASK = 'Citadel test box GPU';
/** How long a start of it for one kit version is given before another: its update may wait on a box run, or fail. */
export const KIT_AGAIN_MS = 15 * 60_000;
const VERSION = /^[0-9a-f]{12}$/;
export const BOX_EVERY_MS = 60_000;
/** A failed build is tried again this often, not every minute: a change of want tries at once. */
export const RETRY_FAILED_MS = 30 * 60_000;
/** A box waiting on its ISO looks for it in Downloads this often, not every minute (each look checks Hyper-V first). */
export const LOOK_ISO_MS = 5 * 60_000;
const NAME = /^[a-z0-9][a-z0-9-]{0,29}$/;
const CODE = /^cj_[2-9A-HJ-NP-Z]{12}$/;
/** Where the SYSTEM task writes its status: the kit's own folder, which this agent's person may read but not change (lend-admin.ps1). */
export const STATUS_DIR = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Citadel', 'test-box', 'status');

/** What the SYSTEM task last wrote in `dir`, read without its BOM (Windows PowerShell 5.1 writes one); no-task when it was never installed. */
export function readStatus(dir, read = (f) => readFileSync(f, 'utf8')) {
  try {
    const s = JSON.parse(read(join(dir, 'test-box-status.json')).replace(/^﻿/, ''));
    return { state: String(s?.state ?? 'failed'), text: String(s?.text ?? '').slice(0, 300) };
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT' ? { state: 'no-task', text: '' } : { state: 'failed', text: `test-box-status.json: ${/** @type {Error} */ (err).message}` };
  }
}

/**
 * Where the kit's own update stands (box-host.ps1 Write-KitStatus, #2584): null from a kit that doesn't update itself
 * (no file), undefined when it couldn't be read this minute (the task swapping it in), which Citadel takes as no word.
 */
export function readKit(dir, read = (f) => readFileSync(f, 'utf8')) {
  try {
    const k = JSON.parse(read(join(dir, 'kit-status.json')).replace(/^\uFEFF/, ''));
    return { version: String(k?.version ?? ''), state: String(k?.state ?? ''), why: String(k?.why ?? '').slice(0, 300) };
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT' ? null : undefined;
  }
}

/** Whether the box already is what Citadel wants (nothing for the task to do), from the status file's state. */
export function settled(want, state) {
  if (want === 'off') return ['none', 'no-task', 'cannot'].includes(state);
  // Saved, or never built: nothing starts building or runs while the PC is held.
  if (want === 'save') return ['saved', 'none', 'cannot', 'needs-iso', 'needs-restart', 'failed'].includes(state);
  // Waiting on a restart only the PC's owner can do: the agent's first tick after it starts the task again anyway.
  return state === 'running' || state === 'cannot' || state === 'needs-restart';
}

/** Citadel's answer as the want file holds it, or null when it isn't one. */
export function wantFile(answer, appUrl) {
  const a = answer ?? {};
  if (!['run', 'save', 'off'].includes(a.want)) return null;
  const name = typeof a.name === 'string' && NAME.test(a.name) ? a.name : null;
  if (a.want !== 'off' && !name) return null;
  return JSON.stringify({ want: a.want, name, code: typeof a.code === 'string' && CODE.test(a.code) ? a.code : null, url: String(appUrl).replace(/\/+$/, '') });
}

/** A want with its join code left out: a new code alone is no new word, so a failed join still waits RETRY_FAILED_MS. */
const word = (/** @type {string} */ want) => JSON.stringify({ ...JSON.parse(want), code: null });

/**
 * Ask Citadel each minute, writing the want file in `dir` (the agent's folder, where the admin step pointed the task)
 * and reading the task's status from `statusDir`. Returns its tick, for a test, and stop. `run` starts the task
 * (execFile's shape).
 * @param {{ appUrl: string | URL, auth: Record<string, string>, dir: string, statusDir?: string, log: (line: string) => void, run?: typeof execFile, every?: number, now?: () => number, post?: (body: string) => Promise<{ ok: boolean, json(): Promise<unknown> }> }} o
 */
export function watchTestBox({ appUrl, auth, dir, statusDir = STATUS_DIR, log, run = execFile, every = BOX_EVERY_MS, now = Date.now, post }) {
  const file = join(dir, 'test-box-want.json');
  const send = post ?? ((body) => fetch(new URL('/api/machines/test-box', appUrl), { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body }));
  // Written fresh once each start, so the task knows the want is newer than the PC's boot (box-host.ps1 skips older ones).
  let wrote = '';
  let said = '';
  let kitStarted = { version: '', at: 0 };
  const tick = async () => {
    const status = readStatus(statusDir);
    const kit = readKit(statusDir);
    const res = await send(JSON.stringify({ status, kit }));
    // A Citadel from before F10 has no such route.
    if (!res.ok || status.state === 'no-task') return;
    const answer = await res.json();
    // Citadel's kit is newer than this PC's: the kit's SYSTEM task fetches it now rather than at the hour, as the agents
    // update after a deploy. Only a kit that updates itself: an older one's task can't, and its person can't start it.
    const latest = String(/** @type {{ kit?: unknown }} */ (answer ?? {}).kit ?? '');
    if (kit && VERSION.test(latest) && kit.version !== latest && (kitStarted.version !== latest || now() - kitStarted.at >= KIT_AGAIN_MS)) {
      kitStarted = { version: latest, at: now() };
      log(`Test box: Citadel's kit is ${latest}, this PC's ${kit.version || 'unknown'}; starting the task that updates it.`);
      run('schtasks.exe', ['/run', '/tn', KIT_TASK], { windowsHide: true, timeout: 30_000 }, (err) => err && log(`Test box: could not start its kit task: ${err.message}`));
    }
    const want = wantFile(answer, appUrl);
    if (!want) return;
    const changed = !wrote || word(want) !== word(wrote);
    if (want !== wrote) {
      writeFileSync(`${file}.tmp`, want);
      renameSync(`${file}.tmp`, file);
      wrote = want;
    }
    const w = JSON.parse(want).want;
    let age = Infinity;
    try {
      age = now() - statSync(join(statusDir, 'test-box-status.json')).mtimeMs;
    } catch {}
    if (!changed && (settled(w, status.state) || (status.state === 'failed' && age < RETRY_FAILED_MS) || (status.state === 'needs-iso' && age < LOOK_ISO_MS))) return;
    if (said !== `${w} ${status.state}`) log(`Test box: Citadel wants it ${w === 'run' ? 'running' : w === 'save' ? 'saved' : 'off'}, and it is ${status.state}; starting the task that sees to it.`);
    said = `${w} ${status.state}`;
    // The task ignores a start while it runs (MultipleInstances IgnoreNew): the next minute's tick starts it again if need be.
    run('schtasks.exe', ['/run', '/tn', BOX_TASK], { windowsHide: true, timeout: 30_000 }, (err) => err && log(`Test box: could not start its task: ${err.message}`));
  };
  const go = () => void tick().catch((err) => log(`Test box: ${err.message}`));
  const timer = setInterval(go, every);
  timer.unref?.();
  go();
  return { tick, stop: () => clearInterval(timer) };
}

/**
 * A test box's own scripts beside its lock, kept as Citadel serves them: the box's kit only updates on its host, so
 * boxes already set up get a fix this way (#2810). Only where screen-lock.ps1 already is: a lent PC someone sits at has
 * a lock file too, and must never get the sweep.
 * @param {string | null} lock
 * @param {string | URL} appUrl
 * @returns {Promise<string[]>} the files it replaced
 */
export async function keepBoxScripts(lock, appUrl, get = fetch) {
  const dir = lock && dirname(lock);
  if (!dir || !existsSync(join(dir, 'screen-lock.ps1'))) return [];
  const ask = async (/** @type {string} */ name) => {
    const res = await get(new URL(`/lend/test-box/${name}`, appUrl), { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`${name}: ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  };
  const sha = (/** @type {Buffer} */ body) => createHash('sha256').update(body).digest('hex');
  const { files } = JSON.parse((await ask('manifest.json')).toString('utf8'));
  /** @type {string[]} */
  const fresh = [];
  // The sweep first: a new screen-lock.ps1 calls it.
  for (const name of ['screen-sweep.ps1', 'screen-lock.ps1']) {
    const file = join(dir, name);
    if (!files?.[name] || (existsSync(file) && sha(readFileSync(file)) === files[name])) continue;
    const body = await ask(name);
    if (sha(body) !== files[name]) throw new Error(`${name} came with the wrong SHA-256, so the old one was kept`);
    writeFileSync(`${file}.new`, body);
    renameSync(`${file}.new`, file);
    fresh.push(name);
  }
  return fresh;
}

/**
 * keepBoxScripts at start and each hour, inside the box itself.
 * @param {{ lock: () => string | null, appUrl: string | URL, log: (line: string) => void }} o
 */
export function watchBoxScripts({ lock, appUrl, log }) {
  const keep = () =>
    keepBoxScripts(lock(), appUrl).then(
      (fresh) => fresh.length && log(`Test box: updated ${fresh.join(' and ')}.`),
      (err) => log(`Test box: could not update its screen scripts: ${err.message}`),
    );
  keep();
  setInterval(keep, 60 * 60_000).unref();
}
