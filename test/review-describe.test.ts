// The Reviews page's "describe a change" on the API key (#2489, Cara 2026-11-29: "Yes, them too"): once every plan is full the
// one-shot runs on the person's key, which reaches claude by name only on podman's command line, never comes back in the
// answer or an error, and whose cost counts against the key's cap.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';
import { accountUsageKey, API_ACCOUNT } from '../src/account-pick.ts';
import { ClaudeLink, type TurnPlace } from '../src/claude-link.ts';
import { Containers } from '../src/containers.ts';
import { Credentials } from '../src/credentials.ts';
import { Store } from '../src/db.ts';
import { runOneShot } from '../src/review-describe.ts';
import { reviewRoutes } from '../src/routes/reviews.ts';
import { jsonLines, tempRoot } from './helpers.ts';

const tmp = tempRoot('review-describe-');
after(() => tmp.teardown());
const root = tmp.dir;
const bin = join(root, 'bin');
mkdirSync(bin);
const log = join(root, 'claude.jsonl');
const podmanLog = join(root, 'podman.jsonl');
// No login of the test runner's may reach a turn, and a server login's account folders link from this one.
delete process.env.ANTHROPIC_API_KEY;
process.env.CLAUDE_CONFIG_DIR = join(root, 'host-claude');
mkdirSync(process.env.CLAUDE_CONFIG_DIR);

