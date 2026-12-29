#!/usr/bin/env node
// Flaky tests' repeat runs in a Claude Code cloud session (#2187, src/cloud-flakes.ts), off perigee's CPU. Run it from a
// minion's turn: the session starts on that turn's own login (sender pays) and draws on that person's plan, about $0.50 for
// each 20 minutes it runs. It takes minutes: run it as a background command in your turn and wait with `citadel-wait pid`.
// Not under `citadel-job`, which leaves out your Claude login and your turn's token: there it refuses.
//
//   tools/cloud-flake.ts proof <test file>... [--copies 10] [--batches 1] [--seconds <one run alone, s>]
//       Your flake proof: each file's batches of <copies> at once under load (tools/flake-proof.sh's shape), all in ONE session
//       (ON_GITHUB's, src/cloud-flakes.ts, on GitHub's own runners instead, a job per batch),
//       on your branch's committed tip (pushed to a scratch branch for it, deleted after). Exits 0 when every batch was clean.
//       It runs at home instead (tools/burn-in.sh, a heavy slot, at most 4 copies) when you have no cloud setup (no `claude`,
//       a repo not on GitHub, CITADEL_CLOUD=0, Citadel's cloud helpers switch off (an admin's, off by default), or a session
//       that won't start: your claude.ai account needs GitHub connected),
//       for a file whose batch won't fit a 25-minute step (by --seconds: one run alone × copies / 2), and for a file the cloud
//       stopped at its step limit or skipped a test on (a tool the VM lacks: it proves nothing there).
//       A clean cloud proof is your own evidence; the fix's held proof is still flake-proof.yml (the Test health tab's count).
//   tools/cloud-flake.ts sweep [--files 10] [--copies 10] [--no-post]
//       The nightly sweep (a schedule's minion runs it): the scheme's flakiest files of 14 days, one batch each, on main's tip
//       on GitHub; the night (results, sessions × minutes, its cost) goes to the Test health tab, and each flaky file there
//       becomes a cloud sighting, marked cloud-only, which never refuses a ship or starts a fix minion. Exits 1 when a
//       picked file came back with no result (the night says which). While the cloud helpers switch is off it runs nothing.
//       A file that can't run on the VM (ON_GITHUB, src/cloud-flakes.ts) gets its batch on GitHub's own runners, beside the session.
//       It prints a line as each batch comes back and ends by itself within 25 minutes, posting what came back by then, cut short.
//
// The session runs tools/cloud-flake-vm.sh's steps, each under 25 minutes, and pushes its results to a cloud/ branch, which
// src/cloud-turn.mjs (the same driver a cloud turn uses) reads back and deletes. Citadel's repo only: the VM script runs node tests.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLOUD, cloudBranch } from '../src/cloud-pool.ts';
import { cloudCostUsd, HELPERS_OFF, ON_GITHUB, readNight, SWEEP, type SweepFile } from '../src/cloud-flakes.ts';
import { githubRepo } from '../src/github.ts';
import { jsonLines } from '../src/json-lines.ts';

const tools = dirname(fileURLToPath(import.meta.url));
const repo = join(tools, '..');
/** The longest a batch may run on the VM: the 30-minute default on one background command, less a margin. Not CLOUD.stepMinutes'
 * 2 hours: a foreground command moved to the background at 10 minutes is never given a longer timeout. */
const STEP_MIN = 25;
const STEP_S = STEP_MIN * 60;
/** A sweep's whole run, from start to posting: under the same 30-minute background limit, so a night always gets posted (#2560:
 * the Nov 30 and Dec 1 sweeps were killed past it with every batch still on the VM). The VM starts no batch past it, less a margin
 * for the last push; whatever came back by then is the night, cut short. CLOUD_FLAKE_MINUTES sets it, for a try. */
const SWEEP_MIN = 25;
const VM_MARGIN_S = 150;
/** How often the driver reads a session with no push yet for a printed result, and how long one read may take (the screen takes about 100 s to draw). */
const IDLE_MIN = 8;
const READ_S = 150;
/** When the VM stops starting batches (epoch seconds): the deadline less the margin. */
const vmUntil = (deadline: number) => Math.floor(deadline / 1000) - VM_MARGIN_S;

export interface Plan {
  /** The scheme's repo on GitHub, `owner/name`: the session's clone gets it as `origin` when it has none. */
  repo: string;
  ref: string;
  steps: string[];
  branch: string;
  /** The VM pushes each batch's results so far here (a sweep's). */
  beat?: string;
  /** When to stop waiting and collect `beat` (epoch ms). */
  deadline?: number;
}

