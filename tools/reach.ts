// The tests that really reach what a branch changed (#3209; Cara, 2026-12-31, "Pick from real reads"), for
// `citadel-test --affected`, beside tools/affected.ts's own picks:
//   node tools/reach.ts [--root <repo>] [--base <ref>]
// Prints `run <test> <why>` lines, tab-separated, and a `note <words>` line when there is no fresh record to pick from.
// The record is the nightly one of .github/workflows/test-reads.yml (tools/test-reads.ts): the functions each test runs,
// in the server and in the page, and the files it reads as text. For each function or file the branch changed, a test
// counts by how many tests share it: one of three that run a function is about it, one of three hundred just starts a
// server. So a test is picked when (tests sharing it) x (its seconds) is at most PRICE; the rest is CI's.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

/** `read`: tests (by index) whose own process reads the file as text; `child`: a process they start does. `fns`: first line, last line, the tests that run it (only how many, past 200). */
export type Reads = { sha: string; at: number; tests: string[]; secs: number[]; files: Record<string, { read: number[]; child: number[]; fns: [number, number, number[] | number][] }> };
/** One changed file: its lines as the branch has them, [first, count] (count 0: lines went after `first`). */
export type Change = { path: string; added: boolean; lines: [number, number][]; newImport: boolean };
type Hunk = { o: number; oc: number; n: number; nc: number };

// Priced on the last 40 ships of 2026-12-31: 200 picks a median of 150 s of recorded test time, 400 near twice that.
const PRICE = 200;
const NAMED = 60; // a test named after a changed file it reaches (src/schedules.ts, schedules-api.test.ts) is about it however many share it: only its seconds count
const CROWD = 60; // past this many sharing it, even a quick test says nothing about the change
// They check what a module loads, which no function or text of the changed file shows: any new import can break them.
const IMPORT_TESTS = ['test/boot-imports.test.ts', 'test/deploy.test.ts', 'test/off-thread-reads.test.ts', 'test/worker-tla.test.ts'];
const PAGE_IMPORT_TESTS = ['test/deploy.test.ts', 'test/typecheck.test.ts'];

export const hunks = (diff: string): Hunk[] => [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => ({ o: Number(m[1]), oc: Number(m[2] ?? 1), n: Number(m[3]), nc: Number(m[4] ?? 1) }));

/** Where lines of the branch's file were in the recorded one, given the diff from the recorded to the branch's. */
export function back(lines: [number, number][], from: Hunk[]): [number, number][] {
  const out: [number, number][] = [];
  for (const [first, count] of lines)
    for (let l = first; l < first + Math.max(1, count); l++) {
      const inside = from.find((h) => (h.nc ? l >= h.n && l < h.n + h.nc : l === h.n && !count));
      let shift = 0;
      for (const h of from) if (l >= h.n + Math.max(1, h.nc)) shift += h.oc - h.nc;
      out.push(inside ? [inside.o, inside.oc] : [l + shift, count && 1]);
    }
  return out;
}

export function reach(rec: Reads, changes: Change[], from: (path: string) => Hunk[]): Map<string, string> {
  const picked = new Map<string, string>();
  const known = new Set(rec.tests);
  const pick = (tests: number[], path: string, what: string) => {
    for (const i of tests) {
      const test = rec.tests[i];
      if (picked.has(test) || tests.length > CROWD) continue;
      if (tests.length * Math.max(1, rec.secs[i]) <= PRICE) picked.set(test, `${what} ${path}, as ${tests.length} test${tests.length === 1 ? ' does' : 's do'}`);
    }
  };
  for (const c of changes) {
    if (c.newImport) for (const t of [...(/^(src\/|server\.ts)/.test(c.path) ? IMPORT_TESTS : []), ...(c.path.startsWith('public/') ? PAGE_IMPORT_TESTS : [])]) if (known.has(t)) picked.set(t, `new import in ${c.path}`);
    const f = rec.files[c.path];
    if (!f) {
      if (c.added) pick(readsAllLike(rec, c.path), c.path, 'reads files like');
      continue;
    }
    const stem = basename(c.path, extname(c.path));
    rec.tests.forEach((test, i) => {
      if (!basename(test).startsWith(`${stem}-`) || rec.secs[i] > NAMED || picked.has(test)) return;
      if (f.fns.some((fn) => typeof fn[2] !== 'number' && fn[2].includes(i))) picked.set(test, `named after ${c.path}`);
    });
    pick(f.read, c.path, 'reads');
    pick(f.child, c.path, 'starts a program that reads');
    for (const [first, count] of back(c.lines, from(c.path)))
      for (let l = first; l < first + Math.max(1, count); l++) {
        // The innermost function around the line that any test ran; between two lines, one that holds both.
        let best: [number, number, number[] | number] | undefined;
        for (const fn of f.fns) {
          const ran = typeof fn[2] === 'number' || fn[2].length > 0;
          if (ran && fn[0] <= l && fn[1] >= (count ? l : l + 1) && (!best || fn[1] - fn[0] < best[1] - best[0])) best = fn;
        }
        if (best && typeof best[2] !== 'number') pick(best[2], c.path, `runs lines ${best[0]}-${best[1]} of`);
      }
  }
  return picked;
}

