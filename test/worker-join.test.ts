// Joining a machine as a worker and its self-test (Build 7 T5): the rules of the server's side (src/worker-join.ts) on a
// clock of the test's, then the real program (public/worker-agent.mjs) against the real server, with a stand-in podman
// that runs the "container's" commands here. Real podman, WSL and Windows are not in it.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { diskParts, agentConfig, interopOff, lastLine, WorkerAgent } from '../public/worker-agent.mjs';
import { Worker } from '../public/machine-worker.mjs';
import type { Machine } from '../src/db.ts';
import { cleanCaps, signInTrouble, WorkerJoin } from '../src/worker-join.ts';
import { bootServer, ok, tempRoot, until } from './helpers.ts';

const scratch = tempRoot('worker-join-');
const root = scratch.dir;
after(() => scratch.teardown());

const CAPS = { workers: 2, threads: 4, memory_gb: 8, disk_gb: 60 };

/** The server's side alone, with a clock and a worker that syncs when told. */
function joined() {
  const settings = new Map<string, unknown>();
  const machine = { id: 7, name: 'pc', owner_id: 1 } as Machine;
  const at = { now: 1_000_000, sync: 1_000_000, lends: true, ships: false, changed: 0, claude: '2.0.0 (Claude Code)' as string | null, signedIn: true as boolean | null, pageDisk: null as number | null };
  const join = new WorkerJoin({
    store: {
      getSetting: ((k: string, d: unknown) => settings.get(k) ?? d) as never,
      setSetting: ((k: string, v: unknown) => (v === null ? settings.delete(k) : settings.set(k, v))) as never,
      listMachines: () => [machine],
      machineRoles: () => (at.pageDisk === null ? [] : [{ role: 'turns', caps: { disk_gb: at.pageDisk } }]) as never,
    },
    lends: () => at.lends,
    ships: () => at.ships,
    info: () => (at.sync ? { claude: at.claude, max: 2, at: at.sync, signedIn: at.signedIn } : null),
    claude: async () => '2.0.0 (Claude Code)',
    changed: () => void at.changed++,
    now: () => at.now,
  });
  const say = (over: Record<string, unknown> = {}) => join.report(machine, { boot: 'a', installed: 1, host: 'PC', wsl: true, caps: CAPS, image: { state: 'ready', text: 'x' }, github: true, disk_gb: 3, full: false, ...over });
  return { join, machine, at, say, settings };
}
const all = (id: string, over: Record<string, string> = {}, done = true) => ({ id, done, lines: ['image', 'folders', 'sync', 'process', 'link', 'tools', 'disk', 'programs', 'turn'].map((key) => ({ key, state: over[key] ?? 'ok', text: key })) });

test('a worker is here by its syncs; away, the row keeps its host and caps and nothing that may have changed', async () => {
  const { join, machine, at, say } = joined();
  await say({ pc: { threads: 32.9, memory_gb: 31 } });
  assert.deepEqual([join.view(machine).here, join.view(machine).signed_in, join.view(machine).github], [true, true, true]);
  assert.deepEqual(join.view(machine).pc, { threads: 32, memory_gb: 31 }, 'the PC size it reports reaches the row (#2250)');
  await say({ pc: { threads: 'lots', memory_gb: -1 } });
  assert.equal(join.view(machine).pc, null, 'a size that is not a count is dropped');
  at.now += 10_001;
  const away = join.view(machine);
  assert.deepEqual([away.here, away.seen, away.host, away.wsl], [false, at.sync, 'PC', true]);
  assert.deepEqual(away.caps, CAPS);
  assert.deepEqual([away.signed_in, away.github, away.image, away.disk_gb], [null, null, null, null]);
});

test('a row names the schemes whose turns skip it for want of mise, only once its worker said it has none (#2456)', async () => {
  const machine = { id: 7, name: 'pc', owner_id: 1 } as Machine;
  let mise: boolean | null = false;
  const join = new WorkerJoin({
    store: { getSetting: ((_k: string, d: unknown) => d) as never, setSetting: (() => {}) as never, listMachines: () => [machine] },
    lends: () => true,
    ships: () => false,
    info: () => ({ claude: '2.0.0 (Claude Code)', max: 2, at: 1_000_000, signedIn: true, mise }),
    claude: async () => '2.0.0 (Claude Code)',
    changed: () => {},
    noMise: (m) => (m.id === 7 ? ['Peek Auras'] : []),
    now: () => 1_000_000,
  });
  await join.report(machine, { boot: 'a', installed: 1, host: 'PC', wsl: true, caps: CAPS, image: { state: 'ready', text: 'x' }, github: true, disk_gb: 3, full: false });
  assert.deepEqual(join.view(machine).no_mise, ['Peek Auras']);
  mise = null;
  assert.deepEqual(join.view(machine).no_mise, [], "not known is not a no: the row doesn't claim it");
  mise = true;
  assert.deepEqual(join.view(machine).no_mise, []);
});

test('a worker says only whether a sign-in is there: anything else in its word is dropped', async () => {
  const { join, machine, say, settings } = joined();
  await say({ github: 'gho_secret', token: 'sk-secret', host: { a: 'secret' }, caps: { ...CAPS, key: 'secret' } });
  assert.equal(join.view(machine).github, null);
  assert.doesNotMatch(JSON.stringify([join.view(machine), [...settings]]), /secret/);
  assert.equal(cleanCaps({ ...CAPS, workers: -1 }), null);
  assert.equal(cleanCaps({ ...CAPS, workers: '6' }), null);
});

