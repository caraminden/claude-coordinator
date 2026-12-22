// The boot task the lend paste's admin step adds (friends' PCs F1 #2416, Plot 12 ship review): it runs as the person who
// pasted, by the SID lend.ps1 hands the admin step, not as whichever administrator's account pressed Yes; with no SID, as
// the account running it (the Windows setup paste's own admin window).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BOOT_TASK_PS, ensureBootTask, PERSON_SID } from '../public/machine-boot-task.mjs';

const dir = mkdtempSync(join(tmpdir(), 'machine-boot-task-'));
// timing-ok: own temp dir
after(() => rmSync(dir, { recursive: true, force: true }));
const skip = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0 ? false : 'no pwsh on PATH';
const SID = 'S-1-5-21-1004336348-1177238915-682003330-1001';

type Run = NonNullable<Parameters<typeof ensureBootTask>[1]>;

test("the person's SID reaches the PowerShell as its own variable, and anything that isn't a SID never runs", async () => {
  const envs: NodeJS.ProcessEnv[] = [];
  const run: Run = (_cmd, _args, opts, cb) => (envs.push(opts.env), cb(null, 'added Coordinator agent (pc) at boot\r\n', ''));
  assert.equal(await ensureBootTask('C:\\a\\machine-agent.mjs', run, SID), 'added Coordinator agent (pc) at boot');
  assert.equal(envs[0]!.CITADEL_PERSON_SID, SID);
  await ensureBootTask('C:\\a\\machine-agent.mjs', run);
  assert.equal(envs[1]!.CITADEL_PERSON_SID, '', "none came: the script's own account");
  await assert.rejects(ensureBootTask('f', run, "S-1-5-21-1'; Remove-Item C:\\"), /isn't a Windows user's SID/);
  assert.equal(envs.length, 2);
  assert.equal(PERSON_SID.test('S-1-5-18'), false, 'SYSTEM is no person');
  assert.equal(PERSON_SID.test('S-1-12-1-3297440512-1281463043-2296634299-2531813574'), true, "an Entra ID account's, on a PC signed in with a work or school account");
});

test('the task is added for that person, left alone when it is already theirs and unchanged, and made again otherwise', { skip }, () => {
  const script = join(dir, 'boot.ps1');
  writeFileSync(script, BOOT_TASK_PS);
  const run = String.raw`-NoProfile -File C:\a\machine-agent.mjs --supervise`;
  const old = (user: string, args = `${run} --boot`, logon = 'S4U') => ({ args, user, logon });
  const cases = {
    'no logon task': { logon: null, old: null },
    'no boot task yet': { logon: run, old: null },
    'theirs and unchanged': { logon: run, old: old('SAMS-PC\\sam') },
    'theirs, kept without the PC name': { logon: run, old: old('sam') },
    "the admin's from before": { logon: run, old: old('SAMS-PC\\admin') },
    'an older action': { logon: run, old: old('sam', `${run} --old --boot`) },
    'not S4U': { logon: run, old: old('sam', `${run} --boot`, 'Interactive') },
  };
  const r = spawnSync(
    'pwsh',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      [
        `$env:CITADEL_AGENT_FILE = 'C:\\a\\machine-agent.mjs'; $env:CITADEL_PERSON_SID = '${SID}'`,
        // Windows' SID lookup and Task Scheduler, stood in for.
        `function New-Object { param($Type, $Sid) $o = [pscustomobject]@{ sid = $Sid }; $o | Add-Member -PassThru ScriptMethod Translate { [pscustomobject]@{ Value = if ($this.sid -eq '${SID}') { 'SAMS-PC\\sam' } else { 'SAMS-PC\\someone-else' } } } }`,
        `function Task($name, $a, $user, $logon) { [pscustomobject]@{ TaskName = $name; Actions = @([pscustomobject]@{ Execute = 'node.exe'; Arguments = $a; WorkingDirectory = 'C:\\a' }); Principal = [pscustomobject]@{ UserId = $user; LogonType = $logon } } }`,
        `function Get-ScheduledTask { param($TaskName) if ($TaskName) { if ($c.old) { Task $TaskName $c.old.args $c.old.user $c.old.logon } } elseif ($c.logon) { Task 'agent' $c.logon 'sam' 'Interactive' } }`,
        `function New-ScheduledTaskAction { param($Execute, $Argument, $WorkingDirectory) $Argument }`,
        `function New-ScheduledTaskPrincipal { param($UserId, $LogonType, $RunLevel) "$UserId $LogonType $RunLevel" }`,
        `function New-ScheduledTaskSettingsSet {}`,
        `function New-ScheduledTaskTrigger {}`,
        `function Register-ScheduledTask { param($TaskName, $Action, $Trigger, $Principal, $Settings, [switch]$Force) $global:made = "$TaskName|$Principal|$Action" }`,
        `$cases = '${JSON.stringify(cases).replace(/'/g, "''")}' | ConvertFrom-Json -AsHashtable`,
        `$out = @{}; foreach ($k in $cases.Keys) { $c = $cases[$k]; $global:made = ''; $said = & '${script}'; $out[$k] = @("$said", $global:made) }`,
        `$out | ConvertTo-Json -Compress`,
      ].join('\n'),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(r.status, 0, r.stderr);
  // With no SID the script asks Windows who runs it, a .NET call that throws off Windows: only its text can be checked.
  assert.match(BOOT_TASK_PS, /else \{ \[Security\.Principal\.WindowsIdentity\]::GetCurrent\(\)\.Name \}/);
  const added = ['added agent at boot', `agent at boot|SAMS-PC\\sam S4U Limited|${run} --boot`];
  assert.deepEqual(JSON.parse(r.stdout.trim()), {
    'no logon task': ['none', ''],
    'no boot task yet': added,
    'theirs and unchanged': ['same', ''],
    'theirs, kept without the PC name': ['same', ''],
    "the admin's from before": added,
    'an older action': added,
    'not S4U': added,
  });
});

test("the lend paste's admin step hands the boot task its person's SID, only when it is one", () => {
  const ps = readFileSync(join(import.meta.dirname, '..', 'tools', 'lend', 'lend-admin.ps1'), 'utf8');
  const step = ps.slice(ps.indexOf('# 4.'), ps.indexOf('# 5.'));
  const sid = "if ($PersonSid -match '^S-1-(5-21|12-1)(-\\d+)+$') { $bootArgs += @('--sid', $PersonSid) }";
  assert.ok(step.includes(sid), step);
  // The same as the node side's check, so a SID one lets through the other does too.
  assert.equal(PERSON_SID.source, '^S-1-(5-21|12-1)(-\\d+)+$');
  assert.match(step, /& \$Node @bootArgs/);
  // lend.ps1 sends it for the paste's own account (it already did, for the test box's task).
  const lend = readFileSync(join(import.meta.dirname, '..', 'tools', 'lend', 'lend.ps1'), 'utf8');
  assert.match(lend, /\$adminArgs \+= @\('-PersonSid', \$sid\)/);
});
