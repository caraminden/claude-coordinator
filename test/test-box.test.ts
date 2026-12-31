// The Windows test box Citadel makes on a lent PC (friends' PCs F10, #2423): its owner ticks it (refused on Home or a VM),
// Citadel makes the box's row as the PC's VM, the PC's agent asks each minute what the box should be (run, save while its
// PC is short on memory or paused, off once unticked) and gets a join code while the box joins; once the PC says it's gone, its row
// goes too. The agent's side writes what Citadel wants and starts the PC's SYSTEM task only when there is something to do.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { editionFrom } from '../public/machine-agent.mjs';
import { LOOK_ISO_MS, readStatus, settled, wantFile, watchTestBox } from '../public/machine-testbox-agent.mjs';
import { Store, type Machine } from '../src/db.ts';
import { hashJoinCode } from '../src/machine-join.ts';
import { spellsKey } from '../src/machine-notices.ts';
import { DEFAULT_MANNERS, mannersKey, mannersOf, type OwnerUse } from '../src/owner-busy.ts';
import { dropMachine } from '../src/routes/machines.ts';
import { lendScript } from '../src/routes/machine-lend.ts';
import { boxAsk, boxTick, type BoxApp } from '../src/routes/test-box.ts';
import { boxCannot, boxInUse, boxKey, boxLeftovers, boxName, boxStatus, boxView, cleanStatus, forgetBox, holds, setBoxStatus, TestBoxes, wantOf, type BoxSetting } from '../src/test-box.ts';

const dir = mkdtempSync(join(tmpdir(), 'test-box-'));
// timing-ok: own temp dir
after(() => rmSync(dir, { recursive: true, force: true }));

const report = (os_name: string, os = 'windows') => JSON.stringify({ os, os_name, host: 'X' });

function setup(osName = 'Windows 11 Pro') {
  const store = new Store(':memory:');
  const sam = store.createUser({ name: 'Sam', login: 'sam' });
  const peek = store.createProject('Peek Auras', null, sam.id);
  const pc = store.createMachine('sams-pc', 'x', 'Sam', sam.id);
  store.updateMachine(pc.id, { report: report(osName) });
  store.setMachineRole(pc.id, 'ci', { on: true, projects: [peek.id] });
  const free: OwnerUse = { pause: null, busy: null, held: null };
  let use = free;
  const sent: string[] = [];
  const logs: string[] = [];
  const clock = { now: Date.now(), startedAt: 0, inUse: false };
  const app: BoxApp = {
    store,
    testBoxes: new TestBoxes({ store, now: () => clock.now, startedAt: () => clock.startedAt, use: () => use, inUse: () => clock.inUse, log: (l) => void logs.push(l) }),
    machines: { list: () => [] },
    broadcast: (e) => void sent.push((e as { type: string }).type),
  };
  const ask = (body: Record<string, unknown>, now = Date.now()) => boxAsk(app, host(), body, now, async (m) => store.deleteMachine(m.id));
  const host = () => store.getMachine(pc.id)!;
  const status = (state: string, text = '') => ({ status: { state, text } });
  return { store, app, ask, sam, peek, host, status, sent, logs, clock, hold: (u: OwnerUse | null) => (use = u ?? free) };
}

test('ticking makes the box as the PC’s own VM, owned by its owner, lending the screen and CI to the PC’s CI schemes', () => {
  const { store, app, peek, host } = setup();
  boxTick(app, host(), true, 'Sam');
  const s = store.getSetting<BoxSetting>(boxKey(host().id))!;
  assert.equal(s.on, true);
  const box = store.getMachine(s.box!)!;
  assert.equal(box.name, 'sams-pc-box');
  assert.equal(box.vm_of, host().id);
  assert.equal(box.owner_id, host().owner_id);
  assert.equal(box.token_hash, '', 'no token until the box joins with its code');
  const lent = (role: string) => store.machineRoles(box.id).find((r) => r.role === role && r.on)?.projects;
  assert.deepEqual([lent('screen'), lent('ci')], [[peek.id], [peek.id]]);
  // Ticked again (a second tab): the same box, not a second one.
  boxTick(app, host(), true, 'Sam');
  assert.equal(store.getSetting<BoxSetting>(boxKey(host().id))!.box, box.id);
  assert.equal(store.listMachines().length, 2);
});

test('a PC lent to every scheme and everyone there lends its box the same way, and a PC removed takes its box and its setting with it', () => {
  const { store, app, peek, host } = setup();
  store.setMachineRole(host().id, 'ci', { projects: [peek.id], everyScheme: [peek.id], caps: { everyone: true } });
  boxTick(app, host(), true, 'Sam');
  const box = store.getMachine(store.getSetting<BoxSetting>(boxKey(host().id))!.box!)!;
  for (const role of ['screen', 'ci']) {
    const caps = store.machineRoles(box.id).find((r) => r.role === role)?.caps;
    assert.equal(caps?.every_scheme, true, role);
    assert.equal(caps?.everyone, true, `${role}: everyone's turns there, or its jobs wait on a lend card`);
  }
  assert.equal(forgetBox(store, box), undefined, 'the box itself has no box');
  assert.equal(forgetBox(store, host())?.id, box.id);
  assert.equal(store.getSetting(boxKey(host().id)), null);
  assert.equal(forgetBox(store, host()), undefined, 'nothing left the second time');
});

