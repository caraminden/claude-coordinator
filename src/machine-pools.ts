// The connected machines as places for minion turns (Build 7 T4): which ones lend workers now, what holds each, and whether
// a turn may run there. The line that starts turns (src/turn-line.ts) asks this; nothing here starts one. A machine runs
// only its owner's turns (Josh, 2026-11-25, "owner's turns only"), in schemes it is lent to, and starts none while a ship's
// tests run on that computer. Its size stays under its owner's cap, which its agent holds too.
import { lendsRole, ownerAsked } from './access.ts';
import type { Machine, Store, Ticket } from './db.ts';
import { sameClaude, type WorkerInfo } from './machine-turn.ts';
import { hostPath } from './host-reach.ts';
import { pacificStamp } from './pacific.ts';
import { type Has, lacks } from './machine-needs.ts';
import type { PressureReading } from './pressure.ts';
import { reasonOf, storedRun, turnsFailure } from './role-setup.ts';
import type { PoolBox } from './turn-limits.ts';
import type { RetryKind } from './turn-outcome.ts';

/** Why a turn can't start on a machine now. `never`: not until someone changes something. `since`: when the machine went away. */
export interface Block {
  why: string;
  never?: true;
  since?: number;
  /** It ends by itself in a while: worth a turn's wait. */
  soon?: true;
}

export interface MachinePlace {
  id: number;
  name: string;
  owner: number;
  /** Its owner's cap on turns at once; 0 until its agent has said it. */
  cap: number;
  /** What keeps every turn from starting there, or null. */
  block: Block | null;
  /** Away since (0: never here), or null: here, or back in a moment (a restart of this server drops every link for a second or two). */
  away: number | null;
  load: { reading: Pick<PressureReading, 'cpu' | 'mem'>; box: PoolBox; at: number } | null;
  /** Its owner's order among their machines (1 first); null: none, after every one with an order (Build 7 M6). */
  priority: number | null;
}

/** What the line asks of the machines. */
export interface MachineHost {
  /** Where a minion's turns must run: null anywhere, 0 perigee, else the machine it is marked for. */
  mark(ticketId: number): number | null;
  machines(): MachinePlace[];
  nameOf(machineId: number, ticketId?: number): string;
  /** Why this waiting turn may not run on that machine, whatever the machine is doing; null: it may. `payer`: whose turn it is, when that isn't yet what its queue says. */
  takes(machineId: number, ticketId: number, via?: RetryKind, payer?: number): Block | null;
  /** A turn marked for a machine can't start there now. */
  stuck(ticketId: number, since: number, block: Block): void;
  /** Why perigee can't run this waiting turn for what its minion needs (src/machine-needs.ts), or null: it may. Left out: it may. */
  home?(ticketId: number, via?: RetryKind): Block | null;
  /** Each machine tick: the waiting turns perigee can't take for their needs, with no machine of their own (src/needs-wait.ts). */
  unmet?(waiting: number[]): void;
  /** What one of those waits for, in words, or null. */
  waitsFor?(ticketId: number): string | null;
}

/** A link that has been gone for less than this since the agent's last sync, or since this server started, is coming back. */
const BACK_SOON_MS = 60_000;
/** How long a claude's version here holds before it is asked again: an update mid-day must not leave machines on the old one. */
const CLAUDE_MS = 10 * 60_000;
/** A machine's last moment connected is saved this often, so "away since" outlives a crash of this server. */
const SEEN_MS = 5 * 60_000;
const SEEN = 'worker-seen';
/** When each sign-in that expired on a computer failed, by machine id and account. */
const EXPIRED = 'worker-expired';
/** A sign-in file changed this soon after its failure is the failing turn's own write (or the wire's delay), not a person signing in. */
const SAME_FAILURE_MS = 5000;

