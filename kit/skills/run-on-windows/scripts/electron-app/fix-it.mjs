// The desktop app's Fix it (#3036), end to end on real Windows: an agent of the rig's own, run by its own scheduled task from its
// own home folder (USERPROFILE), is broken three ways (its task switched off, the agent hung, its file damaged) and the button
// or the tray puts each right; then a fix that fails and is tried again, and no Fix it while Citadel is out of reach.
// The box's own agent is never touched. A dev copy takes no machine's connection and refuses the script, so a stand-in here
// serves the real one (lendScript), its files and the connection; all else the app reads is the dev copy's (wco/rig.ts up).
//   node fix-it.mjs <config URL from rig.ts up's box line>
// Prints PASS/FAIL lines (exit 1 on a FAIL); shots land in companion-rig\ in the checkout (fetch_file reads them).
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { cfg, check, connect, cut, finish, input, launch, menu, origin, own, pick, ps, repo, shots, sleep } from './app-rig.mjs';

const { lendScript } = await import(new URL(`file:///${repo.replaceAll('\\', '/')}/src/routes/machine-lend.ts`));
const { machineSetupWindows } = await import(new URL(`file:///${repo.replaceAll('\\', '/')}/public/machine-setup.js`));

const name = `fix-rig-${randomBytes(3).toString('hex')}`;
const token = `ccm_999999_${randomBytes(33).toString('base64url').slice(0, 43)}`;
const home = mkdtempSync(path.join(os.tmpdir(), 'citadel-fix-home-'));
const files = path.join(home, 'coordinator-agent');
const task = `Coordinator agent (${name})`;

// ---------- the machines' address ----------
let connects = 0;
let broken = false;
const machines = http.createServer((req, res) => {
  const at = new URL(req.url, 'http://x').pathname;
  if (/^\/machine-(agent|boot-task)\.mjs$/.test(at)) return broken ? res.writeHead(503).end() : res.end(readFileSync(path.join(repo, 'public', at)));
  // The parts it takes at start. The test box one does nothing here: the real one looks after this box's own scripts.
  if (at === '/machine-testbox-agent.mjs') return res.end('export const watchTestBox = () => {}; export const watchBoxScripts = () => {};');
  if (/^\/[a-z-]+\.mjs$/.test(at)) return res.end(readFileSync(path.join(repo, 'public', at)));
  if (at !== '/api/machines/connect') return req.resume().on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end('{}'));
  if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end();
  connects++;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ hello: name })}\n\n`);
  const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
  res.on('close', () => clearInterval(ping));
});
const url = await new Promise((r) => machines.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${machines.address().port}`)));

let signedIn = null;
own.answer = async (request) => {
  if (!request.startsWith(`GET /c/api/connection/${name}/fix `)) return null;
  // The real route is for signed-in people only: the dev copy says whether the app's fetch carried the window's sign-in.
  const cookie = /^cookie: (.*)$/im.exec(request)?.[1] ?? '';
  signedIn = (await fetch(`http://${cfg.upstream}/api/machines`, { headers: { cookie } })).status;
  return { status: 200, body: await lendScript({ url, machine: name, fix: true }) };
};

// ---------- the agent ----------
const procs = () => ps(`Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -like '*machine-agent-${name}.log*' | ForEach-Object ProcessId`).split(/\s+/).filter(Boolean).map(Number);
const kill = () => {
  for (const id of procs())
    try {
      process.kill(id);
    } catch {}
};
const halt = () => (ps(`Stop-ScheduledTask -TaskName '${task}' -ErrorAction SilentlyContinue`), kill());
const breaks = {
  'a task switched off': () => (ps(`Disable-ScheduledTask -TaskName '${task}' | Out-Null`), halt()),
  'a hung agent': () => ps(`Add-Type -Namespace W -Name N -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(System.IntPtr h);'; ${JSON.stringify(procs()).slice(1, -1)} | ForEach-Object { [W.N]::NtSuspendProcess((Get-Process -Id $_).Handle) }`),
  'a damaged agent file': () => (halt(), writeFileSync(path.join(files, 'machine-agent.mjs'), 'const { = half a file')),
};

