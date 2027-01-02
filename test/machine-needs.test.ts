import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ASKED_MS, checkNeeds, type Has, lackedNote, lacks, MachineNeeds, metWhere, perigeeLack, type RunnerNeeds, MINION_NEEDS, NEEDS_MS, needKind, newer, ownNeeds, PerigeeNeeds, RepoNeedsCache, repoNeeds, SCHEME_NEEDS, setOwnNeeds, setSchemeNeeds, setWaivedNeeds, whereMet } from '../src/machine-needs.ts';
import { noFolders } from '../src/host-reach.ts';
import { blockedNote, needsCard } from '../src/needs-wait.ts';
import { missingAtStart, NEEDS_SH, needsHere } from '../src/needs-probe.mjs';
import { SUPERVISOR_FILES } from '../src/supervisor-client.ts';
import { hostTurnEnv } from '../src/turn-launch.ts';

// Machine needs N1 (specs/machine-needs.md sections 5, 9 and 10): what a minion needs of where its turn runs, checked
// by Citadel on every place. #2456's mise rule is the case of a scheme whose repo has a mise.toml.
const root = mkdtempSync(join(tmpdir(), 'machine-needs-'));
after(() => rmSync(root, { recursive: true, force: true })); // timing-ok: own temp dir

/** The settings and minions a MachineNeeds reads, in memory. */
function fakeStore(tickets: Record<number, { project_id: number; status: 'idle' | 'closed' }> = {}) {
  const rows = new Map<string, unknown>();
  return {
    rows,
    getSetting: <T>(k: string) => (rows.has(k) ? (structuredClone(rows.get(k)) as T) : null),
    setSetting: (k: string, v: unknown) => void rows.set(k, structuredClone(v)),
    deleteSetting: (k: string) => void rows.delete(k),
    settingKeys: (prefix: string) => [...rows.keys()].filter((k) => k.startsWith(prefix)),
    getTicket: (id: number) => (tickets[id] ? { id, ...tickets[id] } : undefined),
    listProjects: () => [{ id: 1 }, { id: 2 }],
  };
}

test('a need is a command, a path or windows, and nothing else; lists are capped at 8 a minion, 16 a scheme', () => {
  for (const n of ['cargo', 'mise', 'node22', 'g++', 'clang-format', 'python3.12', 'a'.repeat(40)]) assert.equal(needKind(n), 'cmd', n);
  for (const n of ['/srv/data', '~/.local/share/peek-auras', '/']) assert.equal(needKind(n), 'path', n);
  assert.equal(needKind('windows'), 'windows');
  const bad = ['', 'a'.repeat(41), 'rm -rf', 'cargo;ls', '$(id)', '-v', 'data/x', '~user/x', '~', '/a/../etc', `/${'a'.repeat(200)}`, '/a\nb', '.cargo', 'café'];
  for (const n of bad) assert.equal(needKind(n), null, JSON.stringify(n));
  for (const n of bad) assert.ok('error' in checkNeeds([n], MINION_NEEDS), JSON.stringify(n));
  assert.ok('error' in checkNeeds('cargo', MINION_NEEDS), 'a list, not a string');
  assert.ok('error' in checkNeeds([3], MINION_NEEDS));
  assert.deepEqual(checkNeeds([' cargo ', 'cargo', '/data'], MINION_NEEDS), { needs: ['cargo', '/data'] }, 'trimmed, repeats dropped');
  const many = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);
  assert.ok('needs' in checkNeeds(many(MINION_NEEDS), MINION_NEEDS));
  assert.ok('error' in checkNeeds(many(MINION_NEEDS + 1), MINION_NEEDS));
  assert.ok('needs' in checkNeeds(many(SCHEME_NEEDS), SCHEME_NEEDS));
  assert.ok('error' in checkNeeds(many(SCHEME_NEEDS + 1), SCHEME_NEEDS));
});

