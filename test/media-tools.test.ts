// The generative media tools a minion is offered (#717 OpenRouter, #733 Codex): what they say first, and generate_image_codex's run.
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { tempRoot } from './helpers.ts';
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
const stdin = readFileSync(0, 'utf8');
writeFileSync(${JSON.stringify(fakeLog)}, JSON.stringify({ argv: process.argv.slice(2), stdin }));
const mode = process.env.FAKE_REVIEW;
${answers}`,
  );
  chmodSync(join(root, name), 0o755);
};
fakeReview(
  'citadel-codex-review',
  `if (mode === 'over') { process.stderr.write('Skipped to save your Codex plan: the 5-hour window is 85% used.\\nCodex usage: 5-hour 85%, weekly 30%\\n'); process.exit(4); }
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
