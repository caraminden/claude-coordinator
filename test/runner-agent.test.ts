// The CI runner agent (#328, public/runner-agent.mjs) runs elevated on Cara's desktop, so what it accepts is the whole
// of its reach: list and the one-job runners' ops, with checked fields, its own scripts only, one job at a time, tokens kept out of its output.
// Here the scripts are faked (a node one-liner stands in for PowerShell); the Windows side is untested until installed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { type PathLike, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { linuxProcs, checkJob, clearSliceQuota, dropRetired, RETIRED_FILES, SelfUpdate, SLICE, JobRunner, jobCommand, personIdle, reconnectWait, redact, runCommand, runnerUse, Sampler, SLOT_IDLE_MS, COPY_EVERY_MS, COPY_MAX_MS, COPY_RETRY_MS, SlotWatch, slotStates } from '../public/runner-agent.mjs';
import { INSTALLING, msvcHere, ToolInstall, TOOLS_ENV, toolsEnvLines, writeToolsEnv } from '../public/tool-install.mjs';
import { bootServer, stopProcs, tempRoot, until } from './helpers.ts';

const ID = 'a'.repeat(24);
const scratch = tempRoot('runner-agent-');
after(() => scratch.teardown());

test('it accepts list with exactly its fields, and refuses everything else, the retired add and remove included (#2426)', () => {
  assert.deepEqual(checkJob({ id: ID, op: 'list' }), { id: ID, op: 'list' });
  for (const bad of [
    { id: ID, op: 'run', command: 'shutdown /r' },
    { id: ID, op: 'add', scheme: 3, count: 4 },
    { id: ID, op: 'remove', scheme: 3 },
    { id: ID, op: 'add', scheme: 3, count: 5 },
    { id: ID, op: 'add', scheme: 3, count: 0 },
    { id: ID, op: 'add', scheme: 3 },
    { id: ID, op: 'add', scheme: '3; Restart-Computer', count: 1 },
    { id: ID, op: 'add', scheme: 3, count: 1, label: 'delve-ci' },
    { id: ID, op: 'remove', scheme: 3, folder: 'C:\\actions-runner' },
    { id: ID, op: 'remove', scheme: -1 },
    { id: ID, op: 'list', scheme: 1 },
    { id: 'x', op: 'list' },
    null,
  ])
    assert.throws(() => checkJob(bad), undefined, JSON.stringify(bad));
});