export interface MachinePoolsDeps {
  store: Pick<Store, 'listMachines' | 'getMachine' | 'getProject' | 'getUser' | 'getSetting' | 'setSetting' | 'machineGranted' | 'roleGrants' | 'roleTicked' | 'canSee'>;
  online: (machineId: number) => boolean;
  /** Its owner's Minion turns switch. */
  lends: (m: Machine) => boolean;
  info: (machineId: number) => WorkerInfo | null;
  /** A ship's tests run on that computer. */
  ships: (machineId: number) => boolean;
  /** Why its worker takes no turns now (src/worker-join.ts), or null. */
  hold?: (machineId: number) => string | null;
  /** Whether that, or an older Claude there, ends by itself: its agent is making its new image (WorkerJoin.renews). */
  renews?: (machineId: number) => boolean;
  /** Whether a GitHub login is signed in on its worker (src/worker-join.ts github), or null: not known. */
  github?: (machineId: number) => boolean | null;
  /** Which of a person's Claude accounts a worker holding these sign-ins runs turns on, and whether one is ready (ClaudeLink.accountsThere). */
  accountsThere?: AccountsThere;
  /** What a minion's turns need of a machine (src/machine-needs.ts MachineNeeds.of; no id: its scheme's alone), null while its scheme's repo is still read; left out: nothing. */
  needs?: (ticket: { id?: number; project_id: number }) => string[] | null;
  /** A machine's answers to the asked needs: its agent's, with a turn-start miss recorded here where newer; null: its agent hasn't answered the list. */
  has?: (machineId: number) => Has | null;
  /** Why a minion's next turn there would see none of the machine's own folders (Runner.sealedAt), or null. */
  sealed?: (machineId: number, ticketId: number, person: number | null) => string | null;
  /** Whether a Windows machine lent to the scheme can serve this person's minion's Windows tools now (the `windows` need). */
  windows?: (projectId: number, person: number | null) => boolean;
  /** `claude --version` here. */
  claude: () => Promise<string | null>;
  /** A machine may take turns it couldn't a moment ago. */
  changed: () => void;
  /** Whether a turn of that person's has a sign-in to run on on this server (ClaudeLink.worksHere). */
  worksHere?: (person: number) => boolean;
  /** Why a turn moving off a lost sign-in may not go to that computer: its Runs on, a runner that stays here, or the computer's own reasons (Runner.machineHost). */
  takes?: (machineId: number, ticketId: number, person: number) => Block | null;
  /** Whether no turn of that person's can start on this server until they link again (ClaudeLink.barred). */
  barred?: (person: number) => boolean;
  /** Account `n`'s mark on that computer went: it was signed in to there again, or the computer was removed. */
  unexpired?: (m: Machine, n: number) => void;
  /** Account `n`'s sign-in on that computer was found dead (markDead). `works`: a computer of its owner's still takes their turns. */
  died?: (m: Machine, n: number, works: boolean) => void;
  now: () => number;
}

/** ClaudeLink.accountsThere: the person's linked accounts, those a worker holding these sign-ins runs turns on, and whether one is ready. */
export type AccountsThere = (person: number, slots: { n: number; org: string | null }[]) => { linked: number[]; usable: number[]; ready: boolean };

/** Whether its worker could tell its sign-ins: one it couldn't read is not a no. */
const known = (info: WorkerInfo) => typeof info.signedIn === 'boolean';
/** The accounts a worker holds a sign-in for; an agent from before #2061 says only whether it has one, which is account 1's. */
export const slotsOf = (info: WorkerInfo) => info.accounts ?? (info.signedIn ? [{ n: 1, org: null }] : []);

export class MachinePools {
  private d: MachinePoolsDeps;
  private home: { version: string | null; at: number; asking?: true } = { version: null, at: -Infinity };
  private seen: Record<string, number>;
  private expired: Record<string, Record<string, number>>;
  /** When each sign-in was last made again after it expired, by "machine:account". shortcut: in memory, so after a restart a turn from before it that fails marks it again; save it if that is ever seen. */
  private readonly made = new Map<string, number>();
  private readonly began: number;

  constructor(d: MachinePoolsDeps) {
    this.d = d;
    this.seen = d.store.getSetting<Record<string, number>>(SEEN) ?? {};
    this.expired = d.store.getSetting<Record<string, Record<string, number>>>(EXPIRED) ?? {};
    this.began = d.now();
  }

  /** A removed machine: its saved last-seen and expired sign-ins go, so a new PC given its id starts clean. */
  forget(m: Machine) {
    const machineId = m.id;
    const { [String(machineId)]: gone, ...rest } = this.seen;
    if (gone !== undefined) this.d.store.setSetting(SEEN, (this.seen = rest));
    this.unmark(m, Object.keys(this.expired[machineId] ?? {}).map(Number));
  }

  /**
   * Account `n`'s sign-in on that computer stopped working (#3022): no turn runs on it there until it is signed in to
   * again. The same account here and on other computers goes on: each holds a sign-in of its own. `since`: when the turn
   * that failed started; false: it was signed in to again since, so that turn's failure says nothing of the new one.
   */
  expire(machineId: number, n: number, since: number): boolean {
    this.sweepExpired();
    if (since < (this.made.get(`${machineId}:${n}`) ?? 0)) return false;
    this.saveExpired(machineId, { ...this.expired[machineId], [n]: this.d.now() });
    return true;
  }

