// What tells a machine's owner that their PC needs them (friends' PCs F2, specs/friends-pcs.md section 1, gaps 3 and 4;
// Cara, 2026-11-29, picked "Machines fix themselves": "a friend's PC nobody watches recovers on its own and tells its owner
// when it can't"). A friend never opens the Machines page, so its dot never reaches them: this does, by push to the
// owner's own devices, never through a scheme, its CI alerts or a Taskmaster.
//   - Its cases, each from facts the server already has: away while a role was on, at the sign-in screen with the
//     Windows screen on (F1), free disk under the pool's floor (F3), its worker stopped at its disk cap (#2924), a role's daily check failed or a Set up its owner pressed did, a ship's new build
//     images that stopped its Builds until its owner presses Set up (#2794), its agent connecting again and again, and a
//     second copy on its token (F1).
//   - One notice per spell: a case opens a spell, the spell sends once (after its grace, so a blip says nothing), and it
//     clears when the case is fixed. A case back within NOTICE.reopenMs of its clear is the same spell and sends nothing.
//   - Held from 22:00 to 08:00 in the owner's time zone (their browser's, saved when it subscribes to push): the push
//     waits for 08:00, and a case fixed before then sends nothing. What Needs you and Home show is src/machine-problems.ts's, at any hour.
//   - The daily check: each switched-on role's own Test (src/role-setup.ts) runs once a day at an idle moment (nothing of
//     Citadel's running there, its owner not busy and no manner of theirs holding it), and its card shows "Tested by the
//     daily check" with when and how it went. A failed Minion turns Set up whose worker came up since is tested too: its
//     pass is what gives the PC turns again (#3087).
// Every number here is a starting value (the brief's "2 h and 5-in-30-min are starting values in one place"): tune them here.
import type { Drops } from './agent-links.ts';
import { personTzKey } from './db-keys.ts';
import type { Machine, Store } from './db.ts';
import type { MachineProblems } from './machine-problems.ts';
import { ROLE_NAMES, type Role, type RoleRow } from './machine-roles.ts';
import { ZONE } from './pacific.ts';
import type { PushMessage } from './push.ts';
import { CHECK_BY, imagesChanged, imagesMissing, isSetupRole, reasonOf, type Run, type SetupRole, storedRun, turnsFailure, untested } from './role-setup.ts';
import { SETUP_ROLES } from '../public/role-setup.js';
import { boxKey, type BoxSetting, boxStatus } from './test-box.ts';
import type { WorkerJoin } from './worker-join.ts';

/** box-host.ps1's words when the box refuses the PC's saved password (#2581). */
const BAD_PASSWORD = /saved password for the box doesn't work/;

const MIN = 60_000;
const HOUR = 60 * MIN;

export const NOTICE = {
  /** Offline this long, counted from this server's start at the earliest, while a role is on. */
  awayMs: 2 * HOUR,
  /** Its agent connecting again this many times in restartWindowMs. */
  reconnects: 5,
  reconnectWindowMs: 30 * MIN,
  /**
   * How long a case holds before it sends: a sign-in a minute after a restart, or a copy kept off once, says nothing. A
   * failed check waits out its retry (checkRetryMs, and its run), so only one that fails twice says so. A worker at its
   * disk cap clears what it can first (public/worker-agent.mjs tidy, a look every 5 minutes).
   */
  graceMs: { away: 0, signin: 15 * MIN, disk: 10 * MIN, worker: 30 * MIN, check: 90 * MIN, images: 0, turns: 90 * MIN, restarts: 0, copies: 10 * MIN } as Record<Exclude<NoticeKind, SetupKind>, number>,
  /** How long a test box let go by its PC has to start, sign in and connect before anything of that counts as wrong. */
  bootMs: 10 * MIN,
  /** A case back this soon after its clear is the same spell. */
  reopenMs: 30 * MIN,
  /** Pushes wait from `from` to `to` o'clock in the owner's time zone. */
  quiet: { from: 22, to: 8 },
  /** The owner's time zone before their browser has said one: Citadel's Pacific (Josh, 2026-11-12). */
  defaultTz: ZONE,
  /**
   * How often each role's daily check runs, and how soon a failed one, one that couldn't start, or a CI one with a scheme refused, is tried again: a
   * failed run keeps the role's work off (machine-roles.ts setupFailed), so a blip mustn't hold it for a day.
   */
  checkEveryMs: 24 * HOUR,
  checkRetryMs: HOUR,
} as const;