test("a minion's needs are its scheme's (found and set) plus its own; a saved row of a bad shape places nothing", () => {
  const store = fakeStore({ 7: { project_id: 1, status: 'idle' } });
  const repo = { get: (id: number) => (id === 1 ? { mise: true } : id === 2 ? { mise: false } : null) };
  const needs = new MachineNeeds({ store: store, repo, now: () => 0 });
  assert.deepEqual(needs.of({ id: 7, project_id: 1 }), ['mise'], "#2456: a mise.toml's scheme");
  assert.deepEqual(needs.of({ id: 8, project_id: 2 }), [], 'no needs: places as before');
  assert.equal(needs.of({ id: 9, project_id: 3 }), null, 'its repo still being read');
  setSchemeNeeds(store, 1, ['cargo']);
  setOwnNeeds(store, 7, ['~/data', 'windows', 'cargo']);
  assert.deepEqual(needs.of({ id: 7, project_id: 1 }), ['mise', 'cargo', '~/data', 'windows']);
  assert.deepEqual(needs.of({ project_id: 1 }), ['mise', 'cargo'], 'no minion: the scheme alone');
  // N3's Drop that need: this minion goes without its scheme's cargo; the scheme and its other minions keep it.
  setWaivedNeeds(store, 7, ['cargo']);
  assert.deepEqual(needs.of({ id: 7, project_id: 1 }), ['mise', '~/data', 'windows', 'cargo'], 'its own cargo still counts');
  setOwnNeeds(store, 7, ['~/data', 'windows']);
  assert.deepEqual(
    [needs.of({ id: 7, project_id: 1 }), needs.of({ id: 8, project_id: 1 })],
    [
      ['mise', '~/data', 'windows'],
      ['mise', 'cargo'],
    ],
  );
  setWaivedNeeds(store, 7, []);
  setOwnNeeds(store, 7, ['~/data', 'windows', 'cargo']);
  assert.throws(() => setOwnNeeds(store, 7, ['cargo; rm']), /not a need/);
  assert.throws(
    () =>
      setOwnNeeds(
        store,
        7,
        Array.from({ length: 9 }, (_, i) => `t${i}`),
      ),
    /at most 8/,
  );
  assert.deepEqual(ownNeeds(store, 7), ['~/data', 'windows', 'cargo'], 'a refused set keeps the last list');
  store.setSetting('needs:7', ['cargo', '$(id)', 4]);
  assert.deepEqual(ownNeeds(store, 7), ['cargo'], 'a hand-written bad entry is read as not there');
  setOwnNeeds(store, 7, []);
  assert.equal(store.rows.has('needs:7'), false, 'an empty list clears the row');
});

test("perigee checks a scheme's found mise only when someone set it: #2456 never held perigee's turns for it", () => {
  const store = fakeStore();
  const needs = new MachineNeeds({ store: store, repo: { get: () => ({ mise: true }) }, now: () => 0 });
  assert.deepEqual(needs.atPerigee({ id: 7, project_id: 1 }), []);
  assert.deepEqual(needs.of({ id: 7, project_id: 1 }), ['mise'], 'a machine still checks it');
  setOwnNeeds(store, 7, ['mise', 'cargo']);
  assert.deepEqual(needs.atPerigee({ id: 7, project_id: 1 }), ['mise', 'cargo'], 'set by the minion: perigee checks it too');
});

test('only needs some open minion or scheme declares are asked, and one unused for 7 days drops out', () => {
  let now = 1_000_000;
  const tickets: Record<number, { project_id: number; status: 'idle' | 'closed' }> = { 7: { project_id: 1, status: 'idle' }, 8: { project_id: 2, status: 'closed' } };
  const store = fakeStore(tickets);
  const needs = new MachineNeeds({ store: store, repo: { get: (id) => ({ mise: id === 1 }) }, now: () => now });
  setOwnNeeds(store, 7, ['cargo', 'windows']);
  setOwnNeeds(store, 8, ['zig']);
  assert.deepEqual(
    needs.askedOf(() => true),
    ['cargo', 'mise'],
    "a closed minion's needs aren't asked; windows never is",
  );
  assert.deepEqual(
    needs.askedOf((p) => p === 2),
    [],
    'a place is asked only what the schemes it runs turns of need',
  );
  setOwnNeeds(store, 7, []);
  needs.changed();
  assert.deepEqual(
    needs.askedOf(() => true),
    ['cargo', 'mise'],
    'a need just dropped is still asked: the list moves slowly',
  );
  now += ASKED_MS - 1;
  needs.changed();
  assert.deepEqual(
    needs.askedOf(() => true),
    ['cargo', 'mise'],
  );
  now += 1;
  needs.changed();
  assert.deepEqual(
    needs.askedOf(() => true),
    ['mise'],
    'unused for 7 days: dropped',
  );
});