  /**
   * The accounts whose sign-in on that computer expired and wasn't made again since. A change before the failure is Claude
   * refreshing it mid-turn, and one right at it is that turn's own; so is one that left it blank (`dead`), whenever.
   */
  expiredAt(machineId: number): number[] {
    return Object.entries(this.expired[machineId] ?? {})
      .filter(([n, at]) => this.slot(machineId, Number(n))?.dead || this.changedAt(machineId, Number(n)) <= at + SAME_FAILURE_MS)
      .map(([n]) => Number(n));
  }

  private changedAt(machineId: number, n: number): number {
    return this.slot(machineId, n)?.changed ?? 0;
  }

  private slot(machineId: number, n: number) {
    return this.d.info(machineId)?.accounts?.find((s) => s.n === n);
  }

  /** Mark each sign-in a computer found dead with no turn failing on it (#3071), and tell its person: asked every second (server.ts). */
  markDead() {
    const lost: { m: Machine; n: number }[] = [];
    for (const m of this.d.store.listMachines()) {
      const dead = this.d.info(m.id)?.accounts?.filter((s) => s.dead && !this.expired[m.id]?.[s.n]) ?? [];
      if (!dead.length || m.owner_id === null || !this.d.online(m.id) || !this.d.lends(m)) continue;
      const usable = this.accountsOn(m.id, m.owner_id)?.usable ?? [];
      const here = dead.filter((s) => usable.includes(s.n));
      if (!here.length) continue;
      // Dated so that any later change of the file ends the mark: no failing turn's own change follows this one.
      this.saveExpired(m.id, { ...this.expired[m.id], ...Object.fromEntries(here.map((s) => [s.n, (s.changed ?? this.d.now()) - SAME_FAILURE_MS])) });
      lost.push(...here.map((s) => ({ m, n: s.n })));
    }
    if (!lost.length) return;
    // Told once all are marked: two computers that lost theirs together don't count each other as working.
    const works = this.machines().filter((x) => (!x.block || x.block.soon) && this.accountsOn(x.id, x.owner)?.usable.length !== 0);
    for (const { m, n } of lost)
      this.d.died?.(
        m,
        n,
        works.some((x) => x.owner === m.owner_id),
      );
  }

  /** Drop the marks of sign-ins made again since, and let what waited for them start: asked every second (server.ts). */
  sweepExpired() {
    for (const [id, marks] of Object.entries(this.expired)) {
      const m = this.d.store.getMachine(Number(id));
      const still = this.expiredAt(Number(id));
      const back = Object.keys(marks)
        .map(Number)
        .filter((n) => !still.includes(n));
      if (!m || !back.length) continue;
      for (const n of back) this.made.set(`${id}:${n}`, this.changedAt(Number(id), n));
      this.unmark(m, back);
      this.d.changed();
    }
  }

  private unmark(m: Machine, back: number[]) {
    if (!back.length) return;
    this.saveExpired(m.id, Object.fromEntries(Object.entries(this.expired[m.id]).filter(([n]) => !back.includes(Number(n)))));
    for (const n of back) this.d.unexpired?.(m, n);
  }

  /** Account `n` of `person` was unlinked: its marks on their computers go, and with them its cards. */
  unlinked(person: number, n: number) {
    for (const m of this.d.store.listMachines()) if (m.owner_id === person && this.expired[m.id]?.[n]) this.unmark(m, [n]);
  }

  private saveExpired(machineId: number, marks: Record<string, number>) {
    const { [machineId]: _, ...rest } = this.expired;
    this.d.store.setSetting(EXPIRED, (this.expired = Object.keys(marks).length ? { ...rest, [machineId]: marks } : rest));
  }

  /** The person's accounts against the sign-ins that computer holds, the expired ones left out; null when it can't say. One that can't read its sign-ins now may hold any but those. */
  private accountsOn(machineId: number, person: number | null) {
    const info = this.d.info(machineId);
    if (!info || person === null || !this.d.accountsThere) return null;
    const dead = this.expiredAt(machineId);
    if (!known(info) && !dead.length && !this.d.barred?.(person)) return null;
    const slots = known(info) ? slotsOf(info) : this.d.accountsThere(person, []).linked.map((n) => ({ n, org: null }));
    const there = this.d.accountsThere(person, dead.length ? slots.filter((s) => !dead.includes(s.n)) : slots);
    return { ...there, expired: dead.length > 0 && this.d.accountsThere(person, slots).usable.some((n) => dead.includes(n)) };
  }