/**
 * What the session is told to run: fetch the ref, set up, one batch a step, push. The first step names `origin` when the VM's
 * clone has none (#2645: from 2026-12-02 it had no remote at all, so the fetch and every push failed and two nights' batches
 * ran and never came home); the VM reaches GitHub by URL with its own token.
 */
export function sessionText(p: Plan, nodeMajor: string): string {
  if (!/^[\w.-]+\/[\w.-]+$/.test(p.repo)) throw new Error(`not a GitHub repo (owner/name): ${p.repo}`);
  const origin = `git remote get-url origin >/dev/null 2>&1 || git remote add origin https://github.com/${p.repo}.git`;
  const cmds = [`${origin}; git fetch -q --depth=1 origin ${p.ref} && git checkout -q --detach FETCH_HEAD`, `bash tools/cloud-flake-vm.sh setup ${nodeMajor}`, ...p.steps, `bash tools/cloud-flake-vm.sh finish ${p.branch}${p.deadline ? ` ${vmUntil(p.deadline)}` : ''}`];
  return [
    "You are a test runner for Citadel, a web app that runs Claude Code sessions. Run these shell commands from the repo's root, one at a time, in order, and nothing else. Don't read, fix or investigate code or a failure: a failing test run is the result being measured, so go on to the next command.",
    `Run each in the foreground with a 10-minute timeout; one still running then, wait for in the background (none takes over ${STEP_MIN} minutes).`,
    cmds.map((c, i) => `${i + 1}. \`${c}\``).join('\n'),
    'After the last one, stop. If it printed a CITADEL-RESULT-BEGIN line, repeat everything from that line to CITADEL-RESULT-END as your last message.',
  ].join('\n\n');
}

/** A batch's step for the VM. Paths are checked first: they go into a shell command. */
export function batchStep(file: string, copies: number, beat?: { branch: string; deadline: number }): string {
  if (!/^[A-Za-z0-9_./-]+\.test\.[cm]?[jt]s$/.test(file) || file.split('/').includes('..')) throw new Error(`not a test file path: ${file}`);
  if (beat && !/^cloud\/[A-Za-z0-9_.-]+$/.test(beat.branch)) throw new Error(`not a cloud branch: ${beat.branch}`);
  return `bash tools/cloud-flake-vm.sh run ${file} ${copies}${beat ? ` ${beat.branch} ${vmUntil(beat.deadline)}` : ''}`;
}

/** Whether a file's batch fits one step, from one run alone: copies at once on 4 vCPU beside 2 load burners run about two at a time. */
export const fits = (seconds: number | null, copies: number) => seconds == null || (seconds * copies) / 2 <= STEP_S;

/** The batches a session sent back (its flake.jsonl), each line checked as the server checks a night's. */
export function readBatches(text: string): SweepFile[] {
  const rows = text
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l) as unknown;
      } catch {
        return null;
      }
    });
  const night = readNight({ sessions: 1, minutes: 0, files: rows.filter(Boolean) }, null, 0);
  if (typeof night === 'string') throw new Error(`the session's results don't read: ${night}`);
  return night.files;
}

/**
 * The batches in the VM script's printed reply (`finish`'s "Cloud flake run at <sha>:" and a line a file), for a session whose
 * pushes failed: its result then comes home only as text, read off the session (src/cloud-turn.mjs's teleport read-back), with
 * no flake.jsonl, so a batch has no detail. Null when the text is not that reply or names no batch.
 */
export function replyBatches(reply: string): SweepFile[] | null {
  // Read with every space gone: the screen it is read off can wrap a line anywhere, and nothing in a line has a space of its own.
  const lines = reply.split('\n').map((l) => l.replace(/\s+/g, ''));
  if (!/^Cloudflakerunat/.test(lines[0])) return null;
  const rows = lines.flatMap((l) => {
    const m = /^-(.+?):([a-z]+),(\d+)of(\d+)failed,(\d+)s$/.exec(l);
    return m ? [{ file: m[1], verdict: m[2], failed: +m[3], copies: +m[4], seconds: +m[5], detail: '' }] : [];
  });
  const night = readNight({ sessions: 1, minutes: 0, files: rows }, null, 0);
  return typeof night === 'string' || !night.files.length ? null : night.files;
}

