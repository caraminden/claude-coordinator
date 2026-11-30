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

test('the task is registered for that SID, and one registered for the admin before is made again for its person', () => {
  assert.match(BOOT_TASK_PS, /\$me = if \(\$env:CITADEL_PERSON_SID\) \{ \(New-Object Security\.Principal\.SecurityIdentifier \$env:CITADEL_PERSON_SID\)\.Translate\(\[Security\.Principal\.NTAccount\]\)\.Value \} else \{ \[Security\.Principal\.WindowsIdentity\]::GetCurrent\(\)\.Name \}/);
  assert.match(BOOT_TASK_PS, /New-ScheduledTaskPrincipal -UserId \$me -LogonType S4U/);
  // "same" only when its user is that person too (Windows keeps a local user's UserId without the PC's name).
  const same = BOOT_TASK_PS.split('\n').find((l) => l.includes("'same'"))!;
  assert.match(same, /\(\$who -eq \$me -or \$who -eq \(\$me -split '\\\\'\)\[-1\]\)/);
  assert.ok(BOOT_TASK_PS.indexOf('$me =') < BOOT_TASK_PS.indexOf("'same'"), 'whose it is is known before it is compared');
});

test('the boot task script parses in PowerShell, and its user check splits PC\\user', { skip }, () => {
  const f = join(dir, 'boot.ps1');
  writeFileSync(f, BOOT_TASK_PS);
  const r = spawnSync('pwsh', ['-NoProfile', '-Command', `$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${f}', [ref]$null, [ref]$e); $e | ForEach-Object { $_.Message }`], { encoding: 'utf8' });
  assert.equal(r.stdout.trim(), '');
  const split = spawnSync('pwsh', ['-NoProfile', '-Command', "$me = 'SAMS-PC\\sam'; ($me -split '\\\\')[-1]"], { encoding: 'utf8' });
  assert.equal(split.stdout.trim(), 'sam');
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
