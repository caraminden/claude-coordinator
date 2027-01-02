// The generative media tools a minion is offered (#717 OpenRouter, #733 Codex): what they say first, and generate_image_codex's run.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { User } from '../src/db.ts';
import { HttpError, json, type App, type Ctx, type TicketView } from '../src/http.ts';
import { ticketCallRoutes } from '../src/routes/ticket-calls.ts';
import { pinTurnFiles } from '../src/turn-launch.ts';
import { tempRoot } from './helpers.ts';
import { fake } from './typed.ts';
import { until } from './wait.ts';
import { mcpOnce } from './mcp-agent.ts';

const tmp = tempRoot('media-tools-');
const root = tmp.dir;
after(() => tmp.teardown());

// Stand-ins for the pinned citadel-codex-review and citadel-gemini-review (#2590): each logs its argv and stdin, and answers as FAKE_REVIEW says.
const fakeLog = join(root, 'review.json');
const fakeReview = (name: string, answers: string) => {
  writeFileSync(
    join(root, name),
    `#!${process.execPath}
const { writeFileSync, readFileSync } = require('node:fs');
const stdin = process.argv.includes('pkill') ? '' : readFileSync(0, 'utf8'); // the server gives a pkill no stdin to end
writeFileSync(${JSON.stringify(fakeLog)}, JSON.stringify({ argv: process.argv.slice(2), stdin }));
const mode = process.env.FAKE_REVIEW;
${answers}`,
  );
  chmodSync(join(root, name), 0o755);
};
fakeReview(
  'citadel-codex-review',
  `if (mode === 'over') { process.stderr.write('Skipped to save your Codex plan: the 5-hour window is 85% used.\\nCodex usage: 5-hour 85%, weekly 30%\\n'); process.exit(4); }
if (mode === 'unsigned') { process.stderr.write("citadel-codex-review: This person hasn't signed in to Codex in their container yet.\\n"); process.exit(3); }
if (mode === 'fail') { process.stderr.write("citadel-codex-review: Codex made no image: Codex's image generation limit is used up\\n"); process.exit(1); }
process.stdout.write('Wrote /w/art/cat.png\\n');
process.stderr.write('Codex usage: 5-hour 13%, weekly 30%\\n');
`,
);
fakeReview(
  'citadel-gemini-review',
  `if (mode === 'over') { process.stderr.write('citadel-gemini-review: Skipped to save your Gemini plan: gemini-pro is 85% used.\\nGemini usage: gemini-pro 85%\\n'); process.exit(4); }
if (mode === 'unsigned') { process.stderr.write("citadel-gemini-review: This person hasn't signed in to Gemini in their container yet.\\n"); process.exit(3); }
process.stdout.write('Wrote /w/art/moon.png\\n');
process.stderr.write('Gemini usage: gemini-pro 12%\\n');
`,
);

const mcp = (env: Record<string, string>, method: string, params: object = {}) =>
  mcpOnce(
    { PATH: `${root}:${process.env.PATH}`, COORDINATOR_API: 'http://127.0.0.1:9', COORDINATOR_TOKEN: 't', COORDINATOR_PROJECT: '1', COORDINATOR_TICKET: '2', COORDINATOR_ROLE: 'thread', COORDINATOR_MEDIA: '', COORDINATOR_CODEX_IMAGES: '', COORDINATOR_GEMINI_IMAGES: '', COORDINATOR_MEMORY: '', ...env },
    method,
    params,
    tmp.track,
  );
const tools = async (env: Record<string, string>) => (await mcp(env, 'tools/list')).tools;
const both = { COORDINATOR_MEDIA: '1', COORDINATOR_CODEX_IMAGES: '1' };