export interface Ran {
  batches: SweepFile[] | null;
  /** Cut short at the deadline: `batches` are the ones pushed to the progress branch by then. */
  cut?: boolean;
  /** The batches were read off the session's printed result: none of its pushes arrived. */
  readBack?: boolean;
  started: boolean;
  minutes: number;
  error: string | null;
  sha: string | null;
}

/** No session: every file runs on GitHub's runners. */
const NO_SESSION: Ran = { batches: [], started: false, minutes: 0, sha: null, error: null };

/** Run one session to its result through src/cloud-turn.mjs. */
async function session(p: Plan): Promise<Ran> {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'cloud-flake-'));
  const job = {
    claude: 'claude',
    cwd: repo,
    branch: p.branch,
    session: null,
    sha: null,
    text: sessionText(p, process.versions.node.split('.')[0]),
    files: join(dir, 'files'),
    model: 'sonnet',
    effort: 'low',
    cost: CLOUD.costUsd.start,
    limitMs: (15 + p.steps.length * STEP_MIN) * 60_000,
    pollMs: CLOUD.pollMs,
    startMs: CLOUD.startMs,
    beat: p.beat ?? null,
    // A session whose pushes fail has only its printed result: the driver looks for one every IDLE_MIN, and at its end below.
    idleMs: IDLE_MIN * 60_000,
    teleportMs: READ_S * 1000,
    cards: false,
  };
  writeFileSync(join(dir, 'job.json'), JSON.stringify(job));
  const began = Date.now();
  let started = false;
  let id: string | null = null;
  let result: { is_error?: boolean; result?: string } | null = null;
  const child = spawn(process.execPath, [join(repo, 'src', 'cloud-turn.mjs'), join(dir, 'job.json')], { cwd: repo, stdio: ['ignore', 'pipe', 'inherit'] });
  jsonLines<{ type?: string; subtype?: string; session?: string; url?: string; is_error?: boolean; result?: string; message?: { content?: { text?: string }[] } }>(child.stdout, (ev) => {
    if (ev.type === 'system' && ev.subtype === 'cloud' && ev.session && !started) {
      started = true;
      id = ev.session;
      console.log(`cloud-flake: session ${ev.url ?? ev.session}, results on ${p.branch}`);
    } else if (ev.type === 'system' && ev.subtype === 'cloud_progress' && typeof (ev as { text?: unknown }).text === 'string') {
      console.log(`cloud-flake: batch back at ${((Date.now() - began) / 60_000).toFixed(1)} min: ${(ev as { text: string }).text.split('\n')[0]}`);
    } else if (ev.type === 'assistant') {
      for (const c of ev.message?.content ?? []) if (c.text) console.log(`cloud-flake: ${c.text.split('\n')[0].slice(0, 300)}`);
    } else if (ev.type === 'result') result = ev;
  });
  const stop = () => child.kill('SIGTERM');
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  let cut = false;
  const timer = p.deadline
    ? setTimeout(
        () => {
          cut = true;
          console.log(`cloud-flake: the sweep's deadline: no more waiting; collecting what came back on ${p.beat}`);
          stop();
        },
        Math.max(0, p.deadline - Date.now()),
      )
    : null;
  await new Promise((r) => child.once('exit', r));
  if (timer) clearTimeout(timer);
  const minutes = (Date.now() - began) / 60_000;
  const file = join(dir, 'files', 'flake.jsonl');
  try {
    const r = result as { is_error?: boolean; result?: string } | null;
    let batches = existsSync(file) ? readBatches(readFileSync(file, 'utf8')) : null;
    let sha = /Cloud flake run at ([0-9a-f]{40})/.exec(r?.result ?? '')?.[1] ?? null;
    if (!batches && p.beat) {
      const got = io.collect(p.beat);
      if (got) [batches, sha] = [readBatches(got.text), got.sha];
    }
    // No push arrived: the result the session printed, which the driver read (its reply) or, cut off at the deadline, is read here.
    let readBack = false;
    if (!batches) {
      const reply = r && !r.is_error ? (r.result ?? '') : cut && id ? await io.readBack(job, id) : '';
      batches = replyBatches(reply);
      readBack = !!batches;
      sha = /^Cloudflakerunat([0-9a-f]{40}):/.exec(reply.split('\n')[0].replace(/\s+/g, ''))?.[1] ?? sha;
    }
    if (cut) return { batches, started: started || !!batches, minutes, sha, cut, readBack, error: batches ? null : 'no batch came back before the deadline' };
    return { batches, started: started || !!batches, minutes, sha, readBack, error: batches ? null : (r?.result ?? 'the session ended with no result').slice(0, 600) };
  } finally {
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
}

