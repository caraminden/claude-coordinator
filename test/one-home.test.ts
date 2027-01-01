// One way to do it (#1790): a helper with a home (.claude/rules/one-home.md) has no second copy. Each family's
// pattern finds a copy by its shape, whatever it is called; `kept` names the copies that truly differ, with why.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

interface Family {
  /** What a new copy should use instead. */
  use: string;
  copy: RegExp;
  /** The only files it is about; every file when left out. */
  only?: string[];
  /** Files it isn't about: run as their own programs, not by the server. */
  skip?: RegExp;
  /** Copies the pattern must find (the old code's shapes), so a pattern that stops matching goes red. */
  planted: string[];
  /** Files that keep copies: how many, and why. */
  kept: Record<string, { copies: number; why: string }>;
}

const FAMILIES: Record<string, Family> = {
  wait: {
    use: "import { setTimeout as sleep } from 'node:timers/promises' (sleep(ms, undefined, { ref: false }) to not hold the process open)",
    copy: /new Promise(?:<[^>]*>)?\(\s*\(?(\w+)\)?\s*=>\s*(?:void\s+|\{\s*)?setTimeout\(\s*(?:\(\)\s*=>\s*)?\1\s*(?:\(\))?\s*,/g,
    planted: ['const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));', 'new Promise<void>((done) => setTimeout(() => done(), ms))', 'new Promise((r) => {\n  setTimeout(r, 5);\n})'],
    kept: {
      'tools/ui-sweep.ts': { copies: 1, why: 'runs in the browser page, inside a string' },
      'tools/ui-shot.ts': { copies: 2, why: 'runs in the browser page, inside a string' },
      'tools/citadel-android-mic.ts': { copies: 1, why: 'runs in the browser page, inside a string' },
    },
  },
  'JSON lines': {
    use: 'jsonLines in src/json-lines.ts',
    copy: /while \(\((\w+) = \w+\.indexOf\('\\n'\)\) (?:>= 0|> -1|!== -1)\)|\bcreateInterface\(\s*\{\s*input\b/g,
    planted: ["while ((nl = buf.indexOf('\\n')) >= 0) {", "createInterface({ input: child.stdout }).on('line', (line) => JSON.parse(line));"],
    kept: {
      'src/openrouter.ts': { copies: 1, why: 'server-sent events, not a JSON value a line' },
      // readline also hands over a last line with no newline, and splits at U+2028: moving one is a behaviour change.
      'src/replay.ts': { copies: 2, why: "its own stdin, and a stand-in turn's output, on readline" },
      'src/mcp.ts': { copies: 1, why: 'its own stdin, on readline' },
      'src/machine-mcp.ts': { copies: 1, why: 'its own stdin, on readline' },
      'src/handover.ts': { copies: 2, why: 'plain words, not JSON' },
      'src/ports.ts': { copies: 1, why: 'plain text' },
      'tools/boot-check-claude.ts': { copies: 1, why: 'pulls replies one at a time (async iterator)' },
      'tools/prompt-evals/stub.ts': { copies: 1, why: 'its own stdin, on readline' },
      'tools/review-escapes/fake-claude.mjs': { copies: 2, why: 'a fake outside src/, on readline' },
    },
  },
  'error alias': {
    use: "throw new HttpError(400, '…')",
    copy: /\((\w+): string\)(?:: HttpError)? => new HttpError\(\d+, \1\)/g,
    planted: ['const bad = (msg: string) => new HttpError(400, msg);'],
    kept: {},
  },
  'file reply': {
    use: 'sendFile in src/http.ts',
    copy: /pipeline\(createReadStream\([^()]*\), (?:ctx\.)?res\)/g,
    planted: ['await pipeline(createReadStream(file), ctx.res).catch(() => {});', 'await pipeline(createReadStream(file.path), res);'],
    kept: {
      'src/http.ts': { copies: 1, why: 'the home' },
      'src/routes/files.ts': { copies: 1, why: 'answers ranges' },
      'src/machine-jobs.ts': { copies: 1, why: 'a broken send is an error there, and there is no HEAD' },
    },
  },
  setting: {
    use: 'a named setting in src/config.ts',
    // Not `delete process.env.X`: server.ts takes its secrets out after reading them.
    copy: /(?<!delete )\bprocess\.env(?:\.\w|\[|\?\.)|\} = process\.env\b/g,
    only: ['server.ts'],
    planted: ["const HOST = process.env.HOST ?? '127.0.0.1';", "process.env['HOST']", 'const { HOST } = process.env;'],
    kept: {},
  },
  'program start': {
    use: "execFile from src/program-thread.ts: Node's own holds the event loop until the program is loaded (#3241)",
    copy: /^import [^;]*\bexecFile\b[^;]*'node:child_process'/gm,
    skip: /^tools\//,
    planted: ["import { execFile } from 'node:child_process';", "import { type ChildProcess, execFile, spawn } from 'node:child_process';"],
    kept: {
      'src/app-copy.ts': { copies: 1, why: 'waits for its child to be gone' },
      'src/brief-names.ts': { copies: 1, why: 'writes to its child' },
      'src/cloud-turn.mjs': { copies: 1, why: 'its own process' },
      'src/code-counts.ts': { copies: 1, why: 'writes to its child' },
      'src/gh-helper.ts': { copies: 1, why: 'its own process' },
      'src/handover.ts': { copies: 1, why: 'the last thing an old server does' },
      'src/host-check.ts': { copies: 1, why: 'writes to its child' },
      'src/land.ts': { copies: 1, why: 'a pipeline file, run once a ship' },
      'src/mcp-scheme.ts': { copies: 1, why: "a turn's process" },
      'src/needs-probe.mjs': { copies: 1, why: 'its own process' },
      'src/realtime.ts': { copies: 1, why: 'run at a start and a setting change' },
      'src/review-describe.ts': { copies: 1, why: 'writes to its child' },
      'src/watchdog.ts': { copies: 1, why: 'its own process' },
      'src/work-flow.ts': { copies: 1, why: 'writes to its child' },
    },
  },
};

const root = join(import.meta.dirname, '..');
const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', 'server.ts', 'src', 'tools'], { cwd: root, encoding: 'utf8' })
  .split('\0')
  .filter((f) => /\.(ts|mjs|js)$/.test(f) && existsSync(join(root, f)));

const linesOf = (text: string, copy: RegExp) => [...text.matchAll(copy)].map((m) => text.slice(0, m.index).split('\n').length);

for (const [name, family] of Object.entries(FAMILIES)) {
  test(`${name}: no copy outside its home`, () => {
    const extra: string[] = [];
    for (const f of (family.only ?? files).filter((x) => !family.skip?.test(x))) {
      const lines = linesOf(readFileSync(join(root, f), 'utf8'), family.copy);
      const kept = family.kept[f]?.copies ?? 0;
      if (lines.length > kept) extra.push(`${f}:${lines.join(',')}${kept ? ` (${kept} kept: ${family.kept[f].why})` : ''}`);
      else if (lines.length < kept) extra.push(`${f}: ${lines.length} left of ${kept}; lower its count in test/one-home.test.ts`);
    }
    assert.deepEqual(extra, [], `Use ${family.use}. See .claude/rules/one-home.md.`);
  });

  test(`${name}: a planted copy is found`, () => {
    for (const p of family.planted) assert.equal(linesOf(p, family.copy).length, 1, p);
  });
}

test('the server starts programs on their own thread from before its first watchdog ping', () => {
  const server = readFileSync(join(root, 'server.ts'), 'utf8');
  const at = server.indexOf('\nstartProgramThread();');
  assert.ok(at > 0 && at < server.indexOf('startWatchdog();'));
});
