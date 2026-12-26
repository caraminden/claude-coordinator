import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const made: string[] = [];
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
const script = join(import.meta.dirname, '..', 'kit/skills/self-review/scripts/side-check.sh');

test('side-check keeps output, stdin passthrough and the exit status', () => {
  const t = mkdtempSync(join(tmpdir(), 'sc-'));
  made.push(t);
  const r = spawnSync(script, ['x', 'sh', '-c', 'cat; echo err >&2; exit 4'], { env: { ...process.env, TMPDIR: t }, input: 'hello' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.toString(), `side-check x: exit 4, did not finish; output in ${join(t, 'side-checks')}/x.out, .err\n`);
  const d = join(t, 'side-checks');
  assert.equal(readFileSync(join(d, 'x.out'), 'utf8'), 'hello\nside-check x: did not finish (exit 4). Anything above is partial; finding nothing here is not a clean result.\n');
  assert.equal(readFileSync(join(d, 'x.err'), 'utf8'), 'err\n');
  assert.equal(readFileSync(join(d, 'x.exit'), 'utf8').trim(), '4');
  assert.ok(existsSync(join(d, 'x.start')) && existsSync(join(d, 'x.end')));
});

const runIn = (args: string[]) => {
  const t = mkdtempSync(join(tmpdir(), 'sc-'));
  made.push(t);
  const r = spawnSync(script, args, { env: { ...process.env, TMPDIR: t } });
  return { line: r.stdout.toString(), out: readFileSync(join(t, 'side-checks', `${args[0]}.out`), 'utf8') };
};

test('a check that exits 0 leaves .out as the command wrote it', () => {
  const r = runIn(['x', 'printf', 'no newline']);
  assert.equal(r.out, 'no newline');
  assert.match(r.line, /^side-check x: exit 0; output in /);
});

test('a skipped check that wrote nothing does not leave an empty .out', () => {
  const r = runIn(['codex', 'sh', '-c', 'exit 4']);
  assert.equal(r.out, 'side-check codex: did not finish (exit 4). Anything above is partial; finding nothing here is not a clean result.\n');
});

test('.exit appears only once .out is complete', () => {
  const t = mkdtempSync(join(tmpdir(), 'sc-'));
  made.push(t);
  // The script runs `tail` while it finishes .out: a fake one records whether .exit was there already.
  writeFileSync(join(t, 'tail'), '#!/bin/sh\n[ -e "$TMPDIR/side-checks/x.exit" ] && touch "$TMPDIR/early"\nPATH=${PATH#*:} exec tail "$@"\n', { mode: 0o755 });
  spawnSync(script, ['x', 'sh', '-c', 'exit 4'], { env: { ...process.env, TMPDIR: t, PATH: `${t}:${process.env.PATH}` } });
  assert.ok(!existsSync(join(t, 'early')));
  assert.equal(readFileSync(join(t, 'side-checks', 'x.exit'), 'utf8'), '4\n');
});

test("base-check's exit 1 with its Result line is a finished check with findings", () => {
  const found = runIn(['base-check', 'sh', '-c', 'echo "Result: 1 pass on the base"; exit 1']);
  assert.equal(found.out, 'Result: 1 pass on the base\n');
  assert.match(found.line, /^side-check base-check: exit 1; output in /);
  assert.match(runIn(['base-check', 'sh', '-c', 'echo crashed; exit 1']).out, /^crashed\nside-check base-check: did not finish \(exit 1\)/);
});

test('two side-checks overlap in time', async () => {
  const t = mkdtempSync(join(tmpdir(), 'sc-'));
  made.push(t);
  const env = { ...process.env, TMPDIR: t };
  const run = (n: string) => new Promise((res) => spawn(script, [n, 'sleep', '2'], { env }).on('close', res));
  await Promise.all([run('a'), run('b')]);
  const d = join(t, 'side-checks');
  const num = (f: string) => Number(readFileSync(join(d, f), 'utf8'));
  assert.ok(num('a.start') <= num('b.end') && num('b.start') <= num('a.end'));
});
