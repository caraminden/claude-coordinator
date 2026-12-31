// What each test file really reaches (#3209), recorded nightly by .github/workflows/test-reads.yml for tools/reach.ts:
//   node tools/test-reads.ts record <out.jsonl> <part>/<parts> | <test file>...
//   node tools/test-reads.ts merge <out.json.gz> <jsonl>...
// Runs each file and writes a line for it: its seconds, the repo files its processes opened as text, and the functions
// they ran, from V8's coverage (node writes it for every process it starts; test/browser.ts writes the page's).
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import type { Reads } from './reach.ts';

const ROOT = resolve(import.meta.dirname, '..');
const SOURCE = /^(server\.ts|(src|public|tools)\/.*\.(ts|mjs|cjs|js))$/;

type Script = { url: string; functions: { functionName: string; ranges: { startOffset: number; endOffset: number; count: number }[] }[] };
/** One test file's line. `fn`: source file -> "first-last" line ranges of the functions run; `all`: every function seen in it. */
export type Reach = { test: string; ok: boolean; secs: number; own: string[]; child: string[]; fn: Record<string, string[]>; all: Record<string, string[]> };

const lineOf = (starts: number[], at: number) => {
  let lo = 0;
  for (let hi = starts.length; hi - lo > 1; ) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= at) lo = mid;
    else hi = mid;
  }
  return lo + 1;
};
const starts = new Map<string, number[]>();
function lineStarts(file: string): number[] {
  let s = starts.get(file);
  if (!s) {
    s = [0];
    const text = readFileSync(join(ROOT, file), 'utf8');
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) s.push(i + 1);
    starts.set(file, s);
  }
  return s;
}
/** A script's repo path: a file: URL under the repo, or a page's module, which the server serves from public/. */
function repoPath(url: string): string | null {
  const bare = url.replace(/[?#].*/, '');
  let p: string;
  if (bare.startsWith('file:')) {
    const abs = fileURLToPath(bare);
    if (!abs.startsWith(`${ROOT}/`)) return null;
    p = abs.slice(ROOT.length + 1);
  } else if (/^https?:/.test(bare)) {
    // Under whatever prefix the test serves it (/c/, a version, /apps/_citadel/): the longest tail that is a file.
    const parts = new URL(bare).pathname.split('/').filter(Boolean);
    while (parts.length && !existsSync(join(ROOT, 'public', ...parts))) parts.shift();
    if (!parts.length) return null;
    p = `public/${parts.join('/')}`;
  } else return null;
  return SOURCE.test(p) && existsSync(join(ROOT, p)) ? p : null;
}

/** The parts as one record, by source file. A set of more than MOST tests keeps only its size: no pick would take it. */
const MOST = 200;
export function merge(parts: Reach[], sha: string, at: number): Reads {
  const tests = parts.map((r) => r.test);
  const files: Reads['files'] = {};
  const file = (p: string) => (files[p] ??= { read: [], child: [], fns: [] });
  const fns = new Map<string, Map<string, number[]>>();
  parts.forEach((r, i) => {
    // A file the test also ran is one it loaded or served to a page, not text it checks.
    for (const p of r.own) if (!r.fn[p]) file(p).read.push(i);
    for (const p of r.child) if (!r.fn[p]) file(p).child.push(i);
    for (const [p, keys] of Object.entries(r.all)) {
      const ran = new Set(r.fn[p]);
      const m = fns.get(p) ?? new Map<string, number[]>();
      fns.set(p, m);
      for (const k of keys) {
        const by = m.get(k) ?? [];
        if (ran.has(k)) by.push(i);
        m.set(k, by);
      }
    }
  });
  for (const [p, m] of fns)
    for (const [k, by] of m) {
      const [first, last] = k.split('-').map(Number);
      file(p).fns.push([first, last, by.length > MOST ? by.length : by]);
    }
  return { sha, at, tests, secs: parts.map((r) => r.secs), files };
}

const everyTest = () =>
  readdirSync(join(ROOT, 'test'))
    .filter((f) => /\.test\.(ts|js)$/.test(f))
    .sort()
    .map((f) => `test/${f}`);

async function recordOne(test: string): Promise<Reach> {
  const dir = mkdtempSync(join(tmpdir(), 'test-reads-'));
  const cov = join(dir, 'cov');
  mkdirSync(cov);
  const t0 = Date.now();
  const hook = `--require="${join(import.meta.dirname, 'test-reads-hook.cjs')}"`;
  const env = { ...process.env, CITADEL_READS_DIR: dir, CITADEL_READS_ROOT: ROOT, CITADEL_READS_TEST: test, NODE_V8_COVERAGE: cov, NODE_DISABLE_COMPILE_CACHE: '1', NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} ${hook}`.trim() };
  const proc = spawn(process.execPath, ['--test-force-exit', '--test-timeout=180000', test], { cwd: ROOT, env, stdio: ['ignore', 'ignore', 'ignore'], timeout: 400_000, killSignal: 'SIGKILL' });
  const code = await new Promise((r) => proc.once('exit', r));
  const secs = Math.round((Date.now() - t0) / 100) / 10;
  await sleep(300); // its server's last coverage file
  const run = new Map<string, Set<string>>();
  const all = new Map<string, Set<string>>();
  for (const f of readdirSync(cov)) {
    let scripts: Script[];
    try {
      scripts = JSON.parse(readFileSync(join(cov, f), 'utf8')).result;
    } catch {
      continue; // cut short by a kill
    }
    for (const s of scripts) {
      const p = repoPath(s.url);
      if (!p) continue;
      const at = lineStarts(p);
      if (!run.has(p)) run.set(p, new Set());
      if (!all.has(p)) all.set(p, new Set());
      for (const fn of s.functions) {
        const key = `${lineOf(at, fn.ranges[0].startOffset)}-${lineOf(at, fn.ranges[0].endOffset)}`;
        all.get(p)!.add(key);
        if (fn.ranges[0].count) run.get(p)!.add(key);
      }
    }
  }
  const reads = (who: string) =>
    existsSync(join(dir, `reads.${who}`))
      ? [
          ...new Set(
            readFileSync(join(dir, `reads.${who}`), 'utf8')
              .split('\n')
              .filter(Boolean),
          ),
        ].sort()
      : [];
  const out = { test, ok: code === 0, secs, own: reads('own'), child: reads('child'), fn: Object.fromEntries([...run].map(([p, s]) => [p, [...s]])), all: Object.fromEntries([...all].map(([p, s]) => [p, [...s]])) };
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  return out;
}

if (import.meta.main) {
  const [cmd, out, ...named] = process.argv.slice(2);
  if (cmd === 'merge' && named.length) {
    const parts = named.flatMap((f) =>
      readFileSync(f, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Reach),
    );
    const missing = everyTest().length - parts.length;
    // Half a record would quietly unpick the other half's tests, so the last whole one stays.
    if (missing > everyTest().length / 50) throw new Error(`${missing} test files have no record`);
    // The same for a recorder that ran but saw nothing: a few tests are always red under coverage, never one in twenty.
    const blind = parts.filter((r) => !r.ok || !Object.keys(r.all).length).length;
    if (blind > parts.length / 20) throw new Error(`${blind} of ${parts.length} test files failed or ran nothing while recorded`);
    if (!parts.some((r) => r.own.length)) throw new Error('no test read a file, so tools/test-reads-hook.cjs is not noting them');
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
    writeFileSync(out, gzipSync(JSON.stringify(merge(parts, sha, Date.now()))));
    process.exit(0);
  }
  const part = /^(\d+)\/(\d+)$/.exec(named[0] ?? '');
  const files = part ? everyTest().filter((_, i) => i % Number(part[2]) === Number(part[1])) : named;
  if (cmd !== 'record' || !files.length) {
    console.error('usage: node tools/test-reads.ts record <out.jsonl> <part>/<parts> | <test file>..., or merge <out.json.gz> <jsonl>...');
    process.exit(2);
  }
  const queue = [...files];
  await Promise.all(
    Array.from({ length: Math.max(1, availableParallelism() >> 1) }, async () => {
      for (let t; (t = queue.shift()); ) {
        const r = await recordOne(t);
        appendFileSync(out, `${JSON.stringify(r)}\n`);
        console.log(`${r.ok ? 'ok ' : 'RED'} ${r.secs}s ${t}: ${r.own.length} own, ${r.child.length} child, ${Object.keys(r.fn).length} modules`);
      }
    }),
  );
}