export type NoticeKind = 'away' | 'signin' | 'disk' | 'worker' | 'check' | 'images' | 'turns' | 'restarts' | 'copies' | SetupKind;
/** A Set up its owner pressed that failed, a kind for each part: one push each (Minion turns' is `turns`). */
type SetupKind = `setup:${Exclude<SetupRole, 'turns'>}`;
const SETUP_KINDS = SETUP_ROLES.filter((r) => r !== 'turns').map((r) => `setup:${r}` as SetupKind);
export const NOTICE_KINDS: readonly NoticeKind[] = ['away', 'signin', 'disk', 'worker', 'check', 'images', 'turns', 'restarts', 'copies', ...SETUP_KINDS];
/** One case open now, in the words the owner reads. */
export interface Case {
  kind: NoticeKind;
  title: string;
  body: string;
}

/** What the server knows about one machine now, for casesOf. */
export interface NoticeFacts {
  name: string;
  /** Any of its agents (machine, runner or worker) is connected. */
  here: boolean;
  lastSeenAt: number | null;
  /** When this server started: a restart isn't the machine's absence. */
  startedAt: number;
  /** Its away spell is open from before: a restart since doesn't close it. */
  awayOpen?: boolean;
  rolesOn: Role[];
  /** A manner of its owner's (pause, lending hours) holds it, so its absence is theirs to choose. */
  held: string | null;
  /** A test box its PC holds, or let go under NOTICE.bootMs ago: shut down on purpose, or still starting. */
  settling?: boolean;
  /** Its agent is the copy Windows started at boot (F1): nobody is signed in. */
  signedOut: boolean;
  /** Its desktop CI starts are refused for nobody signed in at its console (#2594). */
  desktopOut?: boolean;
  /**
   * A test box Citadel made (F10), with its PC's name and which fix it needs when nobody is signed in: its PC says the box
   * refuses its saved password (#2581), or else its autologon broke, as after an update. Null: not one.
   */
  box?: { host: string; cause: 'password' | 'autologon' } | null;
  /** runner-pool.ts lowDisk's words, after the name, or null. */
  diskLow: string | null;
  /** Its minion worker stopped at its disk cap (worker-join.ts atCap), null when it isn't, or undefined while it can't say. */
  workerFull?: ReturnType<WorkerJoin['atCap']>;
  /** The roles whose last run is a daily check that failed. */
  failed: { role: Role; why: string | null }[];
  /** The parts whose Set up its owner pressed and it failed: not a restart's cut, new build images or a want of ticks. */
  setups?: { role: Exclude<SetupRole, 'turns'>; why: string | null; step?: string | null; admin: boolean }[];
  /** Why Minion turns gets none: its last Set up or self-test failed, whoever pressed it (#3087); null when it didn't. */
  turnsFailed?: string | null;
  turnsStep?: string | null;
  /** Its Builds role lacks a build image, so it gets no build jobs until its owner presses Set up: a ship changed them, or a Test found one missing. */
  images?: 'changed' | 'missing' | null;
  /** Its agent's connects in the last NOTICE.reconnectWindowMs, not counting its first since this server started. */
  reconnects: number;
  /** Why each of those connections ended (#3150). */
  drops?: Drops;
  /** A second copy on its token, kept off, that its owner hasn't picked between (F1). */
  copy: { host: string } | null;
  now: number;
}

export const dot = (s: string) => `${s.trim().replace(/[.\s]+$/, '')}.`;
const RAW = /\r|\n|FullyQualifiedErrorId|CategoryInfo|HRESULT|At line:|Traceback|Exception:/;

