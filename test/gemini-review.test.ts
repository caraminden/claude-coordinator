import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { inContainer } from '../src/codex-review.ts';
import { check, makeImage, overLimit, review, savedImage } from '../src/gemini-review.ts';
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
else if (process.env.FAKE_IMAGE !== undefined) image();
else review();
// An --image-gen run (#2590): as agy 1.5.21 did on a real plan, its image-generator subagent saves into the parent conversation's brain folder.
function image() {
const input = fs.readFileSync(0, 'utf8');
const hooks = fs.readFileSync(path.join(process.env.HOME, '.gemini/config/hooks.json'), 'utf8');
const file = JSON.parse(hooks).citadel.PreToolUse[0].hooks[0].command.split(' ').at(-1);
log({ args: a, input: JSON.parse(input), tripwire: JSON.parse(fs.readFileSync(file, 'utf8')), rules: fs.readFileSync(path.join(process.env.HOME, '.gemini/GEMINI.md'), 'utf8') });
const out = (e) => process.stdout.write(JSON.stringify(e) + '\\n');
out({ event: 'init', conversation_id: 'c-parent', init: {} });
out({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'subagent', subagent_info: { subagents: [{ type_name: 'image-generator', conversation_id: 'c-sub' }] } } });
if (process.env.FAKE_IMAGE) {
  const dir = path.join(process.env.HOME, '.gemini/antigravity-cli/brain/c-parent');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'red_cube_1.' + (process.env.FAKE_IMAGE === 'png' ? 'png' : 'jpg')), process.env.FAKE_IMAGE === 'png' ? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]) : 'JPEG');
}
out({ event: 'step_update', step_update: { step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'red_cube_1.jpg' } });
out({ event: 'result', result: { status: process.env.FAKE_STATUS || 'SUCCESS', response: 'red_cube_1.jpg', ...(process.env.FAKE_ERROR ? { error: process.env.FAKE_ERROR } : {}) } });
setTimeout(() => {}, 60000);
}
function review() {
const input = fs.readFileSync(0, 'utf8');
// Still writing in HOME after the result line (#2867): a child of its own, or a folder no delete can empty.
if (process.env.FAKE_LINGER) process.on('SIGTERM', () => setTimeout(() => { log({ homeThere: fs.existsSync(process.env.HOME) }); process.exit(0); }, 300));
if (process.env.FAKE_WRITER) {
  for (let d = 0; d < 200; d++) fs.mkdirSync(path.join(process.env.HOME, 'd' + d));
  require('node:child_process').spawn(process.execPath, ['-e', 'const fs=require("fs"),end=Date.now()+800;let i=0;(function w(){for(let d=0;d<200;d++)try{fs.writeFileSync("d"+d+"/"+i,"")}catch{}i++;if(Date.now()<end)setImmediate(w)})()'], { cwd: process.env.HOME, detached: true, stdio: 'ignore' }).unref();
  while (!fs.existsSync(path.join(process.env.HOME, 'd199/0'))); // writing before the review is handed over
}
if (process.env.FAKE_STUCK) { const d = path.join(process.env.HOME, 'stuck'); fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'f'), ''); fs.chmodSync(d, 0o500); log({ stuck: d }); }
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

test('a child still writing in HOME as agy exits: the review comes back and the folder still goes (#2867)', async () => {
  rmSync(log, { force: true });
  const r = await review('Review.', { cwd: root, timeoutMs: 10_000, bin: agy, env: { ...env, FAKE_WRITER: '1' } });
  assert.equal(r.code, 0, r.text);
  assert.equal(r.text, 'No findings. Risk: low');
  assert.ok(!existsSync(join(logged().find((m) => m.args)!.file, '..')), 'the whole folder is gone');
});

test('the run is over only once agy has exited: its HOME is still there while it winds down (#2867)', async () => {
  rmSync(log, { force: true });
  await review('Review.', { cwd: root, timeoutMs: 10_000, bin: agy, env: { ...env, FAKE_LINGER: '1' } });
  assert.equal(logged().find((m) => 'homeThere' in m)?.homeThere, true);
});

