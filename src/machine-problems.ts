// Everything wrong with one person's own computers, as Needs you, Home and the Machines page show it (#3106; Cara, 2026-12-29,
// picked "It comes to Needs you, with the fix in it"): one entry per cause, each with what stopped, why, since when, and its one
// button or who it waits for. The words, the grouping and the start times live here only; public/machine-problems.js draws them.
//   - problemsOf is pure: every problem of one computer from its Machines row and the facts its notices read (machine-notices.ts).
//   - MachineProblems keeps each person's list in the setting `machine-problems:<uid>`: when each began (never made up: a failed
//     run's own end, or "seen since"), a short grace so a blip says nothing, and what was open while a computer reconnects after
//     a restart. The inbox reads it there too, so a sign-in told by a card is shown once.
//   - Not in the list: a pause its owner chose and somebody else's computer. Those show on their own row.
import type { Store } from './db.ts';
import type { MachineRelay } from './machines.ts';
import { problemsKey } from './login-notices.ts';
import { casesOf, dot, dropWords, NOTICE, type NoticeFacts, personTz, plainWhy, signInFix, type Spells, spellsKey } from './machine-notices.ts';
import { ROLE_NAMES, type Role } from './machine-roles.ts';
import { CHECK_BY, imagesChanged, imagesMissing, isSetupRole, reasonOf, type Run, turnsFailure, untested, waitsToTest } from './role-setup.ts';
import { adminCommand, capMax, onlySetup, raiseTo, schemeTroubles } from '../public/role-setup.js';

const MIN = 60_000;
export type Row = ReturnType<MachineRelay['view']>;
type AnyRow = Omit<Row, 'vms' | 'test_box'>;

/** What an entry's one button does. */
export interface ProblemAct {
  kind: 'signin' | 'github' | 'test' | 'setup' | 'raise' | 'lend' | 'msvc' | 'copies' | 'picks' | 'connect' | 'details' | 'role' | 'fix';
  label: string;
  role?: Role;
  /** raise: the new limit in GB. */
  to?: number;
  /** signin: how many sign-ins are left there. */
  rounds?: number;
}

/** One cause, in the words its owner reads. */
export interface Problem {
  /** `m:<machine>:<kind>[:<role>]`, or `github:<scheme>` for one refusal across computers. */
  id: string;
  kind: string;
  machine: number;
  name: string;
  /** The other computers with the same cause. */
  also: string[];
  work: Role;
  /** What stopped. */
  what: string;
  why: string;
  since: number;
  /** False: `since` is only when Citadel first saw it. */
  exact: boolean;
  /** When a refusal last happened, where only that is known. */
  last?: number;
  act: ProblemAct | null;
  /** Who or what it waits for: `you` (the text is the step to take, never where to go, #3150), by itself, or somebody else by name. */
  waits: { who: 'you' | 'self' | 'other'; text: string } | null;
  /** Its owner can fix it, so it counts. */
  counts: boolean;
  /** The raw words, behind Details. */
  details: string | null;
  /** A command its owner runs there, in Details. */
  command?: { tag: string; text: string; after: string };
  /** Its name on the computer's row. */
  short: string;
  /** Said once a press worked: "Signed in.", then `done`, or `still` and what else keeps that work off (each other one's `clears`). */
  fixed: string;
  done: string;
  still: string;
  clears: string | null;
  /** Its fix is running now. */
  busy: string | null;
}

/** A problem before its start and its count are settled. */
type Found = Omit<Problem, 'machine' | 'name' | 'also' | 'since' | 'exact' | 'counts' | 'done' | 'still' | 'busy' | 'details'> & {
  since?: number | null;
  exact?: boolean;
  details?: string | null;
  busy?: string | null;
  /** How long it must hold before it shows. */
  grace?: number;
  /** The program whose word it is: while that isn't connected, the problem is neither there nor gone. */
  via?: 'agent' | 'worker';
};

/** What the server knows beside the row. */
export interface PcFacts {
  row: AnyRow;
  notice: NoticeFacts;
  spells: Spells;
  /** The CI pool's word on it, where it lends CI. */
  ci: { off: string | null; disk?: { free: number | null; used_gb: number | null; cap_gb: number | null } | null } | null;
  /** When each expired Claude sign-in there failed, by account. */
  expired: Record<string, number>;
}
export interface Env {
  me: string;
  /** The reader's own time zone, for the clock times in an entry's details. */
  tz?: string;
  scheme(id: number): string;
  rust(id: number): boolean;
}

/** Starting values, for what often clears by itself (a reconnect, a drive near its line); anything else shows at once. */
export const GRACE = { off: 10 * MIN, ci: 10 * MIN, windows: 15 * MIN, disk: 10 * MIN, msvc: 10 * MIN, image: 5 * MIN } as const;
/** How long an open problem still shows while the program that would say is reconnecting, and keeps its start once gone. */
export const HOLD_MS = 10 * MIN;
export const REOPEN_MS = 30 * MIN;

