// A test box Citadel makes gets its share of the PC's GPU by itself (#2581; Cara, 2026-12-01: "fix our machine setup so it
// gets everything it needs automatically, without shell commands"). box-host.ps1, the PC's SYSTEM task, runs gpu-host.ps1
// unattended once the box is up, and again when the PC's GPU driver changes; gpu-host.ps1 refuses a GPU with no free
// partition, and takes the partition off again when Hyper-V won't start the box with it. Hyper-V and Windows are stood in
// for by PowerShell functions, so these run on Linux's pwsh.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { KIT_FILES } from '../src/routes/test-box.ts';

const root = join(import.meta.dirname, '..');
const kitSrc = join(root, 'tools', 'win-test-box');
const dir = mkdtempSync(join(tmpdir(), 'box-gpu-'));
// timing-ok: own temp dir
after(() => rmSync(dir, { recursive: true, force: true }));
const noPwsh = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0 ? false : 'no pwsh on PATH';

function pwsh(script: string) {
  const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const GPU = '\\\\?\\PCI#VEN_10DE&DEV_2C02#4&1#{064092b3-625e-43bf-9eb5-dc845897dd59}';
/** Hyper-V's VMs as Get-VM and Get-VMGpuPartitionAdapter give them: each VM's adapters' InstancePath ('' for one added with none). */
function hyperV(vms: Record<string, string[]>) {
  return [
    `$vms = '${JSON.stringify(vms)}' | ConvertFrom-Json -AsHashtable`,
    'function Get-VM { param($Name) if ($Name) { [pscustomobject]@{ Name = $Name; State = "Off" } } else { $vms.Keys | ForEach-Object { [pscustomobject]@{ Name = $_ } } } }',
    'function Get-VMGpuPartitionAdapter { param($VMName) $vms[$VMName] | ForEach-Object { [pscustomobject]@{ InstancePath = $_ } } }',
  ].join('\n');
}
const loadGpuHost = `. '${join(kitSrc, 'gpu-host.ps1')}' -Name box`;
const part = `$part = [pscustomobject]@{ Name = '${GPU}'; PartitionCount = 3 }`;

test('gpu-host: a GPU whose partitions other VMs hold has no room, and only those of this GPU count', { skip: noPwsh }, () => {
  const room = (vms: Record<string, string[]>) => pwsh(`${hyperV(vms)}\n${loadGpuHost}\n${part}\n"[$(Get-NoRoom $part 'box')]"`).out.trim();
  assert.equal(room({ a: [GPU], b: [GPU], c: [GPU], box: [] }), "[the GPU's 3 partitions are all taken (by a, b, c)]");
  assert.equal(room({ a: [GPU], b: [''], c: [GPU], box: [] }), "[the GPU's 3 partitions are all taken (by a, b, c)]", 'an adapter added with no InstancePath takes this GPU');
  assert.equal(room({ a: [GPU], b: [GPU], box: [] }), '[]', 'two of three taken: room for the box');
  assert.equal(room({ a: [GPU], b: [GPU], c: ['\\\\?\\PCI#VEN_8086&DEV_A780#3&1#{x}'], box: [] }), '[]', "another GPU's partition leaves this one's free");
  assert.equal(room({ a: [GPU], b: [GPU], box: [GPU] }), '[]', "the box's own partition isn't counted against it");
  assert.equal(pwsh(`${hyperV({ a: [GPU] })}\n${loadGpuHost}\n"[$(Get-NoRoom ([pscustomobject]@{ Name = 'x'; PartitionCount = 0 }) 'box')]"`).out.trim(), '[]', 'a GPU that names no count is not refused');
});

/** gpu-host's partition step with Hyper-V's commands logging what they were asked; Start-VM fails its first call when `startFails`. */
function partition(have: boolean, startFails: boolean) {
  const log = join(dir, `part-${Math.random().toString(36).slice(2)}.log`);
  const r = pwsh(
    [
      loadGpuHost,
      part,
      `$script:starts = 0`,
      `function Stop-VM { param($Name, [switch]$Force) Add-Content '${log}' "stop $Name" }`,
      `function Get-VM { param($Name) [pscustomobject]@{ Name = $Name; State = 'Off' } }`,
      `function Set-VM { param($Name) Add-Content '${log}' "set-vm $Name" }`,
      `function Add-VMGpuPartitionAdapter { param($VMName, $InstancePath) Add-Content '${log}' "add $VMName $InstancePath" }`,
      `function Set-VMGpuPartitionAdapter { param($VMName) Add-Content '${log}' "shares $VMName" }`,
      `function Remove-VMGpuPartitionAdapter { param($VMName) Add-Content '${log}' "remove $VMName" }`,
      `function Start-VM { param($Name) $script:starts++; Add-Content '${log}' "start $Name"; if (${startFails ? '$true' : '$false'} -and $script:starts -eq 1) { throw 'Insufficient system resources exist to complete the requested service.' } }`,
      `Set-BoxPartition 'box' $part @{ MaxPartitionVRAM = 1 } $${have}`,
      `'went on'`,
    ].join('\n'),
  );
  return { ...r, lines: readFileSync(log, 'utf8').trim().split('\n') };
}

test('gpu-host: the partition goes on with the box shut down cleanly, and comes off again when Hyper-V will not start the box with it', { skip: noPwsh }, () => {
  const ok = partition(false, false);
  assert.equal(ok.code, 0, ok.err);
  assert.deepEqual(ok.lines, ['stop box', 'set-vm box', `add box ${GPU}`, 'shares box', 'start box']);
  assert.match(ok.out, /went on/);
  const again = partition(true, false);
  assert.deepEqual(again.lines, ['stop box', 'set-vm box', 'shares box', 'start box'], 'a box with its partition only gets its shares set');
  const full = partition(false, true);
  assert.equal(full.code, 2, "exit 2: this PC can't give the box a GPU");
  assert.deepEqual(full.lines, ['stop box', 'set-vm box', `add box ${GPU}`, 'shares box', 'start box', 'remove box', 'start box'], 'the box starts again without one');
  assert.match(full.out, /^Stopped: Hyper-V wouldn't start the box with a GPU partition, so it runs without one: Insufficient system resources/m);
  assert.doesNotMatch(full.out, /went on/);
});

/**
 * box-host's Sync-BoxGpu in a kit folder of its own, with gpu-host.ps1 stood in for by `powershell.exe` (saying `said` and
 * ending with `code`) and the PC's GPU driver by Get-CimInstance. Runs `body` after loading; prints what it returns as JSON.
 */
function boxHost(name: string, steps: { driver: string; said: string[]; code: number; age_h?: number }[]) {
  const kit = join(dir, `kit-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(kit, 'status'), { recursive: true });
  copyFileSync(join(kitSrc, 'box-host.ps1'), join(kit, 'box-host.ps1'));
  writeFileSync(join(kit, 'gpu-host.ps1'), '');
  writeFileSync(join(kit, 'box.password.txt'), 'pw');
  const log = join(kit, 'calls.log');
  const script = [
    `. '${join(kit, 'box-host.ps1')}' -AgentDir '${kit}'`,
    `$steps = '${JSON.stringify(steps).replace(/'/g, "''")}' | ConvertFrom-Json`,
    `$script:step = $null`,
    `function Get-CimInstance { param($ClassName) [pscustomobject]@{ PNPDeviceID = 'PCI\\VEN_10DE&DEV_2C02'; DriverVersion = $script:step.driver } }`,
    `function powershell.exe { Add-Content '${log}' ($args -join ' '); if ($script:step.code -eq 99) { throw 'the call itself broke' }; $script:step.said; $global:LASTEXITCODE = $script:step.code }`,
    `$notes = foreach ($s in $steps) {`,
    `  $script:step = $s`,
    // An older stamp: what the PC wrote that many hours ago.
    `  if ($s.age_h) { $j = Get-Content $gpuFile -Raw | ConvertFrom-Json; $j.at = (Get-Date).AddHours(-$s.age_h).ToUniversalTime().ToString('o'); $j | ConvertTo-Json -Compress | Set-Content $gpuFile }`,
    `  Sync-BoxGpu '${name}' 'joining'`,
    `}`,
    `@{ notes = @($notes); stamp = (Get-Content $gpuFile -Raw | ConvertFrom-Json); status = (Get-Content $statusFile -Raw | ConvertFrom-Json) } | ConvertTo-Json -Compress -Depth 4`,
  ].join('\n');
  const r = pwsh(script);
  assert.equal(r.code, 0, r.err + r.out);
  let calls: string[] = [];
  try {
    calls = readFileSync(log, 'utf8').trim().split('\n');
  } catch {}
  return { ...(JSON.parse(r.out.trim().split('\n').at(-1)!) as { notes: string[]; stamp: { state: string; card: string; why: string }; status: { state: string; text: string; at: string } }), calls, kit };
}

