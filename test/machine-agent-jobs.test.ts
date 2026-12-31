import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { until } from './wait.ts';
import { after, before, test } from 'node:test';
import { jsonLines } from './helpers.ts';
import { holds } from './holds.ts';
// @ts-ignore: a plain .mjs the agent's computers download
import { JobRunner, loadConfig, outFiles, podmanRunArgs, sendRetrying, wslPodman } from '../public/machine-agent.mjs';

// The machine agent's GPU job runner (#858) against a fake podman, a fake nvidia-smi and a stand-in for the app's
// three job routes. The fake podman keeps each container as a file; a test ends one by writing that file.
const root = mkdtempSync(join(tmpdir(), 'machine-agent-jobs-'));
const node = process.execPath;
const fakes = join(root, 'fakes');
mkdirSync(fakes);
const fakePodman = join(root, 'podman.mjs');
writeFileSync(
  fakePodman,
  `
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [dir, cmd, ...args] = process.argv.slice(2);
appendFileSync(join(dir, 'argv.log'), JSON.stringify([cmd, ...args]) + '\\n');
const box = (name) => join(dir, name + '.json');
const read = (name) => (existsSync(box(name)) ? JSON.parse(readFileSync(box(name), 'utf8')) : null);
// Written whole and renamed in, so a wait or inspect running at the same time never reads half a file.
const set = (name, s) => (writeFileSync(box(name) + '.new', JSON.stringify(s)), renameSync(box(name) + '.new', box(name)));
const name = args[args.length - 1];
if (cmd === 'run') {
  if (args.some((a) => a.includes('fail-run'))) { console.error('Error: image not known'); process.exit(125); }
  // A pull that never ends: only a kill gets it out.
  if (args.some((a) => a.includes('slow-run'))) setInterval(() => {}, 1000);
  else set(args[args.indexOf('--name') + 1], { status: 'running' });
} else if (cmd === 'wait') {
  const tick = () => {
    const s = read(name);
    if (!s) { console.error('no such container'); process.exit(125); }
    // Fails once and takes its own flag down, so a test never has to clear it while a later wait may be reading it.
    if (s.waitFails) { set(name, { ...s, waitFails: false }); console.error('Error: wait interrupted'); process.exit(125); }
    if (s.status === 'exited' || s.status === 'removed') { console.log(s.code); process.exit(0); }
    setTimeout(tick, 30);
  };
  tick();
} else if (cmd === 'inspect') {
  const s = read(name);
  if (!s || s.status === 'removed') { console.error('no such object'); process.exit(125); }
  console.log(args.join(' ').includes('ExitCode') ? s.status + ' ' + (s.code ?? 0) : s.status);
} else if ((cmd === 'rm' || cmd === 'stop' || cmd === 'pause') && read(name)?.stuck) {
  console.error('Error: container state improper'); process.exit(125);
} else if (cmd === 'rm') {
  const s = read(name);
  if (s && s.status !== 'removed') set(name, { status: 'removed', code: s.status === 'exited' ? s.code : 137 });
} else if (cmd === 'stop') {
  if (read(name)?.status === 'running') set(name, { status: 'exited', code: 143 });
} else if (cmd === 'pause') {
  set(name, { status: 'paused' });
} else if (cmd === 'unpause') {
  set(name, { status: 'running' });
}
`,
);
const fakeSmi = join(root, 'nvidia-smi.mjs');
writeFileSync(fakeSmi, `console.log('42, 5120\\n');`);
// A GPU sample that takes as long as a test says: it logs its start to the folder it is given, then waits there for a `go` file.
const slowSmi = join(root, 'slow-smi.mjs');
writeFileSync(
  slowSmi,
  `
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
const dir = process.argv[2];
appendFileSync(join(dir, 'smi.log'), '"sample"\\n');
const look = () => (existsSync(join(dir, 'go')) ? console.log('42, 5120') : setTimeout(look, 20));
look();
`,
);

const box = (id: number) => join(fakes, `citadel-job-${id}.json`);
const container = (id: number) => (existsSync(box(id)) ? JSON.parse(readFileSync(box(id), 'utf8')) : null);
const setBox = (id: number, s: object) => (writeFileSync(`${box(id)}.new`, JSON.stringify(s)), renameSync(`${box(id)}.new`, box(id)));
const exitContainer = (id: number, code: number) => setBox(id, { status: 'exited', code });
const stickContainer = (id: number, stuck: boolean) => setBox(id, { ...container(id), stuck });
const podmanCalls = () => jsonLines(join(fakes, 'argv.log'));