/** The tests that read nearly every file like a new one: same folder and ending, or (a skill's SKILL.md) same name in the folders beside. */
function readsAllLike(rec: Reads, path: string): number[] {
  const all = Object.keys(rec.files);
  let like = all.filter((p) => dirname(p) === dirname(path) && extname(p) === extname(path));
  if (like.length < 3) like = all.filter((p) => dirname(dirname(p)) === dirname(dirname(path)) && basename(p) === basename(path));
  if (like.length < 3) return [];
  const n = new Map<number, number>();
  for (const p of like) for (const i of rec.files[p].read) n.set(i, (n.get(i) ?? 0) + 1);
  return [...n].filter(([, k]) => k >= like.length * 0.8).map(([i]) => i);
}

const git = (root: string, ...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });

/** What changed between two commits, or from `base` to the files as they are (`to` left out; untracked ones count). */
export function changesOf(root: string, base: string, to?: string): Change[] {
  const range = to ? [base, to] : [base];
  const status = git(root, 'diff', '--no-renames', '--name-status', ...range)
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('\t'));
  const fresh = to ? [] : git(root, 'ls-files', '--others', '--exclude-standard').split('\n').filter(Boolean);
  const isImport = /^\+.*(\bfrom\s*|\bimport\s*\(?\s*|\bnew URL\(\s*)['"]\.{1,2}\//m;
  return [
    ...status.map(([s, path]) => {
      const diff = git(root, 'diff', '-U0', '--no-renames', ...range, '--', path);
      return { path, added: s === 'A', lines: hunks(diff).map((h): [number, number] => [h.n, h.nc]), newImport: isImport.test(diff) };
    }),
    ...fresh.map((path) => ({ path, added: true, lines: [], newImport: isImport.test(readFileSync(join(root, path), 'utf8').replace(/^/gm, '+')) })),
  ].filter((c) => !c.path.startsWith('test/'));
}

/**
 * The newest record, from the scheme's CI store by the turn's own key, as tools/citadel-db reads: the store's folder is on
 * the server alone, and a turn may run on a lent machine or in a container. A string says why there is none.
 */
async function newest(): Promise<Reads | string> {
  const { CITADEL_TEST_READS: file, COORDINATOR_API: api, COORDINATOR_TOKEN: token, COORDINATOR_PROJECT: project } = process.env;
  let bytes: Uint8Array;
  if (file) bytes = readFileSync(file);
  else if (!api || !token || !project) return "it is read with a turn's key, and this isn't a turn";
  else {
    try {
      const res = await fetch(`${api.replace(/\/$/, '')}/api/projects/${project}/ci-files/latest?workflow=test-reads.yml&name=test-reads.json.gz`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return res.status === 404 ? '.github/workflows/test-reads.yml makes it nightly' : `the server said ${res.status}`;
      bytes = new Uint8Array(await res.arrayBuffer());
    } catch {
      return "the server didn't answer";
    }
  }
  return JSON.parse(gunzipSync(bytes).toString());
}

if (import.meta.main) {
  const arg = (name: string, or: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : or);
  const root = resolve(arg('--root', join(import.meta.dirname, '..')));
  const rec = await newest();
  if (typeof rec === 'string') console.log(`note\tno record of what tests reach (${rec}), so the pick goes by the map and names alone`);
  else {
    const days = Math.floor((Date.now() - rec.at) / 86_400_000);
    if (days > 7) console.log(`note\tthe record of what tests reach is ${days} days old: .github/workflows/test-reads.yml has stopped making it`);
    const changes = changesOf(root, git(root, 'merge-base', arg('--base', 'main'), 'HEAD').trim());
    const run = reach(rec, changes, (path) => hunks(git(root, 'diff', '-U0', rec.sha, '--', path)));
    for (const [test, why] of run) if (existsSync(join(root, test))) console.log(`run\t${test}\t${why}`);
  }
}
