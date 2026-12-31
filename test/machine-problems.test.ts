// What Needs you, Home and the Machines page say of a person's own computers (src/machine-problems.ts, #3106): each state's
// words, start, button or wait, and the Dec 29 set that began it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type NoticeFacts, plainWhy } from '../src/machine-notices.ts';
import type { Role } from '../src/machine-roles.ts';
import { type Env, GRACE, HOLD_MS, type KeptProblems, type PcFacts, type Problem, settle } from '../src/machine-problems.ts';
import { CHECK_BY, type Run } from '../src/role-setup.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-29T22:00:00Z');
const env: Env = { me: 'Cara', scheme: (id) => (id === 9 ? 'FuckSpamTexts' : `Scheme ${id}`), rust: (id) => id === 1 };

const run = (role: string, o: Partial<Run> = {}) => ({ id: 'r', role, kind: 'setup', at: NOW - DAY, by: 'Cara', done: NOW - DAY, ok: false, why: 'It broke', admin: null, worker_install: false, steps: [], report: null, shot: null, ...o }) as Run;
const role = (name: Role, o: { run?: Run; projects?: number[]; caps?: object; on?: boolean; setup?: object } = {}) => ({ role: name, name, on: o.on ?? true, projects: o.projects ?? [1], caps: o.caps ?? {}, setup: { ...o.setup, ...(o.run && { run: o.run }) } });
/** A worker with nothing wrong. */
const worker = (o: object = {}) => ({
  on: true,
  here: true,
  seen: null,
  host: 'PC',
  wsl: true,
  caps: null,
  held: { disk_gb: 60 },
  pc: null,
  image: { state: 'ready', text: '' },
  claude: '2',
  claude_wanted: null,
  signed_in: true,
  accounts: [{ n: 1, there: 'in' }],
  github: true,
  signin_why: null,
  disk_gb: 10,
  full: false,
  test: null,
  passed: NOW - DAY,
  stuck: null,
  twice: false,
  ...o,
});
type Bits = { row?: object; notice?: Partial<NoticeFacts>; ci?: PcFacts['ci']; expired?: Record<string, number>; id?: number; name?: string };
/** A computer with nothing wrong but what is given. */
function pc({ row = {}, notice = {}, ci = null, expired = {}, id = 1, name = 'cara-desktop' }: Bits = {}): PcFacts {
  const m = {
    id,
    name,
    owner_id: 1,
    created_at: NOW - 30 * DAY,
    online: true,
    last_seen_at: NOW,
    status: 'ready',
    reason: '',
    fix: null,
    removing: null,
    copies: null,
    paused: null,
    runners: false,
    runner_agents: [{ os: 'windows', msvc: true }],
    lend: null,
    report: null,
    blocks: [],
    asked: [],
    roles: [role('turns')],
    worker: worker(),
    signed_out: false,
    ...row,
  };
  const roles = m.roles.filter((r) => r.on).map((r) => r.role as Role);
  return { row: m as object as PcFacts['row'], spells: {}, ci, expired, notice: { name, here: true, lastSeenAt: NOW, startedAt: 0, rolesOn: roles, held: null, signedOut: false, diskLow: null, failed: [], reconnects: 0, copy: null, now: NOW, ...notice } };
}
const look = (all: PcFacts[], was: KeptProblems = {}, now = NOW) => settle(was, all, env, now);
/** What shows once every grace has run out. */
const held = (all: PcFacts[]) => look(all, look(all).kept, NOW + HOUR).list;
const RAW = 'Register-ScheduledTask: access denied\n+ FullyQualifiedErrorId : HRESULT 0x80070005,Register-ScheduledTask';
const refused = { text: "FuckSpamTexts: Josh's GitHub login isn't an admin of josh/fst, and registering a runner needs admin on the repo (GitHub 403)", state: 'fail' as const, scheme: 9 };
const ciRun = run('ci', { kind: 'test', by: CHECK_BY, ok: true, why: null, done: NOW - HOUR, steps: [refused] });
const expiredBoth = {
  accounts: [
    { n: 1, there: 'expired' },
    { n: 2, there: 'expired' },
  ],
};