/** The entries' order: what stops its owner's own minions first. */
const ORDER = ['new', 'away', 'signin', 'setup', 'test', 'stuck', 'untested', 'nosetup', 'full', 'twice', 'off', 'noscheme', 'github', 'copies', 'blocks', 'admin', 'pressed', 'daily', 'images', 'cigone', 'low', 'winout', 'missing', 'caches', 'cpp', 'restarts', 'idle', 'claude', 'image', 'cut', 'scheme'];

const WORK: Record<Role, { off: (pc: string) => string; again: (pc: string) => string; still: string }> = {
  turns: { off: (pc) => `No minion of yours starts on ${pc}`, again: (pc) => `Minions start on ${pc} again.`, still: 'Minions still wait there for' },
  ci: { off: (pc) => `No CI job starts on ${pc}`, again: (pc) => `CI jobs start on ${pc} again.`, still: 'CI jobs still wait there for' },
  builds: { off: (pc) => `No build starts on ${pc}`, again: (pc) => `Builds start on ${pc} again.`, still: 'Builds still wait there for' },
  screen: { off: (pc) => `Windows screen jobs don’t run on ${pc}`, again: (pc) => `Windows screen jobs run on ${pc} again.`, still: 'Windows screen jobs still wait there for' },
  gpu: { off: (pc) => `GPU jobs don’t run on ${pc}`, again: (pc) => `GPU jobs run on ${pc} again.`, still: 'GPU jobs still wait there for' },
  tools: { off: (pc) => `Schemes can’t use the tools on ${pc}`, again: (pc) => `Schemes can use the tools on ${pc} again.`, still: 'Its tools still wait for' },
};

/** GB free on its drive: the pool's measure (bytes), else its agent's. */
const freeGb = (m: AnyRow, ci: PcFacts['ci']) => (ci?.disk?.free != null ? ci.disk.free / 1e9 : (m.report?.disk_free_gb ?? null));
const accounts = (ns: number[]) => `account${ns.length === 1 ? '' : 's'} ${new Intl.ListFormat('en').format(ns.map(String))}`;

