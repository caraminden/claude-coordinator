// High-risk ships that go by themselves, and the hold that stops them (#2848; Cara, 2026-12-22: "everything autoships
// unless we are hitting certain thresholds of issues with deployments and then autoships are held until the deployment
// pipeline cleans up and tests are all happy and passing"). A scheme whose go threshold is `auto` (GO_FROM in
// public/shipping.js) ships a high-risk change with no card, but for the kinds that always ask (asksAnyway). While ships or
// main are in trouble its high-risk ships wait, armed (src/armed-handoff.ts, when 'healthy'), and go by themselves after.
import { ALWAYS_ASKS } from '../public/shipping.js';
import type { RedMark } from './ci-problems.ts';
import type { Store, Ticket } from './db.ts';
import { ciReadKey, SWITCHED_KEY } from './db-keys.ts';
import { gitOut } from './git.ts';
import type { App } from './http.ts';
import type { Handoff } from './land.ts';
import { LastGreen } from './last-green.ts';
import { pacificClock, pacificDay, pacificStamp } from './pacific.ts';
import { defaultBranch } from './release-targets.ts';
import type { RedFix } from './urgent-fixes.ts';

const MIN = 60_000;
/** Main red this long starts a hold. Over Nov 22 to Dec 21 the triggers would have held Citadel's ships 4% of the time. */
export const RED_HOLD_MS = 30 * MIN;
/** The newest deploy runs clean this long before a hold ends: the post-deploy watch's first check. */
export const CLEAN_MS = 20 * MIN;
/** GitHub unread this long (four polls of CI health) counts as trouble: nobody can say main is green. */
export const UNREAD_MS = 20 * MIN;
/** Readings still up a day after the deploy are the new normal: the watch's own last check is then too. */
export const WORSE_MAX_MS = 24 * 60 * MIN;

/** What a high-risk change is, as its self-review names it (hand_off_land's risk_kind); a string: it always asks, as that. */
export const RISK_KINDS = {
  data: 'it deletes or moves saved data',
  ship: 'it changes the ship, deploy or restart code',
  signin: 'it changes sign-in',
  access: 'it changes who can see what, or whose login a turn runs on',
  guards: 'it changes the tripwire or the push guards',
  other: null,
} as const;

/** On the shipped line of a high-risk change nobody was asked about; its hand-off is known by it too (land.ts keeps `reason`). */
export const AUTO_LINE = 'Shipped by itself: nobody was asked';

/** Why a scheme's high-risk ships wait, since when, and what ends it. */
export interface Hold {
  since: number;
  /** "tests are red on main". */
  why: string;
  /** "when they pass". */
  ends: string;
}

/** Trouble CI health doesn't keep: deploys that failed, by target, and a rise the post-deploy watch confirmed. */
interface Trouble {
  deploys?: Record<string, { at: number; ticket: number | null }>;
  worse?: Worse;
}
/** A confirmed rise: the deploy it followed (`at`), the readings, and the minions woken on it. */
export interface Worse {
  at: number;
  names: string[];
  tickets: number[];
}

const holdKey = (projectId: number) => `ship-hold:${projectId}`;
const troubleKey = (projectId: number) => `ship-trouble:${projectId}`;

/** "Held since 6:40 PM PST: tests are red on main. Ends when they pass." */
export function holdLine(h: Hold, now = Date.now()): string {
  const since = pacificDay(h.since) === pacificDay(now) ? pacificClock(h.since) : pacificStamp(h.since);
  return `Held since ${since}: ${h.why}. Ends ${h.ends}.`;
}

export interface HoldDeps {
  store: Store;
  /** The reds on main a scheme's fast mode or quick train pinned: when each began. */
  fastReds(projectId: number): { at: number }[];
  /** The minions fixing a red on main. */
  redFixes(): Pick<RedFix, 'project' | 'ticket'>[];
  /** For the scheme whose code this server runs: when its newest deploy went live, and which of `names` are still worse than before the deploy at `at`. Null elsewhere. */
  server(projectId: number): { newest: number; worse(at: number, names: string[]): string[] } | null;
  bootAt: number;
  now?: () => number;
  /** The hold started, changed or ended: the pages look again. */
  changed(projectId: number): void;
  /** Held mail to the scheme's Taskmaster. */
  tell(projectId: number, text: string): void;
}

export class ShipHolds {
  private d: HoldDeps;
  constructor(d: HoldDeps) {
    this.d = d;
  }

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  private trouble(projectId: number): Trouble {
    return this.d.store.getSetting<Trouble>(troubleKey(projectId)) ?? {};
  }

