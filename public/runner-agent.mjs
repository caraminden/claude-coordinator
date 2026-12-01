#!/usr/bin/env node
// Citadel's CI runner agent (#328; Josh, 2026-11-05: "Citadel installs it itself"). It runs elevated, as SYSTEM, on
// each PC that lends itself to Citadel's runner pool (first Cara's desktop; any PC with the agent), and does two things
// when Citadel asks: list the runners on the PC (list-runners.ps1) and start a one-job runner in a slot folder
// (runner-slot.ps1, runner pool P2, #2269), which it then watches until its job ends (SlotWatch, below). It runs only
// those scripts, installed next to this file, with arguments it checks itself, one job at a time. The only code it
// downloads is its own next version (#2310, "It updates itself" below): this file and those scripts, from the Citadel
// address it was installed with, each checked against the SHA-256 Citadel sent before any is swapped in. It also
// reports the PC's load every 30 seconds (#534, the samples below): read-only, through sample-load.ps1 on Windows and
// /proc on Linux. The scripts fetch their own GitHub tokens from Citadel and never keep them; this file never sees one.
// On Windows, when the PC's owner presses Install C++ Build Tools on the CI card, it runs install-msvc.ps1 (#2529, MsvcInstall
// below), which fetches and runs only Microsoft's signed Build Tools installer.
// It serves no MCP server, no workspace, no shell, and never restarts the PC.
//
//   node runner-agent.mjs <machines url> --token-file <file> [--log <file>]
//
// The same file runs as root inside a WSL distro on that PC, or on a plain Linux PC (#510), where it runs bash scripts
// of the same names (list-runners.sh, runner-slot.sh), installed by tools/ci-runner/install-runner-agent.sh.
//
// It dials out to Citadel like the machine agent (public/machine-agent.mjs) and holds an event stream open, so the
// PC needs no open port. It is a helper of the PC's machine agent (One kind of machine H2): pressing Set up on CI runners makes that
// agent write its elevate script, which runs tools/ci-runner/install-runner-agent.ps1 (or .sh) as administrator; tools/ci-runner/README.md says more.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, copyFileSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { cpus, freemem, hostname, totalmem } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

const JOB_LIMIT_MS = 15 * 60_000;
const TAIL_LINES = 450; // a logs job (#2443) prints up to 4 logs of 100 lines
// The Linux agent (#510) runs as root in a WSL distro or on a Linux PC, with bash scripts of the same names.
const LIST_SCRIPT = { windows: 'list-runners.ps1', linux: 'list-runners.sh' };
// One-job runners in slot folders (runner pool P2, #2269): Citadel sends start; stop, state and update are SlotWatch's own.
const SLOT_SCRIPT = { windows: 'runner-slot.ps1', linux: 'runner-slot.sh' };
// delete is the agent's own disk budget's (DiskBudget, friends' PCs F3), never Citadel's: checkJob takes no such op.
const SLOT_OPS = new Set(['start', 'stop', 'state', 'update', 'delete', 'logs']);
export const MAX_SLOTS = 16;
/** A one-job runner's name, as src/runner-slots.ts's poolName makes it. */
const POOL_NAME = /^pool-m\d{1,9}-[wl](?:[1-9]|1[0-6])-[0-9a-z]{1,20}$/;
/** A slot folder's repo name, as the slot scripts check it. */
const REPO_NAME = /^(?!\.+$)[A-Za-z0-9_.-]{1,100}$/;

/** The job Citadel sent, checked field by field: anything else is refused, so the scripts only ever get a number or two. */
export function checkJob(job) {
  const keys = Object.keys(job ?? {})
    .sort()
    .join(',');
  if (typeof job?.id !== 'string' || !/^[0-9a-f]{24}$/.test(job.id)) throw new Error('a job needs its id');
  const scheme = (v) => {
    if (!Number.isInteger(v) || v < 1 || v > 1e9) throw new Error('scheme must be a scheme id');
    return v;
  };
  if (job.op === 'list' && keys === 'id,op') return { id: job.id, op: 'list' };
  if (job.op === 'logs' && (keys === 'id,op' || (keys === 'id,op,repo,slot' && typeof job.repo === 'string' && REPO_NAME.test(job.repo) && Number.isInteger(job.slot) && job.slot >= 1 && job.slot <= MAX_SLOTS))) return { id: job.id, op: 'logs', ...(job.repo ? { repo: job.repo, slot: job.slot } : {}) }; // read-only (#2443)
  // session (P6, #2305): a `<scheme>-desktop` job's runner, in the signed-in person's session; only ever true. upload_mbps (F4): its owner's cap, sent only when set.
  if (job.op === 'start' && /^id,name,once,op,scheme,(session,)?slot(,upload_mbps)?$/.test(keys) && (job.session === undefined || job.session === true)) {
    if (!Number.isInteger(job.slot) || job.slot < 1 || job.slot > MAX_SLOTS) throw new Error(`slot must be 1 to ${MAX_SLOTS}`);
    if (typeof job.once !== 'string' || !/^[0-9a-f]{48}$/.test(job.once)) throw new Error('once must be the one-time id Citadel minted');
    if (typeof job.name !== 'string' || !POOL_NAME.test(job.name)) throw new Error("name must be the runner's pool name");
    if ('upload_mbps' in job && (!Number.isInteger(job.upload_mbps) || job.upload_mbps < 1 || job.upload_mbps > 10_000)) throw new Error('upload_mbps must be a whole number of Mbit/s from 1 to 10000');
    return { id: job.id, op: 'start', scheme: scheme(job.scheme), slot: job.slot, once: job.once, name: job.name, ...(job.session ? { session: true } : {}), ...('upload_mbps' in job ? { upload_mbps: job.upload_mbps } : {}) };
  }
  throw new Error(`refused: this agent only lists runners and starts one-job runners, and reads their logs (got op ${JSON.stringify(job?.op)} with ${keys || 'nothing'})`);
}

/** Which runners this agent starts: Linux ones where it runs on Linux (in WSL), Windows services everywhere else. */
export const defaultOs = () => (process.platform === 'linux' ? 'linux' : 'windows');

/** What runs for a checked job: the script from this agent's own folder, in Windows PowerShell, or in bash on Linux (#510); never a shell line. */
export function jobCommand(job, dir, appUrl, systemRoot = process.env.SystemRoot ?? 'C:\\Windows', os = defaultOs()) {
  if (SLOT_OPS.has(job.op)) return slotCommand(job, dir, appUrl, systemRoot, os);
  if (job.op !== 'list') throw new Error(`no command for op ${JSON.stringify(job.op)}`);
  if (os === 'linux') return { command: '/bin/bash', args: [join(dir, LIST_SCRIPT.linux)] };
  return { command: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(dir, LIST_SCRIPT.windows)] };
}

/**
 * A slot op's command: runner-slot.ps1 -Op <Op> or runner-slot.sh <op>. Start takes the scheme, slot, one-time id and
 * Citadel's address; stop takes only the slot folder's repo name and slot, so it needs nothing from Citadel.
 */
function slotCommand(job, dir, appUrl, systemRoot, os) {
  if ((job.op === 'stop' || job.op === 'delete') && !REPO_NAME.test(job.repo ?? '')) throw new Error(`${job.op} needs the slot folder's repo name`);
  if (job.op === 'delete' && (!Number.isInteger(job.slot) || job.slot < 1 || job.slot > MAX_SLOTS)) throw new Error(`slot must be 1 to ${MAX_SLOTS}`);
  if (os === 'linux') {
    if (job.session) throw new Error("a desktop job's runner needs a Windows session");
    const args = [join(dir, SLOT_SCRIPT.linux), job.op];
    if (job.op === 'start') args.push(String(job.scheme), String(job.slot), job.once, appUrl, ...(job.upload_mbps ? [String(job.upload_mbps)] : []));
    if (job.op === 'stop' || job.op === 'delete' || (job.op === 'logs' && job.repo)) args.push(job.repo, String(job.slot));
    return { command: '/bin/bash', args };
  }
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(dir, SLOT_SCRIPT.windows), '-Op', job.op[0].toUpperCase() + job.op.slice(1)];
  if (job.op === 'start') args.push('-Scheme', String(job.scheme), '-Slot', String(job.slot), '-Once', job.once, '-CitadelUrl', appUrl);
  if (job.op === 'start') args.push(...(job.session ? ['-Session'] : []), ...(job.upload_mbps ? ['-UploadMbps', String(job.upload_mbps)] : []));
  if (job.op === 'stop' || job.op === 'delete' || (job.op === 'logs' && job.repo)) args.push('-Repo', job.repo, '-Slot', String(job.slot));
  if (job.op === 'delete' && job.desktop) args.push('-Desktop');
  return { command: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args };
}

/** Output with anything token-shaped blanked: a machine token, a runner registration or removal token, a --token argument. */
export function redact(text) {
  return text
    .replace(/ccm_\d+_[\w-]{20,}/g, 'ccm_…')
    .replace(/(--token\s+)\S+/gi, '$1…')
    .replace(/\bA[A-Z0-9]{28}\b/g, '…')
    .replace(/\bgh[opsu]_\w{20,}/g, '…');
}

/** Run a command, collecting the end of its output; it is killed (with its children) after `limitMs`. */
export function runCommand({ command, args }, env, limitMs = JOB_LIMIT_MS) {
  return new Promise((resolve) => {
    const lines = [];
    // A chunk ends wherever the pipe cut it, not at a line's end: its first piece carries on the last line (#534: a
    // long line of JSON came back in pieces).
    const keep = (chunk) => {
      const parts = String(chunk).split(/\r?\n/);
      if (lines.length) lines[lines.length - 1] += parts.shift();
      lines.push(...parts);
      if (lines.length > TAIL_LINES * 2) lines.splice(0, lines.length - TAIL_LINES);
    };
    let child;
    try {
      // Its own process group off Windows (#510), so the time limit ends config.sh and the rest with it.
      child = spawn(command, args, { env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      return resolve({ code: -1, output: `could not start ${command}: ${err.message}` });
    }
    // As text, so a character cut by a chunk's end isn't broken.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      keep(`\nStopped after ${Math.round(limitMs / 60_000)} minutes.`);
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill();
        }
    }, limitMs);
    child.on('error', (err) => keep(`\ncould not start ${command}: ${err.message}`));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, output: lines.join('\n').trim().split('\n').slice(-TAIL_LINES).join('\n') });
    });
  });
}

