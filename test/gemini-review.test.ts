import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { inContainer } from '../src/codex-review.ts';
import { check, overLimit, review } from '../src/gemini-review.ts';
import { parseUsage } from '../src/gemini.ts';
import { lines } from './helpers.ts';

// citadel-gemini-review (#2589): Gemini's second-opinion review, run on a fake agy.
const root = mkdtempSync(join(tmpdir(), 'gemini-review-'));
after(() => rmSync(root, { recursive: true, force: true })); // timing-ok: own temp dir
const home = join(root, 'home');
mkdirSync(home);
const hookFile = join(root, 'citadel-hook.mjs');
writeFileSync(hookFile, '');
const tripwire = join(root, 'codex-tripwire.json');
writeFileSync(tripwire, JSON.stringify({ script: '/pin/tripwire.ts', config: { home }, mode: 'turn' }));
const log = join(root, 'agy.jsonl');
const agy = join(root, 'agy');
// models: signed in when FAKE_SIGNED is set. -p /usage: FAKE_USAGE. Else one stream-json review, logging what it ran with.
writeFileSync(
  agy,
  `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const a = process.argv.slice(2);
const log = (m) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(m) + '\\n');
if (a[0] === 'models') { if (process.env.FAKE_SIGNED) { console.log('gemini-4-neon'); process.exit(0); } console.log('Authentication required. Please sign in.'); process.exit(1); }
if (a[0] === '-p') { log({ usage: true }); console.log(process.env.FAKE_USAGE || ''); process.exit(0); }
if (process.env.FAKE_SLOW) setTimeout(() => {}, 60000);
else review();
function review() {
const input = fs.readFileSync(0, 'utf8');
const hooks = fs.readFileSync(path.join(process.env.HOME, '.gemini/config/hooks.json'), 'utf8');
const file = JSON.parse(hooks).citadel.PreToolUse[0].hooks[0].command.split(' ').at(-1);
log({ args: a, input: JSON.parse(input), cwd: process.cwd(), file, tripwire: JSON.parse(fs.readFileSync(file, 'utf8')), rules: fs.readFileSync(path.join(process.env.HOME, '.gemini/GEMINI.md'), 'utf8') });
const out = (e) => process.stdout.write(JSON.stringify(e) + '\\n');
out({ event: 'step_update', step_update: { step_index: 3, state: 'RUNNING', step_type: 'agent_response', text_delta: 'No findings. ' } });
out({ event: 'step_update', step_update: { step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'Risk: low' } });
out({ event: 'result', result: { status: 'SUCCESS', response: process.env.FAKE_RESPONSE ?? '' } });
setTimeout(() => {}, 60000);
}
`,
);
chmodSync(agy, 0o755);
const env = { PATH: process.env.PATH, HOME: home, CITADEL_CODEX_TRIPWIRE: tripwire };
const logged = () => lines(log).map((l) => JSON.parse(l));

test('--check: the hook, then the turn config, then the sign-in (agy models), then ready', async () => {
  assert.match((await check({ bin: agy, env, hookFile: join(root, 'missing.mjs') }))!, /tripwire hook isn't installed/);
  assert.match((await check({ bin: agy, env: { ...env, CITADEL_CODEX_TRIPWIRE: undefined }, hookFile }))!, /no tripwire config/);
  assert.match((await check({ bin: agy, env, hookFile }))!, /hasn't signed in to Gemini/);
  assert.match((await check({ bin: join(root, 'no-agy'), env, hookFile }))!, /agy isn't installed/);
  assert.equal(await check({ bin: agy, env: { ...env, FAKE_SIGNED: '1' }, hookFile }), null);
});

test('the CLI prints why on --check and exits 3 when it cannot run here', () => {
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'src', 'gemini-review.ts'), '--check'], { encoding: 'utf8', env: { ...env, CITADEL_GEMINI_BIN: agy } });
  assert.equal(r.status, 3);
  assert.match(r.stdout, /tripwire hook isn't installed|no tripwire config|signed in/);
});

test('a person who unticked Gemini for automatic code reviews gets exit 3 and why on --check and on a run, before agy is asked (#2597)', () => {
  const off = join(root, 'codex-tripwire-off.json');
  writeFileSync(off, JSON.stringify({ script: '/pin/tripwire.ts', config: { home }, mode: 'turn', use: { gemini: { review: false } } }));
  rmSync(log, { force: true });
  const cli = (args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, '..', 'src', 'gemini-review.ts'), ...args], { encoding: 'utf8', input: 'review it', env: { ...env, CITADEL_CODEX_TRIPWIRE: off, CITADEL_GEMINI_BIN: agy, FAKE_SIGNED: '1' } });
  const c = cli(['--check']);
  assert.equal(c.status, 3);
  assert.equal(c.stdout, 'this person turned off Gemini for automatic code reviews (Settings → Your account → Gemini)\n');
  const r = cli(['--timeout', '30']);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /^citadel-gemini-review: this person turned off Gemini/m);
  assert.equal(existsSync(log), false, 'agy never ran');
});