// claude -p: logs whether it got a key and where its folder is, and answers with the key in its text, as a leak would.
const fake = join(bin, 'claude');
writeFileSync(
  fake,
  `#!${process.execPath}
const fs = require('node:fs');
let prompt = '';
process.stdin.on('data', (d) => (prompt += d)).on('end', () => {
  const key = process.env.ANTHROPIC_API_KEY ?? null;
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ key, config: process.env.CLAUDE_CONFIG_DIR }) + '\\n');
  const fail = prompt.includes('fail please');
  console.log(JSON.stringify({ type: 'result', is_error: fail, result: fail ? 'API Error: refused ' + key : JSON.stringify({ note: 'Key: ' + key, edits: [] }), total_cost_usd: fail ? 0.05 : 0.25 }));
});
`,
);
chmodSync(fake, 0o755);
// podman exec -i -w <dir> -e K[=V]… <container> <cmd…>: a bare -e K takes K from podman's own environment, as podman does.
writeFileSync(
  join(bin, 'podman'),
  `#!${process.execPath}
const fs = require('node:fs'), { spawn } = require('node:child_process');
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(podmanLog)}, JSON.stringify(a) + '\\n');
let i = 4;
const env = { PATH: process.env.PATH };
while (a[i] === '-e') { const [k, ...v] = a[i + 1].split('='); env[k] = v.length ? v.join('=') : process.env[k]; i += 2; }
const child = spawn(a[i + 1], a.slice(i + 2), { env, stdio: 'inherit' });
child.on('exit', (code) => process.exit(code ?? 1));
`,
);
chmodSync(join(bin, 'podman'), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;
const claudeRuns = () => jsonLines(log) as { key: string | null; config: string }[];

const KEY = 'sk-ant-api03-' + 'd'.repeat(40) + 'DESC';
const keyPart = KEY.slice(13, 50);
const HIDDEN = '[secret ANTHROPIC_API_KEY hidden]';

test("a one-shot on a container's API key gets it by name only, and the key never comes back; its cost is reported, a failed answer's too (#2489)", async () => {
  const place: TurnPlace = { host: false, container: 'citadel-claude-t-9', configDir: join(root, 'cfg'), home: root, turnsDir: root, env: { CLAUDE_CONFIG_DIR: join(root, 'cfg'), ANTHROPIC_API_KEY: KEY }, ensure: async () => {}, account: API_ACCOUNT };
  const costs: number[] = [];
  const o = { claudeBin: fake, hostEnv: { PATH: process.env.PATH! }, cwd: root, onCost: (usd: number) => void costs.push(usd) };
  const r = await runOneShot(place, 'describe this', o);
  assert.equal(JSON.parse(r.text).note, `Key: ${HIDDEN}`);
  assert.equal(claudeRuns().at(-1)?.key, KEY, 'claude had the key');
  const argv = (jsonLines(podmanLog) as string[][]).at(-1)!;
  assert.equal(argv[argv.indexOf('ANTHROPIC_API_KEY') - 1], '-e', 'passed by name');
  assert.ok(!argv.some((a) => a.includes(keyPart)), 'never its value in argv, where ps shows it');
  const failed = await runOneShot(place, 'fail please', o).catch((e: Error) => e);
  assert.ok(failed instanceof Error);
  assert.ok(!failed.message.includes(keyPart) && failed.message.includes(HIDDEN), failed.message);
  assert.deepEqual(costs, [0.25, 0.05]);
});

// Unhandled, the broken pipe was an uncaught exception, and the next request on the server got a bare 400 (#2901).
test('a one-shot whose Claude exits before reading its prompt fails with the reason and breaks nothing else', async () => {
  const place: TurnPlace = { host: true };
  const more = 'x'.repeat(1 << 20); // more than a pipe holds, so the write is still going when it exits
  await assert.rejects(runOneShot(place, more, { claudeBin: '/bin/false', hostEnv: {}, cwd: root }), /Claude stopped with no answer \(exit 1\)/);
});

test('the Reviews page describes a change on a plan while one has room, then on the API key, whose meter its cost moves, until the cap (#2489)', async () => {
  const store = new Store(join(root, 'test.db'));
  const data = join(root, 'data');
  const link = new ClaudeLink(store, new Credentials(store, 'x'.repeat(40)), data, fake, new Containers(async () => ({ code: 0, stdout: '', stderr: '' })), 'citadel-claude-rd-');
  const user = store.createUser({ name: 'Hal', login: 'hal', server_login: true });
  link.setApiKey(user.id, KEY, 10);
  const project = store.createProject('Reviews', null);
  const route = reviewRoutes.find((r) => r.method === 'POST' && r.path === '/api/projects/:project/reviews/describe')!;
  const describe = async (text: string) => {
    const out = { status: 0, text: '' };
    const res = { destroyed: false, headersSent: false, setHeader: () => {}, writeHead: (s: number) => void (out.status = s), end: (b: Buffer | string) => void (out.text = String(b)) };
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ text }))]), { method: 'POST', headers: { 'content-type': 'application/json' } });
    const ctx = { req, res, app: { claude: link, store }, session: { uid: user.id }, project, url: new URL(`http://x/api/projects/${project.id}/reviews/describe`), params: { project: String(project.id) } };
    await route.handler(ctx as never);
    assert.equal(out.status, 200, out.text);
    assert.ok(!out.text.includes(keyPart), out.text);
    return claudeRuns().at(-1)!;
  };
  process.env.CLAUDE_BIN = fake;
  try {
    // Room on the plan: no key, and nothing counted.
    assert.equal((await describe('Make the reviewer stricter')).key, null);
    assert.equal(link.apiView(user.id)?.spent_usd, 0);
    // Every plan full: the key, in the API account's own folder, and its $0.25 on the meter.
    store.setSetting(accountUsageKey(null, 1), { weekly: { utilization: 0.99, resetsAt: Date.now() + 86_400_000 }, session: null, updatedAt: Date.now() });
    const onKey = await describe('Make the reviewer stricter');
    assert.equal(onKey.key, KEY);
    assert.ok(onKey.config.endsWith(join('claude-accounts', String(user.id), String(API_ACCOUNT))), onKey.config);
    assert.equal(link.apiView(user.id)?.spent_usd, 0.25);
    // At the cap it goes back to the full plan, and the key's spend stays put.
    link.keepApiSpend(user.id, 9.8, 'app', null);
    assert.equal((await describe('Make the reviewer stricter')).key, null);
    assert.equal(link.apiView(user.id)?.spent_usd.toFixed(2), '10.05');
  } finally {
    delete process.env.CLAUDE_BIN;
    store.db.close();
  }
});