test("a folder that can't be deleted keeps the review and its exit code, and is named on stderr (#2867)", async (t) => {
  rmSync(log, { force: true });
  const said = t.mock.method(process.stderr, 'write', () => true);
  const r = await review('Review.', { cwd: root, timeoutMs: 10_000, bin: agy, env: { ...env, FAKE_STUCK: '1' } });
  said.mock.restore();
  const stuck = logged().find((m) => m.stuck)!.stuck as string;
  const dir = join(stuck, '..', '..');
  const root0 = process.getuid?.() === 0;
  const left = existsSync(dir);
  if (left) chmodSync(stuck, 0o700);
  rmSync(dir, { recursive: true, force: true }); // timing-ok: the run's own temp folder
  assert.equal(r.code, 0, r.text);
  assert.equal(r.text, 'No findings. Risk: low');
  assert.equal(left, !root0);
  const warned = said.mock.calls.map((c) => String(c.arguments[0])).join('');
  // Root (the cloud sweep's VM) deletes through any mode, so there the folder goes and nothing is said.
  if (root0) return assert.ok(!warned.includes(dir), warned);
  assert.ok(warned.includes(dir) && /copy of your HOME setup/.test(warned), warned);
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

// --image-gen (#2590): one image on the person's plan, copied to out as a PNG.
const imageOpts = (out: string, extra: Record<string, string> = {}, toPng?: (from: string, to: string) => string | null) => ({ cwd: root, timeoutMs: 10_000, bin: agy, env: { ...env, FAKE_USAGE: 'Gemini 4 Neon: 40% used', ...extra }, out, refs: [join(root, 'ref.png')], toPng });

test('an image run: a Hydrogen agy run in its own HOME with an image-mode hook, and the JPEG it saved turned into the PNG at out', async () => {
  rmSync(log, { force: true });
  rmSync(join(home, '.gemini'), { recursive: true, force: true });
  const out = join(root, 'cube.png');
  const converted: string[][] = [];
  const r = await makeImage(
    'a red cube',
    imageOpts(out, { FAKE_IMAGE: 'jpg' }, (from, to) => (converted.push([from, to]), writeFileSync(to, 'PNG'), null)),
  );
  assert.equal(r.code, 0, r.text);
  assert.equal(r.text, `Wrote ${out}`);
  assert.deepEqual(converted, [[join(home, '.gemini/antigravity-cli/brain/c-parent/red_cube_1.jpg'), out]], "the image from the person's own brain folder, through the HOME's link");
  assert.equal(readFileSync(out, 'utf8'), 'PNG');
  const run = logged().find((m) => m.args)!;
  assert.equal(run.args[run.args.indexOf('--model') + 1], 'gemini-4-hydrogen-low');
  assert.match(run.input.message.content, /a red cube[\s\S]*Reference images[^\n]*ref\.png/);
  assert.equal(run.tripwire.mode, 'image');
  assert.deepEqual(run.tripwire.refs, [join(root, 'ref.png')]);
  assert.equal(run.tripwire.brain[0], join(home, '.gemini/antigravity-cli/brain'));
  assert.deepEqual([run.tripwire.mcp, run.tripwire.rules], [[], []]);
  assert.match(run.rules, /one image/);
});

test('an image agy saved as PNG is copied as it is; no image, a refusal and a quota are said plainly', async () => {
  rmSync(join(home, '.gemini'), { recursive: true, force: true });
  const out = join(root, 'cube2.png');
  const never = () => assert.fail('a PNG needs no converting') as never;
  const r = await makeImage('a red cube', imageOpts(out, { FAKE_IMAGE: 'png' }, never));
  assert.equal(r.code, 0, r.text);
  assert.deepEqual([...readFileSync(out)].slice(0, 4), [0x89, 0x50, 0x4e, 0x47]);

  rmSync(join(home, '.gemini'), { recursive: true, force: true });
  const none = await makeImage('a red cube', imageOpts(join(root, 'none.png'), { FAKE_IMAGE: '' }, never));
  assert.equal(none.code, 1);
  assert.match(none.text, /saved no image/);
  assert.ok(!existsSync(join(root, 'none.png')));

  const quota = await makeImage('a red cube', imageOpts(join(root, 'q.png'), { FAKE_IMAGE: 'jpg', FAKE_STATUS: 'ERROR', FAKE_ERROR: 'Your image generation quota has been exceeded. Please try again later.' }, never));
  assert.equal(quota.code, 4, 'a quota refusal is exit 4, as over pace');

  // A run that saved its image and then ended badly (no closing text, say) still made it.
  rmSync(join(home, '.gemini'), { recursive: true, force: true });
  const late = await makeImage('a red cube', imageOpts(join(root, 'late.png'), { FAKE_IMAGE: 'png', FAKE_STATUS: 'ERROR', FAKE_ERROR: 'stream closed' }, never));
  assert.equal(late.code, 0, late.text);
  assert.ok(existsSync(join(root, 'late.png')));

  rmSync(log, { force: true });
  const over = await makeImage('a red cube', { ...imageOpts(join(root, 'o.png'), { FAKE_IMAGE: 'jpg' }, never), env: { ...env, FAKE_IMAGE: 'jpg', FAKE_USAGE: 'Gemini 4 Neon: 85% used' } });
  assert.equal(over.code, 4);
  assert.ok(!logged().some((m) => m.args), 'skipped before agy makes anything');
});

test('savedImage: the newest image in the run’s conversations since it started, never an older one or another file', () => {
  const b = join(root, 'brain');
  mkdirSync(join(b, 'c1'), { recursive: true });
  mkdirSync(join(b, 'c2'), { recursive: true });
  const at = (f: string, s: number) => (writeFileSync(f, 'x'), utimesSync(f, s, s));
  at(join(b, 'c1', 'old.jpg'), 1000);
  at(join(b, 'c1', 'notes.md'), 3000);
  at(join(b, 'c2', 'new.webp'), 2000);
  at(join(b, 'c2', 'newer.jpeg'), 2500);
  assert.equal(savedImage(b, ['c1', 'c2', 'missing'], 1500 * 1000), join(b, 'c2', 'newer.jpeg'));
  assert.equal(savedImage(b, ['c1'], 1500 * 1000), null);
});

test("the person's own Gemini ceiling stands in for 80% (#2597)", () => {
  const usage = { quotas: [{ name: 'Weekly limit', usedPercent: 60, resets: null }], tokens: null, updatedAt: 0 };
  assert.equal(overLimit(usage), null);
  assert.equal(overLimit(usage, 60), 'the Weekly limit Gemini quota is 60% used, past the 60% ceiling you set');
  assert.equal(overLimit({ ...usage, quotas: [{ ...usage.quotas[0], usedPercent: 85 }] }, 90), null, 'a higher ceiling lets it run past 80%');
});