  /** A deploy of `name` ended. One that failed or rolled back is trouble until a deploy of it works. */
  deployEnded(projectId: number, name: string, ok: boolean, ticket: number | null) {
    const t = this.trouble(projectId);
    const { [name]: had, ...rest } = t.deploys ?? {};
    if (ok && !had) return;
    this.d.store.setSetting(troubleKey(projectId), { ...t, deploys: ok ? rest : { ...rest, [name]: { at: had?.at ?? this.now(), ticket } } } satisfies Trouble);
  }

  /** tools/deploy.sh's report on this server: a restart that worked clears its failure; "Nothing to deploy" says nothing of it. */
  deployReported(projectId: number, name: string, ticket: number, ok: boolean, text: string) {
    if (!ok || text.startsWith('Deployed ')) this.deployEnded(projectId, name, ok, ticket);
  }

  /** The post-deploy watch confirmed a rise: its readings name a file the deploy touched, or it held over a second window. */
  gotWorse(projectId: number, worse: Worse) {
    this.d.store.setSetting(troubleKey(projectId), { ...this.trouble(projectId), worse } satisfies Trouble);
  }

  /** Whether the scheme's code is what this server runs. */
  ownCode(projectId: number): boolean {
    return !!this.d.server(projectId);
  }

  /** Whether this minion's change is the way out of the trouble, so its ship goes through the hold. */
  fixing(projectId: number, ticketId: number): boolean {
    const t = this.trouble(projectId);
    return !!t.worse?.tickets.includes(ticketId) || Object.values(t.deploys ?? {}).some((x) => x.ticket === ticketId) || this.d.redFixes().some((r) => r.project === projectId && r.ticket === ticketId);
  }

  /** What holds the scheme's ships now. `held`: it is on hold already, so it ends only on green tests and a deploy that has run clean. */
  private cause(projectId: number, held: boolean): Omit<Hold, 'since'> | null {
    const { store } = this.d;
    const now = this.now();
    const marks = Object.values(store.getSetting<Record<string, RedMark>>(`ci-health:red:${projectId}`) ?? {});
    // A flake proof's red is its own change's, dispatched for it, not main's tests.
    const reds = [...marks.filter((m) => m.file !== 'flake-proof.yml').map((m) => m.told ?? Date.parse(m.at)), ...this.d.fastReds(projectId).map((r) => r.at)];
    if (reds.some((at) => held || now - at >= RED_HOLD_MS)) return { why: 'tests are red on main', ends: 'when they pass' };
    const t = this.trouble(projectId);
    const failed = Object.keys(t.deploys ?? {});
    if (failed.length) return { why: `the last deploy of ${failed.join(' and ')} failed`, ends: 'when a deploy of it works' };
    const back = Object.keys(new LastGreen(store).pins()).filter((k) => k.startsWith(`${projectId}/`));
    if (back.length) return { why: `${back.map((k) => k.slice(k.indexOf('/') + 1).replace(/^app:/, '')).join(' and ')} was rolled back`, ends: 'when its fix is live' };
    const server = this.d.server(projectId);
    if (t.worse && server && now - t.worse.at < WORSE_MAX_MS) {
      const settling = now - server.newest < CLEAN_MS;
      const worse = settling ? t.worse.names : server.worse(t.worse.at, t.worse.names);
      if (worse.length) return { why: `${worse.join(' and ')} went up after a deploy`, ends: 'when they are back down' };
    }
    if (t.worse) store.setSetting(troubleKey(projectId), { deploys: t.deploys } satisfies Trouble);
    if (now - Math.max(store.getSetting<number>(ciReadKey(projectId)) ?? 0, this.d.bootAt) >= UNREAD_MS) return { why: "GitHub can't be read, so nobody can say main's tests pass", ends: 'when it can' };
    if (held && server && now - server.newest < CLEAN_MS) return { why: 'the trouble is fixed, and the newest deploy is proving itself', ends: `at ${pacificClock(server.newest + CLEAN_MS)} if it runs clean` };
    return null;
  }