test('lacks: a no is never, an unsaid need waits (perigee lets it through for its start check), windows is met or waits', () => {
  const has: Has = { cargo: { ok: true, at: 1 }, mise: { ok: false, at: 1 } };
  assert.equal(lacks([], null), null, 'no needs: anywhere');
  assert.equal(lacks(['cargo'], has), null);
  assert.deepEqual(lacks(['mise', 'cargo'], has), { why: 'it has no mise, which this minion needs', never: true, missing: ['mise'], unsaid: [] });
  assert.equal(lacks(['zig'], has)?.never, undefined, 'not said: waits');
  assert.match(lacks(['zig'], null)!.why, /its agent may need an update/);
  assert.equal(lacks(['zig'], has, { unsaidOk: true }), null);
  assert.equal(lacks(['mise'], {}, { mise: true }), null, 'an agent that only reports mise still counts for mise');
  assert.equal(lacks(['mise'], null, { mise: false })?.never, true);
  assert.equal(lacks(['mise'], { mise: { ok: true, at: 2 } }, { mise: false }), null, 'its answer beats the old fact');
  assert.equal(lacks(['windows'], null, { windows: true }), null);
  assert.deepEqual(lacks(['windows'], null), { why: 'no Windows machine lent to its scheme can serve its Windows tools now', missing: ['windows'], unsaid: [] });
  assert.match(lacks(null, has)!.why, /still reading/);
});

test("a start check's miss beats an older yes until the place answers again", () => {
  const yes: Has = { cargo: { ok: true, at: 10 } };
  const miss: Has = { cargo: { ok: false, at: 20 } };
  assert.equal(newer(yes, miss)!.cargo.ok, false);
  assert.equal(newer({ cargo: { ok: true, at: 30 } }, miss)!.cargo.ok, true);
  assert.deepEqual(newer(null, miss), miss);
  assert.equal(newer(null, null), null);
});

test('whereMet tells "not now" from "none at all", place by place', () => {
  const yes: Has = { cargo: { ok: true, at: 1 } };
  const no: Has = { cargo: { ok: false, at: 1 } };
  assert.deepEqual(
    whereMet(
      ['cargo'],
      [
        { name: 'perigee', has: no, off: null },
        { name: 'cara-desktop', has: yes, off: 'is offline' },
      ],
      false,
    ),
    {
      met: 'later',
      text: 'perigee: no cargo; cara-desktop: is offline, last said it has it all',
      nobody: [],
      waits: { name: 'cara-desktop', off: 'is offline' },
      places: [
        { name: 'perigee', said: 'no cargo', ok: false },
        { name: 'cara-desktop', said: 'is offline, last said it has it all', ok: true },
      ],
    },
  );
  assert.equal(
    whereMet(
      ['cargo'],
      [
        { name: 'perigee', has: no, off: null },
        { name: 'caras-laptop', has: null, off: null },
      ],
      false,
    ).met,
    'none',
  );
  assert.equal(whereMet(['cargo'], [{ name: 'perigee', has: yes, off: null }], false).met, 'now');
  assert.equal(whereMet(['mise'], [{ name: 'perigee', needs: [], has: null, off: null }], false).met, 'now', "perigee's own list");
  assert.deepEqual(
    whereMet(['cargo', 'zig'], [{ name: 'perigee', has: yes, off: null, unsaidOk: true }], false),
    { met: 'now', text: "perigee: hasn't said about zig; its turn-start check asks", nobody: ['zig'], waits: null, places: [{ name: 'perigee', said: "hasn't said about zig; its turn-start check asks", ok: null }] },
    'perigee may take it unanswered, but doesn\'t claim it has it all; its own words keep their "; "',
  );
  assert.equal(lackedNote('cara-desktop', ['cargo', 'zig']), "Its turn didn't start on cara-desktop: cargo and zig are missing there now, which this minion needs. No Claude ran; the turn is back in line for a place that has them.");
});