test('of two workers on one token the newest install has it, also after a reboot of the other; the old one ends its turns first', async () => {
  const { at, say, join, machine } = joined();
  assert.deepEqual(await say({ boot: 'old', installed: 10 }), { ...(await say({ boot: 'old', installed: 10 })), wait: false }, 'one alone has nothing to wait for');
  at.now += 2000;
  assert.equal(((await say({ boot: 'new', installed: 20 })) as { wait: boolean }).wait, true);
  assert.deepEqual(await say({ boot: 'old', installed: 10 }), { replaced: true });
  assert.equal(join.host(7), 'PC');
  assert.deepEqual([join.refuses(7, 'new'), join.refuses(7, 'old'), join.view(machine).twice], [false, true, false], "another boot of the program is refused, and isn't two workers");
  assert.deepEqual([join.refuses(7, undefined), join.view(machine).twice], [true, true], 'a sync with no header is an agent block');
  at.now += 10_000;
  assert.equal(((await say({ boot: 'new', installed: 20 })) as { wait: boolean }).wait, false);
  at.now += 3_600_000;
  assert.deepEqual(await say({ boot: 'old-rebooted', installed: 10 }), { replaced: true }, 'kept, with nothing live to compare');
  assert.equal('replaced' in (await say({ boot: 'new-rebooted', installed: 20 })), false);
  // A clock a year ahead is taken as now, so a later install elsewhere still wins.
  await say({ boot: 'ahead', installed: at.now + 365 * 86_400_000 });
  at.now += 1000;
  assert.equal('replaced' in (await say({ boot: 'later', installed: at.now })), false);
});

test("the newest install by this server's clock keeps the token: a PC whose clock runs ahead loses it to a later install", async () => {
  const { at, say } = joined();
  const ahead = at.now + 3_600_000;
  assert.equal('replaced' in (await say({ boot: 'pc1', installed: ahead })), false);
  at.now += 1000;
  assert.equal('replaced' in (await say({ boot: 'pc1', installed: ahead })), false, 'a lone PC with a fast clock is never told replaced');
  at.now += 60_000;
  assert.equal('replaced' in (await say({ boot: 'pc2', installed: at.now })), false, 'installed after it, though earlier by the clocks');
  at.now += 1000;
  assert.deepEqual(await say({ boot: 'pc1', installed: ahead }), { replaced: true });
  assert.equal('replaced' in (await say({ boot: 'pc2', installed: at.now - 1000 })), false);
});

test('one kept before installs were dated here: the PC older by its clock still loses, a later install wins', async () => {
  const { at, say, settings } = joined();
  settings.set('worker-join:7', { installed: 50, host: 'PC', wsl: true, caps: null, seen: 0, test: null, passed: null });
  assert.equal('replaced' in (await say({ boot: 'new', installed: 50 })), false);
  assert.deepEqual(await say({ boot: 'old', installed: 10 }), { replaced: true });
  at.now += 1000;
  assert.equal('replaced' in (await say({ boot: 'newest', installed: 60 })), false);
  assert.deepEqual(await say({ boot: 'new', installed: 50 }), { replaced: true });
  at.now += 3_600_000;
  assert.deepEqual(await say({ boot: 'old', installed: 10 }), { replaced: true }, 'heard within the hour: it stays the older one');
  assert.equal('replaced' in (await say({ boot: 'slow', installed: 5 })), false, 'after the hour the PC clock saved before goes: a new PC with a slow clock wins');
  assert.equal((settings.get('worker-join:7') as { installed?: number }).installed, undefined);
});

test("what fills a worker's disk and whether it is short reach the row and the notice; its word is checked (#2924)", async () => {
  const { join, machine, at, say } = joined();
  const parts = { images: 5, caches: 1.5, minions: 48, other: 0.5 };
  const reply = (await say({ disk_gb: 55, tight: true, disk_parts: { ...parts, secret: 9 } })) as { builds: string[] };
  assert.deepEqual(join.view(machine).disk_parts, parts);
  assert.equal(join.tight(7), true);
  assert.equal(join.atCap(7), null, 'near its cap, turns still start: nothing to tell');
  assert.ok(reply.builds.length === 3 && reply.builds.every((i) => /@sha256:/.test(i)), 'the build images in use now, so it can tell old ones');
  await say({ disk_gb: 61, full: true, disk_parts: { images: 'x' } });
  assert.equal(join.tight(7), true, 'full is short, also from a worker that says no more');
  assert.deepEqual(join.atCap(7), { used_gb: 61, cap_gb: 60, parts: null });
  at.now += 10_001;
  assert.deepEqual([join.tight(7), join.atCap(7)], [false, undefined], 'away: not known');
});