/** What stops its owner's minions there. */
function turnsProblems({ row: m, notice, spells, ci, expired }: PcFacts): Found[] {
  const role = m.roles.find((r) => r.role === 'turns');
  const w = m.worker;
  if (!role?.on || !w?.on) return [];
  const pc = m.name;
  const out: Found[] = [];
  const base = { work: 'turns' as const, waits: null, via: 'worker' as const };
  const off = WORK.turns.off(pc);
  const run = (role.setup?.run ?? null) as Run | null;
  const running = (!!w.test && !w.test.done) || (!!run && run.done === null);
  const failure = turnsFailure(run);
  if (!w.here) {
    if (failure && run?.done) out.push(failedSetup(m, 'turns', run, failure, notice));
    // Its Set up runs: whichever entry it was pressed on stays, saying so.
    else if (run && run.done === null) for (const id of ['setup:turns', 'nosetup']) out.push({ ...base, via: 'agent', id, kind: 'running', what: '', why: '', act: null, short: '', fixed: '', clears: null, busy: 'Setting up' });
    else if (!w.host)
      out.push({
        ...base,
        via: 'agent',
        id: 'nosetup',
        kind: 'nosetup',
        what: `Your minions can’t run on ${pc} yet`,
        why: onlySetup(m) ? 'It has to be set up first.' : 'One line has to run on that computer first.',
        act: { kind: 'role', label: onlySetup(m) ? 'Set it up' : 'Show the line', role: 'turns' },
        short: 'Needs set-up',
        fixed: 'It is set up.',
        clears: 'its set-up',
      });
    else if (w.host && m.online)
      out.push({
        ...base,
        via: 'agent',
        id: 'off',
        kind: 'off',
        grace: GRACE.off,
        since: w.seen,
        what: `No new minion starts on ${pc}`,
        why: w.wsl ? 'Its worker stopped. It starts by itself, within 5 minutes, while somebody is signed in to Windows there.' : 'Its worker stopped. “sudo citadel-worker status” in a terminal there says why.',
        act: null,
        waits: { who: 'you', text: w.wsl ? 'Sign in to Windows there' : 'Run that command there' },
        short: 'Minions off',
        fixed: 'Its worker is back.',
        clears: 'its worker',
      });
    return out;
  }
  const dead = (w.accounts ?? []).filter((a) => a.there === 'expired').map((a) => a.n);
  const works = (w.accounts ?? []).filter((a) => a.there === 'in').map((a) => a.n);
  const none = w.signed_in === false || (!!w.accounts?.length && !works.length);
  const sign = { ...base, id: 'signin', kind: 'signin', short: 'Sign-in expired', fixed: 'Signed in.' };
  if (dead.length) {
    const at = dead.flatMap((n) => expired[n] ?? []);
    const start = { since: at.length ? Math.min(...at) : null };
    const act: ProblemAct = { kind: 'signin', label: 'Sign in', rounds: dead.length };
    if (none)
      out.push({
        ...sign,
        ...start,
        act,
        what: `Your minions can’t sign in to Claude on ${pc}`,
        why: dead.length > 1 ? `${dead.length === 2 ? 'Two' : dead.length} Claude sign-ins there expired, and a minion that needs one can’t start.` : 'Your Claude sign-in there expired, and no minion starts without one.',
        clears: dead.length > 1 ? 'the sign-ins' : 'the sign-in',
      });
    else out.push({ ...sign, ...start, act, what: `Your Claude ${accounts(dead)} can’t be used on ${pc}`, why: `${dead.length > 1 ? 'Those sign-ins' : 'That sign-in'} there expired. Your minions there use ${accounts(works)} until you sign in again.`, clears: null });
  } else if (none) out.push({ ...sign, act: { kind: 'signin', label: 'Sign in', rounds: 1 }, what: off, why: 'You haven’t signed in to Claude there yet.', short: 'Never signed in to Claude', clears: 'the sign-in' });
  else if (w.signed_in === null && w.signin_why)
    out.push({
      ...base,
      id: 'image',
      kind: 'image',
      grace: GRACE.image,
      what: `No new minion starts on ${pc}`,
      why: 'It can’t read its Claude sign-ins. Citadel tries again by itself within 10 minutes.',
      details: w.signin_why,
      act: null,
      waits: { who: 'self', text: 'Citadel retries it' },
      short: 'Can’t read its sign-ins',
      fixed: 'It reads them again.',
      clears: 'its sign-ins to be read',
    });
  if (w.twice) {
    const steps = 'This computer’s Citadel agent has a worker block in its own config too, and it is refused.\n1. On that computer, open machine-agent.json.\n2. Take out its "worker" block and save.\n3. Restart the agent, or the computer.\nYour minions there run in citadel-worker.';
    out.push({ ...base, id: 'twice', kind: 'twice', what: `No new minion starts on ${pc}`, why: 'Two workers run there. The steps to remove one open here.', details: steps, act: { kind: 'details', label: 'Show the steps' }, short: 'Two workers', fixed: 'One worker runs there now.', clears: 'the second worker to go' });
  }
  if (w.image?.state === 'failed')
    out.push({
      ...base,
      id: 'image',
      kind: 'image',
      what: `No new minion starts on ${pc}`,
      why: 'Making its image for minions failed. Citadel tries again by itself within 10 minutes.',
      details: w.image.text,
      act: null,
      waits: { who: 'self', text: 'Citadel retries it' },
      short: 'Minion image failed',
      fixed: 'Its image is made.',
      clears: 'its image',
    });
  if (w.claude_wanted) {
    const own = w.image?.state === 'own';
    out.push({
      ...base,
      id: 'claude',
      kind: 'claude',
      grace: GRACE.image,
      what: `No new minion starts on ${pc}`,
      why: own ? `Its Claude is ${w.claude}, and Citadel runs ${w.claude_wanted}. You built its image yourself, so update it there.` : `Its Claude is ${w.claude}, and Citadel runs ${w.claude_wanted}. It updates itself.`,
      act: null,
      waits: own ? { who: 'you', text: 'Update its image there' } : { who: 'self', text: 'Updates itself' },
      short: 'Wrong Claude version',
      fixed: 'Its Claude is up to date.',
      clears: 'its Claude update',
    });
  }
  if (w.full) {
    const cap = w.held?.disk_gb ?? role.caps.disk_gb ?? w.caps?.disk_gb ?? 0;
    // Its owner raised it on the page already: the worker takes that within a minute.
    if (!(role.caps.disk_gb && role.caps.disk_gb > cap)) {
      const to = raiseTo(cap, w.disk_gb, capMax(m, 'turns', 'disk_gb', cap, { free: freeGb(m, ci), used: w.disk_gb }));
      out.push({
        ...base,
        id: 'full',
        kind: 'full',
        since: spells.worker?.since,
        exact: false,
        what: `No new minion starts on ${pc}`,
        why: `Your minions filled the ${cap} GB you gave them.${to ? '' : ' The drive has no room for more.'}`,
        act: to ? { kind: 'raise', label: `Raise to ${to} GB`, role: 'turns', to } : { kind: 'role', label: 'See what fills it', role: 'turns' },
        short: 'Minions’ disk full',
        fixed: to ? `Raised to ${to} GB.` : 'It has room.',
        clears: 'disk space',
      });
    }
  }
  const testFailed = !!w.test?.done && !w.test.ok;
  // A test that failed since has its own entry, with why.
  const stuck = w.stuck && !(testFailed && w.test!.done! >= w.stuck.at) ? w.stuck : null;
  if (stuck)
    out.push({
      ...base,
      id: 'selftest',
      kind: 'stuck',
      since: stuck.at,
      what: `No new minion starts on ${pc}`,
      why: `It took a minion’s turn and got stuck ${stuck.on}, so the turn went elsewhere. ${stuck.tests ? 'Citadel retests it automatically, and minions start there again once it passes.' : 'Citadel tries it again by itself, within an hour.'}`,
      ...(stuck.tests ? { act: { kind: 'test', label: 'Test it now' }, fixed: 'Passed.', clears: 'the self-test' } : { act: null, waits: { who: 'self', text: 'Citadel retries it' }, fixed: 'Citadel tries it again.', clears: 'its next try' }),
      short: 'Didn’t start a turn',
      ...(running ? { busy: waitsToTest(run) ? 'Waiting to test' : 'Testing, about a minute' } : {}),
    });
  else if (running && (failure || testFailed || !w.passed)) {
    // The entry it had before the press shows on, saying so (MachineProblems keeps it).
    out.push({ ...base, id: 'selftest', kind: 'running', what: '', why: '', act: null, short: '', fixed: '', clears: null, busy: waitsToTest(run) ? 'Waiting to test' : 'Testing, about a minute' });
  } else if (failure && run) {
    const since = run.failed_before ? spells.turns?.since : run.done;
    const said = reasonOf(run, failure);
    const p = plainWhy(said.why, said.step);
    const elsewhere = 'It gets none until a one-minute self-test passes; Citadel retries that each hour while it’s idle.';
    out.push({
      ...base,
      id: 'selftest',
      kind: 'setup',
      since,
      exact: !run.failed_before,
      what: off,
      why: `${run.kind === 'setup' || run.failed_before ? 'Set-up' : 'Its self-test'} failed: ${p.why} ${elsewhere}`,
      details: p.details,
      command: p.command,
      act: { kind: 'test', label: 'Run the self-test' },
      short: run.kind === 'setup' || run.failed_before ? 'Set-up failed' : 'Self-test failed',
      fixed: 'Passed.',
      clears: 'the self-test',
    });
  } else if (testFailed) {
    const line = w.test!.lines.find((l) => l.state === 'fail');
    const p = plainWhy(w.test!.why ?? line?.text ?? null, line?.name);
    out.push({ ...base, id: 'selftest', kind: 'test', since: w.test!.done, what: off, why: `Its self-test failed: ${p.why}`, details: p.details, act: { kind: 'test', label: 'Test again' }, short: 'Self-test failed', fixed: 'Passed.', clears: 'the self-test' });
  } else if (!w.passed && !none && w.image && w.image.state !== 'failed' && w.image.state !== 'building' && w.signed_in !== null)
    out.push({ ...base, id: 'selftest', kind: 'untested', what: `Your minions can’t run on ${pc} yet`, why: 'They start once a self-test passes. About a minute.', act: { kind: 'test', label: 'Run the self-test' }, short: 'Needs a test', fixed: 'Passed.', clears: 'the self-test' });
  if (!role.projects.length) out.push({ ...base, via: undefined, id: 'noscheme', kind: 'noscheme', what: off, why: 'None of your schemes may use it.', act: { kind: 'lend', label: 'Allow all my schemes' }, short: 'Allowed for no scheme', fixed: 'Allowed.', clears: 'a scheme to be allowed' });
  if (w.github === false)
    out.push({ ...base, id: 'github', kind: 'github', what: `Your minions can’t push from ${pc}`, why: 'They run, but can’t open pull requests: nobody is signed in to GitHub there.', act: { kind: 'github', label: 'Sign in to GitHub' }, short: 'Signed out of GitHub', fixed: 'Signed in to GitHub.', clears: null });
  return out;
}

