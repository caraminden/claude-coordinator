// citadel-gemini-review (#2589): one read-only review by Gemini, a second opinion beside citadel-codex-review's for the
// self-review skill (Cara, 2026-12-01: "Both"). It runs agy in the turn's own container on the person's own Google
// login (~/.gemini, which they sign in to from Settings; nothing here reads it) and prints Gemini's final message.
//
//   citadel-gemini-review --check            exit 0 when a review can run here, else 3 and why
//   citadel-gemini-review [--timeout s] < brief.md
//   citadel-gemini-review --image-gen --out path.png [--overwrite] [--image ref]... < prompt   (#2590, makeImage)
//
// Exits 0 with the review on stdout, 3 when it can't run here, 4 when it's skipped to save the person's Gemini quota
// (a /usage line FULL_PERCENT used), 1 when the run fails, 124 on timeout. agy has no read-only sandbox, so the run's
// own HOME (gemini-turn.ts's turnHome) carries Gemini's tripwire hook with the turn's config in mode "review"
// (deploy/claude-container/gemini/citadel-hook.mjs): reads and read-only shell commands only, no writes, MCP or web.
// It refuses to start without that hook, so it never runs on the host: a host turn (the server login's) goes to the
// Codex container the runner names in its config, as Codex's review does (#398; codex-review.ts inContainer), where
// Gemini turns run too; on a container built before Gemini it is exit 3.
// shortcut: no per-person lock like codexLock; add one if two agy runs at once turn out to sign a person out.
import { reviewOff } from './ai-use.ts';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { images, inContainer, outPath, runnerConfig, sayFailure, turnConfig, type CodexConfig, type ReviewContainer } from './codex-review.ts';
import { geminiModelFor, parseUsage, usageText, type GeminiUsage } from './gemini.ts';
import { HOOK, isLimit, turnHome } from './gemini-turn.ts';
import { jsonLines } from './json-lines.ts';

/** The hook the image installs (deploy/claude-container/Containerfile copies gemini/ to /etc/gemini). */
export const HOOK_FILE = '/etc/gemini/citadel-hook.mjs';
/** Past this much of any /usage quota, reviews leave the rest for the person's own Gemini work (as Codex's do). */
const FULL_PERCENT = 80;

export const REVIEW_RULES =
  'You are a read-only reviewer for Citadel. Read the code with run_command (git diff, git log, git show, rg, grep, cat, sed -n, ls, find), read_file, list_dir and grep_search; never edit, create or delete a file, and never run tests, builds, installs or network commands. A Citadel tripwire blocks some calls and says why: take that as final and carry on without it. Reply with the review only, in the format the brief asks for.';

/** Why a review can't run here before asking agy, or null: the hook and the turn's tripwire config exist. */
export function notReady(env: Record<string, string | undefined> = process.env, hookFile = HOOK_FILE): string | null {
  if (!existsSync(hookFile)) return `Gemini's tripwire hook isn't installed here (${hookFile}): Gemini reviews run only in a person's container, built from deploy/claude-container.`;
  const cfg = env.CITADEL_CODEX_TRIPWIRE;
  if (!cfg || !existsSync(cfg) || !turnConfig(env)) return 'This turn has no tripwire config (CITADEL_CODEX_TRIPWIRE): it started before Gemini reviews existed.';
  return null;
}

/** Run agy with `args` in the person's own HOME, at most `ms`: its exit code (null on a timeout or no agy) and output. */
function agy(bin: string, args: string[], env: Record<string, string | undefined>, ms: number): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    let out = '';
    const child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), ms);
    child.stdout.on('data', (b) => (out = (out + b).slice(-20_000)));
    child.stderr.on('data', (b) => (out = (out + b).slice(-20_000)));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, out: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out: stripVTControlCharacters(out) });
    });
  });
}