/** An agent on a stand-in worker and podman, 90% full: what it asked podman for. */
function tidying(o: { kb?: number; images?: object[]; busyVolume?: string } = {}) {
  const asked: string[] = [];
  const st = { kb: (o.kb ?? 54) * 1_048_576, duFails: false, home: '/vol/home', findSays: null as { code: number; out: string; err: string } | null };
  class FakeWorker {
    cfg: Record<string, unknown>;
    turns = new Map();
    signedIn = {};
    constructor(x: { config: Record<string, unknown> }) {
      this.cfg = { ...x.config };
    }
    call() {}
    readSignIns = async () => ({ github: null, why: null, slots: null });
  }
  const run = async (cmd: string, args: string[]) => {
    const all = cmd === 'nice' ? args.slice(3) : args;
    const line = all.join(' ');
    asked.push(line);
    const said = (out: string, code = 0) => ({ code, out, err: '' });
    if (line.startsWith('unshare du')) return st.duFails ? said('', 1) : said(`${st.kb}\ttotal\n`);
    if (line === 'images --format json') return said(JSON.stringify(o.images ?? []));
    if (line.startsWith('images --format')) return said('localhost/citadel-worker:aaaaaa-1\nlocalhost/citadel-worker:bbbbbb-2\ndocker.io/me/mine:1\n');
    if (line === `volume rm ${o.busyVolume}`) return said('', 2);
    if (line.startsWith('volume inspect')) return said(`${st.home}\n`);
    if (line.startsWith('unshare find') && st.findSays) return st.findSays;
    // The real find, on the test's own folder.
    if (line.startsWith('unshare find') && st.home !== '/vol/home') spawnSync('find', all.slice(2));
    return said('');
  };
  const agent = new WorkerAgent({ config: { root: '/w', ...CAPS }, appUrl: 'http://x', token: 't', Worker: FakeWorker as never, run, exit: () => {} });
  agent.wait = false;
  agent.image = { state: 'ready', text: '' };
  agent.worker.cfg.image = 'localhost/citadel-worker:bbbbbb-2';
  const look = async () => {
    asked.length = 0;
    agent.at.disk = 0;
    await agent.keepFacts();
    return [...asked];
  };
  return { agent, look, st };
}
const BUILD = 'ghcr.io/caraminden/citadel-build-android@sha256:';

test('near its disk cap a worker drops old images first, and package caches only if that was not enough; nothing else (#2924)', async () => {
  const mine = { Id: 'm', Names: ['docker.io/me/mine:1'], RepoDigests: ['docker.io/me/mine@sha256:1'] };
  const { agent, look, st } = tidying({
    images: [{ Id: 'o', Names: [`${BUILD}old`], RepoDigests: [`${BUILD}old`] }, { Id: 'n', Names: [`${BUILD}list`], RepoDigests: [`${BUILD}list`, `${BUILD}new`] }, mine],
    busyVolume: 'citadel-gradle',
  });
  st.kb = 40 * 1_048_576;
  const removes = (asked: string[]) => asked.filter((l) => /^(rmi|volume (rm|create)|unshare find)/.test(l));
  agent.builds = [`${BUILD}new`];
  assert.deepEqual(removes(await look()), [], 'with room it leaves everything');
  st.kb = 54 * 1_048_576;
  assert.deepEqual(removes(await look()), ['rmi localhost/citadel-worker:aaaaaa-1', `rmi ${BUILD}old`]);
  const second = removes(await look());
  assert.deepEqual(
    second.filter((l) => l.startsWith('volume')),
    ['volume rm citadel-gradle', 'volume rm citadel-cargo', 'volume create citadel-cargo', 'volume rm citadel-npm', 'volume create citadel-npm'],
    'one a build is using is refused by podman and left',
  );
  const home = second.find((l) => l.startsWith('unshare find'))!;
  assert.match(home, /\/vol\/home\/\.npm \/vol\/home\/\.gradle \/vol\/home\/\.cargo -maxdepth 1/);
  assert.doesNotMatch(home, /claude|config|ssh/, 'the sign-ins stay');
  assert.deepEqual(
    removes(await look()).filter((l) => l.startsWith('volume')),
    [],
    'not thrown away again at every look',
  );
});

test("in the worker's home only the three package caches go: settings, sign-ins and what a link points at stay (#2924)", async () => {
  const dir = join(scratch.dir, 'worker-home');
  const home = join(dir, 'home');
  const put = (f: string) => (mkdirSync(dirname(f), { recursive: true }), writeFileSync(f, 'x'));
  const stay = ['.npm/_logs/a', '.gradle/registry/a', '.gradle/gradle.properties', '.cargo/credentials.toml', '.cargo/caches/a', '.claude/.credentials.json', '.config/gh/hosts.yml', 'caches/a'];
  const go = ['.npm/_cacache/a', '.gradle/caches/a', '.cargo/registry/a'];
  for (const f of [...stay, ...go]) put(join(home, f));
  const { look, st } = tidying();
  st.home = home;
  await look();
  await look();
  assert.deepEqual(
    stay.filter((f) => !existsSync(join(home, f))),
    [],
  );
  assert.deepEqual(
    go.filter((f) => existsSync(join(home, f))),
    [],
  );

  put(join(dir, 'elsewhere/caches/a'));
  renameSync(join(home, '.gradle'), join(dir, 'gradle-before'));
  symlinkSync(join(dir, 'elsewhere'), join(home, '.gradle'));
  const again = tidying();
  again.st.home = home;
  await again.look();
  await again.look();
  assert.ok(existsSync(join(dir, 'elsewhere/caches/a')));
});

test('a full worker that is away counts as not known, until its owner sets a cap on the page with room (#2924)', async () => {
  const { join, machine, at, say } = joined();
  await say({ disk_gb: 101, full: true });
  assert.equal(join.atCap(machine.id)?.used_gb, 101);
  at.now += 10_001;
  assert.equal(join.atCap(machine.id), undefined);
  at.pageDisk = 100;
  assert.equal(join.atCap(machine.id), undefined, 'a cap still under what it holds is no room');
  at.pageDisk = 150;
  assert.equal(join.atCap(machine.id), null);
});

test('the log says when the package caches could not be cleared, and not when one was never there (#2924)', async () => {
  for (const [err, says] of [
    ["find: '/h/.npm': No such file or directory\n", false],
    ["find: '/h/.npm': No such file or directory\nrm: cannot remove '/h/.gradle/caches': Permission denied\n", true],
    ['', true],
  ] as const) {
    const { agent, look, st } = tidying();
    st.findSays = { code: 1, out: '', err };
    const logged: string[] = [];
    agent.log = (l: unknown) => void logged.push(String(l));
    await look();
    await look();
    const line = logged.find((l) => l.includes('cleared the package caches')) ?? '';
    assert.ok(line);
    assert.equal(line.includes('but not'), says, line);
  }
});

