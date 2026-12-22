// Proves on real Windows that a screen job can't leave the keyboard focus on Windows Search (#2810; Peek Auras #1438):
// run it with the `run` task, from a Citadel checkout. With the word `notifications`, the notification centre instead.
// This checkout's machine agent runs a task that opens Search and leaves it, then one whose own window asks who has the
// focus: once with no sweep (the bug: the window opens behind Search), once with the sweep. Exit 1 when either is wrong.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WorkspaceHost } from '../../../../../public/machine-agent.mjs';

// The key pressed with the Windows key, and the program whose window then has the focus.
const [KEY, HOLDER] = process.argv[2] === 'notifications' ? ['0x4E', 'ShellExperienceHost'] : ['0x53', 'Search\\w*'];
const repo = resolve(import.meta.dirname, '..', '..', '..', '..', '..');
const dir = mkdtempSync(join(tmpdir(), 'focus-proof-'));
const sweep = join(dir, 'screen-sweep.ps1');
copyFileSync(join(repo, 'tools', 'win-test-box', 'screen-sweep.ps1'), sweep);
const ps = ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'];
const front = `. '${sweep}'
Add-WindowType
Add-Type -Name Keys -Namespace Proof -MemberDefinition '[DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);'
function Press([byte[]]$Keys) { foreach ($k in $Keys) { [Proof.Keys]::keybd_event($k, 0, 0, [UIntPtr]::Zero) }; [array]::Reverse($Keys); foreach ($k in $Keys) { [Proof.Keys]::keybd_event($k, 0, 2, [UIntPtr]::Zero) } }
function Show-Front { $w = Get-FrontWindow; if ($w) { "front: $((Get-Process -Id $w.Pid).ProcessName) [$($w.Class)] $($w.Title)" } else { 'front: none' } }
`;
const search = join(dir, 'search.ps1');
writeFileSync(
  search,
  `${front}
for ($i = 0; $i -lt 4 -and (Show-Front) -notmatch 'front: ${HOLDER} .*CoreWindow'; $i++) { Press 0x5B, ${KEY}; Start-Sleep 3 }
Show-Front
`,
);
const next = join(dir, 'next.ps1');
writeFileSync(
  next,
  `${front}
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object Windows.Forms.Form -Property @{ Text = 'NextWindow'; Width = 400; Height = 200 }
$t = New-Object Windows.Forms.Timer -Property @{ Interval = 1500 }
# What an event handler writes out is lost, so it is kept and said after.
# Under the box's foreground lock a new window opens behind even a clean desktop; Peek Auras' fake game takes the focus with
# up to 3 restores, so this does too. Behind Search those fail.
$t.Add_Tick({ $t.Stop(); for ($i = 0; $i -lt 3 -and (Get-FrontWindow).Hwnd -ne $f.Handle.ToInt64(); $i++) { $f.WindowState = 'Minimized'; [Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 200; $f.WindowState = 'Normal'; [Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 300 }
  $script:saw = @("next window has the focus: $((Get-FrontWindow).Hwnd -eq $f.Handle.ToInt64())", (Show-Front)); $f.Close() })
# Windows applies a hidden start to the first show only.
$f.Show(); $f.Hide(); $t.Start()
[void]$f.ShowDialog()
$saw
`,
);
const config = join(dir, 'agent.json');
writeFileSync(config, JSON.stringify({ screen_lock: join(dir, 'screen.lock'), workspaces: { proof: { path: dir, tasks: { search: { run: [...ps, search] }, next: { run: [...ps, next] } } } } }));
const round = async (label, options) => {
  const host = new WorkspaceHost({ configFile: config, jobsDir: join(dir, 'jobs'), ...options });
  const task = async (name) => {
    const { text } = await host.call('run_task', { workspace: 'proof', task: name, wait: 50 }, `the ${name} task's minion`, async () => '');
    console.log(`\n=== ${label}: ${name}\n${text}`);
    return text;
  };
  return [await task('search'), await task('next')];
};
const bad = [];
const HELD = new RegExp(`front: ${HOLDER} \\[Windows\\.UI\\.Core\\.CoreWindow\\]`);
try {
  const [opened, behind] = await round('no sweep', { sweep: async () => [] });
  if (!HELD.test(opened)) bad.push(`${HOLDER} never took the focus`);
  if (!/has the focus: False/.test(behind) || !HELD.test(behind)) bad.push('without the sweep the next window was not kept behind it, so this proves nothing');
  const [left, clean] = await round('sweep', {});
  if (!HELD.test(left)) bad.push(`${HOLDER} never took the focus the second time`);
  if (!new RegExp(`left the keyboard focus on ${HOLDER}; it was taken back`).test(left)) bad.push('the sweep did not say it took the focus back');
  if (!/has the focus: True/.test(clean)) bad.push('the next window still opened behind');
} finally {
  // Escape closes a Search this left open.
  spawnSync(ps[0], ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `${front}\nif ((Get-FrontWindow).Class -eq 'Windows.UI.Core.CoreWindow') { Press 0x1B }`]);
  try {
    console.log(`\n--- screen-leftovers.log\n${readFileSync(join(dir, 'screen-leftovers.log'), 'utf8')}`);
  } catch {
    console.log('\n--- no screen-leftovers.log');
  }
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (err) {
    console.log(`Left ${dir}: ${err.message}`);
  }
}
console.log(bad.length ? `\nFAILED: ${bad.join('; ')}` : `\nPROVEN: with ${HOLDER} left open, the next task's window took the focus.`);
process.exit(bad.length ? 1 : 0);