/** Why a review can't run here, or null: notReady, then whether the person is signed in (`agy models`, as Settings checks). */
export async function check(opts: { bin?: string; env?: Record<string, string | undefined>; hookFile?: string } = {}): Promise<string | null> {
  const env = opts.env ?? process.env;
  const why = notReady(env, opts.hookFile);
  if (why) return why;
  const r = await agy(opts.bin ?? 'agy', ['models'], env, 30_000);
  if (r.code === 0) return null;
  if (r.code === null && /ENOENT/.test(r.out)) return "agy isn't installed here: this container is from before Gemini was added.";
  return "This person hasn't signed in to Gemini in their container yet (they sign in from Settings → Your account).";
}

/** Why a review should be skipped to save the person's Gemini quota, or null: any /usage quota at the ceiling the person set (#2597), else FULL_PERCENT. */
export function overLimit(usage: GeminiUsage, mine?: number): string | null {
  const q = usage.quotas.find((q) => typeof q.usedPercent === 'number' && q.usedPercent >= (mine ?? FULL_PERCENT));
  return q ? `the ${q.name} Gemini quota is ${q.usedPercent}% used${mine != null ? `, past the ${mine}% ceiling you set` : ''}` : null;
}

/** "Neon 40%, Daily requests 25%": the person's Gemini quotas, for the self-review report line. */
export function usageLine(usage: GeminiUsage | null): string {
  return (usage?.quotas ?? [])
    .filter((q) => typeof q.usedPercent === 'number')
    .map((q) => `${q.name} ${q.usedPercent}%`)
    .join(', ');
}

/** agy's stream-json out, as far as a review reads it (src/gemini-turn.ts has the whole shape). */
interface AgyEvent {
  event?: string;
  conversation_id?: string;
  step_update?: { step_index?: number; state?: string; step_type?: string; text_delta?: string; subagent_info?: { subagents?: { conversation_id?: string }[] } };
  result?: { status?: string; response?: string; error?: unknown };
}

interface ReviewOptions {
  cwd: string;
  timeoutMs: number;
  bin?: string;
  env?: Record<string, string | undefined>;
}

/**
 * Run one review: read the person's /usage and skip (code 4) when overLimit says so, else run agy once in `cwd` with
 * the brief, its HOME a fresh copy of theirs whose hook runs the tripwire in review mode, and resolve with Gemini's
 * last message. A /usage that can't be read or names no quota doesn't stop the review.
 */
export async function review(brief: string, opts: ReviewOptions): Promise<{ code: number; text: string; usage: string }> {
  const env = opts.env ?? process.env;
  const bin = opts.bin ?? 'agy';
  const { line, why } = await readUsage(bin, env);
  if (why) return { code: 4, text: `Skipped to save your Gemini plan: ${why}.`, usage: line };

  const cfg = turnConfig(env);
  if (!cfg) return { code: 3, text: 'This turn has no tripwire config (CITADEL_CODEX_TRIPWIRE).', usage: line };
  const dir = mkdtempSync(join(tmpdir(), 'citadel-gemini-review-'));
  const tripwire = join(dir, 'gemini-tripwire.json');
  const home = join(dir, 'home');
  try {
    writeFileSync(tripwire, JSON.stringify({ ...cfg, mode: 'review', mcp: [], rules: [] }), { mode: 0o444 });
    const hook = `${env.CITADEL_GEMINI_HOOK || HOOK} ${tripwire}`;
    turnHome(home, env.HOME || homedir(), { hooks: { citadel: { PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: hook, timeout: 30 }] }] } }, mcp: { mcpServers: {} }, rules: REVIEW_RULES });
  } catch (err) {
    drop(dir);
    return { code: 1, text: `Couldn't set up the Gemini review: ${(err as Error).message}`, usage: line };
  }
  const r = await run(brief, { ...opts, bin, env: { ...env, HOME: home } });
  drop(dir);
  return { ...r, usage: line };
}

/** Delete a run's temp folder without ever losing the run's result (#2867): something agy started may still be writing in it. */
function drop(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (err) {
    process.stderr.write(`citadel-gemini-review: couldn't delete ${dir}, which holds this run's copy of your HOME setup: delete it by hand (${(err as Error).message}).\n`);
  }
}

