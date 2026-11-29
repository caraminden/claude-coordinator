// The ship script's runner counts for a scheme on Citadel's runner pool (#2305, Plot 11 P6): it has no runner on GitHub
// with its labels, so pool_room (tools/land/common.sh) asks Citadel's /api/ci/pool/room first, and only a pooled answer
// stands in for GitHub's count.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const tools = join(import.meta.dirname, '..', 'tools');

async function withCitadel(answer: (url: URL) => [number, string], body: (url: string, asked: URL[]) => Promise<void>) {
  const asked: URL[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    asked.push(url);
    const [status, text] = answer(url);
    res.writeHead(status, { 'content-type': 'application/json' }).end(text);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    await body(`http://127.0.0.1:${(server.address() as { port: number }).port}`, asked);
  } finally {
    await new Promise((ok) => server.close(ok));
  }
}

const sh = (script: string, url: string, dir: string) =>
  promisify(execFile)('bash', ['-c', `set -e\ntools=${JSON.stringify(tools)} state=${JSON.stringify(dir)}\n. "$tools/land/common.sh"\n. "$tools/land/ci.sh"\n${script}`], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: dir, DEPLOY_URL: url },
  });

test('pool_room: a pooled answer is "<able> <free>" for the repo and label asked; not pooled, an error or no Citadel fails, so GitHub counts (#2305)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'land-pool-room-'));
  try {
    const answers: [number, string][] = [
      [200, '{"pooled":true,"able":2,"free":1}'],
      [200, '{"pooled":false}'],
      [404, '{"error":"Not found"}'],
      [200, '{"ok":true}'],
    ];
    let i = 0;
    await withCitadel(
      () => answers[i++],
      async (url, asked) => {
        const out = await sh('for k in 1 2 3 4; do pool_room caraminden/claude-coordinator citadel-ci-linux-side && echo ok || echo no; done', url, dir);
        assert.deepEqual(out.stdout.trim().split('\n'), ['2 1', 'ok', 'no', 'no', 'no']);
        assert.equal(asked[0].pathname, '/api/ci/pool/room');
        assert.equal(asked[0].searchParams.get('repo'), 'caraminden/claude-coordinator');
        assert.equal(asked[0].searchParams.get('label'), 'citadel-ci-linux-side');
      },
    );
    const none = await sh('pool_room o/r citadel-ci-linux && echo ok || echo no', 'http://127.0.0.1:1', dir);
    assert.equal(none.stdout.trim(), 'no', 'no Citadel listening');
  } finally {
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test("ci_online: a pooled scheme's able machines are its runners online and registered, and GitHub isn't asked; otherwise GitHub's count (#2305)", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'land-pool-room-'));
  try {
    let pooled = true;
    await withCitadel(
      () => [200, pooled ? '{"pooled":true,"able":3,"free":0}' : '{"pooled":false}'],
      async (url) => {
        const calls = join(dir, 'calls');
        const fake = `hub() { echo "$*" >>${JSON.stringify(calls)}; echo '1 4'; }\nci_slug=o/r CI_LABEL=citadel-ci-linux\nci_online`;
        assert.equal((await sh(fake, url, dir)).stdout.trim(), '3 3');
        assert.equal(existsSync(calls), false, 'no GitHub call on the pool');
        pooled = false;
        assert.equal((await sh(fake, url, dir)).stdout.trim(), '1 4');
        assert.match(readFileSync(calls, 'utf8'), /^gh api repos\/o\/r\/actions\/runners\?per_page=100 --jq /);
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});
