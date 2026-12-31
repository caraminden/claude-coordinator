// A source file past LIMIT lines is hard for a minion to navigate: it can't read it whole and can't find the seam (#1786).
// This fails when a file in src/, public/ or tools/ is over LIMIT, or when an allowed giant grows past its listed size.
// Big files already here are in ALLOWED at their size, each with its reason; they can shrink, and grow only SLACK lines past it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, lstatSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = join(import.meta.dirname, '..');
const ROOTS = ['src', 'public', 'tools', 'kit'];
const CODE = /\.(ts|js|mjs|sh|html|css|ps1|py)$/;
export const LIMIT = 1500;
// How far a file in ALLOWED may grow past its listed size before this fails (Josh, 2026-11-26, #2118: "Big files may grow
// 50 lines past their listed size"), so ships in line together that each grow a big file a little don't refuse each other.
// The LIMIT for files not in ALLOWED has none.
export const SLACK = 50;

// path -> [lines it may have, why it is allowed]. A split that shrinks a file lowers its number in the same commit.
// Two ships that change an entry merge by rule: the changes to its number add up and both reasons stay (count, MERGES in tools/land.local.sh, #1917).
// A ship that grows a listed file still raises its number by what it adds: the SLACK is room for the ships in line beside it.
// Add your reason at the end. One line per entry (the runner's is older), so the formatter must not break a long one.
// biome-ignore format: one line per entry is what the merge rule reads
export const ALLOWED: Record<string, [number, string]> = {
  'public/reviews.js': [1662, 'the Reviewers and critics page (+162: JSDoc types replacing implicit any, #2023)'],
  'public/settings.js': [1609, "a scheme's settings pages (+109: JSDoc types replacing implicit any, #2023)"],
  'public/core.js': [1524, '(+1: the usage bars mark each person\'s own ceiling, its parts in ai-use.js, #2597) (+1: cabal cards arrive like build headers, #2092) over the line once the Biome reformat (#1792) broke its long lines; a split is queued (+5: types replacing any, #2022; +3 for the cabal page, #2090)'],
  'src/ci-health.ts': [1601, '+4: the wiring for a pool job stuck without a machine, worded in ci-problems.ts (#2956); over the line once the Biome reformat (#1792) broke its long lines; a split is queued (+16: a seal on starved runners waits for a finished job, and its once-a-day problem; the rules are in ci-problems.ts, #2350); +14: a same-code green on another branch clears the red (#2550); +3: a run GitHub leaves pending with its group free is restarted once, the rules in ci-unstick.ts (#2582); +20: a job accepted over its line on purpose, the rules in pool-accepted.ts (#2602); -83: the wake_when_runners_back waiters and outbox kind moved to src/runners-back.ts (#2625)'],
  'src/machines.ts': [1640, 'the machines relay: agents, their streams and rows in one class that shares the agents Map; folder edits went to src/machine-folders.ts and what is left here is their wiring (+10: folders from the Machines page, #2373) (+90: two copies on one token, kept off and shown side by side with Keep this one, the sign-in line and the restart notice, which read and drop the agents Map, #2416) (+20: a pooled screen booked at its tools\' first call on a VM switched on to the scheduler, or the call told why not, which reads the sessions Map, Plot 13 S3 #2434) (+20: the no-folder-yet schemes of a row, tellMinion over the box watch wake, and addsFolders over the agents Map, #2599; the logic is src/folder-asks.ts)'],
  'src/runner.ts': [
    4078,
    'turn runner: spawn, stream, resume and cost; split by #1840 and #2045 along ADR 0024 (+17: placePerson, whose machines a minion\'s next turn may use, whereMet narrowed by a Runs on mark, and a declared windows handing the Windows tools, machine needs N2, #2479), what is left shares the Runner\'s Maps and store keys (+2: a Ship It\'s preparing-the-ship fact on the list row, its words in waits-on.ts, #2339) (+1: the deploy-live wait kept in settings, #2312) (+53: cloud sessions as a place in the pool, their host, account and job spec, #2153) (+42: main\'s poll and stop off the thread, #2134, and its cabal leads, #2095, taken into Build 7 with a machine turn\'s async lookup) (+13: a marked minion reaching its machine host, Build 7 T8, #2070) (+23: a turn placed on a machine, #1962) (+2: a cabal member is offered cabal_board, #2090) (+1: a word on the quick lane with a message, #1986) (+11: busy and a recorded answer its chat reads next turn, #1930) (+5: the state a status line gives, kept on its event, #1923) (+134: cards that outlive their turn, #1916) (+21: types replacing any, #1799) (raised once for the Biome reformat, #1792) (+135: the launch off the main thread and its stop and close deferrals, #1808) (+135: worker-line host, stop, pause, boot and view calls; the line itself is turn-line.ts, #1868) (+43: facts for the order of the line and a keepalive in line, #1888) (+15: the compaction callout wiring; the count is compactions.ts, #1920) (+18: a stop settles the outbox rows it dropped, #1904) (+15: what a killed turn spent and kills together, #1938) (+6: a seal set during a cut-off turn stays, #1958) (+17: where a turn runs, its Stop and its prompt line for the jobs it hands over, #1890) (+6: Start now wiring; the holds are start-now.ts, #1957) (+4: claims pass on at live, two delegations to src/closing.ts, #1985) (+6: the list line for a minion whose CI run is held, #1984) (+3: one call that hands each raw event to the cut-off record; the record is cut-offs.ts, #1992) (+2: the note a turn its machine could not take leaves, and why it stayed home, #2316) (+50: a failed turn\'s one retry, its stop, start and line hooks and the Taskmaster alert; the wait itself is resumes.ts, #2258) (-17: the Codex, model and effort choice a turn starts with moved to turnChoice in turn-launch.ts, #2323) (+2: what the Tools menu offers a minion, #2351) (+28: machine needs N1, a start check\'s miss back in line, perigee checked in the turn line, whereMet and the spec\'s needs; the rest is in src/machine-needs.ts, #2478) (+36: machine needs N3, the needs-wait keeper\'s wiring, its blocked line and Run anyway start; the rest is in src/needs-wait.ts, #2480) (+7: the API-key overflow account, its key hidden from a turn\'s chat, its spend marks and its turns running counted under its cap; the rest is in claude-link.ts, #2487) (+1: Gemini sign-in handed to the launch for generate_image_gemini, #2590) (+15: a turn held at its person\'s own Claude ceiling waits as for a usage limit and starts with its queue alone, its rules in plan-usage.ts holdAtCeiling, #2597) (-135: filling a turn\'s folder, its session restore and prompt moved to turn-folder.ts, #2624) (+16: the boot\'s session sweep that skips dismissed minions and yields, #2632) (-40: view() and views() to turn-view.ts, and the number back at the size of the file, #2866) (-37: a turn\'s process, its saved and live records, started, followed and stopped, is in src/turn-follow.ts, and 400 lines are left as room on purpose: Cara, 2026-12-31, "All four" on #3206\'s card, #3210)',
  ],
  'kit/skills/scheme-setup/templates/land.sh': [3682, 'the kit template every scheme copies byte for byte; the schemes skip their copies, so this is the one place its size is counted (+8: the count merge rule, #1917) (+2: ships a person placed, #1827) (+121: wrong refusals, #1866) (+8: the same for a landing, #1894) (+5: titles checked before the line, #1983) (+24: the main .gitattributes on git before 2.40, #2071) (+2: a build\'s --full run checks the schema against its own base, #2067) (+32: the rows merge rule for a Layout table, #2104) (+31: a run its runners took but ran no step in parks as runners starved, #2350) (+50: the slack, spent since; +33: a retro line per refusal naming why, #2464) (+33: a ship waits while the runner pool holds its CI for room, #2523) (+7: a member\'s edit of others\' lines in a shared file is named, not refused, and the kit\'s rebase conflict names its files, #2533) (+40: a fast ship whose base moved since its smoke check runs it again on the final rebase, #2621) (+8: runs GitHub\'s filtered lists miss are read from its plain list, #2629) (+31: a repo .gitattributes merge= driver on a declared Regenerate file, #2697) (+10: the ci red retro line names CI\'s first error from the failed run\'s log, Cara, #2750) (+98: the slack, spent since, and a stop, a kill or a refused commit during a Regenerate command puts the worktree back, #2796) (+5: a ship the pool held waits through a Citadel restart, #2816) (+4: a refusal names the failing test, #2923) (+40: a red cargo run is named by its tests, read from its log, #2957) (+110: a branch\'s numbered file whose number main took gets the next free one, Cara, 2026-12-29, #3079) (+81: a version main took is raised past it, a git conflict on its line too, Cara, 2026-12-29, #3134) (+16: each try\'s output in a folder of its own, Cara, 2026-12-29, #3135) (+4: a search for the old names that fails, whatever its exit status, stops the renumbering, #3149)'],
  'public/machine-agent.mjs': [4078, 'standalone agent a person runs on their own computer: one file so it can be copied alone (+15: GPU jobs get WSL\'s Direct3D libraries where the distro has them, #3195) (+65: it hears the app while it adds up its jobs folder, one look at a time, and says why it lost the app, #3150) (+133: a job that needs room clears idle caches too, and a refusal says what holds the space, #3144) (+27: the test box sweep around a screen task, inside the lock it holds; the box script updates went to machine-testbox-agent.mjs, #2810) (+73: folders its owner adds from the Machines page, their asks and the module it takes for them, machine-folders-agent.mjs, #2373) (+299: it updates itself, its supervisor, roll back, drain and connect deadline in the file it swaps, as runner-agent.mjs keeps its own, #2337) (+88: what is in front of its person, for CI stepping back, Build 11 P4, #2283) (+50: Build 10 H2/H4/H6, one agent per computer, met the BuildRunner of #2107 in the main merge, 2026-11-27) (+153: the Builds role\'s lane for minions\' heavy jobs, BuildRunner on JobRunner, H2, #2107) (+72: a Windows test run waits for room on its PC first, and runs below normal when it starts late, Build 7 M6c, #2120) (+88: the programs its owner lists for marked minions, and their starts, refused while a writable folder holds them, Build 7 T8, #2070) (+22: loads the worker file, which is its own, #1962) (+146: --join swaps a join code for its token, and the report of what the PC can do, Build 7 M2, #2053) (+31: a role\'s Set up and Test run role-setup-agent.mjs, taken from the app, Build 7 M4, #2055) (raised once for the Biome reformat, #1792) (+43: jobs keep their state across reconnect, Pause and Stop, #1956) (+1: a tick skips a job that ended during its GPU sample, #1964) (+158: one copy per PC and token, the handover from its copy at boot to the signed-in one, jittered and fast redials; the boot task is machine-boot-task.mjs, #2416) (+52: F4 adds power, network and awake hold, which rode the slack, #2419)'],
  'src/routes/projects.ts': [1677, 'every /projects route; createMinion and its checks moved to src/minion-create.ts, #2677 (-262); the scheme settings PATCH is in src/scheme-settings.ts, #2324 (+4: runs_on, #1973) (+3: create_ticket puts a minion on a cabal board, #2090) (+2: a waiting minion counts as working, #1868) (raised once for the Biome reformat, #1792) (+30: same-scheme Taskmaster message, #1855) (+4: the stale check and its wait for queued saves, #1859) (+3: the claim keep checks and who ships beside it, #1985) (+4: a first open answers with the folder of its Taskmaster while that write is queued, #1903) (+8: createMinion, the create path a card pick shares, #2050) (+3: a new minion names its machines and media, #2351)'],
  'src/tripwire.ts': [1985, 'the tripwire rules; high risk to edit, so a split waits for its own change (+6: a whole /host/<name> of a machine\'s owner, Build 7 T8, #2070) (raised once for the Biome reformat, #1792) (+10: types replacing any, #1816) (+1: a turn may change its own copies of app data, #1884) (+80: loop-value cuts and partly known values, #2695) (+53: every folder a looped cd or git -C can mean, and side-named work trees, #2919) (+5: the databases\' own folder, when they are on another drive, #3186)'],
  'src/routes/tickets.ts': [1811, 'every /tickets route; the checks on a question card are in src/card-questions.ts, #2875 (+6: relay_when_live\'s after, its parsing in src/wake.ts, #2502) (+4: update_ticket\'s needs and runs_on, machine needs N2, #2479) the card-answer checks and wording are in src/card-answer.ts, #2324 (+19: #1823 unchain, +13: card types replacing any, #1799) (raised once for the Biome reformat, #1792) (+3: a hand-off and a deploy report move its place in line, #1888) (+1: the machine wait and Runs on mark of a minion, Build 7) (+11: a minion\'s machines and media set from the page or the Taskmaster, #2351) (+3: the Machine needs card\'s answer, #2480)'],
  'tools/dev-seeds.ts': [2179, 'seed data for dev copies; grows with every table (raised once for the Biome reformat, #1792; by 2 for the Flow seed moved out to dev-seeds-flow.ts, #1989; by 2 for the cabal seeds in dev-seeds-cabal.ts, #2090; +3: types replacing any, #2075; +10: the stale-plan-card seed, #2273; +29: the role-blocks seed, #2400; +24: the PC meter seed, #2413) (+3: runs whose job was lost with its machine, #2909; +2: the setting-cards seed in dev-seeds-settings.ts, #3111)'],
};