/** Jobs one at a time: a second that arrives while one runs is refused, not queued, so nothing runs that nobody waits on. */
export class JobRunner {
  constructor({ dir, appUrl, token, run = runCommand, log = () => {}, os = defaultOs() }) {
    Object.assign(this, { dir, appUrl, token, run, log, os, busy: null });
    /** Set while SlotWatch drains the slots for an update: only starts wait for it, Citadel's other jobs still run. */
    this.draining = null;
    /** Told each checked job before it runs, and each that ran, with its exit code and output: SlotWatch's books. */
    this.before = () => {};
    this.done = () => {};
  }

  /** The answer for Citadel: { id, ok, output }, output redacted. */
  async handle(raw) {
    let job;
    try {
      job = checkJob(raw);
    } catch (err) {
      this.log(`Refused a job: ${err.message}`);
      return { id: typeof raw?.id === 'string' ? raw.id : '', ok: false, output: `runner agent: ${err.message}` };
    }
    if (this.busy) return { id: job.id, ok: false, output: `runner agent: busy with ${this.busy}; try again when it ends` };
    if (job.op === 'start' && this.draining) return { id: job.id, ok: false, output: `runner agent: ${this.draining}; try again when it ends` };
    const what = `${job.op}${job.scheme ? ` for scheme ${job.scheme}` : ''}${job.slot ? `, slot ${job.slot}` : ''}`;
    this.busy = what;
    this.log(`Job ${what}`);
    try {
      // The scripts ask Citadel for tokens with this machine's token; it goes in their environment, never their arguments.
      const env = { ...process.env, CC_MACHINE_TOKEN: this.token };
      this.before(job);
      const { code, output } = await this.run(jobCommand(job, this.dir, this.appUrl, undefined, this.os), env);
      this.log(`Job ${what} ended: exit ${code}`);
      this.done(job, code, output);
      return { id: job.id, ok: code === 0, output: redact(output) };
    } finally {
      this.busy = null;
    }
  }
}

// ---- One-job runner slots (runner pool P2, #2269; Cara, 2026-11-27, #2264's card: "One-job runners, on demand") ----
// Citadel's start op runs a slot's one-job runner as the slot's low-rights account (runner-slot.ps1 / .sh). SlotWatch then
// watches each slot it started, through the script's state op every 15 seconds, and tells Citadel when the runner took
// a job, when it ended (Citadel then takes its leftovers off GitHub), and when it was stopped: a runner with no job
// after 2 minutes. It keeps its slots in slots.json beside it, so an agent killed mid-job picks them up at its next start
// and still reports their end; a start it was running when it died is reported ended, so Citadel takes that runner off.
// Between jobs it keeps the machine's one runner copy at GitHub's newest release (a day apart, and only while no slot
// runs: the script refuses otherwise), holding the job lock so no start runs meanwhile. A copy whose last good update is
// COPY_MAX_MS old holds the lock while slots run too, so they drain and it updates before it is 30 days old.
export const SLOT_TICK_MS = 15_000;
export const SLOT_IDLE_MS = 2 * 60_000;
export const COPY_EVERY_MS = 24 * 3_600_000;
export const COPY_MAX_MS = 25 * 24 * 3_600_000;
export const COPY_RETRY_MS = 10 * 60_000;
const DRAINING = 'draining slots to update the runner copy';
const SLOTS_FILE = 'slots.json';
const OUTBOX_MAX = 200;

/** The state op's lines: { repo, slot, running, job?, exit? } each; lines that don't read are skipped. */
export function slotStates(output) {
  const out = [];
  for (const line of String(output).split(/\r?\n/)) {
    let v;
    try {
      v = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof v?.repo !== 'string' || !Number.isInteger(v.slot) || typeof v.running !== 'boolean') continue;
    const s = { repo: v.repo, slot: v.slot, running: v.running };
    if (typeof v.job === 'string' && v.job) s.job = v.job.slice(0, 200);
    if (Number.isInteger(v.exit)) s.exit = v.exit;
    out.push(s);
  }
  return out;
}

export class SlotWatch {
  /** `post(body)` sends one report to Citadel and resolves true once it took it (or refused it for good). */
  constructor({ jobs, post, now = Date.now, log = () => {} }) {
    Object.assign(this, { jobs, post, now, log, file: join(jobs.dir, SLOTS_FILE), ticking: false });
    let saved = {};
    try {
      saved = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {}
    this.slots = saved.slots && typeof saved.slots === 'object' ? saved.slots : {};
    this.outbox = Array.isArray(saved.outbox) ? saved.outbox : [];
    /** When a job last used each slot folder, `<repo>/<slot-n or desktop-n>`: its start and its end (DiskBudget's coldest first). */
    this.used = saved.used && typeof saved.used === 'object' ? saved.used : {};
    /** Folders DiskBudget deleted for the cap in the last day, for the CI card (#2528): { folder: '<repo>/<slot-n>', bytes, at }; kept over a restart. */
    this.cut = Array.isArray(saved.cut) ? saved.cut.filter((c) => typeof c?.folder === 'string' && Number.isFinite(c?.bytes) && Number.isFinite(c?.at)) : [];
    /** The last good update of the runner copy, and the last try. */
    this.copied = Number(saved.copied) || 0;
    this.tried = Number(saved.tried) || 0;
    /** A pooled scheme lends this machine (Citadel says so on connect and every 30 s): until then the copy is neither fetched nor updated. */
    this.pooled = false;
    // A start that was running when the agent died: whether its runner came up is unknown, so it is reported ended and
    // Citadel takes it off GitHub by name (a runner that took a job is gone after it anyway).
    let lost = false;
    for (const [key, e] of Object.entries(this.slots)) {
      if (!e?.pending) continue;
      delete this.slots[key];
      this.report(e, 'ended');
      lost = true;
    }
    if (lost) this.save();
    jobs.before = (job) => job.op === 'start' && this.pending(job);
    jobs.done = (job, code, output) => {
      if (job.op !== 'start') return;
      delete this.slots[`pending/${job.name}`];
      if (code === 0) this.started(job, output);
      else this.save();
    };
  }

  /** Citadel's word on whether a scheme on the pool uses this machine. Slots already running are watched either way. */
  pool(on) {
    this.pooled = on === true;
  }

  save() {
    try {
      writeFileSync(`${this.file}.part`, JSON.stringify({ slots: this.slots, outbox: this.outbox, copied: this.copied, tried: this.tried, used: this.used, cut: this.cut }));
      renameSync(`${this.file}.part`, this.file);
    } catch (err) {
      this.log(`Couldn't save ${SLOTS_FILE}: ${err.message}`);
    }
  }

  /** A job used this slot's folder now (one from before folders were kept is its slot-<n>). */
  touch(e) {
    if (e.repo) this.used[`${e.repo}/${e.folder ?? `slot-${e.slot}`}`] = this.now();
  }

  /** Whether a slot may be in use: watched here, or a start under way (whose folder isn't known until it ends). */
  inUse(repo, slot) {
    return Object.values(this.slots).some((e) => e.pending || (e.repo === repo && e.slot === slot));
  }

  report(e, event, extra = {}) {
    this.outbox.push({ scheme: e.scheme, slot: e.slot, os: this.jobs.os, event, runner: e.runner, ...extra });
    if (this.outbox.length > OUTBOX_MAX) this.outbox.splice(0, this.outbox.length - OUTBOX_MAX);
  }

  /** A start about to run, saved first: an agent killed during it still reports it at its next start. */
  pending(job) {
    // A start comes only from a pooled scheme: the flag may not have reached this agent yet, and a start with no copy needs the update.
    this.pooled = true;
    this.slots[`pending/${job.name}`] = { scheme: job.scheme, slot: job.slot, runner: job.name, at: this.now(), pending: true };
    this.save();
  }

  /** A start went through: its script printed the slot's folder, whose parent is named for the repo. */
  started(job, output) {
    const [, repo, folder] = /^slot: .*[\\/]([^\\/]+)[\\/]((?:slot|desktop)-\d+)\s*$/m.exec(output) ?? [];
    const e = { scheme: job.scheme, slot: job.slot, runner: job.name, repo, folder, at: this.now() };
    if (!repo || !REPO_NAME.test(repo)) {
      // Not watchable, so not left to idle: Citadel takes its runner off.
      this.log(`Slot ${job.slot} of scheme ${job.scheme} started, but its script named no folder: reported ended.`);
      this.report(e, 'ended');
      this.save();
      return void this.flush();
    }
    // The script starts a slot only once its last runner stopped: one still watched here ended before a tick saw it.
    const last = this.slots[`${repo}/${job.slot}`];
    if (last) this.report(last, 'ended');
    this.slots[`${repo}/${job.slot}`] = e;
    this.touch(e);
    this.report(e, 'started');
    this.save();
    void this.flush();
  }

  run(op, extra = {}) {
    return this.jobs.run(jobCommand({ op, ...extra }, this.jobs.dir, this.jobs.appUrl, undefined, this.jobs.os), { ...process.env, CC_MACHINE_TOKEN: this.jobs.token });
  }

  /** One look at every slot: took, ended, the 2-minute stop, then the copy's update when it's due and no slot runs. */
  async tick() {
    // Not while the agent swaps its own files (SelfUpdate): the state op runs one of them.
    if (this.ticking || this.jobs.busy === UPDATING) return;
    // Nothing to watch and no update due: no script runs.
    if (!Object.keys(this.slots).length && !this.copyDue()) return this.flush();
    this.ticking = true;
    try {
      const asked = this.now();
      const r = await this.run('state');
      if (r.code !== 0) return this.log(`The slots' state didn't read (exit ${r.code}): ${redact(r.output).slice(-300)}`);
      const states = slotStates(r.output);
      for (const [key, e] of Object.entries(this.slots)) {
        // Started while the state op ran: its line may be from before its start; a pending start is the start's to settle.
        if (e.pending || e.at >= asked) continue;
        const s = states.find((x) => x.repo === e.repo && x.slot === e.slot);
        if (s?.job && !e.took) {
          e.took = s.job;
          this.report(e, 'took', { job: s.job });
        }
        if (!s?.running) {
          delete this.slots[key];
          this.touch(e);
          this.report(e, 'ended', s?.exit === undefined ? {} : { code: s.exit });
          continue;
        }
        if (!e.took && this.now() - e.at > SLOT_IDLE_MS) {
          const stop = await this.run('stop', { repo: e.repo, slot: e.slot });
          if (stop.code !== 0) {
            this.log(`Couldn't stop idle slot ${e.slot} of ${e.repo}: ${redact(stop.output).slice(-300)}`);
            continue;
          }
          this.log(`Stopped slot ${e.slot} of ${e.repo}: no job in ${SLOT_IDLE_MS / 60_000} minutes.`);
          delete this.slots[key];
          this.report(e, 'stopped');
        }
      }
      this.save();
      await this.flush();
      if (!this.copyDue()) return;
      const idle = !Object.keys(this.slots).length && !states.some((s) => s.running);
      if (idle) await this.update();
      // At most one drain a day: one whose update failed (GitHub away) lets starts run until the next day's.
      else if (this.now() - this.copied > COPY_MAX_MS && this.now() - this.tried > COPY_EVERY_MS && !this.jobs.draining) {
        // No new start until the slots end and the copy updates. shortcut: a slot task the agent doesn't track (its
        // start lost) holds the drain until it ends or a person stops it; upgrade if one shows up.
        this.log(`The runner copy's last update was ${Math.floor((this.now() - this.copied) / 86_400_000)} days ago: draining the slots to update it.`);
        this.jobs.draining = DRAINING;
      }
    } finally {
      this.ticking = false;
    }
  }

  /** A pooled scheme uses this machine, a day since the last good update and 10 minutes since the last try. */
  copyDue() {
    return this.pooled && this.now() - this.copied > COPY_EVERY_MS && this.now() - this.tried > COPY_RETRY_MS;
  }

  /** The runner copy at GitHub's newest release, under the job lock, ending a drain; tried again in 10 minutes if it fails (a drain for it, a day later). */
  async update() {
    if (this.jobs.busy) return;
    this.jobs.busy = 'updating the runner copy';
    this.jobs.draining = null;
    try {
      this.tried = this.now();
      const r = await this.run('update');
      this.log(`Runner copy: ${redact(r.output).split('\n').slice(-2).join(' ')} (exit ${r.code})`);
      if (r.code === 0) this.copied = this.now();
      this.save();
    } finally {
      this.jobs.busy = null;
    }
  }

  /** Reports go in order; one Citadel didn't take waits for the next tick. */
  async flush() {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.outbox.length) {
        if (!(await this.post(this.outbox[0]))) return;
        this.outbox.shift();
        this.save();
      }
    } finally {
      this.flushing = false;
    }
  }
}

