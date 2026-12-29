// What the desktop app's rigs share (companion.mjs, fix-it.mjs, setup.mjs): an install folder as people have it, a stand-in Tailscale, a
// way to cut Citadel off, the app's page over CDP and the real mouse on its tray icon. Import it, then finish() at the end.
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

export const cfg = await (await fetch(`${process.argv[2].replace(/\/$/, '')}/config`)).json();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const repo = path.resolve(import.meta.dirname, '../../../../..');
export const shots = path.join(repo, 'companion-rig');
mkdirSync(shots, { recursive: true });
let failed = 0;
export const check = (ok, what) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`);
  if (!ok) failed++;
};
export const ps = (cmd) => execFileSync('powershell.exe', ['-NoProfile', '-Command', `$ProgressPreference='SilentlyContinue'; ${cmd}`], { encoding: 'utf8' }).trim();

// ---------- the install folder ----------
const FEED = 'https://citadel.zip/api/desktop/2/citadel';
const kept = path.join(process.env.TEMP, 'citadel-keys');
mkdirSync(kept, { recursive: true });
const exeIn = (d) => [d, ...(existsSync(d) ? readdirSync(d).map((f) => path.join(d, f)) : [])].find((x) => existsSync(path.join(x, 'Citadel.exe')));
let base = readdirSync(kept)
  .filter((d) => /^build-\d+$/.test(d) && exeIn(path.join(kept, d))) // %TEMP% cleaners have taken an old build's exe
  .sort((a, b) => Number(b.slice(6)) - Number(a.slice(6)))[0];
if (!base) {
  const { build } = await (await fetch(`${FEED}/feed.json`)).json();
  base = `build-${build}`;
  execFileSync('curl.exe', ['-fsSL', '-o', path.join(kept, `${base}.zip`), `${FEED}/citadel-${build}.zip`]);
  ps(`Expand-Archive -Force '${path.join(kept, `${base}.zip`)}' '${path.join(kept, base)}'`);
}
base = exeIn(path.join(kept, base));
export const dir = mkdtempSync(path.join(os.tmpdir(), 'citadel-companion-'));
const build = path.join(dir, 'versions', '1');
export const launcher = path.join(dir, 'citadel.exe');
cpSync(base, build, { recursive: true });
export const appDir = path.join(build, 'resources', 'app');
rmSync(appDir, { recursive: true, force: true });
mkdirSync(appDir);
const from = path.join(repo, 'desktop');
// Only the files build.sh packs, so one it misses fails here too.
for (const f of readFileSync(path.join(from, 'build.sh'), 'utf8')
  .match(/cp "\$here"\/\{([^}]+)\} "\$work\/Citadel\/resources\/app\/"/)[1]
  .split(','))
  cpSync(path.join(from, f), path.join(appDir, f));
execFileSync('curl.exe', ['-fsSL', '-o', launcher, `${FEED}/launcher.exe`]);
writeFileSync(path.join(dir, 'launcher.json'), JSON.stringify({ app: 'citadel', feed: 'http://127.0.0.1:9/feed.json', title: 'Citadel' }));
const one = { id: 1, exe: 'Citadel.exe', started: 'file' };
writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ current: one }));

// The stand-in Tailscale: prints tail.json, and notes when its window app is opened.
const programs = path.join(dir, 'programs');
export const tail = path.join(programs, 'Tailscale');
mkdirSync(tail, { recursive: true });
export const say = (state) => writeFileSync(path.join(tail, 'tail.json'), JSON.stringify({ BackendState: state }));
say('Running');
const src = path.join(dir, 'tail.cs');
writeFileSync(src, `using System; using System.IO; class T { static void Main() { string d = AppDomain.CurrentDomain.BaseDirectory; if (Environment.GetCommandLineArgs().Length > 1) Console.Write(File.ReadAllText(Path.Combine(d, "tail.json"))); else File.WriteAllText(Path.Combine(d, "opened"), ""); } }`);
const csc = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
for (const exe of ['tailscale.exe', 'tailscale-ipn.exe']) execFileSync(csc, ['/nologo', `/out:${path.join(tail, exe)}`, src]);

// The app writes these for an installed copy; put back what was there.
const links = [path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Citadel.lnk'), path.join(ps('[Environment]::GetFolderPath("Desktop")'), 'Citadel.lnk')].map((file) => ({ file, was: existsSync(file) ? readFileSync(file) : null }));

// ---------- Citadel, which can be made unreachable ----------
let dead = false;
const socks = new Set();
const [uh, up] = cfg.upstream.split(':');
/** A rig's own answer to a request in place of the dev copy's: takes the request's text, returns { status, body } or null to pass it on. */
export const own = { answer: null };
const fwd = net.createServer((c) => {
  if (dead) return c.destroy();
  const u = net.connect(Number(up), uh);
  // One request at a time comes down a connection, so a new one starts a chunk.
  const ask = async (d) => {
    const got = await own.answer?.(d.toString('latin1'));
    if (!got) return u.write(d);
    c.write(`HTTP/1.1 ${got.status} OK\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(got.body)}\r\n\r\n${got.body}`);
  };
  let last = Promise.resolve();
  c.on('data', (d) => (last = last.then(() => ask(d))));
  for (const [a, b] of [
    [c, u],
    [u, c],
  ]) {
    socks.add(a);
    if (a === u) a.pipe(b);
    a.on('error', () => b.destroy()).on('close', () => (socks.delete(a), b.destroy()));
  }
});
const port = await new Promise((res) => fwd.listen(0, '127.0.0.1', () => res(fwd.address().port)));
export const origin = `http://localhost:${port}`;
export const cut = (on) => {
  dead = on;
  if (on) for (const s of socks) s.destroy();
};