test('the shell answers a list with one sh -c, the needs as arguments; the worker carries the same script', async () => {
  const worker = readFileSync(new URL('../public/machine-worker.mjs', import.meta.url), 'utf8');
  const theirs = /const NEEDS_SH = \[([\s\S]*?)\]\.join/.exec(worker)?.[1];
  assert.ok(theirs, "the worker's copy");
  assert.equal(new Function(`return [${theirs}].join('\\n')`)(), NEEDS_SH, 'one file the agent downloads, so a copy held equal');
  const home = join(root, 'home');
  mkdirSync(join(home, 'data'), { recursive: true });
  const bin = join(root, 'bin');
  mkdirSync(bin);
  symlinkSync('/bin/true', join(bin, 'cargo')); // a command on PATH, never run: `command -v` only looks
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home };
  const said = await needsHere(['cargo', 'zig-not-here', '~/data', '~/gone', root, '$(touch x)'], env);
  assert.deepEqual(said, { cargo: true, 'zig-not-here': false, '~/data': true, '~/gone': false, [root]: true, '$(touch x)': false });
  assert.deepEqual(await missingAtStart({ needs: ['cargo', 'windows', '~/gone'], env }), ['~/gone'], 'windows is no box to answer');
  assert.deepEqual(await missingAtStart({ env }), [], 'no needs: no check');
  assert.deepEqual(await needsHere(['cargo'], { PATH: '/nonexistent' }), { cargo: false });
});

test("the supervisor's copied files are every local file it imports, the start check's included", () => {
  const read = (f: string) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
  for (const f of SUPERVISOR_FILES) for (const [, dep] of read(f).matchAll(/from '\.\/([^']+)'/g)) assert.ok(SUPERVISOR_FILES.includes(dep), `${f} imports ${dep}`);
});

test("perigee's host is asked in a host turn's PATH, mise's shims there too", () => {
  const env = hostTurnEnv({ PATH: '/usr/bin', HOME: '/home/x' });
  assert.match(env.PATH, /^\/usr\/bin:.*\.local\/share\/mise\/shims$/);
  assert.equal(env.HOME, '/home/x');
});

test("perigee's answers: the host at each refresh, a container from its turns' misses and then each refresh", async () => {
  let now = 0;
  let changed = 0;
  const asked: [string, string[]][] = [];
  const answer: Record<string, Record<string, boolean>> = { host: { cargo: true }, 'citadel-claude-4': { cargo: false } };
  const p = new PerigeeNeeds({ env: () => ({}), changed: () => void changed++, now: () => now, probe: async (box, needs) => (asked.push([box, needs]), answer[box]) });
  const settle = () => new Promise((r) => setImmediate(r));
  p.refresh(['cargo']);
  await settle();
  assert.deepEqual(asked, [['host', ['cargo']]]);
  assert.equal(p.has('host')?.cargo.ok, true);
  assert.equal(p.has('citadel-claude-4'), null, 'a container not seen yet: unsaid, its start check answers');
  p.refresh(['cargo']);
  await settle();
  assert.equal(asked.length, 1, 'the same list inside 10 minutes: not asked again');
  p.missed('citadel-claude-4', ['cargo']);
  assert.equal(p.has('citadel-claude-4')?.cargo.ok, false);
  now += NEEDS_MS;
  p.refresh(['cargo']);
  await settle();
  assert.deepEqual(
    asked
      .slice(1)
      .map(([b]) => b)
      .sort(),
    ['citadel-claude-4', 'host'],
    'a box that missed is asked again',
  );
  p.refresh(['cargo', 'zig']);
  await settle();
  assert.equal(asked.length, 5, 'a changed list is asked at once');
  assert.ok(changed >= 3);
});