const CARD = `document.querySelector('#this-pc [role=status]')?.textContent`;
let c;
try {
  console.log('this shell is', ps(`if (([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole('Administrators')) { 'elevated' } else { 'not elevated' }`));
  // Not the sync call: the setup downloads from the server above, which this process has to answer.
  const setup = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', machineSetupWindows(url, name, token)], { env: { ...process.env, USERPROFILE: home }, timeout: 120_000 });
  for (let i = 0; i < 60 && !connects; i++) await sleep(500);
  const up = connects === 1 && procs().length >= 2;
  check(up, `the rig's own agent, ${name}, runs and is connected (${connects}, ${procs().length} processes)`);
  if (!up) {
    const last = ps(
      `(Get-ScheduledTask -TaskName '${task}').State; (Get-ScheduledTaskInfo -TaskName '${task}').LastTaskResult; Get-CimInstance Win32_Process -Filter "Name='node.exe' or Name='conhost.exe'" | Where-Object CommandLine -like '*${name}*' | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $("$($_.CommandLine)" -replace 'ccm_\\S+', 'ccm_...')" }`,
    );
    let log = 'no log';
    try {
      log = readFileSync(path.join(files, `machine-agent-${name}.log`), 'utf8');
    } catch {}
    console.log([setup.stdout, setup.stderr, last, log].join('\n---\n').replaceAll(token, 'ccm_...'));
    throw new Error('no agent to break');
  }

  launch([], { USERPROFILE: home });
  c = await connect();
  await c.send('Network.setCookie', { name: 'cc_session', value: cfg.cookie.replace(/^cc_session=/, ''), url: origin });
  // The page is told whether this PC is connected (window.on) and when it was last seen; all else it reads is the server's.
  await c.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      window.on = false;
      window.seen = Date.now() - 60000;
      const mark = (x) => {
        if (x && typeof x === 'object') {
          if (x.name === ${JSON.stringify(name)} && 'online' in x) Object.assign(x, { online: window.on, last_seen_at: window.seen });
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
  await c.send('Page.navigate', { url: `${origin}/c/${cfg.route}/machines` });
  await c.until('the app bridge', `!!window.citadelDesktop?.fixPc`);
  const made = await c.ev(`(async () => {
    window.ask = (url, method, body) => fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    window.pcId = (await (await ask('/api/machines', 'POST', { name: ${JSON.stringify(name)} })).json()).machine.id;
    return pcId;
  })()`);
  check(made > 0, `the dev copy has a computer named ${name}`);
  /** What the page hears of this PC, brought by the dev copy's own live update of its row. */
  let role = false;
  const heard = (on, seenAgo) => c.ev(`(window.on = ${on}, window.seen = Date.now() - ${seenAgo}, ask('/api/machines/' + (window.pcId ?? ${made}) + '/roles', 'PATCH', { role: 'turns', on: ${(role = !role)} }).then((r) => r.status))`);
  await c.ev(`location.reload()`);
  await c.until('the page again', `!!window.citadelDesktop?.fixPc && !!${CARD}`);
  await c.ev(`(window.ask = (url, method, body) => fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), 1)`);

  await heard(false, 60_000);
  await c.until('the wait', `document.getElementById('this-pc').innerText.includes('every 5 minutes')`);
  check(!(await c.ev(`!!document.getElementById('this-pc-fix')`)), 'when it has just dropped, the card says it tries again by itself every 5 minutes, with no Fix it');
  check(!/Fix it/.test(await menu()), 'nor has the tray');
  await input('menu-close');
  await c.shot('fix-0-wait');

  // For a minute after a fix the card still shows its steps, waiting for Citadel to see the PC: Fix it comes back after that.
  const offered = () => c.until('Fix it', `!!document.getElementById('this-pc-fix')`, 150_000);
  let turn = 0;
  for (const [what, make] of Object.entries(breaks)) {
    const tray = turn++ === 1; // the hung one, from the tray
    try {
      make();
      await sleep(1000);
      const before = connects;
      const old = procs();
      await heard(false, 6 * 60_000);
      await offered();
      if (turn === 1) await c.shot('fix-1-offer');
      if (tray) {
        const items = await menu('fix-tray');
        check(/Fix it/.test(items), `${what}: the tray menu offers Fix it (${items})`);
        await pick('^Fix it');
      } else await c.ev(`document.getElementById('this-pc-fix').click()`);
      await c.until('the steps', `!!document.querySelector('.this-pc-steps')`, 10_000);
      const steps = new Set();
      for (const t0 = Date.now(); Date.now() - t0 < 240_000; await sleep(150)) {
        const at = await c.ev(`document.querySelector('.this-pc-steps [aria-current]')?.textContent`);
        if (at && !steps.has(at)) steps.add(at), turn === 1 && (await c.shot(`fix-2-step-${steps.size}`));
        const state = await c.ev(`window.citadelDesktop.thisPc().then((x) => x.fix?.state)`);
        if (state !== 'running') break;
      }
      const run = JSON.parse(await c.ev(`window.citadelDesktop.thisPc().then((x) => JSON.stringify(x.fix))`));
      const now = procs();
      check(run.state === 'done' && connects > before, `${what}: fixed, the agent connected again (${run.state} ${run.why}; steps ${[...steps].join(' > ')})`);
      check(now.length >= 2 && !now.some((id) => old.includes(id)), `${what}: nothing of the old agent is left (${old.join(' ')} -> ${now.join(' ')})`);
      check(ps(`(Get-ScheduledTask -TaskName '${task}').State`) === 'Running', `${what}: its task is on and running`);
      check(readFileSync(path.join(files, 'machine-agent.mjs'), 'utf8') === readFileSync(path.join(repo, 'public', 'machine-agent.mjs'), 'utf8'), `${what}: a fresh copy of the agent is in place`);
      await heard(true, 0);
      await c.until('Connected again', `${CARD} === 'Connected again'`);
      if (turn === 1) await c.shot('fix-3-again');
      check(true, `${what}: the card says Connected again`);
    } catch (e) {
      check(false, `${what}: ${e.message}`);
      console.log('seen', await c.ev(`document.getElementById('this-pc')?.innerText.slice(0, 500)`).catch(String));
      await input(`shot ${path.join(shots, `failed-${turn}.png`)}`);
      await input('menu-close');
    }
  }
  check(signedIn === 200, `the app's fetch of the script is signed in as the window is (${signedIn})`);

  // A fix that fails: the new copy can't be had, and the old agent is left as it was.
  const kept = procs();
  broken = true;
  await heard(false, 6 * 60_000);
  await offered();
  await c.ev(`document.getElementById('this-pc-fix').click()`);
  await c.until('the failure', `document.getElementById('this-pc-fix')?.textContent === 'Try again'`, 60_000);
  const said = await c.ev(`document.getElementById('this-pc').innerText`);
  check(/A download broke off .* Try again in a minute\./.test(said), `a fix that fails says why: ${JSON.stringify(said)}`);
  check(kept.length >= 2 && kept.every((id) => procs().includes(id)), 'and leaves the old agent running');
  await c.ev(`document.getElementById('this-pc-log').click()`);
  await c.until('the log', `!!document.querySelector('.this-pc-log')`);
  const log = await c.ev(`document.querySelector('.this-pc-log').textContent`);
  check(/Connected to /.test(log) && /Fix it:/.test(log) && !log.includes(token), 'Show the log: the connection’s own log and what Fix it did, no token');
  await c.shot('fix-4-failed');
  broken = false;
  const before = connects;
  await c.ev(`document.getElementById('this-pc-fix').click()`);
  for (let i = 0; i < 240 && connects === before; i++) await sleep(500);
  check(connects > before, 'Try again works');
  await c.until('the end', `window.citadelDesktop.thisPc().then((x) => x.fix?.state === 'done')`, 60_000);

  // Citadel itself out of reach: the built-in page and the tray offer no Fix it.
  await heard(false, 6 * 60_000);
  cut(true);
  await c.ev(`location.reload()`).catch(() => {});
  await c.until('the built-in page', `location.protocol === 'file:'`, 60_000);
  check(!/Fix it/.test(await c.ev(`document.body.innerText`)), `out of reach, the built-in page offers no Fix it: ${JSON.stringify(await c.ev(`document.body.innerText.slice(0, 200)`))}`);
  check(!/Fix it/.test(await menu('fix-out-of-reach')), 'nor does the tray');
} catch (e) {
  check(false, e.message);
  console.log('seen', await c?.ev(`location.href + ' ' + (document.getElementById('this-pc') ?? document.body).innerText.slice(0, 400)`).catch(String));
  await input(`shot ${path.join(shots, 'failed.png')}`);
}
c?.close();
ps(`Get-ScheduledTask -TaskName '${task}' -ErrorAction SilentlyContinue | Stop-ScheduledTask; Get-ScheduledTask -TaskName '${task}' -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false`);
kill();
await sleep(1000);
rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 1000 });
console.log(`left behind: ${procs().length} processes, task ${ps(`Get-ScheduledTask -TaskName '${task}' -ErrorAction SilentlyContinue | ForEach-Object TaskName; exit 0`) || 'gone'}`);
machines.closeAllConnections();
machines.close();
await finish();