test('a quota at 80% or more skips the review with exit 4, before agy runs a review', async () => {
  rmSync(log, { force: true });
  const r = await review('Review branch x.', { cwd: root, timeoutMs: 10_000, bin: agy, env: { ...env, FAKE_USAGE: 'Gemini 4 Neon: 85% used, resets in 3 days\nDaily requests: 10% used' } });
  assert.equal(r.code, 4);
  assert.match(r.text, /Skipped to save your Gemini plan: the Gemini 4 Neon Gemini quota is 85% used/);
  assert.equal(r.usage, 'Gemini 4 Neon 85%, Daily requests 10%');
  assert.deepEqual(logged(), [{ usage: true }], 'only /usage ran');
  assert.equal(overLimit(parseUsage('Weekly: 79% used')), null);
  assert.match(overLimit(parseUsage('Weekly: 15% remaining'))!, /85% used/);
});

test('under the limit it reviews once, read-only: a review-mode tripwire in its own HOME, the brief in, the last message out', async () => {
  rmSync(log, { force: true });
  const r = await review('Review branch x.', { cwd: root, timeoutMs: 10_000, bin: agy, env: { ...env, FAKE_USAGE: 'Gemini 4 Neon: 40% used' } });
  assert.equal(r.code, 0, r.text);
  assert.equal(r.text, 'No findings. Risk: low', 'no response: the narration');
  assert.equal(r.usage, 'Gemini 4 Neon 40%');
  const run = logged().find((m) => m.args)!;
  assert.deepEqual(run.input, { event: 'user', message: { content: 'Review branch x.' } });
  assert.equal(run.tripwire.mode, 'review');
  assert.deepEqual([run.tripwire.mcp, run.tripwire.rules, run.tripwire.script], [[], [], '/pin/tripwire.ts']);
  assert.ok(run.args.includes('--dangerously-skip-permissions') && run.args.includes('--disable-slash-commands'));
  assert.match(run.rules, /read-only reviewer/);
  assert.ok(!existsSync(run.file), "the run's folder is gone once it ends");
});

test('an unreadable /usage does not stop the review, and a timeout is exit 124', async () => {
  rmSync(log, { force: true });
  const r = await review('Review.', { cwd: root, timeoutMs: 10_000, bin: agy, env });
  assert.equal(r.code, 0);
  assert.equal(r.usage, '');
  const told = await review('Review.', { cwd: root, timeoutMs: 10_000, bin: agy, env: { ...env, FAKE_RESPONSE: '1. Must fix: x\nRisk: high' } });
  assert.equal(told.text, '1. Must fix: x\nRisk: high', "the result's response wins over the narration");
  const t = await review('Review.', { cwd: root, timeoutMs: 500, bin: agy, env: { ...env, FAKE_SLOW: '1' } });
  assert.equal(t.code, 124);
  assert.match(t.text, /didn't finish the review/);
});

test("a host turn's review runs a copy of this driver in the container the runner named, as Codex's does (#398)", async () => {
  const turnsDir = join(root, 'turns');
  const script = join(root, 'tripwire.ts');
  writeFileSync(script, '');
  const podmanLog = join(root, 'podman.jsonl');
  const podman = join(root, 'podman');
  writeFileSync(podman, `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(podmanLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`);
  chmodSync(podman, 0o755);
  const driver = join(import.meta.dirname, '..', 'src', 'gemini-review.ts');
  const code = await inContainer(['--check'], { script, config: { home }, container: { name: 'citadel-claude-9', turnsDir, env: { HOME: home } } }, root, podman, driver);
  assert.equal(code, 0);
  const argv: string[] = JSON.parse(lines(podmanLog)[0]);
  assert.deepEqual(argv.slice(0, 4), ['exec', '-i', '-w', root]);
  assert.ok(argv.includes('citadel-claude-9'));
  assert.match(argv.at(-2)!, /\/review-[^/]+\/gemini-review\.ts$/, "the copy is Gemini's driver, not Codex's");
  assert.equal(argv.at(-1), '--check');
  assert.deepEqual(readdirSync(turnsDir), [], 'the copy is removed once it ends');
});