/** The person's /usage as a report line, and why to leave the rest of it for their own work (overLimit), or null. */
async function readUsage(bin: string, env: Record<string, string | undefined>): Promise<{ line: string; why: string | null }> {
  const read = await agy(bin, ['-p', '/usage'], env, 60_000);
  const usage = read.code === 0 ? parseUsage(usageText(read.out)) : null;
  return { line: usageLine(usage), why: usage && overLimit(usage, turnConfig(env)?.use?.gemini?.quota) };
}

export const IMAGE_RULES =
  "You make one image for Citadel with agy's image generation (generate_image, or the image-generator subagent that uses it), from the request in the message, and stop. Don't run commands, read or write other files, or search the web: a Citadel tripwire blocks those. Reference images, when the message lists them, go to generate_image as they are. When the image is saved, reply with its file name only.";
/** The image types agy's generate_image saves. */
const MADE = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The newest image agy saved in one of `ids`' conversation folders under `brain` since `since`, or null. */
export function savedImage(brain: string, ids: Iterable<string>, since: number): string | null {
  let best: { file: string; at: number } | null = null;
  for (const id of ids) {
    const dir = join(brain, id);
    for (const name of existsSync(dir) ? readdirSync(dir) : []) {
      if (!MADE.has(extname(name).toLowerCase())) continue;
      const st = lstatSync(join(dir, name));
      if (st.isFile() && st.mtimeMs >= since && (!best || st.mtimeMs > best.at)) best = { file: join(dir, name), at: st.mtimeMs };
    }
  }
  return best?.file ?? null;
}

interface ImageOptions extends ReviewOptions {
  /** The .png to write, checked by codex-review.ts outPath. */
  out: string;
  /** Reference images, checked by codex-review.ts images(): the only files generate_image may read. */
  refs: string[];
  /** Turns agy's JPEG into the PNG at out (ImageMagick's convert in the container, by default). */
  toPng?: (from: string, to: string) => string | null;
}

/** `convert from png:to`, or why it failed. */
function convert(from: string, to: string): string | null {
  const r = spawnSync('convert', [from, `png:${to}`], { encoding: 'utf8', timeout: 60_000 });
  return r.status === 0 ? null : (r.error?.message ?? (r.stderr.trim() || `convert exited ${r.status}`));
}

/**
 * One --image-gen run (#2590): read the person's /usage and skip (code 4) when overLimit says so, else run agy once on
 * Hydrogen (every plan has it, and it only hands the prompt to generate_image) with a HOME whose hook runs the tripwire
 * in mode "image": generate_image (refs only), its subagent and reads of image files in agy's conversation folders, nothing else.
 * generate_image takes no path or format and saves a JPEG in the conversation's brain folder, so the newest image there
 * is copied to `out`, as PNG. Exits as review() does, with `Wrote <out>` on success.
 */