test('Home, a VM, a Mac and a PC whose agent can’t yet tell its edition are refused with the reason the card shows', () => {
  for (const [name, want] of [
    ['Windows 11 Home', /Windows 11 Home has no Hyper-V/],
    ['Windows 10', /Update this PC/],
  ] as const) {
    const { app, host } = setup(name);
    assert.throws(() => boxTick(app, host(), true, 'Sam'), want);
  }
  const { store, app, host } = setup();
  const vm = store.createMachine('a-vm', '', 'Sam', host().owner_id!);
  store.linkMachineVm(vm.id, host().id);
  assert.throws(() => boxTick(app, store.getMachine(vm.id)!, true, 'Sam'), /not inside another VM/);
  assert.equal(boxView(store, store.getMachine(vm.id)!), null, 'a VM shows no option');
  store.updateMachine(host().id, { report: report('macOS 15', 'macos') });
  assert.equal(boxView(store, host()), null, 'nor does a Mac');
  assert.equal(boxCannot({ vm_of: null, report: report('Windows 11 Enterprise') }, { state: 'cannot', text: 'Hyper-V is off in the firmware', at: 0 }), 'Hyper-V is off in the firmware');
  for (const ok of ['Windows 11 Pro', 'Windows 11 Enterprise', 'Windows 10 Education']) assert.equal(boxCannot({ vm_of: null, report: report(ok) }, null), null, ok);
});

test('the PC’s agent is told run, then save while its PC is short on memory, paused or outside its hours, and run again after', async () => {
  const { app, ask, host, status, hold } = setup();
  assert.equal((await ask(status('none'))).want, 'off', 'nothing until ticked');
  boxTick(app, host(), true, 'Sam');
  assert.deepEqual(await ask(status('none')), { want: 'run', name: 'sams-pc-box', code: null });
  hold({ pause: null, busy: { why: 'only 2 GB free', since: 0, anyway: false, memory: true }, held: null });
  assert.equal((await ask(status('running'))).want, 'save');
  hold({ pause: null, busy: { why: 'only 2 GB free', since: 0, anyway: true, memory: true }, held: null });
  assert.equal((await ask(status('saved'))).want, 'run', '"Run CI anyway" runs the box too');
  hold({ pause: null, busy: null, held: 'on battery' });
  assert.equal((await ask(status('running'))).want, 'save');
  hold(null);
  assert.equal((await ask(status('saved'))).want, 'run');
  assert.equal(holds({ pause: { words: 'for an hour' } as OwnerUse['pause'], busy: null }), 'paused for an hour');
  assert.equal(wantOf({ on: true, box: null, by: 'Sam', at: 0 }, null), 'off', 'no row, no box');
});

test('a join code comes only while the box joins, kept across asks, for the box’s own row', async () => {
  const { store, app, ask, host, status } = setup();
  boxTick(app, host(), true, 'Sam');
  const t0 = 1_000_000;
  const a = await ask(status('joining'), t0);
  assert.match(a.code!, /^cj_[2-9A-HJ-NP-Z]{12}$/);
  assert.equal((await ask(status('joining'), t0 + 60_000)).code, a.code, 'the same code a minute later');
  assert.notEqual((await ask(status('joining'), t0 + 11 * 60_000)).code, a.code, 'a fresh one before the 15 minutes run out');
  assert.equal((await ask(status('running'), t0 + 12 * 60_000)).code, null);
  const box = store.getSetting<BoxSetting>(boxKey(host().id))!.box;
  assert.equal(store.takeMachineJoin(hashJoinCode(a.code!), t0 + 61_000)?.machine_id, box, 'the code joins as the box’s row, not a new one');
});

test('unticking says off; once the PC says the box is gone its row leaves the page and nothing is kept', async () => {
  const { store, app, ask, host, status, sent } = setup();
  boxTick(app, host(), true, 'Sam');
  const box = store.getSetting<BoxSetting>(boxKey(host().id))!.box!;
  boxTick(app, host(), false, 'Sam');
  assert.equal((await ask(status('removing'))).want, 'off');
  assert.ok(store.getMachine(box), 'kept while the PC is still removing it');
  sent.length = 0;
  assert.deepEqual(await ask(status('none')), { want: 'off', name: null, code: null });
  assert.equal(store.getMachine(box), undefined);
  assert.equal(store.getSetting(boxKey(host().id)), null);
  assert.ok(sent.includes('machines'), 'the page hears');
  // Its row removed on the Machines page instead: the box is taken away too.
  boxTick(app, host(), true, 'Sam');
  store.deleteMachine(store.getSetting<BoxSetting>(boxKey(host().id))!.box!);
  assert.equal((await ask(status('running'))).want, 'off');
});

test("a box's row removed and its id given to someone else's machine: the PC's box is taken away, and no code is made for that machine", async () => {
  const { store, app, ask, host, status } = setup();
  const kim = store.createUser({ name: 'Kim', login: 'kim' });
  const boxOf = () => store.getSetting<BoxSetting>(boxKey(host().id))!.box!;
  /** The box's row goes, and SQLite gives its id to the next machine added. */
  const reuse = () => {
    store.deleteMachine(boxOf());
    const other = store.createMachine('kims-pc', 'y', 'Kim', kim.id);
    assert.equal(other.id, boxOf(), 'the id is reused');
    return other;
  };
  boxTick(app, host(), true, 'Sam');
  const kims = reuse();
  assert.deepEqual(await ask(status('joining')), { want: 'off', name: null, code: null });
  await ask(status('none'));
  assert.ok(store.getMachine(kims.id), "Kim's machine stays");
  store.deleteMachine(kims.id);
  // Ticked again before the PC asked: a row of its own, not Kim's.
  boxTick(app, host(), true, 'Sam');
  const again = reuse();
  boxTick(app, host(), true, 'Sam');
  assert.notEqual(boxOf(), again.id);
  assert.equal(store.getMachine(boxOf())!.vm_of, host().id);
  assert.equal(store.getMachine(again.id)!.vm_of, null);
});