// Symlinks are skipped on purpose: their target is counted where it really lives.
export function lineCounts(dir = root): Record<string, number> {
  const out: Record<string, number> = {};
  const walk = (rel: string) => {
    if (!existsSync(join(dir, rel))) return; // a root this repo lacks
    for (const e of readdirSync(join(dir, rel))) {
      if (e === 'node_modules') continue;
      const path = `${rel}/${e}`;
      const st = lstatSync(join(dir, path));
      if (st.isDirectory()) walk(path);
      else if (st.isFile() && CODE.test(e)) out[path] = readFileSync(join(dir, path), 'utf8').split('\n').length - 1;
    }
  };
  for (const r of ROOTS) walk(r);
  return out;
}

export function overBudget(counts: Record<string, number>, allowed = ALLOWED, limit = LIMIT): string[] {
  const bad: string[] = [];
  for (const [path, n] of Object.entries(counts)) {
    const listed = allowed[path]?.[0];
    const cap = listed === undefined ? limit : listed + SLACK;
    if (n > cap) bad.push(`${path}: ${n} lines, limit ${cap}, ${n - cap} over${listed === undefined ? '' : ` (its ALLOWED size ${listed} + ${SLACK} slack)`}`);
  }
  return bad;
}

const HELP = `Split the file along a seam (one concern per module, then add its row to the README Layout table), or, if a split truly doesn't fit,
add or raise its entry in ALLOWED in test/size-budget.test.ts with a one-line reason. node tools/size-room.ts says the same after main and the ships in line.`;