  /** Whether a GitHub login is signed in on machine `machineId`'s worker; null: not known (#2318). */
  github(machineId: number): boolean | null {
    return this.d.github?.(machineId) ?? null;
  }

  /** The machines whose owner switched Minion turns on. */
  machines(): MachinePlace[] {
    return this.d.store.listMachines().flatMap((m) => (m.owner_id !== null && this.d.lends(m) ? [this.place(m, m.owner_id)] : []));
  }

  private place(m: Machine, owner: number): MachinePlace {
    const info = this.d.info(m.id);
    const load = info?.load ? { reading: { cpu: info.load.cpu, mem: info.load.mem }, box: { freeGb: info.load.freeGb, level: 'ok' as const }, at: info.at } : null;
    const away = this.away(m, info);
    return { id: m.id, name: m.name, owner, cap: info?.max ?? 0, block: this.block(m, info, away), away, load, priority: m.priority ?? null };
  }

  private away(m: Machine, info: WorkerInfo | null): number | null {
    const now = this.d.now();
    const key = String(m.id);
    if (this.d.online(m.id)) {
      if (now - (this.seen[key] ?? 0) >= SEEN_MS) this.d.store.setSetting(SEEN, (this.seen = { ...this.seen, [key]: now }));
      return null;
    }
    // The PC's other agent keeps its row's last_seen_at moving: it dates a worker only until that worker has synced once.
    const last = Math.max(this.seen[key] ?? 0, info?.at ?? 0) || (m.last_seen_at ?? 0);
    return last && now - Math.max(info?.at ?? 0, this.began) < BACK_SOON_MS ? null : last;
  }

  private block(m: Machine, info: WorkerInfo | null, away: number | null): Block | null {
    if (!this.d.online(m.id)) return away === null ? { why: 'reconnecting', soon: true } : away ? { why: `away since ${pacificStamp(away)}`, since: away } : { why: 'it has not connected yet' };
    if (!info) return { why: 'its agent has not said it can run turns' };
    const hold = this.d.hold?.(m.id);
    const soon = this.d.renews?.(m.id) ? { soon: true as const } : {};
    if (hold) return { why: hold, ...soon };
    const home = this.homeClaude();
    if (!sameClaude(home, info.claude)) return home ? { why: `its Claude is ${info.claude ?? 'not known'}, and this server's is ${home}`, ...soon } : { why: 'checking its Claude', soon: true };
    if (info.full) return { why: `it is full: it still holds ${info.max} turns, its most`, soon: true };
    return this.d.ships(m.id) ? { why: "a ship's tests are running there", soon: true } : null;
  }

  /** This server's claude, asked again by itself as it ages; null until the first answer. */
  private homeClaude(): string | null {
    if (!this.home.asking && this.d.now() - this.home.at >= CLAUDE_MS) {
      this.home.asking = true;
      void this.d.claude().then((v) => {
        const first = this.home.version === null;
        this.home = { version: v, at: this.d.now() }; // one that can't be read is no match (block)
        if (first) this.d.changed();
      });
    }
    return this.home.version;
  }