test('statuses from the PC are checked at the door, and the box’s name fits the page’s 30 characters', () => {
  assert.throws(() => cleanStatus({ state: 'rm -rf' }), /state/);
  assert.throws(() => cleanStatus('x'), /status/);
  assert.deepEqual(cleanStatus({ state: 'failed', text: `bad\u0007 ${'x'.repeat(400)}` }, 5), { state: 'failed', text: `bad  ${'x'.repeat(295)}`, at: 5 });
  assert.equal(
    boxName('sams-pc', () => false),
    'sams-pc-box',
  );
  const long = 'a-very-long-machine-name-here-x';
  assert.equal(
    boxName(long, () => false),
    'a-very-long-machine-name-h-box',
  );
  const taken = new Set(['sams-pc-box', 'sams-pc-box-2']);
  assert.equal(
    boxName('sams-pc', (n) => taken.has(n)),
    'sams-pc-box-3',
  );
  for (const n of [boxName(long, () => false), boxName(long, (n) => !n.endsWith('-9'))]) assert.ok(n.length <= 30, n);
});

test('the agent reads its edition from the registry, so Home shows as Home', () => {
  const reg = (id: string) => `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\r\n    EditionID    REG_SZ    ${id}\r\n`;
  assert.equal(editionFrom(reg('Core')), ' Home');
  assert.equal(editionFrom(reg('CoreSingleLanguage')), ' Home');
  assert.equal(editionFrom(reg('Professional')), ' Pro');
  assert.equal(editionFrom(reg('EnterpriseS')), ' Enterprise');
  assert.equal(editionFrom(reg('Education')), ' Education');
  assert.equal(editionFrom(null), '');
});

test('the lend paste inside the box says so, and runs no WSL setup or second admin prompt there', async () => {
  const box = await lendScript({ url: 'http://citadel.zip', code: 'cj_ABCDEFGHJKLM', box: true, node: 'v24.11.1' });
  assert.match(box, /^\$Box = \$true\r$/m);
  assert.match(await lendScript({ url: 'http://citadel.zip', code: 'cj_ABCDEFGHJKLM', node: 'v24.11.1' }), /^\$Box = \$false\r$/m);
});

const noPwsh = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0 ? false : 'no pwsh on PATH';

