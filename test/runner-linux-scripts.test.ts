// The Linux runner agent's installer (#510, #1933, tools/ci-runner/install-runner-agent.sh) runs as root inside WSL or on
// a Linux PC, where nothing can be tried before it lands. Here it runs for real against a fake root and stubbed
// root-only commands in a temporary folder. The standing runners' add-runner.sh and remove-runner.sh, which this file
// also ran, are retired (runner pool P7, #2426); the one-job runners' scripts have their own tests.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { tempRoot } from './helpers.ts';

const scripts = join(import.meta.dirname, '..', 'tools', 'ci-runner');
const TOKEN = `ccm_7_${'x'.repeat(43)}`;
const scratch = tempRoot('linux-runner-');
const tmp = scratch.dir;
// No Citadel to reach: curl is stubbed, and nothing else the installer runs asks the server.
const base = 'http://127.0.0.1:9';
let log: string;

function stub(dir: string, name: string, body: string) {
  writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
}

before(() => {
  log = join(tmp, 'log');
  const bin = join(tmp, 'bin');
  mkdirSync(bin);
  stub(bin, 'id', '[ "$1" = -u ] && echo 0');
  stub(bin, 'systemctl', 'echo "systemctl $*" >> "$LOG"; [ "$1" = is-active ] && echo active; true');
  // Every file the installer downloads comes back as this one.
  stub(bin, 'curl', 'while [ $# -gt 0 ]; do [ "$1" = -o ] && cp "$FAKE_FILE" "$2"; shift; done');
  writeFileSync(join(tmp, 'download'), 'downloaded\n');
  process.env.PATH_FOR_SCRIPTS = `${bin}:${process.env.PATH}`;
});
after(() => scratch.teardown());

function run(script: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = scratch.spawn('bash', [join(scripts, script), ...args], {
      env: { PATH: process.env.PATH_FOR_SCRIPTS!, HOME: tmp, CC_MACHINE_TOKEN: TOKEN, FAKE_FILE: join(tmp, 'download'), LOG: log, ...env },
    });
    let out = '';
    child.stdout!.on('data', (c) => {
      out += c;
    });
    child.stderr!.on('data', (c) => {
      out += c;
    });
    child.on('close', (code) => resolve({ code: code ?? -1, out }));
  });
}

/** The installer (#1933) against a fake root: what it wrote, and what it said. `kernel` is the running kernel's name. */
function install(kernel: string, opts: { wslDir?: boolean; systemd?: boolean } = {}) {
  const fake = join(tmp, `root-${kernel}-${!!opts.wslDir}-${opts.systemd ?? true}`);
  for (const d of ['proc/sys/kernel', 'etc/systemd/system', 'var/log', 'home/pal', ...(opts.systemd === false ? [] : ['run/systemd/system']), ...(opts.wslDir ? ['run/WSL'] : [])]) mkdirSync(join(fake, d), { recursive: true });
  writeFileSync(join(fake, 'proc/sys/kernel/osrelease'), `${kernel}\n`);
  chmodSync(join(fake, 'home/pal'), 0o755);
  const bin = join(fake, 'bin');
  mkdirSync(bin, { recursive: true });
  stub(bin, 'install', 'mkdir -p "${!#}"');
  // The agent's log says it connected once its service is started.
  stub(bin, 'systemctl', `echo "systemctl $*" >> "$LOG"; [ "$1" = enable ] && echo 'Connected to citadel as "x"' >> ${join(fake, 'var/log/citadel-runner-agent.log')}; true`);
  stub(bin, 'apt-get', 'echo "apt-get $*" >> "$LOG"');
  stub(bin, 'ldconfig', 'echo libicuuc.so.72');
  return { fake, run: () => run('install-runner-agent.sh', [base], { CITADEL_TEST_ROOT: fake, PATH: `${bin}:${process.env.PATH_FOR_SCRIPTS}` }) };
}

test('on plain Linux the install touches no WSL setting, caps nothing, drops the retired yield drop-ins, and says what is left to do (#1933, #2426)', async () => {
  const { fake, run: go } = install('6.1.0-52-amd64');
  // An install from before the one-job runners left its yield drop-ins; the slice's quota is the agent's to lift.
  for (const d of ['citadel-runner-.service.d', 'citadel-runner-agent.service.d']) {
    mkdirSync(join(fake, 'etc/systemd/system', d), { recursive: true });
    writeFileSync(join(fake, 'etc/systemd/system', d, 'yield.conf'), '[Service]\nNice=10\n');
  }
  const r = await go();
  assert.equal(r.code, 0, r.out);
  assert.equal(existsSync(join(fake, 'etc/wsl.conf')), false, 'no WSL file');
  assert.doesNotMatch(r.out, /wsl|WSL|PowerShell/, 'no Windows step');
  assert.equal(existsSync(join(fake, 'etc/systemd/system/citadel-runners.slice')), false, "no capped slice: the owner's limit decides starts");
  for (const d of ['citadel-runner-.service.d', 'citadel-runner-agent.service.d']) assert.equal(existsSync(join(fake, 'etc/systemd/system', d)), false, d);
  assert.match(readFileSync(join(fake, 'etc/systemd/system/citadel-runner-agent.service'), 'utf8'), /runner-agent\.mjs/);
  assert.match(r.out, /open its line and pick the schemes/);
  // A CI job's user reads what anyone may: the owner hears which home is open.
  assert.match(r.out, /home\/pal can be read by every user here/);
});

test('in WSL the install still walls the distro off, caps nothing in it, and changes nothing once walled (#1933, #2426)', async () => {
  for (const [kernel, wslDir] of [
    ['6.6.87.2-microsoft-standard-WSL2', false],
    ['6.6.0-custom', true],
  ] as const) {
    const { fake, run: go } = install(kernel, { wslDir });
    const first = await go();
    assert.equal(first.code, 0, first.out);
    assert.match(first.out, /Restart the distro/);
    const conf = readFileSync(join(fake, 'etc/wsl.conf'), 'utf8');
    assert.match(conf, /^\[interop\]\nenabled=false$/m);
    assert.equal(existsSync(join(fake, 'etc/systemd/system/citadel-runner-agent.service')), false, 'it stops there');
    const second = await go();
    assert.equal(second.code, 0, second.out);
    assert.equal(existsSync(join(fake, 'etc/systemd/system/citadel-runners.slice')), false, '.wslconfig sizes that VM');
    assert.equal(existsSync(join(fake, 'etc/systemd/system/citadel-runner-.service.d')), false, 'no yield drop-in');
    assert.match(second.out, /keep-wsl-up\.ps1/);
  }
});

test('a PC that is not x64 is refused before anything is written', async () => {
  const { fake, run: go } = install('6.1.0-52-arm64');
  stub(join(fake, 'bin'), 'uname', 'echo aarch64');
  const r = await go();
  assert.equal(r.code, 1);
  assert.match(r.out, /This PC is aarch64/);
  assert.equal(existsSync(join(fake, 'opt')), false);
});

test('plain Linux without systemd is refused before anything is written', async () => {
  const { fake, run: go } = install('6.1.0-52-amd64', { systemd: false });
  const r = await go();
  assert.equal(r.code, 1);
  assert.match(r.out, /systemd is not running here/);
  assert.equal(existsSync(join(fake, 'opt')), false);
});