test("list runs its own script from the agent's folder in Windows PowerShell, and no other op but the slots' has a command", () => {
  const dir = 'C:\\ProgramData\\citadel-runner-agent';
  const ps = 'C:\\Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
  const list = jobCommand({ op: 'list' }, dir, 'u', 'C:\\Windows', 'windows');
  assert.equal(list.command.replaceAll('\\', '/'), ps.replaceAll('\\', '/'));
  assert.deepEqual(list.args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File']);
  assert.deepEqual(
    list.args.slice(5).map((a: string) => a.replace(/.*[\\/]/, '')),
    ['list-runners.ps1'],
  );
  for (const os of ['windows', 'linux']) assert.throws(() => jobCommand({ op: 'add', scheme: 3, count: 2 }, dir, 'u', 'C:\\Windows', os), /no command for op "add"/);
});

test('the Linux agent (#510) runs the bash twin of list from its folder', () => {
  assert.deepEqual(jobCommand({ op: 'list' }, '/a', 'u', undefined, 'linux'), { command: '/bin/bash', args: ['/a/list-runners.sh'] });
});

test('tokens are blanked from what goes back to Citadel', () => {
  const said = redact('token ccm_12_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG and --token AABCDEFGHIJKLMNOPQRSTUVWXYZ12 and gho_abcdefghijklmnopqrstuv');
  assert.doesNotMatch(said, /ccm_12_a|AABCDEF|gho_a/);
  assert.equal(redact('Done: actions.runner.caraminden-peek-auras.DESKTOP-G248IJ8 is Running.'), 'Done: actions.runner.caraminden-peek-auras.DESKTOP-G248IJ8 is Running.');
});

test('one job at a time: the script gets the machine token in its environment, and its exit code decides ok', async () => {
  const calls: { cmd: { command: string; args: string[] }; token?: string }[] = [];
  let release!: () => void;
  const run = (cmd: { command: string; args: string[] }, env: NodeJS.ProcessEnv) => {
    calls.push({ cmd, token: env.CC_MACHINE_TOKEN });
    return new Promise((r) => {
      release = () => r({ code: 0, output: 'Done. --token AABCDEFGHIJKLMNOPQRSTUVWXYZ12' });
    });
  };
  const jobs = new JobRunner({ dir: '/agent', appUrl: 'http://citadel', token: 'ccm_1_x', run });
  const first = jobs.handle({ id: ID, op: 'list' });
  const second = await jobs.handle({ id: 'b'.repeat(24), op: 'list' });
  assert.deepEqual(second, { id: 'b'.repeat(24), ok: false, output: 'runner agent: busy with list; try again when it ends' });
  release();
  assert.deepEqual(await first, { id: ID, ok: true, output: 'Done. --token …' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].token, 'ccm_1_x');
  assert.ok(!calls[0].cmd.args.includes('ccm_1_x'), 'never on the command line');
  const refused = await jobs.handle({ id: ID, op: 'shell', command: 'whoami' });
  assert.equal(refused.ok, false);
  assert.match(refused.output, /only lists runners and starts one-job runners/);
  assert.equal(calls.length, 1, 'a refused job runs nothing');
  const failed = await new JobRunner({ dir: '/a', appUrl: 'u', token: 't', run: async () => ({ code: 1, output: 'list-runners: Access denied' }) }).handle({ id: ID, op: 'list' });
  assert.deepEqual(failed, { id: ID, ok: false, output: 'list-runners: Access denied' });
});

test("a script's output is collected, and one that runs too long is stopped", async () => {
  const ok = await runCommand({ command: process.execPath, args: ['-e', 'console.log("out"); console.error("err"); process.exit(3)'] }, process.env);
  assert.equal(ok.code, 3);
  assert.match(ok.output, /out/);
  assert.match(ok.output, /err/);
  const slow = await runCommand({ command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'] }, process.env, 200);
  assert.notEqual(slow.code, 0);
  assert.match(slow.output, /Stopped after/);
  const missing = await runCommand({ command: '/no/such/powershell', args: [] }, process.env);
  assert.notEqual(missing.code, 0);
  assert.match(missing.output, /could not start/);
});

test("end to end: the agent connects as a runner agent, a member's list runs its script, and Citadel serves the install files", async () => {
  const srv = await bootServer();
  const agentFile = join(import.meta.dirname, '..', 'public', 'runner-agent.mjs');
  let agent: ReturnType<typeof spawn> | undefined;
  try {
    // Stands in for Windows PowerShell: says what it was given, and the token it found in its environment.
    const ps = join(srv.root, 'win', 'System32', 'WindowsPowerShell', 'v1.0');
    mkdirSync(ps, { recursive: true });
    // For sample-load.ps1 it prints a line like the real one's: a runner with a child, two threads waiting, Cara at the PC.
    const line = JSON.stringify({
      procs: [
        [10, 1, 'C:\\actions-runner-vault\\bin\\Runner.Listener.exe', 1, 1000],
        [11, 10, 'C:\\cargo\\rustc.exe', 5, 2000],
      ],
      queue: 2,
      quser: [' USERNAME SESSIONNAME ID STATE IDLE TIME LOGON TIME', '>cara console 1 Active 3 11/10/2026 8:01 AM'],
      hv: null,
      temp: null,
      restarts: ['2026-10-30T13:34:00.0000000Z'],
    });
    writeFileSync(join(srv.root, 'sample.json'), line);
    writeFileSync(
      join(ps, 'powershell.exe'),
      `#!/bin/sh\ncase "$*" in *sample-load.ps1*) cat '${join(srv.root, 'sample.json')}'; exit 0;; *install-msvc.ps1*) echo "install-msvc: downloading the Build Tools installer from Microsoft"; echo "install-msvc: couldn't download the installer from Microsoft: offline"; exit 2;; esac\necho "fake ps: $*"\necho "token was $CC_MACHINE_TOKEN"\n`,
    );
    chmodSync(join(ps, 'powershell.exe'), 0o755);
    // Its owner is a member who is no admin (an admin is in every scheme), with a scheme of their own.
    const person = (await srv.call('/api/people', { name: 'Mira' })).data;
    const invited = await fetch(`${srv.base}/api/invite/${person.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'a-long-password' }) });
    const mira = srv.as({ cookie: invited.headers.get('set-cookie')!.split(';')[0] });
    const made = await mira('/api/machines', { name: 'desk-runners' });
    assert.equal(made.status, 201, JSON.stringify(made.data));
    const tokenFile = join(srv.root, 'machine-token');
    writeFileSync(tokenFile, `${made.data.token}\n`);
    // Installed as on the PC, with the retired standing-runner files an older install left beside it (#2426).
    const installed = join(srv.root, 'agent');
    mkdirSync(installed);
    copyFileSync(agentFile, join(installed, 'runner-agent.mjs'));
    copyFileSync(join(dirname(agentFile), 'tool-install.mjs'), join(installed, 'tool-install.mjs'));
    for (const n of ['keep-runners.ps1', 'add-runner.ps1', 'caps.json']) writeFileSync(join(installed, n), '');
    const logFile = join(srv.root, 'agent.log');
    agent = spawn(process.execPath, [join(installed, 'runner-agent.mjs'), srv.base, '--token-file', tokenFile, '--os', 'windows', '--sample-ms', '200', '--log', logFile], { env: { ...process.env, SystemRoot: join(srv.root, 'win') }, stdio: 'ignore' });
    const online = await until('the runner agent to connect', async () => (await srv.call('/api/machines')).data.find((m: { name: string; online?: boolean }) => m.name === 'desk-runners' && m.online));
    assert.equal(online.runners, true);
    // Connected, it deletes them and says so; nothing starts keep-runners.ps1 any more.
    await until('the retired files to go', async () => existsSync(logFile) && /Deleted the retired standing-runner files: caps\.json, keep-runners\.ps1, add-runner\.ps1\./.test(readFileSync(logFile, 'utf8')));
    for (const n of ['keep-runners.ps1', 'add-runner.ps1', 'caps.json']) assert.equal(existsSync(join(installed, n)), false, n);
    assert.deepEqual(online.servers, [], 'turns never get it as an MCP machine');

    // A new runner host acts for every scheme its owner is in (Build 10: one kind of machine, spec section 3), and for none they aren't.
    const other = (await srv.call('/api/projects', { name: 'Vault' })).data;
    assert.equal((await srv.call(`/api/projects/${other.id}/ci-runners`, { op: 'list' })).status, 409, "a scheme its owner isn't in");
    const project = (await mira('/api/projects', { name: "Mira's" })).data;
    const started = await srv.call(`/api/projects/${project.id}/ci-runners`, { op: 'list' });
    assert.equal(started.status, 202, JSON.stringify(started.data));
    const { job } = (await srv.call(`/api/projects/${project.id}/ci-runners?wait=20`)).data;
    assert.equal(job.ok, true, job.text);
    assert.match(job.text, /fake ps: -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \S+list-runners\.ps1/);
    assert.match(job.text, /token was ccm_…/);
    assert.doesNotMatch(job.text, new RegExp(made.data.token));

    // Its load samples (#534) reach the CI desktop view: the second look on, since CPU needs two.
    const pc = await until('a load sample', async () => (await srv.call('/api/ci-desktop')).data.pcs.find((p: { now?: unknown }) => p.now));
    assert.equal(pc.now.queue, 2);
    assert.equal(pc.now.idle_sec, 180);
    assert.deepEqual(pc.restarts, [], 'a restart from before the last day is history');
    // The CPU is this machine's own, so a busy test host may be judged overloaded: only that it was judged is this test's.
    assert.notEqual(pc.verdict.kind, 'none', pc.verdict.text);
    // Its MSVC probe (#2390) rides the samples to its row, where the pool and the Machines page read it: no Visual Studio here.
    type Install = { state: string; why?: string } | null;
    type Row = { id: number; runner_agents?: { os: string; msvc?: boolean | null; tools_install?: Install }[] };
    await until('its MSVC word on its row', async () => ((await mira('/api/machines')).data as Row[]).find((m) => m.id === made.data.machine.id)?.runner_agents?.find((r) => r.os === 'windows')?.msvc === false);
    // Its owner's one click (#2529) reaches the agent, which runs install-msvc.ps1 and tells the row how it went.
    const install = async () => (((await mira('/api/machines')).data as Row[]).find((m) => m.id === made.data.machine.id)?.runner_agents?.find((r) => r.os === 'windows')?.tools_install ?? null) as Install;
    assert.equal(await install(), null, 'nothing asked yet');
    const asked = await mira(`/api/machines/${made.data.machine.id}/msvc-install`, {});
    assert.equal(asked.status, 202, JSON.stringify(asked.data));
    assert.equal(asked.data.tools_install.state, 'asked');
    const ended = await until('the install to end', async () => ((await install())?.state === 'failed' ? install() : null));
    assert.equal(ended?.why, "the C++ Build Tools: couldn't download the installer from Microsoft: offline");
    assert.match(readFileSync(logFile, 'utf8'), /Installing the C\+\+ Build Tools, as Citadel asked/);
    // Only its owner or an admin asks; a PC with no Windows runner agent can't.
    const stranger = (await srv.call('/api/people', { name: 'Ola' })).data;
    const olaIn = await fetch(`${srv.base}/api/invite/${stranger.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'a-long-password' }) });
    const ola = srv.as({ cookie: olaIn.headers.get('set-cookie')!.split(';')[0] });
    assert.equal((await ola(`/api/machines/${made.data.machine.id}/msvc-install`, {})).status, 404);
    const bare = (await mira('/api/machines', { name: 'no-runner' })).data;
    assert.equal((await mira(`/api/machines/${bare.machine.id}/msvc-install`, {})).status, 409);
    // Only a runner host's token sends them, and only a sample that checks out.
    const post = (token: string, body: unknown) => fetch(`${srv.base}/api/machines/runner-load`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post(made.data.token, { os: 'windows', host: 'x', cores: 1, cpu: 500, mem_total: 1, mem_free: 1, runners: [] })).status, 400);
    assert.equal((await post('ccm_1_nope', {})).status, 401);
    const laptop = await srv.call('/api/machines', { name: 'a-laptop' });
    assert.equal((await post(laptop.data.token, { os: 'windows', host: 'x', cores: 1, cpu: 5, mem_total: 1, mem_free: 1, runners: [] })).status, 403);
    // One-job runners (P2, #2269): a config only for a live one-time id, which no guess is; a slot report needs a machine token.
    const jit = (body: unknown) => fetch(`${srv.base}/api/machines/runner-jit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await jit({ once: 'ab'.repeat(24) })).status, 410);
    assert.equal((await jit({ once: 'nope' })).status, 410);
    const slotPost = (token: string) => fetch(`${srv.base}/api/machines/runner-slot`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ scheme: 1, slot: 1, os: 'windows', event: 'ended', runner: `pool-m${laptop.data.machine.id}-w1-abc123` }) });
    assert.equal((await slotPost('ccm_1_nope')).status, 401);
    assert.equal((await slotPost(laptop.data.token)).status, 404);

    for (const name of ['install-runner-agent.ps1', 'list-runners.ps1', 'sample-load.ps1', 'keep-wsl-up.ps1', 'install-runner-agent.sh', 'list-runners.sh', 'runner-slot.ps1', 'launch-slot.ps1', 'runner-slot.sh', 'launch-slot.sh']) {
      assert.equal((await fetch(`${srv.base}/ci-runner/${name}`)).status, 200, name);
    }
    assert.match(await (await fetch(`${srv.base}/runner-agent.mjs`)).text(), /Citadel's CI runner agent/);
    assert.equal((await fetch(`${srv.base}/ci-runner/README.md`)).status, 404);
    for (const name of RETIRED_FILES.filter((n) => !n.endsWith('.json'))) assert.equal((await fetch(`${srv.base}/ci-runner/${name}`)).status, 404, `${name} is retired`);
    // The Android emulator's distro on the same desktop downloads its setup the same way (#533).
    for (const name of ['setup.sh', 'citadel-android', 'install-sdk.sh']) assert.equal((await fetch(`${srv.base}/android-desktop/${name}`)).status, 200, name);
    assert.equal((await fetch(`${srv.base}/android-desktop/perigee-key.sh`)).status, 404);
    assert.equal((await fetch(`${srv.base}/android-desktop/constructor`)).status, 404);
  } finally {
    if (agent) await stopProcs([agent]);
    await srv.stop();
  }
});

// A PowerShell under a fake SystemRoot that does nothing, so every Windows call the agent makes succeeds.
function quietPowershell(root: string): void {
  const ps = join(root, 'win', 'System32', 'WindowsPowerShell', 'v1.0');
  mkdirSync(ps, { recursive: true });
  writeFileSync(join(ps, 'powershell.exe'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(ps, 'powershell.exe'), 0o755);
}

test("who is at the PC, from quser: the least idle active session, nobody, or can't tell", () => {
  const head = ' USERNAME              SESSIONNAME        ID  STATE   IDLE TIME  LOGON TIME';
  assert.equal(personIdle([head, '>cara                  console             1  Active      none   11/10/2026 8:01 AM']), 0);
  assert.equal(personIdle([head, '>cara                  console             1  Active         .   11/10/2026 8:01 AM']), 0);
  assert.equal(personIdle([head, ' cara                  console             1  Active      1:05   11/10/2026 8:01 AM', ' josh                  rdp-tcp#0           2  Active         7   11/10/2026 9:00 AM']), 420);
  assert.equal(personIdle([head, ' cara                                      3  Disc     2+03:04   11/9/2026 8:01 AM']), 1e6, 'a disconnected session is nobody at the PC');
  assert.equal(personIdle([head, ' cara                  console             1  Active   1+00:00   11/10/2026 8:01 AM']), 86400);
  assert.equal(personIdle([head]), 1e6);
  assert.equal(personIdle([]), 1e6);
  assert.equal(personIdle(null), null);
  assert.equal(personIdle([' BENUTZERNAME SITZUNGSNAME ID STATUS LEERLAUF ANMELDEZEIT', ' cara console eins Aktiv keine 10.11.2026 08:01']), null, 'lines it can\'t read are "can\'t tell", which Citadel reads as someone there');
});

test("a runner's use is its Runner.Listener and everything under it, as CPU since the last look", () => {
  const procs = [
    { pid: 10, ppid: 1, path: 'C:\\actions-runner-peek-auras-2\\bin\\Runner.Listener.exe', cpu: 3, mem: 100 },
    { pid: 11, ppid: 10, path: 'C:\\actions-runner-peek-auras-2\\bin\\Runner.Worker.exe', cpu: 4, mem: 200 },
    { pid: 12, ppid: 11, path: 'C:\\Users\\x\\.cargo\\bin\\cargo.exe', cpu: 50, mem: 300 },
    { pid: 20, ppid: 1, path: '/opt/actions-runner-claude-coordinator/bin/Runner.Listener', cpu: 1, mem: 10 },
    { pid: 30, ppid: 1, path: 'C:\\Games\\game.exe', cpu: 900, mem: 5000 },
    { pid: 31, ppid: 30, path: null, cpu: 1, mem: 1 },
  ];
  const first = runnerUse(procs, null);
  assert.deepEqual(first.runners, [
    { dir: 'C:\\actions-runner-peek-auras-2', cpu: null, mem: 600 },
    { dir: '/opt/actions-runner-claude-coordinator', cpu: null, mem: 10 },
  ]);
  // 30 seconds on: cargo used 20 more and a new rustc (pid 13) used 25 since it began.
  const next = [...procs.map((p) => (p.pid === 12 ? { ...p, cpu: 70 } : p)), { pid: 13, ppid: 12, path: 'rustc.exe', cpu: 25, mem: 400 }];
  assert.deepEqual(runnerUse(next, first.seen).runners, [
    { dir: 'C:\\actions-runner-peek-auras-2', cpu: 45, mem: 1000 },
    { dir: '/opt/actions-runner-claude-coordinator', cpu: 0, mem: 10 },
  ]);
  // A pid used again that points a process at its own child doesn't loop.
  assert.equal(runnerUse([{ ...procs[0], ppid: 11 }, procs[1]], first.seen).runners.length, 1);
  // A Linux runner that updated itself runs from bin.<version> (bin is a symlink to it, and /proc/<pid>/exe resolves it).
  assert.deepEqual(runnerUse([{ pid: 40, ppid: 1, path: '/opt/actions-runner-twireader/bin.2.330.0/Runner.Listener', cpu: 1, mem: 7 }], null).runners, [{ dir: '/opt/actions-runner-twireader', cpu: null, mem: 7 }]);
});

test("CPU of a child that started and ended between two looks still counts, through its parent's reaped-children time", () => {
  const root = { pid: 10, ppid: 1, path: '/opt/actions-runner-peek/bin/Runner.Listener', cpu: 1, mem: 1 };
  const worker = { pid: 11, ppid: 10, path: '/opt/actions-runner-peek/bin/Runner.Worker', cpu: 2, mem: 1, reaped: 0 };
  const first = runnerUse([{ ...root, reaped: 0 }, worker], null);
  // rustc (pid 12) lived and died inside the 30 s, 40 CPU seconds, taken into the worker's reaped time; the worker used 1 more itself.
  const next = runnerUse(
    [
      { ...root, reaped: 0 },
      { ...worker, cpu: 3, reaped: 40 },
    ],
    first.seen,
  );
  assert.equal(next.runners[0].cpu, 41);
  // A child seen at one look and gone at the next is not counted twice.
  const seenKid = runnerUse(
    [
      { ...root, reaped: 0 },
      { ...worker, cpu: 3, reaped: 0 },
      { pid: 12, ppid: 11, path: 'rustc', cpu: 10, mem: 1 },
    ],
    first.seen,
  );
  const gone = runnerUse(
    [
      { ...root, reaped: 0 },
      { ...worker, cpu: 3, reaped: 25 },
    ],
    seenKid.seen,
  );
  assert.equal(seenKid.runners[0].cpu, 11);
  assert.equal(gone.runners[0].cpu, 15);
});

test('on Windows a build cut off from its runner by Git Bash counts to the slot its command line or exe names, process by process (#2391)', () => {
  // Cara's desktop, 2026-11-29: the Listener's only child is Runner.Worker; Git Bash's launcher exits, so each bash's parent is gone.
  const slot = (n: number) => `C:\\citadel-pool\\peek-auras\\slot-${n}`;
  const procs = [
    { pid: 10, ppid: 1, path: `${slot(2)}\\bin\\Runner.Listener.exe`, cpu: 1, mem: 100 },
    { pid: 11, ppid: 10, path: `${slot(2)}\\bin\\Runner.Worker.exe`, cpu: 1, mem: 100 },
    { pid: 20, ppid: 1, path: `${slot(1)}\\bin\\Runner.Listener.exe`, cpu: 1, mem: 100 },
    { pid: 21, ppid: 1, path: `C:\\citadel-pool\\peek-auras\\slot-12\\bin\\Runner.Listener.exe`, cpu: 1, mem: 100 },
    // The step's bash names its script by msys path; its cargo and rustc hang under it.
    { pid: 30, ppid: 99, path: 'C:\\Program Files\\Git\\usr\\bin\\bash.exe', cmd: '"C:\\Program Files\\Git\\usr\\bin\\bash.exe" /c/citadel-pool/peek-auras/slot-2/_work/peek-auras/peek-auras/tools/ci-win/keep-dumps.sh', cpu: 1, mem: 10 },
    { pid: 31, ppid: 30, path: 'C:\\Users\\x\\.cargo\\bin\\cargo.exe', cpu: 2, mem: 10 },
    { pid: 32, ppid: 31, path: 'C:\\Users\\x\\.rustup\\rustc.exe', cpu: 84, mem: 1000 },
    // A bash run by a relative path names no slot, but the rustc under its cargo does, by its --out-dir.
    { pid: 40, ppid: 98, path: 'C:\\Program Files\\Git\\usr\\bin\\bash.exe', cmd: '"C:\\Program Files\\Git\\usr\\bin\\bash.exe" tools/ci-win/test-parallel.sh --workspace', cpu: 1, mem: 10 },
    { pid: 41, ppid: 40, path: 'C:\\Users\\x\\.cargo\\bin\\cargo.exe', cpu: 3, mem: 10 },
    { pid: 42, ppid: 41, path: 'C:\\Users\\x\\.rustup\\rustc.exe', cmd: '--crate-type lib --out-dir C:\\citadel-pool\\peek-auras\\slot-1\\_work\\peek-auras\\target\\debug\\deps -C', cpu: 50, mem: 500 },
    { pid: 43, ppid: 42, path: 'C:\\VS\\link.exe', cpu: 5, mem: 50 },
    // A test executable lives in the slot's folder, under a bash that names none.
    { pid: 50, ppid: 97, path: 'C:\\Program Files\\Git\\usr\\bin\\xargs.exe', cmd: '', cpu: 1, mem: 1 },
    { pid: 51, ppid: 50, path: `${slot(2)}\\_work\\peek-auras\\target\\debug\\deps\\suite-627dc978df6a1357.exe`, cpu: 7, mem: 70 },
    // A shared sccache server and the person's own programs are nobody's.
    { pid: 60, ppid: 96, path: 'C:\\actions-runner-peek-auras-shared\\sccache.exe', cmd: '"C:\\actions-runner-peek-auras-shared\\sccache.exe"', cpu: 9, mem: 9 },
    { pid: 70, ppid: 95, path: 'C:\\Users\\Cara\\Downloads\\peek-auras.exe', cmd: '', cpu: 900, mem: 9000 },
  ];
  const first = runnerUse(procs, null);
  assert.deepEqual(first.runners, [
    { dir: slot(2), cpu: null, mem: 100 + 100 + 10 + 10 + 1000 + 70 },
    { dir: slot(1), cpu: null, mem: 100 + 500 + 50 },
    { dir: 'C:\\citadel-pool\\peek-auras\\slot-12', cpu: null, mem: 100 },
  ]);
  // 30 s on: rustc 32 used 98 more; rustc 42 ended (its time since the last look is lost, but it no longer cancels the others') and a new one, 44, used 20; link went with it.
  const next = procs.filter((p) => p.pid !== 42 && p.pid !== 43).map((p) => (p.pid === 32 ? { ...p, cpu: 182 } : p));
  next.push({ pid: 44, ppid: 41, path: 'C:\\Users\\x\\.rustup\\rustc.exe', cmd: '--out-dir /c/citadel-pool/peek-auras/slot-1/_work/peek-auras/target', cpu: 20, mem: 400 });
  assert.deepEqual(
    runnerUse(next, first.seen).runners.map((r) => [r.dir, r.cpu]),
    [
      [slot(2), 98],
      [slot(1), 20],
      ['C:\\citadel-pool\\peek-auras\\slot-12', 0],
    ],
  );
});

test("a Windows slot in a job counts the job's CPU since the last look, processes that ended between looks too (#2521)", async () => {
  const dir = 'C:\\citadel-pool\\peek-auras\\slot-3';
  // The launcher's job holds the runner and every orphan Git Bash makes: its total (job) counts the ended ones too.
  const procs = (job: number, rustc: number) => [
    { pid: 10, ppid: 1, path: `${dir}\\bin\\Runner.Listener.exe`, cpu: 2, mem: 100, job },
    { pid: 11, ppid: 10, path: `${dir}\\bin\\Runner.Worker.exe`, cpu: 3, mem: 100 },
    { pid: 30, ppid: 99, path: 'C:\\Users\\x\\.rustup\\rustc.exe', cmd: `--out-dir ${dir}\\_work\\target`, cpu: rustc, mem: 500 },
  ];
  const first = runnerUse(procs(40, 10), null);
  assert.deepEqual(first.runners, [{ dir, cpu: null, mem: 700 }]);
  // 30 s on, rustc used 5 more, and rustcs and links that started and ended between the looks used 300: the job saw all of it.
  assert.deepEqual(runnerUse(procs(345, 15), first.seen).runners, [{ dir, cpu: 305, mem: 700 }]);
  // A slot with no job (its launcher couldn't make one) still counts its processes' own time.
  const bare = procs(0, 10).map(({ job, ...p }) => p);
  assert.deepEqual(
    runnerUse(
      bare.map((p) => (p.pid === 30 ? { ...p, cpu: 15 } : p)),
      runnerUse(bare, null).seen,
    ).runners,
    [{ dir, cpu: 5, mem: 700 }],
  );
  // A look that fell back to the walk, then the job again: its first job look counts the processes' own, not the job's
  // whole total less the walk's.
  const walked = runnerUse(bare, runnerUse(procs(40, 10), null).seen);
  assert.deepEqual(runnerUse(procs(3000, 15), walked.seen).runners, [{ dir, cpu: 5, mem: 700 }]);
  // The next runner in the slot (a new listener, a new job) is never measured against the last one's total.
  const fresh = procs(40, 15).map((p) => (p.pid === 10 ? { ...p, pid: 12 } : p.pid === 11 ? { ...p, ppid: 12 } : p));
  // Its rustc used 5 more, and the new listener its own 2.
  assert.deepEqual(runnerUse(fresh, runnerUse(procs(400, 10), null).seen).runners, [{ dir, cpu: 7, mem: 700 }]);

  // sample-load.ps1 hands the job totals over as [listener pid, CPU seconds].
  let t = 1_000_000;
  let job = 40;
  const run = async () => ({ code: 0, output: JSON.stringify({ procs: [[10, 1, `${dir}\\bin\\Runner.Listener.exe`, 2, 100, '']], jobs: [[10, job]], queue: 0, quser: null, hv: null, temp: null }) });
  const options = { os: 'windows', dir: '/', run, now: () => t, times: () => ({ idle: t / 2, total: t }), identity: () => ({ name: 's', repo: 'r' }) };
  const sampler = new Sampler(options);
  await sampler.take();
  t += 30_000;
  job = 70;
  const s = (await sampler.take())!;
  assert.equal(s.runners[0].cpu, Math.round((30 / (30 * s.cores)) * 1000) / 10);
});

test("a slot's name and repo read from a .runner written with GitHub's just-in-time keys (#2391)", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slot-'));
  try {
    writeFileSync(join(dir, '.runner'), `\uFEFF${JSON.stringify({ AgentId: '7', AgentName: 'peek-auras-slot-2-1234', GitHubUrl: 'https://github.com/caraminden/Peek-Auras', WorkFolder: '_work' })}`);
    let t = 0;
    const procs = [{ pid: 10, ppid: 1, path: join(dir, 'bin', 'Runner.Listener'), cpu: 1, mem: 1, reaped: 0 }];
    const sampler = new Sampler({ os: 'linux', now: () => (t += 30_000), times: () => ({ idle: t, total: t * 2 }), procs: () => procs });
    await sampler.take();
    const s = (await sampler.take())!;
    assert.deepEqual([s.runners[0].name, s.runners[0].repo], ['peek-auras-slot-2-1234', 'caraminden/peek-auras']);
  } finally {
    rmSync(dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test("linuxProcs reads the time of a process's reaped children", () => {
  const dir = mkdtempSync(join(tmpdir(), 'proc-'));
  mkdirSync(join(dir, '77'));
  // fields after the command: state ppid ... utime(14) stime(15) cutime(16) cstime(17)
  writeFileSync(join(dir, '77', 'stat'), '77 (a b) S 5 0 0 0 0 0 0 0 0 0 100 50 300 100 ' + '0 '.repeat(10) + '\n');
  assert.equal(linuxProcs(dir)[0].reaped, 4);
});

test('memory that several processes of a Linux runner share counts once, and a process whose share cannot be read counts whole (#2905)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'proc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true })); // timing-ok: own temp dir
  const GB = 1024 ** 3;
  const add = (pid: number, ppid: number, exe: string, pssKb: number | null) => {
    mkdirSync(join(dir, String(pid)));
    // 2 GB resident each (field 24, in 4 KB pages).
    writeFileSync(join(dir, String(pid), 'stat'), `${pid} (node) S ${ppid} ${'0 '.repeat(19)}${(2 * GB) / 4096}\n`);
    symlinkSync(exe, join(dir, String(pid), 'exe'));
    if (pssKb !== null) writeFileSync(join(dir, String(pid), 'smaps_rollup'), `5604595be000-7ffef2068000 ---p 00000000 00:00 0  [rollup]\nRss:             2097152 kB\nPss:             ${pssKb} kB\nPss_Anon:             1 kB\n`);
  };
  // Four processes of 2 GB, 1.5 GB of it one block all four map: 4 x 0.5 + 1.5 = 3.5 GB held, where their RSS adds up to 8.
  const each = (0.5 + 1.5 / 4) * 1024 ** 2;
  add(10, 1, '/opt/actions-runner-citadel/bin/Runner.Listener', each);
  for (const pid of [11, 12, 13]) add(pid, 10, '/usr/bin/node', each);
  assert.deepEqual(runnerUse(linuxProcs(dir), null).runners, [{ dir: '/opt/actions-runner-citadel', cpu: null, mem: 3.5 * GB, pss: true }]);
  // One that ended since the list was made holds nothing, and the sum is still exact.
  add(15, 10, '/usr/bin/node', each);
  const listed = linuxProcs(dir);
  rmSync(join(dir, '15'), { recursive: true }); // timing-ok: own temp dir
  assert.deepEqual(runnerUse(listed, null).runners, [{ dir: '/opt/actions-runner-citadel', cpu: null, mem: 3.5 * GB, pss: true }]);
  // One more that can't be read: its whole 2 GB, and the sum is still marked, so it isn't discounted as an old agent's.
  add(14, 10, '/usr/bin/node', null);
  assert.deepEqual(runnerUse(linuxProcs(dir), null).runners, [{ dir: '/opt/actions-runner-citadel', cpu: null, mem: 5.5 * GB, pss: true }]);
  // None can be read: the plain sum, as an old agent's.
  for (const pid of [10, 11, 12, 13]) rmSync(join(dir, String(pid), 'smaps_rollup')); // timing-ok: own temp dir
  assert.deepEqual(runnerUse(linuxProcs(dir), null).runners, [{ dir: '/opt/actions-runner-citadel', cpu: null, mem: 10 * GB }]);
});

test("a sample: nothing on the first look, then percentages of the whole PC, named from each runner's .runner file", async () => {
  let t = 1_000_000;
  let procs = [{ pid: 10, ppid: 1, path: '/opt/actions-runner-vault/bin/Runner.Listener', cpu: 2, mem: 100, reaped: 0, pss: () => 60 }];
  let times = { idle: 1000, total: 2000 };
  const sampler = new Sampler({ os: 'linux', dir: '/', now: () => t, times: () => times, procs: () => procs, identity: (dir: string) => ({ name: `PC-${dir.length}`, repo: 'caraminden/vault' }) });
  assert.equal(await sampler.take(), null);
  t += 30_000;
  times = { idle: 1250, total: 3000 };
  procs = [{ ...procs[0], cpu: 2 + 48 }];
  const s = (await sampler.take())!;
  assert.equal(s.cpu, 75);
  assert.equal(s.os, 'linux');
  assert.ok(s.cores >= 1 && s.mem_total > s.mem_free);
  // 48 CPU seconds in 30 seconds is 1.6 cores' worth: that over the PC's cores.
  assert.deepEqual(s.runners, [{ name: 'PC-25', repo: 'caraminden/vault', dir: '/opt/actions-runner-vault', cpu: Math.round((48 / (30 * s.cores)) * 1000) / 10, mem: 60, pss: true }]);
});

test('a Windows agent asks for the hard restarts on its second look, the first that makes a sample', async () => {
  let t = 1_000_000;
  const asked: boolean[] = [];
  const run = async ({ args }: { args: string[] }) => {
    asked.push(args.includes('-Restarts'));
    return { code: 0, output: JSON.stringify({ procs: [], queue: 1, quser: null, hv: null, temp: null, ...(args.includes('-Restarts') ? { restarts: ['2026-11-11T13:29:00.0000000Z'] } : {}) }) };
  };
  const sampler = new Sampler({ os: 'windows', dir: '/', run, now: () => t, times: () => ({ idle: t / 2, total: t }), tools: async () => ({}) });
  assert.equal(await sampler.take(), null);
  t += 30_000;
  assert.deepEqual((await sampler.take()).restarts, ['2026-11-11T13:29:00.0000000Z']);
  t += 30_000;
  assert.equal((await sampler.take()).restarts, undefined);
  assert.deepEqual(asked, [false, true, false]);
});

test('a Windows agent says whether MSVC is there in its samples, looking again every 10 minutes (#2390)', async () => {
  const vswhere = 'C:\\VS\\Microsoft Visual Studio\\Installer\\vswhere.exe';
  const env = { 'ProgramFiles(x86)': 'C:\\VS' };
  const asked: string[][] = [];
  const answer =
    (code: number, output: string) =>
    async ({ command, args }: { command: string; args: string[] }) => (asked.push([command, ...args]), { code, output });
  assert.equal(await msvcHere(answer(0, ''), env, () => false), false, 'no Visual Studio installer at all');
  assert.equal(asked.length, 0);
  const lib = 'C:\\VS\\Windows Kits\\10\\Lib';
  const kits = (files: string[]) => (f: PathLike) => [vswhere, ...files].includes(String(f).replaceAll('/', '\\'));
  const versions = (dir: string) => (dir.replaceAll('/', '\\') === lib ? ['10.0.19041.0', '10.0.22621.0'] : []);
  const sdk = [`${lib}\\10.0.22621.0\\um\\x64\\kernel32.lib`, `${lib}\\10.0.22621.0\\um\\x64\\dbghelp.lib`];
  assert.equal(await msvcHere(answer(0, 'C:\\BuildTools\r\n'), env, kits(sdk), versions), true);
  assert.equal(await msvcHere(answer(0, 'C:\\BuildTools\r\n'), env, kits([]), versions), false, 'link.exe but no Windows SDK: LNK1181 on dbghelp.lib');
  assert.equal(await msvcHere(answer(0, 'C:\\BuildTools\r\n'), env, kits([sdk[0]]), versions), false, 'an SDK half installed, without dbghelp.lib');
  const fail = (code: string) => () => {
    throw Object.assign(new Error(code), { code });
  };
  assert.equal(await msvcHere(answer(0, 'C:\\BuildTools\r\n'), env, kits(sdk), fail('ENOENT')), false, 'no Windows Kits folder');
  assert.equal(await msvcHere(answer(0, 'C:\\BuildTools\r\n'), env, kits(sdk), fail('EACCES')), null, "a folder it can't read: no word");
  const moved = async ({ command }: { command: string; args: string[] }) => (command === 'reg' ? { code: 0, output: '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows Kits\\Installed Roots\r\n    KitsRoot10    REG_SZ    D:\\Kits\\10\\\r\n' } : { code: 0, output: 'C:\\BuildTools' });
  const movedLib = (dir: string) => (dir.replaceAll('/', '\\') === 'D:\\Kits\\10\\Lib' ? ['10.0.26100.0'] : []);
  const movedSdk = ['kernel32.lib', 'dbghelp.lib'].map((f) => `D:\\Kits\\10\\Lib\\10.0.26100.0\\um\\x64\\${f}`);
  assert.equal(await msvcHere(moved, env, kits(movedSdk), movedLib), true, 'an SDK on another drive, found through its KitsRoot10');
  const staleKey = (dir: string) => (dir.startsWith('D:') ? fail('ENOENT')() : versions(dir));
  assert.equal(await msvcHere(moved, env, kits(sdk), staleKey), true, 'a stale KitsRoot10 still finds the SDK in its default folder');
  assert.ok(asked[0].includes('Microsoft.VisualStudio.Component.VC.Tools.x86.x64') && asked[0].includes('*'), "asks for the C++ tools in any product, Build Tools' too");
  assert.equal(await msvcHere(answer(0, '\r\n'), env, () => true), false, 'Visual Studio without its C++ tools');
  assert.equal(await msvcHere(answer(-1, 'could not start'), env, () => true), null, "vswhere didn't run: no word");
  let t = 1_000_000;
  const looks: (boolean | null)[] = [true, null, false];
  const run = async () => ({ code: 0, output: JSON.stringify({ procs: [], queue: 1, quser: null, hv: null, temp: null }) });
  const sampler = new Sampler({ os: 'windows', dir: '/', run, now: () => t, times: () => ({ idle: t / 2, total: t }), msvc: async () => looks.shift() ?? null } as ConstructorParameters<typeof Sampler>[0]);
  assert.equal(await sampler.take(), null);
  const said: unknown[] = [];
  for (let i = 0; i < 41; i++) {
    t += 30_000;
    const s = await sampler.take();
    said.push(s && 'msvc' in s ? s.msvc : undefined);
  }
  assert.deepEqual([said[0], said[19], said[20], said[39], said[40]], [true, true, true, true, false], 'kept between looks; a look that got no word keeps the last');
  assert.equal(looks.length, 0, 'three looks in 41 samples');
});

test('a line that arrives in pieces comes back whole: the sampler reads one long line of JSON', async () => {
  const { code, output } = await runCommand({ command: '/bin/sh', args: ['-c', 'echo first; printf "%s" \'{"procs":[[1,0,"sy\'; sleep 0.2; printf "%s" \'stem32",2,3]]\'; sleep 0.2; echo "}"'] }, process.env);
  assert.equal(code, 0);
  assert.deepEqual(output.split('\n'), ['first', '{"procs":[[1,0,"system32",2,3]]}']);
});

// Standing runners retired (runner pool P7, #2426): the files an older install left go at the first connect, and the
// slice's old CPU quota on plain Linux is lifted once.
test("dropRetired deletes each retired file in the agent's folder, leaves the rest, and says which went", () => {
  const dir = mkdtempSync(join(scratch.dir, 'retired-'));
  for (const n of ['caps.json', 'keep-runners.ps1', 'add-runner.sh', 'start-runner.ps1', 'slots.json', 'runner-slot.ps1']) writeFileSync(join(dir, n), 'x');
  const said: string[] = [];
  assert.deepEqual(
    dropRetired(dir, (l: string) => said.push(l)),
    ['caps.json', 'keep-runners.ps1', 'add-runner.sh', 'start-runner.ps1'],
  );
  for (const n of RETIRED_FILES) assert.equal(existsSync(join(dir, n)), false, n);
  assert.ok(existsSync(join(dir, 'slots.json')) && existsSync(join(dir, 'runner-slot.ps1')), "the slots' own files stay");
  assert.match(said.join('\n'), /Deleted the retired standing-runner files: caps\.json, keep-runners\.ps1, add-runner\.sh, start-runner\.ps1\./);
  // Nothing left: nothing said. One that won't go (a folder by that name here) is logged, and the rest still go.
  said.length = 0;
  assert.deepEqual(
    dropRetired(dir, (l: string) => said.push(l)),
    [],
  );
  assert.equal(said.length, 0);
  mkdirSync(join(dir, 'ships.json'));
  writeFileSync(join(dir, 'slept.json'), '[]');
  assert.deepEqual(
    dropRetired(dir, (l: string) => said.push(l)),
    ['slept.json'],
  );
  assert.match(said[0], /Couldn't delete the retired ships\.json/);
});

test("SelfUpdate's connect deletes the retired files, so an agent that updated loses them once its new version is up", () => {
  const dir = mkdtempSync(join(scratch.dir, 'retired-connect-'));
  writeFileSync(join(dir, 'asleep.json'), '{}');
  writeFileSync(join(dir, 'remove-runner.ps1'), '');
  const updater = new SelfUpdate({ jobs: { dir, appUrl: 'http://x', busy: null, draining: null }, slots: { slots: {}, ticking: false }, report: async () => true, supervised: true });
  updater.connected();
  assert.equal(existsSync(join(dir, 'asleep.json')), false);
  assert.equal(existsSync(join(dir, 'remove-runner.ps1')), false);
});

test("plain Linux: the slice's retired CPU quota is lifted live and from its unit file once, and nothing runs where there is none", async () => {
  const units = mkdtempSync(join(scratch.dir, 'slice-'));
  const ran: string[] = [];
  let code = 0;
  const run = async (c: { command: string; args: string[] }) => (ran.push([c.command, ...c.args].join(' ')), { code, output: code ? 'Failed to set unit properties' : '' });
  // In WSL the installer made no slice file: nothing to lift.
  assert.equal(await clearSliceQuota({ run, units }), false);
  assert.deepEqual(ran, []);
  const file = join(units, SLICE);
  writeFileSync(file, '[Unit]\nDescription=Citadel CI runners, capped together\n[Slice]\nCPUAccounting=yes\nCPUQuota=1200%\n');
  // systemd refuses: the file stays as it was, for the next start to try again.
  code = 1;
  const said: string[] = [];
  assert.equal(await clearSliceQuota({ run, units, log: (l: string) => said.push(l) }), false);
  assert.match(readFileSync(file, 'utf8'), /CPUQuota=1200%/);
  assert.match(said[0], /Couldn't lift the retired CPU cap on citadel-runners\.slice: Failed to set unit properties/);
  code = 0;
  ran.length = 0;
  assert.equal(await clearSliceQuota({ run, units }), true);
  assert.deepEqual(ran, [`systemctl set-property --runtime ${SLICE} CPUQuota=`, 'systemctl daemon-reload']);
  assert.equal(readFileSync(file, 'utf8'), '[Unit]\nDescription=Citadel CI runners\n[Slice]\nCPUAccounting=yes\n');
  // Once: a file with no quota runs nothing.
  ran.length = 0;
  assert.equal(await clearSliceQuota({ run, units }), false);
  assert.deepEqual(ran, []);
});

// One-job runners (runner pool P2, #2269): Citadel's start op, and the agent's own watch on the slots it started.
const ONCE = 'ab'.repeat(24);
const NAME = 'pool-m7-w1-j123';
const start = (slot: number, name = `pool-m7-w${slot}-j${slot}00`) => ({ id: ID, op: 'start', scheme: 3, slot, once: ONCE, name });

test("a start names a scheme, a slot of 1 to 16, a one-time id and the runner's pool name, and runs only runner-slot", () => {
  assert.deepEqual(checkJob({ id: ID, op: 'start', scheme: 3, slot: 16, once: ONCE, name: NAME }), { id: ID, op: 'start', scheme: 3, slot: 16, once: ONCE, name: NAME });
  for (const bad of [{ slot: 0 }, { slot: 17 }, { slot: '1' }, { once: ONCE.toUpperCase() }, { once: `${ONCE}; calc` }, { once: undefined }, { name: undefined }, { name: 'peek-desktop' }, { name: `${NAME}; calc` }, { extra: 1 }]) {
    assert.throws(() => checkJob({ id: ID, op: 'start', scheme: 3, slot: 1, once: ONCE, name: NAME, ...bad }), Error, JSON.stringify(bad));
  }
  // The agent's own slot ops never come from Citadel.
  for (const op of ['stop', 'state', 'update']) assert.throws(() => checkJob({ id: ID, op, scheme: 3, slot: 1 }), /refused/);
  const win = jobCommand(checkJob(start(2)), 'C:\\agent', 'http://perigee:8574', 'C:\\Windows', 'windows');
  assert.match(win.command, /powershell\.exe$/);
  assert.deepEqual(win.args.slice(5), [join('C:\\agent', 'runner-slot.ps1'), '-Op', 'Start', '-Scheme', '3', '-Slot', '2', '-Once', ONCE, '-CitadelUrl', 'http://perigee:8574']);
  assert.deepEqual(jobCommand(checkJob(start(2)), '/a', 'u', undefined, 'linux').args, ['/a/runner-slot.sh', 'start', '3', '2', ONCE, 'u']);
  // A desktop job's start (P6): only `session: true`, which runs the script with -Session, and never on Linux.
  const desk = checkJob({ ...start(2), session: true });
  assert.equal('session' in desk && desk.session, true);
  assert.deepEqual(jobCommand(desk, 'C:\\agent', 'u', 'C:\\Windows', 'windows').args.slice(-1), ['-Session']);
  assert.throws(() => jobCommand(desk, '/a', 'u', undefined, 'linux'), /Windows session/);
  for (const session of [false, 'true', 1]) assert.throws(() => checkJob({ ...start(2), session }), /refused/, String(session));
  // Its owner's upload cap (friends' PCs F4): only a whole number of Mbit/s, passed to runner-slot for the slot's .env.
  const capped = checkJob({ ...start(2), upload_mbps: 20 });
  assert.deepEqual(jobCommand(capped, 'C:\\agent', 'u', 'C:\\Windows', 'windows').args.slice(-2), ['-UploadMbps', '20']);
  assert.deepEqual(jobCommand(capped, '/a', 'u', undefined, 'linux').args, ['/a/runner-slot.sh', 'start', '3', '2', ONCE, 'u', '20']);
  assert.deepEqual(jobCommand(checkJob({ ...start(2), session: true, upload_mbps: 5 }), 'C:\\agent', 'u', 'C:\\Windows', 'windows').args.slice(-3), ['-Session', '-UploadMbps', '5']);
  for (const upload_mbps of [0, 2.5, '20', '20; calc', 10_001]) assert.throws(() => checkJob({ ...start(2), upload_mbps }), Error, String(upload_mbps));
  // A stop goes by the slot folder's repo name only: it asks Citadel nothing, so it works once the loan has ended.
  assert.deepEqual(jobCommand({ op: 'stop', repo: 'peek', slot: 2 }, '/a', 'u', undefined, 'linux').args, ['/a/runner-slot.sh', 'stop', 'peek', '2']);
  assert.deepEqual(jobCommand({ op: 'stop', repo: 'peek', slot: 2 }, 'C:\\agent', 'u', 'C:\\Windows', 'windows').args.slice(6), ['-Op', 'Stop', '-Repo', 'peek', '-Slot', '2']);
  for (const repo of [undefined, '..', 'a b', 'x;calc']) assert.throws(() => jobCommand({ op: 'stop', repo, slot: 2 }, '/a', 'u', undefined, 'linux'), /repo name/, String(repo));
  assert.deepEqual(jobCommand({ op: 'state' }, '/a', 'u', 'C:\\Windows', 'windows').args.slice(6), ['-Op', 'State']);
});

test("the state op's lines read, and what doesn't read is skipped", () => {
  assert.deepEqual(slotStates('{"repo":"peek","slot":1,"running":true,"job":"test"}\r\nnoise\n{"repo":"peek","slot":"2","running":false}\n{"running":false,"repo":"delve","slot":3,"exit":0}'), [
    { repo: 'peek', slot: 1, running: true, job: 'test' },
    { repo: 'delve', slot: 3, running: false, exit: 0 },
  ]);
});

/** A SlotWatch over faked scripts: `states` is what the state op prints next; every op run is kept, with its arguments in `args`. */
function slotWorld() {
  const dir = mkdtempSync(join(tmpdir(), 'slots-'));
  const f = {
    dir,
    now: Date.UTC(2026, 10, 28),
    states: [] as object[],
    ran: [] as string[],
    args: [] as string[][],
    posted: [] as Record<string, unknown>[],
    down: false,
    failUpdate: false,
    unpooled: false,
    /** While set, a start waits on it: the agent can be "killed" mid-start. */
    hold: null as Promise<void> | null,
  };
  const run = async ({ args }: { args: string[] }) => {
    const op = args.includes('-Op') ? args[args.indexOf('-Op') + 1].toLowerCase() : args[1];
    f.ran.push(op);
    f.args.push(args.slice(args.indexOf('-Op')));
    if (op === 'state') return { code: 0, output: f.states.map((x) => JSON.stringify(x)).join('\n') };
    if (op === 'start') {
      if (f.hold) await f.hold;
      return { code: 0, output: `started peek slot 1\nslot: C:\\citadel-pool\\peek\\${args.includes('-Session') ? 'desktop' : 'slot'}-${args[args.indexOf('-Slot') + 1]}` };
    }
    if (op === 'update' && f.failUpdate) return { code: 1, output: 'GitHub is away' };
    return { code: 0, output: 'ok' };
  };
  const make = () => {
    const jobs = new JobRunner({ dir, appUrl: 'http://citadel', token: 'ccm_1_x', run, os: 'windows' });
    const watch = new SlotWatch({
      jobs,
      now: () => f.now,
      post: async (b: Record<string, unknown>) => {
        if (f.down) return false;
        f.posted.push(b);
        return true;
      },
    });
    // Citadel's pool message: a machine that lends to a pooled scheme. `unpooled` leaves a fresh agent's default, which is idle.
    if (!f.unpooled) watch.pool(true);
    return { jobs, watch };
  };
  return { f, ...make(), make };
}

test("a started slot is watched: its job, its end with the launcher's code, each naming its runner, and a copy update once no slot runs", async () => {
  const { f, jobs, watch } = slotWorld();
  try {
    // At its first start the copy is due: the update runs under the job lock.
    await watch.tick();
    assert.deepEqual(f.ran, ['state', 'update']);
    f.ran.length = 0;
    assert.equal((await jobs.handle(start(1, NAME))).ok, true);
    assert.deepEqual(f.posted, [{ scheme: 3, slot: 1, os: 'windows', event: 'started', runner: NAME }]);
    f.now += 1000;
    f.states = [{ repo: 'peek', slot: 1, running: true, job: 'test (linux)' }];
    await watch.tick();
    f.states = [{ repo: 'peek', slot: 1, running: false, job: 'test (linux)', exit: 0 }];
    f.now += SLOT_IDLE_MS * 2;
    await watch.tick();
    assert.deepEqual(f.posted.slice(1), [
      { scheme: 3, slot: 1, os: 'windows', event: 'took', runner: NAME, job: 'test (linux)' },
      { scheme: 3, slot: 1, os: 'windows', event: 'ended', runner: NAME, code: 0 },
    ]);
    // Watching nothing, with the copy fresh: no script runs at all.
    assert.deepEqual(f.ran, ['start', 'state', 'state']);
    await watch.tick();
    assert.deepEqual(f.ran, ['start', 'state', 'state']);
  } finally {
    rmSync(f.dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test('a machine no pooled scheme lends to does nothing: no state, no update, no job lock, until Citadel says a pooled scheme uses it', async () => {
  const { f, make } = slotWorld();
  try {
    f.unpooled = true;
    const { jobs, watch } = make();
    // A fresh agent (copied 0) is due an update, but not before a pooled scheme uses the machine.
    await watch.tick();
    assert.deepEqual(f.ran, []);
    assert.equal(jobs.busy, null);
    watch.pool(true);
    await watch.tick();
    assert.deepEqual(f.ran, ['state', 'update']);
    watch.pool(false);
    watch.copied = 0;
    f.ran.length = 0;
    await watch.tick();
    assert.deepEqual(f.ran, [], 'switched off again: no update');
    // A start can only come from a pooled scheme: it counts as the word, ahead of the flag.
    await jobs.handle(start(1, NAME));
    assert.equal(watch.pooled, true);
  } finally {
    rmSync(f.dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test("a desktop job's runner, in the slot's own desktop folder, is stopped by its repo too", async () => {
  const { f, jobs, watch } = slotWorld();
  try {
    await watch.tick();
    await jobs.handle({ ...start(3), session: true });
    assert.ok(f.args.at(-1)!.includes('-Session'));
    f.states = [{ repo: 'peek', slot: 3, running: true }];
    f.now += SLOT_IDLE_MS + 1;
    await watch.tick();
    assert.deepEqual(f.args.at(-1), ['-Op', 'Stop', '-Repo', 'peek', '-Slot', '3']);
  } finally {
    rmSync(f.dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test("a standby runner (#2639) is stopped idle at its name's limit, 15 minutes, not 2", async () => {
  const { f, jobs, watch } = slotWorld();
  try {
    await watch.tick();
    await jobs.handle(start(4, 'pool-m7-w4-i15smf2k1a'));
    f.states = [{ repo: 'peek', slot: 4, running: true }];
    f.now += SLOT_IDLE_MS + 1;
    f.ran.length = 0;
    await watch.tick();
    assert.deepEqual(f.ran, ['state'], 'past 2 minutes: still standing');
    f.now += 15 * 60_000 - SLOT_IDLE_MS;
    await watch.tick();
    assert.deepEqual(f.args.at(-1), ['-Op', 'Stop', '-Repo', 'peek', '-Slot', '4']);
    assert.ok(f.posted.some((p) => p.event === 'stopped' && p.runner === 'pool-m7-w4-i15smf2k1a'));
  } finally {
    rmSync(f.dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test('a runner with no job after 2 minutes is stopped by its repo, and an agent started again carries on its watch and its unsent reports', async () => {
  const { f, jobs, watch, make } = slotWorld();
  try {
    await watch.tick();
    await jobs.handle(start(2));
    await jobs.handle({ ...start(5), scheme: 4 });
    f.states = [
      { repo: 'peek', slot: 2, running: true },
      { repo: 'peek', slot: 5, running: true },
    ];
    f.now += SLOT_IDLE_MS - 1;
    f.ran.length = 0;
    await watch.tick();
    assert.deepEqual(f.ran, ['state']);
    // Citadel is away when the idle runners are stopped: the reports wait.
    f.down = true;
    f.now += 2;
    f.states = [{ repo: 'peek', slot: 2, running: true }];
    await watch.tick();
    assert.deepEqual(f.ran, ['state', 'state', 'stop']);
    assert.deepEqual(f.args.at(-1), ['-Op', 'Stop', '-Repo', 'peek', '-Slot', '2']);
    assert.equal(f.posted.length, 2);
    // A new agent (the old one killed) reads slots.json: slot 5 ended while it was gone, and the stop's report goes too.
    f.down = false;
    f.states = [];
    await make().watch.tick();
    assert.deepEqual(
      f.posted.slice(2).map((p) => `${p.slot} ${p.event} ${p.runner}`),
      ['2 stopped pool-m7-w2-j200', '5 ended pool-m7-w5-j500'],
    );
  } finally {
    rmSync(f.dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test('a slot started again before a tick saw its last runner end reports that one ended first', async () => {
  const { f, jobs, watch } = slotWorld();
  try {
    await watch.tick();
    await jobs.handle(start(1, 'pool-m7-w1-aaaaaa'));
    // Its runner exits within the 15 seconds before the next look, and Citadel starts the slot again.
    await jobs.handle(start(1, 'pool-m7-w1-bbbbbb'));
    assert.deepEqual(
      f.posted.map((p) => `${p.event} ${p.runner}`),
      ['started pool-m7-w1-aaaaaa', 'ended pool-m7-w1-aaaaaa', 'started pool-m7-w1-bbbbbb'],
    );
  } finally {
    rmSync(f.dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test('an agent killed during a start reports that runner ended at its next start, so Citadel takes it off GitHub', async () => {
  const { f, jobs, watch, make } = slotWorld();
  try {
    await watch.tick();
    let release = () => {};
    f.hold = new Promise((r) => {
      release = r;
    });
    const going = jobs.handle(start(3, NAME));
    await until('the start is running', () => f.ran.includes('start'));
    // The agent dies here: its watch never hears the start end. The next one finds the start it saved before running it.
    const next = make();
    await next.watch.flush();
    assert.deepEqual(f.posted, [{ scheme: 3, slot: 3, os: 'windows', event: 'ended', runner: NAME }]);
    f.hold = null;
    release();
    await going;
    assert.ok(!Object.keys(next.watch.slots).some((k) => k.startsWith('pending/')), 'the next agent keeps no pending start');
  } finally {
    rmSync(f.dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test('a copy 25 days past its last good update drains the slots: no start meanwhile, the update once they end, and a failed one tried again in 10 minutes', async () => {
  const { f, jobs, watch } = slotWorld();
  try {
    await watch.tick();
    await jobs.handle(start(1, NAME));
    f.states = [{ repo: 'peek', slot: 1, running: true, job: 'build' }];
    // A busy slot all along: a day on, the update waits for it.
    f.now += COPY_EVERY_MS + 1;
    f.ran.length = 0;
    await watch.tick();
    assert.deepEqual(f.ran, ['state']);
    assert.equal(jobs.busy, null);
    f.now += COPY_MAX_MS;
    await watch.tick();
    assert.match(String(jobs.draining), /draining/);
    assert.match((await jobs.handle(start(2))).output, /draining slots/);
    // Only starts wait: Citadel's other jobs still run.
    assert.equal((await jobs.handle({ id: ID, op: 'list' })).ok, true);
    // The slot ends; the update takes the lock over, fails, and lets starts in until its next try.
    f.failUpdate = true;
    f.states = [{ repo: 'peek', slot: 1, running: false, exit: 0 }];
    await watch.tick();
    assert.deepEqual(f.ran.slice(-2), ['state', 'update']);
    assert.equal(jobs.busy, null);
    assert.equal(jobs.draining, null);
    f.ran.length = 0;
    // With a slot busy again, a failed update's drain waits a day: starts run meanwhile.
    await jobs.handle(start(4));
    f.states = [{ repo: 'peek', slot: 4, running: true, job: 'build' }];
    f.now += COPY_RETRY_MS + 1;
    await watch.tick();
    assert.equal(jobs.draining, null);
    f.now += COPY_EVERY_MS;
    await watch.tick();
    assert.match(String(jobs.draining), /draining/);
    f.states = [{ repo: 'peek', slot: 4, running: false, exit: 0 }];
    await watch.tick();
    assert.equal(jobs.draining, null, 'the update ran and failed again, ending the drain');
    f.ran.length = 0;
    f.states = [];
    f.now += COPY_RETRY_MS - 1;
    await watch.tick();
    assert.deepEqual(f.ran, []);
    f.failUpdate = false;
    f.now += 2;
    await watch.tick();
    assert.deepEqual(f.ran, ['state', 'update']);
    f.ran.length = 0;
    f.now += 1000;
    await watch.tick();
    assert.deepEqual(f.ran, [], 'a good update is good for a day');
  } finally {
    rmSync(f.dir, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test('reconnect waits (#2430, as machine-agent.mjs since #2416): backoff to 60 s plus 0-10 s of jitter, 600 s after a replace, and 0-3 s while Citadel restarts', () => {
  const at = (random: number) => () => random;
  assert.equal(reconnectWait({ retry: 0, random: at(0) }), 1);
  assert.equal(reconnectWait({ retry: 3, random: at(0.5) }), 13, '8 s of backoff and 5 of jitter');
  assert.equal(reconnectWait({ retry: 9, random: at(0) }), 60, 'the backoff stops at 60 s');
  assert.equal(reconnectWait({ err: { replaced: true }, retry: 9, random: at(0.5) }), 605);
  // A fleet's agents land 0-10 s apart, not at one instant.
  assert.equal(reconnectWait({ retry: 9, random: at(0.999) }) > 69.9, true);
  // Restarting: the first dial within 1 s, then every 1-3 s with no backoff, until fastUntil.
  const fast = { fastUntil: 2_000, now: 1_000 };
  assert.equal(reconnectWait({ ...fast, retry: 0, random: at(0.5) }), 0.5);
  assert.equal(reconnectWait({ ...fast, retry: 9, random: at(0) }), 1);
  assert.equal(reconnectWait({ ...fast, retry: 9, random: at(0.999) }) < 3, true);
  assert.equal(reconnectWait({ fastUntil: 2_000, now: 2_000, retry: 9, random: at(0) }), 60, 'after the window, backoff again');
  // A replaced agent still waits its 600 s, restart or not: dialling at once would drop the other copy.
  assert.equal(reconnectWait({ ...fast, err: { replaced: true }, retry: 0, random: at(0) }), 600);
});

test("Citadel's restarting notice (#2430): the runner agent redials at once and every few seconds, not on its 1-2-4-8 s backoff", async () => {
  // Four drops after the notice: on the fast path each wait is at most 3 s; on the backoff the fourth is 8 s or more. The waits
  // the agent logs say which, with no clock.
  const root = mkdtempSync(join(scratch.dir, 'restarting-'));
  quietPowershell(root);
  const installed = join(root, 'agent');
  mkdirSync(installed);
  copyFileSync(join(import.meta.dirname, '..', 'public', 'runner-agent.mjs'), join(installed, 'runner-agent.mjs'));
  copyFileSync(join(import.meta.dirname, '..', 'public', 'tool-install.mjs'), join(installed, 'tool-install.mjs'));
  writeFileSync(join(root, 'token'), 'ccm_1_test\n');
  const dials: number[] = [];
  const server = createServer((req, res) => {
    req.resume();
    if (!req.url?.startsWith('/api/machines/connect')) return void res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    dials.push(Date.now());
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    // The first stream says the server is going down, then every stream drops, as while the next server comes up.
    res.end(dials.length === 1 ? `data: ${JSON.stringify({ restarting: true })}\n\n` : '');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  const agent = spawn(process.execPath, [join(installed, 'runner-agent.mjs'), `http://127.0.0.1:${port}`, '--token-file', join(root, 'token'), '--os', 'windows', '--sample-ms', '60000', '--log', join(root, 'agent.log')], { env: { ...process.env, SystemRoot: join(root, 'win') }, stdio: 'ignore' });
  try {
    await until('four redials after the notice', async () => dials.length >= 5);
    const log = readFileSync(join(root, 'agent.log'), 'utf8');
    const waits = [...log.matchAll(/Retrying in (\d+)s/g)].slice(0, 4).map((m) => Number(m[1]));
    assert.ok(waits.length === 4 && waits.every((w) => w <= 3), log);
  } finally {
    await stopProcs([agent]);
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('logs (#2443): the agent log alone, or one slot of a repo; any other field is refused', () => {
  assert.deepEqual(checkJob({ id: ID, op: 'logs' }), { id: ID, op: 'logs' });
  assert.deepEqual(checkJob({ id: ID, op: 'logs', repo: 'cantrips', slot: 16 }), { id: ID, op: 'logs', repo: 'cantrips', slot: 16 });
  for (const bad of [
    { id: ID, op: 'logs', path: '/etc/passwd' },
    { id: ID, op: 'logs', repo: 'cantrips' },
    { id: ID, op: 'logs', slot: 1 },
    { id: ID, op: 'logs', repo: 'cantrips', slot: 1, file: 'slot.log' },
    { id: ID, op: 'logs', repo: '../etc', slot: 1 },
    { id: ID, op: 'logs', repo: '..', slot: 1 },
    { id: ID, op: 'logs', repo: 'a/b', slot: 1 },
    { id: ID, op: 'logs', repo: 'cantrips', slot: 17 },
    { id: ID, op: 'logs', repo: 'cantrips', slot: '1' },
  ])
    assert.throws(() => checkJob(bad), /refused/, JSON.stringify(bad));
});

test('logs (#2443): the slot script is run with the op and the checked repo and slot, on both OSes', () => {
  const job = { id: ID, op: 'logs', repo: 'cantrips', slot: 2 };
  assert.deepEqual(jobCommand(job, '/agent', 'http://x', undefined, 'linux').args, ['/agent/runner-slot.sh', 'logs', 'cantrips', '2']);
  assert.deepEqual(jobCommand({ id: ID, op: 'logs' }, '/agent', 'http://x', undefined, 'linux').args, ['/agent/runner-slot.sh', 'logs']);
  const win = jobCommand(job, 'C:\\agent', 'http://x', 'C:\\Windows', 'windows').args;
  assert.deepEqual(win.slice(-6), ['-Op', 'Logs', '-Repo', 'cantrips', '-Slot', '2']);
});

// #2529, #2576: an install Citadel asks for runs each tool's installer as SYSTEM; its end is told by the tools look, not the installers' word alone.
test('the CI tools install: done only once the look finds them, failed with each reason otherwise, one at a time', async () => {
  const run = (answer: (args: string[]) => { code: number; output: string }) => {
    const calls: string[][] = [];
    const fn = async ({ args }: { args: string[] }) => (calls.push(args), answer(args));
    return Object.assign(fn, { calls });
  };
  const make = (r: ReturnType<typeof run>, look: () => Promise<Record<string, boolean>>, os = 'windows') => {
    const said: Record<string, unknown>[] = [];
    const found: Record<string, boolean>[] = [];
    let envs = 0;
    let t = 1000;
    const i = new ToolInstall({ dir: 'C:\\agent', os, run: r as never, look, env: () => envs++, report: (b: object) => void said.push(b as Record<string, unknown>), found: (f: Record<string, boolean>) => void found.push(f), now: () => (t += 1000) });
    return { i, said, found, envs: () => envs };
  };
  const ok = run(() => ({ code: 0, output: 'install-tools: done' }));
  const a = make(ok, async () => ({ msvc: true, 'dotnet-8': true, 'godot-4.7.2-mono': true, gpu: false }));
  await a.i.start(['msvc', 'dotnet-8', 'godot-4.7.2-mono', 'gpu', 'dotnet-8']);
  assert.deepEqual(
    ok.calls.map((c) => c.slice(4).join(' ')),
    ['-File C:\\agent/install-msvc.ps1', '-File C:\\agent/install-tools.ps1 -Tool dotnet-8', '-File C:\\agent/install-tools.ps1 -Tool godot-4.7.2-mono'].map((c) => c.replace('/', process.platform === 'win32' ? '\\' : '/')),
    'each installable tool once, in turn; no installer for a GPU',
  );
  assert.deepEqual(ok.calls[0].slice(0, 4), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass']);
  assert.deepEqual(
    a.said.map((b) => b.state),
    ['running', 'done'],
  );
  assert.deepEqual(a.said[1].tools, ['msvc', 'dotnet-8', 'godot-4.7.2-mono']);
  assert.equal(a.found.length, 1, 'the sampler hears it at once');
  assert.equal(a.envs(), 1, "the slots' tools env is written after");
  assert.equal(a.i.running, false);

  const restart = make(
    run(() => ({ code: 3010, output: 'install-msvc: done; a restart of the PC finishes it' })),
    async () => ({ msvc: false }),
  );
  await restart.i.start(['msvc']);
  assert.deepEqual(restart.said.at(-1), { state: 'failed', since: 2000, tools: ['msvc'], found: { msvc: false }, why: 'the installer wants the PC restarted before the C++ Build Tools can be found', at: 3000 });

  // One fails, the other installs: failed, naming the one and why; the look still runs, so the other's word goes out.
  const some = make(
    run((args) => (args.includes('dotnet-8') ? { code: 2, output: 'install-tools: downloading\ninstall-tools: couldn’t download dotnet-install.ps1 from Microsoft: offline' } : { code: 0, output: 'install-tools: done' })),
    async () => ({ 'dotnet-8': false, 'godot-4.7.2-mono': true }),
  );
  await some.i.start(['dotnet-8', 'godot-4.7.2-mono']);
  assert.equal(some.said.at(-1)?.why, 'the .NET 8 SDK: couldn’t download dotnet-install.ps1 from Microsoft: offline');
  assert.deepEqual(some.found, [{ 'dotnet-8': false, 'godot-4.7.2-mono': true }]);

  const blocked = make(
    run(() => ({ code: 1, output: 'some log line\ninstall-msvc: Windows on this PC is too old for Visual Studio 2022 Build Tools' })),
    async () => {
      throw new Error('not looked at');
    },
  );
  await blocked.i.start(['msvc']);
  assert.equal(blocked.said.at(-1)?.why, 'the C++ Build Tools: Windows on this PC is too old for Visual Studio 2022 Build Tools');

  const half = make(
    run(() => ({ code: 0, output: 'install-msvc: done' })),
    async () => ({ msvc: false }),
  );
  await half.i.start(['msvc']);
  assert.match(String(half.said.at(-1)?.why), /said done, but the C\+\+ Build Tools still can't be found/);

  const linux = make(
    run(() => ({ code: 0, output: '' })),
    async () => ({}),
    'linux',
  );
  await linux.i.start(['dotnet-8']);
  assert.equal(linux.said.at(-1)?.state, 'failed');
  const none = make(
    run(() => ({ code: 0, output: '' })),
    async () => ({}),
  );
  await none.i.start(['gpu', 'C:\\evil']);
  assert.match(String(none.said.at(-1)?.why), /none of the tools asked for/);

  // A second ask while one runs starts nothing, and a self-update waits for it.
  let finish = (_: { code: number; output: string }) => {};
  const slow = Object.assign(async () => new Promise<{ code: number; output: string }>((r) => (finish = r)), { calls: [] as string[][] });
  const s = make(slow as never, async () => ({ msvc: true }));
  const first = s.i.start(['msvc']);
  await s.i.start(['msvc']);
  assert.equal(s.said.filter((b) => b.state === 'running').length, 2, 'said again, not run again');
  const updater = new SelfUpdate({ jobs: { dir: '/x', appUrl: '', busy: null, draining: null }, slots: { slots: {}, ticking: false }, report: async () => true, supervised: true });
  updater.install = s.i;
  assert.equal(updater.busy(), INSTALLING);
  finish({ code: 0, output: 'install-msvc: done' });
  await first;
  assert.equal(updater.busy(), null);
});

// #2576: the slots' GODOT and DOTNET_ROOT lines come from where the tools are, written only when they change.
test("the agent's @tools.env: a line for each tool found where Citadel puts it, rewritten only on a change, gone with the tools", () => {
  const files = new Map<string, string>();
  const io = (here: string[]) => ({
    exists: (p: string) => here.includes(p),
    read: (f: string) => {
      const t = files.get(f);
      if (t === undefined) throw new Error('ENOENT');
      return t;
    },
    write: (f: string, t: string) => void files.set(f, t),
    remove: (f: string) => void files.delete(f),
    env: { ProgramFiles: 'C:\\Program Files' },
  });
  const godot = 'C:\\Godot\\Godot_v4.7.2-stable_mono_win64\\Godot_v4.7.2-stable_mono_win64_console.exe';
  const both = [godot, 'C:\\Program Files\\dotnet\\dotnet.exe'];
  assert.deepEqual(toolsEnvLines(io(both).exists, io(both).env), [`GODOT=${godot}`, 'DOTNET_ROOT=C:\\Program Files\\dotnet']);
  assert.equal(writeToolsEnv(io([])), false, 'nothing found, no file: nothing to write');
  assert.equal(writeToolsEnv(io(both)), true);
  assert.match(files.get(TOOLS_ENV) ?? '', /\r\nGODOT=C:\\Godot\\.+_console\.exe\r\nDOTNET_ROOT=C:\\Program Files\\dotnet\r\n$/);
  assert.equal(TOOLS_ENV, 'C:\\citadel-pool\\@tools.env');
  assert.equal(writeToolsEnv(io(both)), false, 'the same lines: not written again');
  assert.equal(writeToolsEnv(io([godot])), true);
  assert.doesNotMatch(files.get(TOOLS_ENV) ?? '', /DOTNET_ROOT/);
  assert.equal(writeToolsEnv(io([])), true);
  assert.equal(files.has(TOOLS_ENV), false, 'no tools left: the file goes');
});