test("lend-admin's WSL and test box steps run on a PC and are skipped inside the box", { skip: noPwsh }, () => {
  const admin = readFileSync(join(import.meta.dirname, '..', 'tools', 'lend', 'lend-admin.ps1'), 'utf8');
  const part = (from: string, to: string) => admin.slice(admin.indexOf(from), admin.indexOf(to));
  const steps = join(dir, 'admin-steps.ps1');
  writeFileSync(steps, part('# 3. WSL 2', '# 4.') + part('# 5.', '\nSave\n'));
  const r = spawnSync(
    'pwsh',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      [
        // No WSL on this PC yet, and it runs Home, so the test box step stops at saying so.
        `function wsl.exe { $script:asked += " $args"; $global:LASTEXITCODE = if ($args[0] -eq '--version') { 1 } else { 0 } }`,
        `function Get-CimInstance { [pscustomobject]@{ Caption = 'Microsoft Windows 11 Home' } }`,
        `foreach ($Box in $false, $true) {`,
        `  $script:asked = ''; $result = @{ wsl = 'here'; testbox = 'none'; why = @{} }`,
        `  . '${steps}' | Out-Null`,
        `  "$Box|$($result.wsl)|$($result.testbox)|$($script:asked.Trim())"`,
        `}`,
      ].join('\n'),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(
    r.stdout
      .trim()
      .split('\n')
      .filter((l) => l.includes('|')),
    ['False|installed|home|--version --install --no-distribution', 'True|here|none|--version'],
  );
});

test('the agent side: what the task last said, what Citadel wants written down, and the task started only when there is work', async () => {
  const agent = join(dir, 'agent');
  mkdirSync(agent);
  assert.deepEqual(readStatus(agent), { state: 'no-task', text: '' });
  writeFileSync(join(agent, 'test-box-status.json'), '﻿{"state":"running","text":"ok"}');
  assert.deepEqual(readStatus(agent), { state: 'running', text: 'ok' });
  assert.equal(readStatus(agent, () => '{').state, 'failed');
  assert.equal(settled('run', 'running'), true);
  assert.equal(settled('run', 'saved'), false);
  assert.equal(settled('save', 'needs-iso'), true);
  assert.equal(settled('off', 'none'), true);
  assert.equal(wantFile({ want: 'run', name: 'Bad Name', code: null }, 'x'), null);
  assert.equal(wantFile({ want: 'nuke', name: 'a' }, 'x'), null);
  assert.equal(JSON.parse(wantFile({ want: 'run', name: 'sams-pc-box', code: '$(evil)' }, 'http://c/')!).code, null);

  let answer: Record<string, unknown> = { want: 'run', name: 'sams-pc-box', code: null };
  const posts: string[] = [];
  const runs: string[][] = [];
  const w = watchTestBox({
    appUrl: 'http://c',
    auth: {},
    dir: agent,
    statusDir: agent,
    log: () => {},
    every: 3_600_000,
    post: async (body) => (posts.push(body), { ok: true, json: async () => answer }),
    run: ((_f: string, args: string[]) => void runs.push(args)) as never,
  });
  try {
    await w.tick();
    assert.equal(runs.length, 1, 'a want written for the first time starts the task once');
    await w.tick();
    assert.equal(runs.length, 1, 'running and wanted running: nothing to do');
    assert.deepEqual(JSON.parse(readFileSync(join(agent, 'test-box-want.json'), 'utf8')), { want: 'run', name: 'sams-pc-box', code: null, url: 'http://c' });
    assert.deepEqual(JSON.parse(posts.at(-1)!), { status: { state: 'running', text: 'ok' }, kit: null }, 'no kit line from a kit that does not update itself');
    answer = { want: 'save', name: 'sams-pc-box', code: null };
    await w.tick();
    assert.deepEqual(runs.at(-1), ['/run', '/tn', 'Citadel test box'], 'a change starts the task');
    const n = runs.length;
    writeFileSync(join(agent, 'test-box-status.json'), '{"state":"failed","text":"Stopped: no room"}');
    answer = { want: 'run', name: 'sams-pc-box', code: null };
    await w.tick();
    assert.equal(runs.length, n + 1, 'a change of want tries at once');
    await w.tick();
    assert.equal(runs.length, n + 1, 'a fresh failure waits half an hour before trying again');
    answer = { want: 'run', name: 'sams-pc-box', code: 'cj_ABCDEFGHJKLM' };
    await w.tick();
    assert.equal(runs.length, n + 1, 'a new join code alone is no new word: a failed join still waits');
    assert.equal(JSON.parse(readFileSync(join(agent, 'test-box-want.json'), 'utf8')).code, 'cj_ABCDEFGHJKLM', 'but the file has the code for the next try');
  } finally {
    w.stop();
  }
});

/** dropMachine's app, with only what a PC leaving reaches stubbed (test/machine-role-cards.test.ts's shape). */
const dropApp = (store: Store): Parameters<typeof dropMachine>[0] =>
  ({
    store,
    machines: { list: () => [], disconnect: () => {}, links: { forget: () => {} } },
    runner: { turnLine: { forget: () => {} } },
    ciLoad: { forget: () => {} },
    jobs: { drop: () => {} },
    broadcast: () => {},
  }) as never; // dropMachine takes the whole App: these are the parts a drop reaches

test('a removed PC takes its manners, kept copy, notices and box with it: a new PC given its id inherits none of them', async () => {
  const { store, app, host, sam } = setup();
  const id = host().id;
  boxTick(app, host(), true, 'Sam');
  const box = store.getSetting<BoxSetting>(boxKey(id))!.box!;
  store.setSetting(mannersKey(id), { hours: { from: '09:00', to: '17:00', zone: 'America/Los_Angeles' }, battery: false });
  store.setSetting(`machine-kept:${id}`, { keep: { host: 'SAMS-PC', instance: 'a' }, off: [{ host: 'SAMS-PC', instance: 'b' }] });
  store.setSetting(spellsKey(id), { away: { since: 1, sent: 1 } });
  setBoxStatus(id, { state: 'running', text: '', at: 1 });
  assert.notDeepEqual(mannersOf(store, id), DEFAULT_MANNERS);
  await dropMachine(dropApp(store), host());
  assert.equal(store.getMachine(box), undefined, 'its box row goes with it');
  // SQLite gives the highest id again once its row is gone: the next PC added is this one's id.
  const again = store.createMachine('dans-pc', 'y', 'Sam', sam.id);
  assert.equal(again.id, id, 'the id is reused, so the checks below are about the new PC');
  assert.deepEqual(mannersOf(store, again.id), DEFAULT_MANNERS);
  assert.equal(store.getSetting(`machine-kept:${again.id}`), null);
  assert.equal(store.getSetting(spellsKey(again.id)), null);
  assert.equal(store.getSetting(boxKey(again.id)), null);
  assert.equal(boxStatus(again.id), null, "the box's last word, kept in memory, goes too");
});

test("removing a Windows PC says what of its test box stays there and the admin PowerShell that takes it off; none where it can't be", () => {
  const { store, app, host } = setup();
  const never = boxLeftovers(host());
  assert.ok(never, "a Pro PC's admin step installed the task even if the box was never ticked");
  assert.match(never, /Unregister-ScheduledTask -TaskName 'Citadel test box'/);
  boxTick(app, host(), true, 'Sam');
  // The box's row name never reaches it: only box.json, which the PC's task wrote when it made the VM, names one to remove.
  assert.ok(!boxLeftovers(host())!.includes('sams-pc-box'));
  const home = setup('Windows 11 Home');
  assert.equal(boxLeftovers(home.host()), null);
  const vm = store.getMachine(store.getSetting<BoxSetting>(boxKey(host().id))!.box!)!;
  assert.equal(boxLeftovers(vm), null, 'a box has no box of its own');
  const linux = setup('Ubuntu 24.04');
  linux.store.updateMachine(linux.host().id, { report: report('Ubuntu 24.04', 'linux') });
  assert.equal(boxLeftovers(linux.host()), null);
  const old = setup();
  setBoxStatus(old.host().id, { state: 'no-task', text: '', at: 1 });
  assert.equal(boxLeftovers(old.host()), null, 'its agent says no task was ever installed');
  setBoxStatus(old.host().id, { state: 'none', text: '', at: 1 }); // statuses are the module's, and every setup's PC is id 1
});

/** Run the leftovers PowerShell with Windows' commands stood in for; box-host.ps1's stand-in ends with `state`. */
function runLeftovers(state: string) {
  const { host } = setup();
  const pf = join(dir, `pf-${Math.random().toString(36).slice(2)}`);
  const kit = join(pf, 'Citadel', 'test-box');
  mkdirSync(join(kit, 'status'), { recursive: true });
  writeFileSync(join(kit, 'box-host.ps1'), '');
  const log = join(pf, 'log.txt');
  // Each stand-in says what it was asked; box-host.ps1's reads the want it was given, registers both tasks again and writes
  // its status, as the real one does (Register-KitTasks, since #2584).
  const stubs = [
    `function Stop-ScheduledTask { param($TaskName) Add-Content '${log}' "stop $TaskName" }`,
    `function Unregister-ScheduledTask { param($TaskName, $Confirm) Add-Content '${log}' "unregister $TaskName$(if (-not (Test-Path '${kit}')) { ' after the kit went' })" }`,
    `function powershell.exe { $d = $args[$args.IndexOf('-AgentDir') + 1]; Add-Content '${log}' "box-host $($args[$args.IndexOf('-File') + 1]) want $(Get-Content "$d/test-box-want.json" -Raw)"; Add-Content '${log}' 'register Citadel test box'; Add-Content '${log}' 'register Citadel test box GPU'; Set-Content '${kit}/status/test-box-status.json' '{"state":"${state}","text":""}' }`,
    `$env:ProgramFiles = '${pf}'`,
    `$env:TEMP = '${pf}'`,
  ].join('\n');
  // A backslash path joins on Linux's pwsh too once it's a slash.
  const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `${stubs}\n${boxLeftovers(host())!.replace(/\\/g, '/')}`], { encoding: 'utf8' });
  return { r, kit, lines: readFileSync(log, 'utf8').trim().split(/\r?\n/) };
}

