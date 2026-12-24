// High-risk ships that go by themselves, and the hold that stops them (#2848; Cara, 2026-12-22: "everything autoships
// unless we are hitting certain thresholds of issues with deployments and then autoships are held until the deployment
// pipeline cleans up and tests are all happy and passing"). A scheme whose go threshold is `auto` (GO_FROM in
// public/shipping.js) ships a high-risk change with no card, but for the kinds that always ask (asksAnyway). While ships or
// main are in trouble its high-risk ships wait, armed (src/armed-handoff.ts, when 'healthy'), and go by themselves after.
// What vouches for its tests: a green run on main (last green), or, where GitHub runs none, the full check land.sh runs on
// each ship before main moves (shipCheck; ADR 0063).
import { ALWAYS_ASKS } from '../public/shipping.js';
import { HEAVY_WORKFLOW, type RedMark } from './ci-problems.ts';
import type { Project, Store, Ticket } from './db.ts';
import { ciReadKey, SWITCHED_KEY } from './db-keys.ts';
import { gitOut } from './git.ts';
import type { App } from './http.ts';
import type { Handoff } from './land.ts';
import { type GreenRun, LastGreen } from './last-green.ts';
import { pacificClock, pacificDay, pacificStamp } from './pacific.ts';
import { defaultBranch } from './release-targets.ts';
import { RISK_KINDS } from './risk-kinds.ts';
import { inPaths, pipelinePaths } from './ship-lane.ts';
import { offSkills } from './skills.ts';
import { ownRestartFailed, type RedFix, restartFailed } from './urgent-fixes.ts';

const MIN = 60_000;
/** Main red this long starts a hold. Over Nov 22 to Dec 21 the triggers would have held Citadel's ships 4% of the time. */
export const RED_HOLD_MS = 30 * MIN;
/** The newest deploy runs clean this long before a hold ends: the post-deploy watch's first check. */
export const CLEAN_MS = 20 * MIN;
/** GitHub unread this long (four polls of CI health) counts as trouble: nobody can say main is green. */
export const UNREAD_MS = 20 * MIN;
/** Readings still up a day after the deploy are the new normal: the watch's own last check is then too. The hold's line says so. */
export const WORSE_MAX_MS = 24 * 60 * MIN;
/** The one-time move to `auto` waits this long after boot: a deploy that fails its health check is rolled back by then, and older code reads `auto` as "nothing needs a go". */
export const SETTLED_MS = 10 * MIN;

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
  deploys?: Record<string, { at: number; tickets: number[] }>;
  worse?: Worse;
}
/** What a scheme's runs say of its test suite, kept at each read of CI health. */
interface Suite {
  /** The workflows its ship branches (land/...) run: its tests. None seen yet: every workflow counts as one. */
  files: string[];
  /** The suite is still running on main's newest commit. */
  going: boolean;
}
/** A confirmed rise: the deploy it followed (`at`), the readings, and the minions woken on it. */
export interface Worse {
  at: number;
  names: string[];
  tickets: number[];
}

const holdKey = (projectId: number) => `ship-hold:${projectId}`;
const suiteKey = (projectId: number) => `ship-suite:${projectId}`;
const checkKey = (projectId: number) => `ship-check:${projectId}`;
const troubleKey = (projectId: number) => `ship-trouble:${projectId}`;

/** "Held since 6:40 PM PST: tests are red on main. Ends when they pass." */
export function holdLine(h: Hold, now = Date.now()): string {
  const since = pacificDay(h.since) === pacificDay(now) ? pacificClock(h.since) : pacificStamp(h.since);
  return `Held since ${since}: ${h.why}. Ends ${h.ends}.`;
}

/**
 * The full check tools/land.sh, as `ref` has it, runs on every high-risk ship where nothing tests on GitHub; '' when it doesn't always:
 * no CHECK that does something, a CI gate, a workflow of the scheme's own, or lanes. The kit's land.sh has the defaults and
 * tools/land.local.sh the scheme's settings. Null: git couldn't say.
 * shortcut: reads plain assignments (the last one wins), and a scheme with lanes keeps asking; ask `land.sh --lane` for the change's lane if one with no CI wants it.
 */
