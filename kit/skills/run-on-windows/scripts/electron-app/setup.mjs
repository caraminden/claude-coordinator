// The desktop app's Set up this PC (#3038), end to end on real Windows: the packed app's button runs the real setup script, which
// gets Node, joins, and starts the real agent as its own scheduled task, from a home folder of the rig's own (USERPROFILE) under a
// throwaway name. A No to Windows and Try again, the restart WSL needs, and the run at the next sign-in.
// The box is left as it was, so these are stand-ins, and only those: the admin part (the real one would point this box's own
// CI runner elsewhere) and its Yes (it runs without asking: no rig can answer Windows' own prompt), a No (the script is given a program that isn't there), WSL's list of disks (an empty one), and the restart.
// A dev copy takes no machine's connection, so a stand-in here serves the script, the join and the connection (wco/rig.ts up).
//   node setup.mjs <config URL from rig.ts up's box line>
// Prints PASS/FAIL lines (exit 1 on a FAIL); shots land in companion-rig\ in the checkout (fetch_file reads them).
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { appDir, cfg, check, connect, finish, input, launch, menu, origin, own, ps, repo, shots, sleep, stop } from './app-rig.mjs';

const { lendScript } = await import(new URL(`file:///${repo.replaceAll('\\', '/')}/src/routes/machine-lend.ts`));

const name = `setup-rig-${randomBytes(3).toString('hex')}`;
const secret = randomBytes(33).toString('base64url').slice(0, 43);
const home = mkdtempSync(path.join(os.tmpdir(), 'citadel-setup-home-'));
const files = path.join(home, 'coordinator-agent');
const task = `Coordinator agent (${name})`;
const uptime = path.join(home, 'uptime.txt');
const restarts = path.join(home, 'restarts.txt');
const RUNONCE = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce';
const runOnce = () => ps(`(Get-ItemProperty '${RUNONCE}' -ErrorAction SilentlyContinue).'Citadel lend'`);

/** Text with `from` swapped for `to`; a rig that swapped nothing would touch the box itself. */
const swap = (text, from, to) => {
  if (!text.includes(from)) throw new Error(`the rig's stand-in fits nothing: ${from}`);
  return text.replaceAll(from, () => to);
};
const patch = (file, ...swaps) =>
  writeFileSync(
    path.join(appDir, file),
    swaps.reduce((t, [a, b]) => swap(t, a, b), readFileSync(path.join(appDir, file), 'utf8')),
  );
const js = JSON.stringify;
// The app sees a PC of the rig's name with only the rig's own connection, and its restart is a note in a file.
patch('this-pc.cjs', ['done(connectionNames(out))', `done(connectionNames(out).filter((n) => n === ${js(name)}))`], ['host: os.hostname()', `host: ${js(name)}`], ["execFile(system('shutdown.exe'), ['/r', '/t', '0']", `execFile(system('cmd.exe'), ['/c', 'echo restart>>' + ${js(restarts)}]`]);
patch('main.cjs', ['upFor: os.uptime() * 1000', `upFor: Number(require('node:fs').readFileSync(${js(uptime)}, 'utf8'))`]);
writeFileSync(uptime, '3600000');