// ---------- the app ----------
const profile = path.join(dir, 'profile');
const dbg = 20000 + Math.floor(Math.random() * 9000);
// Both: Windows sets ProgramFiles again from ProgramW6432 as it starts the launcher.
const env = { ...process.env, ProgramFiles: programs, ProgramW6432: programs, CITADEL_URL: `${origin}/c/` };
/** Start it; `more`: environment of the caller's own. */
export const launch = (first = [], more = {}) => spawn(launcher, [...first, `--remote-debugging-port=${dbg}`, `--user-data-dir=${profile}`], { env: { ...env, ...more }, stdio: 'ignore' });
export const mine = () => ps(`Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith('${dir}', 'OrdinalIgnoreCase') } | ForEach-Object Id`).split(/\s+/).filter(Boolean);
export const stop = async () => {
  for (const id of mine())
    try {
      process.kill(Number(id));
    } catch {}
  for (let i = 0; i < 20 && mine().length; i++) await sleep(300);
};
/** Whether any window of the app shows on screen. */
export const showing = () => ps(`@(Get-Process Citadel -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '${build}*' -and $_.MainWindowHandle -ne 0 }).Count`) !== '0';

export async function connect() {
  let url;
  for (let i = 0; i < 80 && !url; i++)
    url = await fetch(`http://127.0.0.1:${dbg}/json/version`).then(
      async (r) => (await r.json()).webSocketDebuggerUrl,
      () => sleep(500),
    );
  const ws = new WebSocket(url);
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  let id = 0;
  const waits = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.method === 'Runtime.exceptionThrown') console.log('page error:', d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text);
    const w = waits.get(d.id);
    waits.delete(d.id);
    if (w) d.error ? w.j(new Error(d.error.message)) : w.r(d.result);
  };
  const send = (method, params = {}, sessionId) => new Promise((r, j) => (ws.readyState !== 1 ? j(new Error('the app is closed')) : (waits.set(++id, { r, j }), ws.send(JSON.stringify({ id, method, params, sessionId })))));
  let page;
  for (let i = 0; i < 60 && !page; i++) (page = (await send('Target.getTargets')).targetInfos.find((t) => t.type === 'page')) ?? (await sleep(500));
  const s = (await send('Target.attachToTarget', { targetId: page.targetId, flatten: true })).sessionId;
  await send('Runtime.enable', {}, s);
  await send('Page.enable', {}, s); // without it, addScriptToEvaluateOnNewDocument does nothing
  const ev = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, s)).result.value;
  return {
    ev,
    send: (method, params) => send(method, params, s),
    async until(what, expr, ms = 25000) {
      for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(250)) if (await ev(expr).catch(() => false)) return;
      throw new Error(`timed out waiting for ${what}`);
    },
    shot: async (name) => writeFileSync(path.join(shots, `${name}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' }, s)).data, 'base64')),
    close: () => ws.close(),
  };
}

// ---------- the mouse ----------
const mouse = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(import.meta.dirname, '..', 'wco', 'mouse.ps1')], { stdio: ['pipe', 'pipe', 'inherit'] });
const asked = [];
readline.createInterface({ input: mouse.stdout }).on('line', (l) => asked.shift()?.(l.trim()));
export const input = (cmd) => new Promise((r) => (asked.push(r), mouse.stdin.write(`${cmd}\n`)));
/** The tray icon and what is round it, saved; its place, or null. */
export async function icon(name) {
  const at = await input('tray ^Citadel');
  if (!/^\d/.test(at)) return (console.log('tray buttons:', await input('tray-list')), null);
  const [x, y, w, h] = at.split(' ').map(Number);
  if (name) await input(`shot ${path.join(shots, `${name}.png`)} ${x - 40} ${y - 8} ${w + 80} ${h + 16}`);
  return { x: Math.round(x + w / 2), y: Math.round(y + h / 2) };
}
/** Right-click the icon; the menu's items, its shot saved. PowerShell writes ’ as ', so match it with a dot. */
export async function menu(name) {
  const at = await icon();
  if (!at) return 'no tray icon';
  await input(`rclick ${at.x} ${at.y}`);
  await sleep(900);
  const items = await input('menu');
  if (name) await input(`shot ${path.join(shots, `${name}.png`)} ${Math.max(0, at.x - 330)} ${Math.max(0, at.y - 420)} 500 470`);
  return items;
}
export const pick = async (re) => {
  const got = await input(`menu-invoke ${re}`);
  await sleep(300);
  return got;
};

/** The Run entries this rig's copy made. */
export const runEntries = () => ps(`(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run').PSObject.Properties | Where-Object { "$($_.Value)" -like '*${path.basename(dir)}*' } | ForEach-Object { $_.Name + '=' + $_.Value }`);

/** Close everything, put the shortcuts back, say how it went and exit. */
export async function finish() {
  await input('menu-close');
  mouse.stdin.end();
  await stop();
  fwd.close();
  for (const l of runEntries().split('\n').filter(Boolean)) ps(`Remove-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name '${l.split('=')[0]}'`);
  for (const { file, was } of links) was ? writeFileSync(file, was) : rmSync(file, { force: true });
  for (let i = 0; i < 5; i++)
    try {
      rmSync(dir, { recursive: true, force: true });
      break;
    } catch {
      await sleep(1000);
    }
  console.log(failed ? `${failed} FAILED` : 'ALL PASS');
  process.exit(failed ? 1 : 0);
}