test("the leftovers PowerShell takes the task away first, has the kit's own box-host remove the box, and deletes the kit only once it says none", { skip: noPwsh }, () => {
  const done = runLeftovers('none');
  assert.equal(done.r.status, 0, done.r.stderr);
  assert.equal(done.r.stderr.trim(), '');
  assert.deepEqual(done.lines.slice(0, 4), ['stop Citadel test box', 'unregister Citadel test box', 'stop Citadel test box GPU', 'unregister Citadel test box GPU'], 'the tasks go first (the hourly GPU look too, #2581), so neither can start the box again');
  assert.match(done.lines[4]!, /^box-host .*Citadel\/test-box\/box-host\.ps1 want \{"want":"off"\}/, 'box-host.ps1 removes only the VM its box.json names, a half-built disk too');
  assert.equal(existsSync(done.kit), false, 'the kit and its status folder go');
  const left = new Set(['Citadel test box', 'Citadel test box GPU']);
  for (const l of done.lines) {
    if (l.startsWith('register ')) left.add(l.slice('register '.length));
    if (l.startsWith('unregister ')) left.delete(l.slice('unregister '.length));
  }
  assert.deepEqual([...left], [], "box-host's run put both tasks back, so they go again after it, before the kit they run");
  const stuck = runLeftovers('failed');
  assert.equal(stuck.r.status, 0, stuck.r.stderr);
  assert.match(stuck.r.stdout, /The box is still there: .*box-host\.log says why\./);
  assert.equal(existsSync(join(stuck.kit, 'box-host.ps1')), true, 'kept, so running it again can still remove the box');
});

test('a box waiting on a restart is settled, and one waiting on its ISO looks again every few minutes, not every minute', async () => {
  assert.equal(settled('run', 'needs-restart'), true);
  assert.equal(settled('run', 'needs-iso'), false);
  const agent = join(dir, 'agent-iso');
  mkdirSync(agent);
  const status = join(agent, 'test-box-status.json');
  writeFileSync(status, '{"state":"needs-iso","text":"Download the ISO"}');
  let clock = Date.now();
  utimesSync(status, clock / 1000, clock / 1000);
  const runs: string[][] = [];
  const w = watchTestBox({
    appUrl: 'http://c',
    auth: {},
    dir: agent,
    statusDir: agent,
    log: () => {},
    every: 3_600_000,
    now: () => clock,
    post: async () => ({ ok: true, json: async () => ({ want: 'run', name: 'sams-pc-box', code: null }) }),
    run: ((_f: string, args: string[]) => void runs.push(args)) as never,
  });
  try {
    await w.tick();
    assert.equal(runs.length, 1, 'its first word starts the task');
    clock += 60_000;
    await w.tick();
    assert.equal(runs.length, 1, 'a minute on: the task looked moments ago');
    clock += LOOK_ISO_MS;
    await w.tick();
    assert.equal(runs.length, 2, 'past LOOK_ISO_MS since the task last wrote: it looks again');
  } finally {
    w.stop();
  }
});