/** A Set up or Test that failed, for any part but Minion turns with its worker there. */
function failedSetup(m: AnyRow, role: Role, run: Run, failure: string | null, notice: NoticeFacts): Found {
  const name = ROLE_NAMES[role];
  const pc = m.name;
  const waiting = m.blocks.includes(role) ? ' Work is waiting for it.' : '';
  const clears = `its ${name} set-up`;
  const base = { work: role, what: WORK[role].off(pc), waits: null, via: 'agent' as const, since: run.done, fixed: `${name} is set up.`, clears };
  if (imagesChanged(run) || imagesMissing(run)) return { ...base, id: `setup:${role}`, kind: 'images', since: null, why: `Citadel’s build images changed, and it lacks the new ones.${waiting}`, act: { kind: 'setup', label: 'Set up', role }, short: 'New build images needed' };
  if (run.admin) {
    const c = adminCommand(run.admin);
    return {
      ...base,
      id: `setup:${role}`,
      kind: 'admin',
      why: `${c?.command ? 'One administrator command finishes its set-up' : 'Its set-up needs an administrator there'}${run.admin.needs.includes('wsl') ? ', and a restart' : ''}.${waiting}`,
      details: c?.command ? `Installs ${c.what}.` : (c?.after ?? run.why),
      command: c?.command ? { tag: c.tag ?? 'bash', text: c.command, after: c.after } : undefined,
      act: { kind: 'details', label: c?.command ? 'Show the command' : 'Show the steps' },
      short: 'Set-up needs an administrator',
    };
  }
  const said = reasonOf(run, failure ?? run.why);
  const p = plainWhy(said.why, said.step);
  const daily = run.by === CHECK_BY;
  const lead = daily ? `Its daily check failed: ${p.why} Citadel retries it hourly.` : run.kind === 'test' ? `Its last test failed: ${p.why}` : `The set-up you pressed failed: ${p.why}`;
  const first = notice.failed.length || !daily ? run.done : null;
  return { ...base, id: `setup:${role}`, kind: daily ? 'daily' : 'pressed', since: first, why: `${lead}${waiting}`, details: p.details, command: p.command, act: { kind: 'setup', label: 'Set up again', role }, short: daily ? `${name}: daily check failed` : `${name}: set-up failed` };
}

