/**
 * A kit sync ship that CI turned red (#2824): what its log says failed, and the GitHub calls that find out whose red it is:
 * a re-run of the failed jobs, and a run of the same workflow on the scheme's main as it is now. A green run from before
 * the red proves nothing about today's main (Theory of Crafting's tests fetch Citadel's live UI kit on each run).
 * KitSync (src/kit-sync.ts) decides what follows.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { scrubSecrets } from './flake-evidence.ts';
import { ghGet, ghPost } from './gh-api.ts';

const exec = promisify(execFile);

/** What GitHub's log of a red run's failed jobs says (#2538): the first failed job's name, and the lines with GitHub's prefix cut. */
export interface CiLog {
  job: string;
  text: string;
}
/** One workflow run. `at`: when it was made; a re-run keeps it and counts `attempt` up. */
export interface CiRun {
  id: number;
  status: string;
  conclusion: string | null;
  attempt: number;
  path: string;
  branch: string;
  at: number;
  url: string;
}
/** GitHub, as the person whose go the ship is (`env`). A read gives null when there is none or GitHub didn't answer. */
export interface KitCi {
  run(repo: string, id: number, env: Record<string, string>): Promise<CiRun | null>;
  /** The newest run of a workflow file on a commit, made after `since`, on `branch` when one is given. */
  on(repo: string, sha: string, path: string, since: number, env: Record<string, string>, branch?: string): Promise<CiRun | null>;
  /** The newest failed run on a commit, for a scheme whose own CI reader names no run. */
  red(repo: string, sha: string, env: Record<string, string>): Promise<CiRun | null>;
  /** Run a red run's failed jobs again. */
  rerun(repo: string, id: number, env: Record<string, string>): Promise<boolean>;
  /** Put `sha` on origin's scratch branch, as land.sh does for CI, or delete the branch (null). */
  push(dir: string, sha: string | null, branch: string, env: Record<string, string>): Promise<boolean>;
}
/** A sync's red run and where finding its cause stands; saved in the round, so a restart goes on from it. */
export interface CiRed {
  repo: string;
  /** The ship's red run, its workflow file and when it was made. */
  run: number;
  path: string;
  url: string;
  at: number;
  attempt: number;
  job: string;
  failures: string[];
  excerpt: string;
  /** `rerun`: its failed jobs run again. `main`: the workflow runs on the scheme's main. */
  step: 'rerun' | 'main';
  since: number;
  /** Main's run, once known, and the scratch branch that started it, when kit sync did. */
  look?: number;
  ref: string;
  pushed?: true;
}

/** Text without colours; gh writes the escape byte of a log as a literal `^[`. */
export const plain = (text: string) => text.replace(/(?:\x1b|\^\[)\[[0-9;?]*[A-Za-z]/g, '');

const FAILED = /^(?:FAIL(?:ED)?\b|not ok\b|✖(?! failing tests:)|×|##\[error\](?!Process completed))|\bFAILED$/;
const ERROR = /^(?:\w*Error\b|error\b|ERROR\b)/;

/** The lines of a check's output that say what failed, once each: the test runner's own, else the errors. */
export function failures(output: string): string[] {
  const lines = plain(output)
    .split('\n')
    .map((l) => l.replace(/^land: smoke: /, '').trim());
  const own = lines.filter((l) => FAILED.test(l));
  const found = (own.length ? own : lines.filter((l) => ERROR.test(l))).map((l) => l.replace('##[error]', '').replace(/\s+/g, ' '));
  return [...new Set(found)].slice(0, 50).map((l) => scrubSecrets(l.length > 240 ? `${l.slice(0, 240)}…` : l));
}

/** The failing lines with what follows each, for whoever fixes it. */
export function excerpt(output: string): string {
  const lines = plain(output)
    .split('\n')
    .map((l) => l.trimEnd());
  const first = new Set(failures(output).slice(0, 5));
  const keep = new Set<number>();
  lines.forEach((l, i) => {
    const said = failures(l)[0];
    if (said && first.delete(said)) for (let j = i; j < i + 12 && j < lines.length; j++) keep.add(j);
  });
  const text = [...keep].map((i) => lines[i]).join('\n');
  return scrubSecrets(text || lines.slice(-30).join('\n')).slice(0, 3000);
}

/** Whether two runs fail the same way: a failing line in both (numbers aside), or no such line in either. */
export function sameRed(a: string[], b: string[]): boolean {
  const key = (l: string) => l.replace(/\d+/g, '#');
  const seen = new Set(a.map(key));
  return a.length || b.length ? b.some((l) => seen.has(key(l))) : true;
}

interface RawRun {
  id: number;
  status: string;
  conclusion: string | null;
  run_attempt?: number;
  path: string;
  head_sha: string;
  head_branch: string | null;
  created_at: string;
  html_url: string;
}
const runOf = (r: RawRun): CiRun => ({ id: r.id, status: r.status, conclusion: r.conclusion, attempt: r.run_attempt ?? 1, path: r.path.split('@')[0], branch: r.head_branch ?? '', at: Date.parse(r.created_at), url: r.html_url });

async function read<T>(path: string, env: Record<string, string>): Promise<T | null> {
  const a = await ghGet(path, null, env).catch(() => null);
  return a?.status === 200 ? (a.body as T) : null;
}

/** Runs that ended red; anything else that isn't success gave no verdict. */
export const RED = ['failure', 'timed_out', 'startup_failure'];

/** The runs on a commit, newest first. GitHub's filtered lists can miss new runs for an hour (#2629), so its newest are read too. */
async function runsOn(repo: string, sha: string, env: Record<string, string>): Promise<CiRun[]> {
  const lists = await Promise.all(['per_page=100', `head_sha=${sha}&per_page=100`].map((q) => read<{ workflow_runs?: RawRun[] }>(`repos/${repo}/actions/runs?${q}`, env)));
  return lists
    .flatMap((l) => l?.workflow_runs ?? [])
    .filter((r) => r.head_sha === sha)
    .map(runOf)
    .sort((a, b) => b.at - a.at);
}

export const ghCi: KitCi = {
  run: async (repo, id, env) => {
    const r = await read<RawRun>(`repos/${repo}/actions/runs/${id}`, env);
    return r && runOf(r);
  },
  on: async (repo, sha, path, since, env, branch) => (await runsOn(repo, sha, env)).find((r) => r.path === path && r.at >= since && (!branch || r.branch === branch)) ?? null,
  red: async (repo, sha, env) => (await runsOn(repo, sha, env)).find((r) => RED.includes(r.conclusion ?? '')) ?? null,
  rerun: async (repo, id, env) => (await ghPost(`repos/${repo}/actions/runs/${id}/rerun-failed-jobs`, env).catch(() => null))?.status === 201,
  push: async (dir, sha, branch, env) => {
    // As land.sh pushes its CI branch: --no-verify, since no one's work is on it.
    const push = (ref: string) =>
      exec('git', ['push', '-q', '--no-verify', 'origin', ref], { cwd: dir, env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' }, timeout: 60_000 }).then(
        () => true,
        () => false,
      );
    // Gone first: a push of a commit the branch already has starts no run.
    const gone = await push(`:refs/heads/${branch}`);
    return sha === null ? gone : push(`+${sha}:refs/heads/${branch}`);
  },
};