test('the media tools are listed for a minion that asks for them whatever its person has, refused at call time without, and never for a Taskmaster or a minion that did not ask (#878, #2351)', async () => {
  const list = async (env: Record<string, string>) => JSON.stringify(await tools(env));
  // The tool list is the head of the cache prefix: it mustn't change with who sent the turn.
  assert.equal(await list({ COORDINATOR_MEDIA_TOOLS: '1' }), await list({ ...both, COORDINATOR_MEDIA_TOOLS: '1' }));
  assert.ok((await tools({ COORDINATOR_MEDIA_TOOLS: '1' })).some((t) => t.name === 'generate_image_codex'));
  // #2590: Gemini's image tool sits next to Codex's, and the routing line says when to pick it.
  const gen = (await tools({ COORDINATOR_MEDIA_TOOLS: '1' })).find((t) => t.name === 'generate_image');
  assert.ok((await tools({ COORDINATOR_MEDIA_TOOLS: '1' })).some((t) => t.name === 'generate_image_gemini'));
  assert.match(gen?.description ?? '', /generate_image_gemini/);
  // Cara, 2026-11-28, "Media tools: only when asked" (#2351): a minion that didn't ask doesn't see them, whatever its person has.
  assert.ok(!(await tools(both)).some((t) => /^(generate_image|edit_image|generate_audio|generate_speech|generate_image_codex|generate_image_gemini)$/.test(t.name)));
  assert.ok(!(await tools({ ...both, COORDINATOR_ROLE: 'coordinator' })).some((t) => /image|audio|speech/.test(t.name)));
  const codex = await mcp({ COORDINATOR_MEDIA: '1', COORDINATOR_MEDIA_TOOLS: '1' }, 'tools/call', { name: 'generate_image_codex', arguments: { prompt: 'a cat', out: 'cat.png' } });
  assert.ok(codex.isError);
  assert.match(codex.content[0].text, /^Error: Not on this turn: the person it runs for has no Codex login/);
  const gemini = await mcp({ COORDINATOR_MEDIA_TOOLS: '1' }, 'tools/call', { name: 'generate_image_gemini', arguments: { prompt: 'a cat', out: 'cat.png' } });
  assert.ok(gemini.isError);
  assert.match(gemini.content[0].text, /^Error: gemini_not_ready: Not on this turn/);
  const media = await mcp({ COORDINATOR_CODEX_IMAGES: '1', COORDINATOR_MEDIA_TOOLS: '1' }, 'tools/call', { name: 'generate_image', arguments: { prompt: 'a cat', out: 'cat.png' } });
  assert.ok(media.isError);
  assert.match(media.content[0].text, /^Error: Not on this turn: the person it runs for hasn't connected OpenRouter/);
  const unasked = await mcp(both, 'tools/call', { name: 'generate_image', arguments: { prompt: 'a cat', out: 'cat.png' } });
  assert.ok(unasked.isError, 'a minion that did not ask cannot call one either');
});

test('generate_image_codex runs citadel-codex-review --image-gen with the prompt on stdin and returns the path and usage', async () => {
  const call = (args: object, env: Record<string, string> = {}) => mcp({ ...both, COORDINATOR_MEDIA_TOOLS: '1', ...env }, 'tools/call', { name: 'generate_image_codex', arguments: args });
  const made = await call({ prompt: 'a cat\non a mat', out: 'art/cat.png', refs: ['ref/a.png', 'ref/b.webp'], transparent: true });
  assert.equal(made.isError, undefined);
  assert.equal(made.content[0].text, "Wrote /w/art/cat.png with Codex on this person's ChatGPT plan. Codex usage: 5-hour 13%, weekly 30%.");
  const ran = JSON.parse(readFileSync(fakeLog, 'utf8'));
  assert.deepEqual(ran.argv, ['--image-gen', '--timeout', '600', '--out', 'art/cat.png', '--transparent', '--image', 'ref/a.png', '--image', 'ref/b.webp']);
  assert.equal(ran.stdin, 'a cat\non a mat');

  const over = await call({ prompt: 'a cat', out: 'cat.png', overwrite: true }, { FAKE_REVIEW: 'over' });
  assert.ok(over.isError);
  assert.equal(over.content[0].text, 'Error: Skipped to save your Codex plan: the 5-hour window is 85% used. Use generate_image_gemini for this one, or generate_image (OpenRouter) when that refuses; it refuses too when the person has no OpenRouter key.');
  assert.ok(JSON.parse(readFileSync(fakeLog, 'utf8')).argv.includes('--overwrite'));

  const failed = await call({ prompt: 'a cat', out: 'cat.png' }, { FAKE_REVIEW: 'fail' });
  assert.match(failed.content[0].text, /^Error: Codex couldn't make the image \(exit 1\): Codex made no image: Codex's image generation limit is used up$/);

  rmSync(fakeLog);
  assert.match((await call({ out: 'cat.png' })).content[0].text, /prompt is required/);
  assert.match((await call({ prompt: 'x', out: 'cat.png', refs: 'a.png' })).content[0].text, /refs must be a list/);
  assert.throws(() => readFileSync(fakeLog), 'a bad call never starts Codex');
});

test('generate_image_gemini runs citadel-gemini-review --image-gen and maps its refusals to codes (#2590)', async () => {
  const call = (args: object, env: Record<string, string> = {}) => mcp({ COORDINATOR_GEMINI_IMAGES: '1', COORDINATOR_MEDIA_TOOLS: '1', ...env }, 'tools/call', { name: 'generate_image_gemini', arguments: args });
  const made = await call({ prompt: 'a moon', out: 'art/moon.png', refs: ['ref/a.png'] });
  assert.equal(made.isError, undefined);
  assert.equal(made.content[0].text, "Wrote /w/art/moon.png with Gemini on this person's Google AI plan. Gemini usage: gemini-pro 12%.");
  const ran = JSON.parse(readFileSync(fakeLog, 'utf8'));
  assert.deepEqual(ran, { argv: ['--image-gen', '--timeout', '600', '--out', 'art/moon.png', '--image', 'ref/a.png'], stdin: 'a moon' });
  assert.match((await call({ prompt: 'a', out: 'm.png' }, { FAKE_REVIEW: 'over' })).content[0].text, /^Error: gemini_over_pace: Skipped to save your Gemini plan: gemini-pro is 85% used\. Use generate_image/);
  assert.match((await call({ prompt: 'a', out: 'm.png' }, { FAKE_REVIEW: 'unsigned' })).content[0].text, /^Error: gemini_not_ready: This person hasn't signed in to Gemini/);
});

test("runner_probe's image check, once allowed, runs Gemini's driver into the minion's files folder (#2608)", async (t) => {
  const asked: string[] = [];
  const server = createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ output: 'allowed', go: true }));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const r = await mcp({ COORDINATOR_API: api, COORDINATOR_GEMINI_IMAGES: '1', COORDINATOR_FILES_DIR: root }, 'tools/call', { name: 'runner_probe', arguments: { runner: 'agy', check: 'image' } });
  assert.match(r.content[0].text, /Wrote \/w\/art\/moon\.png/);
  assert.deepEqual(asked, ['POST /api/tickets/2/runner-probe']);
  const ran = JSON.parse(readFileSync(fakeLog, 'utf8'));
  assert.deepEqual(ran.argv, ['--image-gen', '--timeout', '600', '--out', join(root, 'runner-probe-agy.png'), '--overwrite']);
  assert.match(ran.stdin, /red circle/);
});