/** What stops the work it does for its owner's schemes. */
function sharedProblems({ row: m, notice, ci }: PcFacts, env: Env): Found[] {
  const pc = m.name;
  const out: Found[] = [];
  const on = m.roles.filter((r) => r.on);
  const has = (role: Role) => on.some((r) => r.role === role);
  const ticks = m.lend;
  const lendsNothing = !!ticks && !ticks.server && !ticks.workspaces?.length;
  for (const r of on) {
    if (r.role === 'turns' || !isSetupRole(r.role) || (r.role === 'tools' && lendsNothing)) continue;
    const run = (r.setup?.run ?? null) as Run | null;
    const id = `setup:${r.role}`;
    const base = { id, work: r.role, waits: null, via: 'agent' as const };
    if (run && run.done === null) out.push({ ...base, kind: 'running', what: '', why: '', act: null, short: '', fixed: '', clears: null, busy: run.kind === 'test' ? 'Testing' : 'Setting up' });
    else if (run?.interrupted && run.kind === 'setup')
      out.push({
        ...base,
        kind: 'cut',
        since: run.done,
        what: r.role === 'builds' ? `Builds wait on ${pc}` : `${ROLE_NAMES[r.role]} waits on ${pc}`,
        why: 'Citadel restarted mid-way. Nothing failed, and it tests again by itself.',
        act: null,
        waits: { who: 'self', text: 'Citadel retries it' },
        short: 'Set-up cut short by a restart',
        fixed: 'It is set up.',
        clears: `its ${ROLE_NAMES[r.role]} test`,
      });
    else if (untested(run)) out.push({ ...base, kind: 'cut', what: `Schemes can’t use the tools on ${pc} yet`, why: 'They start once a test passes. Citadel runs it at the next idle moment.', act: null, waits: { who: 'self', text: 'Citadel tests it' }, short: 'Needs a test', fixed: 'Passed.', clears: 'its test' });
    else if (run?.done && !run.ok && !run.interrupted) out.push(failedSetup(m, r.role, run, null, notice));
    else if (!run && m.blocks.includes(r.role))
      out.push({
        ...base,
        kind: 'blocks',
        what: r.role === 'gpu' ? `A GPU job waits for ${pc}` : `A build waits for ${pc}`,
        why: `${ROLE_NAMES[r.role]} isn’t set up there.`,
        act: { kind: 'setup', label: 'Set it up', role: r.role },
        short: 'A job waits on it',
        fixed: 'It is set up.',
        clears: `its ${ROLE_NAMES[r.role]} set-up`,
      });
  }
  const ciRole = on.find((r) => r.role === 'ci');
  const ciWork = { work: 'ci' as const, waits: null, via: 'agent' as const };
  if (!notice.settling && ciRole && m.online && !m.runners && !m.runner_agents.length && ciRole.setup?.runner_agent)
    out.push({ ...ciWork, id: 'cigone', kind: 'cigone', grace: GRACE.ci, what: WORK.ci.off(pc), why: 'The computer is connected, its CI runner isn’t.', act: { kind: 'role', label: 'Show how to start it', role: 'ci' }, short: 'CI runner stopped', fixed: 'Its CI runner is back.', clears: 'its CI runner' });
  if (notice.diskLow && ciRole)
    out.push({
      ...ciWork,
      id: 'low',
      kind: 'low',
      grace: GRACE.disk,
      what: `No new CI job starts on ${pc}`,
      why: `The drive is nearly full: it ${notice.diskLow}. It clears by itself once you free some space.`,
      act: null,
      waits: { who: 'you', text: 'Free some space there' },
      short: 'Low on disk',
      fixed: 'It has room.',
      clears: 'disk space',
    });
  const disk = ciRole ? ci?.disk : null;
  if (disk?.used_gb != null && disk.cap_gb != null && disk.used_gb > disk.cap_gb) {
    const to = raiseTo(disk.cap_gb, disk.used_gb, capMax(m, 'ci', 'disk_gb', disk.cap_gb, { free: freeGb(m, ci), used: disk.used_gb }));
    out.push({
      ...ciWork,
      work: 'builds',
      id: 'caches',
      kind: 'caches',
      grace: GRACE.disk,
      what: `Some builds on ${pc} run slower`,
      why: `Saved build files take ${Math.round(disk.used_gb)} GB, over their ${disk.cap_gb}. The oldest go to make room, so those builds start from scratch.`,
      act: to ? { kind: 'raise', label: `Raise to ${to} GB`, role: 'ci', to } : { kind: 'details', label: 'See what fills it' },
      details: to ? null : `${Math.round(disk.used_gb)} GB of saved build files, over a limit of ${disk.cap_gb} GB.${disk.free != null ? ` The drive has ${Math.round(disk.free / 1e9)} GB free` : ' The drive is nearly full'}, so there is no room to raise it. Free some space there and a button to raise it shows here.`,
      short: 'Saved build files over their limit',
      fixed: to ? `Raised to ${to} GB.` : 'It has room.',
      clears: null,
    });
  }
  if (!notice.settling && m.online && (notice.desktopOut || (notice.signedOut && has('screen'))))
    out.push({
      ...ciWork,
      work: 'screen',
      id: 'winout',
      kind: 'winout',
      grace: GRACE.windows,
      what: `Windows screen jobs wait on ${pc}`,
      why: `Nobody is signed in to Windows there. ${signInFix(pc, notice.box ?? null)}`,
      act: null,
      waits: { who: 'you', text: 'Sign in to Windows there' },
      short: 'Signed out of Windows',
      fixed: 'Somebody is signed in there.',
      clears: 'someone to sign in to Windows',
    });
  const win = m.runner_agents.find((a) => a.os === 'windows') as { msvc?: boolean; tools_install?: { state?: string; tools: string[] } | null } | undefined;
  if (win?.msvc === false && ciRole?.projects.some((p) => env.rust(p))) {
    const going = win.tools_install?.tools.includes('msvc') && win.tools_install.state === 'running';
    out.push({
      ...ciWork,
      work: 'builds',
      id: 'cpp',
      kind: 'cpp',
      grace: GRACE.msvc,
      what: `Rust builds for Windows skip ${pc}`,
      why: 'It has no C++ Build Tools. Other builds run.',
      act: { kind: 'msvc', label: 'Install them' },
      short: 'No C++ Build Tools',
      fixed: 'Installed.',
      clears: null,
      busy: going ? 'Installing' : null,
    });
  }
  // The server's own findings about tools and folders count only while they are lent to someone.
  if (m.status === 'fix' && m.fix && on.find((r) => r.role === 'tools')?.projects.length && !lendsNothing) {
    const gone = m.fix === 'tick';
    out.push({
      ...ciWork,
      work: 'tools',
      id: 'missing',
      kind: 'missing',
      grace: MIN,
      what: `Schemes can’t use a tool on ${pc}`,
      why: gone && /not on that computer/.test(m.reason) ? `You ticked it here, and it’s no longer on that computer: ${m.reason.split(': ').at(-1)}.` : dot(plainWhy(m.reason).why),
      details: plainWhy(m.reason).details,
      act: gone ? { kind: 'role', label: 'See which', role: 'tools' } : { kind: 'fix', label: 'Fix' },
      short: gone ? 'A ticked tool is gone' : 'Its tools need a look',
      fixed: 'Its tools work.',
      clears: null,
    });
  }
  return out;
}