test('a look that could not measure the disk throws nothing away (#2924)', async () => {
  const { look, st } = tidying();
  await look();
  st.duFails = true;
  assert.deepEqual(
    (await look()).filter((l) => /^(rmi|volume|unshare find)/.test(l)),
    [],
  );
});

test('with a turn running its caches stay, and with no image list from the app no build image goes (#2924)', async () => {
  const { agent, look } = tidying({ images: [{ Id: 'o', Names: [`${BUILD}old`], RepoDigests: [`${BUILD}old`] }] });
  agent.worker.turns.set('/t', {} as never);
  await look();
  const second = await look();
  assert.deepEqual(
    second.filter((l) => /citadel-build|^volume rm|^unshare find/.test(l)),
    [],
  );
  assert.ok(agent.worker.cfg.max !== 0, 'and turns go on starting');
});

test('a disk listing is read into what fills it (#2924)', () => {
  const v = (n: string) => `/h/c/storage/volumes/${n}/_data`;
  const gb = 1_048_576;
  const out = [`${48 * gb}\t/w/fs`, `${gb}\t${v('citadel-gradle')}`, `${gb}\t${v('citadel-worker-home')}/.npm`, `${4 * gb}\t/h/c/storage/volumes`, `${5 * gb}\t/h/c`, `${2 * gb}\t/w`, `${61 * gb}\ttotal`].join('\n');
  assert.deepEqual(diskParts(out, '/w', '/h/c'), { total: 61, parts: { images: 5, caches: 2, minions: 48, other: 6 } });
  assert.equal(diskParts('du: cannot read\n', '/w', '/h/c'), null);
});

test('no turn until its self-test passes once, nor while it fails, its disk is full or its image is not there', async () => {
  const { join, machine, at, say } = joined();
  assert.equal(join.hold(7), null, 'one set up by hand has no self-test of this kind');
  assert.equal(join.renews(7), false, 'nor an agent that updates its Claude');
  await say();
  assert.match(join.hold(7)!, /not passed yet/);
  await say({ test: all(join.startTest(machine).id) });
  assert.equal(join.hold(7), null);
  await say({ full: true, disk_gb: 61 });
  assert.equal(join.hold(7), 'it is at its disk cap (61 of 60 GB)');
  await say({ image: { state: 'building', text: '' } });
  assert.match(join.hold(7)!, /being built/);
  assert.equal(join.renews(7), true, 'which ends by itself');
  await say({ image: { state: 'building', text: '' }, full: true, disk_gb: 61 });
  assert.equal(join.renews(7), false, 'a full disk does not');
  await say({ image: { state: 'failed', text: '' } });
  assert.match(join.hold(7)!, /could not be built/);
  assert.equal(join.renews(7), false);
  await say();
  await say({ test: all(join.startTest(machine).id, { link: 'fail' }) });
  assert.match(join.hold(7)!, /self-test failed/);
  at.ships = true;
  assert.equal(((await say()) as { ships: boolean }).ships, true, "its program hears that a ship's tests run there");
});

/** The self-test an answer asks for. */
const told = (answer: object) => ('test' in answer ? answer.test : null);

test('a self-test: its lines as they come, the last full pass kept over a failure and a restart', async () => {
  const { join, machine, at, say, settings } = joined();
  await say();
  const first = join.startTest(machine);
  assert.equal(told(await say()), first.id, 'its worker hears of it at its next word');
  await say({
    test: {
      id: first.id,
      done: false,
      lines: [
        { key: 'image', state: 'ok', text: 'claude 2' },
        { key: 'folders', state: 'running' },
        { key: 'made-up', state: 'ok' },
      ],
    },
  });
  assert.deepEqual(
    join
      .view(machine)
      .test!.lines.slice(0, 3)
      .map((l) => l.state),
    ['ok', 'running', 'waiting'],
  );
  await say({ test: all('some-other-test') });
  assert.equal(join.view(machine).test!.done, null, "another test's end is not this one's");
  at.now += 5000;
  at.sync = at.now;
  await say({ test: all(first.id) });
  assert.deepEqual([join.view(machine).test!.ok, join.view(machine).passed], [true, at.now]);
  const passed = at.now;
  const second = join.startTest(machine);
  await say({ test: all(second.id, { link: 'fail' }) });
  assert.deepEqual([join.view(machine).test!.ok, join.view(machine).passed], [false, passed]);
  // A server started again has only what was kept.
  assert.equal((settings.get('worker-join:7') as { passed: number }).passed, passed);
  join.forget(7);
  assert.equal(settings.size, 0);
});

test('a test cut off before every line passed is not a pass, and one whose worker left ends saying so', async () => {
  const { join, machine, at, say } = joined();
  await say();
  const t = join.startTest(machine);
  await say({ test: { id: t.id, done: true, lines: [{ key: 'image', state: 'ok' }] } });
  assert.deepEqual([join.view(machine).test!.ok, join.view(machine).passed], [false, null]);
  join.startTest(machine);
  at.now += 60_001;
  join.tick();
  assert.match(join.view(machine).test!.why!, /went away/);
  at.sync = at.now;
  join.startTest(machine);
  at.now += 20 * 60_000 + 1;
  at.sync = at.now;
  join.tick();
  assert.match(join.view(machine).test!.why!, /stopped reporting/);
});

test('people hear of a row only when something they see changed', async () => {
  const { join, at, say } = joined();
  await say();
  join.tick();
  const before = at.changed;
  at.now += 2000;
  at.sync = at.now;
  await say();
  join.tick();
  assert.equal(at.changed, before);
  await say({ github: false });
  join.tick();
  assert.equal(at.changed, before + 1);
});

