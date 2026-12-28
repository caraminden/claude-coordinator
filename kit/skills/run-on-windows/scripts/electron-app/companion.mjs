// The desktop app's own PC (#3035), end to end on real Windows: the "This computer" card, the tray's dot and menu (real mouse),
// the built-in page when Citadel can't load, and Start with Windows. An install folder as people have it (the feed's launcher,
// its feed pointed at nothing so it downloads nothing, and the newest published build's Citadel.exe with this checkout's
// desktop/), a throwaway profile, on the WCO rig's dev copy (rig.ts up, no driver needed).
// Tailscale is a stand-in found through ProgramFiles, saying what tail.json says: signing the box itself out would cut it off.
//   node companion.mjs <config URL from rig.ts up's box line>
// Prints PASS/FAIL lines (exit 1 on a FAIL); shots land in companion-rig\ in the checkout (fetch_file reads them). It puts the
// Start menu and desktop shortcuts back, and leaves no Run entry.
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const cfg = await (await fetch(`${process.argv[2].replace(/\/$/, '')}/config`)).json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const repo = path.resolve(import.meta.dirname, '../../../../..');
const shots = path.join(repo, 'companion-rig');
mkdirSync(shots, { recursive: true });
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`);
  if (!ok) failed++;
};
const ps = (cmd) => execFileSync('powershell.exe', ['-NoProfile', '-Command', `$ProgressPreference='SilentlyContinue'; ${cmd}`], { encoding: 'utf8' }).trim();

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
const dir = mkdtempSync(path.join(os.tmpdir(), 'citadel-companion-'));
const build = path.join(dir, 'versions', '1');
const launcher = path.join(dir, 'citadel.exe');
cpSync(base, build, { recursive: true });
const appDir = path.join(build, 'resources', 'app');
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
const tail = path.join(programs, 'Tailscale');
mkdirSync(tail, { recursive: true });
const say = (state) => writeFileSync(path.join(tail, 'tail.json'), JSON.stringify({ BackendState: state }));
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
const fwd = net.createServer((c) => {
  if (dead) return c.destroy();
  const u = net.connect(Number(up), uh);
  for (const [a, b] of [
    [c, u],
    [u, c],
  ]) {
    socks.add(a);
    a.pipe(b);
    a.on('error', () => b.destroy()).on('close', () => (socks.delete(a), b.destroy()));
  }
});
const port = await new Promise((res) => fwd.listen(0, '127.0.0.1', () => res(fwd.address().port)));
const origin = `http://localhost:${port}`;
const cut = (on) => {
  dead = on;
  if (on) for (const s of socks) s.destroy();
};

// ---------- the app ----------
const profile = path.join(dir, 'profile');
const dbg = 20000 + Math.floor(Math.random() * 9000);
// Both: Windows sets ProgramFiles again from ProgramW6432 as it starts the launcher.
const env = { ...process.env, ProgramFiles: programs, ProgramW6432: programs, CITADEL_URL: `${origin}/c/` };
const launch = (...first) => spawn(launcher, [...first, `--remote-debugging-port=${dbg}`, `--user-data-dir=${profile}`], { env, stdio: 'ignore' });
const mine = () => ps(`Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith('${dir}', 'OrdinalIgnoreCase') } | ForEach-Object Id`).split(/\s+/).filter(Boolean);
const stop = async () => {
  for (const id of mine())
    try {
      process.kill(Number(id));
    } catch {}
  for (let i = 0; i < 20 && mine().length; i++) await sleep(300);
};
/** Whether any window of the app shows on screen. */
const showing = () => ps(`@(Get-Process Citadel -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '${build}*' -and $_.MainWindowHandle -ne 0 }).Count`) !== '0';

