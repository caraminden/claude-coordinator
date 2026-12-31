// The worker installer's step 1 (tools/worker/install-worker.ps1) as it runs, in pwsh with wsl.exe stood in for: what it
// says when WSL can't make the distro (#3175).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'worker-distro-'));
// timing-ok: own temp dir
after(() => rmSync(dir, { recursive: true, force: true }));
const skip = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0 ? false : 'no pwsh on PATH';

const script = readFileSync(join(import.meta.dirname, '..', 'tools', 'worker', 'install-worker.ps1'), 'utf8').replace(/\r/g, '');
const helpers = script.slice(script.indexOf('function Stop-With'), script.indexOf('$token = '));
const step1 = script.slice(script.indexOf('# 1. WSL and the distro'), script.indexOf('# 2. The clock'));

/** Step 1 on a PC whose wsl.exe prints `lines` (UTF-16, as PowerShell reads it) and fails to make the distro. */
function run(lines: string[]) {
  const wsl = join(dir, 'wsl');
  const said = join(dir, 'said');
  writeFileSync(said, lines.map((l) => `${l}\r\n`).join(''), 'utf16le');
  writeFileSync(wsl, `#!/bin/sh\ncase "$1" in --version) echo 'WSL version: 3.0.5.0';; --install) cat '${said}'; exit 1;; esac\n`, { mode: 0o755 });
  const file = join(dir, 'step1.ps1');
  writeFileSync(file, ["$ErrorActionPreference = 'Stop'", 'Set-StrictMode -Version 3', `$distro = 'citadel-workers'; $wsl = '${wsl}'`, helpers, step1, "Write-Host 'WENT ON'"].join('\n'));
  const r = spawnSync('pwsh', ['-NoProfile', '-File', file], { encoding: 'utf8', timeout: 50_000 });
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 1, out);
  assert.doesNotMatch(out, /WENT ON/);
  return /install-worker: (.*)/.exec(out)?.[1] ?? out;
}

test("virtualization off: the reason holds WSL's code and words, the administrator command and the firmware, and no update", { skip }, () => {
  const why = run([
    'Downloading: Ubuntu 24.04 LTS',
    '[=====   50.0%   ]',
    'WSL2 is unable to start since virtualization is not enabled on this machine.',
    'Please ensure the "Virtual Machine Platform" optional component is enabled.',
    'Error code: Wsl/InstallDistro/Service/RegisterDistro/CreateVm/HCS/HCS_E_HYPERV_NOT_INSTALLED',
  ]);
  assert.match(why, /WSL said: Wsl\/InstallDistro\/\S+HCS_E_HYPERV_NOT_INSTALLED: .*WSL2 is unable to start since virtualization is not enabled/);
  assert.match(why, /wsl --install --no-distribution.*restart.*firmware \(BIOS\)/);
  assert.doesNotMatch(why, /--update|\0|50\.0%/);
});

test("another failure is WSL's own words, capped, with no guess at an old WSL", { skip }, () => {
  const why = run(['x'.repeat(2000), 'The server name or address could not be resolved', 'Error code: Wsl/InstallDistro/WININET_E_NAME_NOT_RESOLVED']);
  assert.match(why, /WSL said: Wsl\/InstallDistro\/WININET_E_NAME_NOT_RESOLVED: /);
  assert.match(why, /could not be resolved$/);
  assert.doesNotMatch(why, /--update|--no-distribution/);
  assert.ok(why.length < 400, `${why.length} characters`);
});

test('a WSL that refuses --name is told to update; one that says nothing still gets a reason', { skip }, () => {
  assert.match(run(['Invalid command line option: --name', "Please use 'wsl.exe --help' to get a list of supported arguments."]), /wsl --update.*WSL said: Invalid command line option: --name/);
  const quiet = run([]);
  assert.match(quiet, /did not install/);
  assert.doesNotMatch(quiet, /--update/);
});