/** Every problem of one computer, but GitHub's refusals (refusals). Pure. */
export function problemsOf(f: PcFacts, env: Env): Found[] {
  const m = f.row;
  const pc = m.name;
  if (m.removing) return [];
  const here = m.online || !!m.worker?.here;
  const seen = f.notice.lastSeenAt;
  const roles = m.roles.filter((r) => r.on);
  const whole = { work: (roles[0]?.role ?? 'turns') as Role, waits: null };
  if (!here && !seen) return m.paused?.length ? [] : [{ ...whole, work: 'turns', id: 'new', kind: 'new', since: m.created_at, what: `Nothing runs on ${pc} yet`, why: 'It has never connected.', act: { kind: 'connect', label: 'Show its line' }, short: 'Not connected yet', fixed: 'It is connected.', clears: null }];
  // Gone for good reason (its pause, its lending hours) or for under 2 hours, casesOf says nothing, and neither does this.
  if (casesOf(f.notice, 'UTC').some((c) => c.kind === 'away')) {
    const names = [...roles].sort((a, b) => Number(a.role === 'tools') - Number(b.role === 'tools')).map((r) => (r.role === 'turns' ? 'your minions' : r.role === 'ci' ? 'CI' : r.role === 'builds' ? 'builds' : r.role === 'gpu' ? 'GPU jobs' : r.role === 'screen' ? 'Windows screen jobs' : 'its tools'));
    const list = new Intl.ListFormat('en').format(names);
    return [
      {
        ...whole,
        id: 'away',
        kind: 'away',
        since: seen,
        what: `${pc} is offline`,
        why: `It is off or has no network. ${list[0]!.toUpperCase()}${list.slice(1)} can’t run there until it’s back. It comes back by itself once it’s on and online.`,
        act: null,
        waits: { who: 'self', text: 'Waiting for it' },
        short: 'Away',
        fixed: 'It is back.',
        clears: null,
      },
    ];
  }
  const out = [...turnsProblems(f), ...sharedProblems(f, env)];
  if (m.copies && !m.copies.picked)
    out.push({
      work: 'tools',
      waits: null,
      via: 'agent',
      id: 'copies',
      kind: 'copies',
      what: `One of two copies on ${pc} is kept off`,
      why: 'Both connect as the same computer. Pick the one that stays.',
      act: { kind: 'copies', label: 'Pick one' },
      short: 'Two copies of its agent',
      fixed: 'Picked.',
      clears: null,
    });
  const restarts = casesOf(f.notice, 'UTC').some((c) => c.kind === 'restarts');
  if (restarts)
    out.push({
      ...whole,
      via: 'agent',
      id: 'restarts',
      kind: 'restarts',
      ...dropWords(f.notice, env.tz ?? NOTICE.defaultTz),
      act: { kind: 'details', label: 'See each time' },
      short: 'Keeps reconnecting',
      fixed: 'It holds its connection.',
      clears: null,
    });
  const turns = m.roles.find((r) => r.role === 'turns');
  if (m.online && !m.paused?.length && !turns?.on && !m.worker?.host && !m.roles.some((r) => r.projects.length) && !roles.some((r) => r.setup?.run))
    out.push({ ...whole, work: 'turns', via: 'agent', id: 'idle', kind: 'idle', since: null, what: `${pc} isn’t doing anything yet`, why: 'It is connected. Choose what it does.', act: { kind: 'picks', label: 'Set it up' }, short: 'Connected, nothing to do', fixed: 'It has work to do.', clears: null });
  return out;
}

