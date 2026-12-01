// A scheme's own .env lines on its one-job runners (#2360): the machine keeps them in <pool>/<repo>.env, runner-slot.ps1
// makes that file once from the scheme's standing runners' .env, and each launcher (launch-slot.ps1, launch-slot.sh) adds
// it to the slot's own .env. launch-slot.sh runs whole here against a fake Citadel; the PowerShell halves run their own
// functions in pwsh (the rest of them needs Windows). runner-slot.sh's seed needs root (runuser, a scheme's user): not run.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const tools = join(import.meta.dirname, '..', 'tools', 'ci-runner');
const noPwsh = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).error ? 'no pwsh on PATH' : false;
const CONFIG = 'A'.repeat(120);

/** Runs `body` in pwsh after `script`'s own functions; its last line of output, as JSON. */
function pwsh(script: string, body: string, dir: string) {
  const file = join(dir, 'run.ps1');
  writeFileSync(
    file,
    `$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
$t = $null; $e = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile('${join(tools, script)}', [ref]$t, [ref]$e)
foreach ($f in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)) { . ([scriptblock]::Create($f.Extent.Text)) }
${body}`,
  );
  const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return { out: r.stdout, last: JSON.parse(r.stdout.trim().split('\n').at(-1)!) };
}

/** launch-slot.sh in <pool>/gamedevtest/slot-1, against a fake Citadel that hands out CONFIG, with a run.sh that only says what it got. */
async function launchSh(schemeEnv: string | null, upload?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'slot-env-'));
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(CONFIG);
  });
  try {
    const slot = join(dir, 'pool', 'gamedevtest', 'slot-1');
    mkdirSync(slot, { recursive: true });
    copyFileSync(join(import.meta.dirname, 'fixtures', 'slot-runner', 'run.sh'), join(slot, 'run.sh'));
    chmodSync(join(slot, 'run.sh'), 0o755);
    if (schemeEnv !== null) writeFileSync(join(dir, 'pool', 'gamedevtest.env'), schemeEnv);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const code = await new Promise<number | null>((resolve) => spawn('bash', [join(tools, 'launch-slot.sh'), slot, 'f'.repeat(48), url, ...(upload === undefined ? [] : [upload])], { stdio: 'ignore' }).on('close', resolve));
    const read = (f: string) => readFileSync(join(slot, f), 'utf8');
    return { code, env: read('.env'), log: read('slot.log'), console: read('runner-console.log'), slot };
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
}

test("launch-slot.sh: the scheme's file adds its lines to the slot's .env, a name it repeats replaces the slot's own, and comments and CRLFs don't get through", async () => {
  const r = await launchSh("# Delve's, by hand\r\nGODOT=/opt/godot/Godot_v4.7.2-stable_mono_linux.x86_64\r\nDOTNET_NOLOGO=0\r\n\r\nnot a line\r\n  SPACED=a=b c");
  assert.equal(r.code, 0, r.log);
  assert.equal(r.console.trim(), `config ${CONFIG.length}`, 'the runner still got its config');
  assert.deepEqual(r.env.trimEnd().split('\n'), ['DOTNET_CLI_TELEMETRY_OPTOUT=1', 'DOTNET_NOLOGO=0', `HOME=${r.slot}/home`, 'SCCACHE_CACHE_SIZE=4G', 'GODOT=/opt/godot/Godot_v4.7.2-stable_mono_linux.x86_64', 'SPACED=a=b c']);
  assert.match(r.log, /the slot's \.env takes .*gamedevtest\.env's lines/);
});

test("launch-slot.sh: with no scheme file the slot's .env is its own four lines (sccache's 4 GB cap since friends' PCs F3)", async () => {
  const r = await launchSh(null);
  assert.equal(r.code, 0, r.log);
  assert.deepEqual(r.env.trimEnd().split('\n'), ['DOTNET_CLI_TELEMETRY_OPTOUT=1', 'DOTNET_NOLOGO=1', `HOME=${r.slot}/home`, 'SCCACHE_CACHE_SIZE=4G']);
  assert.doesNotMatch(r.log, /scheme|takes/);
});

test("launch-slot.sh: its owner's upload cap goes into the slot's .env for ci-upload.sh, and one that isn't a whole number is left out (runner-slot.sh refuses it first) (F4)", async () => {
  const r = await launchSh(null, '20');
  assert.equal(r.code, 0, r.log);
  assert.deepEqual(r.env.trimEnd().split('\n'), ['DOTNET_CLI_TELEMETRY_OPTOUT=1', 'DOTNET_NOLOGO=1', `HOME=${r.slot}/home`, 'SCCACHE_CACHE_SIZE=4G', 'CITADEL_UPLOAD_MBPS=20']);
  const bad = await launchSh(null, '20; rm -rf ~');
  assert.equal(bad.code, 0, bad.log);
  assert.doesNotMatch(bad.env, /CITADEL_UPLOAD_MBPS/);
});