test('the scratch repo has to come back with the answer on top of what was sent', async () => {
  const { join, machine, say } = joined();
  await say();
  assert.equal(await join.sendScratch(7), null, 'no test, no repo');
  join.startTest(machine);
  const { bundle } = (await join.sendScratch(7))!;
  assert.equal(await join.takeScratch(7, 'bm90IGEgYnVuZGxl'), 'what came back is not a git bundle');
  assert.equal(await join.takeScratch(7, bundle), 'what came back is not built on what was sent', 'the same repo, untouched');
});

test('the scratch repo holds every file its host tools check loads', async () => {
  const { join: joining, machine, say } = joined();
  await say();
  joining.startTest(machine);
  const dir = join(root, 'host-tools');
  mkdirSync(dir);
  writeFileSync(join(dir, 'in.bundle'), Buffer.from((await joining.sendScratch(7))!.bundle, 'base64'));
  assert.equal(spawnSync('git', ['clone', '-q', '-b', 'scratch', 'in.bundle', 'repo'], { cwd: dir }).status, 0);
  writeFileSync(join(dir, 'repo', 'deploy/host-tools.json'), '[]'); // whatever the list asks for, this box may not have
  const r = spawnSync(process.execPath, ['tools/host-tools.ts', 'check'], { cwd: join(dir, 'repo'), encoding: 'utf8' });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'all 0 host tools are installed\n', '']);
});