// ---------- the app's side ----------
type State = { id: number; state: string; run_s: number; gpu_pct?: number | null; error?: string; outputs?: { path: string; size: number; uploaded: boolean }[]; exit_code?: number; held_vram_mb?: number; log_tail?: string };
const app = {
  states: [] as State[],
  uploads: new Map<string, Buffer>(),
  logs: new Map<number, string>(),
  inputs: new Map<string, Buffer>(),
  stateStatus: 202,
  // A report this says yes to is taken (it is in `states`) and then left unanswered until `held` is called.
  hold: null as ((s: State) => boolean) | null,
  held: [] as (() => void)[],
  uploadStatus: 201,
  rejected: 0,
};
const inputFlaky = new Map<string, { left: number; data: Buffer }>();
let appUrl = '';
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  const send = (status: number, obj: object) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));
  if (req.headers.authorization !== 'Bearer machine-key') return send(401, { error: 'key' });
  if (url.pathname === '/api/machines/job-input') {
    if (req.headers['x-job-token'] !== 'tok') return send(403, { error: 'bad token' });
    const flaky = inputFlaky.get(`${url.searchParams.get('job')}/${url.searchParams.get('name')}`);
    if (flaky) return flaky.left-- > 0 ? send(502, { error: 'bad gateway' }) : res.writeHead(200).end(flaky.data);
    const data = app.inputs.get(`${url.searchParams.get('job')}/${url.searchParams.get('name')}`);
    return data ? res.writeHead(200).end(data) : send(404, { error: 'no such input' });
  }
  if (url.pathname === '/api/machines/job-state') {
    const state = JSON.parse(body.toString());
    app.states.push(state);
    if (app.hold?.(state)) await new Promise<void>((go) => app.held.push(go));
    return send(app.stateStatus, { ok: true });
  }
  if (url.pathname === '/api/machines/job-upload') {
    const job = Number(url.searchParams.get('job'));
    if (url.searchParams.get('log')) return (app.logs.set(job, body.toString()), send(201, { ok: true }));
    const path = url.searchParams.get('path') ?? '';
    if (path.startsWith('huge')) return send(413, { error: 'over the cap' });
    if (app.uploadStatus !== 201) {
      app.rejected++;
      return send(app.uploadStatus, { error: 'the app is restarting' });
    }
    app.uploads.set(`${job}/${path}`, body);
    return send(201, { ok: true });
  }
  send(404, { error: 'no route' });
});
before(() => new Promise<void>((done) => server.listen(0, '127.0.0.1', () => ((appUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`), done()))));
after(() => new Promise<void>((done) => server.close(() => done())));

const statesOf = (id: number) => app.states.filter((s) => s.id === id);
const lastState = (id: number) => statesOf(id).at(-1);
const statesTail = () => `states: ${JSON.stringify(app.states.slice(-4))}`;

// ---------- the owner's block ----------
const jobsDir = join(root, 'jobs');
const voice = join(root, 'voice notes');
const outside = join(root, 'outside');
for (const d of [jobsDir, voice, outside]) mkdirSync(d);
writeFileSync(join(outside, 'secret.txt'), 'never leaves');
const block = (over: object = {}) => ({ dir: jobsDir, folders: new Map([['voice', voice]]), max_limit_h: 12, max_disk_gb: 5, gpu: true, ...over });

const runners: any[] = [];
// The folder goes last, once no runner or podman child is left to write in it (#2072): deleted first, a job still
// stopping threw ENOENT after the tests, or put a file back mid-delete and the folder stayed.
after(async () => {
  for (const r of runners) r.close();
  try {
    await until('every podman child gone', () => runners.every((r) => r.children.size === 0));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
function runner(b: object | null = block(), log: (line: string) => void = () => {}, over: object = {}) {
  const r = new JobRunner({ block: b, appUrl, token: 'machine-key', podman: [node, fakePodman, fakes], nvidiaSmi: [node, fakeSmi], tickMs: 60, graceS: 1, log, ...over });
  // Without a distro it would look at the computer the test runs on, which may be WSL itself.
  if (!(b as { distro?: string } | null)?.distro) r.graphics = async () => [];
  runners.push(r);
  return r;
}

const IMAGE = `ghcr.io/example/whisperx@sha256:${'a'.repeat(64)}`;
let nextId = 100;
function start(over: object = {}, kind: object = {}) {
  const id = nextId++;
  const data = Buffer.from(`audio for ${id}`);
  app.inputs.set(`${id}/clip.wav`, data);
  return {
    type: 'job.start',
    id,
    limit_s: 3600,
    input_token: 'tok',
    resume: false,
    inputs: [{ name: 'clip.wav', size: data.length, sha256: createHash('sha256').update(data).digest('hex') }],
    kind: { name: 'whisperx', image: IMAGE, command: ['whisperx', '/in/clip.wav'], gpu: true, network: false, reads: ['voice'], resumable: false, ...kind },
    ...over,
  };
}

// ---------- the block ----------

test('loadConfig reads the jobs block, leaves bad folders out, and turns jobs off for a broken one', () => {
  const file = join(root, 'machine-agent.json');
  writeFileSync(file, JSON.stringify({ jobs: { dir: jobsDir, folders: { voice, 'bad name!': voice, gone: join(root, 'nope') }, max_disk_gb: 40, gpu: true } }));
  const c = loadConfig(file, {});
  assert.deepEqual([...c.jobs.folders], [['voice', voice]]);
  assert.equal(c.jobs.max_limit_h, 12);
  assert.equal(c.jobs.gpu, true);
  assert.equal(c.problems.length, 2);

  for (const [jobs, why] of [
    [{ dir: jobsDir, folders: {} }, /max_disk_gb/],
    [{ dir: join(root, 'nope'), max_disk_gb: 1 }, /dir/],
    [{ dir: jobsDir, max_disk_gb: 1, max_limit_h: 100 }, /max_limit_h/],
    [{ dir: jobsDir, max_disk_gb: 1, gpu: 'yes' }, /gpu/],
    ['on', /must be/],
  ] as const) {
    writeFileSync(file, JSON.stringify({ jobs }));
    const broken = loadConfig(file, {});
    assert.equal(broken.jobs, null, JSON.stringify(jobs));
    assert.match(broken.problems.join('\n'), why);
    assert.match(broken.problems.join('\n'), /jobs are off/);
  }
  const comma = join(root, 'a,b');
  mkdirSync(comma);
  writeFileSync(file, JSON.stringify({ jobs: { dir: comma, max_disk_gb: 1 } }));
  assert.equal(loadConfig(file, {}).jobs, null);
  writeFileSync(file, JSON.stringify({ workspaces: {} }));
  assert.equal(loadConfig(file, {}).jobs, null);
});

test('the info offers folder names, never their paths', () => {
  const r = runner();
  assert.deepEqual(r.offer(), { folders: ['voice'], max_limit_h: 12, max_disk_gb: 5, gpu: true });
  assert.equal(runner(null).offer(), null);
});

// ---------- the wall ----------

test('the podman argv: the whole wall, for a GPU kind and a plain one', () => {
  const job = { id: '7', kind: { name: 'whisper x', image: IMAGE, command: ['whisperx', '/in/a.wav'], gpu: true, network: false, reads: ['voice'] } };
  const d = join(jobsDir, '7');
  assert.deepEqual(podmanRunArgs(job, block(), false), [
    'run',
    '-d',
    '--name',
    'citadel-job-7',
    '--label',
    'citadel.job=7',
    '--cap-drop',
    'all',
    '--security-opt',
    'no-new-privileges',
    '--security-opt',
    'label=disable',
    '--userns',
    'keep-id',
    '-e',
    'HOME=/tmp',
    '-e',
    'XDG_CACHE_HOME=/cache',
    '--network',
    'none',
    '--device',
    'nvidia.com/gpu=all',
    '--log-driver',
    'k8s-file',
    '--log-opt',
    `path=${d}/job.log`,
    '--mount',
    `type=bind,src=${d}/in,dst=/in,ro`,
    '--mount',
    `type=bind,src=${d}/out,dst=/out`,
    '--mount',
    `type=bind,src=${d}/state,dst=/state`,
    '--mount',
    `type=bind,src=${jobsDir}/cache/whisper_x,dst=/cache`,
    '--mount',
    `type=bind,src=${voice},dst=/private/voice,ro`,
    IMAGE,
    'whisperx',
    '/in/a.wav',
  ]);
  // A kind with the network, no GPU and no folders, resumed; and a GPU kind on a block that withholds the GPU.
  const plain = podmanRunArgs({ id: '8', kind: { ...job.kind, gpu: false, network: true, reads: [] } }, block(), true);
  assert.ok(!plain.includes('--network') && !plain.includes('--device') && !plain.some((a: string) => a.includes('/private/')));
  assert.deepEqual(plain.slice(plain.indexOf('CITADEL_JOB_RESUME=1') - 1, plain.indexOf('CITADEL_JOB_RESUME=1') + 1), ['-e', 'CITADEL_JOB_RESUME=1']);
  assert.ok(!podmanRunArgs(job, block({ gpu: false }), false).includes('--device'));
  // Where WSL has its Direct3D libraries a GPU job gets them, read-only (#3195); a job without the GPU gets neither.
  const wsl = ['/usr/lib/wsl/lib/libd3d12.so', '/usr/lib/wsl/lib/libd3d12core.so', '/usr/lib/wsl/lib/libnvidia-gpucomp.so'];
  const draws = podmanRunArgs(job, block(), false, wsl);
  const at = draws.indexOf('nvidia.com/gpu=all') + 1;
  assert.deepEqual(
    draws.slice(at, at + 6),
    wsl.flatMap((f) => ['--mount', `type=bind,src=${f},dst=${f},ro`]),
  );
  assert.deepEqual(draws.toSpliced(at, 6), podmanRunArgs(job, block(), false), 'nothing else in the wall changes');
  for (const args of [podmanRunArgs({ ...job, kind: { ...job.kind, gpu: false } }, block(), false, wsl), podmanRunArgs(job, block({ gpu: false }), false, wsl)]) assert.ok(!args.some((a: string) => a.includes('wsl')));
  for (const args of [draws, plain]) assert.ok(!args.some((a: string) => /privileged|cap-add|host/.test(a)));
});

test('every refusal reports failed with why, and makes no folder and no container', async () => {
  const r = runner();
  const two = Buffer.alloc(10);
  const cases: [string, object, object?, RegExp?][] = [
    ['an image not pinned by digest', {}, { image: 'ghcr.io/example/whisperx:latest' }, /pinned by digest/],
    ['a command that is a string', {}, { command: 'whisperx /in/a.wav' }, /command/],
    ['an empty command', {}, { command: [] }, /command/],
    ['a folder the owner does not offer', {}, { reads: ['voice', 'photos'] }, /photos/],
    ['no time limit', { limit_s: 0 }, {}, /time limit/],
    ['a fractional time limit', { limit_s: 1.5 }, {}, /time limit/],
    ['a time limit over the block', { limit_s: 12 * 3600 + 1 }, {}, /over this machine's 12 h/],
    ['an input path', { inputs: [{ name: '../escape.wav', size: 1, sha256: 'a'.repeat(64) }] }, {}, /plain file name/],
    ['a hidden input', { inputs: [{ name: '.bashrc', size: 1, sha256: 'a'.repeat(64) }] }, {}, /plain file name/],
    [
      'a duplicate input',
      {
        inputs: [
          { name: 'a.wav', size: 1, sha256: 'a'.repeat(64) },
          { name: 'a.wav', size: 1, sha256: 'a'.repeat(64) },
        ],
      },
      {},
      /plain file name/,
    ],
    ['an input with no sha256', { inputs: [{ name: 'a.wav', size: 1, sha256: 'x' }] }, {}, /sha256/],
    ['inputs over 2 GB', { inputs: [{ name: 'a.wav', size: 2 ** 31 + 1, sha256: 'a'.repeat(64) }] }, {}, /2 GB/],
    ['no input token', { input_token: '' }, {}, /token/],
    ['no kind', { kind: null }, undefined, /kind/],
  ];
  for (const [what, over, kind = {}, why] of cases) {
    const msg = start(over, kind);
    if ('kind' in over) msg.kind = over.kind as any;
    await r.handle(msg);
    const s = lastState(msg.id);
    assert.equal(s?.state, 'failed', what);
    assert.match(s?.error ?? '', /^Refused by the machine: /, what);
    if (why) assert.match(s?.error ?? '', why, what);
    assert.ok(!existsSync(join(jobsDir, String(msg.id))), `${what}: made a folder`);
  }
  // A GPU kind on a block that withholds the GPU.
  const noGpu = runner(block({ gpu: false }));
  const g = start();
  await noGpu.handle(g);
  assert.match(lastState(g.id)?.error ?? '', /GPU/);
  // Over the disk cap: the inputs alone don't fit.
  const small = runner(block({ max_disk_gb: two.length / 1024 ** 3 }));
  const big = start();
  await small.handle(big);
  assert.match(lastState(big.id)?.error ?? '', /would go over/);
  // An id that isn't the app's: not even a report.
  const before = app.states.length;
  await r.handle({ ...start(), id: '../1' });
  await r.handle({ ...start(), id: -3 });
  assert.equal(app.states.length, before);
  assert.ok(!podmanCalls().some(([cmd]) => cmd === 'run'), 'a refused job reached podman');
});

test('nothing runs without a jobs block', async () => {
  const r = runner(null);
  const msg = start();
  await r.handle(msg);
  assert.match(lastState(msg.id)?.error ?? '', /no jobs block/);
  assert.ok(!existsSync(join(jobsDir, String(msg.id))));
  assert.ok(!podmanCalls().some(([cmd, ...a]) => cmd === 'run' && a.includes(`citadel-job-${msg.id}`)));
});

// ---------- a run ----------

test('a job runs, reports, and only what stays inside /out uploads; a symlink out is listed, not read', async () => {
  const r = runner();
  const msg = start();
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  const d = join(jobsDir, String(msg.id));
  assert.equal(readFileSync(join(d, 'in', 'clip.wav'), 'utf8'), `audio for ${msg.id}`);
  const run = podmanCalls().find(([cmd, ...a]) => cmd === 'run' && a.includes(`citadel-job-${msg.id}`));
  assert.deepEqual(run, podmanRunArgs({ id: String(msg.id), kind: msg.kind }, block(), false));
  // The input token is never written down.
  assert.ok(!readFileSync(join(d, 'job.json'), 'utf8').includes('tok'));
  // A second job waits for the GPU slot.
  const second = start();
  await r.handle(second);
  assert.match(lastState(Number(second.id))?.error ?? '', /GPU slot/);

  const out = join(d, 'out');
  writeFileSync(join(out, 'clip.json'), '{"text":"hi"}');
  mkdirSync(join(out, 'parts'));
  writeFileSync(join(out, 'parts', 'one.txt'), 'one');
  symlinkSync(join(out, 'clip.json'), join(out, 'same.json'));
  symlinkSync(join(outside, 'secret.txt'), join(out, 'secret.txt'));
  symlinkSync(outside, join(out, 'outside-dir'));
  writeFileSync(join(out, 'half.part'), 'x');
  writeFileSync(join(out, 'huge.bin'), 'x'.repeat(100));
  writeFileSync(join(d, 'job.log'), '2026-11-17T10:00:00.000000000-08:00 stdout F loading model\n2026-11-17T10:00:01.000000000-08:00 stderr F done\n');
  await until('a run-time report with GPU numbers', () => statesOf(msg.id).some((s: any) => s.state === 'running' && s.gpu_pct === 42 && s.vram_mb === 5120), undefined, statesTail);
  exitContainer(msg.id, 0);
  await until('done', () => lastState(msg.id)?.state === 'done', undefined, statesTail);
  const done = lastState(msg.id)!;
  assert.equal(done.exit_code, 0);
  assert.deepEqual([...app.uploads.keys()].filter((k) => k.startsWith(`${msg.id}/`)).sort(), [`${msg.id}/clip.json`, `${msg.id}/parts/one.txt`, `${msg.id}/same.json`]);
  const listed = Object.fromEntries(done.outputs!.map((o) => [o.path, o.uploaded]));
  assert.deepEqual(listed, { 'clip.json': true, 'half.part': false, 'huge.bin': false, 'outside-dir': false, 'parts/one.txt': true, 'same.json': true, 'secret.txt': false });
  assert.ok(![...app.uploads.values()].some((b) => b.toString().includes('never leaves')));
  assert.equal(app.logs.get(msg.id), 'loading model\ndone\n');
  assert.ok(statesOf(msg.id).some((s) => s.state === 'uploading'));
  assert.equal(container(msg.id).status, 'removed');
  // The app has the report before the runner has its answer, so the job leaves known() a moment after 'done' shows.
  await until('the runner hears the app took its last report', () => !r.known().some((k: any) => k.id === msg.id), undefined, statesTail);
});

test('a result the app refused is reported with why, and its folder is listed for the owner, never deleted (MA3)', async () => {
  const r = runner();
  let told = 0;
  r.onLeftover = () => told++;
  const msg = start();
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  writeFileSync(join(jobsDir, String(msg.id), 'out', 'huge.bin'), 'x'.repeat(100));
  exitContainer(msg.id, 0);
  await until('done', () => lastState(msg.id)?.state === 'done', undefined, statesTail);
  const huge = lastState(msg.id)!.outputs!.find((o) => o.path === 'huge.bin') as any;
  assert.equal(huge.uploaded, false);
  assert.match(huge.why ?? '', /413|cap/);
  await until('the owner is told', () => told > 0, undefined, statesTail);
  const lines = await r.leftover();
  assert.equal(lines.length, 1);
  assert.match(lines[0], new RegExp(`\\b${msg.id}\\b`));
  assert.match(lines[0], /never deleted/);
  assert.ok(existsSync(join(jobsDir, String(msg.id), 'out', 'huge.bin')));
});

test('outFiles never follows a folder link, and lists a broken link', () => {
  const out = mkdtempSync(join(root, 'out-'));
  symlinkSync(join(root, 'missing'), join(out, 'broken'));
  symlinkSync(root, join(out, 'up'));
  assert.deepEqual(
    outFiles(out).map((f: any) => [f.path, f.why]),
    [
      ['broken', 'a broken link'],
      ['up', 'a link to outside /out'],
    ],
  );
});

test('a failed input check fails the job and deletes the file', async () => {
  const r = runner();
  const msg = start();
  msg.inputs[0].sha256 = 'b'.repeat(64);
  await r.handle(msg);
  await until('failed', () => lastState(msg.id)?.state === 'failed', undefined, statesTail);
  assert.match(lastState(msg.id)!.error!, /doesn't match its sha256/);
  assert.deepEqual(readdirSync(join(jobsDir, String(msg.id), 'in')), []);
  assert.ok(!podmanCalls().some(([cmd, ...a]) => cmd === 'run' && a.includes(`citadel-job-${msg.id}`)));
});

test('a non-zero exit fails the job with its code', async () => {
  const r = runner();
  const msg = start();
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  exitContainer(msg.id, 3);
  await until('failed', () => lastState(msg.id)?.state === 'failed', undefined, statesTail);
  assert.equal(lastState(msg.id)!.exit_code, 3);
  assert.match(lastState(msg.id)!.error!, /code 3/);
});

test('podman run failing fails the job', async () => {
  const r = runner();
  const msg = start({}, { image: `ghcr.io/example/fail-run@sha256:${'c'.repeat(64)}` });
  await r.handle(msg);
  await until('failed', () => lastState(msg.id)?.state === 'failed', undefined, statesTail);
  assert.match(lastState(msg.id)!.error!, /podman run failed: Error: image not known/);
});

// ---------- the limit, pause, resume, stop ----------

test('the time limit stops a job, and paused time does not count', async () => {
  const r = runner();
  const msg = start({ limit_s: 1 });
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  await r.handle({ type: 'job.pause', id: msg.id });
  await until('paused', () => lastState(msg.id)?.state === 'paused', undefined, statesTail);
  assert.equal(container(msg.id).status, 'paused');
  assert.equal(lastState(msg.id)!.held_vram_mb, 5120);
  // Paused for well over the whole limit: still paused.
  await holds('paused time does not count: still paused', () => lastState(msg.id)!.state === 'paused', { ms: 2500 });
  assert.equal(lastState(msg.id)!.state, 'paused');
  await r.handle({ type: 'job.resume', id: msg.id });
  assert.equal(container(msg.id).status, 'running');
  await until('stopped at the limit', () => lastState(msg.id)?.state === 'failed', undefined, statesTail);
  // Its running time reached the limit; the 2.5 s paused would have made it 3 or more.
  const runS = lastState(msg.id)!.run_s;
  assert.ok(runS >= 1 && runS <= 2, `run_s ${runS}`);
  assert.match(lastState(msg.id)!.error!, /time limit/);
  assert.equal(container(msg.id).status, 'removed');
});

test('a resumable job pauses by stopping, frees its container, and resumes with CITADEL_JOB_RESUME', async () => {
  const r = runner();
  const msg = start({}, { resumable: true });
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  writeFileSync(join(jobsDir, String(msg.id), 'state', 'checkpoint'), '41%');
  await r.handle({ type: 'job.pause', id: msg.id });
  await until('paused', () => lastState(msg.id)?.state === 'paused', undefined, statesTail);
  const name = `citadel-job-${msg.id}`;
  assert.ok(podmanCalls().some((c) => c.join(' ') === `stop -t 1 ${name}`));
  assert.equal(container(msg.id).status, 'removed');
  assert.equal(lastState(msg.id)!.held_vram_mb, undefined);
  await r.handle({ type: 'job.resume', id: msg.id });
  await until('running again', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  const runs = podmanCalls().filter(([cmd, ...a]) => cmd === 'run' && a.includes(name));
  assert.equal(runs.length, 2);
  assert.ok(!runs[0].includes('CITADEL_JOB_RESUME=1') && runs[1].includes('CITADEL_JOB_RESUME=1'));
  assert.equal(readFileSync(join(jobsDir, String(msg.id), 'state', 'checkpoint'), 'utf8'), '41%');
  await r.handle({ type: 'job.stop', id: msg.id });
  await until('stopped', () => lastState(msg.id)?.state === 'stopped', undefined, statesTail);
});

test('a stop while paused ends the job and still uploads /out', async () => {
  const r = runner();
  const msg = start({}, { resumable: true });
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  writeFileSync(join(jobsDir, String(msg.id), 'out', 'partial.txt'), 'so far');
  await r.handle({ type: 'job.pause', id: msg.id });
  await until('paused', () => lastState(msg.id)?.state === 'paused', undefined, statesTail);
  await r.handle({ type: 'job.stop', id: msg.id });
  await until('stopped', () => lastState(msg.id)?.state === 'stopped', undefined, statesTail);
  assert.equal(app.uploads.get(`${msg.id}/partial.txt`)?.toString(), 'so far');
});

test('the app saying it ended the job stops it here', async () => {
  const r = runner();
  const msg = start();
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  app.stateStatus = 409;
  try {
    await until('removed', () => container(msg.id)?.status === 'removed', undefined, statesTail);
  } finally {
    app.stateStatus = 202;
  }
  await until('reported stopped', () => lastState(msg.id)?.state === 'stopped', undefined, statesTail);
});

// ---------- restarts ----------

test('a new agent re-attaches to a running job, and fails one whose container is gone', async () => {
  const first = runner();
  const msg = start();
  await first.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  first.close();
  // A job the machine lost while the agent was down.
  const lost = start();
  const ld = join(jobsDir, String(lost.id));
  mkdirSync(join(ld, 'out'), { recursive: true });
  writeFileSync(join(ld, 'job.json'), JSON.stringify({ id: String(lost.id), kind: lost.kind, limit_s: 3600, inputs: [], state: 'running', run_ms: 0, since: Date.now(), gpu_busy_s: 0, paused: null, outputs: [], final: null, final_sent: false }));

  const second = runner();
  await second.ready;
  assert.deepEqual(
    second
      .known()
      .filter((k: any) => [msg.id, lost.id].includes(k.id))
      .sort((a: any, b: any) => a.id - b.id),
    [
      { id: msg.id, state: 'running' },
      { id: lost.id, state: 'running' },
    ],
  );
  await second.connected();
  await until('the lost one failed', () => lastState(lost.id)?.state === 'failed', undefined, statesTail);
  assert.match(lastState(lost.id)!.error!, /machine restarted/);
  writeFileSync(join(jobsDir, String(msg.id), 'out', 'after.txt'), 'made while the agent was away');
  exitContainer(msg.id, 0);
  await until('done', () => lastState(msg.id)?.state === 'done', undefined, statesTail);
  assert.equal(app.uploads.get(`${msg.id}/after.txt`)?.toString(), 'made while the agent was away');
});

test('a job that ended while the agent was down is finished on connect', async () => {
  const first = runner();
  const msg = start();
  await first.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  first.close();
  exitContainer(msg.id, 0);
  const second = runner();
  await second.connected();
  await until('done', () => lastState(msg.id)?.state === 'done', undefined, statesTail);
});

// ---------- review fixes ----------

test('a container that will not go keeps the job running and /out unread, then stops once it goes', async () => {
  const r = runner();
  const msg = start({ limit_s: 1 });
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  writeFileSync(join(jobsDir, String(msg.id), 'out', 'result.txt'), 'done');
  stickContainer(msg.id, true);
  await until('rm tried twice', () => podmanCalls().filter((c) => c.join(' ') === `rm -f citadel-job-${msg.id}`).length >= 2, undefined, statesTail);
  assert.equal(container(msg.id).status, 'running');
  assert.equal(lastState(msg.id)!.state, 'running');
  assert.ok(!app.uploads.has(`${msg.id}/result.txt`), '/out was read while the container was still there');
  stickContainer(msg.id, false);
  await until('stopped at the limit', () => lastState(msg.id)?.state === 'failed', undefined, statesTail);
  assert.equal(app.uploads.get(`${msg.id}/result.txt`)?.toString(), 'done');
});

test('a failed pause leaves the job running, and its time limit still counts', async () => {
  const lines: string[] = [];
  const r = runner(block(), (l) => lines.push(l));
  const msg = start({ limit_s: 1 }, { resumable: true });
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  stickContainer(msg.id, true);
  await r.handle({ type: 'job.pause', id: msg.id });
  // Waits for the runner to hear the stop failed, not for the stop in argv.log: the fake logs its argv before it reads
  // the stuck flag, so un-sticking on the log line let a slow stop succeed and really pause the job (#1208).
  await until('the stop failed', () => lines.some((l) => l.startsWith(`Job ${msg.id}: podman stop failed, still running`)), undefined, statesTail);
  stickContainer(msg.id, false);
  await until('stopped at the limit', () => lastState(msg.id)?.state === 'failed', undefined, statesTail);
  assert.match(lastState(msg.id)!.error!, /time limit/);
});

test('with the block taken away, a running job still ticks and stops at its limit', async () => {
  const lines: string[] = [];
  const r = runner(block(), (l) => lines.push(l));
  const msg = start({ limit_s: 1 });
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  await r.setBlock(null);
  await until('stopped at the limit', () => lastState(msg.id)?.state === 'failed', undefined, statesTail);
  assert.match(lastState(msg.id)!.error!, /time limit/);
  assert.ok(!lines.some((l) => /Cannot read|TypeError/.test(l)), lines.join('\n'));
});

test('a running job that fills the jobs folder past its cap is stopped', async () => {
  const dir = mkdtempSync(join(root, 'capped-'));
  const r = runner(block({ dir, max_disk_gb: 4096 / 1024 ** 3 }));
  const msg = start();
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  writeFileSync(join(dir, String(msg.id), 'out', 'big.bin'), Buffer.alloc(8192));
  await until('stopped', () => lastState(msg.id)?.state === 'failed', undefined, statesTail);
  assert.match(lastState(msg.id)!.error!, /went over/);
});

test('adding up a big jobs folder leaves the agent hearing the app: it hung up on a good connection when it could not (#3150)', async () => {
  const dir = mkdtempSync(join(root, 'many-'));
  mkdirSync(join(dir, 'cache', 'uv'), { recursive: true });
  for (let i = 0; i < 300; i++) writeFileSync(join(dir, 'cache', 'uv', String(i)), 'x');
  const r = runner(block({ dir }));
  await r.ready;
  let heard = 0;
  let on = true;
  const listen = () => void (on && (heard++, setImmediate(listen)));
  setImmediate(listen);
  assert.equal(await r.makeRoom(0), true);
  on = false;
  assert.ok(heard > 100, `the loop came round ${heard} times over 300 files`);
});

test('while a start waits for its room a stop finds it, a second start is refused, and nothing is on disk; a folder being added up holds no limit (#3150)', async () => {
  const dir = mkdtempSync(join(root, 'slow-'));
  const r = runner(block({ dir }));
  await r.ready;
  const room = Promise.withResolvers<boolean>();
  r.makeRoom = () => room.promise;
  const [first, second] = [start({ limit_s: 1 }), start()];
  const starting = r.handle(first);
  await r.handle(second);
  assert.match(lastState(second.id)?.error ?? '', new RegExp(`job ${first.id} holds this machine's GPU slot`));
  assert.deepEqual([readdirSync(dir), r.known().map((j) => j.id)], [[], [Number(first.id)]]);
  r.handle({ type: 'job.stop', id: first.id });
  room.resolve(true);
  await starting;
  await until('stopped', () => lastState(first.id)?.state === 'stopped', undefined, statesTail);
  const third = start({ limit_s: 1 });
  await r.handle(third);
  r.makeRoom = () => new Promise(() => {});
  await until('stopped at its limit', () => lastState(third.id)?.state === 'failed', undefined, statesTail);
  assert.match(lastState(third.id)!.error!, /time limit/);
});

test('a start waits out a disk check still going, and one whose stopped neighbour is refused its room goes on (#3150)', async () => {
  const dir = mkdtempSync(join(root, 'turns-'));
  const r = runner(block({ dir }));
  await r.ready;
  const looks: ((ok: boolean) => void)[] = [];
  r.makeRoom = () => new Promise<boolean>((ok) => looks.push(ok));
  void r.inRoomTurn(() => r.makeRoom(0)); // a tick's check, mid-walk
  const [first, second] = [start(), start()];
  const starting = r.handle(first);
  await until('the check to begin', () => looks.length > 0);
  await new Promise(setImmediate);
  assert.equal(looks.length, 1, 'the start has not looked while the check may still delete');
  void r.handle({ type: 'job.stop', id: first.id });
  void r.handle(second);
  looks[0]!(true);
  await until("the first start's look", () => looks.length === 2);
  looks[1]!(false);
  await starting;
  await until("the second's look", () => looks.length === 3);
  looks[2]!(true);
  await until('running', () => lastState(second.id)?.state === 'running', undefined, statesTail);
});

test('room for a new job deletes the oldest finished folders only, and none when that would not be enough', async () => {
  const dir = mkdtempSync(join(root, 'room-'));
  const done = (id: number, ended: number, bytes: number) => {
    mkdirSync(join(dir, String(id), 'out'), { recursive: true });
    writeFileSync(join(dir, String(id), 'out', 'r.bin'), Buffer.alloc(bytes));
    writeFileSync(join(dir, String(id), 'job.json'), JSON.stringify({ id: String(id), kind: { name: 'k' }, state: 'done', final: { state: 'done' }, final_sent: true, ended_at: ended, outputs: [] }));
  };
  done(1, 100, 3000);
  done(2, 200, 3000);
  done(3, 300, 3000);
  // About 9 KB used under a 12 KB cap.
  const r = runner(block({ dir, max_disk_gb: 12_000 / 1024 ** 3 }));
  await r.ready;
  // Needs 40 KB: even deleting all three wouldn't do it, so none goes.
  assert.equal(await r.makeRoom(40_000), false);
  assert.deepEqual(
    ['1', '2', '3'].filter((id) => existsSync(join(dir, id))),
    ['1', '2', '3'],
  );
  // Needs 5 KB: the oldest one is enough.
  assert.equal(await r.makeRoom(5000), true);
  assert.deepEqual(
    ['1', '2', '3'].filter((id) => existsSync(join(dir, id))),
    ['2', '3'],
  );
});

/** A jobs folder with caches of these sizes, as jobs before this one left them; `used` as an earlier agent noted it. */
function withCaches(caches: Record<string, number>, used?: Record<string, number>) {
  const dir = mkdtempSync(join(root, 'caches-'));
  for (const [name, bytes] of Object.entries(caches)) {
    mkdirSync(join(dir, 'cache', name, 'hf'), { recursive: true });
    writeFileSync(join(dir, 'cache', name, 'hf', 'model.bin'), Buffer.alloc(bytes));
  }
  if (used) writeFileSync(join(dir, 'cache', '.used.json'), JSON.stringify(used));
  const left = () => Object.keys(caches).filter((n) => existsSync(join(dir, 'cache', n, 'hf')));
  return { dir, left };
}
const kb = (n: number) => (n * 1000) / 1024 ** 3;

test("a cache another kind's finished job left behind does not lock the machine: the next job starts", async () => {
  const { dir, left } = withCaches({ 'voice-model-trial': 60_000 });
  const lines: string[] = [];
  const r = runner(block({ dir, max_disk_gb: kb(50) }), (l) => lines.push(l));
  const msg = start({}, { name: 'Tattoo pictures' });
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  assert.deepEqual(left(), []);
  assert.ok(
    lines.some((l) => /cache of voice-model-trial.*deleted to make room/.test(l)),
    lines.join('\n'),
  );
});

test('idle caches go least recently used first, one with no record as the oldest, the starting kind last, and only as many as it takes', async () => {
  // Names in the opposite order to their last use, so a folder's listing order can't pass for it.
  const caches = { a_mine: 10_000, b_new: 10_000, c_old: 10_000, d_none: 10_000 };
  const used = { a_mine: 100, b_new: 300, c_old: 200 };
  const at = async (need: number) => {
    const { dir, left } = withCaches(caches, used);
    const r = runner(block({ dir, max_disk_gb: kb(41) }));
    await r.ready;
    return [await r.makeRoom(need, { kind: { name: 'a mine', network: true } }), left()];
  };
  assert.deepEqual(await at(500), [true, ['a_mine', 'b_new', 'c_old', 'd_none']]);
  assert.deepEqual(await at(5000), [true, ['a_mine', 'b_new', 'c_old']]);
  assert.deepEqual(await at(15_000), [true, ['a_mine', 'b_new']]);
  assert.deepEqual(await at(25_000), [true, ['a_mine']]);
  assert.deepEqual(await at(35_000), [true, []]);
  assert.deepEqual(await at(45_000), [false, ['a_mine', 'b_new', 'c_old', 'd_none']]);
});

test('a job with no network keeps the cache its kind filled: it is refused, and told why', async () => {
  const { dir, left } = withCaches({ whisperx: 3_000_000 });
  const r = runner(block({ dir, max_disk_gb: kb(3000) }));
  const msg = start();
  await r.handle(msg);
  assert.match(lastState(msg.id)?.error ?? '', /own downloads hold 3 MB, kept because it has no network/);
  assert.deepEqual(left(), ['whisperx']);
});

test('what a disk check meant to delete stays when its job ends, or a new job takes the cache, while it adds up (#3150)', async () => {
  const { dir, left } = withCaches({ mine: 10_000, other: 10_000 }, { mine: 1, other: 2 });
  const r = runner(block({ dir, max_disk_gb: kb(12) }));
  await r.ready;
  assert.equal(await r.makeRoom(0, { still: () => false }), true);
  assert.deepEqual(left(), ['mine', 'other'], 'its job has ended: nothing goes');
  const look = r.holdings.bind(r);
  r.holdings = async (home: string) => {
    const seen = await look(home);
    // Comes in after the look, as the cache's size is read.
    const mine = seen.caches.find((c: { name: string }) => c.name === 'mine')!;
    const { path } = mine;
    Object.defineProperty(mine, 'path', { enumerable: true, get: () => (r.jobs.set('77', { id: '77', state: 'starting', _waiting: true, kind: { name: 'mine' } }), path) });
    return seen;
  };
  await r.makeRoom(0);
  assert.deepEqual(left(), ['mine'], 'the cache the new job waits to use stays, and another makes the room');
  r.jobs.delete('77');

  const live = runner(block());
  await live.ready;
  const msg = start();
  await live.handle(msg);
  let of: { home?: string; still?: () => boolean } = {};
  live.makeRoom = (_need: number, o = {}) => ((of = o), new Promise<boolean>(() => {}));
  await until('running, and its check to begin', () => !!of.still);
  assert.deepEqual([of.home, of.still!()], [jobsDir, true]);
  await live.handle({ type: 'job.stop', id: msg.id });
  await until('stopped', () => lastState(msg.id)?.state === 'stopped', undefined, statesTail);
  assert.equal(of.still!(), false);

  const early = runner(block());
  await early.ready;
  of = {};
  early.makeRoom = (_need: number, o = {}) => ((of = o), new Promise<boolean>(() => {}));
  const waiting = start();
  void early.handle(waiting);
  await until('the start to look', () => !!of.still);
  assert.equal(of.still!(), true);
  await early.handle({ type: 'job.stop', id: waiting.id });
  assert.equal(of.still!(), false, 'stopped before it had its room: it clears nothing');
});

test('a cap lowered while a start adds up is the cap it is held to (#3150)', async () => {
  const { dir, left } = withCaches({ old: 10_000, older: 10_000 }, { old: 2, older: 1 });
  const r = runner(block({ dir, max_disk_gb: kb(15) }));
  await r.ready;
  const look = r.holdings.bind(r);
  r.holdings = (home: string) => ((r.block = block({ dir, max_disk_gb: kb(2) })), (r.holdings = look), look(home));
  assert.equal(await r.makeRoom(5000), false);
  assert.deepEqual(left(), ['old', 'older'], 'no room under the new cap even with both gone, so neither goes');
});

test('a cap lowered during the last delete is the cap a start is held to (#3150)', async () => {
  const { dir, left } = withCaches({ old: 10_000 }, { old: 1 });
  const r = runner(block({ dir, max_disk_gb: kb(15) }));
  await r.ready;
  Object.defineProperty(r, 'deleting', { get: () => false, set: (on) => on && (r.block = block({ dir, max_disk_gb: kb(2) })) });
  assert.equal(await r.makeRoom(6000), false);
  assert.deepEqual(left(), []);
});

test('a finished folder whose delete was cut off part way is still known, and goes at the next look (#3150)', { skip: process.getuid?.() === 0 && 'root deletes anything' }, async () => {
  const dir = mkdtempSync(join(root, 'part-'));
  const locked = join(dir, '1', 'in', 'z');
  mkdirSync(locked, { recursive: true });
  mkdirSync(join(dir, '1', 'out'));
  writeFileSync(join(dir, '1', 'out', 'big.bin'), Buffer.alloc(9000));
  writeFileSync(join(locked, 'r.bin'), Buffer.alloc(9000));
  writeFileSync(join(dir, '1', 'job.json'), JSON.stringify({ id: '1', kind: { name: 'k' }, state: 'done', final: { state: 'done' }, final_sent: true, ended_at: 1, outputs: [] }));
  const r = runner(block({ dir, max_disk_gb: kb(2) }));
  await r.ready;
  chmodSync(locked, 0o555);
  try {
    assert.equal(await r.makeRoom(0), false);
    assert.ok(existsSync(join(dir, '1', 'job.json')), 'it still says whose it is');
    assert.ok(!existsSync(join(dir, '1', 'out')), 'what does delete goes, whatever else is stuck');
  } finally {
    chmodSync(locked, 0o755);
  }
  assert.equal(await r.makeRoom(0), true);
  assert.ok(!existsSync(join(dir, '1')));
});

test('a cache that will not delete does not hide the next one', { skip: process.getuid?.() === 0 && 'root deletes anything' }, async () => {
  const { dir, left } = withCaches({ stuck: 10_000, next: 10_000 }, { stuck: 1, next: 2 });
  const locked = join(dir, 'cache', 'stuck', 'hf');
  chmodSync(locked, 0o555);
  try {
    const r = runner(block({ dir, max_disk_gb: kb(21) }));
    await r.ready;
    // Both would be enough, but the stuck one won't go and the other alone isn't: it stays.
    assert.equal(await r.makeRoom(15_000), false);
    assert.deepEqual(left(), ['stuck', 'next']);
    assert.equal(await r.makeRoom(5000), true);
    assert.deepEqual(left(), ['stuck']);
    // Nothing else to clear: refused, with the stuck one named for what it is.
    const msg = start({}, { name: 'other', network: true });
    r.block.max_disk_gb = kb(9);
    await r.handle(msg);
    assert.match(lastState(msg.id)?.error ?? '', /old folders the machine could not delete hold 1 MB/);
  } finally {
    chmodSync(locked, 0o755);
  }
});

test('finished job folders go before any cache', async () => {
  const { dir, left } = withCaches({ k: 10_000 });
  mkdirSync(join(dir, '1'));
  writeFileSync(join(dir, '1', 'r.bin'), Buffer.alloc(10_000));
  writeFileSync(join(dir, '1', 'job.json'), JSON.stringify({ id: '1', kind: { name: 'k' }, state: 'done', final: { state: 'done' }, final_sent: true, ended_at: Date.now(), outputs: [] }));
  const r = runner(block({ dir, max_disk_gb: kb(21) }));
  await r.ready;
  assert.equal(await r.makeRoom(5000), true);
  assert.ok(!existsSync(join(dir, '1')));
  assert.deepEqual(left(), ['k']);
});

test('a job marks its cache as used when it starts and when it ends, and a new agent still knows', async () => {
  const { dir, left } = withCaches({ idle: 10_000, whisperx: 10_000 }, { idle: 1000, whisperx: 1 });
  const used = () => JSON.parse(readFileSync(join(dir, 'cache', '.used.json'), 'utf8'));
  const first = runner(block({ dir }));
  const msg = start();
  await first.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  const began = used().whisperx;
  assert.ok(began > 1000);
  exitContainer(msg.id, 0);
  await until('done', () => lastState(msg.id)?.state === 'done', undefined, statesTail);
  assert.ok(used().whisperx > began);
  assert.equal(used().idle, 1000);
  first.close();
  rmSync(join(dir, String(msg.id)), { recursive: true });
  const second = runner(block({ dir, max_disk_gb: kb(21) }));
  await second.ready;
  assert.equal(await second.makeRoom(5000), true);
  assert.deepEqual(left(), ['whisperx']);
});

test('an end the app hears only after an agent restart does not make its cache look newly used', async () => {
  const { dir } = withCaches({ old: 1000, newer: 1000 }, { old: 1000, newer: 3000 });
  mkdirSync(join(dir, '8', 'out'), { recursive: true });
  const ended = { id: '8', home: dir, kind: { name: 'old', reads: [] }, limit_s: 60, inputs: [], state: 'uploading', run_ms: 0, since: null, gpu_busy_s: 0, started_at: 1, paused: null, outputs: [], final: { state: 'done', error: null, exit_code: 0 }, final_sent: false, ended_at: 2000 };
  writeFileSync(join(dir, '8', 'job.json'), JSON.stringify(ended));
  const r = runner(block({ dir }));
  await r.connected();
  await until('its end sent', () => r.jobs.get('8')?.final_sent === true, undefined, statesTail);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'cache', '.used.json'), 'utf8')), { old: 2000, newer: 3000 });
});

