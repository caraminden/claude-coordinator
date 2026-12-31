// The lend paste (friends' PCs F8): the one line, the script it fetches, and its word on each step. The script runs here in
// pwsh with Windows' commands stood in for, so its steps are checked as they run, not only as text.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { lendLine, machineRelinkWindows } from '../public/machine-setup.js';
import { HttpError } from '../src/http.ts';
import { AGENT_TASK, atWork, cleanLend, lendScript, resumes } from '../src/routes/machine-lend.ts';

const { stepOf } = createRequire(import.meta.url)('../desktop/connect-script.cjs');
const dir = mkdtempSync(join(tmpdir(), 'machine-lend-'));
// timing-ok: own temp dir
after(() => rmSync(dir, { recursive: true, force: true }));
const hasPwsh = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0;
const skip = hasPwsh ? false : 'no pwsh on PATH';
const URL_ = 'http://perigee.example.ts.net:8574';
const TOKEN = `ccm_7_${'a'.repeat(43)}`;

/** pwsh's parser on `text`: its errors, none for a script that parses. */
function parseErrors(text: string): string[] {
  const f = join(dir, `parse-${Math.random().toString(36).slice(2)}.ps1`);
  writeFileSync(f, text);
  const r = spawnSync('pwsh', ['-NoProfile', '-Command', `$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${f}', [ref]$null, [ref]$e); $e | ForEach-Object { $_.Message }`], { encoding: 'utf8' });
  return r.stdout.split('\n').filter(Boolean);
}

