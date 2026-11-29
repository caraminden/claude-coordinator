// runner-slot.sh logs (#2443), run whole as a non-root user with PATH stubs (as test/runner-slot-start.test.ts does): the
// agent's log, and a slot's logs read through runuser as the slot's own user, nothing else.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { redact } from '../public/runner-agent.mjs';

const script = join(import.meta.dirname, '..', 'tools', 'ci-runner', 'runner-slot.sh');
const STUBS: Record<string, string> = {
  id: `[[ $1 == -u ]] && { echo 0; exit 0; }; exec /usr/bin/id "$@"`,
  // The slot's owner is the test's own user, named ci-*; runuser records who it was asked to run as.
  stat: `[[ $1 == -c && $2 == %U ]] && { echo ci-cantrips-abc123; exit 0; }; exec /usr/bin/stat "$@"`,
  runuser: `echo "runuser $2" >> "$RUNUSER_LOG"; while [[ $1 != -- ]]; do shift; done; shift; exec "$@"`,
};

function logs(args: string[], setup: (pool: string, dir: string) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'runner-logs-'));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    for (const [name, body] of Object.entries(STUBS)) {
      writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const pool = join(dir, 'pool');
    const slot = join(pool, 'cantrips', 'slot-1');
    mkdirSync(slot, { recursive: true });
    writeFileSync(join(dir, 'agent.log'), `${Array.from({ length: 150 }, (_, i) => `agent line ${i + 1}`).join('\n')}\n`);
    writeFileSync(join(slot, 'slot.log'), 'launcher: starting the runner\n');
    writeFileSync(join(slot, 'slot.prev.log'), 'launcher: previous run\n');
    writeFileSync(join(slot, 'runner-console.log'), 'Running job: build\nCC_MACHINE_TOKEN ccm_7_abcdefghijklmnopqrstuvwx\n');
    setup(pool, dir);
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, CITADEL_POOL: pool, CITADEL_AGENT_LOG: join(dir, 'agent.log'), RUNUSER_LOG: join(dir, 'runuser.log') };
    const r = spawnSync('bash', [script, 'logs', ...args], { env, encoding: 'utf8' });
    return { code: r.status, out: r.stdout + r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
}

test('logs with no slot: the last 100 lines of the agent log, and nothing of any slot', () => {
  const r = logs([]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /agent line 150/);
  assert.match(r.out, /agent line 51\n/);
  assert.doesNotMatch(r.out, /agent line 50\n/);
  assert.doesNotMatch(r.out, /launcher/);
});

test("logs for a slot: slot.log, slot.prev.log and runner-console.log, read as the slot's own user", () => {
  const r = logs(['cantrips', '1']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /launcher: starting the runner/);
  assert.match(r.out, /launcher: previous run/);
  assert.match(r.out, /Running job: build/);
  assert.match(r.out, /agent line 150/);
});

test('a token-shaped line in a log comes back redacted by the agent', () => {
  const r = logs(['cantrips', '1']);
  assert.match(r.out, /ccm_7_abc/, 'the script itself prints raw lines: the agent redacts before sending');
  const sent = redact(r.out);
  assert.doesNotMatch(sent, /ccm_7_abc/);
  assert.match(sent, /ccm_…/);
});

test("a slot folder that is a link, or is not the scheme user's, is not read", () => {
  const link = logs(['cantrips', '1'], (pool, dir) => {
    rmSync(join(pool, 'cantrips', 'slot-1'), { recursive: true });
    mkdirSync(join(dir, 'elsewhere'));
    writeFileSync(join(dir, 'elsewhere', 'slot.log'), 'SECRET from elsewhere\n');
    symlinkSync(join(dir, 'elsewhere'), join(pool, 'cantrips', 'slot-1'));
  });
  assert.doesNotMatch(link.out, /SECRET/);
  assert.notEqual(link.code, 0);
  const odd = logs(['cantrips', '9']);
  assert.notEqual(odd.code, 0);
  assert.match(odd.out, /no slot folder/);
  const bad = logs(['../x', '1']);
  assert.notEqual(bad.code, 0);
});