/** GitHub's refusals over all of a person's computers: one entry a scheme, waiting on the person whose login it refused. Pure. */
export function refusals(all: PcFacts[], env: Env): Omit<Problem, 'since' | 'exact'>[] {
  const by = new Map<number, { row: AnyRow; last: number; why: string; who: string | null; raw: string }[]>();
  for (const { row: m } of all) {
    const ci = m.roles.find((r) => r.role === 'ci');
    if (!ci?.on || m.removing) continue;
    const run = (ci.setup?.run ?? null) as Run | null;
    for (const t of schemeTroubles(ci)) {
      const list = by.get(t.scheme) ?? [];
      by.set(t.scheme, list);
      list.push({ row: m, last: run?.done ?? 0, why: t.why, who: t.who, raw: t.raw });
    }
  }
  return [...by].map(([scheme, list]) => {
    const name = env.scheme(scheme);
    const own = `${name}${/s$/i.test(name) ? '’' : '’s'}`;
    const [first, ...rest] = list;
    const who = first!.who;
    const mine = who !== null && who === env.me;
    const next = who ? `${mine ? 'You need' : `${who} needs`} to own that repo, or be an admin of it in a GitHub organization. Citadel checks again each hour.` : 'Citadel checks again each hour.';
    return {
      id: `github:${scheme}`,
      kind: 'scheme',
      machine: first!.row.id,
      name: first!.row.name,
      also: rest.map((x) => x.row.name),
      work: 'ci' as const,
      what: `${own} CI can’t run on ${list.length > 1 ? `your ${list.length} computers` : first!.row.name}`,
      why: `${who ? `GitHub refused ${mine ? 'your' : `${who}’s`} login on its repo.` : dot(first!.why)} CI for every other scheme runs as usual.${mine ? ` ${next}` : ''}`,
      last: Math.max(...list.map((x) => x.last)),
      act: null,
      waits: mine ? { who: 'you', text: 'Fix it on GitHub' } : who ? { who: 'other', text: `Waits for ${who}` } : { who: 'other', text: 'Waits for that repo’s owner' },
      counts: mine,
      details: mine ? first!.raw : [next, first!.raw].filter(Boolean).join('\n\n'),
      short: 'GitHub refuses one scheme',
      fixed: 'GitHub takes it now.',
      done: `${own} CI runs again.`,
      still: WORK.ci.still,
      clears: null,
      busy: null,
    };
  });
}

/** One entry as kept: when it began, whether it shows yet, and since when nothing could say. */
interface Kept {
  first: number;
  since: number;
  exact: boolean;
  gone?: number;
  unknown?: number;
  /** Nothing can say, and it left the list: what else tells of it (a sign-in's card) shows again. */
  quiet?: boolean;
  shown: boolean;
  problem: Omit<Problem, 'since' | 'exact'>;
  via?: 'agent' | 'worker';
}
export type KeptProblems = Record<string, Kept>;

export interface ProblemDeps {
  store: Store;
  views(): Row[];
  facts(id: number, now: number, was: Spells): NoticeFacts | null;
  ci(): Map<number, NonNullable<PcFacts['ci']>>;
  rust(schemeId: number): boolean;
  now(): number;
}