const gitIn = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const git = (...args: string[]) => gitIn(repo, ...args);

/** The results a session pushed to its progress branch so far, and the sha they ran at (its tip's parent); the branch is then deleted. */
export function collect(beat: string, cwd = repo): { text: string; sha: string } | null {
  const git = (...args: string[]) => gitIn(cwd, ...args);
  const ref = `refs/citadel-cloud/${beat}`;
  try {
    git('fetch', '-q', 'origin', `+refs/heads/${beat}:${ref}`);
  } catch {
    return null; // no batch pushed
  }
  try {
    return { text: git('show', `${ref}:.citadel/out/flake.jsonl`), sha: git('rev-parse', `${ref}^`) };
  } catch {
    return null;
  } finally {
    try {
      git('update-ref', '-d', ref);
      git('push', '-q', 'origin', '--delete', beat);
    } catch (err) {
      console.log(`cloud-flake: couldn't delete ${beat}: ${(err as Error).message}`);
    }
  }
}

/** Why this turn can't use the cloud at all, or null. */
function noCloud(): string | null {
  if (process.env.CITADEL_CLOUD === '0') return 'CITADEL_CLOUD=0';
  if (process.env.CITADEL_JOB) throw new Error("run it as a background command in your turn, not under citadel-job, which leaves out your Claude login (a session there would run on someone else's) and your turn's token");
  if (spawnSync('sh', ['-c', 'command -v claude'], { stdio: 'ignore' }).status !== 0) return 'no claude CLI here';
  if (!githubRepo(git('remote', 'get-url', 'origin'))) return "this repo's origin isn't on GitHub, where a session clones it";
  return null;
}

/**
 * Why Citadel's cloud helpers switch keeps this run at home (HELPERS_SWITCH, src/cloud-flakes.ts: off unless an admin set it on;
 * Cara, 2026-11-27, "Ship dark, switch off"), or null when it's on. A minion's turn asks the server; outside one (a person by
 * hand) there's no switch to read, so it's off. `failed`: the switch couldn't be read, so it counts as off.
 */
export async function helpersOff(read = () => api('cloud-helpers/switch')): Promise<{ why: string; failed: boolean } | null> {
  if (!process.env.COORDINATOR_API || !process.env.COORDINATOR_TICKET) return { why: "outside a minion's turn there's no cloud helpers switch to read", failed: false };
  try {
    return ((await read()) as { on?: unknown }).on === true ? null : { why: HELPERS_OFF, failed: false };
  } catch (err) {
    return { why: `couldn't read the cloud helpers switch: ${(err as Error).message}`, failed: true };
  }
}

/** What starts or touches a cloud run, swapped out by tests (test/cloud-flakes.test.ts: none of it may run while the switch is off). */
export const io = {
  noCloud: () => noCloud(),
  repo: () => githubRepo(git('remote', 'get-url', 'origin')) ?? '',
  helpersOff: () => helpersOff(),
  home: (files: string[], copies: number, why: string) => home(files, copies, why),
  push: (src: string) => git('push', '-q', 'origin', `HEAD:refs/heads/${src}`),
  drop: (src: string) => git('push', '-q', 'origin', '--delete', src),
  start: (p: Plan) => session(p),
  collect: (beat: string) => collect(beat),
  /** The reply a session printed, read off it (teleport, in a throwaway clone); '' when it printed none. */
  readBack: async (job: import('../src/cloud-turn.mjs').CloudJob, id: string) => {
    console.log(`cloud-flake: no push arrived from the session: reading the result it printed (up to ${READ_S} s)`);
    const { teleport } = await import('../src/cloud-turn.mjs');
    const back = await teleport(job, id).catch((err: unknown) => console.log(`cloud-flake: the read failed: ${err instanceof Error ? err.message : String(err)}`));
    return back?.result?.reply ?? '';
  },
  github: (file: string, copies: number, deadline: number, ref: string) => onGithub(file, copies, deadline, ref),
  /** The files to sweep: the scheme's flakiest (or CLOUD_FLAKE_PICKS, comma-separated, for a try), those on the ref's tip. */
  picks: async (n: number, ref: string) => {
    git('fetch', '-q', 'origin', ref);
    const onMain = new Set(git('ls-tree', '-r', '--name-only', 'FETCH_HEAD', 'test').split('\n'));
    const listed = process.env.CLOUD_FLAKE_PICKS?.split(',').filter(Boolean);
    return (listed ?? ((await api(`cloud-sweep/picks?n=${n}`)) as { files: string[] }).files).filter((f) => onMain.has(f));
  },
  post: async (night: unknown) => (await api('cloud-sweep', night)) as { sightings: number },
  now: () => Date.now(),
};