test('Dec 29: two expired sign-ins, a failed set-up and a refused scheme on five computers are three entries, two of them counted', () => {
  const ci = () => role('ci', { run: ciRun, projects: [1, 9] });
  const desktop = pc({ row: { worker: worker(expiredBoth), roles: [role('turns', { run: run('turns', { why: RAW, done: NOW - 28 * DAY }) }), ci()] }, expired: { 1: NOW - 2 * HOUR, 2: NOW - HOUR } });
  const others = [2, 3, 4, 5].map((id) => pc({ id, name: `pc-${id}`, row: { worker: null, roles: [ci()] } }));
  const { list } = look([desktop, ...others]);
  assert.deepEqual(
    list.map((p) => [p.what, p.counts, p.act?.label ?? p.waits?.text]),
    [
      ['Your minions can’t sign in to Claude on cara-desktop', true, 'Sign in'],
      ['No minion of yours starts on cara-desktop', true, 'Run the self-test'],
      ['FuckSpamTexts’ CI can’t run on your 5 computers', false, 'Waits for Josh'],
    ],
  );
  const [sign, setup, scheme] = list as [Problem, Problem, Problem];
  assert.deepEqual([sign.since, sign.exact, sign.act?.rounds], [NOW - 2 * HOUR, true, 2]);
  assert.deepEqual([setup.since, setup.exact], [NOW - 28 * DAY, true]);
  assert.match(setup.why, /^Set-up failed: Windows refused to save the task that keeps minions running there\. It gets none until a one-minute self-test passes/);
  assert.equal(setup.details, RAW);
  assert.deepEqual([scheme.exact, scheme.last, scheme.also], [false, NOW - HOUR, ['pc-2', 'pc-3', 'pc-4', 'pc-5']]);
  assert.equal(scheme.why, 'GitHub refused Josh’s login on its repo. CI for every other scheme runs as usual.');
  assert.match(scheme.details!, /^Josh needs to own/, 'what Josh has to do is behind Details');
  assert.deepEqual([setup.still, setup.clears], ['Minions still wait there for', 'the self-test']);
  // Josh's own list has it as theirs to fix.
  assert.deepEqual(
    settle({}, [others[0]!], { ...env, me: 'Josh' }, NOW).list.map((p) => [p.counts, p.waits?.text]),
    [[true, 'Fix it on GitHub']],
  );
});