test('the repo cache: a mise.toml or a mise config folder means mise, read off the thread, the stricter rule when unreadable (#2456)', async () => {
  const repo = (name: string, file?: string) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    if (file) {
      mkdirSync(join(dir, file, '..'), { recursive: true });
      writeFileSync(join(dir, file), '[tools]\n');
    }
    return dir;
  };
  assert.deepEqual(await repoNeeds(repo('peek', 'mise.toml')), { mise: true }, "Peek Auras' own");
  assert.deepEqual(await repoNeeds(repo('dotted', '.mise.toml')), { mise: true });
  assert.deepEqual(await repoNeeds(repo('config', '.config/mise.toml')), { mise: true });
  assert.deepEqual(await repoNeeds(repo('plain', 'package.json')), { mise: false });
  assert.deepEqual(await repoNeeds(join(root, 'gone')), { mise: false }, 'no checkout: no file');
  const eio = Object.assign(new Error('EIO'), { code: 'EIO' });
  await assert.rejects(
    repoNeeds('/repo', () => Promise.reject(eio)),
    /EIO/,
  );
  let now = 0;
  let changed = 0;
  let has = true;
  const pending: (() => void)[] = [];
  const cache = new RepoNeedsCache((id) => (id === 1 ? '/repo' : null), {
    changed: () => void changed++,
    now: () => now,
    read: () => new Promise((r) => pending.push(() => r({ mise: has }))),
  });
  assert.equal(cache.get(1), null, 'not read yet');
  cache.get(1);
  assert.equal(pending.length, 1, 'one read at a time');
  pending.shift()!();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([cache.get(1), changed], [{ mise: true }, 1]);
  has = false;
  now += NEEDS_MS;
  assert.deepEqual(cache.get(1), { mise: true }, 'the last read holds while the next one runs');
  pending.shift()!();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([cache.get(1), changed], [{ mise: false }, 1], 'a later read is no first one');
  assert.deepEqual(cache.get(2), { mise: false }, 'a scheme with no checkout here');
  const failing = new RepoNeedsCache(() => '/x', { read: () => Promise.reject(new Error('EIO')) });
  failing.get(1);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(failing.get(1), { mise: true }, 'unreadable: held to the stricter rule');
});

function fakeNeeds(needs: string[], has: Has | null) {
  const calls = { windows: 0 };
  const n: Pick<RunnerNeeds, 'atPerigee' | 'of' | 'home' | 'has' | 'windows'> = {
    atPerigee: () => needs,
    of: () => needs,
    home: () => ({ box: 'host', has }),
    has: () => null,
    windows: () => {
      calls.windows++;
      return true;
    },
  };
  return { n: n as RunnerNeeds, calls };
}

test('perigeeLack and metWhere read the Windows lend only for a minion that needs windows', () => {
  const t = { id: 1, project_id: 1 };
  const no = fakeNeeds(['cargo', 'citadel-test-vm'], { cargo: { ok: false, at: 1 }, 'citadel-test-vm': { ok: true, at: 1 } });
  assert.ok(perigeeLack(no.n, t, () => 1));
  assert.equal(no.calls.windows, 0);
  metWhere(no.n, t, 1, []);
  assert.equal(no.calls.windows, 0);
  const yes = fakeNeeds(['windows'], {});
  assert.equal(
    perigeeLack(yes.n, t, () => 1),
    null,
  );
  assert.equal(yes.calls.windows, 1);
  metWhere(yes.n, t, 1, []);
  assert.equal(yes.calls.windows, 2);
});

test("a PC's own folder: a yes only for a minion set to run there, and the no says the way out", () => {
  const need = '/host/workshop';
  const has: Has = { [need]: { ok: true, at: 1 }, cargo: { ok: true, at: 1 } };
  const sealed = noFolders('josh-desktop', false);
  assert.equal(lacks([need], has, { sealed: null }), null, 'set to run there');
  const no = lacks([need, 'cargo'], has, { sealed });
  assert.deepEqual([no?.never, no?.missing], [true, [need]], 'cargo answers as before');
  assert.equal(no?.why, 'it has no /host/workshop, which this minion needs: only minions set to run on josh-desktop see its folders, so set Runs on to it (runs_on)');
  assert.equal(lacks([need], { [need]: { ok: false, at: 1 } }, { sealed })?.sealed, undefined, 'a PC without the folder: setting Runs on would not help');
  const met = whereMet(
    [need],
    [
      { name: 'perigee', has: { [need]: { ok: false, at: 1 } }, off: null, unsaidOk: true },
      { name: 'josh-desktop', has, off: null, sealed },
    ],
    false,
  );
  assert.deepEqual([met.met, met.nobody], ['none', [need]]);
  assert.match(met.text, /josh-desktop: no \/host\/workshop: only minions set to run on josh-desktop see its folders, so set Runs on to it/);
  assert.match(needsCard(met, [need]).question, /set Runs on to it/);
  assert.match(blockedNote(met, [need]), /^waits: no machine has \/host\/workshop: .*set Runs on to it/);
});
