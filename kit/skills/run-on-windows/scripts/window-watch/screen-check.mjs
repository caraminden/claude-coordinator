// Which windows does the Windows screen role's check show? Runs public/role-setup-agent.mjs's Test on this box, first as the
// daily check, then as a pressed Test, while a hook logs every top-level window shown. Exit 0: the daily check showed none
// and the pressed Test showed Notepad (so the hook does see one). Run it with the `run` task from a Citadel checkout:
//   node kit/skills/run-on-windows/scripts/window-watch/screen-check.mjs
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { WorkspaceHost } from '../../../../../public/machine-agent.mjs';
import { exec, runSetup } from '../../../../../public/role-setup-agent.mjs';

// EVENT_OBJECT_SHOW on top-level windows only: a window up for one frame still raises it, which polling would miss.
const WATCH = String.raw`
Add-Type -ReferencedAssemblies System.Windows.Forms @'
using System; using System.Text; using System.Runtime.InteropServices;
public static class W {
  delegate void P(IntPtr h, uint e, IntPtr w, int o, int c, uint t, uint m);
  [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint a, uint b, IntPtr m, P p, uint pid, uint tid, uint f);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint f);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  static P keep;
  public static void Go() {
    keep = (h, e, w, o, c, t, m) => {
      if (o != 0) return;
      // Zero: already gone by now, a flash, so it counts.
      var root = GetAncestor(w, 2);
      if (root != w && root != IntPtr.Zero) return;
      var k = new StringBuilder(200); var x = new StringBuilder(200);
      GetClassName(w, k, 200); GetWindowText(w, x, 200);
      Console.WriteLine("shown " + k + " | " + x); Console.Out.Flush();
    };
    if (SetWinEventHook(0x8002, 0x8002, IntPtr.Zero, keep, 0, 0, 0) == IntPtr.Zero) throw new Exception("no hook");
    Console.WriteLine("watching"); Console.Out.Flush();
    System.Windows.Forms.Application.Run();
  }
}
'@
[W]::Go()`;

const shown = [];
const watcher = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WATCH, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
const ready = new Promise((ok, no) => {
  watcher.on('exit', (code) => no(new Error(`the window hook ended (${code})`)));
  createInterface({ input: watcher.stdout }).on('line', (l) => (l === 'watching' ? ok() : shown.push(l)));
});
const host = new WorkspaceHost({ configFile: join(tmpdir(), 'no-such-agent.json') });

async function check(name, ask) {
  shown.length = 0;
  let done;
  let shots = 0;
  await runSetup({
    ask: { id: `proof-${name}`, role: 'screen', kind: 'test', ...ask },
    platform: process.platform,
    exec,
    capture: host.capture,
    start: (command) => spawn(command, [], { detached: true, stdio: 'ignore' }).unref(),
    screenBusy: () => false,
    tmp: tmpdir(),
    sleep,
    post: async (b) => void (done = b.done ?? done),
    upload: async () => void shots++,
  });
  await sleep(2000);
  console.log(`${name}: ${JSON.stringify(done)}, ${shots} screenshot(s), windows shown: ${JSON.stringify(shown)}`);
  return { ok: done.ok, windows: [...shown] };
}

let pass = false;
try {
  await ready;
  await sleep(1000);
  const daily = await check('daily', { daily: true });
  const pressed = await check('pressed', {});
  pass = daily.ok && !daily.windows.length && pressed.ok && pressed.windows.some((w) => /notepad/i.test(w));
} finally {
  watcher.removeAllListeners('exit');
  watcher.kill();
}
console.log(pass ? 'PASS' : 'FAIL');
process.exit(pass ? 0 : 1);