  /** The scheme's hold as of now, kept: it starts, changes and ends here. One note as it starts, none per ship. */
  check(projectId: number): Hold | null {
    const { store } = this.d;
    const had = store.getSetting<Hold>(holdKey(projectId));
    const cause = this.cause(projectId, !!had);
    if (!cause) {
      if (had) {
        store.deleteSetting(holdKey(projectId));
        this.d.changed(projectId);
      }
      return null;
    }
    const hold: Hold = { since: had?.since ?? this.now(), ...cause };
    if (had && had.why === hold.why && had.ends === hold.ends) return had;
    store.setSetting(holdKey(projectId), hold);
    this.d.changed(projectId);
    if (!had) this.d.tell(projectId, `(nothing to do) High-risk ships wait. ${holdLine(hold, this.now())} Low and medium ones ship as usual, and so does a fix for the trouble. Held ships go by themselves after, in order; a person can press Ship now on the Releases page.`);
    return hold;
  }

  /** What the Releases page and Minion rules say of a scheme; null when its high-risk ships always ask. */
  view(projectId: number): { state: 'healthy' | 'held' | 'asking'; line: string } | null {
    if (this.d.store.getProject(projectId)?.go_from !== 'auto') return null;
    if (!new LastGreen(this.d.store).get(projectId)) return { state: 'asking', line: 'Still asking: no passing test run on main is on record yet. It starts by itself at the first one.' };
    const hold = this.d.store.getSetting<Hold>(holdKey(projectId));
    return hold ? { state: 'held', line: holdLine(hold, this.now()) } : { state: 'healthy', line: 'Healthy: tests pass on main and deploys work.' };
  }

  /** Once after schema 147: each scheme it moved hears what changed. */
  tellSwitched() {
    const { store } = this.d;
    for (const id of store.getSetting<number[]>(SWITCHED_KEY) ?? []) {
      const asking = this.view(id)?.state === 'asking' ? ' This scheme has no passing test run on main on record, so it keeps asking until its first one.' : '';
      this.d.tell(
        id,
        `(nothing to do) High-risk changes here now ship by themselves while tests pass on main and deploys work (Cara, 2026-12-22, for every scheme that asked on high risk). They wait while either is in trouble, and go once it clears. ${ALWAYS_ASKS} always ask.${asking} A member can switch back under Orders, Minion rules, "A person's go".`,
      );
    }
    store.deleteSetting(SWITCHED_KEY);
  }
}

/** The paths of CLAUDE.md's "High risk by file" line, up to its first full stop (what follows is judged by what it does); a folder ends in /. */
export function riskFiles(claudeMd: string): string[] {
  const line = /\*\*High risk by file[^*]*\*\*([^]*?)(?:\.\s|\n- |\n\n|$)/.exec(claudeMd)?.[1] ?? '';
  return [...line.matchAll(/`([^`\s]+)`/g)].map((m) => m[1]).filter((p) => /[/.]/.test(p));
}

/** Why this high-risk change waits for a person's go whatever the scheme's health, or null when it may ship by itself. */
export async function asksAnyway(app: App, ticket: Ticket, kind: unknown): Promise<string | null> {
  if (!app.shipHolds || !new LastGreen(app.store).get(ticket.project_id)) return 'this scheme has no passing test run on main on record';
  if (typeof kind !== 'string' || !Object.hasOwn(RISK_KINDS, kind)) return `it doesn't say what kind of risk it is (risk_kind: ${Object.keys(RISK_KINDS).join(', ')})`;
  const always = RISK_KINDS[kind as keyof typeof RISK_KINDS];
  if (always) return always;
  // Another scheme's list names app code Cara didn't ask to always wait.
  if (!app.shipHolds.ownCode(ticket.project_id)) return null;
  // Main's own list, so a branch can't take a file off it.
  const main = (await defaultBranch(ticket.cwd!)) ?? 'main';
  const files = await gitOut(['diff', '--name-only', '--no-renames', `${main}...HEAD`], ticket.cwd!);
  if (files === null) return "git couldn't read which files it changes";
  const listed = riskFiles((await gitOut(['show', `${main}:CLAUDE.md`], ticket.cwd!)) ?? '');
  const hit = files.split('\n').find((f) => listed.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p)));
  return hit ? `it changes ${hit}, which CLAUDE.md lists as high risk by file` : null;
}

/** The hold that stops this checked hand-off now, or null: only a high-risk one nobody gave a go for waits, and never a fix for the trouble itself. */
export function shipHold(app: App, ticket: Ticket, h: Handoff): Hold | null {
  if (!h.reason.includes(AUTO_LINE) || h.fix || h.outage) return null;
  const hold = app.shipHolds?.check(ticket.project_id) ?? null;
  return hold && !app.shipHolds!.fixing(ticket.project_id, ticket.id) ? hold : null;
}