// ---- Disk budget (friends' PCs F3; Cara, 2026-11-29, picked "Good-guest limits": "Disk and cache caps and cleanup on lent PCs") ----
// Every DISK_EVERY_MS the agent measures its pool folder (each slot's checkout, build output and tool homes, and the runner
// copy) and puts the total in its next load sample. Citadel sends it a budget (src/runner-pool.ts diskBudget): the owner's
// disk_gb cap on CI (or a default sized from what its pools and worker need, #2528), what the rest of Citadel's holds on
// this PC, and the unused age. A slot folder no job used for that age is deleted; while everything is over the cap at two
// measures in a row the coldest goes next: the first gives Citadel's default the time to grow with a pool that just grew.
// Never a slot in use: the sweep holds the job lock (no start runs), skips every slot SlotWatch watches or is starting, and
// the slot script's Delete op refuses a slot whose task or unit runs. Only folders under the pool folder, by the script.
export const DISK_EVERY_MS = 30 * 60_000;
const GB = 1e9;
const SWEEPING = 'cleaning the pool folder';
/** A slot folder under the pool: `<pool>/<repo>/<slot-n or desktop-n>`. */
const SLOT_FOLDER = /^(slot|desktop)-([1-9]|1[0-6])$/;

/** The pool folder each OS's slot script keeps (runner-slot.ps1's -Pool, runner-slot.sh's CITADEL_POOL). */
export const poolDir = (os, env = process.env) => (os === 'windows' ? 'C:\\citadel-pool' : env.CITADEL_POOL || '/opt/citadel-pool');