/** Why a run failed in words a person reads, with the machine's own words apart when they aren't, and the command they hold if any. */
export function plainWhy(why: string | null, step?: string | null): { why: string; details: string | null; command?: { tag: string; text: string; after: string } } {
  const raw = (why ?? '').trim();
  if (!raw) return { why: step ? `“${step}” failed.` : 'One of its steps failed.', details: null };
  // The worker installer's own words for a task only an administrator can change (#3099).
  const run = /^([\s\S]*?)\s*In PowerShell as administrator run:\s*([\s\S]+?)\s{2,}then press Set up again\.?\s*$/.exec(raw);
  if (run)
    return {
      why: dot(
        run[1]!
          .split('\n')
          .at(-1)!
          .replace(/^.*?(The task )/, '$1'),
      ),
      details: raw,
      command: { tag: 'powershell-admin', text: run[2]!, after: 'Then press Set up again.' },
    };
  if (!RAW.test(raw)) return raw.length > 220 ? { why: `${raw.slice(0, 200).replace(/\s\S*$/, '')}…`, details: raw } : { why: dot(raw), details: null };
  if (/ScheduledTask/.test(raw) && /denied|0x80070005/i.test(raw)) return { why: 'Windows refused to save the task that keeps minions running there.', details: raw };
  if (/denied|0x80070005/i.test(raw)) return { why: 'That computer refused it: access denied.', details: raw };
  return { why: step ? `“${step}” stopped on an error.` : 'It stopped on an error.', details: raw };
}

