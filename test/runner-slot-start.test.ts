// runner-slot.sh start, run whole as a non-root user (#2439): PATH stubs stand in for what needs root (id -u, install -o,
// runuser, systemd-run, systemctl), and a fake Citadel names the repo and hands out the runner's config. systemd-run's stub
// runs the launcher in the foreground, so the start's wait for its log reads the real launcher's lines.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const tools = join(import.meta.dirname, '..', 'tools', 'ci-runner');
const VERSION = '2.330.0';

const STUBS: Record<string, string> = {
  // Root to the script; the scheme's user exists, with the uid the test picks.
  id: `case "$*" in
  -u) echo 0 ;;
  "-u ci-"*) echo "$FAKE_UID" ;;
  ci-*) exit 0 ;;
  *) exec /usr/bin/id "$@" ;;
esac`,
  // install -o/-g root needs root: the rest of it is real.
  install: `echo "$*" >> "$INSTALL_LOG"
args=()
while (($#)); do case $1 in -o | -g) shift 2 ;; *) args+=("$1"); shift ;; esac; done
exec /usr/bin/install "\${args[@]}"`,
  runuser: `while [[ $1 != -- ]]; do shift; done
shift
exec "$@"`,
  systemctl: `[[ $1 == is-active ]] && exit 3
exit 0`,
  'systemd-run': `while [[ $1 != /bin/bash ]]; do
  case $1 in --working-directory) wd=$2; shift ;; --setenv) export "\${2?}"; shift ;; esac
  shift
done
cd "$wd" && "$@"`,
  useradd: 'echo "useradd must not run: the user exists" >&2; exit 1',
};

/** A pool with runner v2.330.0 and a slot-1 for caraminden/cantrips made before (its links, a file of its last job), started with the scheme's user at `uid`. */
async function start(uid: number) {
  const dir = mkdtempSync(join(tmpdir(), 'runner-slot-'));
  const server = createServer((req, res) => {
    if (req.url === '/api/machines/runner-token') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ repo: 'caraminden/cantrips' }));
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('A'.repeat(120));
  });
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    for (const [name, body] of Object.entries(STUBS)) {
      writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const pool = join(dir, 'pool');
    const copy = join(pool, 'runner', VERSION);
    mkdirSync(join(copy, 'bin'), { recursive: true });
    writeFileSync(join(pool, 'runner', 'current'), `${VERSION}\n`);
    writeFileSync(join(copy, 'bin', 'Runner.Listener'), '');
    chmodSync(join(copy, 'bin', 'Runner.Listener'), 0o755);
    copyFileSync(join(import.meta.dirname, 'fixtures', 'slot-runner', 'run.sh'), join(copy, 'run.sh'));
    chmodSync(join(copy, 'run.sh'), 0o755);
    const slot = join(pool, 'cantrips', 'slot-1');
    mkdirSync(join(slot, '_work'), { recursive: true });
    copyFileSync(join(copy, 'run.sh'), join(slot, 'run.sh'));
    writeFileSync(join(slot, '_work', 'last-job.txt'), 'from the last job');
    writeFileSync(join(pool, 'cantrips', '.slot-1.version'), `${VERSION}\n`);
    mkdirSync(join(dir, 'standing'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, CITADEL_POOL: pool, CITADEL_RUNNER_ROOT: join(dir, 'standing'), CC_MACHINE_TOKEN: 'ccm_test', FAKE_UID: String(uid), INSTALL_LOG: join(dir, 'install.log') };
    const child = spawn('bash', [join(tools, 'runner-slot.sh'), 'start', '15', '1', 'f'.repeat(48), url], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    const installs = readFileSync(join(dir, 'install.log'), 'utf8');
    return { code, out, installs, slot, kept: existsSync(join(slot, '_work', 'last-job.txt')), runSh: existsSync(join(slot, 'run.sh')) };
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
}

test("runner-slot.sh start: a slot folder another uid owns (the scheme's user deleted and made again) is made afresh, so its launcher can write there", async () => {
  const r = await start(process.getuid!() + 1);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /made .*slot-1 afresh: uid \d+ owned it, not ci-cantrips-[0-9a-f]{6}/);
  assert.match(r.out, /started citadel-slot-cantrips-1\.service/);
  assert.equal(r.kept, false, "the old uid's files went with it");
  assert.equal(r.runSh, true, "the runner's links were made again in the new folder");
  assert.match(r.installs, new RegExp(`^-d -m 0700 -o (ci-cantrips-[0-9a-f]{6}) -g \\1 ${r.slot.replaceAll('.', '\\.')}$`, 'm'), "the new folder is the scheme's user's, 0700");
});

test("runner-slot.sh start: a slot folder its user owns stays warm, its last job's files and links kept", async () => {
  const r = await start(process.getuid!());
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /afresh/);
  assert.match(r.out, /started citadel-slot-cantrips-1\.service/);
  assert.equal(r.kept, true);
});