/** Pause on box-host.ps1: Save-VM refused (a GPU-partitioned box) or not; returns the status it wrote and whether it stopped the VM. */
function pause(saveRefused: boolean) {
  const k = join(dir, `pause-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(k, 'status'), { recursive: true });
  const log = join(k, 'calls.log');
  copyFileSync(join(import.meta.dirname, '..', 'tools', 'win-test-box', 'box-host.ps1'), join(k, 'box-host.ps1'));
  const r = spawnSync(
    'pwsh',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      [
        `. '${join(k, 'box-host.ps1')}' -AgentDir '${k}'`,
        '$vm = [pscustomobject]@{ State = "Running" }',
        'function Get-VM { $vm }',
        saveRefused ? `function Save-VM { throw "GPU partition" }` : `function Save-VM { Add-Content '${log}' save }`,
        `function Stop-VM { Add-Content '${log}' stop }`,
        'Invoke-Save @{ name = "box" }',
      ].join('\n'),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const status = JSON.parse(readFileSync(join(k, 'status', 'test-box-status.json'), 'utf8')) as { state: string; text: string };
  return { status, calls: existsSync(log) ? readFileSync(log, 'utf8').trim().split(/\r?\n/) : [] };
}

test('Pause says the box was shut down and starts fresh when Save-VM is refused, and says saved when it worked', { skip: noPwsh }, () => {
  const refused = pause(true);
  assert.deepEqual(refused.calls, ['stop']);
  assert.match(refused.status.text, /Shut down/);
  assert.match(refused.status.text, /starts fresh/);
  assert.doesNotMatch(refused.status.text, /starts again where it was/);
  const ok = pause(false);
  assert.deepEqual(ok.calls, ['save']);
  assert.match(ok.status.text, /^Saved .*starts again where it was/);
});

type Made = { name: string; setup?: boolean };
/**
 * box-host's Invoke-Run (or `fn`) with Hyper-V stood in for: `box` is box.json before (null: none, and no VM), `was` the
 * last status, `build` new-test-box.ps1's exit code, `cred` whether the box takes the saved password, `atBoot` the VM's
 * AutomaticStartAction. `calls` is what was done, in order.
 */
function runBox(o: { box: Made | null; was?: string; build?: number; cred?: boolean; atBoot?: string; fn?: string }) {
  const k = join(dir, `run-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(k, 'status'), { recursive: true });
  const log = join(k, 'calls.log');
  copyFileSync(join(import.meta.dirname, '..', 'tools', 'win-test-box', 'box-host.ps1'), join(k, 'box-host.ps1'));
  if (o.box) writeFileSync(join(k, 'box.json'), JSON.stringify(o.box));
  if (o.was) writeFileSync(join(k, 'status', 'test-box-status.json'), JSON.stringify({ state: o.was, text: '' }));
  const script = [
    `. '${join(k, 'box-host.ps1')}' -AgentDir '${k}'`,
    `$script:vm = ${o.box ? `[pscustomobject]@{ State = 'Running'; AutomaticStartAction = '${o.atBoot ?? 'Start'}' }` : '$null'}`,
    'function Get-VM { $script:vm }',
    'function New-VM { }',
    `function Set-VM { param($VM, $AutomaticStartAction) Add-Content '${log}' "at boot $AutomaticStartAction"; $VM.AutomaticStartAction = $AutomaticStartAction }`,
    `function Save-VM { Add-Content '${log}' save }`,
    `function Get-WindowsOptionalFeature { [pscustomobject]@{ State = 'Enabled' } }`,
    `function Get-CimInstance { [pscustomobject]@{ TotalVisibleMemorySize = 32MB; NumberOfLogicalProcessors = 16 } }`,
    `function Find-Iso { [pscustomobject]@{ Name = 'Win11.iso'; FullName = 'Win11.iso' } }`,
    'function Remove-LeftDisk { }',
    `function powershell.exe {`,
    `  Add-Content '${log}' "new-test-box $(if ($args -contains '-IsoPath') { 'from the ISO' } else { 'as it is' })"`,
    `  $script:vm = [pscustomobject]@{ State = 'Running'; AutomaticStartAction = 'Start' }`,
    `  if (${o.build ?? 0}) { "Stopped: the guest isn't done after an hour" }`,
    `  $global:LASTEXITCODE = ${o.build ?? 0}`,
    `}`,
    `function Test-BoxCred { $${o.cred ?? true} }`,
    `function Set-BoxRelay { Add-Content '${log}' relay; $true }`,
    'function Test-Joined { $true }',
    `function Sync-BoxGpu { '' }`,
    `${o.fn ?? 'Invoke-Run'} ([pscustomobject]@{ want = 'run'; name = 'box'; code = $null; url = 'http://c:1' })`,
  ].join('\n');
  const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.stderr.trim(), '');
  return {
    made: JSON.parse(readFileSync(join(k, 'box.json'), 'utf8')) as Made,
    status: JSON.parse(readFileSync(join(k, 'status', 'test-box-status.json'), 'utf8')) as { state: string; text: string },
    calls: existsSync(log) ? readFileSync(log, 'utf8').trim().split(/\r?\n/) : [], // raw-read-ok: spawnSync has ended, and its lines are plain words
  };
}