/** A file's batch on GitHub's own runners, on `ref`'s tip as the session's are, judged there by the VM's script; none when it didn't come back by the deadline. It never runs on perigee: citadel-heavy falls back to it when no runner takes the job. */
export async function onGithub(file: string, copies: number, deadline: number, ref: string, heavy = join(tools, 'citadel-heavy')): Promise<SweepFile[]> {
  const cmd = `[ -n "\${GITHUB_ACTIONS:-}" ] || { echo "cloud-flake: no GitHub runner took it"; exit 69; }; git fetch -q --depth=1 origin ${ref} && git checkout -q --detach FETCH_HEAD && ${batchStep(file, copies)} '' ${vmUntil(deadline)} && tail -n 1 .citadel/out/flake.jsonl`;
  const child = spawn(heavy, ['bash', '-c', cmd], { cwd: repo, stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, CITADEL_HEAVY_GITHUB: '1', CITADEL_HEAVY_JUDGE: '0' } });
  // Its heavy-ci.ts sees its caller gone and cancels the GitHub run.
  const stop = () => child.kill('SIGTERM');
  process.once('SIGTERM', stop).once('SIGINT', stop);
  const late = setTimeout(stop, Math.max(0, deadline - Date.now()));
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (s: string) => (out += s));
  await new Promise<void>((done) => child.once('error', () => done()).once('close', () => done()));
  clearTimeout(late);
  process.off('SIGTERM', stop).off('SIGINT', stop);
  // Only the batch's own line: the runner's other output may hold JSON too.
  const got = readBatches(
    out
      .split('\n')
      .filter((l) => l.startsWith(`{"file":"${file}"`))
      .join('\n'),
  );
  if (!got.length) console.log(`cloud-flake: ${file}: no result from GitHub's runners${out.trim() ? `:\n${out.trim().slice(-1500)}` : ''}`);
  return got;
}

function home(files: string[], copies: number, why: string): boolean {
  let ok = true;
  for (const f of files) {
    const n = Math.min(copies, 4);
    console.log(`cloud-flake: ${f} runs at home (${why}): tools/burn-in.sh ${f} ${n}`);
    ok = spawnSync(join(tools, 'burn-in.sh'), [f, String(n)], { cwd: repo, stdio: 'inherit' }).status === 0 && ok;
  }
  return ok;
}

const line = (b: SweepFile) => `cloud-flake: ${b.file}: ${b.verdict}, ${b.failed} of ${b.copies} copies failed, ${b.seconds} s${b.verdict !== 'clean' && b.detail ? `\n${b.detail}` : ''}`;
const costLine = (minutes: number) => `cloud-flake: 1 session × ${minutes.toFixed(1)} min ≈ $${cloudCostUsd(minutes).toFixed(2)} of your plan's usage (an estimate: a session's start at least, else about $0.50 per 20 minutes)`;

/**
 * A proof's cloud batches judged: `again`, the files to run at home because the cloud proved nothing about them (a batch
 * stopped, skipped or missing, and none failed), and `clean`, whether every other batch passed. A failure seen stands.
 */
export function judge(files: string[], batches: number, ran: SweepFile[]): { again: string[]; clean: boolean } {
  const of = (f: string) => ran.filter((b) => b.file === f);
  const unproven = (b: SweepFile) => b.verdict === 'stopped' || b.verdict === 'skipped';
  const again = files.filter((f) => of(f).every((b) => b.verdict === 'clean' || unproven(b)) && (of(f).length < batches || of(f).some(unproven)));
  return { again, clean: ran.every((b) => b.verdict === 'clean' || (unproven(b) && again.includes(b.file))) };
}