test("launch-slot.ps1's Merge-SlotEnv: the scheme's lines after the slot's own, a name it repeats (as Windows reads names) replacing the slot's", { skip: noPwsh }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'slot-env-'));
  try {
    const file = join(dir, 'gamedevtest.env');
    writeFileSync(file, "# Delve's\r\nGODOT=C:\\Godot\\Godot_v4.7.2-stable_mono_win64_console.exe\r\nPath=C:\\Program Files\\Git\\bin;C:\\Godot\r\nbad line\r\n");
    const { last } = pwsh(
      'launch-slot.ps1',
      `$a = @(Merge-SlotEnv @('DOTNET_NOLOGO=1', 'PATH=C:\\git;C:\\Windows', 'CARGO_HOME=C:\\s\\cargo') '${file}')
$b = @(Merge-SlotEnv @('DOTNET_NOLOGO=1') '${join(dir, 'none.env')}')
@{ a = $a; b = $b } | ConvertTo-Json -Compress`,
      dir,
    );
    assert.deepEqual(last.a, ['DOTNET_NOLOGO=1', 'Path=C:\\Program Files\\Git\\bin;C:\\Godot', 'CARGO_HOME=C:\\s\\cargo', 'GODOT=C:\\Godot\\Godot_v4.7.2-stable_mono_win64_console.exe']);
    assert.deepEqual(last.b, ['DOTNET_NOLOGO=1']);
  } finally {
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test("launch-slot.ps1's Merge-SlotEnv: the agent's @tools.env comes before the scheme's file, whose own line wins (#2576)", { skip: noPwsh }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'slot-env-'));
  try {
    const tools = join(dir, '@tools.env');
    writeFileSync(tools, "# Citadel's\r\nGODOT=C:\\Godot\\Citadel.exe\r\nDOTNET_ROOT=C:\\Program Files\\dotnet\r\n");
    const scheme = join(dir, 'gamedevtest.env');
    writeFileSync(scheme, 'GODOT=D:\\Engines\\godot.exe\r\n');
    const { last } = pwsh(
      'launch-slot.ps1',
      `$a = @(Merge-SlotEnv @('DOTNET_NOLOGO=1') @('${tools}', '${scheme}'))
$b = @(Merge-SlotEnv @('DOTNET_NOLOGO=1') @('${tools}', '${join(dir, 'none.env')}'))
@{ a = $a; b = $b } | ConvertTo-Json -Compress`,
      dir,
    );
    assert.deepEqual(last.a, ['DOTNET_NOLOGO=1', 'GODOT=D:\\Engines\\godot.exe', 'DOTNET_ROOT=C:\\Program Files\\dotnet']);
    assert.deepEqual(last.b, ['DOTNET_NOLOGO=1', 'GODOT=C:\\Godot\\Citadel.exe', 'DOTNET_ROOT=C:\\Program Files\\dotnet'], 'no scheme file: the agent’s lines stand');
  } finally {
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test("launch-slot.ps1's Merge-SlotEnv: the slot's own sccache port replaces the one a scheme file seeded from a standing runner, so slots never share a server (#2305)", { skip: noPwsh }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'slot-env-'));
  try {
    const file = join(dir, 'peek-auras.env');
    writeFileSync(file, '# seeded before #2305\r\nRUSTC_WRAPPER=C:\\actions-runner-peek-auras-shared\\sccache.exe\r\nSCCACHE_SERVER_PORT=4227\r\n');
    const { last } = pwsh(
      'launch-slot.ps1',
      `$a = @(Merge-SlotEnv @('DOTNET_NOLOGO=1') '${file}' @('SCCACHE_SERVER_PORT=20049'))
$b = @(Merge-SlotEnv @('DOTNET_NOLOGO=1') '${file}')
@{ a = $a; b = $b } | ConvertTo-Json -Compress`,
      dir,
    );
    assert.deepEqual(last.a, ['DOTNET_NOLOGO=1', 'RUSTC_WRAPPER=C:\\actions-runner-peek-auras-shared\\sccache.exe', 'SCCACHE_SERVER_PORT=20049']);
    assert.deepEqual(last.b, ['DOTNET_NOLOGO=1', 'RUSTC_WRAPPER=C:\\actions-runner-peek-auras-shared\\sccache.exe', 'SCCACHE_SERVER_PORT=4227'], 'no port given: the file stands');
  } finally {
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test("runner-slot.ps1's Get-SlotPort: every scheme and slot on a machine gets its own port, above the standing runners' and under Windows' ephemeral range (#2305)", { skip: noPwsh }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'slot-env-'));
  try {
    const { last } = pwsh('runner-slot.ps1', `@(foreach ($s in 1..60) { foreach ($n in 1..16) { Get-SlotPort $s $n } }) | ConvertTo-Json -Compress`, dir);
    const ports = last as number[];
    assert.equal(ports.length, 960);
    assert.equal(new Set(ports).size, 960, 'no two scheme-and-slot pairs share a port');
    assert.ok(
      ports.every((p) => p >= 20000 && p < 49152),
      'outside 4226 on and under 49152',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test("runner-slot.ps1's Start hands the launcher its slot's port: Start's own task-arguments line carries -SccachePort (#2305)", { skip: noPwsh }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'slot-env-'));
  try {
    // Start's own $taskArgs line, evaluated with one start's values (the rest of Start needs Windows' task scheduler).
    const body = [
      "$a = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$taskArgs' }, $true))",
      "$launcher = 'C:\\pool\\launch-slot.ps1'; $dir = 'C:\\pool\\peek-auras\\slot-2'; $Once = 'abc'; $CitadelUrl = 'http://perigee:8574'; $Scheme = '3'; $Slot = 2; $UploadMbps = 20",
      '$line = & ([scriptblock]::Create($a[0].Right.Extent.Text))',
      '@{ n = $a.Count; line = $line } | ConvertTo-Json -Compress',
    ].join('\n');
    const { last } = pwsh('runner-slot.ps1', body, dir);
    assert.equal(last.n, 1, 'one $taskArgs line in Start');
    assert.ok(last.line.endsWith('-Slot "C:\\pool\\peek-auras\\slot-2" -Once abc -CitadelUrl http://perigee:8574 -SccachePort 20049 -UploadMbps 20'), last.line);
  } finally {
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test("runner-slot.ps1 makes the scheme's file once, from its own standing runners' .env less every runner's lines, and never writes over it", { skip: noPwsh }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'slot-env-'));
  try {
    const root = join(dir, 'c');
    const pool = join(dir, 'pool');
    mkdirSync(pool);
    /** A standing runner's folder: its .runner (GitHub's, with a BOM) and .env. */
    const standing = (name: string, repo: string | null, env: string) => {
      mkdirSync(join(root, name), { recursive: true });
      if (repo) writeFileSync(join(root, name, '.runner'), `\uFEFF${JSON.stringify({ agentId: 1, gitHubUrl: `https://github.com/caraminden/${repo}`, workFolder: '_work' })}`);
      writeFileSync(join(root, name, '.env'), env);
    };
    const own = 'DOTNET_CLI_TELEMETRY_OPTOUT=1\r\nPOWERSHELL_TELEMETRY_OPTOUT=1\r\nDOTNET_NOLOGO=1\r\nPATH=C:\\Program Files\\Git\\bin;C:\\Windows\r\nMISE_DATA_DIR=C:\\r\\tools\\mise\r\nMISE_CACHE_DIR=x\r\nMISE_STATE_DIR=x\r\nRUSTUP_HOME=x\r\nCARGO_HOME=x\r\n';
    standing('actions-runner-gamedevtest', 'gamedevtest', `${own}GODOT=C:\\actions-runner-gamedevtest\\godot\\Godot_console.exe\r\n`);
    // A standing runner's own sccache port is its alone (#2305): never seeded, each slot gets its own.
    standing('actions-runner-gamedevtest-2', 'gamedevtest', `${own}GODOT=C:\\elsewhere.exe\r\nDELVE_PERF=1\r\nSCCACHE_SERVER_PORT=4227\r\n`);
    // Another repo whose name starts the same, and a folder with no registration: neither is gamedevtest's.
    standing('actions-runner-gamedevtest-tools', 'gamedevtest-tools', `${own}TOOLS_ONLY=1\r\n`);
    standing('actions-runner-gamedevtest-3', null, `${own}UNREGISTERED=1\r\n`);
    standing('actions-runner-peek-auras', 'peek-auras', `${own}PEEK=1\r\n`);
    const file = join(pool, 'gamedevtest.env');
    const { out } = pwsh(
      'runner-slot.ps1',
      `$Pool = '${pool}'; $StandingRoot = '${root}'
Initialize-SchemeEnv 'gamedevtest'
Initialize-SchemeEnv 'mandate'
'{}'`,
      dir,
    );
    const lines = readFileSync(file, 'utf8').trimEnd().split(/\r?\n/);
    assert.match(lines[0], /^# gamedevtest's own lines/);
    assert.deepEqual(lines.slice(1), ['GODOT=C:\\actions-runner-gamedevtest\\godot\\Godot_console.exe', 'DELVE_PERF=1']);
    assert.match(out, /made .*gamedevtest\.env from gamedevtest's standing runners' \.env: GODOT, DELVE_PERF/);
    assert.doesNotMatch(out, /Godot_console/, 'names only, never a value');
    assert.equal(existsSync(join(pool, 'mandate.env')), false, 'no standing runner sets anything of its own: no file');
    // Edited by hand after: a second start leaves it be.
    writeFileSync(file, 'GODOT=D:\\mine.exe\r\n');
    pwsh('runner-slot.ps1', `$Pool = '${pool}'; $StandingRoot = '${root}'\nInitialize-SchemeEnv 'gamedevtest'\n'{}'`, dir);
    assert.equal(readFileSync(file, 'utf8'), 'GODOT=D:\\mine.exe\r\n');
  } finally {
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});