async function connect() {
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
const input = (cmd) => new Promise((r) => (asked.push(r), mouse.stdin.write(`${cmd}\n`)));
/** The tray icon and what is round it, saved; its place, or null. */
async function icon(name) {
  const at = await input('tray ^Citadel');
  if (!/^\d/.test(at)) return (console.log('tray buttons:', await input('tray-list')), null);
  const [x, y, w, h] = at.split(' ').map(Number);
  if (name) await input(`shot ${path.join(shots, `${name}.png`)} ${x - 40} ${y - 8} ${w + 80} ${h + 16}`);
  return { x: Math.round(x + w / 2), y: Math.round(y + h / 2) };
}
/** Right-click the icon; the menu's items, its shot saved. PowerShell writes ’ as ', so match it with a dot. */
async function menu(name) {
  const at = await icon();
  if (!at) return 'no tray icon';
  await input(`rclick ${at.x} ${at.y}`);
  await sleep(900);
  const items = await input('menu');
  if (name) await input(`shot ${path.join(shots, `${name}.png`)} ${Math.max(0, at.x - 330)} ${Math.max(0, at.y - 420)} 500 470`);
  return items;
}
const pick = async (re) => {
  const got = await input(`menu-invoke ${re}`);
  await sleep(300);
  return got;
};

const CARD = `document.querySelector('#this-pc [role=status]')?.textContent`;
const runEntries = () => ps(`(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run').PSObject.Properties | Where-Object { "$($_.Value)" -like '*${path.basename(dir)}*' } | ForEach-Object { $_.Name + '=' + $_.Value }`);

/** One part; a failure in it leaves the rest to run. */
async function part(what, run) {
  try {
    await run();
  } catch (e) {
    check(false, `${what}: ${e.message}`);
    console.log('seen', await c?.ev(`location.href + ' ' + (document.getElementById('this-pc') ?? document.body).innerText.slice(0, 300)`).catch((x) => String(x)));
    await input(`shot ${path.join(shots, `failed-${what.replaceAll(' ', '-')}.png`)}`);
    await input('menu-close');
  }
}

let c;
let items = '';
try {
  launch();
  c = await connect();
  const cookie = cfg.cookie.replace(/^cc_session=/, '');
  await c.send('Network.setCookie', { name: 'cc_session', value: cookie, url: origin });

  // The card, with this PC's own row in the dev copy.
  await c.send('Page.navigate', { url: `${origin}/c/${cfg.route}/machines` });
  await c.until('the app bridge', `!!window.citadelDesktop?.thisPc`);
  const pc = JSON.parse(await c.ev(`window.citadelDesktop.thisPc().then((x) => JSON.stringify(x))`));
  console.log('this PC says', JSON.stringify(pc));
  check(Array.isArray(pc.names) && pc.host === os.hostname() && pc.memory.total === os.totalmem(), 'the app reads this PC: connection names, host, memory');
  const real = ps(`schtasks /query /fo csv /nh | Select-String 'Coordinator agent' | ForEach-Object { $_.Line }`);
  check(!real === !pc.names.length, `its connection names match the scheduled tasks (${pc.names.join(', ') || 'none'})`);
  if (!pc.names.length) {
    await c.until('the card', `${CARD} === 'Not connected yet'`);
    await c.shot('0-not-connected');
  }
  const name = pc.names[0] ?? 'rig-pc';
  const made = await c.ev(`(async () => {
    const ask = (url, method, body) => fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const all = await fetch('/api/machines').then((r) => r.json());
    const m = (all.machines ?? all).find((x) => x.name === ${JSON.stringify(name)}) ?? (await (await ask('/api/machines', 'POST', { name: ${JSON.stringify(name)} })).json()).machine;
    return (await ask('/api/machines/' + m.id + '/roles', 'PATCH', { role: 'turns', on: true })).status;
  })()`);
  check(made === 200, `the dev copy has a computer named ${name}, with Minion turns on (${made})`);
  // A dev copy takes no machine's connection, so the page is told this PC is connected; all else it reads is the server's.
  await c.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const mark = (x) => {
        if (x && typeof x === 'object') {
          if (x.name === ${JSON.stringify(name)} && 'online' in x) x.online = true;
          Object.values(x).forEach(mark);
        }
        return x;
      };
      const parse = JSON.parse;
      JSON.parse = (...a) => mark(parse(...a));
      const json = Response.prototype.json;
      Response.prototype.json = async function () { return mark(await json.call(this)); };
    })()`,
  });
  await c.ev(`location.reload()`);
  await sleep(1500);
  await c.until('the card', `!!${CARD}`);
  await sleep(6000);
  console.log('card:', await c.ev(`document.getElementById('this-pc').innerText.replace(/\\n+/g, ' | ')`));
  check(/\d+%/.test(await c.ev(`document.getElementById('this-pc-numbers').innerText`)), 'the card shows real CPU and memory');
  await c.shot('1-card');

  await part('dots', async () => {
    // Every dot, as the page can ask for them.
    for (const tone of ['ok', 'paused', 'needs', 'trouble']) {
      await c.ev(`window.citadelDesktop.trayState({ tone: '${tone}', word: 'Rig ${tone}', line: '', pause: null })`);
      await sleep(700);
      check(!!(await icon(`2-dot-${tone}`)), `the tray icon shows for ${tone}`);
    }
    await c.ev(`window.citadelDesktop.trayState({ tone: 'ok', word: 'Connected', line: 'Ready for work', pause: 'pause' })`);
    await sleep(500);
    items = await menu('3-menu');
    console.log('menu:', items);
    check(/Connected \| Ready for work.*Pause this PC.*For 1 hour.*Until 8 AM.*Until I resume.*Open Citadel.*Quit \(this PC stays connected\)/.test(items), 'the menu: state, pause choices, Open Citadel, Quit');
  });

  await part('tray pause', async () => {
    // Pause from the menu goes through the page to the server.
    console.log('picked:', await pick('For 1 hour'));
    await c.until('the card to say paused', `/^Paused until/.test(${CARD})`);
    check(true, `the menu's pause reached the card: ${await c.ev(CARD)}`);
    await c.shot('4-paused');
    items = await menu('5-menu-paused');
    check(/Paused until.*Resume now/.test(items), 'the menu then offers Resume now');
    await pick('Resume now');
    await c.until('the card to resume', `!/^Paused/.test(${CARD})`);
    check(true, 'Resume now in the menu resumes it');
  });

  await part('card pause', async () => {
    // The card's own buttons do the same.
    await c.ev(`[...document.querySelectorAll('#this-pc button')].find((b) => b.textContent === 'Until 8 AM').click()`);
    await c.until('the card to say paused', `/^Paused until .*8:00 AM/.test(${CARD})`);
    check(true, `the card's own button pauses too: ${await c.ev(CARD)}`);
    await c.ev(`[...document.querySelectorAll('#this-pc button')].find((b) => b.textContent === 'Resume now').click()`);
    await c.until('the card to resume', `!/^Paused/.test(${CARD})`);
  });

  await part('drop-out', async () => {
    // Citadel drops out under an open page: it stays up and the tray says why; with Tailscale signed out, the built-in page comes.
    await c.ev(`window.rigSame = true`);
    cut(true);
    const lost = async (re) => {
      for (const t0 = Date.now(); Date.now() - t0 < 70_000; await sleep(4000)) {
        const got = await menu();
        if (re.test(got)) return got;
        await input('menu-close');
      }
      return '';
    };
    items = await lost(/Can.t reach Citadel \| Citadel isn.t answering/);
    check(!!items && (await c.ev(`window.rigSame === true`)), 'dropped out under an open page: the tray says why, and the page stays');
    await input('menu-close');
    say('NeedsLogin');
    await c.until('the built-in page by itself', `document.getElementById('why')?.textContent === 'Tailscale is signed out on this PC'`, 60000);
    check(true, 'Tailscale signed out under an open page: the built-in page comes by itself');
    items = await menu('6-menu-signed-out');
    check(/Tailscale is signed out.*Open Tailscale/.test(items), 'the tray offers Open Tailscale');
    await input('menu-close');
    say('Running');
    cut(false);
    await c.until('Citadel again', `location.origin === ${JSON.stringify(origin)} && !!${CARD}`, 40000);
    check(true, 'and it comes back by itself');
  });

  say('Running');
  cut(false);
  await part('built-in page', async () => {
    // A load that finds nothing: the built-in page, each reason, and back by itself.
    cut(true);
    await c.send('Page.reload', {});
    const WHY = `document.getElementById('why')?.textContent`;
    await c.until('the built-in page', `location.protocol === 'file:' && ${WHY} === 'Citadel isn’t answering'`, 40000);
    check(true, 'Citadel not answering: the built-in page says so');
    await c.shot('7-citadel');
    items = await menu('7-menu-citadel');
    check(/Can.t reach Citadel \| Citadel isn.t answering/.test(items), `the tray says so too (${items.slice(0, 60)})`);
    await input('menu-close');
    for (const [state, want] of [
      ['NeedsLogin', 'Tailscale is signed out on this PC'],
      ['Stopped', 'Tailscale is off on this PC'],
    ]) {
      say(state);
      await c.until(want, `${WHY} === ${JSON.stringify(want)}`);
      check(true, `${state}: ${want}`);
      await c.shot(`8-${state}`);
    }
    await c.ev(`document.getElementById('tail').click()`);
    for (let i = 0; i < 20 && !existsSync(path.join(tail, 'opened')); i++) await sleep(250);
    check(existsSync(path.join(tail, 'opened')), 'Open Tailscale opens it');
    check((await c.ev(`window.citadelDesktop.thisPc()`)) === null, 'the built-in page can’t ask for the PC’s details');
    say('Running');
    cut(false);
    await c.until('Citadel again', `location.origin === ${JSON.stringify(origin)} && !!${CARD}`, 40000);
    check(true, 'it comes back by itself, to the page it was on');
  });

  say('Running');
  cut(false);
  await part('start with Windows', async () => {
    await c.until('Citadel again', `!!${CARD}`, 40000);
    // Start with Windows: the real switch, the Run entry, and what that entry starts.
    check(!runEntries(), 'Start with Windows is off at first');
    check(await c.ev(`!document.getElementById('this-pc-start').checked`), 'its tickbox is unticked');
    await c.ev(`document.getElementById('this-pc-start').click()`);
    await sleep(1500);
    const entry = runEntries();
    console.log('run entry:', entry);
    check(entry.toLowerCase().includes(launcher.toLowerCase()) && /--tray-restart/.test(entry), 'ticked: Windows starts the launcher, hidden');
    await c.ev(`location.reload()`);
    await sleep(1500);
    await c.until('the tickbox still ticked', `document.getElementById('this-pc-start')?.checked`);
    check(true, 'still ticked after a reload');
    await c.shot('9-start-on');
    c.close();
    await stop();
    launch('--tray-restart');
    c = await connect();
    await c.until('the page', `!!document.body`);
    await sleep(3000);
    check(!showing(), 'started that way, no window shows');
    check(!!(await icon()), 'and its tray icon is there');
    await c.until('the bridge', `!!window.citadelDesktop?.startWithWindows`);
    await c.ev(`window.citadelDesktop.startWithWindows(false)`);
    await sleep(1000);
    check(!runEntries(), 'switched off: the Run entry is gone');
    items = await menu();
    await pick('^Quit');
    for (let i = 0; i < 20 && mine().length; i++) await sleep(500);
    check(!mine().length, 'Quit in the menu ends the app and its launcher');
  });
} catch (e) {
  console.log(`FAIL ${e.message}`);
  failed++;
  console.log('seen', await c?.ev(`location.href + ' ' + document.body.innerText.slice(0, 400)`).catch((x) => String(x)));
  await input(`shot ${path.join(shots, 'failed.png')}`);
}

c?.close();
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