test('a refusal says what holds the space, and deletes nothing', async () => {
  const { dir, left } = withCaches({ idle: 3_000_000 });
  mkdirSync(join(dir, '7'));
  writeFileSync(join(dir, '7', 'r.bin'), Buffer.alloc(9_000_000));
  writeFileSync(join(dir, '7', 'job.json'), JSON.stringify({ id: '7', kind: { name: 'k' }, state: 'done', final: { state: 'done' }, final_sent: true, ended_at: 1, outputs: [{ path: 'r.bin', size: 9_000_000, uploaded: false }] }));
  const r = runner(block({ dir, max_disk_gb: kb(5000) }));
  const msg = start();
  await r.handle(msg);
  const why = lastState(msg.id)?.error ?? '';
  assert.match(why, /would go over its/);
  assert.match(why, /results Citadel never took hold 9 MB \(job 7\)/);
  assert.match(why, /old job folders and caches hold 3 MB, and clearing them is not enough/);
  assert.deepEqual(left(), ['idle']);
  assert.ok(existsSync(join(dir, '7', 'r.bin')));
});

test("a running job that fills the folder has other kinds' caches cleared first, and its own is never touched", async () => {
  const { dir, left } = withCaches({ idle: 30_000, whisperx: 10_000 });
  const r = runner(block({ dir, max_disk_gb: kb(50) }));
  const msg = start();
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  writeFileSync(join(dir, 'cache', 'whisperx', 'more.bin'), Buffer.alloc(20_000));
  await until('the idle cache cleared', () => !left().includes('idle'), undefined, statesTail);
  const seen = statesOf(msg.id).length;
  await until('still reporting', () => statesOf(msg.id).length > seen + 8, undefined, statesTail);
  assert.equal(lastState(msg.id)?.state, 'running');
  // Paused, it still has its cache: nothing else is left to clear, so there is no room.
  await r.handle({ type: 'job.pause', id: msg.id });
  await until('paused', () => lastState(msg.id)?.state === 'paused', undefined, statesTail);
  assert.equal(await r.makeRoom(30_000), false);
  await r.handle({ type: 'job.resume', id: msg.id });
  await until('running again', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  // Its own cache alone over the cap: the job ends, as before.
  writeFileSync(join(dir, 'cache', 'whisperx', 'more.bin'), Buffer.alloc(60_000));
  await until('stopped', () => lastState(msg.id)?.state === 'failed', undefined, statesTail);
  assert.match(lastState(msg.id)!.error!, /went over/);
  assert.deepEqual(left(), ['whisperx']);
});

test('an upload the app answers with a 5xx is tried again without a reconnect', async () => {
  const r = runner();
  const msg = start();
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  writeFileSync(join(jobsDir, String(msg.id), 'out', 'result.txt'), 'words');
  app.uploadStatus = 503;
  try {
    exitContainer(msg.id, 0);
    await until('uploading', () => lastState(msg.id)?.state === 'uploading', undefined, statesTail);
    const before = app.rejected;
    await until('a second rejected upload attempt', () => app.rejected >= before + 2, undefined, statesTail);
    assert.notEqual(lastState(msg.id)!.state, 'done');
  } finally {
    app.uploadStatus = 201;
  }
  await until('done', () => lastState(msg.id)?.state === 'done', undefined, statesTail);
  assert.equal(app.uploads.get(`${msg.id}/result.txt`)?.toString(), 'words');
});

test('an input the app answers with a 5xx is fetched again', async () => {
  const r = runner();
  const msg = start();
  const data = app.inputs.get(`${msg.id}/clip.wav`)!;
  app.inputs.delete(`${msg.id}/clip.wav`);
  inputFlaky.set(`${msg.id}/clip.wav`, { left: 1, data });
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  assert.equal(readFileSync(join(jobsDir, String(msg.id), 'in', 'clip.wav')).toString(), data.toString());
  // The GPU slot is free for the next test's runner, which reads the same jobs folder.
  await r.handle({ type: 'job.stop', id: msg.id });
  await until('stopped', () => lastState(msg.id)?.state === 'stopped', undefined, statesTail);
});

test('podman wait failing while the container still runs does not end the job', async () => {
  const r = runner();
  const msg = start();
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  setBox(msg.id, { status: 'running', waitFails: true });
  // One wait runs at a time and the failing one takes the flag down, so a second wait with the flag down is the new
  // attempt. Clearing the flag from here raced the fake: a wait logs its argv before it reads the flag.
  const waits = () => podmanCalls().filter((c) => c.join(' ') === `wait citadel-job-${msg.id}`).length;
  await until('another wait attempt after the failed one', () => container(msg.id).waitFails === false && waits() >= 2, undefined, statesTail);
  assert.equal(lastState(msg.id)!.state, 'running');
  exitContainer(msg.id, 0);
  await until('done', () => lastState(msg.id)?.state === 'done', undefined, statesTail);
});

test('a pause asked while the job starts pauses it once it runs (MA2)', async () => {
  const r = runner();
  const msg = start();
  const started = r.handle(msg);
  await r.handle({ type: 'job.pause', id: msg.id });
  await started;
  await until('paused', () => lastState(msg.id)?.state === 'paused', undefined, statesTail);
  assert.equal(container(msg.id).status, 'paused');
  await r.handle({ type: 'job.stop', id: msg.id });
  await until('stopped', () => lastState(msg.id)?.state === 'stopped', undefined, statesTail);
});

test("a resume during a pause's grace runs the job again once the pause ends (MA9)", async () => {
  const r = runner();
  const msg = start({}, { resumable: true });
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  await r.handle({ type: 'job.pause', id: msg.id });
  await r.handle({ type: 'job.resume', id: msg.id });
  await until('started again', () => statesOf(msg.id).filter((s) => s.state === 'starting').length > 1 && lastState(msg.id)?.state === 'running', undefined, statesTail);
  assert.ok(!statesOf(msg.id).some((s) => s.state === 'paused'), 'the app already shows it running, and is not told otherwise (2MA3)');
  assert.equal(container(msg.id).status, 'running');
  await r.handle({ type: 'job.stop', id: msg.id });
  await until('stopped', () => lastState(msg.id)?.state === 'stopped', undefined, statesTail);
});

test('a job started while another is being stopped waits for it, and is refused if it will not go (2MA2)', async () => {
  const r = runner();
  const first = start();
  await r.handle(first);
  await until('running', () => lastState(first.id)?.state === 'running', undefined, statesTail);
  await r.handle({ type: 'job.stop', id: first.id });
  const second = start();
  const third = start();
  const started = r.handle(second);
  await r.handle(third);
  assert.match(lastState(third.id)?.error ?? '', /holds this machine's GPU slot/, 'one waits at a time');
  await started;
  await until('the second runs', () => lastState(second.id)?.state === 'running', undefined, statesTail);
  stickContainer(second.id, true);
  await r.handle({ type: 'job.stop', id: second.id });
  const fourth = start();
  await r.handle(fourth);
  await until('the fourth refused', () => lastState(fourth.id)?.state === 'failed', undefined, statesTail);
  assert.match(lastState(Number(fourth.id))?.error ?? '', /wouldn't stop/);
  stickContainer(second.id, false);
  await r.handle({ type: 'job.stop', id: second.id });
  await until('stopped', () => lastState(second.id)?.state === 'stopped', undefined, statesTail);
});

test('a stop while an input has not answered ends the job at once, as stopped (2MA11)', async () => {
  const r = runner();
  const msg = start();
  let asked = false;
  const call = r.call.bind(r);
  r.call = (...a: Parameters<typeof call>) => (String(a[1]).startsWith('/api/machines/job-input') ? ((asked = true), new Promise<never>(() => {})) : call(...a));
  const started = r.handle(msg);
  await until('the input asked for', () => asked);
  await r.handle({ type: 'job.stop', id: msg.id });
  await started;
  await until('stopped', () => lastState(msg.id)?.state === 'stopped', undefined, statesTail);
});

test('a stop while its image is pulled ends the job at once, as stopped (2MA11)', async () => {
  const r = runner();
  const msg = start({}, { command: ['slow-run'] });
  const started = r.handle(msg);
  await until('pulling', () => podmanCalls().some((c) => c[0] === 'run' && c.includes(`citadel-job-${msg.id}`)), undefined, statesTail);
  await r.handle({ type: 'job.stop', id: msg.id });
  await started;
  await until('stopped', () => lastState(msg.id)?.state === 'stopped', undefined, statesTail);
});

test('an agent that starts with no jobs block cannot say what it holds, and names it once the block is back (2MA5)', async () => {
  const r = runner();
  const msg = start();
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  r.close();
  const back = runner(null);
  await back.ready;
  assert.equal(back.restored, false);
  await back.setBlock(block());
  assert.equal(back.restored, true);
  assert.ok(back.known().some((k) => k.id === msg.id && k.state === 'running'));
  await back.handle({ type: 'job.stop', id: msg.id });
  await until('stopped', () => lastState(msg.id)?.state === 'stopped', undefined, statesTail);
});

test('a failed podman pause is reported to the app, not only logged (MA2)', async () => {
  const r = runner();
  const msg = start();
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  stickContainer(msg.id, true);
  await r.handle({ type: 'job.pause', id: msg.id });
  const said = lastState(msg.id) as any;
  assert.equal(said.state, 'running');
  assert.match(said.pause_failed ?? '', /podman pause failed/);
  assert.equal(JSON.parse(readFileSync(join(r.dir({ id: String(msg.id), home: jobsDir }), 'job.json'), 'utf8')).pause_failed ?? null, null, 'once heard, a restarted agent does not say it again (2MA1)');
  stickContainer(msg.id, false);
  await r.handle({ type: 'job.stop', id: msg.id });
  await until('stopped', () => lastState(msg.id)?.state === 'stopped', undefined, statesTail);
});

test('a final report the app refuses as too big is not marked sent (MA7)', async () => {
  const r = runner();
  const msg = start();
  await r.handle(msg);
  await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
  app.stateStatus = 413;
  try {
    exitContainer(msg.id, 0);
    await until('the runner tried its final report', () => statesOf(msg.id).filter((s) => s.state === 'done').length >= 2, undefined, statesTail);
    const tries = statesOf(msg.id).filter((s) => s.state === 'done');
    assert.equal((tries.at(-1) as any).log_tail, '', 'the second try leaves the log tail out');
    assert.equal(r.jobs.get(String(msg.id))?.final_sent, false);
    assert.ok(
      r.known().some((k: any) => k.id === msg.id),
      'it still holds the job, to report again',
    );
  } finally {
    app.stateStatus = 202;
  }
});

test('a reply the agent cannot POST is tried again; a 4xx is the answer (MA6)', async () => {
  let n = 0;
  const flaky = async () => {
    if (++n === 1) throw new Error('fetch failed');
    return { status: n === 2 ? 502 : 200 };
  };
  const res = await sendRetrying(flaky, () => {}, [0, 0, 0]);
  assert.deepEqual([res.status, n], [200, 3]);
  n = 0;
  assert.equal((await sendRetrying(async () => (++n, { status: 410 }), () => {}, [0, 0])).status, 410);
  assert.equal(n, 1);
  await assert.rejects(
    sendRetrying(async () => {
      throw new Error('down');
    }, () => {}, [0, 0]),
    /down/,
  );
});

// ---------- slow ticks (#1550) ----------

test('a tick still waiting for its GPU sample is not joined by the next one', async () => {
  const dir = mkdtempSync(join(root, 'smi-'));
  const r = runner(block(), () => {}, { nvidiaSmi: [node, slowSmi, dir], tickMs: 5 });
  const samples = () => jsonLines(join(dir, 'smi.log')).length;
  const msg = start();
  await r.handle(msg);
  try {
    await until('the first sample starts', () => samples() >= 1, undefined, statesTail);
    // The witness: a stop is a podman call, the wait seeing it and three calls to the app, many 5 ms ticks long.
    await r.handle({ type: 'job.stop', id: msg.id });
    await until('stopped', () => lastState(msg.id)?.state === 'stopped', undefined, statesTail);
    assert.equal(samples(), 1, 'a second nvidia-smi started while the first was still out');
  } finally {
    writeFileSync(join(dir, 'go'), '');
  }
});

test('a GPU sample that never comes back is given up on, and the ticks go on', async () => {
  // No go file here: every sample hangs until the runner kills it.
  const dir = mkdtempSync(join(root, 'smi-'));
  const r = runner(block(), () => {}, { nvidiaSmi: [node, slowSmi, dir], smiTimeoutMs: 100 });
  const msg = start();
  await r.handle(msg);
  // The first running report is the launch's own; each later one is a tick that got past its sample, with no numbers.
  await until('two ticks report without GPU numbers', () => statesOf(msg.id).filter((s: any) => s.state === 'running' && s.gpu_pct === null).length >= 3, undefined, statesTail);
  await r.handle({ type: 'job.stop', id: msg.id });
  await until('stopped', () => lastState(msg.id)?.state === 'stopped', undefined, statesTail);
});

test('a report the app leaves unanswered does not hold the next tick, or the time limit', async () => {
  const r = runner();
  const msg = start({ limit_s: 1 });
  // The first running report is the launch's own; the next is the first tick's, and the app never answers it.
  app.hold = (s) => s.id === msg.id && s.state === 'running' && statesOf(msg.id).filter((x) => x.state === 'running').length > 1;
  try {
    await r.handle(msg);
    await until('failed at its limit', () => lastState(msg.id)?.state === 'failed', undefined, statesTail);
    assert.match(lastState(msg.id)!.error!, /time limit of 0 min/);
    assert.equal(app.held.length, 1, 'one tick report was left unanswered, and no second one joined it');
  } finally {
    app.hold = null;
    for (const go of app.held.splice(0)) go();
  }
});

test('a tick whose GPU sample outlasts a job says nothing more about that job (#1964)', async () => {
  // Under load the sample (a process start) took longer than a job's whole ending, and the tick then reported the job as it
  // found it, on its own connection: the app could hear "uploading" after "done".
  const dir = mkdtempSync(join(root, 'smi-'));
  const r = runner(block(), () => {}, { nvidiaSmi: [node, slowSmi, dir], tickMs: 5 });
  const ends = start();
  const stays = start();
  await r.handle(ends);
  try {
    await until('the first sample starts', () => jsonLines(join(dir, 'smi.log')).length >= 1, undefined, statesTail);
    exitContainer(ends.id, 0);
    await until('done', () => lastState(ends.id)?.state === 'done', undefined, statesTail);
    await r.handle(stays);
    writeFileSync(join(dir, 'go'), '');
    // The witness: the ticks after the held one report the next job twice, each a whole sample later.
    await until('two ticks report the job still running', () => statesOf(stays.id).filter((s) => s.gpu_pct === 42).length >= 2, undefined, statesTail);
    const heard = statesOf(ends.id).map((s) => s.state);
    assert.deepEqual(heard.slice(heard.indexOf('done')), ['done'], 'the held tick reported the ended job again');
  } finally {
    writeFileSync(join(dir, 'go'), '');
    await r.handle({ type: 'job.stop', id: stays.id });
    await until('stopped', () => lastState(stays.id)?.state === 'stopped', undefined, statesTail);
  }
});

// ---------- Windows: jobs in the citadel-workers distro (#2336) ----------

test('a Windows jobs block names citadel-workers and a folder in it; Windows folders are left out there', () => {
  const file = join(root, 'machine-agent-distro.json');
  writeFileSync(file, JSON.stringify({ jobs: { dir: jobsDir, distro: 'Ubuntu', folders: {}, max_disk_gb: 40, gpu: true } }));
  const other = loadConfig(file, {});
  assert.equal(other.jobs, null);
  assert.match(other.problems.join('\n'), /"distro" can only be citadel-workers/);
  writeFileSync(file, JSON.stringify({ jobs: { dir: jobsDir, distro: 'citadel-workers', folders: {}, max_disk_gb: 40, gpu: true } }));
  const local = loadConfig(file, {});
  assert.equal(local.jobs, null, 'a folder outside the distro would be bind-mounted by a path the distro has not got');
  assert.match(local.problems.join('\n'), /dir must be a folder in citadel-workers/);
});

test('in the citadel-workers distro: podman goes through wsl.exe (a stop too, once the block is gone), mounts and the log take its Linux paths, and the job folders go to its worker user', async () => {
  // A share path as Windows names it; on Linux it is one oddly named folder under the test's own root.
  const unc = '\\\\wsl.localhost\\citadel-workers\\home\\citadel-worker\\jobs';
  const was = process.cwd();
  const path = process.env.PATH;
  // A wsl.exe that writes down what it was asked and says yes: the chown's stand-in.
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  // podman as the worker user goes on to the fake podman, so the runner's own wsl.exe command is what runs the job.
  const worker = `if [ "$4" = citadel-worker ]; then shift 9; exec '${node}' '${fakePodman}' '${fakes}' "$@"; fi\n`;
  const wsl = (rest: string) => writeFileSync(join(bin, 'wsl.exe'), `#!/bin/sh\n${worker}${rest}`, { mode: 0o755 });
  // Asked for WSL's Direct3D libraries, it has the first only.
  wsl(`printf '%s\\n' "$*" >> '${join(root, 'wsl.log')}'\nif [ "$6" = ls ]; then echo "$7"; echo "ls: cannot access '$8'" >&2; exit 2; fi\n`);
  process.chdir(root);
  process.env.PATH = `${bin}:${path}`;
  try {
    mkdirSync(unc, { recursive: true });
    const b = block({ dir: unc, distro: 'citadel-workers', folders: new Map() });
    assert.deepEqual(new JobRunner({ block: null, appUrl, token: 'k' }).podman, ['podman'], 'Linux and WSL agents keep their own podman');
    const own = new JobRunner({ block: b, appUrl, token: 'k' });
    runners.push(own);
    assert.deepEqual(own.podman, wslPodman('citadel-workers'));
    assert.deepEqual(wslPodman('citadel-workers').slice(0, 5), ['wsl.exe', '-d', 'citadel-workers', '-u', 'citadel-worker']);
    const logged: string[] = [];
    const r = runner(b, (l) => logged.push(l), { podman: null });
    const msg = start({}, { reads: [] });
    await r.handle(msg);
    await until('running', () => lastState(msg.id)?.state === 'running', undefined, statesTail);
    const linux = `/home/citadel-worker/jobs/${msg.id}`;
    assert.equal(
      readFileSync(join(root, 'wsl.log'), 'utf8'),
      `-d citadel-workers -u root --exec chown citadel-worker:citadel-worker ${linux} ${linux}/in ${linux}/out ${linux}/state /home/citadel-worker/jobs/cache/whisperx\n-d citadel-workers -u root --exec ls /usr/lib/wsl/lib/libd3d12.so /usr/lib/wsl/lib/libd3d12core.so /usr/lib/wsl/lib/libnvidia-gpucomp.so\n`,
    );
    const run = podmanCalls().find(([cmd, ...a]) => cmd === 'run' && a.includes(`citadel-job-${msg.id}`))!;
    for (const want of [`path=${linux}/job.log`, `type=bind,src=${linux}/in,dst=/in,ro`, `type=bind,src=${linux}/out,dst=/out`, `type=bind,src=${linux}/state,dst=/state`, 'type=bind,src=/home/citadel-worker/jobs/cache/whisperx,dst=/cache']) assert.ok(run.includes(want), `${want} in ${run.join(' ')}`);
    assert.ok(!run.some((a: string) => a.includes('wsl.localhost')), 'no share path reaches podman');
    assert.deepEqual(
      run.filter((a: string) => a.includes('/usr/lib/wsl')),
      ['type=bind,src=/usr/lib/wsl/lib/libd3d12.so,dst=/usr/lib/wsl/lib/libd3d12.so,ro'],
      'a GPU job gets the Direct3D libraries the distro has, and only those',
    );
    assert.equal(readFileSync(join(unc, String(msg.id), 'in', 'clip.wav'), 'utf8'), `audio for ${msg.id}`, 'the agent writes through the share');
    // The owner takes the jobs block away mid-job: the stop still goes to the distro's podman, which ends it.
    await r.setBlock(null);
    assert.deepEqual(r.podman, wslPodman('citadel-workers'));
    await r.handle({ type: 'job.stop', id: msg.id });
    await until('stopped', () => lastState(msg.id)?.state === 'stopped', undefined, statesTail);
    assert.ok(
      podmanCalls().some(([cmd, ...a]) => cmd === 'rm' && a.includes(`citadel-job-${msg.id}`)),
      'removed by the distro podman',
    );
    await r.setBlock(b);
    // The look itself fails: the job still starts, without them, and the agent's log says why.
    wsl('if [ "$6" = ls ]; then echo "no such distro" >&2; exit 1; fi\n');
    const blind = start({}, { reads: [] });
    await r.handle(blind);
    await until('running', () => lastState(blind.id)?.state === 'running', undefined, statesTail);
    const blindRun = podmanCalls().find(([cmd, ...a]) => cmd === 'run' && a.includes(`citadel-job-${blind.id}`))!;
    assert.ok(!blindRun.some((a: string) => a.includes('/usr/lib/wsl')));
    assert.match(logged.join('\n'), new RegExp(`Job ${blind.id}: couldn't look for WSL's graphics libraries.*no such distro`));
    await r.handle({ type: 'job.stop', id: blind.id });
    await until('stopped', () => lastState(blind.id)?.state === 'stopped', undefined, statesTail);
    // A chown that fails ends the job with why, before any input or container.
    wsl("echo 'chown: invalid user' >&2\nexit 1\n");
    const bad = start({}, { reads: [] });
    await r.handle(bad);
    await until('failed', () => lastState(bad.id)?.state === 'failed', undefined, statesTail);
    assert.match(lastState(bad.id)!.error!, /couldn't be given to citadel-worker: chown: invalid user/);
    assert.ok(!podmanCalls().some(([cmd, ...a]) => cmd === 'run' && a.includes(`citadel-job-${bad.id}`)));
  } finally {
    process.chdir(was);
    process.env.PATH = path;
  }
});
