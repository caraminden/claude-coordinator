// A retro-log append that fails (full disk, land.md a directory) must not stop a ship script running under `set -e`
// (#2470): `f() ( ... ) || true` guards the definition, not each call, so the call returned 1 and the script exited
// before it printed the refusal it was logging.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '..');
const cases: [string, string, string][] = [
  ['tools/land/common.sh', 'retro_log', 'x'],
  ['tools/deploy.sh', 'retro_log', 'x'],
  ['tools/run-tests.sh', 'log_flake', 'x'],
];

for (const [file, fn, arg] of cases) {
  test(`${fn} in ${file} survives a land.md it cannot append to, under set -e`, (t) => {
    const shared = mkdtempSync(join(tmpdir(), 'retro-fail-'));
    t.after(() => rmSync(shared, { recursive: true, force: true }));
    const day = spawnSync('date', ['-u', '+%F'], { encoding: 'utf8' }).stdout.trim();
    mkdirSync(join(shared, 'retro-log', day, 'land.md'), { recursive: true }); // a directory: the append fails
    const script = `set -e
body=$(awk -v fn='${fn}' '$0 ~ "^"fn"\\\\(\\\\) [({]" {on=1} on {print} on && /^[)}]/ {exit}' "${join(root, file)}")
eval "$body"
load=1
${fn} ${arg}
echo CARRIED_ON`;
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, COORDINATOR_SHARED_DIR: shared } });
    assert.match(r.stdout, /CARRIED_ON/, `exit ${r.status}: ${r.stderr}`);
  });
}