// ---------- the machines' address ----------
const admin = `param([string]$CitadelUrl, [string]$Node, [string]$AgentDir, [string]$MachineToken, [string]$PersonSid)
'{"git":"here","runner":"installed","wsl":"installed","boot":"added","testbox":"","restart":true,"why":{}}' | Set-Content -Encoding UTF8 (Join-Path $AgentDir 'lend-admin.json')
"elevated: $(([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole('Administrators'))" | Set-Content (Join-Path $AgentDir 'admin-ran.txt')`;
const script = async (o) => swap(swap(await lendScript({ url, ...o }), 'CurrentVersion\\Lxss', 'CurrentVersion\\Lxss-setup-rig'), "FilePath = 'powershell.exe'; Verb = 'RunAs'", "FilePath = 'powershell.exe'");
let cookie = '';
let id = 0;
let connects = 0;
let on = false;
let joins = 0;
let progress = null;
const body = async (req) => JSON.parse(Buffer.concat(await req.toArray()).toString('utf8') || '{}');
const machines = http.createServer(async (req, res) => {
  const at = new URL(req.url, 'http://x').pathname;
  const json = (status, x) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(x));
  if (at === '/lend/ping') return res.end('ok');
  if (at === '/lend/admin.ps1') return res.end(admin);
  if (at === `/lend/pc/${name}/resume`) return res.end(await script({ machine: name, machineId: id, resume: true }));
  if (at === '/machine-testbox-agent.mjs') return res.end('export const watchTestBox = () => {}; export const watchBoxScripts = () => {};');
  if (/^\/[a-z-]+\.mjs$/.test(at)) return res.end(readFileSync(path.join(repo, 'public', at)));
  if (at === '/api/machines/join') {
    joins++;
    // As the live app does, the row belongs to whoever is signed in to the app: here the dev copy makes it, on that sign-in.
    const made = await fetch(`http://${cfg.upstream}/api/machines`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
    id = (await made.json()).machine?.id ?? 0;
    return id ? json(201, { machine: id, name, token: `ccm_${id}_${secret}` }) : json(500, { error: 'the dev copy made no row' });
  }
  if (req.headers.authorization !== `Bearer ccm_${id}_${secret}`) return res.writeHead(401).end();
  if (at === '/api/machines/lend') {
    const p = await body(req);
    progress = { steps: p.steps, done: !!p.done, resume: !!p.resume, update: !!p.update, at: Date.now() };
    return json(202, { resumed: [] });
  }
  if (at !== '/api/machines/connect') return req.resume().on('end', () => json(200, {}));
  connects++;
  on = true;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ hello: name })}\n\n`);
  const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
  res.on('close', () => clearInterval(ping));
});
const url = await new Promise((r) => machines.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${machines.address().port}`)));

const asked = [];
own.answer = async (request) => {
  const at = /^GET \/c(\/api\/\S+) /.exec(request)?.[1];
  if (id && at === `/api/machines/${id}/lend`) return { status: 200, body: JSON.stringify({ agent_url: url, name, progress }) };
  const who = /^\/api\/connection\/([^/]+)\/setup$/.exec(at ?? '')?.[1];
  if (!who) return null;
  asked.push(who);
  cookie = /^cookie: (.*)$/im.exec(request)?.[1] ?? '';
  const text = await script(who === name ? { app: true, machine: name, machineId: id } : { app: true, code: who });
  // The first run's No: Windows starts nothing, which is what the script sees when someone presses No.
  return { status: 200, body: asked.length === 1 ? swap(text, "FilePath = 'powershell.exe'", "FilePath = 'C:\\setup-rig\\no.exe'") : text };
};

const procs = () => ps(`Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -like '*machine-agent-${name}.log*' | ForEach-Object ProcessId`).split(/\s+/).filter(Boolean).map(Number);