/** One look at a person's computers over what was kept. Pure. */
export function settle(was: KeptProblems, all: PcFacts[], env: Env, now: number): { kept: KeptProblems; list: Problem[] } {
  const kept: KeptProblems = {};
  const list: Problem[] = [];
  /** Gone for good, their start with them: a test box shut down on purpose, or starting, waits afresh for its runner and its sign-in. */
  const dropped = new Set<string>();
  const show = (k: Kept, busy: string | null = k.problem.busy) => k.shown && list.push({ ...k.problem, busy, since: k.since, exact: k.exact });
  /** Open one: its first start holds for as long as it is open, or back within REOPEN_MS. */
  const open = (id: string, problem: Kept['problem'], at: number | null | undefined, exact: boolean, grace: number, via?: Kept['via']) => {
    const old = was[id];
    const first = old?.first ?? now;
    const known = at ?? null;
    // An earlier start wins: an hourly retest ends a failed run again, and the trouble began with the first.
    const keep = old && (known === null || old.since <= known);
    const k: Kept = { first, since: keep ? old.since : (known ?? first), exact: keep ? old.exact : known !== null && exact, shown: !!old?.shown || now - Math.min(first, known ?? first) >= grace, problem, ...(via && { via }) };
    kept[id] = k;
    show(k);
  };
  for (const f of all) {
    const m = f.row;
    const pre = `m:${m.id}:`;
    const found = problemsOf(f, env);
    const over = found.some((p) => p.kind === 'away' || p.kind === 'off');
    for (const { since, exact = true, grace = 0, via, details = null, busy = null, ...p } of found) {
      const id = pre + p.id;
      if (p.kind === 'running') {
        // Its fix runs: the entry it is for stays, saying so. One with nothing wrong before stays out.
        if (was[id] && was[id]!.gone === undefined) (kept[id] = was[id]!), show(was[id]!, busy);
        continue;
      }
      open(id, { ...p, id, machine: m.id, name: m.name, also: [], counts: !!p.act || p.waits?.who === 'you', done: p.clears === null ? '' : WORK[p.work].again(m.name), still: WORK[p.work].still, details, busy }, since, exact, grace, via);
    }
    for (const [id, k] of Object.entries(was)) {
      if (!id.startsWith(pre) || kept[id] || k.gone !== undefined || !k.via) continue;
      const worker = m.worker;
      const mute = k.via === 'worker' ? !!worker?.on && (!worker.here || worker.image === null || worker.signed_in === null) : !m.online;
      if (f.notice.settling && (k.problem.kind === 'cigone' || k.problem.kind === 'winout')) dropped.add(id);
      if (!mute || m.removing || dropped.has(id)) continue;
      // Nothing can say yet, as after a restart: it shows on for a while, then only its start is kept.
      const unknown = k.unknown ?? now;
      const quiet = over || now - unknown >= HOLD_MS;
      kept[id] = { ...k, unknown, quiet };
      if (!quiet) show(k);
    }
  }
  for (const { ...p } of refusals(all, env)) open(p.id, p, null, false, 0);
  const mine = new Set(all.map((f) => String(f.row.id)));
  for (const [id, k] of Object.entries(was)) {
    // A removed computer's go with it: ids are reused.
    if (kept[id] || dropped.has(id) || (id.startsWith('m:') && !mine.has(id.split(':')[1]!))) continue;
    const gone = k.gone ?? now;
    if (now - gone < REOPEN_MS) kept[id] = { ...k, gone };
  }
  const rank = (p: Problem) => (p.counts ? 0 : 1000) + ORDER.indexOf(p.kind);
  return { kept, list: list.sort((a, b) => rank(a) - rank(b) || a.since - b.since) };
}

export class MachineProblems {
  private d: ProblemDeps;
  /** Each person's list as last read, so a grace that ran out reaches their pages. */
  private last = new Map<number, string>();
  constructor(d: ProblemDeps) {
    this.d = d;
  }

  /** The person's list now, top first; `views` when the caller has them. */
  of(uid: number | undefined, views?: Row[]): Problem[] {
    const user = uid === undefined ? undefined : this.d.store.getUser(uid);
    if (!user) return [];
    const { store } = this.d;
    const now = this.d.now();
    const rows = (views ?? this.d.views()).flatMap((m): AnyRow[] => [m, ...m.vms]).filter((m) => m.owner_id === user.id);
    const was = store.getSetting<KeptProblems>(problemsKey(user.id)) ?? {};
    const ci = this.d.ci();
    const dead = store.getSetting<Record<string, Record<string, number>>>('worker-expired') ?? {};
    const all = rows.flatMap((row): PcFacts[] => {
      const spells = store.getSetting<Spells>(spellsKey(row.id)) ?? {};
      const notice = this.d.facts(row.id, now, spells);
      return notice ? [{ row, notice, spells, ci: ci.get(row.id) ?? null, expired: dead[row.id] ?? {} }] : [];
    });
    const { kept, list } = settle(was, all, { me: user.name, tz: personTz(store, user.name), scheme: (id) => store.getProject(id)?.name ?? 'A scheme', rust: this.d.rust }, now);
    if (JSON.stringify(kept) !== JSON.stringify(was)) {
      if (Object.keys(kept).length) store.setSetting(problemsKey(user.id), kept);
      else store.deleteSetting(problemsKey(user.id));
    }
    this.last.set(user.id, JSON.stringify(list));
    return list;
  }

  /** Look at every owner's computers, page open or not, so a start is when it began; whether any list changed since it was last read. */
  moved(): boolean {
    const views = this.d.views();
    const owners = new Set(views.flatMap((m): AnyRow[] => [m, ...m.vms]).flatMap((m) => m.owner_id ?? []));
    return (
      [...owners].filter((uid) => {
        const was = this.last.get(uid) ?? '[]';
        return JSON.stringify(this.of(uid, views)) !== was;
      }).length > 0
    );
  }
}