export async function makeImage(prompt: string, opts: ImageOptions): Promise<{ code: number; text: string; usage: string }> {
  const env = opts.env ?? process.env;
  const bin = opts.bin ?? 'agy';
  const { line, why } = await readUsage(bin, env);
  if (why) return { code: 4, text: `Skipped to save your Gemini plan: ${why}.`, usage: line };
  const cfg = turnConfig(env);
  if (!cfg) return { code: 3, text: 'This turn has no tripwire config (CITADEL_CODEX_TRIPWIRE).', usage: line };
  const real = env.HOME || homedir();
  const dir = mkdtempSync(join(tmpdir(), 'citadel-gemini-image-'));
  const home = join(dir, 'home');
  const brain = join(real, '.gemini', 'antigravity-cli', 'brain');
  try {
    const tripwire = join(dir, 'gemini-tripwire.json');
    writeFileSync(tripwire, JSON.stringify({ ...cfg, mode: 'image', refs: opts.refs, brain: [brain, join(home, '.gemini', 'antigravity-cli', 'brain')], mcp: [], rules: [] }), { mode: 0o444 });
    const hook = `${env.CITADEL_GEMINI_HOOK || HOOK} ${tripwire}`;
    turnHome(home, real, { hooks: { citadel: { PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: hook, timeout: 30 }] }] } }, mcp: { mcpServers: {} }, rules: IMAGE_RULES });
  } catch (err) {
    drop(dir);
    return { code: 1, text: `Couldn't set up the Gemini image run: ${(err as Error).message}`, usage: line };
  }
  const ids = new Set<string>();
  const since = Date.now() - 1000;
  const ask = `Make this image with generate_image:\n\n${prompt}${opts.refs.length ? `\n\nReference images (pass them to generate_image): ${opts.refs.join(', ')}` : ''}`;
  try {
    const r = await run(ask, { ...opts, bin, env: { ...env, HOME: home }, model: geminiModelFor('gemini-4-hydrogen', 'low'), ids, what: 'the image' });
    const made = savedImage(brain, ids, since);
    // A run that saved its image and then failed (no closing text, say) still made it: only a timeout or a limit loses it.
    if (r.code !== 0 && !(r.code === 1 && made)) return { code: r.code, text: r.code === 4 ? r.text : r.text.replace('The Gemini review failed', "Gemini couldn't make the image"), usage: line };
    if (!made) return { code: 1, text: `Gemini said it was done but saved no image.${r.text ? `\nIts last message:\n${r.text}` : ''}`, usage: line };
    const head = Buffer.alloc(8);
    const fd = openSync(made, 'r');
    readSync(fd, head, 0, 8, 0);
    closeSync(fd);
    if (head.equals(PNG_MAGIC)) copyFileSync(made, opts.out);
    else {
      const failed = (opts.toPng ?? convert)(made, opts.out);
      if (failed) return { code: 1, text: `Gemini made the image (${made}) but it couldn't be turned into a PNG: ${failed}`, usage: line };
    }
    return { code: 0, text: `Wrote ${opts.out}`, usage: line };
  } finally {
    drop(dir);
  }
}

/** One agy run of `brief`: its exit code and last message, and every conversation it made (its subagents' too) in `ids`. */
function run(brief: string, opts: ReviewOptions & { bin: string; env: Record<string, string | undefined>; model?: string; ids?: Set<string>; what?: string }): Promise<{ code: number; text: string }> {
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--dangerously-skip-permissions', '--disable-slash-commands', '--model', opts.model ?? geminiModelFor('gemini-4-neon', 'high')];
  const child = spawn(opts.bin, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (b) => (stderr = (stderr + b).slice(-4000)));
  return new Promise((resolve) => {
    const texts = new Map<number, string>();
    let last = '';
    let done = false;
    const finish = (code: number, text: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdin.end();
      // Resolve once agy is gone, not before: the caller deletes its HOME next (#2867).
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return resolve({ code, text });
      const hard = setTimeout(() => child.kill('SIGKILL'), 3000);
      child.once('exit', () => {
        clearTimeout(hard);
        resolve({ code, text });
      });
      child.kill('SIGTERM');
    };
    const timer = setTimeout(() => finish(124, `Gemini didn't finish ${opts.what ?? 'the review'} within ${Math.round(opts.timeoutMs / 1000)} s.${last ? `\nIts last message:\n${last}` : ''}`), opts.timeoutMs);
    child.on('error', (err) => finish(3, `Couldn't start ${opts.bin}: ${err.message}`));
    // close, not exit: agy may exit just after writing its result line, before that line has been read.
    child.on('close', (code) => finish(1, `agy exited (${code}) before ${opts.what ?? 'the review'} was done.${tail(stderr)}`));
    child.stdin.on('error', () => {});
    jsonLines<AgyEvent>(child.stdout, (ev) => {
      const s = ev.step_update;
      for (const id of [ev.conversation_id, ...(s?.subagent_info?.subagents ?? []).map((a) => a.conversation_id)]) if (typeof id === 'string' && /^[\w-]{1,100}$/.test(id)) opts.ids?.add(id);
      if (ev.event === 'step_update' && s?.step_type === 'agent_response') {
        const i = Number(s.step_index ?? -1);
        const so = texts.get(i) ?? '';
        const delta = String(s.text_delta ?? '');
        // As gemini-turn.ts reads it: a DONE step's delta is the last piece, or the whole text when it repeats it.
        const text = (s.state === 'DONE' || s.state === 'ERROR') && delta && so && delta.startsWith(so) ? delta : so + delta;
        texts.set(i, text);
        if (s.state === 'DONE' && text.trim()) last = text.trim();
      } else if (ev.event === 'result' && ev.result) {
        const r = ev.result;
        const text = String(r.response ?? '').trim() || last;
        if (r.status === 'SUCCESS' && text) return finish(0, text);
        const err = typeof r.error === 'string' ? r.error : r.error ? JSON.stringify(r.error) : '';
        const why = err || (r.status === 'SUCCESS' ? 'it finished with no review text' : `the run ended ${r.status ?? 'without a status'}`);
        finish(isLimit(why) ? 4 : 1, isLimit(why) ? `Skipped: your Gemini plan is at its limit (${why}).` : `The Gemini review failed: ${why}${last ? `\nIts last message:\n${last}` : ''}`);
      }
    });
    child.stdin.end(JSON.stringify({ event: 'user', message: { content: brief } }) + '\n');
  });
}

