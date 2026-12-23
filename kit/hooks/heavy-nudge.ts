/**
 * The citadel-heavy nudge (PreToolUse on Bash, every Citadel turn that loads the kit, Grunts included; the first heavy call in a turn runs bare, since it advises and never blocks): when a command is a heavy build, adds the line on
 * `citadel-heavy` that used to sit in every minion prompt (#1577; the tokens lens T3, #1277, Cara 2026-11-22: "Moving").
 * Covered: a whole-workspace cargo build, test, check or clippy (--workspace or --all), any cargo build, test, check
 * or clippy with --release or --target, and a full `npm test` (no file arguments). Silent for single-crate checks, dev
 * servers, watchers, tools/land.sh, citadel-test and anything already wrapped in citadel-heavy or citadel-cloud. With the Cloud
 * helpers switch on, a burn-in typed by hand (`tools/burn-in.sh <file>`) gets the cloud line too. Never blocks (the line
 * itself says to leave quick checks out); a command it can't read says nothing.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { HookInput } from './hook-input.ts';

export const HEAVY_NUDGE =
  "[citadel heavy] Long CPU work (a whole-workspace `cargo build`, `test`, `check` or `clippy`, a cross-target or release build, a full `npm test`) goes through `citadel-heavy <command...>`, as in `citadel-heavy cargo test --workspace`. It judges each job by its past runs: minutes of busy CPU take a heavy slot (a lent machine's Builds role or the scheme's CI runners, perigee's one small slot last) and may queue; shorter or idle jobs, Claude-bound ones and unseen ones run here at once, so add `--heavy` to a first run you expect to be long. A heavy job may run elsewhere: its build outputs stay there and the variables you set in your shell do not go along (put them in the command: `citadel-heavy env FOO=1 cargo test`), so name the files you need back (an APK to install, a binary to run) with `--back <path>` (`citadel-heavy --back target/release/app cargo build --release`), and use `--here` for a job that reads data only perigee has. For one past about two minutes use `citadel-job <command...>`, which goes through citadel-heavy by itself: it outlives your turn and you are woken with how it went. Otherwise give it a long timeout. For CI jobs of an hour or more, `citadel-heavy --long <command...>` runs it at night and wakes you with the result: end your turn (state outside). Leave quick single-crate checks, evals, dev servers and watchers out, and don't wrap a script that takes its own lock (tools/land.sh) in it.";

/**
 * The same nudge while Citadel's Cloud helpers switch is on (#2667): the turn's message then offers `citadel-cloud`, and
 * this names it at the moment a long step is typed, where the citadel-heavy line used to steer every one away from it.
 */
export const CLOUD_NUDGE =
  "[citadel cloud] A long step (a workspace, release or cross-target build, a burn-in such as `tools/burn-in.sh <file>`) goes through `citadel-cloud run [--minutes N] [--files a,b] -- <command>`, as in `citadel-cloud run -- tools/burn-in.sh <file>`, not a bare run here, citadel-job or citadel-heavy: it picks the cheapest place with room (a machine lending this scheme CI, GitHub's free runners on a public repo, a cloud session on your own login, perigee's heavy-job slot last), keeps one live line in your chat and records the run. Commit first: away from perigee it runs your last commit, and only the files you name in `--files` come back. Run it as a background command and wait with `citadel-wait pid`; on exit 76 type the `citadel-wait cmd` it printed. A step that reads data only perigee has goes through `citadel-heavy --here`. A whole test suite goes there only where this scheme's ships run no CI. Where they do, don't run it here or there: CI runs it split over many runners at your hand-off or ship card, and when someone wants it sooner, push your branch and start the repo's test workflow on it (`gh workflow run <file> --ref <branch>`). Quick checks (one crate, the test files you touched, citadel-test) stay where they are.";

/** Words of each segment of a command (split at ; & | and newlines, quotes kept simple). */
function segments(command: string): string[][] {
  return command
    .replace(/\d*>&\d*|&>>?|\d*>>?\s*\S+|<\s*\S+/g, ' ')
    .replace(/\b(?:sh|bash|zsh|fish)\s+-c\s+/g, ' ')
    .replace(/[()'"]/g, ' ')
    .split(/\|\||&&|[;&|\n]/)
    .map((s) => s.trim().split(/\s+/).filter(Boolean))
    .filter((w) => w.length);
}

/** A segment's words past leading VAR=val, env, time, nice and timeout N. */
function strip(words: string[]): string[] {
  let i = 0;
  for (;;) {
    const w = words[i];
    if (w === undefined) break;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || w === 'env' || w === 'time' || w === 'command') i++;
    else if (w === 'nice' || w === 'timeout') {
      i++;
      while (words[i] !== undefined && (words[i].startsWith('-') || /^\d+[smhd]?$/.test(words[i]))) i++;
    } else break;
  }
  return words.slice(i);
}

const CARGO_SUBS = new Set(['build', 'b', 'test', 't', 'check', 'c', 'clippy']);

/** Whether one segment is a covered heavy build. */
function heavy(words: string[]): boolean {
  const w = strip(words);
  if (w[0] === 'cargo') {
    const rest = w.slice(1);
    const dd = rest.indexOf('--');
    if (dd >= 0) rest.length = dd;
    if (rest[0]?.startsWith('+')) rest.shift();
    if (!rest[0] || !CARGO_SUBS.has(rest[0])) return false;
    return rest.some((a) => /^(--workspace|--all|--release|-r|--target(=.*)?)$/.test(a));
  }
  if (w[0] === 'npm' || w[0] === 'pnpm' || w[0] === 'yarn') {
    const rest = w.slice(1);
    const test = (rest[0] === 'run' || rest[0] === 'run-script' ? rest[1] : rest[0]) === 'test' || rest[0] === 't' || rest[0] === 'tst';
    const extra = rest.slice(rest[0] === 'run' || rest[0] === 'run-script' ? 2 : 1);
    return test && extra.every((a) => a.startsWith('-'));
  }
  return false;
}

/** A burn-in typed by hand (`tools/burn-in.sh <file>`, not CI's `--ship`): a long step only the cloud line names (#2667). */
function burnIn(words: string[]): boolean {
  const w = strip(words);
  const at = w[0] === 'bash' || w[0] === 'sh' ? 1 : 0;
  return /(^|\/)burn-in\.sh$/.test(w[at] ?? '') && !w.includes('--ship');
}

/** One hook call; returns what to print (a context line), or null. `cloud`: the Cloud helpers switch is on for this turn. */
export function heavyNudgeHook(input: HookInput, o: { cloud?: boolean } = {}): string | null {
  if (input?.tool_name !== 'Bash') return null;
  const command = String(input?.tool_input?.command ?? '');
  if (!command || /^\s*(?:\S+=\S*\s+)*(?:env\s+)?citadel-(heavy|cloud)\b/.test(command)) return null;
  const parts = segments(command);
  if (!parts.some(heavy) && !(o.cloud && parts.some(burnIn))) return null;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: o.cloud ? CLOUD_NUDGE : HEAVY_NUDGE } });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const out = heavyNudgeHook(JSON.parse(readFileSync(0, 'utf8')));
    if (out) process.stdout.write(out);
  } catch {
    // A call it can't read says nothing.
  }
}