/** Each state: what makes it, its words, what it asks for, and whether it counts. */
const STATES: [string, Bits, RegExp, string, boolean][] = [
  ['new', { row: { online: false, worker: null }, notice: { here: false, lastSeenAt: null } }, /^Nothing runs on cara-desktop yet/, 'Show its line', true],
  [
    'away',
    { row: { online: false, worker: null, roles: [role('turns'), role('ci')] }, notice: { here: false, lastSeenAt: NOW - 3 * HOUR } },
    /^cara-desktop is offline\. It is off or has no network\. Your minions and CI can’t run there until it’s back\. It comes back by itself once it’s on and online\.$/,
    'Waiting for it',
    false,
  ],
  ['copies', { row: { copies: { picked: false } } }, /^One of two copies/, 'Pick one', true],
  ['restarts', { notice: { reconnects: 5 } }, /^cara-desktop keeps reconnecting\. Its agent reconnected 5 times in 30 minutes\. It comes back by itself/, 'See each time', true],
  ['idle', { row: { worker: null, roles: [] } }, /isn’t doing anything yet/, 'Set it up', true],
  ['nosetup', { row: { worker: worker({ here: false, host: null }) } }, /can’t run on cara-desktop yet/, 'Show the line', true],
  ['nosetup', { row: { token_showable: false, report: { os: 'windows', agent: 11 } as NonNullable<PcFacts['row']['report']>, worker: worker({ here: false, host: null }) } }, /can’t run on cara-desktop yet\. It has to be set up first/, 'Set it up', true],
  ['signin', { row: { worker: worker({ signed_in: false, accounts: [{ n: 1, there: 'out' }] }) } }, /You haven’t signed in to Claude/, 'Sign in', true],
  ['github', { row: { worker: worker({ github: false }) } }, /can’t push from/, 'Sign in to GitHub', true],
  ['full', { row: { worker: worker({ full: true, disk_gb: 60 }), report: { disk_free_gb: 500 } } }, /filled the 60 GB/, 'Raise to 90 GB', true],
  ['full', { row: { worker: worker({ full: true, disk_gb: 60 }), report: { disk_free_gb: 0 } } }, /no room for more/, 'See what fills it', true],
  ['test', { row: { worker: worker({ passed: null, test: { at: NOW - HOUR, done: NOW - HOUR, ok: false, why: null, lines: [{ name: 'Can it build', state: 'fail', text: 'no compiler' }] } }) } }, /self-test failed: No compiler|self-test failed: no compiler/, 'Test again', true],
  ['stuck', { row: { worker: worker({ stuck: { at: NOW - HOUR, on: 'copying its files', tests: true } }) } }, /No new minion starts on cara-desktop\. It took a minion’s turn and got stuck copying its files, so the turn went elsewhere/, 'Test it now', true],
  ['stuck', { row: { worker: worker({ stuck: { at: NOW - HOUR, on: 'copying its files', tests: false } }) } }, /so the turn went elsewhere\. Citadel tries it again by itself, within an hour\.$/, 'Citadel retries it', false],
  ['untested', { row: { worker: worker({ passed: null }) } }, /once a self-test passes/, 'Run the self-test', true],
  ['noscheme', { row: { roles: [role('turns', { projects: [] })] } }, /None of your schemes/, 'Allow all my schemes', true],
  ['image', { row: { worker: worker({ image: { state: 'failed', text: 'pull failed' } }) } }, /tries again by itself within 10/, 'Citadel retries it', false],
  ['image', { row: { worker: worker({ signed_in: null, accounts: null, signin_why: 'claude hung' }) } }, /can’t read its Claude sign-ins/, 'Citadel retries it', false],
  ['claude', { row: { worker: worker({ claude_wanted: '3' }) } }, /It updates itself/, 'Updates itself', false],
  ['twice', { row: { worker: worker({ twice: true }) } }, /Two workers run there/, 'Show the steps', true],
  ['off', { row: { worker: worker({ here: false, seen: NOW - HOUR }) } }, /starts by itself, within 5 minutes, while somebody is signed in/, 'Sign in to Windows there', true],
  ['caches', { row: { roles: [role('ci')], worker: null }, ci: { off: null, disk: { free: 500e9, used_gb: 120, cap_gb: 100 } } }, /run slower/, 'Raise to 180 GB', true],
  ['low', { row: { roles: [role('ci')], worker: null }, notice: { diskLow: 'has only 9 GB free on disk' } }, /No new CI job.*it has only 9 GB free/, 'Free some space there', true],
  ['winout', { row: { roles: [role('screen')], worker: null }, notice: { signedOut: true } }, /Nobody is signed in to Windows/, 'Sign in to Windows there', true],
  ['cigone', { row: { roles: [role('ci', { setup: { runner_agent: true } })], worker: null, runner_agents: [] } }, /its CI runner isn’t/, 'Show how to start it', true],
  ['cpp', { row: { roles: [role('ci')], worker: null, runner_agents: [{ os: 'windows', msvc: false }] } }, /Rust builds for Windows skip/, 'Install them', true],
  ['images', { row: { roles: [role('builds', { run: run('builds', { why: "Citadel's build images changed since this Set up: press Set up again to pull the new ones." }) })], worker: null } }, /lacks the new ones/, 'Set up', true],
  ['blocks', { row: { roles: [role('gpu')], worker: null, blocks: ['gpu'] } }, /^A GPU job waits for/, 'Set it up', true],
  ['pressed', { row: { roles: [role('gpu', { run: run('gpu', { why: 'No GPU answered' }) })], worker: null } }, /The set-up you pressed failed: No GPU answered\./, 'Set up again', true],
  ['daily', { row: { roles: [role('screen', { run: run('screen', { by: CHECK_BY, kind: 'test' }) })], worker: null } }, /daily check failed: It broke\. Citadel retries it hourly/, 'Set up again', true],
  ['admin', { row: { roles: [role('gpu', { run: run('gpu', { admin: { needs: ['wsl'], pm: null } }) })], worker: null } }, /One administrator command.*and a restart/, 'Show the command', true],
  ['missing', { row: { roles: [role('tools')], worker: null, status: 'fix', fix: 'tick', reason: 'Ticked but not on that computer: godot', lend: { server: 'godot', workspaces: [] } } }, /no longer on that computer: godot\./, 'See which', true],
  ['cut', { row: { roles: [role('builds', { run: run('builds', { interrupted: true }) })], worker: null } }, /^Builds wait on.*Nothing failed/, 'Citadel retries it', false],
];

