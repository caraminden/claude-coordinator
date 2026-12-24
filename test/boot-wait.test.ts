// bootServer's wait for a server's port follows the load (#2948): a boot slowed by a busy box is waited for, a hung one still fails.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { bootServer, tempRoot } from './helpers.ts';

const tmp = tempRoot('boot-wait-');
after(() => tmp.teardown());
const real = os.loadavg;
const load = (perCore: number) => {
  os.loadavg = () => [perCore * os.cpus().length, 0, 0];
  syncBuiltinESMExports();
};
afterEach(() => {
  os.loadavg = real;
  syncBuiltinESMExports();
});

/** A stand-in server that says its port `ms` after it starts, and signs anyone in. */
function lateServer(name: string, ms: number) {
  const root = tmp.path(name);
  mkdirSync(root, { recursive: true });
  const script = join(root, 'late-server.mjs');
  writeFileSync(
    script,
    `import { createServer } from 'node:http';
const s = createServer((req, res) => (req.url === '/api/login' ? res.setHeader('set-cookie', 's=1') : (res.statusCode = 404), res.end('{}')));
setTimeout(() => s.listen(0, '127.0.0.1', () => console.log('listening on http://127.0.0.1:' + s.address().port)), ${ms});
`,
  );
  return { root, script };
}

test('a boot that takes longer than the limit because the box is busy is waited for', async () => {
  load(4);
  const server = await bootServer({ ...lateServer('busy', 3500), portMs: 3000 }); // up to 12 s at this load
  await server.stop();
});

test('a server that never says its port still fails on a busy box, and the error says how long it was given', async () => {
  load(4);
  await assert.rejects(bootServer({ ...lateServer('hung', 600_000), portMs: 250 }), /did not say which port it listens on within 1 s \(stretched 4\.0x for load \d+ on \d+ cores\)/);
});