export async function proof(files: string[], copies: number, batches: number, seconds: number | null): Promise<number> {
  for (const f of files) if (!existsSync(join(repo, f))) throw new Error(`no such file: ${f}`);
  const off = (await io.helpersOff())?.why ?? io.noCloud();
  if (off) return io.home(files, copies, off) ? 0 : 1;
  const tooBig = files.filter((f) => !fits(seconds, copies));
  const cloud = files.filter((f) => !tooBig.includes(f));
  let ok = !tooBig.length || io.home(tooBig, copies, `a batch of ${copies} would run over a ${STEP_MIN}-minute step`);
  if (!cloud.length) return ok ? 0 : 1;
  if (git('status', '--porcelain', '--untracked-files=no')) console.log('cloud-flake: uncommitted changes stay here: the session runs your last commit');
  const id = Number(process.env.COORDINATOR_TICKET) || 0;
  const src = `cloud/src-t${id}-${Date.now().toString(36)}`;
  io.push(src);
  let stopped = false;
  const stop = () => void (stopped = true);
  process.on('SIGTERM', stop).on('SIGINT', stop);
  try {
    const each = (fs: string[]) => fs.flatMap((f) => Array.from({ length: batches }, () => f));
    const vm = cloud.filter((f) => !ON_GITHUB.includes(f));
    const [ran, ...github] = await Promise.all([vm.length ? io.start({ repo: io.repo(), ref: src, branch: cloudBranch(id, Date.now()), steps: each(vm).map((f) => batchStep(f, copies)) }) : NO_SESSION, ...each(cloud.filter((f) => ON_GITHUB.includes(f))).map((f) => io.github(f, copies, io.now() + STEP_S * 1000, src))]);
    if (!ran.batches) console.log(`cloud-flake: no results from the cloud: ${ran.error}`);
    const back = [...(ran.batches ?? []), ...github.flat()];
    for (const b of back) console.log(line(b));
    if (ran.started) console.log(costLine(ran.minutes));
    // Whoever stopped the proof doesn't want it started again on perigee.
    if (stopped) {
      console.log('cloud-flake: stopped, so nothing runs at home');
      return 1;
    }
    const { again, clean } = judge(cloud, batches, back);
    ok = clean && ok;
    if (again.length) ok = io.home(again, copies, ran.batches ? 'the cloud stopped it, skipped a test or ran fewer batches' : 'the cloud session gave no results') && ok;
    console.log(`cloud-flake: ${ok ? 'every batch clean' : 'not clean'}`);
    return ok ? 0 : 1;
  } finally {
    process.off('SIGTERM', stop).off('SIGINT', stop);
    try {
      io.drop(src);
    } catch (err) {
      console.log(`cloud-flake: couldn't delete ${src}: ${(err as Error).message}`);
    }
  }
}