let c;
const card = () => c.ev(`document.getElementById('this-pc')?.innerText`);
const says = async (what, re, ms) => {
  await c.until(what, `${re}.test(document.getElementById('this-pc')?.innerText ?? '')`, ms);
  return card();
};
const press = (label) => c.ev(`[...document.querySelectorAll('#this-pc button')].find((b) => b.textContent === ${js(label)}).click()`);
/** Start the app and open Machines, as whoever the dev copy knows. The page is told whether this PC is connected; the rest is the server's. */
async function open() {
  launch([], { USERPROFILE: home });
  c = await connect();
  await c.send('Network.setCookie', { name: 'cc_session', value: cfg.cookie.replace(/^cc_session=/, ''), url: origin });
  await c.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      window.on = ${on};
      const mark = (x) => {
        if (x && typeof x === 'object') {
          if (x.name === ${js(name)} && 'online' in x) Object.assign(x, { online: window.on, last_seen_at: window.on ? Date.now() : x.last_seen_at });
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
  await c.until('the app bridge', `!!window.citadelDesktop?.setupPc && !!document.getElementById('this-pc')`);
}
/** Follow a run that began after `last` to its end: the steps the card showed, a shot of each on the way. */
async function follow(shot, last) {
  const seen = [];
  for (const t0 = Date.now(); Date.now() - t0 < 300_000; await sleep(150)) {
    // The connection is up: the page hears it from the dev copy's own live update of the row.
    if (on && !(await c.ev('window.on'))) await c.ev(`(window.on = true, fetch('/api/machines/${id}/roles', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{"role":"turns","on":false}' }).then((r) => r.status))`);
    const at = await c.ev(`document.querySelector('.this-pc-steps [aria-current]')?.textContent`);
    if (at && at !== seen.at(-1)) seen.push(at), await c.shot(`${shot}-${seen.length}`);
    const run = JSON.parse(await c.ev(`window.citadelDesktop.thisPc().then((x) => JSON.stringify(x.fix))`));
    if (run && run.at !== last?.at && run.state !== 'running') return { ...run, seen };
  }
  throw new Error('the run never ended');
}

// What a run that was cut off left: its task, its agent, its line for the next sign-in and its home, by the names only this rig gives.
const old = ps(`Get-ScheduledTask | Where-Object TaskName -like 'Coordinator agent (setup-rig-*' | ForEach-Object { $_.TaskName; Stop-ScheduledTask $_.TaskName; Unregister-ScheduledTask $_.TaskName -Confirm:$false }
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -like '*machine-agent-setup-rig-*' | ForEach-Object { "process $($_.ProcessId)"; Stop-Process -Force -Id $_.ProcessId -ErrorAction SilentlyContinue }; exit 0`);
if (runOnce().includes('citadel-setup-home-')) ps(`Remove-ItemProperty '${RUNONCE}' -Name 'Citadel lend'`);
const homes = readdirSync(os.tmpdir()).filter((d) => d.startsWith('citadel-setup-home-') && path.join(os.tmpdir(), d) !== home);
for (const d of homes) rmSync(path.join(os.tmpdir(), d), { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
if (old || homes.length) console.log('cleared from an earlier run:', old.replaceAll(/\s*\n/g, ', '), homes.join(' '));

try {
  if (runOnce()) throw new Error('this box waits on a setup of its own at its next sign-in: the rig would write over it');
  console.log('this shell is', ps(`if (([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole('Administrators')) { 'elevated' } else { 'not elevated' }`));

  await open();
  await says('the offer', /Not connected yet/);
  check(/Set up this PC/.test(await card()), 'a PC with no connection is offered Set up this PC');
  await c.shot('setup-0-offer');

  await press('Set up this PC');
  let run = await follow('setup-1');
  check(joins === 1 && /^cj_/.test(asked[0]), `the button took a join code, and the script joined with it once (${joins})`);
  check(run.seen.length >= 3, `each step showed as it ran: ${run.seen.join(' > ')}`);
  check(connects >= 1 && procs().length >= 2, `the real agent runs from its own task and is connected (${connects}, ${procs().length} processes)`);
  check(ps(`(Get-ScheduledTask -TaskName '${task}').State`) === 'Running', 'its task is on and running');
  check(run.state === 'failed', `a No ends it: ${run.why}`);
  const no = await says('the No', /Windows asked for a Yes and didn.t get one/);
  check(/Try again/.test(no) && /connected/i.test(no), `the card says so, with Try again: ${js(no.slice(0, 260))}`);
  await c.shot('setup-2-no');
  const mine = JSON.parse(await c.ev(`Promise.all([fetch('/api/machines').then((r) => r.json()), fetch('/api/me').then((r) => r.json())]).then(([m, me]) => JSON.stringify({ rows: (m.machines ?? m).filter((x) => x.name === ${js(name)}).map((x) => x.owner_id), me: me.id }))`));
  check(mine.rows.length === 1 && mine.rows[0] === mine.me, `one row on the Machines page, owned by who is signed in to the app (${js(mine)})`);

  await press('Try again');
  run = await follow('setup-3', run);
  check(asked[1] === name && joins === 1, 'Try again carries on with the connection it has: no second code, no second PC');
  check(run.state === 'done' && run.steps.at(-1).key === 'restart', `it went on to the end, which is a restart (${run.state} ${run.why}; ${run.steps.map((s) => s.key).join(' ')})`);
  console.log('the admin part ran', readFileSync(path.join(files, 'admin-ran.txt'), 'utf8').trim());
  const almost = await says('the restart', /Almost there/);
  check(/Restart now/.test(almost) && /Later/.test(almost), 'the card offers Restart now and Later');
  await c.shot('setup-4-restart');
  await press('Later');
  await says('Later', /tray icon keeps a note/);
  const items = await menu('setup-tray');
  check(/Almost there/.test(items), `the tray keeps the note (${items})`);
  await input('menu-close');
  await press('Restart now');
  for (let i = 0; i < 40; i++) {
    try {
      if (readFileSync(restarts, 'utf8')) break;
    } catch {}
    await sleep(250);
  }
  check(/restart/.test(readFileSync(restarts, 'utf8')), 'Restart now asks Windows for the restart');

  const log = await c.ev(`window.citadelDesktop.pcLog(${js(name)})`);
  check(/Connected to /.test(log) && /Setup:/.test(log) && !log.includes(secret), 'Show the log has the connection’s own log and what the setup did, no token');

  // The next sign-in: Windows runs the line the setup left, and the app starts on a PC that is just up.
  const line = runOnce();
  check(line.includes(path.join(files, 'lend.ps1')), 'the line for the next sign-in is in place');
  c.close();
  await stop();
  writeFileSync(uptime, '5000');
  await open();
  await says('carrying on', /Carrying on after the restart/);
  await c.shot('setup-5-carry');
  check(true, 'after the restart the card says it carries on');
  // Not the sync call: the script's own calls are answered by this process.
  let out = '';
  const again = spawn(
    'powershell.exe',
    line
      .replace(/^powershell\.exe /, '')
      .match(/"[^"]*"|\S+/g)
      .map((a) => a.replaceAll('"', '')),
    { env: { ...process.env, USERPROFILE: home }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  for (const s of [again.stdout, again.stderr]) s.on('data', (d) => (out += d));
  const left = await Promise.race([new Promise((r) => again.on('close', r)), sleep(120_000).then(() => 'still running')]);
  check(progress.resume && progress.done && progress.steps.at(-1).key === 'done', `the run at sign-in finished (${left}; ${progress.steps.map((s) => `${s.key} ${s.state}`).join(', ')})`);
  if (left) console.log(out.replaceAll(secret, '...'));
  const end = await says('the end', /^New\n.*Connected/, 60_000); // the dev copy's row has no roles on; the live one's set themselves up here
  check(!/Set up this PC|Restart now/.test(end), `the card is an ordinary connected PC's: ${js(end.slice(0, 120))}`);
  await c.shot('setup-6-connected');
} catch (e) {
  check(false, e.message);
  console.log('seen', await c?.ev(`location.href + ' ' + (document.getElementById('this-pc') ?? document.body).innerText.slice(0, 600)`).catch(String));
  console.log('asked', asked.length, 'joins', joins, 'connects', connects, js(progress));
  await input(`shot ${path.join(shots, 'failed.png')}`);
}
c?.close();
await stop();
ps(`Get-ScheduledTask -TaskName '${task}', '${task} at boot' -ErrorAction SilentlyContinue | ForEach-Object { Stop-ScheduledTask $_.TaskName; Unregister-ScheduledTask $_.TaskName -Confirm:$false }; exit 0`);
if (runOnce().includes(home)) ps(`Remove-ItemProperty '${RUNONCE}' -Name 'Citadel lend'`);
for (const pid of procs()) spawnSync('taskkill.exe', ['/f', '/pid', String(pid)]);
await sleep(1000);
check(ps(`@(Get-ScheduledTask -TaskName '*${name}*' -ErrorAction SilentlyContinue).Count`) === '0' && !procs().length && !runOnce(), 'nothing of the rig is left on the box');
machines.closeAllConnections();
machines.close();
try {
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
} catch (e) {
  console.log('left', home, e.code);
}
await finish();
