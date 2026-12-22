// Proves the test box's window sweep (#2810) on real Windows: run it with the `run` task, from a Citadel checkout.
//   node kit/skills/run-on-windows/scripts/screen-sweep/prove.mjs [folder for the pictures]
// This checkout's machine agent runs two screen tasks with a lock of their own, inside the screen this job holds. The
// first turns notifications on, shows a toast that stays, and leaves four windows; the second lists what it finds. A
// window from before the first must still be there. Its own toast must be refused. Windows lists no window for a toast,
// so look at the two pictures too: one in the first, none in the second. Exit 1 when anything is wrong.
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WorkspaceHost } from '../../../../../public/machine-agent.mjs';

const repo = resolve(import.meta.dirname, '..', '..', '..', '..', '..');
const shots = resolve(process.argv[2] ?? 'sweep-proof');
mkdirSync(shots, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), 'sweep-proof-'));
const sweep = join(dir, 'screen-sweep.ps1');
copyFileSync(join(repo, 'tools', 'win-test-box', 'screen-sweep.ps1'), sweep);
const ps = ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'];

const form = join(dir, 'form.ps1');
writeFileSync(
  form,
  `param([string]$Title)
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object Windows.Forms.Form -Property @{ Text = $Title; Width = 500; Height = 300; TopMost = $true }
# Windows applies a hidden start to the first show only.
$f.Show(); $f.Hide()
[void]$f.ShowDialog()
`,
);
const look = join(dir, 'look.ps1');
writeFileSync(
  look,
  `param([string]$Shot)
if ($Shot) { Start-Sleep 3 }
. '${sweep}'
Add-WindowType
Get-ScreenWindow | ForEach-Object { "window: $($_.By) $((Get-Process -Id $_.By).ProcessName) [$($_.Class)] $($_.Title)" }
if (-not $Shot) { exit }
"toasts: $((Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\PushNotifications').ToastEnabled)"
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$b = [Windows.Forms.SystemInformation]::VirtualScreen
$i = New-Object Drawing.Bitmap $b.Width, $b.Height
[Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Location, [Drawing.Point]::Empty, $b.Size)
$i.Save($Shot)
`,
);
const toast = join(dir, 'toast.ps1');
writeFileSync(
  toast,
  `
[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime]
$id = 'HKCU:\\Software\\Classes\\AppUserModelId\\Citadel.SweepProof'
New-Item $id -Force | New-ItemProperty -Name DisplayName -Value 'Sweep proof' | Out-Null
$x = New-Object Windows.Data.Xml.Dom.XmlDocument
$x.LoadXml('<toast scenario="reminder"><visual><binding template="ToastGeneric"><text>Left by the first task</text></binding></visual><actions><action content="OK" arguments="ok"/></actions></toast>')
$n = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Citadel.SweepProof')
"toast setting: $($n.Setting)"
$n.Show((New-Object Windows.UI.Notifications.ToastNotification $x))
`,
);
const leave = join(dir, 'leave.ps1');
writeFileSync(
  leave,
  `
$push = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\PushNotifications'
Set-ItemProperty $push ToastEnabled 1 -Type DWord; Get-Service WpnUserService* | Restart-Service -Force; Start-Sleep 2
& '${toast}'
Start-Process powershell.exe -WindowStyle Hidden -ArgumentList '-NoProfile -ExecutionPolicy Bypass -File "${form}" -Title LeftForm'
Start-Process notepad.exe
Start-Process cmd.exe -ArgumentList '/k title LeftConsole'
Start-Process charmap.exe
Start-Sleep 5
& '${look}' '${join(shots, '1-first-task.png')}'
`,
);

const next = join(dir, 'next.ps1');
writeFileSync(next, `& '${toast}'\n& '${look}' '${join(shots, '2-next-task.png')}'\n`);

const config = join(dir, 'agent.json');
writeFileSync(config, JSON.stringify({ screen_lock: join(dir, 'screen.lock'), workspaces: { proof: { path: dir, tasks: { leave: { run: [...ps, leave] }, next: { run: [...ps, next] } } } } }));
const host = new WorkspaceHost({ configFile: config, jobsDir: join(dir, 'jobs') });
const task = async (name) => {
  const began = Date.now();
  const r = await host.call('run_task', { workspace: 'proof', task: name, wait: 50 }, `the ${name} task's minion`, async () => '');
  console.log(`\n=== ${name}, ${Math.round((Date.now() - began) / 1000)} s\n${r.text}`);
  return r.text;
};

const kept = spawn('powershell.exe', [...ps.slice(1), form, '-Title', 'KeptForm'], { stdio: 'ignore', windowsHide: true });
let bad = [];
let [first, then] = ['', ''];
const LEFT = ['LeftForm', 'charmap', 'Notepad', 'LeftConsole'];
// Windows already there, so the clean-up below never ends one of those.
const already = spawnSync(ps[0], [...ps.slice(1), look], { encoding: 'utf8' }).stdout;
try {
  await new Promise((r) => setTimeout(r, 4000));
  first = await task('leave');
  then = await task('next');
  const has = (text, what) => text.split(/\r?\n/).some((l) => l.startsWith('window:') && l.includes(what));
  bad = [
    ...LEFT.flatMap((w) => [!has(first, w) && `${w} never opened`, has(then, w) && `${w} was still there for the next task`]),
    !has(then, 'KeptForm') && 'the window from before was closed',
    !/toast setting: Enabled/.test(first) && 'the first task could not show a toast',
    !/toast setting: Disabled/.test(then) && 'the next task could still show a toast',
    !/toasts: 1/.test(first) && 'the first task never turned notifications on',
    !/toasts: 0/.test(then) && 'notifications were still on for the next task',
  ].filter(Boolean);
} finally {
  kept.kill();
  console.log(
    `\n--- screen-leftovers.log\n${(() => {
      try {
        return readFileSync(join(dir, 'screen-leftovers.log'), 'utf8');
      } catch {
        return '(none)';
      }
    })()}`,
  );
  // A window the sweep missed is ended by its pid, as the last look listed it, so the proof leaves the screen as it found it.
  for (const [, pid, line] of (then || first).matchAll(/^window: (\d+) (.*)$/gm)) if (LEFT.some((w) => line.includes(w)) && !already.includes(` ${pid} `)) spawnSync('taskkill.exe', ['/f', '/pid', pid]);
  spawnSync('reg.exe', ['delete', 'HKCU\\Software\\Classes\\AppUserModelId\\Citadel.SweepProof', '/f']);
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (err) {
    console.log(`Left ${dir}: ${err.message}`);
  }
}
console.log(bad.length ? `\nFAILED: ${bad.join('; ')}` : '\nPROVEN: the next task started clean, and the window from before is still there.');
process.exit(bad.length ? 1 : 0);