test('the served script fills its header, holds the agent task lines in place of its marker, and is plain ASCII', async () => {
  const s = await lendScript({ url: URL_, code: 'cj_ABCDEFGHJKLM', node: 'v24.11.1' });
  assert.match(s, /^\$CitadelUrl = 'http:\/\/perigee\.example\.ts\.net:8574'\r\n\$JoinCode = 'cj_ABCDEFGHJKLM'\r\n\$Machine = ''\r\n\$MachineId = 0\r\n\$NodeVersion = 'v24\.11\.1'\r\n\$Resume = \$false\r\n/);
  assert.ok(!s.includes(AGENT_TASK));
  assert.ok(s.includes(machineRelinkWindows(URL_).replace(/\r?\n/g, '\r\n')));
  // Windows PowerShell 5.1 reads it in the system code page: a curly quote or an ellipsis would break it.
  assert.ok(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(s), 'plain ASCII');
  const u = await lendScript({ url: URL_, machine: 'sams-pc', resume: true, node: 'v24.11.1' });
  assert.match(u, /\$JoinCode = ''\r\n\$Machine = 'sams-pc'\r\n\$MachineId = 0\r\n.*\r\n\$Resume = \$true\r\n/);
  await assert.rejects(lendScript({ url: "http://x'; rm -r /", code: null }), /isn't one the script can hold/);
});

test('the served script and its admin step parse in PowerShell', { skip }, async () => {
  assert.deepEqual(parseErrors(await lendScript({ url: URL_, code: 'cj_ABCDEFGHJKLM' })), []);
  assert.deepEqual(parseErrors(readFileSync(join(import.meta.dirname, '..', 'tools', 'lend', 'lend-admin.ps1'), 'utf8')), []);
  assert.deepEqual(parseErrors(lendLine(URL_, '/lend/cj_ABCDEFGHJKLM')), []);
});

test("the one line, on a PC that can't reach Citadel, says to install Tailscale instead of a raw error", { skip, timeout: 60_000 }, () => {
  const r = spawnSync('pwsh', ['-NoProfile', '-Command', lendLine('http://127.0.0.1:9', '/lend/cj_ABCDEFGHJKLM')], { encoding: 'utf8', timeout: 50_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /This PC isn't on Citadel's network yet: install Tailscale from https:\/\/tailscale\.com\/download\/windows/);
  assert.equal(r.stderr.trim(), '');
});

test('the one line, when Citadel answers with an error, says to try again rather than to install Tailscale', { skip, timeout: 60_000 }, async () => {
  const server = createServer((_req, res) => {
    res.writeHead(503);
    res.end('busy');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const port = (server.address() as { port: number }).port;
    const r = await new Promise<{ status: number | null; out: string; err: string }>((done) => {
      const p = spawn('pwsh', ['-NoProfile', '-Command', lendLine(`http://127.0.0.1:${port}`, '/lend/cj_ABCDEFGHJKLM')]);
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      p.on('close', (status) => done({ status, out, err }));
    });
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /Citadel answered 503: try again in a minute\./);
    assert.doesNotMatch(r.out, /Tailscale/);
  } finally {
    server.close();
  }
});

test('the one line runs what Citadel serves', { skip, timeout: 60_000 }, async () => {
  const server = createServer((req, res) => res.end(req.url === '/lend/cj_ABCDEFGHJKLM' ? "Write-Output 'ran the paste'" : 'nope'));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const port = (server.address() as { port: number }).port;
    const r = await new Promise<{ status: number | null; out: string }>((done) => {
      const p = spawn('pwsh', ['-NoProfile', '-Command', lendLine(`http://127.0.0.1:${port}`, '/lend/cj_ABCDEFGHJKLM')]);
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.on('close', (status) => done({ status, out }));
    });
    assert.equal(r.status, 0);
    assert.match(r.out, /ran the paste/);
  } finally {
    server.close();
  }
});

/**
 * Runs the paste in pwsh with Windows' own commands stood in for: curl.exe writes a stub file, Get-ScheduledTask answers
 * with an agent's task holding TOKEN, Start-Process (the UAC prompt) writes the admin step's result, and
 * Invoke-RestMethod keeps what it would post. Returns each post's body and the admin step's arguments.
 */
async function runPaste(o: { code?: string; machine?: string; machineId?: number; admin?: Record<string, unknown> | 'no'; agentSays?: string; wslMissing?: boolean; fix?: 'closes' | 'stuck'; cut?: boolean; denied?: boolean; app?: boolean }) {
  const home = mkdtempSync(join(dir, 'home-'));
  const node = join(home, 'coordinator-agent', 'node-v24.11.1');
  mkdirSync(node, { recursive: true });
  // The portable Node is here already; as the join it answers with the new machine's name and token.
  writeFileSync(join(node, 'node.exe'), `#!/bin/sh\necho '{"name":"sams-pc","token":"${TOKEN}"}'\n`);
  chmodSync(join(node, 'node.exe'), 0o755);
  writeFileSync(join(home, 'coordinator-agent', 'machine-agent.mjs'), 'old');
  const log = join(home, 'posts.jsonl');
  const admin = o.admin === 'no' ? null : (o.admin ?? { git: 'installed', runner: 'installed', wsl: 'here', boot: 'added', restart: false, why: {} });
  const stubs = [
    // The wsl.exe that ships with Windows, with WSL not installed: its words go to stderr, which a paste under Stop must not end on.
    ...(o.wslMissing ? ["function wsl.exe { Write-Error 'The Windows Subsystem for Linux is not installed.'; $global:LASTEXITCODE = 1 }"] : []),
    // Fix it: one hung agent, which goes when it is stopped, or won't.
    ...(o.fix
      ? [
          '$global:hung = $true',
          'function Stop-ScheduledTask { param([Parameter(ValueFromPipeline)]$t) process {} }',
          "function Get-CimInstance { param($Class, $Filter) if ($global:hung) { [pscustomobject]@{ ProcessId = 42; CommandLine = 'node.exe machine-agent.mjs --log machine-agent-sams-pc.log' }; [pscustomobject]@{ ProcessId = 43; CommandLine = 'node.exe machine-agent-other-pc.log' } } }",
          `function Stop-Process { param($Id, [switch]$Force) if ($Id -ne 42) { throw "stopped $Id" }; ${o.fix === 'closes' ? '$global:hung = $false' : ''} }`,
        ]
      : []),
    `$env:USERPROFILE = '${home}'`,
    "$env:PROCESSOR_ARCHITECTURE = 'AMD64'",
    `function curl.exe { $i = [array]::IndexOf($args, '-fsSLo'); if ($i -ge 0) { Set-Content -Path $args[$i + 1] -Value 'stub' }; $global:LASTEXITCODE = ${o.cut ? 18 : 0} }`,
    `function Get-ScheduledTask { param($TaskName) if ($TaskName -eq 'Coordinator agent (sams-pc)' -or $TaskName -eq 'Coordinator agent (*)') { [pscustomobject]@{ TaskName = 'Coordinator agent (sams-pc)'; Actions = @([pscustomobject]@{ Arguments = '--headless "C:\\node.exe" "C:\\a\\machine-agent.mjs" --supervise ${URL_} ${TOKEN} --config "C:\\a\\machine-agent.json"' }) } } }`,
    `function Invoke-RestMethod { param($Method, $Uri, $Headers, $ContentType, $Body, $TimeoutSec) Add-Content -Path '${log}' -Value (@{ uri = $Uri; auth = $Headers.Authorization; body = ([Text.Encoding]::UTF8.GetString($Body) | ConvertFrom-Json) } | ConvertTo-Json -Depth 6 -Compress) }`,
    // RunOnce, for its run at the next sign-in.
    `function Set-ItemProperty { param($Path, $Name, $Value) Set-Content -Path (Join-Path '${home}' 'runonce.txt') -Value "$Path|$Name|$Value" }`,
    admin
      ? `function Start-Process { param($FilePath, $Verb, [switch]$Wait, [switch]$PassThru, $WindowStyle, $ArgumentList) Add-Content -Path (Join-Path '${home}' 'coordinator-agent/machine-agent-sams-pc.log') -Value 'Connected to citadel'; Set-Content -Path (Join-Path '${home}' 'admin-args.txt') -Value "$Verb $WindowStyle$(if ($WindowStyle) { ' ' })$ArgumentList"; Set-Content -Path (Join-Path '${home}' 'coordinator-agent/lend-admin.json') -Value '${JSON.stringify(admin)}'; if ($PassThru) { [pscustomobject]@{} | Add-Member -PassThru ScriptMethod WaitForExit {} } }`
      : "function Start-Process { throw 'The operation was canceled by the user.' }",
  ];
  const script = await lendScript({
    url: URL_,
    code: o.code ?? null,
    machine: o.machine ?? null,
    machineId: o.machineId ?? null,
    fix: !!o.fix,
    app: o.app,
    node: 'v24.11.1',
    task: o.denied ? "Write-Error 'Zugriff verweigert' -ErrorId 'HRESULT 0x80070005,Register-ScheduledTask' -ErrorAction Stop" : `'${o.agentSays ?? 'It runs in the background now, also after you close this window. To have it start with the PC, paste this again in PowerShell run as administrator.'}'`,
  });
  const file = join(home, 'paste.ps1');
  writeFileSync(file, `${stubs.join('\n')}\n${script}`);
  const r = spawnSync('pwsh', ['-NoProfile', '-File', file], { encoding: 'utf8', timeout: 50_000 });
  const posts = (() => {
    try {
      const text = readFileSync(log, 'utf8'); // raw-read-ok: pwsh has exited, so the file is whole
      return text
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { uri: string; auth: string; body: { steps: { key: string; state: string; text: string }[]; done: boolean; update: boolean; app: boolean } });
    } catch {
      return [];
    }
  })();
  const adminArgs = (() => {
    try {
      return readFileSync(join(home, 'admin-args.txt'), 'utf8');
    } catch {
      return null;
    }
  })();
  const runOnce = (() => {
    try {
      return readFileSync(join(home, 'runonce.txt'), 'utf8').trim();
    } catch {
      return null;
    }
  })();
  return { r, posts, adminArgs, runOnce, home };
}