const DONE = ['  copying 3 of 900 files', '', 'Done: the box has its share of NVIDIA GeForce RTX 5080.'];

test('box-host: a box gets its partition through gpu-host unattended, once per GPU driver, and its card says so', { skip: noPwsh }, () => {
  const r = boxHost('box', [
    { driver: '32.0.15.7680', said: DONE, code: 0 },
    { driver: '32.0.15.7680', said: ['should not run'], code: 1 },
    { driver: '32.0.15.8100', said: DONE, code: 0 },
  ]);
  assert.equal(r.calls.length, 2, 'run again only once the driver changed');
  assert.match(r.calls[0]!, /^-NoProfile -ExecutionPolicy Bypass -File \S+gpu-host\.ps1 -Name box -PasswordFile \S+box\.password\.txt$/, 'unattended: the password from the kit, no questions');
  assert.deepEqual(r.notes, Array(3).fill(" It has a share of this PC's NVIDIA GeForce RTX 5080 for GPU jobs."));
  assert.equal(r.stamp.state, 'on');
  assert.deepEqual(r.status, { state: 'joining', text: "Giving the box its share of this PC's GPU: a few minutes, and it may restart once.", at: r.status.at }, 'the status says what it is doing meanwhile');
});

test('box-host: a GPU with no room gives the box none and its card says why; it looks again a day later or with a new driver', { skip: noPwsh }, () => {
  const full = ['', "Stopped: the GPU's 3 partitions are all taken (by citadel-test-vm, citadel-test-vm-2, other). Nothing was changed."];
  const r = boxHost('box', [
    { driver: '1', said: full, code: 2 },
    { driver: '1', said: ['should not run'], code: 1 },
    { driver: '1', said: full, code: 2, age_h: 25 },
    { driver: '2', said: DONE, code: 0 },
  ]);
  assert.equal(r.calls.length, 3, 'not again within the day with the same driver');
  assert.equal(r.notes[0], " It has no GPU: the GPU's 3 partitions are all taken (by citadel-test-vm, citadel-test-vm-2, other). Nothing was changed.");
  assert.equal(r.notes[1], r.notes[0]);
  assert.equal(r.notes[3], " It has a share of this PC's NVIDIA GeForce RTX 5080 for GPU jobs.");
});