const listOf = (names: string[]) => (names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** A clock time in `tz`, "3:05 PM PST", with its day ("Nov 27, 3:05 PM PST") when it's 20 h or more before `now`. */
export function clockIn(tz: string, at: number, now = at): string {
  const day = now - at >= 20 * HOUR ? ({ month: 'short', day: 'numeric' } as const) : {};
  return new Intl.DateTimeFormat('en-US', { timeZone: safeTz(tz), ...day, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(at);
}

/** What its owner does when nobody is signed in: a test box's likelier fix (tools/win-test-box/README.md, "If something goes wrong"), or sign in. */
export function signInFix(name: string, box: NoticeFacts['box']): string {
  if (!box) return 'Sign in on that PC.';
  if (box.cause === 'password') return `${box.host} says the box refuses its saved password, so someone likely changed citadel's password inside the box. On ${box.host}, in PowerShell as administrator, run the test box README's "The box's password changed" with $box = '${name}'.`;
  return `It signs in by itself as it starts, and this time it hasn't. To fix it: on ${box.host}, in PowerShell as administrator, run fix-autologon.ps1 -Name ${name}, as the test box README's "The box sits at the sign-in screen" shows.`;
}

/** What a PC's reconnects say is wrong (#3150), for the push and the row in Needs you: only what is known, never a guess. Pure. */
export function dropWords(f: NoticeFacts, tz: string) {
  const { list, runner } = f.drops ?? { list: [], runner: null };
  const restarts = list.filter((d) => d.restarted).length;
  const cause =
    restarts && restarts === f.reconnects
      ? "The agent program there started again each time, so it isn't the network."
      : restarts * 2 > f.reconnects
        ? `The agent program there started again ${restarts} of those times.`
        : runner === 'back'
          ? "Its CI runner reconnected too, so it may be that PC's network."
          : runner === 'held'
            ? 'Its CI runner stayed connected, so its network looks fine.'
            : '';
  return {
    what: list.some((d) => d.cut) ? `Tools minions had open on ${f.name} were cut off` : `${f.name} keeps reconnecting`,
    why: [`Its agent reconnected ${f.reconnects} times in ${NOTICE.reconnectWindowMs / MIN} minutes.`, cause, 'It comes back by itself, and this clears once it holds.'].filter(Boolean).join(' '),
    details: list.map((d) => `${clockIn(tz, d.at)}: ${d.why}${d.cut ? `; ${d.cut} open tool connection${d.cut === 1 ? '' : 's'} cut off` : ''}`).join('\n') || 'Citadel kept no reasons for these.',
  };
}

/** Every case open on one machine now. Pure. */
export function casesOf(f: NoticeFacts, tz: string): Case[] {
  const out: Case[] = [];
  const roles = listOf(f.rolesOn.map((r) => ROLE_NAMES[r]));
  if (!f.here && f.rolesOn.length && f.lastSeenAt !== null && !f.held && f.now - Math.max(f.lastSeenAt, f.awayOpen ? 0 : f.startedAt) >= NOTICE.awayMs) {
    out.push({ kind: 'away', title: `${f.name} is away`, body: `It has been offline since ${clockIn(tz, f.lastSeenAt, f.now)}, with ${roles} switched on. Turn it on, or check its network.` });
  }
  if (f.settling) {
    // Nobody signed in is how a box looks on its way down and up.
  } else if (f.here && f.desktopOut) {
    out.push({ kind: 'signin', title: `${f.name} needs you to sign in`, body: `Nobody is signed in on ${f.name}, so desktop CI jobs can't run there: they wait, or go to another PC. Its other jobs still run. ${signInFix(f.name, f.box ?? null)}` });
  } else if (f.here && f.signedOut && f.rolesOn.includes('screen')) {
    out.push({ kind: 'signin', title: `${f.name} needs you to sign in`, body: 'Windows restarted it and nobody has signed in since, so its Windows screen jobs wait. CI and builds still run. Sign in on that PC.' });
  }
  if (f.diskLow && f.rolesOn.length) out.push({ kind: 'disk', title: `${f.name} is low on disk`, body: `It ${f.diskLow}. Free some space on that PC, or lower Disk for everything Citadel keeps, under CI runners in its row.` });
  if (f.workerFull && f.rolesOn.includes('turns')) {
    const { used_gb, cap_gb, parts } = f.workerFull;
    const fills = parts
      ? [['minion files', parts.minions] as const, ['images', parts.images] as const, ['build caches', parts.caches] as const, ['other', parts.other] as const]
          .filter(([, gb]) => gb >= 0.1)
          .sort((a, b) => b[1] - a[1])
          .map(([what, gb]) => `${what} ${gb} GB`)
      : [];
    out.push({
      kind: 'worker',
      title: `${f.name}: Minion turns is at its disk cap`,
      body: `It uses ${used_gb} of ${cap_gb} GB, so no new turn starts there, and clearing what it can wasn't enough.${fills.length ? ` It holds ${fills.join(', ')}.` : ''} Press Raise in Needs you, or close minions you're done with that ran there.`,
    });
  }
  if (f.failed.length) {
    const why = f.failed.length === 1 && f.failed[0]!.why ? `: ${f.failed[0]!.why}` : '';
    out.push({ kind: 'check', title: `${f.name} failed its daily check`, body: `${listOf(f.failed.map((r) => ROLE_NAMES[r.role]))} didn't pass${why}. Its row shows each step; press Test there once it's fixed.` });
  }
  if (f.turnsFailed) out.push({ kind: 'turns', title: `${f.name} gets no minion turns`, body: `Its last ${ROLE_NAMES.turns} Set up or self-test failed: ${plainWhy(f.turnsFailed, f.turnsStep).why} Needs you has the button to try again.` });
  for (const r of f.setups ?? []) {
    out.push({ kind: `setup:${r.role}`, title: `${f.name}: ${ROLE_NAMES[r.role]} didn't set up`, body: r.admin ? 'It needs one command run as administrator on that PC. Needs you has it.' : `${plainWhy(r.why, r.step).why} Needs you has the button to try again.` });
  }
  if (f.images) out.push({ kind: 'images', title: `${f.name}: build images ${f.images}, press Set up`, body: `It doesn't have Citadel's ${f.images === 'changed' ? 'new ' : ''}build images, so it gets no build jobs until it does. Press Set up under ${ROLE_NAMES.builds} in its row.` });
  if (f.reconnects >= NOTICE.reconnects) {
    const w = dropWords(f, tz);
    out.push({ kind: 'restarts', title: w.what, body: w.why });
  }
  if (f.copy) out.push({ kind: 'copies', title: `${f.name} has two copies of its agent`, body: `A second copy on ${f.copy.host || 'another PC'} uses the same token and is kept off. Keep one of them in its row.` });
  return out;
}

/** One case's spell: when it opened, when its notice went (null: not yet), and when it cleared after sending. */
export interface Spell {
  since: number;
  sent: number | null;
  cleared?: number;
  title: string;
  body: string;
}
export type Spells = Partial<Record<NoticeKind, Spell>>;

/**
 * The spells after one look: a new case opens one, an open one sends once past its grace unless `quiet`, a fixed one
 * clears (dropped at once when it never sent, kept NOTICE.reopenMs when it did, so a flap is still one spell). Pure.
 */
export function step(was: Spells, cases: Case[], now: number, quiet: boolean): { spells: Spells; send: Case[] } {
  const spells: Spells = {};
  const send: Case[] = [];
  for (const kind of NOTICE_KINDS) {
    const s = was[kind];
    const c = cases.find((x) => x.kind === kind);
    if (!c) {
      if (s?.cleared !== undefined && now - s.cleared < NOTICE.reopenMs) spells[kind] = s;
      else if (s && s.cleared === undefined && s.sent !== null) spells[kind] = { ...s, cleared: now };
      continue;
    }
    const open: Spell = s ? { since: s.since, sent: s.sent, title: c.title, body: c.body } : { since: now, sent: null, title: c.title, body: c.body };
    if (open.sent === null && now - open.since >= ((NOTICE.graceMs as Partial<Record<NoticeKind, number>>)[kind] ?? 0) && !quiet) {
      open.sent = now;
      send.push(c);
    }
    spells[kind] = open;
  }
  return { spells, send };
}

function safeTz(tz: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return NOTICE.defaultTz;
  }
}

/** Whether pushes wait at `now` in `tz`: from NOTICE.quiet.from to NOTICE.quiet.to o'clock. */
const clocks = new Map<string, Intl.DateTimeFormat>();
/** The hour and minute at `now` in `tz`. */
function hourMin(tz: string, now: number): [number, number] {
  let f = clocks.get(tz);
  if (!f) clocks.set(tz, (f = new Intl.DateTimeFormat('en-US', { timeZone: safeTz(tz), hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })));
  const parts = f.formatToParts(now);
  const of = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return [of('hour'), of('minute')];
}

/** Whether pushes wait at `now` in `tz`: from NOTICE.quiet.from to NOTICE.quiet.to o'clock. */
export function quietAt(tz: string, now: number): boolean {
  const [hour] = hourMin(tz, now);
  return hour >= NOTICE.quiet.from || hour < NOTICE.quiet.to;
}

/** When the quiet hours around `now` end, to the minute; `now` when they don't hold. */
export function quietEnds(tz: string, now: number): number {
  if (!quietAt(tz, now)) return now;
  const [h, m] = hourMin(tz, now);
  let t = Math.floor(now / MIN) * MIN + ((((NOTICE.quiet.to * 60 - h * 60 - m) % 1440) + 1440) % 1440) * MIN;
  // A clock change overnight moves 08:00 by its size: walk on from there (at most a few steps).
  while (quietAt(tz, t)) t += 15 * MIN;
  while (!quietAt(tz, t - 15 * MIN) && t - 15 * MIN > now) t -= 15 * MIN;
  return t;
}

/** A person's time zone, as their browser last said it; Citadel's before any. */
export const personTz = (store: Store, name: string): string => store.getSetting<string>(personTzKey(name)) ?? NOTICE.defaultTz;
/** Keep the time zone a person's browser says (an IANA name it knows); false for one it doesn't. */
export function savePersonTz(store: Store, name: string, tz: unknown): boolean {
  if (typeof tz !== 'string' || !tz || tz.length > 64 || safeTz(tz) !== tz) return false;
  if (personTz(store, name) !== tz || store.getSetting(personTzKey(name)) === null) store.setSetting(personTzKey(name), tz);
  return true;
}

export const spellsKey = (machineId: number) => `machine-notices:${machineId}`;
/** A removed machine's spells go with it (routes/machines.ts dropMachine): ids are reused, and a new PC starts with none. */
export const forgetNotices = (store: Pick<Store, 'deleteSetting'>, machineId: number) => store.deleteSetting(spellsKey(machineId));

/** Whether a role's last run is a daily check that failed (not one cut off by a restart). */
const checkFailed = (run: Run | null) => !!run && run.by === CHECK_BY && run.done !== null && run.ok === false && !run.interrupted && !needsImages(run);
/** Why only a Set up brings its Builds back, or null: a ship changed the images, or a Test found one missing. */
const needsImages = (run: Run | null) => (imagesChanged(run) ? 'changed' : imagesMissing(run) ? 'missing' : null);
/** Tools with nothing ticked: its Test could only fail. Ticks nobody has set (null, before_ticks) are an older agent's, which picks its own. */
export const nothingTicked = ({ role, caps: { ticks } }: RoleRow) => role === 'tools' && !!ticks && !ticks.before_ticks && !ticks.server && !ticks.workspaces.length;

export interface NoticeDeps {
  store: Store;
  startedAt: number;
  here(machineId: number): boolean;
  held(machineId: number): string | null;
  /** What holds a PC so its Windows test box is saved (src/test-box.ts holds: its Pause, manners or short memory), or null. Left out, none does. */
  hostHold?(machineId: number): string | null;
  /** When a PC last held its box (src/test-box.ts TestBoxes.heldAt), kept over a restart. Left out, only what this watch saw. */
  hostHeldAt?(machineId: number): number | null;
  signedOut(machineId: number): boolean;
  /** Its desktop CI starts are refused for nobody signed in at its console (src/runner-pool.ts signedOut, #2594). Left out, never. */
  desktopOut?(machineId: number): boolean;
  diskLow(machineId: number): string | null;
  /** Its minion worker stopped at its disk cap (worker-join.ts atCap). Left out, never. */
  workerFull?(machineId: number): NoticeFacts['workerFull'];
  /** Its minion worker is connected. Left out, it isn't. */
  workerHere?(machineId: number): boolean;
  /** Its agent's connects since `since`, not counting its first since this server started. */
  reconnects(machineId: number, since: number): number;
  /** Why each of those connections ended (#3150). Left out, nothing is said of it. */
  drops?(machineId: number, since: number): Drops;
  copy(machineId: number): { host: string } | null;
  /** When it was last here, its worker's own beats folded in (a worker alone never moves last_seen_at); left out, the row's. */
  lastSeen?(machine: Machine): number | null;
  /** Nothing of Citadel's runs there, its owner isn't busy and no manner holds it: a moment for its daily check. */
  idle(machineId: number): boolean;
  /** Start a role's Test as its owner pressed it (RoleSetups.start), throwing when it can't start. */
  test(machine: Machine, role: SetupRole, person: { id: number; name: string; admin: boolean }): unknown;
  /** Push to every device of one person. */
  push(name: string, msg: PushMessage): Promise<void>;
  now(): number;
}

export class MachineNotices {
  /** Everything wrong with each person's computers, for Needs you, Home and the Machines page (src/machine-problems.ts). */
  problems: MachineProblems | null = null;
  private d: NoticeDeps;
  /** When each machine's role last had a daily check refused at its start (`<machine>:<role>`), so it waits NOTICE.checkRetryMs. */
  private refused = new Map<string, number>();
  /** When each test box was last seen held by its PC (boxHeld): its away clock starts there, not at its last sign of life. */
  private boxHeldAt = new Map<number, number>();

  constructor(d: NoticeDeps) {
    this.d = d;
  }

  /**
   * Why a test box Citadel made (F10) is away on purpose, or null: its PC saves it while held (paused, outside its lending
   * hours, on battery, its owner busy), removes it once unticked, and has it only while it's there itself. Then no "Turn
   * it on": its PC's own notices speak for it (Plot 12 ship review). A VM made by hand isn't one: it never saves itself.
   */
  private boxHeld(m: Machine): string | null {
    if (m.vm_of == null) return null;
    const s = this.d.store.getSetting<BoxSetting>(boxKey(m.vm_of));
    if (s?.box !== m.id) return null;
    if (!s.on) return 'its test box is being removed';
    if (!this.d.here(m.vm_of)) return 'its PC is away';
    return this.d.hostHold?.(m.vm_of) ?? null;
  }

  /** A box's hold, noting when it last held, so a box let go has NOTICE.awayMs to come back before it counts as away. */
  private boxHold(m: Machine, now: number): string | null {
    const held = this.boxHeld(m);
    if (held) this.boxHeldAt.set(m.id, now);
    return held;
  }

  /** A test box Citadel made (F10): its PC's name, and whether that PC says the box refuses its saved password (#2581). */
  private boxOf(m: Machine): NoticeFacts['box'] {
    if (m.vm_of == null || this.d.store.getSetting<BoxSetting>(boxKey(m.vm_of))?.box !== m.id) return null;
    const host = this.d.store.getMachine(m.vm_of)?.name ?? 'its PC';
    return { host, cause: BAD_PASSWORD.test(boxStatus(m.vm_of)?.text ?? '') ? 'password' : 'autologon' };
  }

  /** The facts casesOf reads for one machine. */
  facts(m: Machine, now: number, was?: Spells): NoticeFacts {
    const roles = this.d.store.machineRoles(m.id);
    const on = roles.filter((r) => r.on).map((r) => r.role);
    const checked = roles.filter((r) => r.on && !nothingTicked(r)).map((r) => r.role);
    const failed = checked
      .filter(isSetupRole)
      .filter((role) => role !== 'turns')
      .flatMap((role) => {
        const run = storedRun(this.d.store, m.id, role);
        return checkFailed(run) ? [{ role, why: run!.why }] : [];
      });
    const turns = on.includes('turns') ? storedRun(this.d.store, m.id, 'turns') : null;
    const turnsSaid = turns && reasonOf(turns, turnsFailure(turns));
    const setups = checked.filter(isSetupRole).flatMap((role) => {
      const run = storedRun(this.d.store, m.id, role);
      return role !== 'turns' && run?.kind === 'setup' && run.by !== CHECK_BY && run.done !== null && run.ok === false && !run.interrupted && !needsImages(run) && !untested(run) ? [{ role, ...reasonOf(run, run.why), admin: !!run.admin }] : [];
    });
    const boxHeld = this.boxHold(m, now);
    const box = this.boxOf(m);
    const heldAt = box ? Math.max(this.boxHeldAt.get(m.id) ?? 0, this.d.hostHeldAt?.(m.vm_of!) ?? 0) || null : null;
    const seen = this.d.lastSeen?.(m) ?? m.last_seen_at ?? null;
    return {
      name: m.name,
      here: this.d.here(m.id),
      lastSeenAt: seen !== null && heldAt !== null ? Math.max(seen, heldAt) : seen,
      startedAt: this.d.startedAt,
      awayOpen: !!was?.away && was.away.cleared === undefined,
      rolesOn: on,
      held: this.d.held(m.id) ?? boxHeld,
      signedOut: this.d.signedOut(m.id),
      desktopOut: this.d.desktopOut?.(m.id) ?? false,
      box,
      settling: heldAt !== null && now - heldAt < NOTICE.bootMs,
      diskLow: this.d.diskLow(m.id),
      workerFull: this.d.workerFull?.(m.id),
      failed,
      setups,
      turnsFailed: turnsSaid?.why ?? null,
      turnsStep: turnsSaid?.step ?? null,
      images: on.includes('builds') ? needsImages(storedRun(this.d.store, m.id, 'builds')) : null,
      reconnects: this.d.reconnects(m.id, now - NOTICE.reconnectWindowMs),
      drops: this.d.drops?.(m.id, now - NOTICE.reconnectWindowMs),
      copy: this.d.copy(m.id),
      now,
    };
  }

  /** One look at every owned machine: open, send and clear its spells, then start a daily check that's due. */
  async sweep(): Promise<void> {
    const now = this.d.now();
    const sends: Promise<void>[] = [];
    for (const m of this.d.store.listMachines()) {
      const owner = m.owner_id == null ? undefined : this.d.store.getUser(m.owner_id);
      if (!owner || owner.disabled_at) continue;
      const tz = personTz(this.d.store, owner.name);
      const was = this.d.store.getSetting<Spells>(spellsKey(m.id)) ?? {};
      const facts = this.facts(m, now, was);
      const { spells, send } = step(was, casesOf(facts, tz), now, quietAt(tz, now));
      // Asleep isn't fixed: its owner, told once, isn't told again when the PC comes back still full (#2924).
      if (facts.workerFull === undefined && facts.rolesOn.includes('turns') && was.worker?.sent && was.worker.cleared === undefined) spells.worker = was.worker;
      if (JSON.stringify(spells) !== JSON.stringify(was)) {
        if (Object.keys(spells).length) this.d.store.setSetting(spellsKey(m.id), spells);
        else this.d.store.deleteSetting(spellsKey(m.id));
      }
      const href = this.cardHref(m, owner.id);
      for (const c of send) {
        const msg: PushMessage = { title: c.title, body: c.body, tag: `machine:${m.id}:${c.kind}`, url: `/c/${href}` };
        sends.push(this.d.push(owner.name, msg).catch((err) => console.error(`Machine notice for ${m.name} failed:`, (err as Error).message)));
      }
      if (this.d.here(m.id)) this.checkIfDue(m, owner, now);
    }
    await Promise.all(sends);
  }

  /** Start one of the machine's daily checks that is due, at an idle moment. */
  private checkIfDue(m: Machine, owner: { id: number }, now: number) {
    // At the sign-in screen the Windows screen's test can only fail, and its failure would keep its jobs off once they sign in.
    if (!this.d.idle(m.id) || this.d.signedOut(m.id)) return;
    for (const r of this.d.store.machineRoles(m.id)) {
      if (!r.on || !isSetupRole(r.role) || nothingTicked(r)) continue;
      const run = storedRun(this.d.store, m.id, r.role);
      // Never set up, still running, or a Set up that failed: that's its owner's to press, not a check's to repeat. Unless
      // it's Minion turns' and its worker is here: only the self-test is left, which installs nothing. Or it failed for want of a tick, and has one now.
      // Nor one that lacks its build images: a Test can't pull them.
      if (!run || run.done === null || needsImages(run) || !(run.ok || run.by === CHECK_BY || run.interrupted || untested(run) || (r.role === 'turns' && this.d.workerHere?.(m.id)))) continue;
      // A CI check that passed with a scheme refused keeps that scheme's jobs off (setupFailed), so it is asked again as soon.
      // One tick after a test that failed for want of any is what it waited for, so it goes at once, and once.
      const key = `${m.id}:${r.role}`;
      const ticked = untested(run);
      const every = ticked ? 0 : run.ok && !run.steps?.some((s) => s.state === 'fail') ? NOTICE.checkEveryMs : NOTICE.checkRetryMs;
      if (now - run.done < every || now - (this.refused.get(key) ?? 0) < NOTICE.checkRetryMs) continue;
      try {
        this.d.test(m, r.role, { id: owner.id, name: CHECK_BY, admin: false });
        if (ticked) this.refused.set(key, now);
        else this.refused.delete(key);
      } catch (err) {
        if (!ticked) this.refused.set(key, now);
        console.log(`Machines: ${m.name}: its daily ${ROLE_NAMES[r.role]} check didn't start: ${(err as Error).message}`);
      }
      return; // one run at a time on a machine (RoleSetups)
    }
  }

  /** Where a notice opens: the machine's card on the Machines page of the first scheme its owner is in. */
  private cardHref(m: Machine, ownerId: number): string {
    const hidden = this.d.store.hiddenProjects(ownerId);
    const scheme = [...this.d.store.memberSchemes(ownerId)].find((id) => !hidden.has(id));
    return scheme === undefined ? '#/' : `#/p/${scheme}/machines/${m.name}`;
  }
}
