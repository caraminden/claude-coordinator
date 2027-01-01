/**
 * Kit files sync themselves (#1100, option C of #601's spec on top of option A). Every scheme copies four of the kit's
 * scheme-setup templates (and, where it uses the CI store, the ci-store skill's scripts): land.sh byte for byte, and guard.sh, pre-push and ponytail.md adapted to the scheme (its
 * protected branch names, ponytail's paths and "In this repo" section). When a deploy changes one, the server makes the
 * sync itself in each scheme whose copy is behind, runs that scheme's quick check on it, and ships every green one through
 * that scheme's own tools/land.sh on a standing go (STANDING_GO, #2833), with one line in Citadel's Taskmaster chat. A ship
 * card asks there only while that person's GitHub link doesn't work. No sync minions.
 *
 * The sync is a 3-way merge, so a scheme's own edits survive: the base is the kit version the scheme's copy came from
 * (a `Kit-Sync: <kit commit>` trailer on the last commit that touched it, which every sync writes; before the first
 * sync, the past template version closest to the copy), "theirs" the kit's template now, "ours" the scheme's copy.
 * A merge that gives back the scheme's own file is nothing to do; a conflict makes no branch and goes to that scheme's
 * Taskmaster. This file holds the git side; KitSync (below) runs the rounds.
 */
import { access, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTree } from './build-output.ts';
import type { User } from './db.ts';
import type { GithubLink } from './github-link.ts';
import type { HostJobs } from './host-job.ts';
import { outputTail } from './land.ts';
import { repoSlug } from './repo-slug.ts';
import type { CardQuestion } from './ci-armed.ts';
import { type CiLog, type CiRed, excerpt, failures, type KitCi, plain, RED, sameRed } from './kit-sync-ci.ts';
import { within } from './within.ts';
import { execFile } from './program-thread.ts';

/** The templates schemes copy, and where a scheme keeps its copy. */
export const KIT_FILES: readonly { template: string; path: string }[] = [
  { template: 'kit/skills/scheme-setup/templates/land.sh', path: 'tools/land.sh' },
  { template: 'kit/skills/scheme-setup/templates/guard.sh', path: 'tools/guard.sh' },
  { template: 'kit/skills/scheme-setup/templates/pre-push', path: '.githooks/pre-push' },
  { template: 'kit/skills/scheme-setup/templates/ponytail.md', path: '.claude/rules/ponytail.md' },
  // The CI store's scripts (#2408), for schemes that copied them (citadel:ci-store): a scheme without a copy is 'missing',
  // so a sync never adds one. Before this, their fixes (#1867's restart retry) never reached a scheme's copy.
  { template: 'kit/skills/ci-store/ci-upload.sh', path: 'tools/ci-upload.sh' },
  { template: 'kit/skills/ci-store/ci-download.sh', path: 'tools/ci-download.sh' },
  { template: 'kit/skills/ci-store/ci-numbers.sh', path: 'tools/ci-numbers.sh' },
];

/** The trailer a sync commit carries: the kit commit its files were merged from, the next sync's exact base. */
export const TRAILER = 'Kit-Sync';