test(`no source file in src, public, tools or kit is over ${LIMIT} lines unless ALLOWED lists it`, () => {
  assert.deepEqual(overBudget(lineCounts()), [], HELP);
});

test('an ALLOWED entry names a file that exists and is still over the limit', () => {
  const counts = lineCounts();
  const stale = Object.entries(ALLOWED)
    .filter(([p, [n]]) => !(p in counts) || counts[p]! <= LIMIT || n <= LIMIT)
    .map(([p]) => p);
  assert.deepEqual(stale, [], 'remove the entry: the file is gone or now within the limit');
});

test('the check fails on growth past the limit or past an allowed size, and passes at or under them', () => {
  assert.deepEqual(overBudget({ 'a.ts': 1500 }, {}, 1500), []);
  assert.equal(overBudget({ 'a.ts': 1501 }, {}, 1500).length, 1);
  assert.equal(overBudget({ 'big.ts': 3001 + SLACK }, { 'big.ts': [3000, 'x'] }, 1500).length, 1);
  assert.deepEqual(overBudget({ 'big.ts': 2000 }, { 'big.ts': [3000, 'x'] }, 1500), []);
});

// The ship script in bytes (#2099; Josh, 2026-11-26, approving #1921's plan): tools/land.sh and its parts
// (tools/land/<part>.sh). Lines don't bound it (a third of its lines ran past 160 characters), so each file has a byte
// limit, the lot a total, and lines past 160 characters a count: the plan's hard limits (specs/ship-script-split.md,
// "The shape"), land.sh at 25 KB since the split left it at 22 (#2099), and the total and count at what the split left.
// Raising one needs the decision quoted beside it. A part with no row here fails: give it one.
export const SHIP_LIMITS = {
  files: {
    'tools/land.sh': 25_000,
    'tools/land/common.sh': 10_500, // +500 for #2896's burn-in advice (asked on its ship card, whose "Ship It" is the go)
    'tools/land/prepare.sh': 30_000,
    'tools/land/guards.sh': 20_000,
    'tools/land/build.sh': 10_000,
    'tools/land/ci.sh': 33_300, // #2209's GitHub runs and their fallback (Cara, 2026-11-27, above); +1,000 for #2350's starve check (Cara, 2026-11-28, on its ship card: "Ship it, raise the limit"); +1,000 for #2523's wait while the runner pool holds CI for room (Cara, 2026-11-30, on its ship card: "Ship it, raise the limit"); +300 for #2816's wait through a Citadel restart (Cara, 2026-12-22, on its ship card: "Ship It")
    'tools/land/train.sh': 30_000,
    'tools/land/early.sh': 15_000,
    'tools/land/blame.sh': 30_000,
    'tools/land/main-red.sh': 11_000, // +1,000 for #2570's same red by test name (Cara, 2026-12-01, on its ship card: "Ship it, raise the limit")
    'tools/land/rebase.sh': 15_000,
    'tools/land/gate.sh': 20_000,
    'tools/land/settings.sh': 10_000,
    'tools/land/ship.sh': 10_000,
    'tools/land/quick.sh': 21_200, // #2243's gap train (Cara, 2026-11-27, on its ship card: "Ship it, raise the limit"); +200 for #3166's one quick check per ship (asked on its ship card, whose "Ship It" is the go)
    'tools/land/behind.sh': 10_000, // #2244's full run behind a quick train (Cara, 2026-11-27, on its ship card: "Ship It")
  } as Record<string, number>,
  // +2,500 for step 7's phase functions (their wrappers and indents); Cara, 2026-11-26: "Do steps 6 and 7"
  // +2,900 for #2212's main_red_hold; Cara, 2026-11-27, on its card: "Raise it 2.9 KB"
  // +5,800 for #2209, ship CI on GitHub with the desktop as its fallback (Cara, 2026-11-27: "github should actually be
  // the main CI? with my desktop as the fallback")
  // +23,000 for #2243's gap train, tools/land/quick.sh and its hooks (Cara, 2026-11-27, on its ship card: "Ship it, raise the limit")
  // +10,000 for #2244's full run behind a quick train, tools/land/behind.sh and its hooks (Cara, 2026-11-27, on its ship card: "Ship It")
  // +1,000 for #2350's starve check on runners that took a job but ran no step (Cara, 2026-11-28, on its ship card: "Ship it, raise the limit")
  // +1,000 for #2305's runner pool counts in the ship script's checks (Cara, 2026-11-29, on its ship card: "Ship it, raise the limit")
  // +1,000 for #2523's wait while the runner pool holds CI for room (Cara, 2026-11-30, on its ship card: "Ship it, raise the limit")
  // +2,000 for #2570's same red by test name, in tools/land/main-red.sh (Cara, 2026-12-01, on its ship card: "Ship it, raise the limit")
  // +1,100 for #2697's stand-ins for a repo's own merge drivers on Regenerate ships (Cara, 2026-12-15, on its ship card: "Ship it, raise the limit")
  // +600 for #2703's run of a repo's own merge drivers from its top in the early check (Cara, 2026-12-21, on its ship card: "Ship it, raise the limit")
  // +600 for #2796's stops during Regenerate commands and quick trains that start over (Cara, 2026-12-22, on its ship card: "Ship It")
  // +300 for #2816's wait through a Citadel restart, in tools/land/ci.sh (Cara, 2026-12-22, on its ship card: "Ship It")
  // +900 for #2896's refusal of a ship's own flaky test (asked on its ship card, whose "Ship It" is the go)
  // +400 for #3055's flake errors kept by the smoke check (asked on its ship card, whose "Ship It" is the go)
  // +100 for #3166's one quick check per ship (asked on its ship card, whose "Ship It" is the go)
  total: 270_000,
  longLines: 176,
};