async function api(path: string, body?: unknown): Promise<unknown> {
  const base = process.env.COORDINATOR_API;
  if (!base || !process.env.COORDINATOR_TICKET) throw new Error("the sweep runs in a minion's turn (no COORDINATOR_API here)");
  const res = await fetch(`${base}/api/tickets/${process.env.COORDINATOR_TICKET}/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${process.env.COORDINATOR_TOKEN ?? ''}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/** A night no batch came home from, said so it can't be filed as a quiet one (#2645: Dec 2's was, as "nothing to report"). */
const failed = (files: string, why: string | null) => `cloud-flake: SWEEP FAILED: none of the ${files} was checked tonight (${why}). That is the sweep failing, not a quiet night: report it as a failure, with this log.`;

/** `post` false: print the night instead of posting it. CLOUD_FLAKE_REF: sweep another branch on origin (a try of a change to the VM script before it reaches main). */
export async function sweep(n: number, copies: number, post: boolean): Promise<number> {
  const switched = await io.helpersOff();
  if (switched) {
    console.log(`cloud-flake: no sweep tonight: ${switched.why}; nothing ran`);
    return switched.failed ? 1 : 0;
  }
  const off = io.noCloud();
  if (off) throw new Error(`the sweep runs only in the cloud: ${off}`);
  if (post && !process.env.COORDINATOR_TOKEN) throw new Error("no turn token here to post the night with: run it in a minion's turn, or with --no-post");
  const cap = Number(process.env.CLOUD_FLAKE_MINUTES) || SWEEP_MIN;
  const deadline = io.now() + cap * 60_000;
  const ref = process.env.CLOUD_FLAKE_REF || 'main';
  const picks = await io.picks(n, ref);
  if (!picks.length) {
    console.log('cloud-flake: no flaky file in 14 days to sweep; nothing ran');
    return 0;
  }
  const id = Number(process.env.COORDINATOR_TICKET) || 0;
  const branch = cloudBranch(id, Date.now());
  const beat = { branch: `${branch}-beat`, deadline };
  console.log(`cloud-flake: sweeping ${picks.length} files × ${copies} copies on ${ref}, a line as each batch comes back, until ${new Date(deadline).toISOString()}: ${picks.join(', ')}`);
  const vm = picks.filter((f) => !ON_GITHUB.includes(f));
  const [ran, ...github] = await Promise.all([vm.length ? io.start({ repo: io.repo(), ref, branch, beat: beat.branch, deadline, steps: vm.map((f) => batchStep(f, copies, beat)) }) : NO_SESSION, ...picks.filter((f) => ON_GITHUB.includes(f)).map((f) => io.github(f, copies, deadline, ref))]);
  const files = [...(ran.batches ?? []), ...github.flat()];
  for (const b of files) console.log(line(b));
  if (ran.readBack) console.log("cloud-flake: read off the session's printed result, with no failure detail: its pushes to GitHub didn't arrive (the VM script's 'push failed' lines say why)");
  if (vm.length) console.log(costLine(ran.minutes));
  // With nothing back at all, the session's own error says it; beside a GitHub result, the files it left unchecked are named too.
  const missing = files.length || ran.batches ? picks.filter((f) => !files.some((b) => b.file === f)) : [];
  // The VM's own stop counts too: its skipped batches can reach home before the deadline, as a whole result with files missing.
  const short = ran.cut || io.now() >= vmUntil(deadline) * 1000 ? `cut short at the sweep's ${cap}-minute deadline: ` : '';
  const unchecked = missing.length ? `${missing.length} of ${picks.length} files came back with no result: ${missing.join(', ')}` : null;
  const why = ran.batches ? unchecked : [ran.error ?? 'no result', unchecked].filter(Boolean).join('; ');
  const error = why && `${short}${why}`;
  /** The files no batch came home for, when that is all of them or all of the session's. */
  const lost = !files.length ? `${picks.length} files` : vm.length && !ran.batches?.length ? `files sent to the cloud session (${vm.length})` : '';
  if (missing.length) console.log(`cloud-flake: ${error}`);
  const night = { sha: ran.sha, sessions: ran.started ? 1 : 0, minutes: ran.started ? ran.minutes : 0, files, error };
  if (!post) {
    console.log(`cloud-flake: not posted (--no-post): ${JSON.stringify(night)}`);
    if (lost) console.log(failed(lost, error));
    return error ? 1 : 0;
  }
  const saved = await io.post(night);
  if (files.length) console.log(`cloud-flake: the night is on the Test health tab; ${saved.sightings} cloud sighting(s) recorded${error ? `; ${error}` : ''}`);
  if (lost) console.log(failed(lost, error));
  return error ? 1 : 0;
}

/** A count flag (`whole`, the default) or a measure; either must be positive. */
export function flag(args: string[], name: string, fallback: number | null, whole = true): number | null {
  const at = args.indexOf(name);
  if (at < 0) return fallback;
  const v = Number(args.splice(at, 2)[1]);
  if (!(whole ? Number.isInteger(v) : Number.isFinite(v)) || v <= 0) throw new Error(`${name} takes a positive ${whole ? 'whole ' : ''}number`);
  return v;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [mode, ...args] = process.argv.slice(2);
  const run = async () => {
    if (mode === 'proof') {
      const copies = flag(args, '--copies', SWEEP.copies)!;
      const batches = flag(args, '--batches', 1)!;
      const seconds = flag(args, '--seconds', null, false);
      if (!args.length) throw new Error('proof needs a test file');
      return proof(args, Math.min(copies, 20), Math.min(batches, 10), seconds);
    }
    if (mode === 'sweep') return sweep(Math.min(flag(args, '--files', SWEEP.files)!, 50), Math.min(flag(args, '--copies', SWEEP.copies)!, 20), !args.includes('--no-post'));
    console.log(
      readFileSync(fileURLToPath(import.meta.url), 'utf8')
        .split('\n')
        .slice(1, 26)
        .join('\n')
        .replace(/^\/\/ ?/gm, ''),
    );
    return mode === '--help' || mode === '-h' ? 0 : 2;
  };
  run().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`cloud-flake: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