const run = promisify(execFile);
/** A git call's limit: longer than a plain command's, since a checkout can be 1700 files on a busy disk. */
const GIT_MS = 5 * 60_000;
/** git off the server's thread (#2111, #2135): a round runs dozens, and a worktree can be a 1700-file checkout. */
async function git(cwd: string, args: string[]): Promise<string> {
  return (await run('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 << 20, timeout: GIT_MS })).stdout;
}

function tryGit(cwd: string, args: string[]): Promise<string | null> {
  return git(cwd, args).catch(() => null);
}

/** The blob of `path` at `rev`, or null when it has none there. */
export async function blobAt(dir: string, rev: string, path: string): Promise<string | null> {
  return (await tryGit(dir, ['rev-parse', '--verify', '--quiet', `${rev}:${path}`]))?.trim() || null;
}

/** The kit's template blobs at `rev` (one per KIT_FILES entry) (null for one it has none of), keyed by template path. */
export async function templateBlobs(kitDir: string, rev: string): Promise<Record<string, string | null>> {
  return Object.fromEntries(await Promise.all(KIT_FILES.map(async (f) => [f.template, await blobAt(kitDir, rev, f.template)] as const)));
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

/** Every version a template has had up to `rev`, newest first: the commit that made it and its blob. */
export async function templateHistory(kitDir: string, rev: string, template: string): Promise<{ commit: string; blob: string }[]> {
  const out = (await tryGit(kitDir, ['log', '--format=C %H', '--raw', '--no-abbrev', '--no-renames', rev, '--', template])) ?? '';
  const versions: { commit: string; blob: string }[] = [];
  let commit = '';
  for (const line of out.split('\n')) {
    if (line.startsWith('C ')) commit = line.slice(2);
    else if (line.startsWith(':')) {
      // ":<old mode> <new mode> <old blob> <new blob> <status>\t<path>"; a deletion's new blob is all zeros.
      const blob = line.split(/\s+/)[3];
      if (blob && !/^0+$/.test(blob)) versions.push({ commit, blob });
    }
  }
  return versions;
}

/** How many lines two texts don't share, as multisets: a cheap distance for picking the closest past version. */
export function lineDistance(a: string, b: string): number {
  const counts = new Map<string, number>();
  for (const l of a.split('\n')) counts.set(l, (counts.get(l) ?? 0) + 1);
  for (const l of b.split('\n')) counts.set(l, (counts.get(l) ?? 0) - 1);
  let d = 0;
  for (const n of counts.values()) d += Math.abs(n);
  return d;
}

export interface Base {
  blob: string;
  /** The kit commit of that version. */
  commit: string;
  /** trailer: the last sync named it; exact: the copy is that version byte for byte; closest: the nearest past version. */
  how: 'trailer' | 'exact' | 'closest';
}

/**
 * The kit version a scheme's copy of `file` came from. `history` is templateHistory's list for its template (it is
 * read once per round, not per scheme).
 */
export async function pickBase(kitDir: string, history: { commit: string; blob: string }[], schemeDir: string, rev: string, file: { template: string; path: string }): Promise<Base | null> {
  // The newest commit touching the file that carries one: an edit of the scheme's own after a sync keeps that base.
  // git reads trailers only from a message's last paragraph, so a `Kit-Sync:` line anywhere else (a hand sync that put
  // it above a blank line and Co-Authored-By) is found by a body grep instead.
  const log = async (args: string[]) => (await tryGit(schemeDir, ['log', '-n', '500', ...args, rev, '--', file.path])) ?? '';
  const sha =
    (await log([`--format=%(trailers:key=${TRAILER},valueonly,separator=%x20)`]))
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean)
      ?.split(/\s+/)[0] ??
    (await log(['-E', `--grep=^${TRAILER}:`, '--format=%B']))
      .split('\n')
      .map((l) => l.match(new RegExp(`^${TRAILER}:\\s*(\\S+)`))?.[1])
      .find(Boolean);
  let trailer: Base | null = null;
  if (sha && /^[0-9a-f]{7,64}$/.test(sha)) {
    const blob = await blobAt(kitDir, sha, file.template);
    if (blob) trailer = { blob, commit: (await tryGit(kitDir, ['rev-parse', sha]))?.trim() ?? sha, how: 'trailer' };
  }
  const own = await blobAt(schemeDir, rev, file.path);
  if (!own || !history.length) return trailer;
  // A byte copy of a kit version is never given an older base than itself. A trailer naming a newer version than the
  // copy still wins: the scheme undid that kit change on purpose after the sync.
  const exactAt = history.findIndex((v) => v.blob === own);
  if (exactAt >= 0) {
    const trailerAt = trailer ? history.findIndex((v) => v.blob === trailer!.blob) : -1;
    if (!trailer || trailerAt < 0 || exactAt <= trailerAt) return { ...history[exactAt], how: 'exact' };
  }
  if (trailer) return trailer;
  const ours = await git(schemeDir, ['cat-file', 'blob', own]);
  let best: { commit: string; blob: string; d: number } | null = null;
  const seen = new Set<string>();
  for (const v of history) {
    if (seen.has(v.blob)) continue;
    seen.add(v.blob);
    const d = lineDistance(ours, await git(kitDir, ['cat-file', 'blob', v.blob]));
    // Newest first, so a tie goes to the older version: a kit change it can't place then shows as a conflict
    // rather than being taken as already in.
    if (!best || d <= best.d) best = { ...v, d };
  }
  return best && { commit: best.commit, blob: best.blob, how: 'closest' };
}

/** `git merge-file -p ours base theirs`: the merged text, and whether any hunk conflicted. */
export async function merge3(ours: string, base: string, theirs: string): Promise<{ text: string; conflict: boolean }> {
  const dir = await mkdtemp(join(tmpdir(), 'kit-sync-'));
  try {
    await Promise.all(
      [
        ['ours', ours],
        ['base', base],
        ['theirs', theirs],
      ].map(([name, text]) => writeFile(join(dir, name), text)),
    );
    try {
      return { text: await git(dir, ['merge-file', '-p', '-L', 'scheme', '-L', 'kit base', '-L', 'kit', 'ours', 'base', 'theirs']), conflict: false };
    } catch (err) {
      // execFile's error: `code` is the exit status, a positive one the number of conflicts, with the merged text on stdout.
      const e = err as { code?: unknown; stdout?: unknown };
      if (typeof e.code === 'number' && e.code > 0 && typeof e.stdout === 'string') return { text: e.stdout, conflict: true };
      throw err;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export type FileStatus = 'same' | 'merged' | 'conflict' | 'missing';
export interface FileSync {
  path: string;
  status: FileStatus;
  /** The new text, for a merged file. */
  text?: string;
  base?: Base['how'];
  /** The kit commit of that base, for the by-hand note's diff. */
  baseCommit?: string;
  /** A conflict with no marker: a case label the clean merge left twice in one `case` (bash runs only the first arm). */
  dupes?: string[];
}

/**
 * The case labels that appear more than once in one `case ... esac` of a shell script (#1769: a clean merge of
 * guard.sh left two `files)` arms, and bash ran only the first). A line-based scan: it is run on the merged text and on
 * the scheme's own copy, and only labels the merge made twice count.
 */
export function dupCaseLabels(text: string): string[] {
  const frames: Map<string, number>[] = [];
  const dupes = new Set<string>();
  for (const line of text.split('\n')) {
    if (/^\s*#/.test(line)) continue;
    if (/^\s*esac\b/.test(line)) {
      frames.pop();
      continue;
    }
    const top = frames[frames.length - 1];
    const arm = top && line.match(/^\s*\(?\s*([A-Za-z0-9_*?.\/\-"'$\[\]]+(?:\s*\|\s*[A-Za-z0-9_*?.\/\-"'$\[\]]+)*)\s*\)(?:\s|$)/);
    if (arm) {
      const label = arm[1].replace(/\s+/g, '');
      const n = (top.get(label) ?? 0) + 1;
      top.set(label, n);
      if (n > 1) dupes.add(label);
    }
    if (/^\s*case\s.*\sin\s*(#.*)?$/.test(line)) frames.push(new Map());
  }
  return [...dupes];
}

/**
 * What the sync of one scheme would change, without touching it: each kit file the scheme has, merged from its base to
 * the kit's template at `kitRev`. `histories` maps each template to templateHistory's list at `kitRev`.
 */
export async function planScheme(kitDir: string, kitRev: string, histories: Record<string, { commit: string; blob: string }[]>, schemeDir: string, rev = 'HEAD'): Promise<FileSync[]> {
  const plan: FileSync[] = [];
  for (const file of KIT_FILES) plan.push(await planFile(kitDir, kitRev, histories, schemeDir, rev, file));
  return plan;
}

async function planFile(kitDir: string, kitRev: string, histories: Record<string, { commit: string; blob: string }[]>, schemeDir: string, rev: string, file: { template: string; path: string }): Promise<FileSync> {
  const own = await blobAt(schemeDir, rev, file.path);
  const kit = await blobAt(kitDir, kitRev, file.template);
  if (!own || !kit) return { path: file.path, status: 'missing' as const };
  if (own === kit) return { path: file.path, status: 'same' as const };
  const theirs = await git(kitDir, ['cat-file', 'blob', kit]);
  const ours = await git(schemeDir, ['cat-file', 'blob', own]);
  const base = await pickBase(kitDir, histories[file.template] ?? [], schemeDir, rev, file);
  // With no base at all (a template with no history), the copy is taken as the base: nothing comes in.
  const baseText = base ? await git(kitDir, ['cat-file', 'blob', base.blob]) : ours;
  const merged = await merge3(ours, baseText, theirs);
  const info = { base: base?.how, baseCommit: base?.commit };
  if (merged.conflict) return { path: file.path, status: 'conflict' as const, ...info };
  if (merged.text === ours) return { path: file.path, status: 'same' as const, ...info };
  // A clean merge of a shell file can still leave one label twice in a case; bash runs only the first arm.
  if (ours.startsWith('#!')) {
    const before = new Set(dupCaseLabels(ours));
    const dupes = dupCaseLabels(merged.text).filter((l) => !before.has(l));
    if (dupes.length) return { path: file.path, status: 'conflict' as const, ...info, dupes };
  }
  return { path: file.path, status: 'merged' as const, text: merged.text, ...info };
}

/** The mail to a scheme's Taskmaster when files clash: what a minion does by hand (#1769). Held mail, so it stays short. */
export function byHandNote(kitDir: string, kit: string, clashes: FileSync[]): string {
  const diffs = clashes.map((f) => {
    const template = KIT_FILES.find((k) => k.path === f.path)!.template;
    return f.baseCommit
      ? `git -C ${kitDir} diff ${short(f.baseCommit)} ${short(kit)} -- ${template}${f.base === 'closest' ? "   (no trailer: this base is Citadel's best guess of the version the copy came from)" : ''}`
      : `${f.path}: no base found, so use the sha in the last "${TRAILER}" trailer of this scheme's sync commit as the first sha of the same diff`;
  });
  const dupes = clashes.filter((f) => f.dupes?.length).map((f) => `${f.path} (${f.dupes!.map((l) => `${l})`).join(', ')})`);
  return (
    `Kit sync (kit ${short(kit)}): ${list(clashes.map((f) => f.path))} clash with this scheme's own edits, so no sync was made here, not even of the files that merge cleanly. A minion has to take the kit's change by hand:\n` +
    `1. See only the kit's change, not this scheme's own edits mixed in: diff the template between the last sync and the kit (the sha is this scheme's last "${TRAILER}" trailer; mind that more than the notices named may have changed):\n${diffs.join('\n')}\n` +
    `2. Apply those hunks by hand, keeping this scheme's lines.${dupes.length ? ` These merged cleanly but left a case label twice in one case, and bash runs only the first arm: ${dupes.join('; ')}. Merge the arms into one.` : ''} Before shipping, check the result for a case label that appears twice in one case.\n` +
    `3. A fresh worktree has no node_modules: run \`npm ci\` before the scheme's tests. \`tools/guard.sh --self-test\` takes about 2 minutes (plain, then nested): run it in the background on its own, not in one call with other checks.\n` +
    `4. Put "${TRAILER}: ${kit}" in the commit's final trailer block (right above Co-Authored-By, no blank line between them) and touch every file named above, so the next sync merges from there.`
  );
}

/** The scheme repos a round looks at: <projects>/<n>/repo with git, leaving out any repo holding the templates (Citadel's). */
export async function schemeRepos(projectsDir: string, ids: number[]): Promise<{ project: number; dir: string }[]> {
  const repos: { project: number; dir: string }[] = [];
  for (const project of ids) {
    const dir = join(projectsDir, String(project), 'repo');
    if ((await tryGit(dir, ['rev-parse', '--verify', '--quiet', 'HEAD'])) !== null && !(await blobAt(dir, 'HEAD', KIT_FILES[0].template))) repos.push({ project, dir });
  }
  return repos;
}

// ---- The rounds -------------------------------------------------------------------------------------------------

/**
 * Where one scheme stands in a round. none: nothing to sync; pr: behind, but it ships by pull request (no tools/land.sh),
 * so it is only listed; conflict: a file clashes with the scheme's own edits; checking, green, red: its check;
 * queued, shipping, shipped, failed: after a go; elsewhere: the go's login can't push there, so the scheme has its own
 * card; dropped: Not now, or superseded. After a failed ship (#2476): rechecking, the same quick check running on the
 * scheme's main without the sync; waiting, main fails it too, so the sync waits for main to move and pass. retrying (#2538):
 * the ship failed on something passing (CI waiting for room, GitHub), and it ships again by itself at `retry.at`.
 */
export type SchemeState = 'none' | 'pr' | 'conflict' | 'checking' | 'green' | 'red' | 'queued' | 'shipping' | 'shipped' | 'failed' | 'elsewhere' | 'dropped' | 'rechecking' | 'waiting' | 'retrying';
export interface SchemeSync {
  project: number;
  name: string;
  state: SchemeState;
  /** The files the sync changes (merged) or that clash (conflict). */
  files: string[];
  repo: string;
  /** The sync's commit, on branch `kit-sync/<kit short>` in the worktree projects/<n>/kit-sync. */
  commit?: string;
  /** Who said ship it: their GitHub login pushes. */
  by?: Person;
  /** `by` is the standing go's (#2833), not someone's answer to a card. */
  standing?: true;
  /** Its own card, when the go's login couldn't push to it. */
  card?: Card;
  /** Its Taskmaster was mailed about an 'elsewhere' card; carried to the next round while that card is open, so it hears once (#2568). */
  told?: true;
  /**
   * After a failed ship (#2476): `main` the scheme's commit the check ran (or runs) on, `cmd` the command that failed in
   * land.sh ('' its quick check); `checks` and `tries` count the checks on main and the ships kit sync started by itself;
   * `failure` the last ship's; `judging` while the first check after that failure runs. After a CI red (#2824) `ci` is that
   * run, and main is checked in CI. `tip` is the sync branch after the failed ship: once it moves, a fix is there. `fix`:
   * main passes, so only the branch is watched. `moved`: it shipped again once only because main had moved on and passed.
   */
  wait?: { main: string; cmd: string; checks: number; tries: number; failure: { code: number; why: string; tail: string }; judging?: true; ci?: CiRed; tip?: string; fix?: true; moved?: true };
  /** Ships kit sync started by itself after a passing failure (#2538), since the last person's go; `at` the next one's time. */
  retry?: { n: number; at: number };
}
export interface Person {
  id: number;
  name: string;
}
export interface Card {
  ticket: number;
  question: string;
}
export interface Round {
  kit: string;
  blobs: Record<string, string | null>;
  at: number;
  schemes: SchemeSync[];
  /** Citadel's card, when every check ended, one is green and there is no standing go to ship it on. */
  card?: Card;
  /** A person answered Citadel's card, so a later pause (#2665) leaves it as they answered it. */
  answered?: true;
  /** Citadel's chat was told the standing go's link doesn't work, once per break (#2833). */
  broken?: true;
  /** Citadel's chat was told where each stands: what ships by itself, or that nothing is green. */
  told?: true;
}
export interface KitSyncState {
  /** The template blobs the last round started from (or the first look, with nothing behind). */
  blobs: Record<string, string | null>;
  round?: Round;
}

/** What a round needs from the server, so a test can run one on fixture repos. */
export interface KitSyncDeps {
  /** The live checkout: its HEAD's templates are the kit's. */
  kitDir: string;
  /** <data>/projects: scheme repos are <n>/repo there, and a sync's worktree <n>/kit-sync. */
  projectsDir: string;
  /** Where the checks' and ships' host jobs keep their output. */
  runDir: string;
  jobs: Pick<HostJobs, 'startLater' | 'look'>;
  load(): KitSyncState | undefined;
  save(state: KitSyncState): void;
  /** `kit_sync_hold` (#2665): 1 while the scheme's members paused kit sync for it. */
  projects(): { id: number; name: string; kit_sync_hold?: number }[];
  /** The scheme whose repo holds the templates (Citadel): its Taskmaster chat gets the card. */
  home(): number | null;
  /** A scheme's Taskmaster chat (made if it has none yet). */
  chat(project: number): Promise<number | null>;
  /** The standing go (#2833), or why its login can't push now. Without one, a card asks. */
  go?(): Promise<Person | { broken: string }>;
  /** The environment for a job: the host's, plus that person's GitHub login when one is given. */
  env(person: number | null): Record<string, string>;
  /** Whether that environment's GitHub login can push to the repo whose origin is `repo`'s. */
  canPush(repoDir: string, env: Record<string, string>): Promise<boolean>;
  postCard(ticket: number, card: { questions: CardQuestion[]; kind: 'merge'; kitSync: string }): string;
  settle(card: Card, line: string): void;
  /** A line in a chat everyone sees, with no turn. */
  note(ticket: number, text: string): void;
  /** Held mail for a scheme's Taskmaster: in its chat at once, read on its next turn. */
  mail(ticket: number, text: string): void;
  /** An ask that wakes a scheme's Taskmaster now (#2824): something is broken and it is the one to get it fixed. */
  ask(ticket: number, text: string): void;
  /**
   * Whether Citadel's runner pool holds a job of this GitHub run for room on a machine that can take it (#2538): a ship
   * that parked on CI not starting was only waiting its turn. Without a pool, never.
   */
  held?(repo: string, run: number): boolean;
  /** A red CI run's failed jobs' log (#2538), read as that person's GitHub login: the first failed job and its lines. */
  ciLog?(repo: string, run: number, env: Record<string, string>): Promise<CiLog | null>;
  /** GitHub's runs (#2824): re-run a red ship's failed jobs, and run the same CI on the scheme's main. */
  ci?: KitCi;
  now?(): number;
}

const short = (sha: string) => sha.slice(0, 7);
const CHECK_TIMEOUT = 900;
/** Bounds on waiting out a scheme's red main (#2476): checks of a moved main, and ships started without a go. */
const MAX_MAIN_CHECKS = 12;
/** Runs of a scheme's CI on its main are dearer than the local check, so fewer (#2824). */
const MAX_CI_CHECKS = 6;
const MAX_TRIES = 3;
/** How long a re-run or main's run may take, its wait for a runner included, before kit sync stops waiting on it. */
const CI_WAIT_MS = 90 * 60_000;
/** The waits before each ship kit sync starts by itself after a passing failure (#2538): 3 more tries over about 70 min. */
export const RETRY_WAITS_MIN = [10, 20, 40];
/** The states with a job running: a round keeps them, and the server polls fast. */
const RUNNING: SchemeState[] = ['checking', 'queued', 'shipping', 'rechecking'];
const now = (d: KitSyncDeps) => d.now?.() ?? Date.now();
export const SHIP = 'Ship it';
export const NOT_NOW = 'Not now';
export const TRY_AGAIN = 'Try again';

/**
 * The standing go every kit sync ships on, pushed as this person (#2833). Its one home: to hand it to another member, change
 * the login and quote their words.
 */
export const STANDING_GO = { login: 'cara', said: 'Cara, 2026-12-22: "Can we just auto ship the kit syncs? im never going to say no"' };

/** STANDING_GO's person, or why nothing can be pushed as them now: their link is asked of GitHub, never another login's. */
export async function standingGo(users: User[], link: Pick<GithubLink, 'check' | 'token' | 'login'>): Promise<Person | { broken: string }> {
  const person = users.find((u) => u.login === STANDING_GO.login);
  if (!person || person.disabled_at) return { broken: `${STANDING_GO.login}'s account is off or gone` };
  await link.check(person.id, 0);
  if (link.token(person)) return { id: person.id, name: person.name };
  return { broken: link.login(person.id) ? `${person.name}'s GitHub link stopped working` : `${person.name} hasn't linked GitHub` };
}

/**
 * The check before a ship: syntax, the guard's self-test when it changed, then the scheme's own tools/land-test.sh when land.sh changed (KIT_SYNC_LAND, if it has one), then the scheme's quick check (its SMOKE_CMD, else
 * its CHECK, land.sh's default when land.local.sh sets neither), in a fresh worktree, so packages are installed first.
 * KIT_SYNC_CMD, when set, is the command instead: the one a failed ship's land.sh ran, rerun on main (#2476).
 */
export const CHECK_SCRIPT = `set -u
bash -n tools/land.sh || exit
if [ "\${KIT_SYNC_GUARD:-}" = 1 ]; then
  if ! out="$(tools/guard.sh --self-test 2>&1)"; then
    printf '%s\\n' "$out"
    # The scheme's own section may be the cause: run the same self-test on main's guard (the commit before the sync's).
    if git show HEAD~1:tools/guard.sh > tools/.guard-main.sh 2>/dev/null; then
      chmod +x tools/.guard-main.sh
      mainout="$(bash tools/.guard-main.sh --self-test 2>&1)"; mainrc=$?
      rm -f tools/.guard-main.sh
      if [ "$mainrc" != 0 ]; then
        echo "kit sync: main fails it too, so look at this scheme's own guard section, not the kit. Failing cases on main:"
        printf '%s\\n' "$mainout" | grep '^FAIL' || true
      fi
    fi
    exit 1
  fi
fi
CHECK=true SMOKE_CMD=
eval "$(grep -m1 '^CHECK=' tools/land.sh)"
set +u
[ ! -f tools/land.local.sh ] || . tools/land.local.sh || exit
# shortcut: npm only (every scheme with a package.json has a package-lock.json today); add pnpm or yarn when one needs it.
if [ -f package-lock.json ] && [ ! -d node_modules ]; then
  echo "kit sync: installing packages (npm ci)"
  timeout -k 10 ${CHECK_TIMEOUT} npm ci --no-audit --no-fund --loglevel=error || exit
fi
# The scheme's own ship-script test, when the sync changed land.sh (#2642): a hung or red one must fail here, not at the ship.
if [ "\${KIT_SYNC_LAND:-}" = 1 ] && [ -f tools/land-test.sh ]; then
  echo "kit sync: running: bash tools/land-test.sh"
  timeout -k 10 ${CHECK_TIMEOUT} bash tools/land-test.sh || { echo "kit sync: the scheme's tools/land-test.sh failed with the synced land.sh"; exit 1; }
fi
cmd=\${KIT_SYNC_CMD:-\${SMOKE_CMD:-$CHECK}}
echo "kit sync: running: $cmd"
timeout -k 10 ${CHECK_TIMEOUT} bash -c "$cmd"`;

export class KitSync {
  private d: KitSyncDeps;
  /** One step at a time: the timer and a card's answer never run a round's steps over each other. */
  private busy: Promise<unknown> = Promise.resolve();
  /** How long a step may hold the others up (#3085). Past it the next runs beside what is left of it, whose git calls end at their own limit. */
  stepMs = 30 * 60_000;

  constructor(deps: KitSyncDeps) {
    this.d = deps;
  }

  /** Run `fn` after whatever step is in flight. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const step = () => within(this.stepMs, 'Kit sync step', fn());
    const next = this.busy.then(step, step);
    this.busy = next.catch((err) => console.error('Kit sync:', err));
    return next;
  }

  state(): KitSyncState | undefined {
    return this.d.load();
  }

  /**
   * The timer's step (on boot and every few seconds while a round runs; the template look is cheap): a change of the
   * kit's templates starts a round (once no ship of the last one is running), and running checks and ships move on.
   */
  poll(): Promise<void> {
    return this.serial(async () => {
      // deploy.sh moves the checkout before its tests and boot check, and marks that window; its kit may yet be rolled back.
      // The look runs off the server's thread (#2111): it was 6 blocking gits every 10 minutes, each a process start on a busy box.
      const gitDir = (await git(this.d.kitDir, ['rev-parse', '--absolute-git-dir'])).trim();
      if (await exists(join(gitDir, 'cc-deploy', 'unchecked'))) return;
      let s = this.d.load();
      const head = (await git(this.d.kitDir, ['rev-parse', 'HEAD'])).trim();
      const blobs = await templateBlobs(this.d.kitDir, head);
      // A running check or ship keeps its round: superseding would leave its job writing into the next round's folder.
      const shipping = s?.round?.schemes.some((x) => RUNNING.includes(x.state));
      if (JSON.stringify(blobs) !== JSON.stringify(s?.blobs) && !shipping) {
        if (s?.round) await this.supersede(s.round);
        s = { blobs, round: await this.start(head, blobs, s?.blobs ?? {}, s?.round) };
        this.d.save(s);
      }
      if (s?.round) await this.advance(s);
    });
  }

  /** Whether a round has work running (the server polls faster then). */
  active(): boolean {
    return !!this.d.load()?.round?.schemes.some((x) => RUNNING.includes(x.state) || (x.state === 'retrying' && now(this.d) >= (x.retry?.at ?? 0)));
  }

  private worktree(project: number) {
    return join(this.d.projectsDir, String(project), 'kit-sync');
  }
  private jobDir(project: number, what: 'check' | 'ship' | 'main') {
    return join(this.d.runDir, `${project}-${what}`);
  }
  /** Where the quick check runs on a scheme's main without the sync (#2476): a detached worktree of its own. */
  private mainTree(project: number) {
    return join(this.d.projectsDir, String(project), 'kit-sync-main');
  }

  /** Sync every scheme that is behind: merge, commit on its branch in its worktree, start its check. */
  private async start(kit: string, blobs: Record<string, string | null>, prevBlobs: Record<string, string | null>, last?: Round): Promise<Round> {
    const histories = Object.fromEntries(await Promise.all(KIT_FILES.map(async (f) => [f.template, await templateHistory(this.d.kitDir, kit, f.template)] as const)));
    const names = new Map(this.d.projects().map((p) => [p.id, p.name]));
    const round: Round = { kit, blobs, at: Date.now(), schemes: [] };
    // A held scheme (#2665) is left out whole: no plan, no check, no card line and no mail. Its next round after the hold
    // lifts merges from its last Kit-Sync trailer, so what it missed comes with that one.
    const held = this.held();
    for (const { project, dir } of await schemeRepos(
      this.d.projectsDir,
      [...names.keys()].filter((id) => id !== this.d.home() && !held.has(id)),
    )) {
      const name = names.get(project)!;
      let plan: FileSync[];
      try {
        plan = await planScheme(this.d.kitDir, kit, histories, dir);
      } catch (err) {
        console.error(`Kit sync: planning ${name}:`, err);
        round.schemes.push({ project, name, state: 'failed', files: [], repo: dir });
        continue;
      }
      const merged = plan.filter((f) => f.status === 'merged');
      const clashPlan = plan.filter((f) => f.status === 'conflict');
      const clashes = clashPlan.map((f) => f.path);
      const sync: SchemeSync = { project, name, state: 'none', files: merged.map((f) => f.path), repo: dir };
      // Told about its own card in the last round and not dropped or shipped since: that card was replaced, but its Taskmaster was told already (#2568).
      if (last?.schemes.some((o) => o.project === project && o.told && o.state !== 'dropped' && o.state !== 'shipped')) sync.told = true;
      round.schemes.push(sync);
      if (!merged.length && !clashes.length) continue;
      // A scheme with no land.sh ships by pull request: listed only (opening PRs there is out of scope).
      if (!(await blobAt(dir, 'HEAD', KIT_FILES[0].path))) {
        sync.state = 'pr';
        sync.files = [...sync.files, ...clashes];
        continue;
      }
      if (clashes.length) {
        sync.state = 'conflict';
        sync.files = clashes;
        const chat = await this.d.chat(project);
        if (chat) this.d.mail(chat, byHandNote(this.d.kitDir, kit, clashPlan));
        continue;
      }
      try {
        sync.commit = await this.branch(sync, kit, merged);
      } catch (err) {
        console.error(`Kit sync: committing ${name}:`, err);
        sync.state = 'failed';
        continue;
      }
      sync.state = 'checking';
      const guard = merged.some((f) => f.path === KIT_FILES[1].path);
      await this.check(
        sync,
        'check',
        this.worktree(project),
        guard,
        '',
        merged.some((f) => f.path === KIT_FILES[0].path),
      );
      // Saved the moment its check runs, still with the old blobs (the round isn't whole yet): a restart now finds this check in
      // its round and waits for it, instead of starting every check again over the first (ME2).
      this.d.save({ blobs: prevBlobs, round });
    }
    return round;
  }

  /** The quick check (CHECK_SCRIPT) in `cwd`: the sync's worktree before the card, or main's after a failed ship (#2476). */
  private async check(x: SchemeSync, what: 'check' | 'main', cwd: string, guard = false, cmd = '', land = false) {
    await this.d.jobs.startLater({
      dir: this.jobDir(x.project, what),
      cwd,
      // In a heavy slot like every other heavy job (#2112): a round with many schemes behind checks a few at a time. CHECK_TIMEOUT
      // is inside the script, so it times the run and not the wait; the card shows 'checking' while it waits. --here: it needs
      // this worktree. A ship isn't wrapped: land.sh refuses under citadel-heavy and takes its own slot for its suite.
      argv: [join(import.meta.dirname, '../tools/citadel-heavy'), '--here', '--heavy', 'bash', '-c', CHECK_SCRIPT],
      env: { ...this.d.env(null), CITADEL_HEAVY_WHO: `kit sync ${x.name}`, KIT_SYNC_GUARD: guard ? '1' : '0', KIT_SYNC_LAND: land ? '1' : '0', ...(cmd ? { KIT_SYNC_CMD: cmd } : {}) },
      unit: `citadel-kit-sync-${what}-${x.project}-${Date.now()}`,
      description: what === 'check' ? `Kit sync check for ${x.name}` : `Kit sync check of ${x.name}'s main`,
      ticketId: 0,
    });
  }

  /**
   * Check the scheme's `main` commit without the sync (#2476), in a detached worktree; it borrows the sync's installed
   * packages, as the sync changes no package file.
   */
  private async checkMain(x: SchemeSync, main: string, cmd: string) {
    const wt = this.mainTree(x.project);
    await this.dropMain(x);
    await git(x.repo, ['worktree', 'add', '-q', '--detach', wt, main]);
    const modules = join(this.worktree(x.project), 'node_modules');
    if (await exists(modules)) await symlink(modules, join(wt, 'node_modules'));
    x.state = 'rechecking';
    await this.check(x, 'main', wt, false, cmd);
  }

  private async dropMain(x: { project: number; repo: string }) {
    await removeTree(this.mainTree(x.project));
    await tryGit(x.repo, ['worktree', 'prune']);
  }

  /** The sync's branch and commit, in a fresh worktree off the scheme's main. */
  private async branch(sync: SchemeSync, kit: string, merged: FileSync[]): Promise<string> {
    const wt = this.worktree(sync.project);
    const branch = `kit-sync/${short(kit)}`;
    await this.drop(sync);
    await git(sync.repo, ['worktree', 'add', '-q', '-B', branch, wt, 'HEAD']);
    for (const f of merged) await writeFile(join(wt, f.path), f.text!);
    await git(wt, ['add', '--', ...merged.map((f) => f.path)]);
    const msg = `Kit sync: take the kit's ${list(merged.map((f) => f.path.split('/').pop()!))} (Citadel ${short(kit)})\n\nMerged by Citadel's kit sync (#1100) from the kit's templates, keeping this scheme's own edits.\n\n${TRAILER}: ${kit}`;
    await git(wt, ['-c', 'user.name=Citadel', '-c', 'user.email=citadel@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', msg]);
    return (await git(wt, ['rev-parse', 'HEAD'])).trim();
  }

  /** Remove a scheme's sync worktree and any sync branch. */
  private async drop(sync: { project: number; repo: string }) {
    const wt = this.worktree(sync.project);
    // Gone before git's remove, which would walk an installed node_modules file by file on the event loop's thread pool.
    await removeTree(wt);
    await removeTree(this.mainTree(sync.project));
    try {
      await git(sync.repo, ['worktree', 'prune']);
      for (const b of (await git(sync.repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/kit-sync/'])).split('\n').filter(Boolean)) await git(sync.repo, ['branch', '-q', '-D', b]);
    } catch (err) {
      console.error('Kit sync: removing old sync branches:', err);
    }
  }

  /** A newer kit change replaces this round: its cards settle and its branches go. */
  private async supersede(round: Round) {
    if (round.card) this.d.settle(round.card, `Superseded by a newer kit change: a new sync round started`);
    for (const x of round.schemes) {
      if (x.card) this.d.settle(x.card, `Superseded by a newer kit change`);
      if (x.commit) await this.drop(x);
    }
  }

  /** The schemes whose members paused kit sync (#2665). */
  private held(): Set<number> {
    return new Set(
      this.d
        .projects()
        .filter((p) => p.kit_sync_hold)
        .map((p) => p.id),
    );
  }

  /**
   * A scheme paused while a round was open (#2665): its entry leaves the round, its own card settles and its branch goes. A
   * ship someone already said go to is told where it ends in Citadel's chat; nothing goes to the paused scheme's.
   */
  private async holdEntry(round: Round, x: SchemeSync): Promise<boolean> {
    if (x.state === 'dropped' || x.state === 'shipped' || x.state === 'none') return false;
    let ended = '';
    if (x.state === 'checking' || x.state === 'rechecking' || x.state === 'shipping') {
      // Its job runs in the scheme's worktree, so it ends on its own first; nothing is retried or rechecked after it.
      if (x.state === 'rechecking' && x.wait?.ci) await this.dropCiRef(x);
      else {
        const job = await this.d.jobs.look(this.jobDir(x.project, x.state === 'checking' ? 'check' : x.state === 'shipping' ? 'ship' : 'main'), 6000);
        if (!job || job.code === null) return false;
        if (x.state === 'shipping') ended = job.code === 0 ? 'shipped' : 'failed';
      }
    }
    // Queued, retrying or waiting after a go: that person is told it won't ship.
    if (!ended && x.by) ended = 'stopped';
    if (x.card) this.d.settle(x.card, `Dropped: kit sync is paused for ${x.name}`);
    x.card = undefined;
    x.state = ended === 'shipped' ? 'shipped' : 'dropped';
    x.wait = undefined;
    x.retry = undefined;
    if (x.commit) await this.drop(x);
    const home = this.d.home();
    const chat = ended && home !== null ? await this.d.chat(home) : null;
    if (chat) {
      const what = ended === 'shipped' ? `${x.name} shipped ${list(x.files)}` : ended === 'failed' ? `${x.name}'s ship failed (round ${short(round.kit)})` : `${x.name}'s ship won't run`;
      this.d.note(chat, `Kit sync: ${what}. Kit sync is paused for it, so nothing more happens there.`);
    }
    return true;
  }

  /** Move checks and ships on, release what passed once every check ended, and start the next ship in line. */
  private async advance(s: KitSyncState) {
    const round = s.round!;
    let changed = false;
    const held = this.held();
    let pulled = false;
    for (const x of round.schemes) {
      if (held.has(x.project)) {
        if (await this.holdEntry(round, x)) changed = pulled = true;
        continue;
      }
      // Shipped by hand after a failed ship (#2378): its main has the sync's trailer, so its Try again goes.
      if ((x.state === 'failed' || x.state === 'waiting' || x.state === 'retrying') && x.commit && (await this.onMain(round, x))) {
        x.state = 'shipped';
        changed = true;
        if (x.card) this.d.settle(x.card, `Shipped: ${x.name}'s main already has this kit sync`);
        await this.drop(x);
        continue;
      }
      if (x.state === 'waiting') {
        changed = (await this.fixed(round, x)) || (await this.mainMoved(round, x)) || changed;
        continue;
      }
      if (x.state === 'retrying') {
        if (now(this.d) < (x.retry?.at ?? 0)) continue;
        x.state = 'queued';
        changed = true;
        continue;
      }
      if (x.state === 'rechecking' && x.wait?.ci) {
        changed = (await this.ciLook(round, x, x.wait.ci)) || changed;
        continue;
      }
      if (x.state === 'rechecking') {
        const job = await this.d.jobs.look(this.jobDir(x.project, 'main'), 6000);
        if (!job || job.code === null) continue;
        changed = true;
        await this.mainChecked(round, x, job.code, outputTail(job.output));
        continue;
      }
      if (x.state !== 'checking' && x.state !== 'shipping') continue;
      const what = x.state === 'checking' ? 'check' : 'ship';
      const job = await this.d.jobs.look(this.jobDir(x.project, what), 6000);
      if (!job || job.code === null) continue;
      changed = true;
      const tail = outputTail(job.output);
      if (what === 'check') {
        x.state = job.code === 0 ? 'green' : 'red';
        if (x.state === 'red') {
          const chat = await this.d.chat(x.project);
          if (chat)
            this.d.mail(
              chat,
              `Kit sync (kit ${short(round.kit)}): the sync of ${list(x.files)} fails this scheme's check (exit ${job.code}), so it won't ship. The branch is ${branchOf(round)} in ${this.worktree(x.project)}. A minion can fix it there and ship it; the next kit change replaces it. Its last lines:\n\`\`\`\n${tail}\n\`\`\``,
            );
        }
        continue;
      }
      // A red that isn't CI's silence (exit 75) may be the scheme's own (#2476): the same check runs on the main it rebased onto.
      // The whole log, not the tail: land.sh says what it runs before 40 to 60 lines of the check's own output.
      const output = job.code === 0 ? job.output : ((await this.d.jobs.look(this.jobDir(x.project, what), 1 << 20))?.output ?? job.output);
      let f: ShipFailure | null = null;
      let ci: CiLog | null = null;
      let red: { repo: string; run: number } | null = null;
      if (job.code !== 0) {
        // Passing causes ship again by themselves, a few times, before anyone is asked (#2538).
        // CI red: its log is on GitHub, not in land.sh's output, so the failing test is read from there.
        red = x.by ? await this.redRun(x, output) : null;
        ci = red && this.d.ciLog ? await this.d.ciLog(red.repo, red.run, this.d.env(x.by!.id)).catch(() => null) : null;
        f = shipFailure(job.code, output, (repo, run) => this.d.held?.(repo, run) ?? false, ci);
        if ((f.cause === 'room' || f.cause === 'github') && (x.retry?.n ?? 0) < RETRY_WAITS_MIN.length) {
          await this.retryLater(round, x, f, job.code, tail);
          continue;
        }
        if (f.cause !== 'check') {
          const tried = x.retry?.n ? ` Kit sync shipped it again ${x.retry.n} time${x.retry.n === 1 ? '' : 's'} by itself over about ${RETRY_WAITS_MIN.slice(0, x.retry.n).reduce((a, b) => a + b, 0)} min, and it failed each time.` : '';
          await this.shipEnded(round, x, job.code, tail, `${f.why}${tried} ${f.retry}`, f.cause === 'room' || f.cause === 'github');
          continue;
        }
      }
      const cmd = failedCheck(output);
      const main = f ? await this.shipBase(x) : null;
      const checks = x.wait?.checks ?? 0;
      if (f && main) {
        x.wait = { main, cmd: cmd ?? '', checks, tries: x.wait?.tries ?? 0, failure: { code: job.code, why: ci ? f.why.replace(/\.$/, '') : whatBroke(output), tail }, judging: true, tip: (await this.tip(x)) ?? undefined, moved: x.wait?.moved };
        if (cmd === null && red && checks < MAX_CI_CHECKS && (await this.ciRed(x, red.repo, red.run, ci))) continue;
        if (cmd !== null && checks < MAX_MAIN_CHECKS) {
          x.wait.checks++;
          await this.checkMain(x, main, cmd);
          continue;
        }
      }
      // A CI red names its job and failing line from GitHub's log; land.sh's own output only says CI is red.
      await this.shipEnded(round, x, job.code, tail, f ? `${ci ? f.why : `${whatBroke(output)}.`} ${f.retry}` : undefined);
    }
    // Citadel's card with nothing left to ship because its schemes were paused: no one has anything to answer.
    // Only an unanswered one.
    if (pulled && round.card && !round.answered && !round.schemes.some((x) => x.state === 'green' || x.state === 'checking')) {
      this.d.settle(round.card, 'Dropped: kit sync was paused for every scheme on it');
      round.card = undefined;
      round.told = true;
    }
    changed = (await this.lapsed(round)) || changed;
    if (round.schemes.every((x) => x.state !== 'checking') && !round.answered && round.schemes.some((x) => x.state === 'green')) {
      // Saved before the first ship starts, so a restart finds what was queued and told, and does neither again.
      if (await this.release(round)) {
        this.d.save(s);
        changed = true;
      }
    } else if (round.schemes.every((x) => x.state !== 'checking') && !round.card && !round.schemes.every((x) => x.state === 'none' || x.state === 'dropped') && !round.told) {
      // Nothing green: no card, one line in Citadel's chat saying where each stands.
      const home = this.d.home();
      const chat = home === null ? null : await this.d.chat(home);
      if (chat) this.d.note(chat, `Kit sync: the kit's shared scheme files changed, and nothing is ready to ship. ${await this.notShipping(round)}`);
      round.told = true;
      changed = true;
    }
    if (!round.schemes.some((x) => x.state === 'shipping')) {
      const next = round.schemes.find((x) => x.state === 'queued');
      if (next) {
        await this.ship(round, next);
        changed = true;
      }
    }
    if (changed) this.d.save(s);
  }

  /** Where the schemes that don't ship stand, for a line in Citadel's chat; paused ones are in no round, so they are named here. */
  private async notShipping(round: Round): Promise<string> {
    const held = this.held();
    const home = this.d.home();
    const paused = (
      await schemeRepos(
        this.d.projectsDir,
        [...held].filter((id) => id !== home),
      )
    ).map((r) => r.project);
    const names = this.d.projects().filter((p) => paused.includes(p.id));
    return [...standings(round), ...(names.length ? [`Paused, so left out: ${names.map((p) => p.name).join(', ')}.`] : [])].join(' ');
  }

  /**
   * Every check ended and some passed (#2833): on the standing go they are queued, those its login can't push to get their own
   * card, and Citadel's chat gets one line. A card still unanswered, from before the standing go or while its link was broken,
   * settles. With no go to ship on, that card asks. Returns whether anything changed.
   */
  private async release(round: Round): Promise<boolean> {
    const home = this.d.home();
    const chat = home === null ? null : await this.d.chat(home);
    if (!chat) return false;
    const go = await this.d.go?.();
    if (!go || 'broken' in go) {
      const tell = !!go && !round.broken;
      if (tell) round.broken = true;
      if (go && tell) this.d.note(chat, `Kit sync: ${go.broken}, so the kit syncs can't ship by themselves and a card asks instead. They ship by themselves again once it is linked in Settings → Your account.`);
      if (round.card) return tell;
      round.card = { ticket: chat, question: this.d.postCard(chat, { questions: [cardQuestion(round, go?.broken)], kind: 'merge', kitSync: round.kit }) };
      return true;
    }
    const green = round.schemes.filter((x) => x.state === 'green');
    const env = this.d.env(go.id);
    const can = await Promise.all(green.map((x) => this.d.canPush(x.repo, env)));
    if (round.card) this.d.settle(round.card, `Ships by itself, pushed as ${go.name}: kit syncs no longer wait for a go (${STANDING_GO.said})`);
    round.card = undefined;
    round.broken = undefined;
    for (const x of green) Object.assign(x, { state: 'queued', by: go, standing: true });
    const theirs = green.filter((_x, i) => !can[i]);
    for (const x of theirs) await this.elsewhere(round, x);
    const ships = green.filter((x) => x.state === 'queued').map((x) => x.name);
    const lines = [
      ships.length ? `Shipping by themselves, one after another, pushed as ${go.name}: ${ships.join(', ')}.` : 'Nothing ships from here.',
      theirs.length ? `Waiting on a card in the scheme's own chat, as ${go.name}'s GitHub login can't push there: ${theirs.map((x) => x.name).join(', ')}.` : '',
      await this.notShipping(round),
    ];
    this.d.note(chat, `Kit sync: the kit's shared scheme files changed. ${lines.filter(Boolean).join(' ')}`);
    round.told = true;
    return true;
  }

  /**
   * The standing go's link broke mid-round (#2833): what it hasn't shipped yet goes back to ready, for a new card to ask,
   * whatever became of an earlier one. A go that changed hands ships the rest as its new person.
   */
  private async lapsed(round: Round): Promise<boolean> {
    if (round.schemes.some((x) => x.state === 'shipping')) return false;
    const queued = round.schemes.filter((x) => x.state === 'queued' && x.standing);
    if (!queued.length) return false;
    const go = await this.d.go?.();
    if (go && !('broken' in go)) {
      for (const x of queued) x.by = go;
      return false;
    }
    for (const x of queued) Object.assign(x, { state: 'green', by: undefined, standing: undefined });
    if (round.card && !round.answered) this.d.settle(round.card, 'Replaced: more of this round needs a go, so a new card lists all of it');
    round.card = undefined;
    round.answered = undefined;
    return true;
  }

  /**
   * A ship's end: shipped, or failed with a card where its go was given (#2378), saying what broke when known (#2476). The
   * card recommends Try again only when another try can pass as things stand (`canPass`, #2824).
   */
  private async shipEnded(round: Round, x: SchemeSync, code: number, tail: string, why?: string, canPass = false) {
    x.state = code === 0 ? 'shipped' : 'failed';
    // On the standing go the round's one line said it ships (#2833): only one whose trouble was told gets a line that it's over.
    const quiet = x.standing && code === 0 && !x.wait && !x.retry;
    x.wait = undefined;
    x.retry = undefined;
    const home = this.d.home();
    const homeChat = home === null ? null : await this.d.chat(home);
    const line = x.state === 'shipped' ? `Kit sync: ${x.name} shipped ${list(x.files)}, pushed as ${x.by?.name}.` : `Kit sync: ${x.name}'s ship failed (land.sh exit ${code}${code === 75 ? ': CI gave no verdict' : ''}).${why ? ` ${why}` : ''}`;
    if (homeChat && !quiet) this.d.note(homeChat, line);
    if (x.card && !quiet) this.d.note(x.card.ticket, line);
    const chat = await this.d.chat(x.project);
    // A Try again where the go was given (#2378): the scheme's own card's chat, else Citadel's.
    const at = x.card?.ticket ?? homeChat;
    if (x.state === 'failed' && at !== null) x.card = { ticket: at, question: this.d.postCard(at, { questions: [retryQuestion(x, code, why, canPass)], kind: 'merge', kitSync: round.kit }) };
    const again = x.state === 'failed' && at !== null ? ' A Try again card is up for it in the chat the go came from; a fix pushed to the branch ships with it.' : '';
    if (x.state === 'failed' && chat) this.d.mail(chat, `Kit sync (kit ${short(round.kit)}): ${x.by?.name}'s go to ship the sync of ${list(x.files)} here failed in tools/land.sh (exit ${code}). The branch is ${branchOf(round)} in ${this.worktree(x.project)}.${again} Its last lines:\n\`\`\`\n${tail}\n\`\`\``);
    if (x.state === 'shipped') await this.drop(x);
  }

  /**
   * A ship that failed on something passing (#2538): it ships again by itself after the next wait, as the same go, with a
   * line where people look and the output for the scheme's Taskmaster, as a failure has, but no card.
   */
  private async retryLater(round: Round, x: SchemeSync, f: ShipFailure, code: number, tail: string) {
    const n = (x.retry?.n ?? 0) + 1;
    const wait = RETRY_WAITS_MIN[n - 1];
    x.state = 'retrying';
    x.retry = { n, at: now(this.d) + wait * 60_000 };
    const line = `Kit sync: ${x.name}'s ship didn't go through: ${f.why} It ships again by itself in ${wait} min (try ${n} of ${RETRY_WAITS_MIN.length}); nothing to do.`;
    const home = this.d.home();
    const homeChat = home === null ? null : await this.d.chat(home);
    if (homeChat) this.d.note(homeChat, line);
    if (x.card && x.card.ticket !== homeChat) this.d.note(x.card.ticket, line);
    const chat = await this.d.chat(x.project);
    if (chat)
      this.d.mail(
        chat,
        `Kit sync (kit ${short(round.kit)}): ${x.by?.name}'s go to ship the sync of ${list(x.files)} here stopped in tools/land.sh (exit ${code}): ${f.why} Kit sync ships it again by itself in ${wait} min (try ${n} of ${RETRY_WAITS_MIN.length}), so nothing to do. Its last lines:\n\`\`\`\n${tail}\n\`\`\``,
      );
  }

  /** The run that turned a ship red: the one land.sh names, else (a scheme with a CI reader of its own) the commit's on GitHub. */
  private async redRun(x: SchemeSync, output: string): Promise<{ repo: string; run: number } | null> {
    const named = output.match(/completed failure https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)/);
    if (named) return { repo: named[1], run: Number(named[2]) };
    const tip = output.match(/^land: CI is red on ([0-9a-f]{7,40})\b/m);
    const sha = tip && (await tryGit(x.repo, ['rev-parse', '--verify', `${tip[1]}^{commit}`]))?.trim();
    const repo = sha && repoSlug((await tryGit(x.repo, ['remote', 'get-url', 'origin']))?.trim() ?? null);
    const run = sha && repo ? await this.d.ci?.red(repo, sha, this.d.env(x.by!.id)) : null;
    return run && repo ? { repo, run: run.id } : null;
  }

  /** A red CI run's failed jobs, run again once (#2824): a flake passes there with no person asked. False when CI can't be asked. */
  private async ciRed(x: SchemeSync, repo: string, id: number, log: CiLog | null): Promise<boolean> {
    const env = this.d.env(x.by!.id);
    const r = await this.d.ci?.run(repo, id, env);
    if (!r) return false;
    const text = log?.text ?? '';
    const kit = r.branch.match(/^(.*)kit-sync\/(.+)$/);
    const ref = kit ? `${kit[1]}kit-sync-main/${kit[2]}` : `${r.branch}-main`;
    x.wait!.ci = { repo, run: id, path: r.path, url: r.url, at: r.at, attempt: r.attempt, job: log?.job ?? '', failures: failures(text), excerpt: excerpt(text), step: 'rerun', since: now(this.d), ref };
    x.state = 'rechecking';
    if (!(await this.d.ci!.rerun(repo, id, env))) await this.ciMain(x, x.wait!.ci);
    return true;
  }

  /**
   * Run the red workflow on the scheme's main as it is now: a run of it made since the ship's red began counts (its own
   * ships run CI on the commit main moves to), else kit sync starts one on a scratch branch.
   */
  private async ciMain(x: SchemeSync, c: CiRed) {
    const w = x.wait!;
    const env = this.d.env(x.by!.id);
    w.main = (await git(x.repo, ['rev-parse', 'HEAD'])).trim();
    w.checks++;
    Object.assign(c, { step: 'main', since: now(this.d), look: (await this.d.ci!.on(c.repo, w.main, c.path, c.at, env))?.id });
    x.state = 'rechecking';
    if (c.look) return;
    // A push GitHub refuses leaves no run to find; the wait then ends as unsure.
    if (await this.d.ci!.push(x.repo, w.main, c.ref, env)) c.pushed = true;
    else c.since = 0;
  }

  private async dropCiRef(x: SchemeSync) {
    const c = x.wait?.ci;
    if (!c?.pushed) return;
    delete c.pushed;
    await this.d.ci?.push(x.repo, null, c.ref, this.d.env(x.by!.id));
  }

  /** A look at the re-run or main's run (#2824); true when it ended or something was learned. */
  private async ciLook(round: Round, x: SchemeSync, c: CiRed): Promise<boolean> {
    const w = x.wait!;
    const env = this.d.env(x.by!.id);
    const gh = this.d.ci;
    const late = !gh || now(this.d) - c.since > CI_WAIT_MS;
    if (c.step === 'rerun') {
      const r = await gh?.run(c.repo, c.run, env);
      const done = r?.status === 'completed' && r.attempt > c.attempt;
      if (!done && !late) return false;
      if (!done) await this.judged(round, x, 'unsure', `the re-run of its failed job gave no answer in ${CI_WAIT_MS / 60_000} min`, '');
      else if (r.conclusion === 'success') await this.again(round, x);
      else await this.ciMain(x, c);
      return true;
    }
    const r = c.look ? await gh?.run(c.repo, c.look, env) : c.pushed ? await gh?.on(c.repo, w.main, c.path, c.since - 120_000, env, c.ref) : null;
    if (r?.status !== 'completed' && !late) {
      if (!r || c.look === r.id) return false;
      c.look = r.id;
      return true;
    }
    await this.dropCiRef(x);
    if (r?.status !== 'completed') await this.judged(round, x, 'unsure', 'its CI could not be run on main', '');
    else if (r.conclusion === 'success') await this.judged(round, x, 'green', `CI passes on main (${short(w.main)}) now: ${r.url}`, '');
    else if (!RED.includes(r.conclusion ?? '')) await this.judged(round, x, 'unsure', `CI on main ended without a verdict: ${r.url}`, '');
    else {
      const text = (await this.d.ciLog?.(c.repo, r.id, env).catch(() => null))?.text ?? '';
      const same = sameRed(c.failures, failures(text));
      // Main red some other way, after a wait for it: still not the time to ship.
      if (same || !w.judging) await this.judged(round, x, 'red', `CI on main (${short(w.main)}), run now: ${r.url}`, excerpt(text));
      else await this.judged(round, x, 'unsure', `CI on main (${short(w.main)}), run now, is red too but on something else: ${r.url}`, excerpt(text));
    }
    return true;
  }

  /** The failed command's run on main without the sync ended (#2476). */
  private async mainChecked(round: Round, x: SchemeSync, code: number, tail: string) {
    const w = x.wait!;
    await this.dropMain(x);
    const check = w.cmd ? `\`${w.cmd}\`` : 'its quick check';
    if (code === 0) return this.judged(round, x, 'green', `${check} passes on main (${short(w.main)}) without the sync`, '');
    if (code === 124 || code === 137) return this.judged(round, x, 'unsure', `${check} timed out on main (${short(w.main)})`, '');
    return this.judged(round, x, 'red', `${check} on main (${short(w.main)}), exit ${code}`, tail);
  }

  /**
   * Whose red a failed ship's is (#2476, #2824). Main red the same way: the scheme's own, and the sync waits for main to
   * move and pass. Main green: the sync's, and it waits for a fix on its branch. Unsure: it waits for either. The scheme's
   * Taskmaster is asked once per failed ship to get it fixed, and no person is. Main green after it moved: it ships again.
   */
  private async judged(round: Round, x: SchemeSync, main: 'red' | 'green' | 'unsure', check: string, output: string) {
    const w = x.wait!;
    const { failure: f, judging, ci } = w;
    delete w.judging;
    // Main moved on since the ship's rebase and passes now: what broke may be fixed there already. Once only: a busy main
    // moves during every ship, and a red the sync makes would never be asked about.
    const moved = judging && main === 'green' && !w.moved && w.main !== (await this.shipBase(x));
    if (moved) w.moved = true;
    if (moved || (main !== 'red' && !judging)) return this.again(round, x);
    x.state = 'waiting';
    if (!judging) return;
    if (main === 'green') w.fix = true;
    const chat = await this.d.chat(x.project);
    if (!chat) return this.shipEnded(round, x, f.code, f.tail, `${f.why}.`);
    const home = this.d.home();
    const homeChat = home === null ? null : await this.d.chat(home);
    const whose = {
      red: `${x.name}'s main fails the same way without the sync, so it's not the kit's change. Its Taskmaster is asked to fix main, and the sync ships by itself once main passes.`,
      green: `${x.name}'s main passes, so the sync broke it. Its Taskmaster is asked to fix it on the sync's branch, and it ships by itself once the fix is there.`,
      unsure: `Kit sync couldn't tell whether ${x.name}'s main fails the same way. Its Taskmaster is asked to find out and fix it, and the sync ships by itself after.`,
    }[main];
    const line = `Kit sync: ${x.name}'s ship is waiting on a fix: ${f.why}. ${whose} Nothing to do here.`;
    if (homeChat) this.d.note(homeChat, line);
    if (x.card && x.card.ticket !== homeChat) this.d.note(x.card.ticket, line);
    const branch = `on the sync's branch, ${branchOf(round)} in ${this.worktree(x.project)}: commit it there in one commit, once tested, and don't run land.sh; kit sync ships the branch by itself when it moves. If the fix belongs on main instead, ship it there, then rebase that branch onto main. A newer kit change replaces the branch`;
    const what = {
      red: "This scheme's main fails the same way without the sync, tested just now (an older green run on that commit doesn't count), so the red is this scheme's own, not the kit's. Start a fix on main now, unless a minion is on it already: every ship here meets the same red. Once main moves and passes, kit sync ships the sync by itself.",
      green: `This scheme's main passes without the sync, tested just now, so the sync broke it. Start a fix now ${branch}.`,
      unsure: `Kit sync couldn't tell whose red it is. Find out and start a fix now: on main if main fails without the sync (kit sync ships once main moves and passes), else ${branch}.`,
    }[main];
    const block = (title: string, text: string) => (text ? `\n${title}\n\`\`\`\n${text}\n\`\`\`` : '');
    const ship = ci ? `The ship's red CI, re-run once${ci.job ? `, job "${ci.job}"` : ''}: ${ci.url}` : `The ship's output, its last lines (land.sh exit ${f.code}):`;
    this.d.ask(
      chat,
      `Kit sync (kit ${short(round.kit)}): ${x.by?.name}'s go to ship the sync of ${list(x.files)} here failed: ${f.why}. ${what} It ships on the go already given, so there is nothing to ask people.${block(ship, ci ? ci.excerpt : f.tail)}${ci && !ci.excerpt ? `\n${ship}` : ''}${output ? block(`Main: ${check}`, output) : `\nMain: ${check}.`}`,
    );
  }

  /** Ship the same go again by itself (#2476), a few times at most; then a person decides. */
  private async again(round: Round, x: SchemeSync) {
    const w = x.wait!;
    // Shipped by hand meanwhile: main has it, so nothing to ship again.
    if (await this.onMain(round, x)) {
      x.state = 'shipped';
      x.wait = undefined;
      if (x.card) this.d.settle(x.card, `Shipped: ${x.name}'s main already has this kit sync`);
      return this.drop(x);
    }
    if (w.tries >= MAX_TRIES) return this.shipEnded(round, x, w.failure.code, w.failure.tail, `${w.failure.why}. Kit sync shipped it ${MAX_TRIES} times by itself and it failed each time, so it stopped there. Something changed since the last try (a fix, main, or a re-run that passed), so another can pass.`, true);
    w.tries++;
    x.state = 'queued';
  }

  /** A waiting sync's branch moved with nothing left uncommitted (#2824): the fix is there, so it ships again. */
  private async fixed(round: Round, x: SchemeSync): Promise<boolean> {
    const w = x.wait!;
    const tip = w.tip && (await this.tip(x));
    if (!tip || tip === w.tip) return false;
    if ((await tryGit(this.worktree(x.project), ['status', '--porcelain', '-uno']))?.trim() !== '') return false;
    w.tip = tip;
    await this.again(round, x);
    return true;
  }

  /** The sync branch's commit. A rebase under way hasn't moved it yet. */
  private async tip(x: SchemeSync): Promise<string | null> {
    return (await tryGit(x.repo, ['for-each-ref', '--format=%(objectname)', 'refs/heads/kit-sync/']))?.trim() || null;
  }

  /** A waiting sync's look (#2476): once the scheme's main moved, what failed runs on it again; true when it started one. */
  private async mainMoved(round: Round, x: SchemeSync): Promise<boolean> {
    const w = x.wait!;
    if (x.state !== 'waiting' || w.fix) return false;
    const head = (await tryGit(x.repo, ['rev-parse', 'HEAD']))?.trim();
    if (!head || head === w.main) return false;
    const most = w.ci ? MAX_CI_CHECKS : MAX_MAIN_CHECKS;
    if (w.checks >= most) {
      await this.shipEnded(round, x, w.failure.code, w.failure.tail, `${w.failure.why}. ${x.name}'s main stayed red through ${most} checks, so kit sync stopped waiting on it. Its Taskmaster was asked to fix it. ${CHECK_RETRY}`);
      return true;
    }
    if (w.ci) {
      await this.ciMain(x, w.ci);
      return true;
    }
    w.main = head;
    w.checks++;
    await this.checkMain(x, head, w.cmd);
    return true;
  }

  /** The scheme's main commit a failed ship's branch sits on: land.sh leaves a red check's branch on its rebase. */
  private async shipBase(x: SchemeSync): Promise<string | null> {
    const main = (await tryGit(x.repo, ['rev-parse', 'HEAD']))?.trim();
    return (main && (await tryGit(this.worktree(x.project), ['merge-base', 'HEAD', main]))?.trim()) || null;
  }

  /** Whether the scheme's main has a commit with this round's trailer: its sync shipped by hand. Only commits since the round. */
  private async onMain(round: Round, x: SchemeSync): Promise<boolean> {
    const since = `--since=${Math.floor(round.at / 1000) - 86400}`;
    return !!(await tryGit(x.repo, ['log', '-1', '--format=%H', since, '-E', `--grep=^${TRAILER}: ${round.kit}$`, 'HEAD']))?.trim();
  }

  /** The go's login can't push to this scheme: a card of its own asks its members. */
  private async elsewhere(round: Round, x: SchemeSync) {
    x.state = 'elsewhere';
    const chat = await this.d.chat(x.project);
    if (!chat) return;
    // Its own card's go couldn't push either: the card goes up again for a member whose login can.
    if (x.card) this.d.note(chat, `Kit sync: ${x.by!.name}'s GitHub login can't push to this repo either, so nothing shipped. The card is up again for a member whose login can.`);
    else if (!x.told) {
      x.told = true;
      this.d.mail(
        chat,
        `Kit sync (kit ${short(round.kit)}): the sync of ${list(x.files)} is ready and its check passed. Citadel's go (${x.by!.name}) couldn't push to this repo, so it waits on this scheme's own card: any member can ship it, and the push goes out as them. Nothing for you to do but point a member at it. Newer kit changes replace that card with one for the newest kit; you won't be mailed again until it ships or is dropped.`,
      );
    }
    x.card = { ticket: chat, question: this.d.postCard(chat, { questions: [schemeQuestion(round, x)], kind: 'merge', kitSync: round.kit }) };
  }

  /** Start one scheme's ship as the person who said go, or hand it to its own card when their login can't push there. */
  private async ship(round: Round, x: SchemeSync) {
    const env = this.d.env(x.by!.id);
    if (!(await this.d.canPush(x.repo, env))) return this.elsewhere(round, x);
    x.state = 'shipping';
    await this.d.jobs.startLater({
      dir: this.jobDir(x.project, 'ship'),
      cwd: this.worktree(x.project),
      argv: [join(this.worktree(x.project), 'tools/land.sh')],
      env,
      unit: `citadel-kit-sync-ship-${x.project}-${Date.now()}`,
      description: `Kit sync ship for ${x.name}`,
      ticketId: 0,
    });
  }

  /**
   * A person's answer to a kit sync card (Citadel's, or a scheme's own): Ship it queues every green scheme on it, Not now
   * drops their branches. Returns the line for the chat, or throws when the card is no longer live.
   */
  decide(card: Card, choice: string, by: Person): Promise<string> {
    return this.serial(async () => {
      const s = this.d.load();
      const round = s?.round;
      const isHome = round?.card?.ticket === card.ticket && round.card.question === card.question;
      let mine = isHome ? round!.schemes.filter((x) => x.state === 'green') : (round?.schemes.filter((x) => x.card?.question === card.question && (x.state === 'elsewhere' || x.state === 'failed')) ?? []);
      const held = this.held();
      // A scheme paused since the card went up (#2665) isn't shipped, whichever card is answered.
      const paused = mine.filter((x) => held.has(x.project));
      mine = mine.filter((x) => !held.has(x.project));
      if (!mine.length && paused.length) throw new Error(`Kit sync is paused for ${list(paused.map((x) => x.name))}, so nothing ships`);
      if (!round || !mine.length) throw new Error('This kit sync is no longer waiting: a newer kit change replaced it, or it already shipped');
      for (const x of mine) {
        if (choice === SHIP || choice === TRY_AGAIN) Object.assign(x, { state: 'queued', by, standing: undefined, retry: undefined });
        else {
          x.state = 'dropped';
          await this.drop(x);
        }
      }
      if (isHome) round.answered = true;
      this.d.save(s!);
      if (choice === TRY_AGAIN) {
        await this.advance(s!);
        return `Trying the kit sync in ${list(mine.map((x) => x.name))} again, as ${by.name}`;
      }
      if (choice === SHIP) await this.advance(s!);
      return choice === SHIP ? `Shipping the kit sync in ${list(mine.map((x) => x.name))}, one after another, as ${by.name}` : `Dropped the kit sync in ${list(mine.map((x) => x.name))}`;
    });
  }
}

const branchOf = (round: Round) => `kit-sync/${short(round.kit)}`;
function list(items: string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

// Where each scheme stands, as the card and the round's line group them (people read it: no paths or hashes).
const STANDING: [SchemeState, string][] = [
  ['green', 'Ready'],
  ['red', 'Check failed (its Taskmaster has the output)'],
  ['conflict', "Clashes with the scheme's own edits (its Taskmaster has a note)"],
  ['pr', 'Ships by pull request, so not synced here'],
  ['failed', 'The sync could not be made (see the server log)'],
];

/** Each group of schemes in one sentence. A failed one with a commit is a failed ship, which has its own line and card. */
function standings(round: Round): string[] {
  return STANDING.map(([state, label]) => [label, round.schemes.filter((x) => x.state === state && !(state === 'failed' && x.commit)).map((x) => x.name)] as const)
    .filter(([, names]) => names.length)
    .map(([label, names]) => `${label}: ${names.join(', ')}.`);
}

/** Citadel's card: every scheme that is behind and where it stands. `broken`: why the standing go can't ship them (#2833). */
export function cardQuestion(round: Round, broken?: string) {
  const green = round.schemes.filter((x) => x.state === 'green').length;
  return {
    header: 'Kit sync',
    question: `The kit's shared scheme files changed. The server merged the change into every scheme that was behind, keeping each one's own edits, and ran its quick check. ${broken ? `These ship by themselves as a rule, but ${broken}. ` : ''}${standings(round).join(' ')} Ship the ${green} ready one${green === 1 ? '' : 's'}, pushed as you?`,
    options: [
      { label: SHIP, description: "Ships each ready scheme through its own land script, one after another; one you can't push to gets a card of its own", recommended: true },
      { label: NOT_NOW, description: 'Drops the sync branches; the next kit change makes new ones', why_not: 'Those schemes stay on the old shared files until then, and this merge is done over.' },
    ],
  };
}

/**
 * The command a failed land.sh ran that kit sync can run again on main (#2476), from the lines land.sh says as it runs:
 * '' its SMOKE_CMD (the check script's default), the early check's or the in-line check's command, or null for a red
 * that isn't a check (CI, a push, a conflict), which can't be rerun cheaply.
 */
export function failedCheck(output: string): string | null {
  const last = (re: RegExp) => [...output.matchAll(re)].at(-1)?.[1] ?? null;
  if (/^land: smoke: SMOKE_CMD failed/m.test(output)) return '';
  if (/^land: smoke: the check failed on the rebased branch/m.test(output)) return last(/^land: smoke: running (.+) on \S+ rebased onto /gm);
  if (/^land: the check failed on the rebased branch/m.test(output)) return last(/^land: running (.+)$/gm);
  return null;
}

/** What broke, for people (#2476): land.sh's refusal (its last line) and the first failing line before it. */
export function whatBroke(output: string): string {
  const lines = plain(output)
    .split('\n')
    .map((l) => l.trimEnd());
  const cap = (l: string) => (l.length > 240 ? `${l.slice(0, 240)}…` : l);
  const refusal = lines
    .findLast((l) => l.startsWith('land: '))
    ?.slice(6)
    .replace(/ \(full log: [^)]*\)/, '');
  const first = lines.map((l) => l.replace(/^land: smoke: /, '').trim()).find((l) => /^(FAIL\b|not ok\b|✖|×|Error\b|error\b|ERROR\b)/.test(l));
  return [refusal ? `land.sh said "${cap(refusal.split(/, (?:so|before the line) /)[0])}"` : 'land.sh gave no reason', first ? `the first failing line is "${cap(first)}"` : ''].filter(Boolean).join(', and ');
}

/** A failed ship's card (#2378): the same sync through land.sh again, pushed as whoever answers. `why`: what broke (#2476); `canPass`: another try can pass as things stand (#2824). */
export function retryQuestion(x: SchemeSync, code: number, why?: string, canPass = false) {
  return {
    header: 'Kit sync',
    question: `${x.name}'s kit sync ship failed: its land script stopped with exit ${code}${code === 75 ? ' (CI gave no verdict)' : ''}, and its Taskmaster has the output. ${why ?? "Kit sync can't tell why."} Try again, pushed as you?`,
    options: [
      { label: TRY_AGAIN, description: "Ships the same sync through this scheme's land script again", ...(canPass ? { recommended: true } : {}) },
      { label: NOT_NOW, description: 'Drops the sync branch; the next kit change makes a new one', ...(canPass ? { why_not: 'What stopped it can pass on another try, and until it ships the scheme stays on the old shared files.' } : {}) },
    ],
  };
}

/** A scheme's own card, when Citadel's go couldn't push there. */
export function schemeQuestion(round: Round, x: SchemeSync) {
  return {
    header: 'Kit sync',
    question: `Citadel's kit changed its shared scheme files, and the server merged the change into this scheme's copies (${list(x.files.map((f) => f.split('/').pop()!))}), keeping this scheme's own edits. Its quick check passed. Citadel's go couldn't push to this repo, so it waits on yours. Ship it, pushed as you?`,
    options: [
      { label: SHIP, description: "Ships the sync through this scheme's land script", recommended: true },
      { label: NOT_NOW, description: 'Drops the sync branch; the next kit change makes a new one', why_not: 'This scheme stays on the old shared files until then, though the merge is ready and passed its check.' },
    ],
  };
}

/**
 * Why a kit sync ship failed (#2538), from land.sh's output and whether Citadel's runner pool holds its CI: room, CI never
 * started or finished while the pool held a job of it for room on a machine that can take it; runners, CI never started and
 * nothing holds it (the machines are off); github, GitHub or the gh login didn't answer; check, a check or CI was red;
 * conflict, the rebase onto main clashed; other, anything else. room and github pass by themselves.
 */
export type ShipCause = 'room' | 'runners' | 'github' | 'check' | 'conflict' | 'other';
export interface ShipFailure {
  cause: ShipCause;
  /** One plain sentence for people. */
  why: string;
  /** What a person's Try again would change, for the card. */
  retry: string;
}

/** Network and server errors from git or gh: GitHub down or unreachable, not the branch. */
const UNREACHABLE = /Could not resolve host|unable to access 'https:\/\/github\.com|The requested URL returned error: 5\d\d|HTTP 5\d\d|Connection (?:timed out|reset)|Internal Server Error|Service Unavailable|Bad Gateway|API rate limit exceeded/;
const CHECK_RETRY = 'Try again only helps once a fix is pushed to the sync branch, or the test is fixed on main.';
const ONCE_MORE = 'Try again runs the same ship once more, unchanged.';
const ROOM_RETRY = 'Try again can pass once those builds are done.';

export function shipFailure(code: number, output: string, held: (repo: string, run: number) => boolean, ci?: CiLog | null): ShipFailure {
  const text = plain(output);
  const refusal = text
    .split('\n')
    .findLast((l) => l.startsWith('land: '))
    ?.slice(6)
    .replace(/ \(full log: [^)]*\)/, '')
    .trim();
  const said = refusal ? `its land script said "${refusal.length > 240 ? `${refusal.slice(0, 240)}…` : refusal}".` : 'its land script gave no reason.';
  const github: ShipFailure = { cause: 'github', why: "GitHub didn't answer while it waited for CI, so CI's verdict never came.", retry: 'Try again can pass once GitHub answers again.' };
  if (refusal && /\bthe rebase onto \S+ failed\b|\bconflicts with [^,\s]+, before the line\b/.test(refusal))
    return { cause: 'conflict', why: "The sync clashes with changes made on the scheme's main since the sync was made.", retry: 'Try again hits the same clash unless a minion resolves it on the sync branch first; Not now drops it, and the next kit change makes a fresh one on the newer main.' };
  if (refusal?.startsWith("couldn't push") && UNREACHABLE.test(text)) return { ...github, why: "GitHub couldn't be reached when its land script pushed the sync for CI." };
  if (code !== 75) {
    if (ci && /^land: CI is red on/m.test(text)) {
      const test = failures(ci.text)[0];
      return { cause: 'check', why: `CI's "${ci.job}" job failed${test ? `: the first failing line is "${test}"` : ''}.`, retry: CHECK_RETRY };
    }
    if (failedCheck(text) !== null || /^land: (smoke: )?(CI is red on|ci red:)|land_fallback failed/m.test(text)) {
      const test = failures(text)[0];
      return { cause: 'check', why: `A check failed${test ? `: the first failing line is "${test}"` : `, and ${said}`}`, retry: CHECK_RETRY };
    }
    return { cause: 'other', why: `It stopped with exit ${code}: ${said}`, retry: ONCE_MORE };
  }
  if (/That is GitHub or this box's gh login|GitHub didn't answer|API rate limit exceeded/.test(text)) return github;
  if (/runner pool held its run for room/.test(text)) return { cause: 'room', why: "Its CI was waiting for room on a busy machine behind other schemes' builds, longer than its land script waits.", retry: ROOM_RETRY };
  if (/^land: runners starved/m.test(text)) return { cause: 'room', why: 'Its CI started, but its runners were starved: busy with something else, or out of CPU or memory.', retry: 'Try again can pass once a job has finished on those runners.' };
  const runs = [...text.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)/g)];
  const isHeld = () => runs.some(([, r, id]) => held(r, Number(id)));
  if (/hasn't finished within/.test(text)) {
    if (isHeld()) return { cause: 'room', why: "Its CI didn't finish in time because Citadel's runner pool was holding part of it for room on a busy machine.", retry: ROOM_RETRY };
    return { cause: 'other', why: "Its CI ran past its land script's time limit without a verdict.", retry: 'Try again runs it once more; it passes only if CI is quicker this time.' };
  }
  if (/no runner (?:has )?started CI/.test(text)) {
    if (isHeld()) return { cause: 'room', why: "Its CI never started because Citadel's runner pool was holding it for room on a busy machine behind other schemes' builds.", retry: ROOM_RETRY };
    return { cause: 'runners', why: "Its CI never started, and Citadel's runner pool isn't holding it for room, so the machines that run this scheme's CI are probably off or not lent to it.", retry: 'Try again only helps once a machine that runs its CI is on again.' };
  }
  return { cause: 'other', why: `CI gave no verdict: ${said}`, retry: ONCE_MORE };
}