/** Bytes under `dir`, never following a link or junction (lstat), a file with several hard links counted once (`seen`). */
export async function folderBytes(dir, seen = new Set()) {
  const { lstat, readdir } = await import('node:fs/promises');
  let total = 0;
  const walk = async (d) => {
    let names;
    try {
      names = await readdir(d);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(d, n);
      let st;
      try {
        st = await lstat(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) await walk(p);
      else if (st.nlink > 1) {
        const id = `${st.dev}:${st.ino}`;
        if (seen.has(id)) continue;
        seen.add(id);
        total += st.size;
      } else total += st.size;
    }
  };
  await walk(dir);
  return total;
}

/**
 * Which slot folders to delete, in order: every one unused `unusedMs` (oldest first), then, while `overBytes` is still
 * over, the coldest of the rest. A folder `inUse` says may run a job is never one. `folders`: { repo, folder, slot, bytes, used }.
 */
export function pickDeletes({ folders, inUse, now, unusedMs, overBytes }) {
  const free = folders.filter((f) => !inUse(f)).sort((a, b) => a.used - b.used);
  const out = [];
  let over = overBytes;
  for (const f of free) {
    const old = now - f.used >= unusedMs;
    if (!old && over <= 0) break;
    out.push({ ...f, why: old ? `unused ${Math.floor((now - f.used) / 86_400_000)} days` : 'the coldest while Citadel is over its disk cap' });
    over -= f.bytes;
  }
  return out;
}

export class DiskBudget {
  /** `run(op, extra)` runs a slot script op (SlotWatch.run); `slots` is the SlotWatch. */
  constructor({ jobs, slots, os, pool = poolDir(os), now = Date.now, log = /** @type {(line: string) => void} */ (() => {}), measure = folderBytes, mtime = (p) => statSync(p).mtimeMs }) {
    Object.assign(this, { jobs, slots, os, pool, now, log, measure, mtime });
    /** Citadel's budget: { cap_gb, other_gb, unused_days }; null until it sends one, and nothing is deleted before. */
    this.budget = null;
    /** Bytes the pool folder held at the last measure; null before the first. */
    this.bytes = null;
    this.at = 0;
    this.sweeping = false;
    /** The last measure's picks, waiting for the job lock (a job or the copy's update had it). */
    this.waiting = [];
    /** The last measure was over the cap: this one may delete for it. */
    this.wasOver = false;
  }

  /** Citadel's budget, checked: a bad one is ignored. */
  set(raw) {
    const cap = raw?.cap_gb;
    if ((cap !== null && !(Number.isFinite(cap) && cap >= 0)) || !(Number.isFinite(raw?.other_gb) && raw.other_gb >= 0) || !(Number.isInteger(raw?.unused_days) && raw.unused_days >= 1)) return this.log(`Citadel sent a disk budget this agent won't take: ${JSON.stringify(raw).slice(0, 200)}`);
    // A new cap drops the picks still waiting for the job lock that were made for the old one: the next measure picks again.
    if (this.budget && this.budget.cap_gb !== cap) this.waiting = this.waiting.filter((f) => !f.why.startsWith('the coldest'));
    this.budget = { cap_gb: cap, other_gb: raw.other_gb, unused_days: raw.unused_days };
  }

  /** The last day's deletions for the cap, as a load sample carries them: each one's age in seconds, not this PC's clock. */
  cuts() {
    const now = this.now();
    const cut = (this.slots.cut = this.slots.cut.filter((c) => now - c.at < 86_400_000).slice(-20));
    return cut.map((c) => ({ folder: c.folder, bytes: c.bytes, ago_s: Math.max(0, Math.floor((now - c.at) / 1000)) }));
  }

  /** The slot folders under the pool, each with its size and when a job last used it. */
  async folders() {
    const out = [];
    const seen = new Set();
    let repos = [];
    try {
      repos = readdirSync(this.pool, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== 'runner' && REPO_NAME.test(d.name));
    } catch {
      return { out, total: 0 };
    }
    // The runner copy first: a Linux slot's hard links into it count there once, not again in each slot.
    let total = await this.measure(join(this.pool, 'runner'), seen);
    for (const r of repos) {
      let subs = [];
      try {
        subs = readdirSync(join(this.pool, r.name), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const d of subs) {
        const m = SLOT_FOLDER.exec(d.name);
        if (!m || !d.isDirectory()) continue;
        const dir = join(this.pool, r.name, d.name);
        const bytes = await this.measure(dir, seen);
        total += bytes;
        // The newest of: what SlotWatch saw, the launcher's log of the last start, the folder itself.
        let used = this.slots.used[`${r.name}/${d.name}`] ?? 0;
        for (const p of [join(dir, 'slot.log'), dir]) {
          try {
            used = Math.max(used, this.mtime(p));
          } catch {}
        }
        out.push({ repo: r.name, folder: d.name, kind: m[1], slot: Number(m[2]), bytes, used });
      }
    }
    return { out, total };
  }

  /** One sweep when DISK_EVERY_MS has passed: measure, then delete what the budget says, under the job lock; picks the lock kept waiting go at a later tick. */
  async tick() {
    if (this.sweeping) return;
    if (!this.waiting.length && this.now() - this.at < DISK_EVERY_MS) return;
    this.sweeping = true;
    try {
      if (!this.waiting.length) {
        this.at = this.now();
        const { out, total } = await this.folders();
        this.bytes = total;
        const b = this.budget;
        if (!b || !out.length) return;
        const over = b.cap_gb === null ? 0 : total + b.other_gb * GB - b.cap_gb * GB;
        const again = this.wasOver;
        this.wasOver = over > 0;
        this.waiting = pickDeletes({ folders: out, inUse: (f) => this.slots.inUse(f.repo, f.slot), now: this.now(), unusedMs: b.unused_days * 86_400_000, overBytes: again ? over : 0 });
        const words = `Citadel's files here are ${Math.round((total / GB + b.other_gb) * 10) / 10} GB, over the ${b.cap_gb} GB cap`;
        if (over > 0 && !again) this.log(`${words}: the next measure deletes the coldest slot folders if it still is.`);
        else if (over > 0 && !this.waiting.some((f) => f.why.startsWith('the coldest'))) this.log(`${words}, and every ${this.os} slot folder not deleted for age is in use now: none deleted for the cap this time.`);
      }
      // Under the job lock, so no start runs into a folder being deleted; another job or the copy's update goes first.
      if (!this.waiting.length || this.jobs.busy) return;
      const picks = this.waiting;
      this.waiting = [];
      this.jobs.busy = SWEEPING;
      try {
        for (const f of picks) {
          // Checked again under the lock: a start may have come in while it measured.
          if (this.slots.inUse(f.repo, f.slot)) continue;
          const r = await this.slots.run('delete', { repo: f.repo, slot: f.slot, ...(f.kind === 'desktop' ? { desktop: true } : {}) });
          if (r.code !== 0) {
            this.log(`Couldn't delete ${f.repo}/${f.folder} (${f.why}): ${redact(r.output).slice(-300)}`);
            continue;
          }
          this.bytes -= f.bytes;
          delete this.slots.used[`${f.repo}/${f.folder}`];
          if (f.why.startsWith('the coldest')) this.slots.cut.push({ folder: `${f.repo}/${f.folder}`, bytes: f.bytes, at: this.now() });
          this.log(`Deleted ${f.repo}/${f.folder}, ${Math.round(f.bytes / 1e8) / 10} GB: ${f.why}.`);
        }
        this.slots.save();
      } finally {
        this.jobs.busy = null;
      }
    } catch (err) {
      this.log(`The disk sweep failed: ${err.message}`);
    } finally {
      this.sweeping = false;
    }
  }
}

// ---- It updates itself (#2310; Cara, 2026-11-28: "Can we make it able to update itself?") ----
// Citadel sends the SHA-256 of each file its install put here, as Citadel serves them now, on connect and after each
// deploy. Files that differ are fetched from the address this agent already dials (/runner-agent.mjs, /ci-runner/<name>)
// and checked against their hash, all of them before any is swapped; one that doesn't come or doesn't match leaves every
// file as it was and says why on the Machines row. The swap waits for the agent's own jobs and the one-job runners it
// watches to end (after UPDATE_DRAIN_MS no new one starts until it has run), keeps the old files as <name>.old, and
// ends this process with UPDATED: the supervisor (supervise, below) starts it again on the new files. A new version that
// stops before it connects is rolled back by the supervisor and not taken again. It changes nothing about what may run: the job allowlist above is the code's own.
export const UPDATED = 75;
export const UPDATE_TICK_MS = 15_000;
export const UPDATE_DRAIN_MS = 15 * 60_000;
export const UPDATE_RETRY_MS = 5 * 60_000;
const UPDATING = 'updating the runner agent';
const UPDATE_DRAINING = 'draining slots to update the runner agent';
/** Only a file of this folder: no path, and only the kinds an install puts here. */
const UPDATE_NAME = /^[a-z][a-z0-9-]{0,40}\.(?:mjs|ps1|sh)$/;
/** The update under way: which files it replaced and added, and the versions from and to, until the new version connects. */
const UPDATE_FILE = 'update.json';
/** A version the supervisor rolled back, so it isn't taken again. */
const FAILED_FILE = 'update-failed.json';

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
/** The files' version, as src/ci-runner.ts filesVersion makes it: what the Machines row shows. */
export const filesVersion = (files) =>
  sha256(
    Object.keys(files)
      .sort()
      .map((n) => `${n} ${files[n]}\n`)
      .join(''),
  ).slice(0, 12);

/** Citadel's file list, checked: names that can only be a file in this folder, 64-digit hashes, a version that is theirs. */
export function checkFiles(raw) {
  const files = raw?.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error('the file list has no files');
  const names = Object.keys(files);
  if (!names.includes('runner-agent.mjs') || names.length > 40) throw new Error('the file list must name runner-agent.mjs and at most 40 files');
  for (const n of names) {
    if (!UPDATE_NAME.test(n)) throw new Error(`the file list names ${JSON.stringify(n).slice(0, 60)}, which is not one of this folder's`);
    if (typeof files[n] !== 'string' || !/^[0-9a-f]{64}$/.test(files[n])) throw new Error(`the file list's hash for ${n} is not a SHA-256`);
  }
  const clean = Object.fromEntries(names.map((n) => [n, files[n]]));
  if (raw.version !== filesVersion(clean)) throw new Error("the file list's version doesn't match its files");
  return { version: raw.version, files: clean };
}

const readJsonFile = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

export class SelfUpdate {
  /**
   * `report(body)` sends where the update stands to Citadel; `exit(code)` ends the process (a test's records it).
   * @param {{ jobs: { dir: string, appUrl: string, busy: string | null, draining: string | null }, slots: { slots: object, ticking: boolean },
   *   report: (body: { state: string, version: string, why: string }) => Promise<unknown>, supervised: boolean,
   *   exit?: (code: number) => void, get?: (url: URL, init?: RequestInit) => Promise<Response>, now?: () => number, log?: (line: string) => void }} opts
   */
  constructor({ jobs, slots, report, supervised, exit = (code) => process.exit(code), get = globalThis.fetch, now = Date.now, log = () => {} }) {
    Object.assign(this, { jobs, slots, report, supervised, exit, get, now, log, dir: jobs.dir, target: null, running: false, said: '', waitingSince: 0, retryAt: 0, install: /** @type {{ running: boolean } | null} */ (null) });
  }

  /** The SHA-256 of each file the target names, as they are here now; '' for one that isn't here. */
  local(names = Object.keys(this.target?.files ?? {})) {
    return Object.fromEntries(
      names.map((n) => {
        try {
          return [n, sha256(readFileSync(join(this.dir, n)))];
        } catch {
          return [n, ''];
        }
      }),
    );
  }

  /** Tells Citadel, once per change, the version here and where its update stands. */
  say(state, why = '') {
    const version = this.target ? filesVersion(this.local()) : '';
    const key = `${version} ${state} ${why}`;
    if (!version || key === this.said) return;
    this.said = key;
    if (state !== 'current') this.log(`Update: ${state}${why ? `: ${why}` : ''}`);
    // One Citadel didn't take is said again at the next look.
    void Promise.resolve(this.report({ os: this.jobs.os, version, state, why })).then((took) => {
      if (took === false && this.said === key) this.said = '';
    });
  }

  /** Connected (again): the new version is up, so the old files go, and Citadel, which forgot, hears the state again. */
  connected() {
    this.said = '';
    // On a version that connects: one rolled back for not connecting keeps what the older one used.
    dropRetired(this.dir, this.log);
    const u = readJsonFile(join(this.dir, UPDATE_FILE));
    if (!u) return;
    for (const n of u.replaced ?? []) rmSync(join(this.dir, `${n}.old`), { force: true });
    rmSync(join(this.dir, UPDATE_FILE), { force: true });
    this.log(`Updated the runner agent from ${u.from} to ${u.to}.`);
  }

  /** Citadel's file list, as it connects and after a deploy. */
  want(raw) {
    try {
      const next = checkFiles(raw);
      if (next.version !== this.target?.version) this.retryAt = 0;
      this.target = next;
    } catch (err) {
      return this.log(`Citadel sent a file list this agent won't take: ${err.message}`);
    }
    return this.check();
  }

  /** What a swap now would cut into, or null when nothing would. */
  busy() {
    if (this.jobs.busy) return this.jobs.busy;
    // A restart mid-install would lose its end (#2529): the installer runs on, but nobody would hear how it went.
    if (this.install?.running) return INSTALLING_MSVC;
    const n = Object.keys(this.slots.slots).length;
    if (n) return `${n} one-job runner${n === 1 ? '' : 's'} to end`;
    if (this.slots.ticking) return "the slots' watch";
    return null;
  }

  /** One look: up to date, or waiting on a job, or fetch, check and swap. */
  async check() {
    if (!this.target || this.running) return;
    const have = this.local();
    const stale = Object.keys(this.target.files).filter((n) => have[n] !== this.target.files[n]);
    if (!stale.length) {
      this.waitingSince = 0;
      if (this.jobs.draining === UPDATE_DRAINING) this.jobs.draining = null;
      return this.say('current');
    }
    const failed = readJsonFile(join(this.dir, FAILED_FILE));
    if (failed?.version === this.target.version) return this.say('failed', `version ${failed.version} stopped before it connected (exit ${failed.code}), so it went back to ${failed.from}; it waits for a newer one`);
    if (!this.supervised) return this.say('failed', 'it was started without --supervise, so it cannot start itself again: run its install once more');
    if (this.now() < this.retryAt) return;
    const busy = this.busy();
    if (busy) {
      this.waitingSince ||= this.now();
      // A PC whose slots never all end at once still updates: after a while no new one starts.
      if (this.now() - this.waitingSince > UPDATE_DRAIN_MS && !this.jobs.draining) this.jobs.draining = UPDATE_DRAINING;
      return this.say('waiting', `waits for ${busy}`);
    }
    this.running = true;
    this.jobs.busy = UPDATING;
    try {
      await this.swap(stale, have);
      this.log(`Swapped in version ${this.target.version} (${stale.join(', ')}): starting again on it.`);
      this.exit(UPDATED);
    } catch (err) {
      this.retryAt = this.now() + UPDATE_RETRY_MS;
      this.say('failed', `${err.message}; the old files run on, and it tries again in ${UPDATE_RETRY_MS / 60_000} minutes or at the next deploy`);
    } finally {
      this.jobs.busy = null;
      this.running = false;
      if (this.jobs.draining === UPDATE_DRAINING) this.jobs.draining = null;
    }
  }

  /** Every stale file fetched and checked first, then swapped in, the old ones kept; any failure puts them all back. */
  async swap(stale, have) {
    const { version, files } = this.target;
    this.say('updating', 'swapping in the new files');
    const part = (n) => join(this.dir, `${n}.new`);
    try {
      for (const n of stale) {
        const url = new URL(n === 'runner-agent.mjs' ? '/runner-agent.mjs' : `/ci-runner/${n}`, this.jobs.appUrl);
        let res;
        try {
          // Only from the address it already trusts: a redirect elsewhere is refused, not followed.
          res = await this.get(url, { signal: AbortSignal.timeout(60_000), redirect: 'error' });
        } catch (err) {
          throw new Error(`couldn't download ${n}: ${err.message}`);
        }
        if (!res.ok) throw new Error(`couldn't download ${n}: Citadel answered ${res.status}`);
        const body = Buffer.from(await res.arrayBuffer());
        const got = sha256(body);
        if (got !== files[n]) throw new Error(`${n} as downloaded doesn't match its SHA-256 (got ${got.slice(0, 12)}…, want ${files[n].slice(0, 12)}…)`);
        writeFileSync(part(n), body, { mode: 0o600 });
      }
      const replaced = stale.filter((n) => have[n]);
      for (const n of replaced) copyFileSync(join(this.dir, n), join(this.dir, `${n}.old`));
      const update = { from: filesVersion(have), to: version, replaced, added: stale.filter((n) => !have[n]), at: this.now(), swapped: false };
      writeFileSync(join(this.dir, UPDATE_FILE), JSON.stringify(update));
      const done = [];
      try {
        for (const n of stale) {
          renameSync(part(n), join(this.dir, n));
          done.push(n);
        }
      } catch (err) {
        for (const n of done) replaced.includes(n) ? renameSync(join(this.dir, `${n}.old`), join(this.dir, n)) : rmSync(join(this.dir, n), { force: true });
        rmSync(join(this.dir, UPDATE_FILE), { force: true });
        throw new Error(`couldn't swap in the new files: ${err.message}`);
      }
      // Every file is in: a supervisor that starts after this (a reboot) runs the new version, not a half-swapped one.
      writeFileSync(join(this.dir, UPDATE_FILE), JSON.stringify({ ...update, swapped: true }));
    } finally {
      for (const n of stale) rmSync(part(n), { force: true });
    }
  }
}

/**
 * The update in UPDATE_FILE undone: each replaced file back from its .old, each added one gone, and (with mark) that
 * version marked so it isn't taken again. False when no update was under way.
 */
export function rollBack(dir, code, mark = true) {
  const u = readJsonFile(join(dir, UPDATE_FILE));
  if (!u) return false;
  for (const n of u.replaced ?? []) if (UPDATE_NAME.test(n) && existsSync(join(dir, `${n}.old`))) renameSync(join(dir, `${n}.old`), join(dir, n));
  for (const n of u.added ?? []) if (UPDATE_NAME.test(n)) rmSync(join(dir, n), { force: true });
  if (mark) writeFileSync(join(dir, FAILED_FILE), JSON.stringify({ version: u.to, from: u.from, code }));
  rmSync(join(dir, UPDATE_FILE), { force: true });
  return true;
}

/**
 * The process the SYSTEM task (or the systemd service) runs, with --supervise: it runs the agent as its child, from the
 * file on disk each time, and starts it again when it ends with UPDATED. A child that ends any other way while an update
 * is under way (it never connected) has that update rolled back and is started again on the old files; otherwise this
 * ends as the child did, and the task's or service's own restart takes over. Kept small: it runs the code it started with.
 */
export async function supervise(args, { dir, log, start = (a) => spawn(process.execPath, a, { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true }) }) {
  let stopping = false;
  let child = null;
  // Passed on, and this waits a little for the child to end.
  for (const sig of ['SIGTERM', 'SIGINT'])
    process.on(sig, () => {
      stopping = true;
      child?.kill(sig);
      setTimeout(() => process.exit(0), 35_000).unref();
    });
  // A swap cut off part way (the PC went down mid-rename) goes back to the old files, and is tried again once connected.
  const left = readJsonFile(join(dir, UPDATE_FILE));
  if (left && !left.swapped && rollBack(dir, null, false)) log(`An update to ${left.to} was cut off part way: back to the files it had, to try again.`);
  for (;;) {
    child = start([join(dir, 'runner-agent.mjs'), ...args, '--supervised']);
    const code = await new Promise((resolve) => {
      child.on('error', (err) => {
        log(`Couldn't start the runner agent: ${err.message}`);
        resolve(1);
      });
      child.on('exit', (c) => resolve(c ?? 1));
    });
    if (stopping) return code;
    if (code === UPDATED) continue;
    if (rollBack(dir, code)) {
      log(`The new runner agent stopped before it connected (exit ${code}): back to the files it had, and that version is not taken again.`);
      continue;
    }
    return code;
  }
}

// ---- Load samples (#534; Josh, 2026-11-11: "can we also monitor the performance impact on my desktop?") ----
// Every 30 seconds the agent posts what the PC is doing to Citadel: whole-PC CPU, memory and disk, each runner's
// share, and on Windows whether a person is there, the Hyper-V guests' share and hard restarts. It only reads.
export const SAMPLE_MS = 30_000;
const SAMPLE_LIMIT_MS = 20_000;
// Asked again this often: the event is written early in a boot, but the agent may start earlier still.
const RESTARTS_EVERY = 60;
// MSVC is looked for again every this many samples (10 minutes), so Build Tools installed later are seen without a restart (#2390).
const MSVC_EVERY = 20;

/**
 * Whether MSVC's C++ tools are on this Windows PC (#2390): Rust's Windows builds link with its link.exe, and without it Git's
 * GNU `link` answers instead ("link: extra operand"). vswhere comes with every Visual Studio and Build Tools install since 2017.
 * link.exe alone isn't enough: it also needs the Windows SDK's libs, or the link fails with LNK1181 on dbghelp.lib (caras-laptop, a
 * Build Tools install half done), so a Windows 10/11 SDK with kernel32.lib and dbghelp.lib for x64 is looked for too.
 * Null when vswhere couldn't be run, so Citadel keeps the last word it had.
 * @param {(dir: string) => string[]} [list] the SDK's version folders, for tests
 */
export async function msvcHere(run = runCommand, env = process.env, exists = existsSync, list = (dir) => readdirSync(dir)) {
  const programs = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const vswhere = join(programs, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (!exists(vswhere)) return false;
  const { code, output } = await run({ command: vswhere, args: ['-nologo', '-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'] }, env, SAMPLE_LIMIT_MS);
  if (code !== 0) return null;
  if (output.trim() === '') return false;
  // The SDK can live off its default folder (another drive, a standalone install): its installer records where.
  const reg = await run({ command: 'reg', args: ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows Kits\\Installed Roots', '/v', 'KitsRoot10', '/reg:32'] }, env, SAMPLE_LIMIT_MS);
  const recorded =
    reg.code === 0
      ? /KitsRoot10\s+REG_\w+\s+(.+)/
          .exec(reg.output)?.[1]
          .trim()
          .replace(/[\\/]+$/, '')
      : undefined;
  // A key left by an SDK since moved or removed mustn't hide one in the default folder.
  for (const root of new Set([recorded, join(programs, 'Windows Kits', '10')])) {
    const found = root ? sdkHere(join(root, 'Lib'), exists, list) : false;
    if (found !== false) return found;
  }
  return false;
}

/** Where the CI tools Citadel installs go (#2576): Godot's folder, named as its release zip is. */
export const GODOT_EXE = 'C:\\Godot\\Godot_v4.7.2-stable_mono_win64\\Godot_v4.7.2-stable_mono_win64_console.exe';

/**
 * Which of the CI tools a scheme can pick (src/ci-tools.ts, #2576) are on this Windows PC, beside MSVC's own look: the .NET 8
 * SDK (under Program Files, or a `dotnet` on SYSTEM's PATH), Godot 4.7.2 .NET (Citadel's folder, or any scheme's `GODOT=` in its
 * `<repo>.env` that names that release or says it is, #2360), and a GPU (a display device that isn't Microsoft's own, as
 * gpu.ps1 finds a test box's partition). A tool it couldn't look for is left out, so Citadel keeps its last word.
 * @param {(dir: string) => string[]} [list] a folder's names, for tests
 * @param {(file: string) => string} [read] a file's text, for tests
 */
export async function toolsHere(run = runCommand, env = process.env, exists = existsSync, list = (dir) => readdirSync(dir), read = (file) => readFileSync(file, 'utf8')) {
  /** @type {Record<string, boolean>} */
  const found = {};
  const sdks = (() => {
    try {
      return list(win32.join(env.ProgramFiles ?? 'C:\\Program Files', 'dotnet', 'sdk'));
    } catch {
      return [];
    }
  })();
  if (sdks.some((v) => v.startsWith('8.'))) found['dotnet-8'] = true;
  else {
    const r = await run({ command: 'dotnet', args: ['--list-sdks'] }, env, SAMPLE_LIMIT_MS);
    found['dotnet-8'] = r.code === 0 && r.output.split('\n').some((l) => l.trim().startsWith('8.'));
  }
  const pool = poolDir('windows', env);
  const named = [GODOT_EXE];
  try {
    for (const f of list(pool).filter((n) => n.toLowerCase().endsWith('.env'))) {
      for (const line of read(win32.join(pool, f)).split(/\r?\n/)) {
        const m = /^\s*GODOT\s*=\s*"?([^"]+?)"?\s*$/i.exec(line);
        if (m) named.push(m[1]);
      }
    }
  } catch {}
  let godot = false;
  for (const exe of new Set(named.filter((x) => exists(x)))) {
    if (/Godot_v4\.7\.2-stable_mono_/i.test(exe)) godot = true;
    else godot = /^4\.7\.2\.stable\.mono/m.test((await run({ command: exe, args: ['--version'] }, env, SAMPLE_LIMIT_MS)).output);
    if (godot) break;
  }
  found['godot-4.7.2-mono'] = godot;
  const ps = join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const gpu = await run({ command: ps, args: ['-NoProfile', '-NonInteractive', '-Command', "@(Get-PnpDevice -Class Display -PresentOnly -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -notlike 'Microsoft *' }).Count"] }, env, SAMPLE_LIMIT_MS);
  const count = Number(gpu.output.trim().split('\n').at(-1));
  if (gpu.code === 0 && Number.isInteger(count)) found.gpu = count > 0;
  return found;
}

/** Whether (null: can't tell) a Windows 10/11 SDK under `lib` (Windows Kits\10\Lib) has the x64 libs a Rust link needs (#2390). */
function sdkHere(lib, exists, list) {
  let versions;
  try {
    versions = list(lib);
  } catch (e) {
    // No Kits folder means no SDK; any other error (a locked folder) gives no word, as a vswhere failure does.
    return /** @type {{ code?: string }} */ (e).code === 'ENOENT' ? false : null;
  }
  // x64 libs: Rust's x86_64-pc-windows-msvc target. An arm64-only PC would read as no MSVC, costing only where jobs go.
  return versions.some((v) => ['kernel32.lib', 'dbghelp.lib'].every((f) => exists(join(lib, v, 'um', 'x64', f))));
}

// ---- Installing MSVC when asked (#2529; Cara, 2026-11-30: "Why cant this be done automatically like the rest of the setup is supposed to be??") ----
// The owner's click on the CI card sends { msvc_install: true }; the agent, as SYSTEM, runs install-msvc.ps1 (Microsoft's Build
// Tools installer, quiet, so no UAC prompt) outside the job lock, as it takes 10 to 30 minutes and CI goes on meanwhile.
export const MSVC_INSTALL_MS = 90 * 60_000;
export const MSVC_BEAT_MS = 60_000;
const INSTALLING_MSVC = 'installing the C++ Build Tools';

export class MsvcInstall {
  /**
   * `report(body)` tells Citadel where it stands: { state: running | done | failed, since, why?, msvc? }; `found(msvc)` gives the
   * sampler the new word.
   * @param {{ dir: string, os?: string, run?: typeof runCommand, look?: () => Promise<boolean | null>, report: (body: object) => unknown, found?: (msvc: boolean) => void, now?: () => number, log?: (line: string) => void }} opts
   */
  constructor({ dir, os = defaultOs(), run = runCommand, look = () => msvcHere(run), report, found = () => {}, now = Date.now, log = () => {} }) {
    Object.assign(this, { dir, os, run, look, report, found, now, log, last: null, beat: null });
  }

  get running() {
    return this.last?.state === 'running';
  }

  /** Sends the last state again: on each connect (a restarted Citadel forgot it) and every minute while it runs. */
  say() {
    if (this.last) void Promise.resolve(this.report(this.last)).catch(() => {});
  }

  /** Citadel's ask. A second while one runs is the same ask; resolves once the install has ended. */
  async start() {
    if (this.running) return this.say();
    const since = this.now();
    if (this.os !== 'windows') return this.end({ state: 'failed', since, why: 'only a Windows runner agent installs MSVC' });
    this.last = { state: 'running', since };
    this.say();
    this.beat = setInterval(() => this.say(), MSVC_BEAT_MS);
    this.beat.unref?.();
    this.log('Installing the C++ Build Tools, as the owner asked on the Machines page.');
    try {
      const ps = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const { code, output } = await this.run({ command: ps, args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(this.dir, 'install-msvc.ps1')] }, process.env, MSVC_INSTALL_MS);
      const said = /install-msvc: (.+)$/.exec(output.trim().split('\n').at(-1) ?? '')?.[1]?.trim();
      if (code !== 0 && code !== 3010) return this.end({ state: 'failed', since, why: redact(said ?? (output.trim().split('\n').at(-1) || `exit ${code}`)).slice(0, 300) });
      // The installer said done: the word that sends Rust builds here is msvcHere's, at once rather than in 10 minutes.
      const msvc = await this.look();
      if (msvc !== null) this.found(msvc);
      if (msvc === true) return this.end({ state: 'done', since, msvc, ...(code === 3010 ? { why: 'a restart of the PC finishes it' } : {}) });
      return this.end({ state: 'failed', since, ...(msvc === null ? {} : { msvc }), why: code === 3010 ? 'the installer wants the PC restarted before the C++ tools are found' : 'the installer said done, but the C++ tools or the Windows SDK still aren’t found' });
    } catch (err) {
      return this.end({ state: 'failed', since, why: err.message });
    }
  }

  end(last) {
    clearInterval(this.beat);
    this.beat = null;
    this.last = { ...last, at: this.now() };
    this.log(`C++ Build Tools install: ${last.state}${last.why ? `: ${last.why}` : ''}`);
    this.say();
  }
}

/** Idle and total CPU time over every core, in ms: two of these give the CPU % between them. */
export function cpuTimes(list = cpus()) {
  let idle = 0;
  let total = 0;
  for (const c of list) {
    idle += c.times.idle;
    for (const t of Object.values(c.times)) total += t;
  }
  return { idle, total };
}

/**
 * Seconds since the last keyboard or mouse input of whoever is at the PC, from quser's lines: the least idle
 * Active session. 1e6 with nobody logged on or every session disconnected; null when the lines don't read
 * (Citadel then assumes someone is there).
 */
export function personIdle(lines) {
  if (!Array.isArray(lines)) return null;
  let best = null;
  let read = 0;
  for (const line of lines) {
    const m = /\s\d+\s+(\S+)\s+(none|\.|\d+\+\d+:\d+|\d+:\d+|\d+)\s/.exec(` ${line}`);
    if (!m) continue;
    read++;
    if (!/^active$/i.test(m[1])) continue;
    const [, days, hours, mins] = /^(?:(\d+)\+)?(?:(\d+):)?(\d+)$/.exec(m[2]) ?? [];
    const idle = mins === undefined ? 0 : (Number(days ?? 0) * 1440 + Number(hours ?? 0) * 60 + Number(mins)) * 60;
    best = best === null ? idle : Math.min(best, idle);
  }
  // A header alone (or nothing) is nobody logged on; lines that are there but don't parse are a Windows in another language.
  if (best !== null) return best;
  return read || lines.filter((l) => String(l).trim()).length <= 1 ? 1e6 : null;
}

/**
 * Each runner's CPU seconds since the last look and its memory now, from a process list: a runner is a
 * Runner.Listener and everything under it. `procs` are { pid, ppid, path, cpu, mem, reaped?, cmd? }; `reaped` is the CPU
 * seconds of children that already ended and were collected (Linux's cutime + cstime). `prev` is the last look's
 * result's `seen` (null on the first, when CPU can't be told yet).
 * A tree's running total is each live process's own seconds plus its reaped children's: when a child ends its seconds
 * move from its own to its parent's reaped, so the total never drops, and a compile that began and ended between two
 * looks still counts. Windows has no reaped time, so there a runner's CPU is each process's own since the last look (one
 * that ended between looks is missed). Git Bash leaves every process it starts with a parent that has exited (#2391), so
 * a process out of every runner's tree whose exe or command line (`cmd`, sample-load.ps1) names `<dir>\_work` counts to
 * that runner, with everything under it. A Windows slot's launcher puts it in a job (#2521): the listener's `job` is that
 * job's CPU seconds, ended processes' too, and is its running total.
 */
export function runnerUse(procs, prev) {
  const kids = new Map();
  for (const p of procs) (kids.get(p.ppid) ?? kids.set(p.ppid, []).get(p.ppid)).push(p);
  const seen = new Map(procs.map((p) => [p.pid, p.cpu]));
  const totals = new Map();
  seen.totals = totals;
  const use = [];
  const done = new Set();
  const add = (r, root) => {
    const walk = [root];
    while (walk.length) {
      const p = walk.pop();
      // A pid used again can point a parent at its own child.
      if (done.has(p.pid)) continue;
      done.add(p.pid);
      r.total += p.cpu + (p.reaped ?? 0);
      r.fresh += Math.max(0, p.cpu - (prev?.get(p.pid) ?? 0));
      r.mem += p.mem;
      walk.push(...(kids.get(p.pid) ?? []));
    }
  };
  for (const root of procs) {
    // A Linux runner that updated itself runs from bin.<version>: bin is a symlink there, and /proc resolves it.
    const m = /^(.*)[\\/]bin(?:\.[\d.]+)?[\\/]Runner\.Listener(?:\.exe)?$/i.exec(root.path ?? '');
    if (!m) continue;
    const r = { dir: m[1], linux: root.reaped !== undefined, job: root.job, pid: root.pid, work: `${slashed(m[1])}/_work/`, total: 0, fresh: 0, mem: 0 };
    use.push(r);
    add(r, root);
  }
  for (const p of procs) {
    if (done.has(p.pid)) continue;
    const named = `${slashed(p.path ?? '')} ${slashed(p.cmd ?? '')}`;
    // Linux keeps its runners' trees whole (reaped time), so only Windows looks.
    const r = use.find((x) => !x.linux && named.includes(x.work));
    if (r) add(r, p);
  }
  const runners = use.map((r) => {
    // A job's total is kept by its listener's pid: a new runner's job, or a look that fell back to the walk, never
    // subtracts another count. Its first look counts only its processes' own (a job left open may hold an old total).
    const key = r.job === undefined ? r.dir : `job ${r.pid}`;
    if (r.job !== undefined) r.total = r.job;
    totals.set(key, r.total);
    const before = prev?.totals?.get(key);
    // No earlier total for this runner (it just started) counts all it has used.
    const cpu = !prev ? null : !r.linux && (r.job === undefined || before === undefined) ? r.fresh : before === undefined ? r.total : Math.max(0, r.total - before);
    return { dir: r.dir, cpu, mem: r.mem };
  });
  return { runners, seen };
}

/** A path as runnerUse compares it: lower case, forward slashes, and Git Bash's /c/ as c:/. */
const slashed = (s) =>
  s
    .toLowerCase()
    .replaceAll('\\', '/')
    .replace(/(^|[\s"'=])\/([a-z])\//g, '$1$2:/');

/** Linux's process list from /proc, as runnerUse reads it. A process that ends mid-read is skipped. */
export function linuxProcs(proc = '/proc') {
  const out = [];
  for (const name of readdirSync(proc)) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(join(proc, name, 'stat'), 'utf8');
      // The command sits in brackets and may hold spaces and brackets: the fields start after its last one.
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      let path = '';
      try {
        path = readlinkSync(join(proc, name, 'exe'));
      } catch {}
      // utime and stime in ticks of 1/100 s, rss in 4 KB pages: what every Linux the runners use has.
      out.push({ pid: Number(name), ppid: Number(f[1]), path, cpu: (Number(f[11]) + Number(f[12])) / 100, mem: Number(f[21]) * 4096, reaped: (Number(f[13]) + Number(f[14])) / 100 });
    } catch {}
  }
  return out;
}

/** A runner folder's name and repo on GitHub, from the .runner file its setup wrote; just the folder if it doesn't read. */
function runnerIdentity(dir, read = readFileSync) {
  try {
    // A one-job runner's .runner, from GitHub's just-in-time config, spells its keys AgentName and GitHubUrl.
    const conf = Object.fromEntries(Object.entries(JSON.parse(String(read(join(dir, '.runner'), 'utf8')).replace(/^\uFEFF/, ''))).map(([k, v]) => [k.toLowerCase(), v]));
    return {
      name: String(conf.agentname ?? ''),
      repo: String(conf.githuburl ?? '')
        .replace(/^https:\/\/github\.com\//i, '')
        .toLowerCase(),
    };
  } catch {
    return { name: '', repo: '' };
  }
}

/** Takes samples: it remembers the last look, so each sample's percentages cover the time since the one before. */
export class Sampler {
  constructor({ os = defaultOs(), dir, run = runCommand, identity = runnerIdentity, now = Date.now, times = cpuTimes, procs = linuxProcs, msvc = () => msvcHere(run), tools = () => toolsHere(run) } = {}) {
    Object.assign(this, { os, dir, run, identity, now, times, procs, msvcLook: msvc, msvc: null, toolsLook: tools, tools: null, last: null, count: 0, names: new Map() });
  }

  /** What only the platform can say: the process list, and on Windows the rest of sample-load.ps1's line. */
  async platform() {
    if (this.os === 'linux') {
      let pressure = null;
      try {
        pressure = Number(/some avg10=\S+ avg60=([\d.]+)/.exec(readFileSync('/proc/pressure/cpu', 'utf8'))?.[1] ?? NaN);
      } catch {}
      return { procs: this.procs(), pressure: Number.isFinite(pressure) ? pressure : null };
    }
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(this.dir, 'sample-load.ps1')];
    // From the second look on: the first gives no sample to carry them (take), and a PC just back from a crash should say so at once.
    if (this.count % RESTARTS_EVERY === 1) args.push('-Restarts');
    const { code, output } = await this.run({ command: join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args }, process.env, SAMPLE_LIMIT_MS);
    if (code !== 0) throw new Error(`sample-load.ps1 ended with exit ${code}: ${output.split('\n').at(-1)}`);
    const raw = JSON.parse(output.split('\n').at(-1));
    const jobs = new Map((raw.jobs ?? []).filter(Array.isArray));
    if (this.count % MSVC_EVERY === 1) {
      this.msvc = (await this.msvcLook()) ?? this.msvc;
      // The CI tools' look (#2576) on the same clock; a failed look keeps the last word.
      const got = await this.toolsLook().catch(() => ({}));
      if (Object.keys(got).length) this.tools = { ...this.tools, ...got }; // a failed look keeps the last word rather than sending none
    }
    return {
      ...(this.msvc === null ? {} : { msvc: this.msvc }),
      ...(this.tools === null ? {} : { tools: this.tools }),
      procs: (raw.procs ?? []).map(([pid, ppid, path, cpu, mem, cmd]) => ({ pid, ppid, path, cpu, mem, ...(cmd ? { cmd } : {}), ...(jobs.has(pid) ? { job: jobs.get(pid) } : {}) })),
      queue: raw.queue ?? null,
      idle_sec: personIdle(raw.quser),
      hv: raw.hv ?? null,
      temp: raw.temp ?? null,
      ...(Array.isArray(raw.restarts) ? { restarts: raw.restarts } : {}),
    };
  }

  /** One sample, or null on the first look of the CPU clock (there is nothing to compare with yet). */
  async take() {
    const { procs, ...rest } = await this.platform();
    this.count++;
    const at = this.now();
    const times = this.times();
    const cores = cpus().length || 1;
    const { runners, seen } = runnerUse(procs, this.last?.seen ?? null);
    const last = this.last;
    this.last = { at, times, seen };
    if (!last || at <= last.at) return null;
    const total = times.total - last.times.total;
    let disk = {};
    try {
      const fs = statfsSync(this.dir);
      disk = { disk_total: fs.blocks * fs.bsize, disk_free: fs.bavail * fs.bsize };
    } catch {}
    return {
      at,
      host: hostname(),
      os: this.os,
      cores,
      cpu: total > 0 ? Math.round((1 - (times.idle - last.times.idle) / total) * 1000) / 10 : 0,
      mem_total: totalmem(),
      mem_free: freemem(),
      ...disk,
      ...rest,
      runners: runners.map((r) => {
        if (!this.names.has(r.dir)) this.names.set(r.dir, this.identity(r.dir));
        // Its share of the whole PC: CPU seconds used, over the seconds every core had.
        return { ...this.names.get(r.dir), dir: r.dir, cpu: Math.round((r.cpu / (((at - last.at) / 1000) * cores)) * 1000) / 10, mem: r.mem };
      }),
    };
  }
}

// ---- Standing runners retired (runner pool P7, #2426; specs/one-runner-pool.md section 8) ----
// Runners are one-job slots now: the standing runner services, their add and remove scripts, keep-runners.ps1 with
// its low priority and ship squeeze, runners asleep, caps.json and the Linux slice's CPU quota are gone (the owner's
// limit on the Machines page decides starts). A PC installed before keeps their files and its slice's quota until
// the agent's first connect on this version clears them.
/** The files of the retired rules an older install or agent left in the agent's folder. */
export const RETIRED_FILES = ['caps.json', 'asleep.json', 'slept.json', 'ships.json', 'keep-runners.ps1', 'add-runner.ps1', 'add-runner.sh', 'remove-runner.ps1', 'remove-runner.sh', 'start-runner.ps1'];
/** The one-job runners' slice on Linux (runner-slot.sh puts each slot's unit in it); install-runner-agent.sh used to cap it. */
export const SLICE = 'citadel-runners.slice';

/**
 * Deletes the retired files from `dir`, each on its own: one that won't go is logged and the rest still go.
 * @param {string} dir
 * @param {(line: string) => void} [log]
 * @returns {string[]} the ones it deleted
 */
export function dropRetired(dir, log = () => {}) {
  const gone = [];
  for (const n of RETIRED_FILES) {
    const file = join(dir, n);
    try {
      if (!existsSync(file)) continue;
      rmSync(file);
      gone.push(n);
    } catch (err) {
      log(`Couldn't delete the retired ${n}: ${err.message}`);
    }
  }
  if (gone.length) log(`Deleted the retired standing-runner files: ${gone.join(', ')}.`);
  return gone;
}

/**
 * Plain Linux: lifts the CPU quota an older install put on the slice (its unit file) and an older agent set at runtime
 * (caps.json's share), so slots run uncapped from now on, this boot and the next. Nothing to do once the file has none.
 * @param {{ run?: (cmd: { command: string, args: string[] }, env: NodeJS.ProcessEnv, limitMs?: number) => Promise<{ code: number, output: string }>, units?: string, log?: (line: string) => void }} [opts]
 * @returns {Promise<boolean>} whether it lifted one
 */
export async function clearSliceQuota({ run = runCommand, units = '/etc/systemd/system', log = () => {} } = {}) {
  const file = join(units, SLICE);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  if (!/^CPUQuota=/m.test(text)) return false;
  // Live first: a failure leaves the file as it was, so the next start tries again.
  const live = await run({ command: 'systemctl', args: ['set-property', '--runtime', SLICE, 'CPUQuota='] }, process.env, 30_000);
  if (live.code !== 0) {
    log(`Couldn't lift the retired CPU cap on ${SLICE}: ${live.output.split('\n').at(-1)}`);
    return false;
  }
  writeFileSync(file, text.replace(/^CPUQuota=.*\n?/gm, '').replace('Description=Citadel CI runners, capped together', 'Description=Citadel CI runners'));
  const reload = await run({ command: 'systemctl', args: ['daemon-reload'] }, process.env, 60_000);
  if (reload.code !== 0) log(`Lifted the CPU cap on ${SLICE}, but systemd didn't reload: ${reload.output.split('\n').at(-1)}`);
  else log(`Lifted the retired CPU cap on ${SLICE}: the owner's limit on the Machines page decides starts now.`);
  return true;
}

// Up to this much more on every wait before connecting again (#2430, as machine-agent.mjs), so a fleet doesn't dial at once.
const JITTER_S = 10;
// After Citadel said it is restarting: dial again at once, then every 1-3 s for this long, with no backoff.
const RESTART_FAST_MS = 2 * 60_000;

/**
 * Seconds to wait before connecting again (#2430): replaced, backing off, or fast while Citadel restarts; plus jitter.
 * @param {{ err?: { replaced?: boolean } | null, retry: number, fastUntil?: number, now?: number, random?: () => number }} o
 */
export function reconnectWait({ err = null, retry, fastUntil = 0, now = Date.now(), random = Math.random }) {
  if (err?.replaced) return 600 + random() * JITTER_S;
  if (now < fastUntil) return retry === 0 ? random() : 1 + random() * 2;
  return Math.min(60, 2 ** retry) + random() * JITTER_S;
}

/** Server-sent events from a fetch body, one parsed JSON message per event. */
async function* events(body) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, end);
      buf = buf.slice(end + 2);
      const data = block
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n');
      if (data) yield JSON.parse(data);
    }
  }
}

