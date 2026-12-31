// What each test file really reaches (#3209): node tools/test-reads.ts record <out.jsonl> <test file>...
// Runs each file and writes a line for it: its seconds, the repo files its processes opened as text, and the functions
// they ran, from V8's coverage (node writes it for every process it starts; test/browser.ts writes the page's).
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  await new Promise((r) => setTimeout(r, 300)); // its server's last coverage file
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
  const part = /^(\d+)\/(\d+)$/.exec(named[0] ?? '');
  const files = part ? everyTest().filter((_, i) => i % Number(part[2]) === Number(part[1])) : named;
  if (cmd !== 'record' || !files.length) {
    console.error('usage: node tools/test-reads.ts record <out.jsonl> <part>/<parts> | <test file>...');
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