for (const [kind, bits, words, asks, counts] of STATES)
  test(`${kind}: "${asks}"${counts ? '' : ', not counted'}`, () => {
    const list = held([pc(bits)]);
    assert.deepEqual(
      list.map((p) => p.kind),
      [kind],
      JSON.stringify(list, null, 1),
    );
    const p = list[0]!;
    assert.match(`${p.what}. ${p.why}`, words);
    assert.match(p.what, /cara-desktop/, 'the headline names the computer');
    assert.doesNotMatch(p.what.split('cara-desktop')[0]!, /\bits?\b/i, 'nothing is "it" before the name');
    assert.deepEqual([p.act?.label ?? p.waits?.text, p.counts], [asks, counts]);
    assert.ok(p.since > 0 && p.since <= NOW, 'a start');
    assert.ok(p.short && p.fixed, 'its row name and what a fix says');
  });

test('an offline computer with every role on: its name leads, and what stops is under it, its tools last (#3194)', () => {
  const roles = (['tools', 'screen', 'ci', 'turns', 'gpu', 'builds'] as const).map((r) => role(r));
  const p = held([pc({ row: { online: false, worker: null, roles }, notice: { here: false, lastSeenAt: NOW - 3 * HOUR } })])[0]!;
  assert.equal(p.what, 'cara-desktop is offline');
  assert.equal(p.why, 'It is off or has no network. Windows screen jobs, CI, your minions, GPU jobs, builds, and its tools can’t run there until it’s back. It comes back by itself once it’s on and online.');
});