test("on a lent computer with no Codex flag, runner_probe's allowed Codex image check still runs the driver (#3270)", async (t) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ output: 'allowed', go: true }));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const env = { COORDINATOR_API: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, COORDINATOR_FILES_DIR: root };
  const probe = (over: Record<string, string>) => mcp({ ...env, ...over }, 'tools/call', { name: 'runner_probe', arguments: { runner: 'codex', check: 'image' } });
  assert.match((await probe({ COORDINATOR_MACHINE_TURN: '1' })).content[0].text, /^Wrote \/w\/art\/cat\.png with Codex/);
  assert.match((await probe({})).content[0].text, /^No Codex image driver on this turn/);
});

// #3213: a turn on a lent computer where Codex can't run. The real route, on a stand-in podman that plays the driver in the person's container.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('drawn')]);
const podmanLog = join(root, 'podman.json');
fakeReview(
  'podman',
  `const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
if (argv.includes('pkill')) { fs.writeFileSync(${JSON.stringify(podmanLog)}, JSON.stringify({ argv })); process.exit(0); }
const job = argv[argv.indexOf('-w') + 1];
const cfg = JSON.parse(fs.readFileSync(path.join(job, 'codex-tripwire.json'), 'utf8'));
fs.writeFileSync(${JSON.stringify(podmanLog)}, JSON.stringify({ argv, prompt: stdin, use: cfg.use, refs: fs.readdirSync(job).filter((f) => f.startsWith('ref-')).map((f) => [f, fs.readFileSync(path.join(job, f), 'utf8')]) }));
if (stdin.startsWith('hang')) return setInterval(() => {}, 1000);
if (stdin.startsWith('pace')) { process.stderr.write('Skipped to save your Codex plan: the 5-hour Codex limit is 85% used.\\n'); process.exit(4); }
fs.writeFileSync(path.join(job, argv[argv.indexOf('--out') + 1]), Buffer.from(${JSON.stringify(PNG.toString('base64'))}, 'base64'));
process.stderr.write('Codex usage: 5-hour 12%, weekly 30%\\n');
`,
);