function tail(s: string): string {
  const t = s.trim().split('\n').slice(-5).join('\n');
  return t ? `\n${t}` : '';
}

// In a function, never awaited at the top level: a thread that loads this module would abort the process if it were terminated mid-start (test/worker-tla.test.ts).
if (process.argv[1] === fileURLToPath(import.meta.url))
  void (async () => {
    const args = process.argv.slice(2);
    const bin = process.env.CITADEL_GEMINI_BIN || 'agy';
    // The person's review box (#2597), before the hop to a container: a review only, never an image run.
    const gen = args.includes('--image-gen');
    if (!gen && !args.includes('--check')) sayFailure('citadel-gemini-review');
    const off = gen ? null : reviewOff(turnConfig()?.use, 'gemini');
    if (off) {
      process.stdout.write(args.includes('--check') ? `${off}\n` : '');
      if (!args.includes('--check')) process.stderr.write(`citadel-gemini-review: ${off}\n`);
      process.exit(3);
    }
    const imgs = gen ? images(args, process.cwd()) : { paths: [] };
    if ('error' in imgs) {
      process.stderr.write(`citadel-gemini-review: ${imgs.error}\n`);
      process.exit(2);
    }
    // A host turn: no hook here, so the review goes to the container the runner named, never runs here.
    const cfg = existsSync(HOOK_FILE) ? null : runnerConfig(process.env, fileURLToPath(import.meta.url));
    if (cfg?.container) process.exit(await inContainer(args, cfg as CodexConfig & { container: ReviewContainer }, process.cwd(), 'podman', fileURLToPath(import.meta.url)));
    const why = await check({ bin });
    if (args.includes('--check')) {
      process.stdout.write(why ? `${why}\n` : 'ready\n');
      process.exit(why ? 3 : 0);
    }
    if (why) {
      process.stderr.write(`citadel-gemini-review: ${why}\n`);
      process.exit(3);
    }
    const t = args.indexOf('--timeout');
    const timeoutMs = (t >= 0 ? Number(args[t + 1]) : 900) * 1000;
    const brief = readFileSync(0, 'utf8').trim();
    if (!brief || !(timeoutMs > 0)) {
      process.stderr.write('usage: citadel-gemini-review [--timeout seconds] < brief.md   (or --check, or --image-gen --out path.png [--overwrite] [--image ref]... < prompt)\n');
      process.exit(2);
    }
    let out: string | null = null;
    if (gen) {
      const o = args.indexOf('--out');
      const p = outPath(o >= 0 ? args[o + 1] : undefined, process.cwd(), args.includes('--overwrite'));
      if ('error' in p) {
        process.stderr.write(`citadel-gemini-review: ${p.error}\n`);
        process.exit(2);
      }
      out = p.path;
    }
    const r = out ? await makeImage(brief, { cwd: process.cwd(), timeoutMs, bin, out, refs: imgs.paths }) : await review(brief, { cwd: process.cwd(), timeoutMs, bin });
    (r.code ? process.stderr : process.stdout).write(r.text + '\n');
    if (r.usage) process.stderr.write(`Gemini usage: ${r.usage}\n`);
    process.exit(r.code);
  })();