test('a box whose first build failed is finished on a later run before it joins, and box.json says when its setup is done', { skip: noPwsh }, () => {
  const failed = runBox({ box: null, build: 1 });
  assert.deepEqual(failed.calls, ['new-test-box from the ISO', 'at boot Nothing'], 'not relayed or joined, and Windows already leaves it off at boot');
  assert.deepEqual(failed.made, { name: 'box', setup: false });
  assert.equal(failed.status.state, 'failed');
  const still = runBox({ box: failed.made, was: 'failed', build: 1, atBoot: 'Nothing' });
  assert.equal(still.calls[0], 'new-test-box as it is');
  assert.ok(!still.calls.includes('relay'), 'still not joined');
  assert.deepEqual(still.made, failed.made);
  assert.match(still.status.text, /untick the test box and tick it again for a new one\. the guest isn't done after an hour/, 'the way out comes before the reason, which the card may cut');
  const done = runBox({ box: failed.made, was: 'failed', atBoot: 'Nothing' });
  assert.equal(done.calls[0], 'new-test-box as it is');
  assert.equal(done.calls.at(-1), 'relay', 'finished, so it goes on to join');
  assert.deepEqual(done.made, { name: 'box', setup: true });
  assert.equal(done.status.state, 'running');
  const early = runBox({ box: failed.made, was: 'failed', atBoot: 'Nothing', cred: false, build: 1 });
  assert.equal(early.calls[0], 'new-test-box as it is', 'a box still setting up may have no account yet: not read as a changed password');
  const fresh = runBox({ box: null });
  assert.deepEqual(fresh.calls, ['new-test-box from the ISO', 'at boot Nothing', 'relay']);
  assert.deepEqual(fresh.made, { name: 'box', setup: true });
});

test('a working box is never made again: one from before box.json kept its setup is done if it was running, and only looked at otherwise', { skip: noPwsh }, () => {
  const known = runBox({ box: { name: 'box', setup: true }, was: 'saved', atBoot: 'Nothing' });
  assert.deepEqual(known.calls, ['relay']);
  const running = runBox({ box: { name: 'box' }, was: 'running', atBoot: 'Nothing' });
  assert.deepEqual(running.calls, ['relay']);
  assert.deepEqual(running.made, { name: 'box', setup: true });
  // Saved, or off since its PC started: new-test-box.ps1 finds guest-setup.done in the box and ends at once.
  const saved = runBox({ box: { name: 'box' }, was: 'saved', atBoot: 'Nothing' });
  assert.equal(saved.calls[0], 'new-test-box as it is');
  assert.deepEqual(saved.made, { name: 'box', setup: true });
  assert.equal(saved.status.state, 'running');
  const password = runBox({ box: { name: 'box' }, was: 'failed', atBoot: 'Nothing', cred: false });
  assert.deepEqual(password.calls, [], 'its password was changed inside it: said at once, not after an hour of waiting');
  assert.match(password.status.text, /saved password for the box doesn't work/);
});

test('Windows never starts the box at boot, whichever run finds it', { skip: noPwsh }, () => {
  assert.deepEqual(runBox({ box: { name: 'box', setup: true } }).calls, ['at boot Nothing', 'relay']);
  assert.deepEqual(runBox({ box: { name: 'box', setup: false }, fn: 'Invoke-Save' }).calls, ['at boot Nothing', 'save']);
});

const LOW = 'only 2.1 GB of memory free, and the next job needs 4 GB';
const SHORT = { pause: null, busy: { why: LOW, since: 0, anyway: false, memory: true }, held: null } satisfies OwnerUse;

test('a busy spell never takes the box down while something runs in it, and nothing new starts there meanwhile', async () => {
  const { store, app, ask, host, status, hold, clock, logs } = setup();
  boxTick(app, host(), true, 'Sam');
  const box = store.getSetting<BoxSetting>(boxKey(host().id))!.box!;
  assert.equal((await ask(status('running'))).want, 'run');
  assert.equal(app.testBoxes!.boxHold(box), null);
  clock.inUse = true;
  hold(SHORT);
  assert.equal(app.testBoxes!.boxHold(box), `paused: ${LOW}`, 'closed to new work before anything asks for the shutdown');
  assert.equal((await ask(status('running'))).want, 'run', 'its job goes on');
  assert.equal(boxView(store, host())?.hold, LOW, 'and its card says so');
  clock.inUse = false;
  assert.equal((await ask(status('running'))).want, 'save', 'idle: now it goes');
  // Work the books still show from before it went down doesn't start it again.
  clock.inUse = true;
  assert.equal((await ask(status('saved'))).want, 'save');
  hold(null);
  assert.equal((await ask(status('saved'))).want, 'run');
  assert.equal(boxView(store, host())?.hold, null);
  assert.deepEqual(
    logs.map((l) => l.replace(/^Test box sams-pc-box: /, '')),
    ['run', `stays up until what runs in it ends, then shuts down (${LOW})`, `shut down (${LOW})`, `run (let go: ${LOW})`],
  );
});

test('a restart of Citadel neither starts a held box again nor takes one down before its jobs are known', async () => {
  const { store, app, ask, host, status, hold, clock } = setup();
  boxTick(app, host(), true, 'Sam');
  const box = store.getSetting<BoxSetting>(boxKey(host().id))!.box!;
  hold(SHORT);
  assert.equal((await ask(status('running'))).want, 'save');
  // The busy spell lives in memory: right after a restart nothing says the PC is held.
  clock.startedAt = clock.now;
  hold(null);
  assert.equal((await ask(status('saved'))).want, 'save');
  assert.equal(app.testBoxes!.boxHold(box), `paused: ${LOW}`);
  hold({ ...SHORT, busy: { ...SHORT.busy, anyway: true } });
  assert.equal(app.testBoxes!.boxHold(box), null, '"Run CI anyway" is heard at once');
  hold(null);
  clock.now += 5 * 60_000;
  assert.equal((await ask(status('saved'))).want, 'run', 'the spell had time to show again and did not');
  // Held as Citadel restarts, with a job in the box it hasn't read yet.
  clock.startedAt = clock.now;
  hold(SHORT);
  assert.equal((await ask(status('running'))).want, 'run');
  assert.equal((await ask(status('none'))).want, 'save', 'a box not made yet is not started for it');
  clock.now += 5 * 60_000;
  assert.equal((await ask(status('running'))).want, 'save');
  // A Pause is kept by itself, so its end is known at once, restart or not.
  hold({ pause: { until: null, by: 'Sam', at: 0, words: 'until resumed' }, busy: null, held: null });
  await ask(status('saved'));
  clock.startedAt = clock.now;
  hold(null);
  assert.equal((await ask(status('saved'))).want, 'run');
});

test('a box is in use while a job runs, a turn is at its screen or booked to be, or a Set up or Test runs', () => {
  const idle = { runs: false, atScreen: 0, screenHeld: false, roles: [{ setup: null }, { setup: { run: { done: 5 } } }] };
  assert.equal(boxInUse(idle), false);
  for (const one of [{ runs: true }, { atScreen: 1 }, { screenHeld: true }, { roles: [{ setup: { run: { done: null } } }] }]) assert.equal(boxInUse({ ...idle, ...one }), true, JSON.stringify(one));
});

test("a Pause made longer is what the box's card shows, while a busy figure that moves is not news", async () => {
  const { store, app, ask, host, status, hold } = setup();
  boxTick(app, host(), true, 'Sam');
  const shown = async (u: OwnerUse) => {
    hold(u);
    await ask(status('saved'));
    return boxView(store, host())?.hold;
  };
  const pause = (words: string) => ({ pause: { until: 1, by: 'Sam', at: 0, words }, busy: null, held: null });
  const first = await shown(pause('until 3:12 PM PST'));
  assert.match(first ?? '', /3:12/);
  assert.match((await shown(pause('until 5:00 PM PST'))) ?? '', /5:00/);
  const busy = (n: number) => ({ ...SHORT, busy: { ...SHORT.busy, why: `only ${n} GB of memory free` } });
  await shown(busy(51));
  assert.match((await shown(busy(64))) ?? '', /51 GB/);
});

test('a game or heavy CPU use leaves the box on; one short on memory keeps it down until the whole spell ends', async () => {
  const { app, ask, host, status, hold, store } = setup();
  boxTick(app, host(), true, 'Sam');
  const box = store.getSetting<BoxSetting>(boxKey(host().id))!.box!;
  const game = { pause: null, busy: { why: 'Sam is in a game', since: 0, anyway: false, memory: false }, held: null } satisfies OwnerUse;
  hold(game);
  assert.equal((await ask(status('running'))).want, 'run');
  assert.equal(app.testBoxes!.boxHold(box), null, 'and it takes work');
  hold(SHORT);
  assert.equal((await ask(status('running'))).want, 'save');
  // Its memory is free again only because the box went: starting it now would take it back, over and over.
  hold(game);
  assert.equal((await ask(status('saved'))).want, 'save');
  assert.equal(app.testBoxes!.boxHold(box), 'paused: the PC ran short on memory, and Sam is in a game', 'said as past: its memory is free by now');
  hold(null);
  assert.equal((await ask(status('saved'))).want, 'run');
  hold(game);
  assert.equal((await ask(status('running'))).want, 'run', 'the next game is a new spell');
});

test('short memory holds the box for its own spell only: through a Pause, the battery or a restart, never into a later game', async () => {
  const { app, ask, host, status, hold, clock } = setup();
  boxTick(app, host(), true, 'Sam');
  const want = async (u: OwnerUse | null, state = 'saved') => (hold(u), (await ask(status(state))).want);
  const at = (since: number, memory: boolean, o: Partial<OwnerUse> = {}): OwnerUse => ({ pause: null, held: null, busy: { why: memory ? LOW : 'Sam is in a game', since, anyway: false, memory }, ...o });
  const t0 = clock.now;
  for (const other of [{ held: 'on battery' }, { pause: { until: null, by: 'Sam', at: 0, words: 'until resumed' } }] satisfies Partial<OwnerUse>[]) {
    assert.equal(await want(at(t0, true), 'running'), 'save');
    assert.equal(await want(at(t0, false, other)), 'save');
    assert.equal(await want(at(t0, false)), 'save', `the game goes on after ${JSON.stringify(other)}`);
    assert.equal(await want(null), 'run');
  }
  // Memory runs short while something else already holds the PC.
  assert.equal(await want(at(t0, true, { held: 'on battery' }), 'running'), 'save');
  assert.equal(await want(at(t0, false)), 'save');
  // Citadel restarts: the same game shows again as a new spell.
  clock.startedAt = clock.now = t0 + 60_000;
  assert.equal(await want(null), 'save');
  const again = clock.now + 30_000;
  assert.equal(await want(at(again, false)), 'save');
  clock.now += 60 * 60_000;
  assert.equal(await want(at(again, false)), 'save', 'and holds past the first minutes');
  // The PC slept, so nothing asked as that spell ended.
  assert.equal(await want(at(clock.now, false)), 'run', 'a later game is a new spell');
});