test("on a lent computer with no Codex sign-in, generate_image_codex is made in the same person's container on perigee and lands where the turn asked (#3213)", async (t) => {
  const oldPath = process.env.PATH;
  process.env.PATH = `${root}:${oldPath}`;
  t.after(() => (process.env.PATH = oldPath));
  const route = ticketCallRoutes.find((r) => r.path === '/api/tickets/:ticket/codex-image')!;
  await pinTurnFiles(root);
  const turnDir = join(root, 'turn');
  mkdirSync(turnDir, { recursive: true });
  writeFileSync(join(turnDir, 'machine'), JSON.stringify({ id: 7, name: 'cara-desktop', wrapper: [], cwd: null, home: '/h', roots: [] }));
  const state = { why: null as string | null, past: null as string | null, person: 3 as number | null, running: true };
  const asked: number[] = [];
  const app = fake<App>({
    runner: fake<App['runner']>({ isRunning: () => state.running, turnDir: () => turnDir, codexWhy: () => state.why, planUsage: fake<App['runner']['planUsage']>({ altPast: () => state.past }) }),
    // The ticket's own person is 9: the picture must go by the running turn's record.
    store: fake<App['store']>({ getSetting: <T>(k: string) => (k.startsWith('ai-use:') ? { codex: { session: 60 } } : { person: state.person }) as T, getUser: (id: number) => (id ? fake<User>({ id, name: 'Cara', login: 'cara' }) : undefined) }),
    claude: fake<App['claude']>({
      codexContainer: (uid: number) => {
        asked.push(uid);
        return { host: false, container: `citadel-claude-${uid}`, configDir: '/c', home: '/h', turnsDir: join(root, 'turns', String(uid)), env: { HOME: '/home/x' }, ensure: async () => {} };
      },
    }),
  });
  let posts = 0;
  const server = createServer(async (req, res) => {
    posts++;
    try {
      await route.handler(fake<Ctx>({ req, res, app, ticket: fake<TicketView>({ id: 2, kind: 'ticket', person_id: 9 }) }) as never);
    } catch (err) {
      json(res, err instanceof HttpError ? err.status : 500, { error: (err as Error).message });
    }
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const files = join(root, 'files');
  mkdirSync(files, { recursive: true });
  writeFileSync(join(files, 'a.png'), 'ref a');
  writeFileSync(join(files, 'b.gif'), 'ref b');
  const env = { COORDINATOR_API: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, COORDINATOR_MEDIA_TOOLS: '1', COORDINATOR_CODEX_IMAGES: '1', COORDINATOR_MACHINE_TURN: '1', COORDINATOR_FILES_DIR: files, FAKE_REVIEW: 'unsigned' };
  const call = (args: object, over: Record<string, string> = {}) => mcp({ ...env, ...over }, 'tools/call', { name: 'generate_image_codex', arguments: args });

  const out = join(files, 'art', 'cat.png');
  const made = await call({ prompt: 'a cat', out, refs: [join(files, 'a.png'), join(files, 'b.gif')], transparent: true });
  assert.equal(made.isError, undefined, made.content[0].text);
  assert.match(made.content[0].text, /^Wrote .*\/art\/cat\.png with Codex on this person's ChatGPT plan, made in their container on perigee .* Codex usage: 5-hour 12%, weekly 30%\.$/);
  assert.deepEqual(readFileSync(out), PNG);
  assert.ok(!existsSync(`${out}.json`), 'no note beside it, as on perigee');
  const ran = JSON.parse(readFileSync(podmanLog, 'utf8'));
  assert.deepEqual(asked, [3], "the running turn's person, not the minion's");
  assert.ok(ran.argv.includes('citadel-claude-3') && ran.argv.includes('--transparent'));
  assert.deepEqual(ran.refs, [
    ['ref-0.png', 'ref a'],
    ['ref-1.gif', 'ref b'],
  ]);
  assert.equal(ran.prompt, 'a cat');
  assert.deepEqual(ran.use, { codex: { session: 60 } }, "the person's own ceiling goes with the run");

  // Their plan's limits hold here too: the driver's live reading, and a ceiling already known to be passed.
  const pace = await call({ prompt: 'pace', out: join(files, 'p.png') });
  assert.ok(pace.isError);
  assert.match(pace.content[0].text, /Skipped to save your Codex plan: the 5-hour Codex limit is 85% used\..*else generate_image/);
  assert.ok(!existsSync(join(files, 'p.png')));
  rmSync(podmanLog);
  state.past = 'their 5-hour Codex use is 61%, past the 60% they set';
  assert.match((await call({ prompt: 'a cat', out: join(files, 'p.png') })).content[0].text, /past the 60% they set/);
  state.past = null;

  // The turn stopped mid-picture: the run in the container is stopped too.
  const hung = new AbortController();
  const ask = fetch(`${env.COORDINATOR_API}/`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 'hang', refs: [] }), signal: hung.signal }).catch(() => null);
  const logged = (what: string) => until(`podman ran ${what}`, () => existsSync(podmanLog) && readFileSync(podmanLog, 'utf8').includes(what));
  await logged('"hang"');
  hung.abort();
  await ask;
  await logged('"pkill"');
  rmSync(podmanLog);

  // Signed in nowhere: both computers named, and what to do; also when the turn started without the flag.
  state.why = 'you are not signed in to Codex (Settings → Your account)';
  for (const flag of ['1', '']) {
    const none = await call({ prompt: 'a cat', out: join(files, 'n.png') }, { COORDINATOR_CODEX_IMAGES: flag });
    assert.ok(none.isError);
    assert.match(none.content[0].text, /Codex can't run for Cara on either computer checked, cara-desktop \(this turn's\) or perigee\. On perigee, for Cara: you are not signed in to Codex \(Settings → Your account\)/);
  }
  state.why = null;
  state.person = null;
  assert.match((await call({ prompt: 'a cat', out: join(files, 'n.png') })).content[0].text, /runs for nobody's own login/);
  state.person = 3;

  // The route's own input checks, whatever the caller sent: an ext goes into a file name.
  const status = async (body: object) => (await fetch(`${env.COORDINATOR_API}/`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status;
  const ref = { ext: '.png', data: '' };
  assert.equal(await status({ prompt: 'a cat', refs: [{ ext: '/../x', data: '' }] }), 400);
  assert.equal(await status({ prompt: 'a cat', refs: Array(6).fill(ref) }), 400);
  state.running = false;
  assert.equal(await status({ prompt: 'a cat', refs: [] }), 409);
  state.running = true;

  // The driver's own path rules, before anything is sent.
  posts = 0;
  assert.match((await call({ prompt: 'a cat', out })).content[0].text, /already exists/);
  assert.match((await call({ prompt: 'a cat', out: join(root, 'outside.png') })).content[0].text, /outside this worktree/);
  // Signed in on that computer: made there. On perigee an unsigned run stays refused as before.
  assert.match((await call({ prompt: 'a cat', out: 'x.png' }, { FAKE_REVIEW: '' })).content[0].text, /^Wrote \/w\/art\/cat\.png with Codex/);
  assert.match((await call({ prompt: 'a cat', out: 'x.png' }, { COORDINATOR_MACHINE_TURN: '' })).content[0].text, /^Error: Codex couldn't make the image \(exit 3\)/);
  assert.equal(posts, 0);
  assert.ok(!existsSync(podmanLog), 'no refusal ran Codex');
});