test('a PC that keeps reconnecting: the row says only what is known, never blames a network that held, and tells of no cut that was not (#3150)', () => {
  const drop = (o = {}) => ({ at: NOW - MIN, ended: NOW - 2 * MIN, why: 'the connection closed', restarted: false, cut: 0, ...o });
  const row = (list: ReturnType<typeof drop>[], runner: 'held' | 'back' | null) => held([pc({ notice: { reconnects: list.length, drops: { list, runner } } })])[0]!;
  const five = (o = {}) => Array.from({ length: 5 }, () => drop(o));
  const kept = row(five(), 'held');
  assert.match(kept.why, /CI runner stayed connected, so its network looks fine/);
  assert.doesNotMatch(`${kept.what} ${kept.why}`, /check|cut off|restart it/i);
  assert.match(row(five(), 'back').why, /CI runner reconnected too, so it may be that PC's network/);
  assert.match(row(five({ restarted: true }), 'back').why, /program there started again each time, so it isn't the network/);
  const most = row([...five({ restarted: true }), drop()], 'held').why;
  assert.match(most, /program there started again 5 of those times\./);
  assert.doesNotMatch(most, /network/, 'one drop is unexplained, so the network is not cleared');
  assert.doesNotMatch(row(five({ restarted: null }), null).why, /network|program there/, 'nothing known, nothing guessed');
  const cut = row([...five(), drop({ cut: 2 })], 'held');
  assert.equal(cut.what, 'Tools minions had open on cara-desktop were cut off');
  assert.match(cut.details!, /^\d+:\d\d [AP]M P[SD]T: the connection closed\n[^]*2 open tool connections cut off$/);
});

test('with nothing wrong, paused by its owner, held by its hours or being removed, nothing is listed', () => {
  const off = { worker: worker({ on: false }), roles: [role('turns', { on: false }), role('ci', { on: false })] };
  for (const bits of [{}, { row: { ...off, paused: ['turns'] } }, { row: { online: false, worker: null }, notice: { here: false, lastSeenAt: NOW - 9 * HOUR, held: 'outside its hours' } }, { row: { removing: 'x', worker: worker(expiredBoth) } }]) assert.deepEqual(held([pc(bits)]), []);
});

test('a start is the trouble’s own, or when Citadel first saw it; an hourly retest does not move it', () => {
  const failed = (done: number, o: Partial<Run> = {}) => pc({ row: { roles: [role('turns', { run: run('turns', { done, ...o }) })] } });
  const first = look([failed(NOW - DAY)]);
  const later = look([failed(NOW + HOUR, { failed_before: 'It broke', kind: 'test', by: CHECK_BY })], first.kept, NOW + HOUR);
  assert.deepEqual([later.list[0]!.since, later.list[0]!.exact], [NOW - DAY, true]);
  const unknown = look([failed(NOW, { failed_before: 'It broke', kind: 'test' })]);
  assert.deepEqual([unknown.list[0]!.since, unknown.list[0]!.exact], [NOW, false], 'when it began is not known: seen since');
});

test('a wobble says nothing until its grace is over, and one back within half an hour keeps its start', () => {
  const low = pc({ row: { roles: [role('ci')], worker: null }, notice: { diskLow: 'has only 9 GB free' } });
  const well = pc({ row: { roles: [role('ci')], worker: null } });
  const a = look([low]);
  assert.deepEqual(a.list, []);
  const b = look([low], a.kept, NOW + GRACE.disk);
  assert.equal(b.list[0]!.since, NOW);
  const c = look([well], b.kept, NOW + 20 * MIN);
  assert.deepEqual(c.list, []);
  assert.equal(look([low], c.kept, NOW + 30 * MIN).list[0]!.since, NOW);
  assert.deepEqual(look([well], c.kept, NOW + 2 * HOUR).kept, {});
});

test('after a restart of the server an entry stays while its computer reconnects, and one gone for good is let go', () => {
  const bad = pc({ row: { worker: worker(expiredBoth) } });
  const was = look([bad]);
  const gone = pc({ row: { online: false, worker: worker({ here: false, seen: NOW }) }, notice: { here: false } });
  const back = look([gone], was.kept, NOW + MIN);
  assert.equal(back.list.length, 1);
  const quiet = look([gone], back.kept, NOW + MIN + HOLD_MS);
  assert.deepEqual(quiet.list, []);
  assert.deepEqual([back.kept['m:1:signin']?.quiet, quiet.kept['m:1:signin']?.quiet], [false, true], 'its own card may tell of it again');
  assert.equal(look([bad], quiet.kept, NOW + HOUR).kept['m:1:signin']?.quiet, undefined);
  assert.deepEqual(look([], was.kept).kept, {}, 'a removed computer’s go with it: ids are reused');
});

test('while its fix runs the entry stays and says so', () => {
  const failed = pc({ row: { roles: [role('gpu', { run: run('gpu') })], worker: null } });
  const going = pc({ row: { roles: [role('gpu', { run: run('gpu', { done: null, ok: null, why: null }) })], worker: null } });
  assert.deepEqual(look([going]).list, [], 'a first Set up under way is no problem');
  const [p] = look([going], look([failed]).kept, NOW + MIN).list;
  assert.deepEqual([p?.busy, p?.kind], ['Setting up', 'pressed']);
  // Minion turns' set-up, pressed again while its worker isn't there.
  const turns = (o: Partial<Run>, host: string | null) => pc({ row: { roles: [role('turns', { run: run('turns', o) })], worker: worker({ here: false, host }) } });
  for (const host of [null, 'PC']) {
    const was = look([turns({}, host)]);
    const [now, ...rest] = look([turns({ done: null, ok: null, why: null, failed_before: 'It broke' }, host)], was.kept, NOW + MIN).list;
    assert.deepEqual([now?.id, now?.busy, rest], [was.list[0]?.id, 'Setting up', []]);
  }
});

test('a run that only points at its line says that line, raw errors behind Details', () => {
  const steps = [
    { text: 'Pull the images', state: 'ok' as const },
    { text: RAW, state: 'fail' as const },
  ];
  for (const turns of [true, false]) {
    const part = role(turns ? 'turns' : 'gpu', { run: run(turns ? 'turns' : 'gpu', { why: 'A step failed: its line says why.', steps }) });
    const [p] = look([pc({ row: { roles: [part], ...(!turns && { worker: null }) } })]).list;
    assert.match(p!.why, /Windows refused to save the task/);
    assert.equal(p!.details, RAW);
  }
  // A scheme GitHub refuses fails its own line, not the run; and a raw line is behind Details, not in the words.
  const trace = 'The self-test job failed: Traceback (most recent call last): boom';
  const [ci] = look([pc({ row: { worker: null, roles: [role('ci', { projects: [1, 9], run: run('ci', { why: 'A check failed: its line says why.', steps: [refused, { text: trace, state: 'fail' }] }) })] } })]).list;
  assert.deepEqual([ci!.why, ci!.details], ['The set-up you pressed failed: “The self-test job failed” stopped on an error.', trace]);
});

test('a worker that died in the middle of a self-test is told of, not hidden behind the test', () => {
  const [p] = held([pc({ row: { worker: worker({ here: false, seen: NOW, test: { at: NOW, done: null, ok: null, why: null, lines: [] } }) } })]);
  assert.equal(p?.kind, 'off');
});

test('a full disk and two copies show at once: nothing runs there meanwhile', () => {
  for (const row of [{ worker: worker({ full: true, disk_gb: 60 }) }, { copies: { picked: false } }]) assert.equal(look([pc({ row })]).list.length, 1);
});

test('one expired sign-in beside one that works stops nothing, and says which works', () => {
  const [p] = look([
    pc({
      row: {
        worker: worker({
          accounts: [
            { n: 1, there: 'expired' },
            { n: 2, there: 'in' },
          ],
        }),
      },
    }),
  ]).list;
  assert.match(`${p!.what}. ${p!.why}`, /Your Claude account 1 can’t be used on cara-desktop.*use account 2 until/);
  assert.equal(p!.clears, null);
});

test('raw errors go behind Details; the worker installer’s administrator words become a command to copy (#3099)', () => {
  assert.deepEqual(plainWhy('No GPU answered'), { why: 'No GPU answered.', details: null });
  assert.equal(plainWhy('Traceback: x\n y').why, 'It stopped on an error.');
  const p = plainWhy("Step 4: The task 'Citadel worker' was made as administrator and isn't set up right. In PowerShell as administrator run:  Unregister-ScheduledTask -TaskName 'Citadel worker' -Confirm:$false  then press Set up again.");
  assert.equal(p.why, "The task 'Citadel worker' was made as administrator and isn't set up right.");
  assert.deepEqual([p.command?.tag, p.command?.text], ['powershell-admin', "Unregister-ScheduledTask -TaskName 'Citadel worker' -Confirm:$false"]);
});

test('a start time is said as known, as first seen, or as not recorded, never made up', async () => {
  const { sinceWords } = await import('../public/machine-problems.js');
  const now = Date.parse('2026-12-29T22:00:00Z');
  const since = Date.parse('2026-12-29T18:52:00Z');
  assert.equal(sinceWords({ since, exact: true }, now), 'since 10:52 AM PST today');
  assert.equal(sinceWords({ since: since - 86_400_000, exact: false }, now), 'seen since 10:52 AM PST yesterday');
  assert.equal(sinceWords({ since, exact: false, last: since }, now), 'last refused 10:52 AM PST today, start not recorded');
});

test('a test box held by its PC, or just let go, has no "runner isn\u2019t connected" or sign-in row, and one open before goes at once', () => {
  const roles = [role('ci', { setup: { runner_agent: true } }), role('screen')];
  const box = (notice: Partial<NoticeFacts>, online = true) => pc({ name: 'cara-desktop-box', notice: { desktopOut: true, ...notice }, row: { online, runner_agents: [], roles, worker: null } });
  const kinds = (l: { kind: string }[]) => l.map((p) => p.kind).filter((k) => k === 'cigone' || k === 'winout');
  assert.deepEqual(kinds(held([box({})])).sort(), ['cigone', 'winout'], 'both, on a box nothing holds');
  assert.deepEqual(kinds(held([box({ settling: true })])), []);
  // Open before the pause: gone with it, though the box is offline and can say nothing.
  const was = look([box({})], look([box({})]).kept, NOW + HOUR).kept;
  const down = look([box({ settling: true }, false)], was, NOW + HOUR);
  assert.deepEqual(kinds(down.list), []);
  // And it starts its wait afresh once the box is up again.
  assert.deepEqual(kinds(look([box({})], down.kept, NOW + HOUR + 60_000).list), []);
});

test('a computer being tested after a turn it could not start says so on its entry, and one whose test then failed has that one alone (#3198)', () => {
  const stuck = { at: NOW - HOUR, on: 'copying its files', tests: true };
  const testing = held([pc({ row: { worker: worker({ stuck, test: { at: NOW, done: null, ok: false, why: null, lines: [] } }) } })]);
  assert.deepEqual(
    testing.map((p) => [p.kind, p.busy]),
    [['stuck', 'Testing, about a minute']],
  );
  // A failed test puts the wait on from its own end (src/worker-join.ts, endTest).
  const failed = held([pc({ row: { worker: worker({ stuck: { ...stuck, at: NOW }, test: { at: NOW - 60_000, done: NOW, ok: false, why: 'x', lines: [] } }) } })]);
  assert.deepEqual(
    failed.map((p) => p.kind),
    ['test'],
  );
});