export function shipSizes(dir = root): Record<string, { bytes: number; long: number }> {
  const out: Record<string, { bytes: number; long: number }> = {};
  const parts = existsSync(join(dir, 'tools', 'land')) ? readdirSync(join(dir, 'tools', 'land')).filter((f) => f.endsWith('.sh')) : [];
  for (const path of ['tools/land.sh', ...parts.sort().map((f) => `tools/land/${f}`)]) {
    const text = readFileSync(join(dir, path), 'utf8');
    out[path] = { bytes: Buffer.byteLength(text), long: text.split('\n').filter((l) => l.length > 160).length };
  }
  return out;
}

export function overShipLimits(sizes: Record<string, { bytes: number; long: number }>, limits = SHIP_LIMITS): string[] {
  const bad: string[] = [];
  let total = 0;
  let long = 0;
  for (const [path, { bytes, long: l }] of Object.entries(sizes)) {
    total += bytes;
    long += l;
    const cap = limits.files[path];
    if (cap === undefined) bad.push(`${path}: a part with no byte limit in SHIP_LIMITS`);
    else if (bytes > cap) bad.push(`${path}: ${bytes} bytes, limit ${cap}`);
  }
  if (total > limits.total) bad.push(`land.sh and its parts: ${total} bytes in all, limit ${limits.total}`);
  if (long > limits.longLines) bad.push(`land.sh and its parts: ${long} lines past 160 characters, limit ${limits.longLines}`);
  return bad;
}

