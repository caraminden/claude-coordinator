// tools/citadel-slow-disk (#3236): each kind of delay happens under the chosen folder, and not outside it. What was
// delayed is read from the tool's log (a file outside is absent from it), so a busy box can't fail this by being slow.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const tool = join(import.meta.dirname, '..', 'tools', 'citadel-slow-disk');
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'slow-disk-tool-')));
after(() => rmSync(dir, { recursive: true, force: true }));
const slow = join(dir, 'slow');
const fast = join(dir, 'slow-not'); // shares the name's start: a plain prefix match would slow it
mkdirSync(slow);
mkdirSync(fast);

// Reads, fsyncs, fdatasyncs and renames a file in each folder, and times the ones under `slow`.
const probe = join(dir, 'probe.mjs');
writeFileSync(
  probe,
  `
import fs from 'node:fs';
const took = {};
const timed = (name, fn) => { const t = performance.now(); fn(); took[name] = performance.now() - t; };
for (const [at, folder] of [['in', process.argv[2]], ['out', process.argv[3]]]) {
  const f = folder + '/' + at;
  fs.writeFileSync(f, 'hello');
  const fd = fs.openSync(f, 'r+');
  const buf = Buffer.alloc(5);
  timed(at + 'Read', () => fs.readSync(fd, buf, 0, 5, 0));
  timed(at + 'Again', () => fs.readSync(fd, buf, 0, 5, 0));
  timed(at + 'Fsync', () => fs.fsyncSync(fd));
  timed(at + 'Fdatasync', () => fs.fdatasyncSync(fd));
  fs.closeSync(fd);
  timed(at + 'Rename', () => fs.renameSync(f, f + '.moved'));
}
console.log(JSON.stringify({ took, preload: process.env.LD_PRELOAD }));
`,
);

let n = 0;
function run(flags: string[], env: NodeJS.ProcessEnv = {}) {
  const log = join(dir, `log${n++}`);
  const out = execFileSync(tool, [...flags, '--log', log, slow, '--', process.execPath, probe, slow, fast], { encoding: 'utf8', env: { ...process.env, TMPDIR: dir, ...env } });
  const lines = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
  const calls = lines.map((l) => l.match(/^\d+ pid=\d+ tid=\d+( main)? (\w+) took=\d+ (.*)$/)!);
  assert.ok(calls.every(Boolean), lines.join('\n'));
  return { ...(JSON.parse(out) as { took: Record<string, number>; preload: string }), calls: calls.map((m) => ({ main: !!m[1], call: m[2], path: m[3] })) };
}

test('reads, fsync, fdatasync and renames under the folder are delayed and logged, and nothing outside it', () => {
  const r = run(['--read', '60', '--sync', '60', '--rename', '60']);
  for (const k of ['inRead', 'inAgain', 'inFsync', 'inFdatasync', 'inRename']) assert.ok(r.took[k] >= 55, `${k} took ${r.took[k]} ms`);
  assert.deepEqual(
    r.calls.map((c) => c.call.replace(/^p?readv?(64)?$/, 'read')),
    ['read', 'read', 'fsync', 'fdatasync', 'rename'],
  );
  assert.ok(
    r.calls.every((c) => c.main && c.path.startsWith(`${slow}/`)),
    JSON.stringify(r.calls),
  );
});

test('one kind at a time, and --warm frees a page read just now', () => {
  assert.deepEqual(
    run(['--rename', '1']).calls.map((c) => c.call),
    ['rename'],
  );
  assert.deepEqual(
    run(['--sync', '1']).calls.map((c) => c.call),
    ['fsync', 'fdatasync'],
  );
  assert.equal(run(['--read', '1', '--warm', '600']).calls.length, 1);
});

test('the switch file turns the delays on, and a library already loaded stays loaded', () => {
  const off = join(dir, 'switch');
  assert.equal(run(['--sync', '1', '--switch', off]).calls.length, 0);
  writeFileSync(off, '');
  const r = run(['--sync', '1', '--switch', off], { LD_PRELOAD: 'libc.so.6' });
  assert.equal(r.calls.length, 2);
  assert.match(r.preload, /\.so:libc\.so\.6$/);
});

test('the log holds this run only, and one that cannot be written is refused', () => {
  const log = join(dir, 'reused');
  writeFileSync(log, 'an earlier run\n');
  execFileSync(tool, ['--sync', '1', '--log', log, slow, '--', 'true'], { env: { ...process.env, TMPDIR: dir } });
  assert.equal(readFileSync(log, 'utf8'), '');
  assert.equal(spawnSync(tool, ['--sync', '1', '--log', join(dir, 'no', 'log'), slow, '--', 'true'], { env: { ...process.env, TMPDIR: dir } }).status, 2);
});

test('a call with nothing to slow or no command is refused', () => {
  for (const args of [
    [slow, '--', 'true'],
    ['--read', '5', slow],
    ['--read', 'x', slow, '--', 'true'],
  ])
    assert.equal(spawnSync(tool, args).status, 2, args.join(' '));
});