async function main() {
  const opts = process.argv.slice(2);
  const option = (name) => {
    const i = opts.indexOf(name);
    return i < 0 ? null : opts.splice(i, 2)[1];
  };
  const flag = (name) => {
    const i = opts.indexOf(name);
    if (i >= 0) opts.splice(i, 1);
    return i >= 0;
  };
  const dir = dirname(realpathSync(process.argv[1]));
  // The task's or service's own process (#2310): it runs the agent and starts it again on its new files.
  if (flag('--supervise')) {
    const logAt = opts.indexOf('--log') >= 0 ? opts[opts.indexOf('--log') + 1] : null;
    const say = (line) => {
      console.log(line);
      if (logAt)
        try {
          appendFileSync(logAt, `${new Date().toISOString()} ${line}\n`);
        } catch {}
    };
    process.exit(await supervise(opts, { dir, log: say }));
  }
  const supervised = flag('--supervised');
  const tokenFile = option('--token-file');
  const logFile = option('--log');
  // Tests run a Windows agent on Linux; nothing else passes it.
  const os = option('--os') ?? defaultOs();
  // Tests sample faster than every 30 seconds; nothing else passes it.
  const sampleMs = Number(option('--sample-ms')) || SAMPLE_MS;
  if (os !== 'linux' && os !== 'windows') {
    console.error('--os is linux or windows');
    process.exit(2);
  }
  const [appUrl] = opts;
  if (!appUrl || !tokenFile) {
    console.error('Usage: node runner-agent.mjs <machines url> --token-file <file> [--log <file>] [--os linux|windows]');
    process.exit(2);
  }
  const token = readFileSync(tokenFile, 'utf8').trim();
  const log = (...a) => {
    const line = `${new Date().toISOString()} ${a.join(' ')}`;
    console.log(line);
    if (logFile)
      try {
        appendFileSync(logFile, `${line}\n`);
      } catch {}
  };
  const auth = { Authorization: `Bearer ${token}` };
  const jobs = new JobRunner({ dir, appUrl, token, log, os });

  async function answer(raw) {
    const reply = await jobs.handle(raw);
    try {
      const res = await fetch(new URL('/api/machines/runner-result', appUrl), { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(reply) });
      if (!res.ok) log(`Citadel didn't take the answer to job ${reply.id}: ${res.status}`);
    } catch (err) {
      log(`Couldn't send the answer to job ${reply.id}: ${err.message}`);
    }
  }

  // Load samples (#534) go out on their own clock, whatever the stream to Citadel is doing; a failure is said once
  // until one gets through, and never touches a job.
  // One-job runner slots (P2): reports go to Citadel in order; one it refused for good (a scheme gone) is dropped.
  const slots = new SlotWatch({
    jobs,
    log,
    post: async (body) => {
      try {
        const res = await fetch(new URL('/api/machines/runner-slot', appUrl), { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (res.ok) return true;
        log(`Citadel didn't take slot ${body.slot}'s ${body.event} report: ${res.status}`);
        return res.status === 400 || res.status === 404;
      } catch (err) {
        log(`Couldn't send slot ${body.slot}'s ${body.event} report: ${err.message}`);
        return false;
      }
    },
  });
  setInterval(() => slots.tick().catch((err) => log(`Slot watch failed: ${err.message}`)), SLOT_TICK_MS);
  // Its pool folder measured every 30 minutes and held to Citadel's disk budget (friends' PCs F3).
  const disk = new DiskBudget({ jobs, slots, os, log });
  setInterval(() => void disk.tick(), SLOT_TICK_MS);
  const updater = new SelfUpdate({
    jobs,
    slots,
    supervised,
    log,
    report: async (body) => {
      try {
        const res = await fetch(new URL('/api/machines/runner-update', appUrl), { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (!res.ok) log(`Citadel didn't take the update's state: ${res.status}`);
        return res.ok;
      } catch (err) {
        log(`Couldn't send the update's state: ${err.message}`);
        return false;
      }
    },
  });
  setInterval(() => updater.check().catch((err) => log(`Update check failed: ${err.message}`)), UPDATE_TICK_MS);
  const sampler = new Sampler({ os, dir: jobs.dir });
  // The C++ Build Tools install its owner asked for (#2529): its state goes to Citadel as it changes, and every minute while it runs.
  const install = new MsvcInstall({
    dir,
    os,
    log,
    found: (msvc) => (sampler.msvc = msvc),
    report: async (body) => {
      try {
        const res = await fetch(new URL('/api/machines/runner-msvc', appUrl), { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (!res.ok) log(`Citadel didn't take the C++ Build Tools install's state: ${res.status}`);
      } catch (err) {
        log(`Couldn't send the C++ Build Tools install's state: ${err.message}`);
      }
    },
  });
  updater.install = install;
  let sampleError = '';
  const sample = async () => {
    try {
      const body = await sampler.take();
      if (body) {
        // What its pool folder held at the last measure (friends' PCs F3): Citadel's disk total on the CI card counts it.
        if (disk.bytes !== null) body.pool_bytes = disk.bytes;
        const cut = disk.cuts();
        if (cut.length) body.pool_cut = cut;
        const res = await fetch(new URL('/api/machines/runner-load', appUrl), { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (!res.ok) throw new Error(`Citadel answered ${res.status}`);
      }
      if (sampleError) log('Load samples are getting through again.');
      sampleError = '';
    } catch (err) {
      if (err.message !== sampleError) log(`Couldn't send a load sample (said once): ${err.message}`);
      sampleError = err.message;
    }
    setTimeout(sample, sampleMs).unref();
  };
  sample();
  // Its supervisor's pipe closes when that process is gone (the task ended, killed): this one goes too, or two would run.
  if (supervised)
    process.once('disconnect', () => {
      log('Its supervisor ended: stopping.');
      process.exit(0);
    });
  let retry = 0;
  let fastUntil = 0;
  let sliceCleared = false;
  for (;;) {
    try {
      slots.pool(false); // Citadel's flag follows its hello
      const url = new URL('/api/machines/connect', appUrl);
      url.searchParams.set('host', hostname());
      url.searchParams.set('command', 'citadel runner agent');
      url.searchParams.set('kind', 'runners');
      // Which runners it starts (#510): Citadel sends Linux asks only to a Linux agent.
      url.searchParams.set('os', os);
      // It updates itself (#2310), which only a supervised one can: a Citadel that sees no update=1 shows the row's update line.
      if (supervised) url.searchParams.set('update', '1');
      const res = await fetch(url, { headers: { ...auth, Accept: 'text/event-stream' } });
      if (res.status === 401 || res.status === 403) {
        log(`Citadel refused this agent (${res.status}): ${(await res.json().catch(() => ({}))).error ?? ''} Make a new token on the Machines page and install again.`);
        process.exit(1);
      }
      if (!res.ok) throw new Error(`Citadel answered ${res.status}`);
      for await (const msg of events(res.body)) {
        if (msg.hello) {
          log(`Connected to ${new URL(appUrl).host} as "${msg.hello}": lists ${os === 'linux' ? 'Linux ' : ''}CI runners and starts one-job ones when Citadel asks.`);
          retry = 0;
          updater.connected();
          install.say();
          if (os === 'linux' && !sliceCleared) {
            sliceCleared = true;
            clearSliceQuota({ log }).catch((err) => log(`Couldn't lift the retired CPU cap: ${err.message}`));
          }
        } else if (msg.files) {
          updater.want(msg.files).catch((err) => log(`Update failed: ${err.message}`));
        } else if (msg.replaced) {
          // Another agent took over with this token: trying again at once would drop it, and it this one, forever.
          throw Object.assign(new Error(`another agent connected with this machine's token, from ${msg.by || 'another computer'}; run only one`), { replaced: true });
        } else if (msg.restarting) {
          // Citadel is restarting (#2430, as machine-agent.mjs): the connection drops in a moment, the next server is up in seconds.
          fastUntil = Date.now() + RESTART_FAST_MS;
        } else if (msg.runners) {
          answer(msg.runners);
        } else if (msg.msvc_install === true) {
          install.start().catch((err) => log(`C++ Build Tools install failed: ${err.message}`));
        } else if (msg.disk) {
          disk.set(msg.disk);
        } else if (typeof msg.pool === 'boolean') {
          slots.pool(msg.pool);
        }
      }
      throw new Error('the connection closed');
    } catch (err) {
      const wait = reconnectWait({ err, retry: err.replaced ? retry : retry++, fastUntil });
      log(`Disconnected: ${err.message}. Retrying in ${Math.round(wait)}s.`);
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
  }
}

// Run as a program, not when a test imports it.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