// A copy of this file run in a scratch repo with no ship script (land.test's size refusal) has nothing to measure.
const shipHere = existsSync(join(root, 'tools/land.sh'));

test('the ship script and its parts are within their byte limits, in total, and in lines past 160 characters', () => {
  if (shipHere)
    assert.deepEqual(
      overShipLimits(shipSizes()),
      [],
      'over a limit: ask to raise it by what you add on the go card a ship-script change needs anyway (high risk by file), and quote the go beside it; move code into a part only when it reads better there, not trimming working code to fit (docs/retros/2026-11-30-12-16.md, fix 2)',
    );
});

test('the ship limits fail a file, a new part, the total and long lines past their limits, and pass at them', () => {
  const limits = { files: { a: 10, b: 10 } as Record<string, number>, total: 15, longLines: 2 };
  assert.deepEqual(overShipLimits({ a: { bytes: 10, long: 1 }, b: { bytes: 5, long: 1 } }, limits), []);
  assert.equal(overShipLimits({ a: { bytes: 11, long: 0 } }, limits).length, 1);
  assert.match(overShipLimits({ c: { bytes: 1, long: 0 } }, limits)[0]!, /no byte limit/);
  assert.match(overShipLimits({ a: { bytes: 10, long: 0 }, b: { bytes: 6, long: 0 } }, limits)[0]!, /in all/);
  assert.match(overShipLimits({ a: { bytes: 1, long: 3 } }, limits)[0]!, /past 160/);
});

test('the ship script and every part parse as bash', () => {
  for (const f of shipHere ? Object.keys(shipSizes()) : []) {
    const r = spawnSync('bash', ['-n', join(root, f)], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${f}: ${r.stderr}`);
  }
});

test(`an ALLOWED file may grow ${SLACK} lines past its listed size; an unlisted one not one line past the limit`, () => {
  assert.equal(SLACK, 50);
  assert.deepEqual(overBudget({ 'big.ts': 3000 + SLACK }, { 'big.ts': [3000, 'x'] }, 1500), []);
  assert.deepEqual(overBudget({ 'big.ts': 3001 + SLACK }, { 'big.ts': [3000, 'x'] }, 1500), [`big.ts: ${3001 + SLACK} lines, limit ${3000 + SLACK}, 1 over (its ALLOWED size 3000 + ${SLACK} slack)`]);
  assert.deepEqual(overBudget({ 'a.ts': 1501 }, {}, 1500), ['a.ts: 1501 lines, limit 1500, 1 over']);
});