test('box-host: a GPU job running in the box puts the copy off to the next look; a failure waits 6 hours', { skip: noPwsh }, () => {
  const busy = ['Stopped: a job on the box has the GPU on right now, so its driver files are in use. Run this again in a few minutes.'];
  const r = boxHost('box', [
    { driver: '1', said: busy, code: 3 },
    { driver: '1', said: ['Copy-Item: the box refused that password: denied'], code: 1 },
    { driver: '1', said: ['should not run'], code: 1, age_h: 5 },
    { driver: '1', said: DONE, code: 0, age_h: 7 },
  ]);
  assert.equal(r.calls.length, 3);
  assert.match(r.notes[0]!, /A GPU job is running in it, so this PC's new GPU driver reaches it within the hour/);
  assert.equal(r.notes[1], " Giving it this PC's GPU failed (Copy-Item: the box refused that password: denied); it tries again in 6 hours.");
  assert.equal(r.notes[2], r.notes[1]);
  assert.match(r.notes[3]!, /It has a share of this PC's NVIDIA GeForce RTX 5080/);
});

test('box-host: a gpu-host.ps1 that dies reads as failed, never as a box-host that stopped before the box joins', { skip: noPwsh }, () => {
  const r = boxHost('box', [{ driver: '1', said: [], code: 99 }]);
  assert.equal(r.stamp.state, 'failed');
  assert.equal(r.notes[0], " Giving it this PC's GPU failed (the call itself broke); it tries again in 6 hours.");
});

test('box-host: a box that refuses the saved password says so on the card; a box still booting does not', { skip: noPwsh }, () => {
  // Cara, 2026-12-01, changed the box's password inside it: the card said "did not join" and sent us looking in the box.
  const kit = join(dir, 'kit-cred');
  mkdirSync(join(kit, 'status'), { recursive: true });
  copyFileSync(join(kitSrc, 'box-host.ps1'), join(kit, 'box-host.ps1'));
  writeFileSync(join(kit, 'box.password.txt'), 'pw');
  const r = pwsh(
    [`. '${join(kit, 'box-host.ps1')}' -AgentDir '${kit}'`, 'function Invoke-Command { if ($script:err) { throw $script:err } }', `$out = foreach ($e in 'The credential is invalid.', 'The virtual machine is not running.', $null) { $script:err = $e; Test-BoxCred 'box' }`, `"$($out -join ',')|$badPassword"`].join('\n'),
  );
  assert.equal(r.code, 0, r.err + r.out);
  const [seen, text] = r.out.trim().split('\n').at(-1)!.split('|');
  assert.equal(seen, 'False,True,True');
  assert.match(text, /saved password for the box doesn't work/);
  assert.match(readFileSync(join(kitSrc, 'README.md'), 'utf8'), /The box's password changed/);
});

test('box-host: the hourly look touches only a box that is running and lent, and rewrites its card only when the GPU line changed', { skip: noPwsh }, () => {
  const kit = join(dir, 'kit-check');
  mkdirSync(join(kit, 'status'), { recursive: true });
  copyFileSync(join(kitSrc, 'box-host.ps1'), join(kit, 'box-host.ps1'));
  const run = (want: string, state: string, vm: string) =>
    pwsh(
      [
        `. '${join(kit, 'box-host.ps1')}' -AgentDir '${kit}'`,
        `'{"name":"box"}' | Set-Content $madeFile`,
        `'{"want":"${want}","name":"box"}' | Set-Content $wantFile`,
        `'{"state":"${state}","text":"The box is running and lent to Citadel."}' | Set-Content $statusFile`,
        `function Get-VM { param($Name) [pscustomobject]@{ Name = $Name; State = '${vm}' } }`,
        `$script:synced = 'not synced'`,
        `function Sync-BoxGpu { param($Name, $State) $script:synced = "synced $Name"; ' It has a share of a GPU.' }`,
        `Invoke-GpuCheck | Out-Null`,
        '"$($script:synced): $((Get-Content $statusFile -Raw | ConvertFrom-Json).text)"',
      ].join('\n'),
    )
      .out.trim()
      .split('\n')
      .at(-1);
  assert.equal(run('run', 'running', 'Running'), 'synced box: The box is running and lent to Citadel. It has a share of a GPU.');
  assert.equal(run('save', 'running', 'Running'), 'not synced: The box is running and lent to Citadel.', 'saved on its way: the main task has it');
  assert.equal(run('run', 'joining', 'Running'), 'not synced: The box is running and lent to Citadel.', 'mid-join: the main task gives it its GPU');
  assert.equal(run('run', 'running', 'Off'), 'not synced: The box is running and lent to Citadel.');
});

test('the kit the admin step copies has the GPU scripts, and the hourly GPU task goes with the box task', () => {
  const admin = readFileSync(join(root, 'tools', 'lend', 'lend-admin.ps1'), 'utf8');
  const list = /foreach \(\$f in ((?:'[^']+',? ?)+)\) \{\s+Invoke-WebRequest "\$url\/lend\/test-box/.exec(admin)?.[1];
  assert.deepEqual(
    list?.split(',').map((f) => f.trim().replace(/'/g, '')),
    KIT_FILES,
    'the admin step copies exactly what Citadel serves',
  );
  assert.ok(KIT_FILES.includes('gpu-host.ps1') && KIT_FILES.includes('gpu.ps1'));
  assert.match(admin, /\$gpuTask = 'Citadel test box GPU'/);
  assert.match(admin, /box-host\.ps1`" -AgentDir `"\$AgentDir`" -GpuCheck"/);
});