test("a Node program's crash is told by its error, not by the version Node prints last", () => {
  const crash = (code: string) => lastLine(spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' }).stderr);
  assert.match(crash("import '/nowhere/gone.ts'"), /^Error \[ERR_MODULE_NOT_FOUND\]: Cannot find module/);
  assert.equal(crash("throw new TypeError('bad list')"), 'TypeError: bad list');
  assert.equal(lastLine('one\ntwo\n'), 'two');
  assert.equal(lastLine('odd\n\nNode.js v26.15.1\n'), 'odd');
});

test('the config is checked', () => {
  assert.deepEqual(agentConfig({ root: '/w', ...CAPS }).caps, CAPS);
  assert.throws(() => agentConfig({ root: 'w', ...CAPS }), /full path/);
  assert.throws(() => agentConfig({ root: '/w', ...CAPS, workers: 0 }), /workers must be/);
  assert.throws(() => agentConfig({ root: '/w', ...CAPS, disk_gb: undefined }), /disk_gb must be/);
});

test('a sign-in that cannot be read says why, on the agent and on the row (#2338)', async () => {
  const { join, machine, say } = joined();
  await say({ github: null, signin_why: 'podman did not answer: timed out' });
  assert.equal(join.view(machine).github, null);
  assert.equal(join.view(machine).signin_why, 'podman did not answer: timed out');
  await say({ github: true });
  assert.equal(join.view(machine).signin_why, null, 'a read that worked has nothing to say');
  await say({ github: null, signin_why: { a: 'x'.repeat(5) } });
  assert.equal(join.view(machine).signin_why, null, 'only text is taken');
});

test('an agent whose podman fails on the home volume says so, (#2338)', async () => {
  const work = join(root, 'why');
  mkdirSync(work);
  const pod = fakePodman(work);
  mkdirSync(join(pod.home, '.config', 'gh'), { recursive: true });
  writeFileSync(join(pod.home, '.config', 'gh', 'hosts.yml'), 'x');
  let mode: 'ok' | 'fail' = 'fail';
  const run = (cmd: string, args: string[]) => (mode === 'fail' && args[0] === 'volume' && args[1] === 'inspect' ? Promise.resolve({ code: 125, out: '', err: 'Error: podman did not answer in time\n' }) : pod.run(cmd, args));
  const agent = new WorkerAgent({ config: { root: work, ...CAPS }, appUrl: 'http://127.0.0.1:9', token: 't', Worker, run });
  agent.at.disk = Date.now();
  agent.at.signIn = 0;
  await agent.keepFacts();
  assert.equal(agent.github, null);
  assert.match(agent.signInWhy ?? '', /podman didn't answer.*did not answer in time/);
  mode = 'ok';
  agent.at.signIn = 0;
  await agent.keepFacts();
  assert.equal(agent.github, true);
  assert.equal(agent.signInWhy, null);
});

/** A stand-in podman, and what it was asked: images it "built", a home volume in a folder, exec run here. */
function fakePodman(workRoot: string) {
  const asked: string[] = [];
  const built = new Set<string>();
  const home = join(workRoot, 'home-volume');
  mkdirSync(join(home, '.claude'), { recursive: true });
  const state = { kb: 1_048_576, buildFails: false, breakSync: false, from: '' };
  const signedIn = () => existsSync(join(home, '.claude', '.credentials.json'));
  const run = (cmd: string, args: string[]): Promise<{ code: number; out: string; err: string }> => {
    const all = cmd === 'nice' ? args.slice(3) : args;
    const line = all.join(' ');
    if (cmd === 'findmnt') return Promise.resolve({ code: 0, out: 'shared\n', err: '' });
    asked.push(line);
    const said = (out: string, code = 0, err = '') => Promise.resolve({ code, out, err });
    if (all[0] === 'image' && all[1] === 'exists') return said('', built.has(all[2]) ? 0 : 1);
    if (all[0] === 'build') {
      if (state.buildFails) return said('', 1, 'step 3\nno space left on device');
      built.add(all[2]);
      return said('');
    }
    if (line.endsWith('claude --version')) return said('2.4.11 (Claude Code)\n');
    if (all[0] === 'unshare') return said(`5\t/a\n${state.kb}\ttotal\n`);
    if (all[0] === 'volume' && all[1] === 'inspect') return said(`${home}\n`);
    if (all[0] === 'volume' && all[1] === 'ls') return said('citadel-worker-home\n');
    if (line.includes('.credentials.json')) return said(signedIn() ? 'yes\n' : 'no\n');
    if (all[0] === 'container' && state.from) return said(`${state.from}\n`);
    if (all[0] === 'container') return said('', 1);
    if (all[0] !== 'exec') return said('');
    const detached = all[1] === '-d';
    // A container has no /mnt/c and no /run/WSL, whatever this PC has: CI's runner is itself a WSL distro.
    const sh = all[all.length - 1]
      .replaceAll('/citadel-self-test', join(workRoot, 'self-test', 'fs', 'citadel-self-test'))
      .replaceAll('/mnt/c', join(workRoot, 'not-in-the-container', 'mnt-c'))
      .replaceAll('/run/WSL', join(workRoot, 'not-in-the-container', 'run-WSL'));
    if (sh.includes('host-tools.ts')) return said(sh.includes('cd ') && existsSync(join(workRoot, 'self-test/fs/citadel-self-test/scratch/repo/deploy/host-tools.json')) ? 'all there\n' : '', 0);
    if (state.breakSync && sh.includes('git clone')) return said('', 1, 'fatal: no');
    return new Promise((done) => {
      const child = execFile('sh', ['-c', sh], (err, out, stderr) => (detached ? null : done({ code: err ? Number(err.code) || 1 : 0, out, err: stderr })));
      if (detached) {
        child.unref();
        done({ code: 0, out: '', err: '' });
      }
    });
  };
  return { run, asked, built, home, state };
}

test('the program joins: builds its image, says its sign-ins, holds the disk cap, and takes the self-test to green', async () => {
  const bin = join(root, 'claude');
  writeFileSync(bin, '#!/bin/sh\necho "2.4.11 (Claude Code)"\n');
  chmodSync(bin, 0o755);
  const srv = await bootServer({ root: join(root, 'srv'), env: { CLAUDE_BIN: bin } });
  let agent: WorkerAgent | null = null;
  try {
    const scheme = ok(await srv.call('/api/projects', { name: 'Delve' })).id;
    const { machine, token } = ok(await srv.call('/api/machines', { name: 'pc', mine: true }));
    const view = async () => (await srv.call('/api/machines')).data.find((m: { id: number }) => m.id === machine.id);
    const patch = (body: object, cookie?: string) => fetch(`${srv.base}/api/machines/${machine.id}`, { method: 'PATCH', headers: { cookie: cookie ?? srv.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    // The switch: off until its owner says so; another person can't turn it on.
    assert.equal((await view()).worker.on, false);
    const made = ok(await srv.call('/api/people', { name: 'Rin' }));
    const invited = await fetch(`${srv.base}/api/invite/${made.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'a-long-password' }) });
    const theirs = invited.headers.get('set-cookie')!.split(';')[0];
    assert.equal((await patch({ worker: true }, theirs)).ok, false);
    assert.equal((await patch({ worker: 'yes' })).status, 400);
    assert.equal((await srv.call(`/api/machines/${machine.id}/self-test`, {})).status, 409, 'off, there is nothing to test');
    assert.equal((await patch({ worker: true })).status, 200);
    assert.equal((await patch({ projects: [scheme] })).status, 200);
    assert.equal((await srv.call(`/api/machines/${machine.id}/self-test`, {})).status, 409, 'nor with no worker there');

    // Its tick list saved afterwards, as the page saves it, keeps the switch.
    assert.equal((await patch({ lend: { server: null, workspaces: [], gpu_off: true } })).status, 200);
    assert.equal((await view()).worker.on, true);

    const work = join(root, 'work');
    mkdirSync(work);
    const pod = fakePodman(work);
    let left: number | null = null;
    const synced = new Set<string>();
    class Watched extends Worker {
      sync() {
        synced.add(this.cfg.container);
        return super.sync();
      }
    }
    const log: string[] = [];
    agent = new WorkerAgent({ config: { root: work, ...CAPS }, appUrl: srv.base, token, Worker: Watched, run: pod.run, log: (...a) => log.push(a.join(' ')), exit: (code) => void (left = code) });
    // As on a Linux PC, wherever the test runs (CI's runner is a WSL distro, whose own wsl.conf this would read).
    agent.wsl = false;
    assert.equal(agent.worker.cfg.max, 0, 'it takes no turn before it has an image');
    const going = agent.start();
    await until('its image', async () => (await view()).worker.image?.state === 'ready');
    assert.match(log.join('\n'), /^Connected to http/m, 'what the installer waits for');
    assert.equal(agent.worker.cfg.max, CAPS.workers);
    assert.deepEqual(readFileSync(join(work, 'image', 'Containerfile')), readFileSync(join(import.meta.dirname, '..', 'deploy', 'claude-container', 'Containerfile')), "the build files are the app's");
    assert.match(readFileSync(join(work, 'image-claude', 'Containerfile'), 'utf8'), /claude-code@2\.4\.11 /);
    assert.deepEqual(readFileSync(join(work, 'image', 'worker', 'Containerfile')), readFileSync(join(import.meta.dirname, '..', 'deploy', 'worker-image', 'Containerfile')), 'and the worker layer, under worker/');
    const builds = pod.asked.filter((a) => a.startsWith('build'));
    assert.equal(builds.length, 3, 'built once, in three steps');
    assert.match(builds[1], /^build -t localhost\/citadel-worker-tools:[0-9a-f]{12} -f \S+\/image\/worker\/Containerfile --build-arg BASE=localhost\/citadel-worker-base:[0-9a-f]{12} /, 'the worker layer on the base');
    assert.match(readFileSync(join(work, 'image-claude', 'Containerfile'), 'utf8'), /^FROM localhost\/citadel-worker-tools:/, 'claude on the worker layer');
    assert.ok(pod.built.has(readFileSync(join(work, 'image-tag'), 'utf8')));
    const here = (await view()).worker;
    assert.deepEqual(here.caps, CAPS);
    assert.deepEqual([here.here, here.disk_gb, here.full, here.claude_wanted], [true, 1, false, null]);

    // Sign-ins: that they are there.
    await until('no sign-in', async () => (await view()).worker.signed_in === false);
    writeFileSync(join(pod.home, '.claude', '.credentials.json'), '{"secret":"sk-worker-secret"}');
    mkdirSync(join(pod.home, '.config', 'gh'), { recursive: true });
    writeFileSync(join(pod.home, '.config', 'gh', 'hosts.yml'), 'oauth_token: gho_worker_secret');
    agent.at.signIn = 0;
    await until('both sign-ins', async () => {
      const w = (await view()).worker;
      return w.signed_in === true && w.github === true;
    });

    // The self-test, whole. An old failed Set up of the role keeps turns off until it passes (#3087).
    const turnsRole = async () => (await view()).roles.find((r: { role: string }) => r.role === 'turns');
    ok(await srv.call(`/api/machines/${machine.id}/self-test`, {}));
    await until('the test', async () => (await view()).worker.test?.done);
    const test = (await view()).worker.test;
    assert.deepEqual(
      test.lines.filter((l: { state: string }) => l.state !== 'ok'),
      [],
      JSON.stringify(test),
    );
    assert.equal(test.ok, true);
    assert.match(test.lines.find((l: { key: string }) => l.key === 'link').text, /^\d+ Mbit\/s down, \d+ up, [\d.]+ ms$/);
    assert.ok((await view()).worker.passed);
    assert.equal(existsSync(join(work, 'self-test')), false, 'it leaves nothing');
    await until('the role to say the same', async () => (await turnsRole()).setup?.run?.ok === true);
    assert.deepEqual([...synced], ['citadel-worker'], "the test's own worker never asks for turns: it would be handed this machine's");

    // One that breaks says where; what depends on it says it wasn't tried.
    pod.state.breakSync = true;
    ok(await srv.call(`/api/machines/${machine.id}/self-test`, {}));
    await until('the failing test', async () => (await view()).worker.test?.ok === false && (await view()).worker.test?.done);
    const bad = Object.fromEntries((await view()).worker.test.lines.map((l: { key: string; state: string; text: string }) => [l.key, `${l.state}: ${l.text}`]));
    assert.equal(bad.sync, 'fail: git there: fatal: no');
    assert.match(bad.tools, /^fail: not tried/);
    assert.match(bad.process, /^ok/);
    await until('the role to say it failed too', async () => (await turnsRole()).setup.run.ok === false);

    // The disk cap: no new turn, and the row says so.
    pod.state.kb = 70 * 1_048_576;
    agent.at.disk = 0;
    await until('the disk cap', async () => (await view()).worker.full);
    assert.equal(agent.worker.cfg.max, 0);

    // An agent's worker block with this token: refused while this program is here, and the row says so.
    const second = await fetch(`${srv.base}/api/machines/turns`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ worker: { claude: '2.4.11 (Claude Code)', max: 2 }, turns: [] }) });
    assert.equal(second.status, 409);
    assert.match(((await second.json()) as { error: string }).error, /take the worker block out/);
    assert.equal((await view()).worker.twice, true);

    // A newer install with this machine's token: this one stops for good.
    const newer = await fetch(`${srv.base}/api/machines/worker`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ boot: 'newer', installed: Date.now() }) });
    assert.equal(newer.status, 200);
    await going;
    assert.equal(left, 64);
    assert.ok(pod.asked.includes('rm -f -t 0 citadel-worker'), 'its turns end with it: the other PC is handed them');

    // Switched off by its owner; the stored tick goes too.
    assert.equal((await patch({ worker: false })).status, 200);
    assert.equal((await view()).worker.on, false);
    assert.doesNotMatch(JSON.stringify(await view()) + log.join(), /secret/);
  } finally {
    agent?.stop();
    await srv.stop();
  }
});

test("Windows programs are off only when wsl.conf's own section says so", () => {
  assert.equal(interopOff('[automount]\nenabled=false\n[interop]\nenabled = false\n'), true);
  for (const on of ['', '[automount]\nenabled=false\n', '[interop]\nenabled=true\n', '[interop]\n# enabled=false\n']) assert.equal(interopOff(on), false, on);
});

test('a build that fails says why and is not tried again for a while; nothing is placed there meanwhile', async () => {
  const work = join(root, 'work-fail');
  mkdirSync(work);
  const pod = fakePodman(work);
  pod.state.buildFails = true;
  const agent = new WorkerAgent({ config: { root: work, ...CAPS }, appUrl: 'http://127.0.0.1:9', token: 't', Worker, run: pod.run });
  const want = { hash: 'abcdef12', files: [] };
  await agent.keepImage('2.4.11', want);
  assert.deepEqual(agent.image, { state: 'failed', text: 'no space left on device' });
  assert.equal(agent.worker.cfg.max, 0);
  await agent.keepImage('2.4.11', want);
  assert.equal(pod.asked.filter((a) => a.startsWith('build')).length, 1);
  pod.state.buildFails = false;
  agent.builtAt = 0;
  await agent.keepImage('2.4.11', { hash: 'abcdef12', files: ['../out'] });
  assert.match(agent.image!.text, /outside its folder/);
  agent.builtAt = 0;
  await agent.keepImage('2.4.11', want);
  assert.equal(agent.image!.state, 'ready');
  // Newer ones wait for the turns running in the old one: none starts meanwhile.
  const old = agent.worker.cfg.image;
  pod.state.from = old;
  agent.worker.turns.set('t', {} as never);
  await agent.keepImage('2.4.12', want);
  assert.deepEqual([agent.worker.cfg.image, agent.image!.state, agent.worker.cfg.max], [old, 'building', 0]);
  // A reboot took its container: the turns' next checkpoint makes it from the new image, at once.
  pod.state.from = '';
  agent.builtAt = 0;
  await agent.keepImage('2.4.13', want);
  assert.deepEqual([agent.worker.cfg.image, agent.image!.state], ['localhost/citadel-worker:abcdef12-2.4.13', 'ready']);
  agent.worker.turns.clear();
  agent.builtAt = 0;
  await agent.keepImage('2.4.12', want);
  assert.deepEqual([agent.worker.cfg.image, agent.image!.state], ['localhost/citadel-worker:abcdef12-2.4.12', 'ready']);
  // A claude or a hash that isn't one never reaches a build file.
  await agent.keepImage('2.4.12; rm -rf /', want);
  assert.equal(agent.worker.cfg.image, 'localhost/citadel-worker:abcdef12-2.4.12');
});

test('a sign-in that expired there reads expired on the row, and the others as they are (#3022)', () => {
  const machine = { id: 7, name: 'pc', owner_id: 1 } as Machine;
  const join = new WorkerJoin({
    store: { getSetting: ((_k: string, d: unknown) => d) as never, setSetting: (() => {}) as never, listMachines: () => [machine] },
    lends: () => true,
    ships: () => false,
    info: () => ({ claude: null, max: 2, at: 1_000_000, signedIn: true, accounts: [1, 2].map((n) => ({ n, org: null })) }),
    accountsThere: (_owner, slots) => ({ linked: [1, 2, 3], usable: slots.map((s) => s.n), ready: true }),
    expiredAt: (id) => (id === 7 ? [1] : []),
    claude: async () => null,
    changed: () => {},
    now: () => 1_000_000,
  });
  assert.deepEqual(join.view(machine).accounts, [
    { n: 1, there: 'expired' },
    { n: 2, there: 'in' },
    { n: 3, there: 'out' },
  ]);
});

test('what needs signing in there: an expired sign-in even beside one that works, and a computer with none at all (#3071)', () => {
  const of = (...there: ('in' | 'out' | 'other' | 'expired')[]) => signInTrouble({ signed_in: true, accounts: there.map((t, i) => ({ n: i + 1, there: t })) });
  assert.deepEqual(of('expired', 'in'), { expired: [1], works: [2] });
  assert.deepEqual(of('expired', 'out'), { expired: [1], works: [] });
  assert.deepEqual(of('out'), { expired: [], works: [] });
  assert.equal(of('in', 'out'), null, 'an account never signed in there is no trouble beside one that is');
  assert.deepEqual(signInTrouble({ signed_in: false, accounts: null }), { expired: [], works: [] });
  assert.equal(signInTrouble({ signed_in: null, accounts: null }), null);
});

test('a worker that took a turn and never started it gets no more until a self-test it is given by itself passes; one that fails is given again, later and later (#3198)', async () => {
  const { join, machine, at, say, settings } = joined();
  const MIN = 60_000;
  /** The clock moves on, the worker still here. */
  const later = async (min: number) => {
    at.now += min * MIN;
    at.sync = at.now;
    await say();
    join.tick();
  };
  const testNow = async (over: Record<string, string> = {}) => say({ test: all(String(Reflect.get(await say(), 'test')), over) });
  await say();
  join.startTest(machine);
  await testNow();
  assert.equal(join.hold(7), null);

  at.now += 1;
  at.ships = true;
  join.startFailed(7, 'files');
  assert.match(join.hold(7)!, /took a turn and got stuck copying its files/);
  assert.equal(join.renews(7), false, 'waiting there is not for something that ends by itself');
  assert.deepEqual(join.view(machine).stuck, { at: at.now, on: 'copying its files', tests: true });
  assert.equal(join.testing(7), false, "not over a ship's tests");
  at.ships = false;
  join.tick();
  assert.equal(join.testing(7), true, 'tested at once');
  await testNow({ link: 'fail' });
  assert.ok(join.hold(7));
  await later(9);
  assert.equal(join.testing(7), false);
  await later(1);
  assert.equal(join.testing(7), true, 'again after 10 minutes');
  await testNow();
  assert.equal(join.hold(7), null, 'it takes turns again');
  assert.equal(join.view(machine).stuck, null);

  // Passing its test and still not starting turns: the waits grow.
  await later(1);
  join.startFailed(7, 'files');
  assert.equal(join.testing(7), false);
  await later(30);
  assert.equal(join.testing(7), true);
  // A turn stuck while it is being tested: that test proves nothing of it.
  at.now += 1;
  join.startFailed(7, 'launch');
  await testNow();
  assert.match(join.hold(7)!, /starting Claude/);
  join.forget(7);
  assert.equal(join.hold(7), null);
  assert.equal(settings.size, 0);

  // Set up by hand, with no self-test: tried again after a while.
  join.startFailed(7, 'box');
  assert.ok(join.hold(7));
  assert.equal(join.view(machine).stuck?.tests, false, 'and the Machines page says no test is coming');
  at.now += 10 * MIN;
  join.tick();
  assert.equal(join.hold(7), null);
});