test('a new PC: it joins with the code, starts the agent, asks for admin once and says each step to Citadel with its new token', { skip, timeout: 60_000 }, async () => {
  const { r, posts, adminArgs } = await runPaste({ code: 'cj_ABCDEFGHJKLM' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(posts.length > 3, r.stdout);
  assert.ok(posts.every((p) => p.uri === `${URL_}/api/machines/lend` && p.auth === `Bearer ${TOKEN}`));
  const last = posts.at(-1)!.body;
  assert.equal(last.done, true);
  assert.equal(last.update, false);
  assert.deepEqual(
    last.steps.map((s) => `${s.key} ${s.state}`),
    ['reach ok', 'node ok', 'join ok', 'agent ok', 'ask ok', 'admin ok', 'git ok', 'runner ok', 'wsl ok', 'boot ok', 'done ok'],
  );
  assert.match(last.steps.find((s) => s.key === 'join')!.text, /Joined as sams-pc/);
  // The admin hint the agent's task lines print is the admin step's now, so the window doesn't show it.
  assert.doesNotMatch(r.stdout, /paste this again in PowerShell run as administrator/);
  assert.match(adminArgs ?? '', /^RunAs .*-MachineToken ccm_7_a{43}/);
});

test('an update finds its token in the task it replaces and registers nothing new', { skip, timeout: 60_000 }, async () => {
  const { r, posts } = await runPaste({ machine: 'sams-pc' });
  assert.equal(r.status, 0, r.stderr);
  const last = posts.at(-1)!.body;
  assert.equal(last.update, true);
  assert.equal(posts[0].auth, `Bearer ${TOKEN}`);
  assert.match(last.steps.find((s) => s.key === 'join')!.text, /keeps its token/);
  assert.equal(last.steps.at(-1)!.text, 'sams-pc is up to date.');
  // On a PC with no agent of that name it stops, says why, and posts nothing (it has no token).
  const other = await runPaste({ machine: 'not-here' });
  assert.match(other.r.stdout, /This PC has no agent for not-here/);
  assert.equal(other.posts.length, 0);
  // Renamed in Citadel since it joined: it finds its task by the id its token starts with, and keeps that task's name.
  const renamed = await runPaste({ machine: 'sams-laptop', machineId: 7 });
  assert.equal(renamed.r.status, 0, renamed.r.stderr);
  assert.equal(renamed.posts.at(-1)!.body.steps.at(-1)!.text, 'sams-pc is up to date.');
  assert.equal((await runPaste({ machine: 'sams-laptop', machineId: 8 })).posts.length, 0, "another machine's id finds no task");
});

/** Each step's last word in what the script prints for the app. */
const appSteps = (out: string) => {
  const last = new Map<string, string>();
  for (const l of out.split('\n')) {
    const s = stepOf(l.trim());
    if (s) last.delete(s.key), last.set(s.key, `${s.state} ${s.text}`);
  }
  return [...last];
};

test('from the app a new PC gets the same steps, each a line it reads, with an admin step out of sight and words with nothing to paste', { skip, timeout: 120_000 }, async () => {
  const code = 'cj_ABCDEFGHJKLM';
  const { r, posts, adminArgs } = await runPaste({ code, app: true });
  const steps = appSteps(r.stdout);
  assert.deepEqual(
    steps.map(([key, s]) => `${key} ${s.split(' ')[0]}`),
    ['reach ok', 'node ok', 'join ok', 'agent ok', 'ask ok', 'admin ok', 'git ok', 'runner ok', 'wsl ok', 'boot ok', 'done ok'],
  );
  assert.deepEqual([posts.at(-1)!.body.done, posts.at(-1)!.body.app], [true, true], 'Citadel hears it too, and that the app ran it');
  assert.match(adminArgs!, /^RunAs Hidden /);
  assert.doesNotMatch(r.stdout, /ccm_/);
  const end = async (o: Parameters<typeof runPaste>[0]) => {
    const got = await runPaste({ app: true, ...o });
    assert.doesNotMatch(got.r.stdout, /paste/i);
    return { ...got, last: appSteps(got.r.stdout).at(-1)! };
  };
  const no = await end({ code, admin: 'no' });
  assert.match(no.last[1], /^fail Windows asked for a Yes and didn't get one.* press Try again and answer Yes/);
  // Try again, by the name it joined with: no second join.
  assert.deepEqual((await end({ machine: 'sams-pc' })).last, ['done', 'ok sams-pc is up to date.']);
  const failed = await end({ code, admin: { git: 'failed', runner: 'installed', wsl: 'here', boot: 'same', restart: false, why: { git: 'winget ended with 1' } } });
  assert.deepEqual(failed.last, ['done', 'fail Not everything is set up yet.']);
  assert.match((await end({ code, agentSays: 'It has not connected yet' })).last[1], /^fail The connection started, but it hasn't reached Citadel/);
  const restart = await end({ code, admin: { git: 'here', runner: 'installed', wsl: 'installed', boot: 'added', restart: true, why: {} } });
  assert.match(restart.last.join(' '), /^restart warn /);
  assert.match(restart.runOnce!, /Citadel lend/);
});

test('Fix it stops at the connection: a fresh copy, the old one closed, started again, each step a line for the app, and no admin or word to Citadel', { skip, timeout: 120_000 }, async () => {
  const steps = appSteps;
  const { r, posts, adminArgs, home } = await runPaste({ machine: 'sams-pc', fix: 'closes' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(home, 'coordinator-agent', 'machine-agent.mjs'), 'utf8').trim(), 'stub');
  // The task's own lines fetch nothing more, after the old one is closed.
  assert.doesNotMatch(machineRelinkWindows(URL_), /machine-agent\.mjs https?:/);
  assert.deepEqual(
    steps(r.stdout).map(([key, s]) => `${key} ${s.split(' ')[0]}`),
    ['reach ok', 'node ok', 'fresh ok', 'join ok', 'close ok', 'agent ok', 'done ok'],
  );
  assert.equal(posts.length, 0);
  assert.equal(adminArgs, null);
  assert.doesNotMatch(r.stdout, /ccm_/);
  const why = async (o: Parameters<typeof runPaste>[0]) => steps((await runPaste({ machine: 'sams-pc', fix: 'closes', ...o })).r.stdout).at(-1)!;
  // Its task is an administrator's: Windows asks once, only to switch it on and start it.
  const asked = await runPaste({ machine: 'sams-pc', fix: 'closes', denied: true });
  assert.deepEqual(steps(asked.r.stdout).at(-1), ['done', 'ok Connected again']);
  assert.ok(
    steps(asked.r.stdout).some(([key]) => key === 'ask'),
    'the card says why Windows asks',
  );
  assert.match(asked.adminArgs!, /^RunAs Hidden -NoProfile -Command "Get-ScheduledTask [^"]* \| Enable-ScheduledTask \| Out-Null; Start-ScheduledTask -TaskName 'Coordinator agent \(sams-pc\)'"/);
  assert.doesNotMatch(asked.adminArgs!, /ccm_/);
  assert.match((await why({ denied: true, admin: 'no' }))[1], /^fail Windows asked for an administrator's Yes and didn't get it\. .* press Try again and answer Yes to start the connection\.$/);
  assert.deepEqual(await why({ fix: 'stuck' }), ['stopped', "fail The old copy won't close (process 42). Restart this PC: it connects again by itself."]);
  assert.deepEqual(await why({ agentSays: 'It has not connected yet' }), ['stopped', "fail The fresh copy started, but it hasn't reached Citadel. The log says why."]);
  assert.match((await why({ agentSays: 'The app rejected this token.' }))[1], /^fail Citadel no longer knows this connection\. Connect this computer again/);
  // Cut off part way: the agent that was there is whole, and nothing was stopped.
  const half = await runPaste({ machine: 'sams-pc', fix: 'closes', cut: true });
  assert.deepEqual(steps(half.r.stdout).at(-1), ['stopped', 'fail A download broke off (curl exit 18). Try again in a minute.']);
  assert.equal(readFileSync(join(half.home, 'coordinator-agent', 'machine-agent.mjs'), 'utf8'), 'old');
  assert.match((await why({ machine: 'not-here' }))[1], /^fail Windows no longer has the task that runs not-here's connection/);
});

test('A PC whose wsl.exe says WSL is not installed goes on to the admin step, with no raw error', { skip, timeout: 120_000 }, async () => {
  const r = await runPaste({ machine: 'sams-pc', wslMissing: true });
  const steps = r.posts.at(-1)!.body.steps;
  assert.deepEqual(steps.map((x) => `${x.key} ${x.state}`).slice(-2), ['boot ok', 'done ok']);
  assert.ok(steps.some((x) => x.key === 'admin' && x.state === 'ok'));
});

test('No on the UAC prompt stops it with what to do; a failed install is a red step, and WSL just installed waits on a restart', { skip, timeout: 120_000 }, async () => {
  const no = await runPaste({ machine: 'sams-pc', admin: 'no' });
  const stopped = no.posts.at(-1)!.body.steps.at(-1)!;
  assert.deepEqual([stopped.key, stopped.state], ['stopped', 'fail']);
  assert.match(stopped.text, /got No.*Paste this again and press Yes/);
  const failed = await runPaste({ machine: 'sams-pc', admin: { git: 'failed', runner: 'installed', wsl: 'here', boot: 'same', restart: false, why: { git: 'winget ended with 1' } } });
  const steps = failed.posts.at(-1)!.body.steps;
  assert.equal(steps.find((s) => s.key === 'git')!.text, 'Git for Windows did not install: winget ended with 1');
  assert.equal(steps.at(-1)!.state, 'fail');
  const restart = await runPaste({ code: 'cj_ABCDEFGHJKLM', admin: { git: 'here', runner: 'installed', wsl: 'installed', boot: 'added', restart: true, why: {} } });
  const end = restart.posts.at(-1)!.body;
  assert.equal(end.done, true);
  assert.deepEqual(end.steps.at(-1)!.key, 'restart');
  assert.match(end.steps.at(-1)!.text, /carries on by itself when you sign in/);
  // It runs again at the next sign-in from the update script, fetched beside the agent.
  const lend = join(restart.home, 'coordinator-agent', 'lend.ps1');
  assert.equal(restart.runOnce, `HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce|Citadel lend|powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${lend}"`);
  // No restart, no run at sign-in.
  assert.equal(failed.runOnce, null);
});

test("a paste's word on its steps keeps known states and short plain text only", () => {
  const p = cleanLend(
    {
      steps: [
        { key: 'node', state: 'ok', text: 'Got Node\u001b[31m' },
        { key: 'BAD KEY', state: 'ok', text: 'x' },
        { key: 'git', state: 'pwned', text: 'x' },
        { key: 'wsl', state: 'warn', text: 'y'.repeat(400) },
      ],
      done: true,
      resume: 'yes',
    },
    5,
  );
  assert.deepEqual(
    p.steps.map((s) => [s.key, s.state, s.text.length]),
    [
      ['node', 'ok', 13],
      ['wsl', 'warn', 300],
    ],
  );
  assert.equal(p.done, true);
  assert.equal(p.resume, false);
  assert.throws(() => cleanLend({ steps: 'x' }), HttpError);
});

test("a paste's last word sets roles up again only after a sign-in run or an update that ended with no failed step", () => {
  const ok = { key: 'done', state: 'ok', text: 'Done' };
  const said = (o: Record<string, unknown>) => resumes(cleanLend({ steps: [ok], done: true, ...o }));
  assert.equal(said({ resume: true }), true, 'the run at sign-in after the restart');
  assert.equal(said({ update: true }), true, 'Update this PC');
  assert.equal(said({}), false, "a new PC's roles are the wizard's");
  assert.equal(said({ update: true, done: false }), false, 'not while it runs');
  assert.equal(said({ resume: true, steps: [{ key: 'git', state: 'fail', text: 'No admin' }, ok] }), false, 'a failed step would stop each Set up too');
  assert.equal(said({ update: true, steps: [{ key: 'restart', state: 'warn', text: 'Restart' }] }), false, 'a restart still waits');
});

test('a paste is at work until its last word, or until its PC restarts, and not once it has been silent 15 minutes (#3172)', () => {
  const said = (o: Record<string, unknown>, after = 60_000) => atWork(cleanLend({ steps: [{ key: 'agent', state: 'ok', text: 'Agent' }], ...o }, 1000), 1000 + after);
  assert.equal(said({}), true);
  assert.equal(said({}, 15 * 60_000), false, 'its window was closed');
  assert.equal(said({ done: true }), false);
  assert.equal(said({ done: true, steps: [{ key: 'restart', state: 'warn', text: 'Restart' }] }, 60 * 60_000), true, 'its owner restarts it when they are ready');
});