export async function shipCheck(dir: string, ref: string): Promise<string | null> {
  const listed = (await gitOut(['ls-tree', '--name-only', ref, 'tools/', '.github/workflows/'], dir))?.split('\n');
  if (!listed) return null;
  if (listed.some((f) => f.startsWith('.github/workflows/') && !f.endsWith(`/${HEAVY_WORKFLOW}`))) return '';
  const set: Record<string, string> = {};
  for (const file of ['tools/land.sh', 'tools/land.local.sh']) {
    if (!listed.includes(file)) continue;
    const text = await gitOut(['show', `${ref}:${file}`], dir);
    if (text === null) return null;
    for (const [, name, value] of text.matchAll(/^[ \t]*(?:export[ \t]+)?(CHECK|CI_WORKFLOWS|CI_STATUS|LANES)=(.*)$/gm)) {
      if (file === 'tools/land.sh' && name in set) continue; // its defaults come first
      set[name] = value
        .replace(/\s+#.*$/, '')
        .replace(/^(['"])(.*)\1$/, '$2')
        .trim();
    }
  }
  return set.CI_WORKFLOWS || set.CI_STATUS || set.LANES || /^(true|:)$/.test(set.CHECK) ? '' : (set.CHECK ?? '');
}

/** The files a check command names ("cd app && node ../tools/typecheck.ts" names tools/typecheck.ts). */
const checkFiles = (check: string) => check.split(/[\s;&|()'"]+/).map((w) => w.replace(/^(\.\.?\/)+/, ''));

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
    this.d.store.setSetting(troubleKey(projectId), { ...t, deploys: ok ? rest : { ...rest, [name]: { at: had?.at ?? this.now(), tickets: [...new Set([...(had?.tickets ?? []), ...(ticket === null ? [] : [ticket])])] } } } satisfies Trouble);
  }

  /** tools/deploy.sh's report on this server, once per minion in the restart: one that came up clears the failure; a report with no restart says nothing of it. */
  deployReported(projectId: number, name: string, ticket: number, ok: boolean, text: string) {
    if (ok ? /^Deployed \S+: the server restarted/.test(text) : restartFailed(text)) this.deployEnded(projectId, name, ok, ownRestartFailed(text) ? ticket : null);
  }

  /** CI health read the scheme's runs, newest first; `tip` is main's newest commit. */
  sawRuns(projectId: number, tip: string | null, runs: GreenRun[]) {
    const { store } = this.d;
    const had = store.getSetting<Suite>(suiteKey(projectId));
    const files = [...new Set([...(had?.files ?? []), ...runs.filter((r) => r.head_branch?.startsWith('land/')).map((r) => r.file)])];
    const watch = store.getProject(projectId)?.ci_watch ?? '';
    const going = runs.some((r) => r.head_sha === tip && r.status !== 'completed' && inSuite(files, watch, r.file));
    if (had?.going !== going || had.files.length !== files.length) store.setSetting(suiteKey(projectId), { files, going } satisfies Suite);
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
    return !!t.worse?.tickets.includes(ticketId) || Object.values(t.deploys ?? {}).some((x) => x.tickets.includes(ticketId)) || this.d.redFixes().some((r) => r.project === projectId && r.ticket === ticketId);
  }

  /** What vouches for main's tests: a green run on record, or each ship's own check (as readCheck last saw it). Null: nothing, so high-risk ships ask. */
  private vouched(projectId: number): 'runs' | 'ships' | null {
    if (new LastGreen(this.d.store).get(projectId)) return 'runs';
    return this.d.store.getSetting<boolean>(checkKey(projectId)) ? 'ships' : null;
  }

  /** Read whether each ship here runs the full check, where no green run is on record; whether anything vouches for main's tests. */
  async readCheck(projectId: number): Promise<boolean> {
    const { store } = this.d;
    const was = this.vouched(projectId);
    if (was === 'runs') return true;
    const p = store.getProject(projectId);
    // Fast mode lets known reds through and tests main behind the ships, which gives it a last green of its own.
    let now = false;
    if (p?.repo_dir && p.land_mode !== 'fast') {
      const main = await defaultBranch(p.repo_dir);
      const check = main && (await shipCheck(p.repo_dir, main));
      if (check === null) return was !== null; // git's trouble, not the scheme's: as it was
      now = !!check;
    }
    if (now !== (was !== null)) {
      store.setSetting(checkKey(projectId), now);
      this.d.changed(projectId);
    }
    return now;
  }

  /** What holds the scheme's ships now. `held`: it is on hold already, so it ends only on green tests and a deploy that has run clean. */
  private cause(projectId: number, held: boolean, vouched: 'runs' | 'ships'): Omit<Hold, 'since'> | null {
    const { store } = this.d;
    const now = this.now();
    // Where each ship runs the tests itself, GitHub has nothing to say of them: neither its reds nor going unread holds.
    const marks = vouched === 'runs' ? Object.values(store.getSetting<Record<string, RedMark>>(`ci-health:red:${projectId}`) ?? {}) : [];
    const suite = store.getSetting<Suite>(suiteKey(projectId));
    const watch = store.getProject(projectId)?.ci_watch ?? '';
    const reds = [...marks.filter((m) => inSuite(suite?.files ?? [], watch, m.file)).map((m) => m.told ?? Date.parse(m.at)), ...this.d.fastReds(projectId).map((r) => r.at)];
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
      if (worse.length) return { why: `${worse.join(' and ')} went up after a deploy`, ends: `when they are back down, or ${pacificStamp(t.worse.at + WORSE_MAX_MS)} at the latest` };
    }
    if (t.worse) store.setSetting(troubleKey(projectId), { deploys: t.deploys } satisfies Trouble);
    // A server just started hasn't read GitHub yet: that starts no hold, but it ends none either.
    if (vouched === 'runs' && now - Math.max(store.getSetting<number>(ciReadKey(projectId)) ?? 0, held ? 0 : this.d.bootAt) >= UNREAD_MS) return { why: "GitHub can't be read, so nobody can say main's tests pass", ends: 'when it can' };
    if (held && suite?.going) return { why: "main's newest commit is still being tested", ends: 'when its tests pass' };
    if (held && server && now - server.newest < CLEAN_MS) return { why: 'the trouble is fixed, and the newest deploy is proving itself', ends: `at ${pacificClock(server.newest + CLEAN_MS)} if it runs clean` };
    return null;
  }

  /** The scheme's hold as of now, kept: it starts, changes and ends here. One note as it starts, none per ship. */
  check(projectId: number): Hold | null {
    const { store } = this.d;
    const had = store.getSetting<Hold>(holdKey(projectId));
    // With nothing to vouch for its tests its high-risk ships ask anyway (asksAnyway).
    const vouched = this.vouched(projectId);
    const cause = vouched && this.cause(projectId, !!had, vouched);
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
    if (!had)
      this.d.tell(
        projectId,
        `(nothing to do) High-risk ships wait. ${holdLine(hold, this.now())} Low and medium ones ship as usual, and so does a fix for the trouble (hand_off_land's outage: true when the server doesn't know it is one). Held ships go by themselves after, in order; a person can press Ship now on the Releases page.`,
      );
    return hold;
  }

  /**
   * What the Releases page and Minion rules say of a scheme; null when its high-risk ships always ask.
   * `watched`: its deploys' errors, stalls and failed turns count too (the scheme whose code this server runs). `ownTests`:
   * each ship runs the tests itself, so no test run on GitHub holds anything, and a change to the test script asks. `state` is drawn beside `line`.
   */
  view(projectId: number): { state: 'healthy' | 'held' | 'asking'; line: string; watched?: true; ownTests?: true } | null {
    if (this.d.store.getProject(projectId)?.go_from !== 'auto') return null;
    const vouched = this.vouched(projectId);
    const extra = { ...(this.d.server(projectId) && { watched: true as const }), ...(vouched === 'ships' && { ownTests: true as const }) };
    if (!vouched) return { ...extra, state: 'asking', line: "No passing test run on main is on record yet, and a ship here doesn't always run the full tests itself. It starts by itself once either is true." };
    const hold = this.d.store.getSetting<Hold>(holdKey(projectId));
    return hold ? { ...extra, state: 'held', line: holdLine(hold, this.now()) } : { ...extra, state: 'healthy', line: vouched === 'runs' ? 'Tests pass on main and deploys work.' : 'Deploys work, and each ship runs the tests itself and stops if they fail.' };
  }

  /** Once, when the release that brings it has settled: every scheme that asked on high risk moves to `auto`, and hears what changed. */
  switchOver() {
    const { store } = this.d;
    if (this.now() - this.d.bootAt < SETTLED_MS || store.getSetting(SWITCHED_KEY)) return;
    for (const id of store.shipByItself()) {
      const asking = this.view(id)?.state === 'asking' ? ' This scheme has no passing test run on main on record, so it keeps asking until its first one.' : '';
      this.d.tell(
        id,
        `(nothing to do) High-risk changes here now ship by themselves while tests pass on main and deploys work (Cara, 2026-12-22, for every scheme that asked on high risk). They wait while either is in trouble, and go once it clears. ${ALWAYS_ASKS} always ask.${asking} A member can switch back under Orders, Minion rules, "A person's go".`,
      );
    }
    store.setSetting(SWITCHED_KEY, this.now());
  }
}

/** Whether a workflow file is one of the scheme's tests: its ship branches run it, or its members said to watch it (ci_watch). A flake proof is its own change's. */
const inSuite = (files: string[], watch: string, file: string | undefined) => file !== 'flake-proof.yml' && (!files.length || !file || files.includes(file) || watch.split('\n').some((w) => w.trim() === file));

/** The paths of CLAUDE.md's "High risk by file" line, up to its first full stop (what follows is judged by what it does); a folder ends in /. */
export function riskFiles(claudeMd: string): string[] {
  const line = /\*\*High risk by file[^*]*\*\*([^]*?)(?:\.\s|\n- |\n\n|$)/.exec(claudeMd)?.[1] ?? '';
  return [...line.matchAll(/`([^`\s]+)`/g)].map((m) => m[1]).filter((p) => /[/.]/.test(p));
}

/** How changes ship, in every scheme the kit set up; one with a tools/pipeline-files.txt lists the rest. */
const SHIP_FILES = ['tools/land.sh', 'tools/land.local.sh', 'tools/land/', 'tools/deploy.sh', 'tools/guard.sh', '.githooks/'];

/** Whether the scheme's high-risk changes ship with nobody asked: `auto`, through Citadel, with the self-review that labels them (as shippingLine in prompts.ts). */
export const shipsByItself = (p: Project): boolean => p.go_from === 'auto' && p.ship_path === 'citadel' && !offSkills(p).includes('self-review');

/** Why this high-risk change waits for a person's go whatever the scheme's health, or null when it may ship by itself. */
export async function asksAnyway(app: App, ticket: Ticket, kind: unknown): Promise<string | null> {
  if (!app.shipHolds || !(await app.shipHolds.readCheck(ticket.project_id))) return "this scheme has no passing test run on main on record, and its ships don't always run the full tests themselves";
  if (typeof kind !== 'string' || !Object.hasOwn(RISK_KINDS, kind)) return `it doesn't say what kind of risk it is (risk_kind: ${Object.keys(RISK_KINDS).join(', ')})`;
  const always = RISK_KINDS[kind];
  if (always) return always;
  // Main's own files, so a branch can't take one off a list.
  const main = (await defaultBranch(ticket.cwd!)) ?? 'main';
  const changed = await gitOut(['diff', '--name-only', '--no-renames', `${main}...HEAD`], ticket.cwd!);
  if (changed === null) return "git couldn't read which files it changes";
  const files = changed.split('\n');
  const onMain = async (path: string) => (await gitOut(['show', `${main}:${path}`], ticket.cwd!)) ?? '';
  // The ship scripts ask in every scheme, so a held ship never sits on the pipeline lane.
  const scripts = [...SHIP_FILES, ...pipelinePaths(await onMain('tools/pipeline-files.txt'))];
  const ship = files.find((f) => inPaths(f, scripts));
  if (ship) return `it changes ${ship}, part of how changes ship`;
  if (!new LastGreen(app.store).get(ticket.project_id)) {
    // The branch's own land.sh is what runs, and its check vouches only while it is the check main has.
    const [check, mains] = await Promise.all([shipCheck(ticket.cwd!, 'HEAD'), shipCheck(ticket.cwd!, main)]);
    if (check === null || mains === null) return "git couldn't read the test check its ship runs";
    const workflow = files.find((f) => f.startsWith('.github/workflows/'));
    if (!check && workflow) return `it changes ${workflow}, and a scheme that tests on GitHub needs a passing run on main first`;
    if (!check || check !== mains) return "your branch's tools/land.sh doesn't run the full check main's does (rebase onto main and hand it off again)";
    // The server can't tell a stricter script from an emptied one.
    const named = checkFiles(check);
    const own = files.find((f) => named.some((n) => n && (f === n || f.endsWith(`/${n}`))));
    if (own) return `it changes ${own}, part of the test check that vouches for this scheme's ships`;
  }
  // Another scheme's list names app code Cara didn't ask to always wait.
  if (!app.shipHolds.ownCode(ticket.project_id)) return null;
  const listed = riskFiles(await onMain('CLAUDE.md'));
  if (!listed.length) return 'main\'s CLAUDE.md has no "High risk by file" list to check it against';
  const hit = files.find((f) => inPaths(f, listed));
  return hit ? `it changes ${hit}, which CLAUDE.md lists as high risk by file` : null;
}

/** The hold that stops this checked hand-off now, or null: only a high-risk one nobody gave a go for waits, and never a fix for the trouble itself. */
export function shipHold(app: App, ticket: Ticket, h: Handoff): Hold | null {
  if (!h.reason.includes(AUTO_LINE) || h.fix || h.outage) return null;
  const hold = app.shipHolds?.check(ticket.project_id) ?? null;
  return hold && !app.shipHolds!.fixing(ticket.project_id, ticket.id) ? hold : null;
}