  /** Why a turn of this minion for `person` may never run on that machine as things stand, or null. `pick`: for a runs_on pick, which a launch checks again. */
  refuses(machineId: number, ticket: Pick<Ticket, 'project_id'> & { id?: number }, person: number | null, name?: string, pick = false): Block | null {
    const never = (why: string): Block => ({ why, never: true });
    const m = this.d.store.getMachine(machineId);
    // A removed machine's number can come to another one.
    if (!m || (name && m.name !== name)) return never('that computer was removed');
    const owner = this.d.store.getUser(m.owner_id ?? -1)?.name ?? 'its owner';
    if (!this.d.lends(m)) return never(`${owner} has switched Minion turns off there`);
    if (person !== m.owner_id) return never(`it runs only ${owner}'s turns, and this one is ${person === null ? 'nobody' : (this.d.store.getUser(person)?.name ?? 'someone else')}'s`);
    const project = this.d.store.getProject(ticket.project_id);
    if (!project || !lendsRole(this.d.store as Store, m, 'turns', project, [m.owner_id ?? -1])) {
      // Lent, and a failed Set up or self-test is what keeps turns off (machine-roles.ts setupFailed).
      const run = project && this.d.store.roleTicked(m.id, 'turns', project.id) && ownerAsked(this.d.store as Store, m.owner_id, [m.owner_id ?? -1], project.id) ? storedRun(this.d.store as Store, m.id, 'turns') : null;
      const failure = turnsFailure(run);
      if (run && failure) return never(`its Minion turns set-up failed (${reasonOf(run, failure).why}): ${run.done === null ? 'it is being tried again now' : "press Test (or Set up again, where there is no Test) under Minion turns on that computer's card, on the Machines page"}`);
      return never('it is not lent to this scheme');
    }
    const info = this.d.info(m.id);
    // What its minion needs there (machine needs, N1; #2456's mise for a repo pinning its tools with mise among them).
    const need = this.d.needs ? this.d.needs(ticket) : [];
    // A pick, and its scheme's list alone (no id), is about a minion that isn't set to run there yet.
    const sealed = !pick && ticket.id !== undefined && need?.some(hostPath) ? this.d.sealed?.(m.id, ticket.id, person) : null;
    // A pick isn't refused while the repo's first read (milliseconds) is still out; its launch waits for it.
    const lack = need || !pick ? lacks(need, this.d.has ? this.d.has(m.id) : (info?.has ?? null), { sealed, mise: info?.mise, windows: !need?.includes('windows') || !!this.d.windows?.(ticket.project_id, person) }) : null;
    if (lack) return { why: lack.why, ...(lack.never ? { never: true as const } : {}) };
    if (info?.signedIn === false) return never(`${owner} is not signed in to Claude there`);
    // The account a turn runs on must be signed in there (#2061): the pick there is among those (accountsAt).
    const there = this.accountsOn(m.id, person);
    if (there && !there.usable.length && there.expired) return { why: `${owner}'s Claude sign-in there expired: it needs signing in again` };
    if (there && !there.usable.length) return never(`none of ${owner}'s linked Claude accounts is signed in there`);
    return there && !there.ready ? { why: `${owner}'s Claude accounts signed in there are at their usage limit`, soon: true } : null;
  }

  /** The accounts a turn of `person`'s on that machine may run on, for the account pick; undefined when it can't say (no worker facts yet). */
  accountsAt(machineId: number, person: number | null): number[] | undefined {
    return this.accountsOn(machineId, person)?.usable;
  }

  /** The computers of `person`'s that take turns now, or will by themselves soon. */
  private up(person: number): MachinePlace[] {
    return this.machines().filter((m) => m.owner === person && (!m.block || m.block.soon));
  }

  /**
   * Why a turn skips this server: none of its person's sign-ins works here, and one on a computer of theirs does. Any turn
   * of someone barred here (#3073), and one moving off a sign-in that expired (`moving`, #3022): the server login's other
   * turns still try account 1 (ADR 0069). Else null.
   */
  notHere(ticketId: number, person: number | null, moving = false): Block | null {
    if (person === null || !(this.d.barred?.(person) || (moving && this.d.worksHere?.(person) === false))) return null;
    const why = 'no Claude sign-in of its person works at perigee';
    let later: Block | null = null;
    for (const m of this.up(person)) {
      const no = this.d.takes?.(m.id, ticketId, person);
      if (!no) return { why };
      // One only at its usage limit is worth the wait: the limit lifts by itself, and linking again wouldn't help.
      if (no.soon) later ??= { why: `${why}, and ${m.name} can't take it yet (${no.why})` };
    }
    return later;
  }

  /** Whether someone barred here has a computer signed in to Claude that takes their turns, whichever minion's. */
  carries(person: number): boolean {
    return !!this.d.barred?.(person) && this.up(person).some((m) => !!this.accountsOn(m.id, person)?.usable.length);
  }

  nameOf(machineId: number): string {
    return this.d.store.getMachine(machineId)?.name ?? `machine ${machineId}`;
  }

  /** The machine as a turn is launched on it, or why it can't be any more. */
  launch(machineId: number, ticket: Pick<Ticket, 'project_id'> & { id?: number }, person: number | null, name?: string): { id: number; name: string } | Block {
    const refused = this.refuses(machineId, ticket, person, name);
    if (refused) return refused;
    const p = this.machines().find((m) => m.id === machineId)!;
    return p.block ?? { id: p.id, name: p.name };
  }

  /** "Runs on" choices for a person: each machine of theirs, with why it can't be picked. */
  choices(projectId: number, person: number | null): { id: number; name: string; why: string | null }[] {
    return this.d.store.listMachines().flatMap((m) => {
      if (!(this.d.lends(m) || m.owner_id === person)) return [];
      const why = m.owner_id !== person ? `only ${this.d.store.getUser(m.owner_id ?? -1)?.name ?? 'its owner'} can pick it` : (this.refuses(m.id, { project_id: projectId }, person, undefined, true)?.why ?? null);
      return [{ id: m.id, name: m.name, why }];
    });
  }
}
