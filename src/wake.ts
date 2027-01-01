// wake_when_live: minions waiting on someone else's deploy hear once it is live, instead of relying
// on the Taskmaster to remember. The server checks the waiters when it starts (a restart) and when it
// reloads its front end (a front-end-only deploy, which doesn't restart).
// Chained minions (create_ticket's start_after) use the same check: one is created sealed, with its
// brief held until the minion it follows has its work live (or merged); also checked when a minion
// is dismissed. With the server's outbox a chain is a `chain` row (ADR 0021, step 3, #1389): the check
// meets it, and the outbox starts the minion on its lane (chainedStep).
// In a scheme whose code this server doesn't run (Delve), nothing deploys here, so live means merged
// on that scheme's main, for chains and commit waiters alike: checked whenever chains are.
// Merged also counts a pull request merged on GitHub (#229): a squash or rebase merge leaves none of
// the branch's commits on main, so there the PR's merge commit stands in for them.
// And a commit counts by its change (#261): one landed from another branch, cherry-picked or rebased
// with a new hash, the way one minion lands another's work. A branch with no commits of its own never
// counts as work in: it is on main trivially.
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { buildRefOf, lastMade, madeCommits } from './branch.ts';
import { CloudPool } from './cloud-pool.ts';
import { buildOwnerKey, type Project, type Store, type Ticket } from './db.ts';
import { HttpError } from './http.ts';
import { scoped } from './read-scope.ts';
import type { Delivery, DeliveryState, NewDelivery } from './db/deliveries.ts';
import { githubRepo } from './github.ts';
import { defaultBranch } from './release-targets.ts';
import { deliveriesOf, deliveryOf, HELD_CLOSED, type Outbox, type Outcome, span } from './outbox.ts';
import type { Runner } from './runner.ts';
import { asEnv, type GithubEnv } from './scheme-repo.ts';
import { catchUpTicketDir } from './workspace.ts';
import { ZONE, pacificWeekday } from './pacific.ts';
import { thrown } from './thrown.ts';
import { COMMAND_MS } from './exec.ts';
import { execFile } from './program-thread.ts';

const run = promisify(execFile);
/** A PR lookup's answer: tests' stand-ins answer at once. */
type Maybe<T> = T | Promise<T>;

/** A note a minion queued for another scheme's Taskmaster or a minion of its own scheme (relay_when_live), sent once `commit` is live. */
export interface Relay {
  id: number;
  /** The id of the minion that queued it. */
  ticket: number;
  /** Where it goes: held mail for a scheme's Taskmaster (`scheme` is its name), or for a minion (#number). */
  to: { scheme: string; taskmaster: number } | { minion: number; number: number };
  text: string;
  commit: string;
  /** Minions of its scheme whose work must be live too (relay_when_live's `after`), with follow()'s base and since for each. */
  after?: RelayAfter[];
  /** A killed server left it half sent: the copy delivered now says it may repeat (set by the outbox). */
  repeat?: true;
}

/** One minion a relay also waits on: its work live, as a start_after chain on it sees it. */
export type RelayAfter = { after: number; number: number; base: string | null; since: number };

/** Relays split into runs from one minion with the same text and commit, in order: they share their Taskmaster notes. */
export function groupRelays(rs: Relay[]): Relay[][] {
  const groups = new Map<string, Relay[]>();
  for (const r of rs) {
    const key = JSON.stringify([r.ticket, r.commit, r.text]);
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups.values()];
}

/** Where relays go, for a note: minion numbers as ranges ("#579–#586", "#3, #5–#7"), then scheme names. */
export function relayDests(rs: Relay[]): string {
  const nums = [...new Set(rs.flatMap((r) => ('minion' in r.to ? [r.to.number] : [])))].sort((a, b) => a - b);
  const runs: string[] = [];
  for (let i = 0; i < nums.length; ) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
    runs.push(
      j - i >= 2
        ? `#${nums[i]}–#${nums[j]}`
        : nums
            .slice(i, j + 1)
            .map((n) => `#${n}`)
            .join(', '),
    );
    i = j + 1;
  }
  return [...runs, ...new Set(rs.flatMap((r) => ('scheme' in r.to ? [r.to.scheme] : [])))].join(', ');
}

/** A minion waiting for a commit to be live, or (commit null) for the next deploy after `since`. */
export interface Waiter {
  ticket: number;
  commit: string | null;
  reason: string;
  /** The commit the server ran when the waiter was set; a no-commit waiter wakes once that changes. */
  since: string | null;
  /** Its wake is a machine's notice of success (a handed-off land now live, #942), which runs at low effort (#951). */
  light?: true;
}

/** How people read a chain's `when` (Cara, 2026-11-19: "Land"): "#3's work has landed", "... is merged into Build 4" for a feeder (whose merged means in its build), or "... is live". */
export const chainIs = (when: Chain['when'], build?: number | null, owner = false) => (when !== 'merged' ? 'is live' : build && owner ? `waits for Plot ${build} to ship` : build ? `is merged into Plot ${build}` : 'has shipped');

/** A minion created sealed, whose brief is held until minion `after`'s work is live or merged. */
export interface Chain {
  ticket: number;
  /** The id (not number) of the minion it follows. */
  after: number;
  when: 'live' | 'merged';
  /** Its first message, and who wrote it. */
  message: string;
  from: string;
  /** The followed minion's branch tip when the chain was set, if that was already on main: no work of its own yet. */
  base: string | null;
  /** When the chain was set (unix seconds, from follow()): with base, only commits after this count; none if unset (set before #126). */
  since?: number;
  /** People were told the followed minion was dismissed without shipping; kept, in case it ships after all. */
  held?: boolean;
  /** The check found its leader's work in (not Start now before then): its brief points at the leader's last reply (leaderLine). */
  met?: boolean;
  /** Its outbox row (a `chain` delivery), once chains live there: a start of it finishes that row (LiveWaiters.done). */
  id?: number;
}

/** A merged pull request: the commit it was opened at (its head) and the one main got (its merge commit). */
export interface PrMerge {
  number: number;
  head: string;
  commit: string | null;
  /** The branch it merged into, when the answer names it. */
  base?: string;
}

/** Asks GitHub about merged pull requests in a scheme's repo; tests swap in their own. */
export interface PrLookup {
  /** The newest PR opened from `branch` (whose tip is `tip`), if it is merged. */
  branch(repo: string, branch: string, tip: string): Maybe<PrMerge | null>;
  /** A merged PR that contains `commit`. */
  commit(repo: string, commit: string): Maybe<PrMerge | null>;
  /** Whether `branch` has a pull request open. */
  open?(repo: string, branch: string): Maybe<boolean>;
  /** Drop the remembered "not merged" answers: a PR was just seen merged. */
  forget?(): void;
}

/** The answer of `gh pr list --json number,state,headRefOid,mergeCommit,baseRefName`, newest first: its first PR if merged. */
export function mergedPr(list: { number: number; state: string; headRefOid: string; mergeCommit?: { oid: string } | null; baseRefName?: string }[]): PrMerge | null {
  const pr = list[0];
  return pr?.state === 'MERGED' ? { number: pr.number, head: pr.headRefOid, commit: pr.mergeCommit?.oid ?? null, ...(pr.baseRefName ? { base: pr.baseRefName } : {}) } : null;
}

/** The answer of GitHub's "pull requests of a commit" API: a merged one, if any. */
export function mergedPrOf(list: { number: number; merged_at: string | null; head: { sha: string }; merge_commit_sha: string | null }[]): PrMerge | null {
  const pr = list.find((p) => p.merged_at);
  return pr ? { number: pr.number, head: pr.head.sha, commit: pr.merge_commit_sha } : null;
}

// A PR that wasn't merged is asked about again after this long; a merged one is remembered.
const UNMERGED_MS = 60_000;

/**
 * PR lookups through the gh CLI, for repos whose origin is on GitHub. Each is cached: a call takes
 * about half a second, and checks run at restarts, reloads and dismissals. `as` gives
 * a repo's GitHub login (#321: its scheme owner's, since a private repo may let no one else read it).
 */
export function githubPrs(as: (repo: string) => GithubEnv = () => undefined, missing?: { has(key: string): boolean; add(key: string): void }): PrLookup {
  const merged = new Map<string, PrMerge>();
  const unmerged = new Map<string, number>();
  // Counts forget()s: an answer asked for before one is too old to remember as "not merged".
  let forgets = 0;
  const ask = async <T>(repo: string, key: string, args: string[], parse: (json: T) => PrMerge | null): Promise<PrMerge | null> => {
    const hit = merged.get(key);
    if (hit) return hit;
    if ((unmerged.get(key) ?? 0) > Date.now() || missing?.has(key) || !githubRepo((await git(repo, ['remote', 'get-url', 'origin'])) ?? '')) return null;
    let pr: PrMerge | null = null;
    const asked = forgets;
    try {
      pr = parse(JSON.parse((await run('gh', args, { cwd: repo, env: asEnv(as(repo)), encoding: 'utf8', timeout: 8_000 })).stdout));
    } catch (err) {
      // GitHub doesn't have the commit (a branch commit rebased away and never pushed): asking again can't help, even after a restart (#1454).
      if (/No commit found/.test(String(thrown(err).stderr ?? ''))) {
        missing?.add(key);
        return null;
      }
      console.error(`Asking GitHub about ${key.split('\0').slice(1).join(' ')} failed:`, String(thrown(err).stderr ?? '').trim() || thrown(err).message);
    }
    if (pr) merged.set(key, pr);
    else if (asked === forgets) unmerged.set(key, Date.now() + UNMERGED_MS);
    return pr;
  };
  return {
    // Keyed by the tip too: a new commit on the branch may mean a new PR.
    branch: (repo, branch, tip) => ask(repo, `${repo}\0${branch}\0${tip}`, ['pr', 'list', '--head', branch, '--state', 'all', '--limit', '1', '--json', 'number,state,headRefOid,mergeCommit,baseRefName'], mergedPr),
    commit: (repo, commit) => ask(repo, `${repo}\0${commit}`, ['api', `repos/{owner}/{repo}/commits/${commit}/pulls`], mergedPrOf),
    open: async (repo, branch) => {
      if (!githubRepo((await git(repo, ['remote', 'get-url', 'origin'])) ?? '')) return false;
      return JSON.parse((await run('gh', ['pr', 'list', '--head', branch, '--state', 'open', '--limit', '1', '--json', 'number'], { cwd: repo, env: asEnv(as(repo)), encoding: 'utf8', timeout: 8_000 })).stdout).length > 0;
    },
    forget: () => {
      forgets++;
      unmerged.clear();
    },
  };
}

/** Commits GitHub said it hasn't got (#1454), kept a day across restarts: a branch commit rebased away is asked about once a day, not at every check, and one pushed later is found by the next day. */
export function missingCommits(store: Store, now = () => Date.now()): { has(key: string): boolean; add(key: string): void } {
  const KEY = 'github-missing-commits';
  const read = () => Object.fromEntries(Object.entries(store.getSetting<Record<string, number>>(KEY) ?? {}).filter(([, until]) => until > now()));
  return {
    has: (key) => key in read(),
    add: (key) => store.setSetting(KEY, Object.fromEntries(Object.entries({ ...read(), [key]: now() + 86_400_000 }).slice(-500))),
  };
}

/** All waiters, in the settings table so they outlive the restart they wait for. */
const KEY = 'wake-when-live';
const CHAINS = 'chained-minions';
/** A chain row's held reason: its leader was dismissed without its work shipping (people were told once). */
const HELD_LEADER = 'leader dismissed unshipped';
/** Why a chain row's start runs, when no check gave a reason: a Start now or Unseal a restart cut short. */
const RESTARTED_WHY = 'Its start was cut short by a server restart';
const RELAYS = 'relay-when-live';

// Never execFileSync here (#526): a check runs dozens of these, and the server answered nobody until they ended.
async function git(dir: string, args: string[]): Promise<string | null> {
  try {
    // A patch-id log over a long-lived branch's span can pass the 1 MB default.
    return (await run('git', args, { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: COMMAND_MS })).stdout.trim();
  } catch {
    return null;
  }
}

/** The last-good commit while `head`, which the checkout `dir` runs, is a deploy's that hasn't settled (null: not known yet); else `head`. Only a checkout deploy.sh deploys to has a cc-deploy folder. */
async function lastGood(dir: string, head: string | null): Promise<string | null> {
  const own = await git(dir, ['rev-parse', '--absolute-git-dir']);
  if (head && !own && (await stat(join(dir, '.git')).catch(() => null))) return null; // git failed: not known, asked again
  if (!head || !own || !(await stat(join(own, 'cc-deploy')).catch(() => null))) return head;
  const good = await git(dir, ['rev-parse', '-q', '--verify', 'last-good^{commit}']);
  if (!good) return (await git(dir, ['tag', '-l', 'last-good'])) === '' ? head : null; // no tag yet, or git failed
  if (good === head) return head;
  // A commit from before last-good is a roll back on trial (#1271): not known until deploy.sh tags it, as one that fails goes back.
  return (await git(dir, ['merge-base', '--is-ancestor', head, good])) !== null ? null : good;
}

/**
 * The commit of `ref` by which `tip`'s work is in it, or null: `tip` when `ref` contains it, else the
 * newest commit of `ref` with the same change as one of tip's own commits, once every one of those
 * has its twin there (landed from another branch with new hashes). Merge commits aren't work.
 * shortcut: a squash outside a PR, or a pick that resolved a conflict, changes the patch and isn't seen; the dependency's merged PR or its dismissal covers most of those.
 */
export async function within(repo: string, ref: string, tip: string): Promise<string | null> {
  if ((await git(repo, ['merge-base', '--is-ancestor', tip, ref])) !== null) return tip;
  // Each side's commits that change something, as '=' (has a twin) or '+' and the hash: empty commits all share one patch id.
  const marks = async (side: string) =>
    ((await git(repo, ['log', '--cherry-mark', side, '--no-merges', '--topo-order', '--raw', '--format=%x00%m%H', `${ref}...${tip}`])) ?? '')
      .split('\0')
      .filter((c) => c.includes('\n:'))
      .map((c) => c.slice(0, c.indexOf('\n')));
  const own = await marks('--right-only');
  if (!own.length || own.some((m) => !m.startsWith('='))) return null;
  return (await marks('--left-only')).find((m) => m.startsWith('='))?.slice(1) ?? null;
}

/**
 * A red's fix minion (#1074): its branch's tip once commits it made since `since` (unix seconds) are in `sha` (the
 * default branch's tip on GitHub), by hash or as patch twins after a rebase; else null, as for a minion with no commits
 * of its own, or a tip that only caught up to main.
 */
export async function fixShipped(repo: string, branch: string, since: number, sha: string): Promise<string | null> {
  if (!(await madeCommits(repo, branch, since))) return null;
  const tip = await git(repo, ['rev-parse', '-q', '--verify', `refs/heads/${branch}^{commit}`]);
  return tip && (await within(repo, sha, tip)) ? tip : null;
}

/**
 * #1491: the commits on `branch` (the clone's own, and its origin copy where there is one) made since `since` (ms) that touch
 * one of `files`, newest first, at most 10, each with its subject and the files of `files` it touched.
 */
export async function touchedSince(repo: string, branch: string, files: string[], since: number): Promise<{ sha: string; subject: string; files: string[] }[]> {
  const refs: string[] = [];
  for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) if ((await git(repo, ['rev-parse', '-q', '--verify', `${ref}^{commit}`])) !== null) refs.push(ref);
  if (!refs.length || !files.length) return [];
  const out = await git(repo, ['log', '--no-merges', '-n', '10', `--since=@${Math.floor(since / 1000)}`, '--format=%x00%H%x09%s', '--name-only', ...refs, '--', ...files]);
  return (out ?? '')
    .split('\0')
    .filter(Boolean)
    .map((c) => {
      const [head, ...names] = c.split('\n');
      const [sha, subject = ''] = head.split('\t');
      return { sha, subject, files: names.filter((n) => files.includes(n)) };
    });
}

/** Whether the server running `head` runs this scheme's code: that commit is in the scheme's repo. */
export async function runsRepoLater(repo: string | null, head: string | null): Promise<boolean> {
  return !!repo && !!head && (await git(repo, ['cat-file', '-e', `${head}^{commit}`])) !== null;
}

/**
 * The scheme whose code this server runs (its repo has the live commit), looked up off the server's thread.
 * `get` answers at once with what the last look found and starts another when a deploy moved the live commit or a
 * scheme is still to be asked, so await `find` before the first `get`. A repo found without the commit is asked
 * again only after a minute (it may fetch it), and one made or cloned since on the next look. Asking every repo on
 * every call held a loaded server for seconds when no scheme has the commit (#1469).
 */
export function ownSchemeFinder(store: Pick<Store, 'listProjects' | 'getProject'>, head: () => string | null) {
  let at: string | null = null;
  let id: number | null = null;
  let found = false;
  let lacks = new Map<string, number>();
  let finding: Promise<void> | null = null;
  async function look(): Promise<void> {
    const now = head();
    // The id from the commit before stays until this one is looked up.
    if (now !== at) [at, found, lacks] = [now, false, new Map()];
    if (found) return;
    for (const p of now ? store.listProjects() : []) {
      if (!p.repo_dir || Date.now() - (lacks.get(p.repo_dir) ?? -Infinity) < 60_000) continue;
      if (await runsRepoLater(p.repo_dir, now)) {
        [id, found] = [p.id, true];
        return;
      }
      lacks.set(p.repo_dir, Date.now());
    }
    id = null;
  }
  const find = (): Promise<void> => (finding ??= look().finally(() => (finding = null)));
  return {
    find,
    get(): Project | null {
      if (!found || head() !== at) void find().catch((err) => console.error('Finding the own scheme failed:', err));
      return id === null ? null : (store.getProject(id) ?? null);
    },
  };
}

export class LiveWaiters {
  private store: Store;
  /** The live checkout: the server's own code. */
  private repo: string;
  private send: (ticketId: number, text: string, light?: boolean) => void;
  /**
   * Start a chained minion: give it its held brief. Its chain stays stored until then, so a start that
   * never sends (the server dies while it catches up the branch) runs again after a restart: the start
   * calls release() as it sends, and end() when it is over either way.
   */
  start: (c: Chain, why: string) => void = () => {};
  /** Chained minions whose start is running in this process: check() leaves them be. */
  private starting = new Set<number>();
  /** A chained minion's leader was dismissed without shipping: tell people, once. */
  hold: (c: Chain, why: string) => void = () => {};
  /** Whether a minion's ship is handed off and not reported yet, whatever its scheme (Landings.hasHandoff; set by the server). */
  shipping: (ticketId: number) => boolean = () => false;
  /** A minion's newest hand-off, reported or not (lastHandoff in src/ship-handoff.ts; set by the server). */
  lastShip: (ticketId: number) => Promise<{ branch?: string; head?: string } | null> = async () => null;
  /** Whether a minion's `commit`, on main, isn't out because its app's deploy failed (shipDeploys' undeployed; set by the server). */
  undeployed: (ticketId: number, commit: string) => Promise<boolean> = async () => false;
  /** With an outbox: start a chain row's minion, already on its lane (chainedStep, set by the server, which owns the runner). The brief's event, or null when the minion is gone. */
  sendBrief: (c: Chain, why: string, repeat: boolean) => Promise<number | null> = async () => {
    throw new Error('no runner to start chained minions');
  };
  /** A relay is live: leave its text as held mail (set by the server, which owns the runner). */
  deliver: (r: Relay) => void = () => {};
  /** Relays just delivered together (one minion, same text and commit): the sender's Taskmaster hears of them in one note. */
  sent: (rs: Relay[]) => void = () => {};
  /** Each check's last step: ship the hand-offs armed on something going live (#2089, src/armed-handoff.ts fireLive; set by the server). */
  armed: () => Promise<number> = async () => 0;
  /** The commit the server runs now: what it booted from, then what its front end last reloaded to. */
  head: string | null;
  /** The commit deploy.sh stands by: `head`, or last-good while `head` can still be rolled back (prove). Null: not known yet, so nothing is live. */
  proven: string | null;
  /** The check waiting for its turn, if any, and the end of the newest one: checks run one at a time. */
  private queued: Promise<number> | null = null;
  private last: Promise<unknown> = Promise.resolve();
  prs: PrLookup = githubPrs();

  private outbox: Outbox | undefined;

  /** With an `outbox` (the server's), waits are rows in it (ADR 0021, step 1); without, they stay in the old key (tests of the check itself). */
  constructor(store: Store, repo: string, head: string | null, send: (ticketId: number, text: string, light?: boolean) => void, outbox?: Outbox) {
    this.store = store;
    this.repo = repo;
    this.head = this.proven = head;
    this.send = send;
    this.outbox = outbox;
    outbox?.register({
      kind: 'wake_when_live',
      migrate: () => this.migrate(),
      describe: (r) => `wake_when_live: ${r.payload.reason}`,
      // A wait the check already met (its send is being retried) keeps the text it saved: a re-add must not turn it into the bare reason.
      merge: (row, incoming) => (row.met_at != null ? row.payload : incoming.payload),
      // The check found it live and saved the text (meet); a row whose text is missing was never met.
      deliver: (rows, ctx) => rows.map((r) => ctx.send(r, r.payload.text ?? r.payload.reason)),
    });
    outbox?.register({
      kind: 'relay',
      onDismiss: 'deliver', // a relay to a dismissed minion still goes out, as held mail
      migrate: () => this.migrateRelays(),
      describe: (r) => `relay to ${relayDests([this.relayOf(r)])}: ${String(r.payload.text).slice(0, 60)}`,
      deliver: (rows, ctx) => this.deliverRelays(rows, ctx.repeat),
    });
    outbox?.register({
      kind: 'chain',
      migrate: () => this.migrateChains(),
      describe: (r) => `start #${this.store.getTicket(r.to_id)?.number ?? r.to_id} with its brief once #${this.store.getTicket(r.when_arg?.after)?.number ?? r.when_arg?.after}'s work ${chainIs(r.when_kind as Chain['when'])}`,
      deliver: (rows, ctx) => this.deliverChains(rows, ctx.repeat),
    });
  }

  private chainOf = (r: Delivery<'chain'>): Chain => ({
    ticket: r.to_id,
    after: r.when_arg.after,
    when: r.when_kind as Chain['when'],
    message: r.payload.message,
    from: r.payload.from,
    base: r.when_arg.base ?? null,
    ...(r.when_arg.since != null ? { since: r.when_arg.since } : {}),
    ...(r.payload.told ? { held: true } : {}),
    ...(r.payload.why != null ? { met: true } : {}), // only the check's meet() writes `why`
    id: r.id,
  });

  private chainRow(c: Chain, origin?: string): NewDelivery<'chain'> {
    return {
      project_id: this.store.getTicket(c.ticket)?.project_id ?? 0,
      kind: 'chain',
      to_kind: 'minion',
      to_id: c.ticket,
      when_kind: c.when,
      when_arg: { after: c.after, base: c.base, since: c.since },
      // `reason` is the readout's words (src/waits-readout.ts); `told` is the old held flag: people heard its leader was dismissed unshipped.
      payload: { message: c.message, from: c.from, reason: this.chainWhat(c), ...(c.held ? { told: true } : {}) },
      set_by: c.from,
      dedupe_key: String(c.ticket),
      ...(c.held ? { state: 'held' as const, reason: HELD_LEADER } : {}),
      ...(origin ? { origin } : {}),
    };
  }

  /** Move the old key's chains into the table, in one transaction that empties it, held flags kept. */
  private migrateChains() {
    const old = this.store.getSetting<Chain[]>(CHAINS);
    if (!old?.length || !this.outbox) return;
    // A follower the table already has (a dev seed wrote the key again) keeps its row; a deleted follower's chain goes, as the old check dropped it.
    const live = new Set(deliveriesOf(this.store, 'chain', { states: ['waiting', 'held', 'sending'] }).map((r) => r.to_id));
    const move = [...new Map(old.map((c) => [c.ticket, c])).values()].filter((c) => !live.has(c.ticket) && this.store.getTicket(c.ticket));
    this.store.importDeliveries(
      CHAINS,
      move.map((c) => this.chainRow(c, `${CHAINS}:${createHash('sha256').update(JSON.stringify(c)).digest('hex').slice(0, 16)}`)),
      this.outbox.clock(),
    );
  }

  /** The outbox's send of met chain rows, on the follower's lane: each start's brief event, or retry (a dismissed follower is then held by the outbox). */
  private async deliverChains(rows: Delivery<'chain'>[], repeat: (r: Delivery) => boolean): Promise<Outcome[]> {
    const out: Outcome[] = [];
    for (const r of rows) {
      try {
        const event = await this.sendBrief(this.chainOf(r), r.payload.why ?? RESTARTED_WHY, repeat(r));
        out.push(event == null ? { state: 'retry', reason: 'the minion was dismissed or deleted before its brief went' } : { state: 'handed', event });
      } catch (err) {
        out.push({ state: 'retry', reason: String((err as Error)?.message ?? err) });
      }
    }
    return out;
  }

  private relayOf = (r: Delivery<'relay'>): Relay => ({ id: r.id, ticket: r.payload.ticket, to: r.payload.to, text: r.payload.text, commit: r.when_arg, ...(r.payload.after?.length ? { after: r.payload.after } : {}) });

  /** Where a relay's `after` minions stand: 'go' once every one's work is live, else the first that isn't, waiting or dismissed unshipped. */
  private async afterState(r: Pick<Relay, 'ticket' | 'after'>): Promise<{ state: 'go' | 'wait' | 'unshipped'; number?: number }> {
    for (const a of r.after ?? []) {
      const state = await this.liveState(r.ticket, a);
      if (state !== 'go') return { state, number: a.number };
    }
    return { state: 'go' };
  }

  /** Hand each relay to `deliver` (held mail); then, once no other relay of its group (one minion, text and commit) waits, the sender's Taskmaster gets its one note. */
  private deliverRelays(rows: Delivery<'relay'>[], repeat: (r: Delivery) => boolean): Outcome[] {
    const outcomes: Outcome[] = rows.map((r) => {
      try {
        this.deliver({ ...this.relayOf(r), ...(repeat(r) ? { repeat: true as const } : {}) });
        return { state: 'accepted' };
      } catch (err) {
        return { state: 'retry', reason: String((err as Error)?.message ?? err) };
      }
    });
    const open = deliveriesOf(this.store, 'relay', { states: ['waiting', 'held', 'sending'] });
    const done = deliveriesOf(this.store, 'relay', { states: ['sent'] });
    for (const batch of new Set(rows.filter((_, i) => outcomes[i].state === 'accepted').map((r) => r.payload.batch))) {
      if (rows.some((r, i) => r.payload.batch === batch && outcomes[i].state !== 'accepted')) continue; // one is retrying: the note goes with the last
      if (open.some((o) => o.payload.batch === batch && !rows.some((r) => r.id === o.id))) continue;
      const group = [...done.filter((d) => d.payload.batch === batch), ...rows.filter((r, i) => r.payload.batch === batch && outcomes[i].state === 'accepted')];
      try {
        this.sent(group.map(this.relayOf));
      } catch (err) {
        console.error(`Noting #${group[0].payload.ticket}'s relays failed:`, err);
      }
    }
    return outcomes;
  }

  /** Move the old key's relays into the table, in one transaction that empties it: none dropped (one already live is sent by the next check). */
  private migrateRelays() {
    const old = this.store.getSetting<Relay[]>(RELAYS);
    if (!old?.length || !this.outbox) return;
    this.store.importDeliveries(
      RELAYS,
      old.map((r) => this.relayRow(r, createHash('sha256').update(JSON.stringify(r)).digest('hex').slice(0, 16))),
      this.outbox.clock(),
    );
  }

  private relayRow(r: Relay, hash?: string): NewDelivery<'relay'> {
    return {
      ...(hash ? { id: r.id } : {}),
      project_id: this.store.getTicket(r.ticket)?.project_id ?? 0,
      kind: 'relay',
      to_kind: 'minion' in r.to ? 'minion' : 'taskmaster',
      to_id: 'minion' in r.to ? r.to.minion : (this.store.getTicket(r.to.taskmaster)?.project_id ?? 0),
      when_kind: 'live',
      when_arg: r.commit,
      payload: { ticket: r.ticket, to: r.to, text: r.text, ...(r.after?.length ? { after: r.after } : {}) },
      set_by: `minion:${r.ticket}`,
      ...(hash ? { origin: `${RELAYS}:${hash}` } : {}),
    };
  }

  private waiter = (r: Delivery<'wake_when_live'>): Waiter => ({ ticket: r.to_id, commit: r.when_arg, reason: r.payload.reason, since: r.payload.since, ...(r.payload.light ? { light: true as const } : {}) });

  /** The table's waiting rows (not yet sent), as waiters. */
  private rows(states: DeliveryState[] = ['waiting']): Delivery<'wake_when_live'>[] {
    return this.outbox ? deliveriesOf(this.store, 'wake_when_live', { states }) : [];
  }

  /** Move the old settings key's waits into the table, in one transaction that empties the key: none dropped. */
  private migrate() {
    const old = this.store.getSetting<Waiter[]>(KEY);
    if (!old?.length || !this.outbox) return;
    this.store.importDeliveries(
      KEY,
      old.map((w) => ({
        project_id: this.store.getTicket(w.ticket)?.project_id ?? 0,
        kind: 'wake_when_live',
        to_kind: 'minion' as const,
        to_id: w.ticket,
        when_kind: 'live',
        when_arg: w.commit,
        payload: { reason: w.reason, since: w.since, ...(w.light ? { light: true } : {}) },
        set_by: `minion:${w.ticket}`,
        dedupe_key: `${w.ticket}:${w.commit ?? ''}`,
        origin: `${KEY}:${createHash('sha256').update(JSON.stringify(w)).digest('hex').slice(0, 16)}`,
      })),
      this.outbox.clock(),
    );
  }

  /**
   * Chains not yet started: the table's (waiting, held, or taken by a start that hasn't sent the brief yet) and any still in
   * the old key (the dual read).
   */
  chains(): Chain[] {
    // Read once in a request's read scope (src/read-scope.ts): a scheme's list asked four times a minion (#1527).
    return [
      ...scoped(this.store.db, 'wake:chains', () => {
        const old = this.store.getSetting<Chain[]>(CHAINS) ?? [];
        const rows = this.outbox
          ? deliveriesOf(this.store, 'chain', { states: ['waiting', 'held', 'sending'] })
              .filter((r) => r.state !== 'sending' || r.event_id == null)
              .map(this.chainOf)
          : [];
        const all = [...old.filter((c) => !rows.some((r) => r.ticket === c.ticket)), ...rows];
        this.store.warmTickets(all.map((c) => c.after)); // the leaders chainWhat names, in one read
        return all;
      }),
    ];
  }

  /** The repo of `ticket`'s scheme, when this server doesn't run its code: there live means merged. */
  async elsewhere(ticket: number): Promise<string | null> {
    const t = this.store.getTicket(ticket);
    const repo = t && this.store.getProject(t.project_id)?.repo_dir;
    return repo && this.head && !(await runsRepoLater(repo, this.head)) ? repo : null;
  }

  /** The commit by which `commit` is on the scheme's main, locally or on origin, or null. */
  private async merged(repo: string, commit: string): Promise<string | null> {
    for (const ref of await this.mains(repo)) {
      const c = await within(repo, ref, commit);
      if (c) return c;
    }
    return null;
  }

  /** The refs that are a repo's main: local, and origin's if it has one. */
  private async mains(repo: string): Promise<string[]> {
    const refs: string[] = [];
    for (const ref of ['HEAD', 'refs/remotes/origin/HEAD']) if ((await git(repo, ['rev-parse', '-q', '--verify', ref])) !== null) refs.push(ref);
    return refs;
  }

  /**
   * The commit by which a followed minion's work is on its scheme's main, or null: its branch tip when
   * main has it (or the main commit by which main has all of its changes), else the merge commit of the
   * branch's newest PR, if that is merged and the branch has no commits of its own since the PR's head
   * (merging main in doesn't count).
   */
  private async landed(b: { repo: string; branch: string; tip: string }): Promise<string | null> {
    const merged = await this.merged(b.repo, b.tip);
    if (merged) return merged;
    const pr = await this.prs.branch(b.repo, b.branch, b.tip);
    if (!pr?.commit) return null;
    const since = pr.head === b.tip ? '0' : await git(b.repo, ['rev-list', '--count', '--no-merges', b.tip, `^${pr.head}`, ...(await this.mains(b.repo)).map((r) => `^${r}`)]);
    return since === '0' ? pr.commit : null;
  }

  /** The newest pull request from this minion's branch, once it is merged with nothing left on the branch; else null. */
  async mergedPr(ticketId: number): Promise<PrMerge | null> {
    const b = await this.tip(ticketId);
    const pr = b && (await this.prs.branch(b.repo, b.branch, b.tip));
    return pr && (await this.landed(b)) ? pr : null;
  }

  /** Whether this minion's branch has a pull request open. */
  async openPr(ticketId: number): Promise<boolean> {
    const b = await this.tip(ticketId);
    return !!b && ((await this.prs.open?.(b.repo, b.branch)) ?? false);
  }

  /** The followed minion's scheme repo, branch and its tip, or null when it has neither. */
  private async tip(after: number): Promise<{ repo: string; branch: string; tip: string } | null> {
    const t = this.store.getTicket(after);
    const repo = t && this.store.getProject(t.project_id)?.repo_dir;
    const tip = repo && t.branch ? await git(repo, ['rev-parse', '-q', '--verify', `refs/heads/${t.branch}^{commit}`]) : null;
    return repo && tip ? { repo, branch: t.branch!, tip } : null;
  }

  /**
   * Did the minion commit on `branch` at or after `since` (unix seconds), with that work still on it? Its
   * tip alone can't tell: a branch caught up to a newer main (a fast-forward) has a new tip that is on
   * main, but none of its own work, and so does one whose commits a rebase dropped (madeCommits).
   */
  private async committed(repo: string, branch: string, since: number): Promise<boolean> {
    return (await madeCommits(repo, branch, since)) ?? false;
  }

  /**
   * Where a chain stands: 'go' once the followed minion's work is in (live: the running server, with
   * a second piece it shipped from another branch; merged: its scheme's main, or for a feeder its build's branch), 'unshipped' once it was dismissed with its work in neither and no ship of it under way (#2912), else 'wait'. Work
   * means commits it made (since the chain was set, if its tip was on main then), or anything at all once
   * it is dismissed: a dismissed minion that never committed counts as done. A scheme whose
   * code this server doesn't run can't be live, so there live means merged, unless its ship's app deploy failed. A ship
   * still running is a wait: elsewhere its work is on main before its app is deployed (#2991).
   */
  private isBuildOwner(t: { id: number; project_id: number; build: number | null }): boolean {
    return t.build != null && this.store.getSetting<number>(buildOwnerKey(t.project_id, t.build)) === t.id;
  }

  /** How people read chain `c`'s wait on its leader (chainIs, with the leader's build and whether it owns it). */
  private chainIsOf(c: Chain): string {
    const leader = this.store.getTicket(c.after);
    return chainIs(c.when, leader?.build, !!leader && this.isBuildOwner(leader));
  }

  private async chainState(c: Chain): Promise<'go' | 'wait' | 'unshipped'> {
    const leader = this.store.getTicket(c.after);
    if (!leader) return 'unshipped';
    const closed = leader.status === 'closed';
    if (this.shipping(c.after)) return 'wait'; // its end checks again
    const b = await this.tip(c.after);
    if (!b) return closed ? 'go' : 'wait'; // no repo: dismissed is all there is to wait for
    const since = c.base ? (c.since ?? Infinity) : 0;
    if (!closed && !(await this.committed(b.repo, b.branch, since)) && !(await this.shippedOther(leader, b.repo, since))) return 'wait';
    const landed = await this.landed(b);
    if (!landed) {
      // A feeder merged into its build (specs/build-branches.md) has shipped as far as it goes alone, and
      // closes then: merged means in the build, and live waits for the build to land (where this server runs the code).
      // A build's own minion is no feeder: its work being on build/<n> says nothing about the build reaching main.
      const ref = leader.build && !this.isBuildOwner(leader) ? await buildRefOf(b.repo, leader.build) : null;
      if (ref && (await within(b.repo, ref, b.tip))) return c.when === 'merged' || !(await runsRepoLater(b.repo, this.head)) ? 'go' : 'wait';
      return closed ? 'unshipped' : 'wait';
    }
    if (c.when === 'merged') return 'go';
    return (await this.notOut(c.after, b.repo, await this.pieces(leader, b, landed))) ? 'wait' : 'go';
  }

  /** Whether any of leader `after`'s `commits`, all on main, isn't live yet (in a scheme this server doesn't run: its app's deploy failed). */
  private async notOut(after: number, repo: string, commits: string[]): Promise<boolean> {
    const here = await runsRepoLater(repo, this.head);
    for (const commit of commits) if (here ? !(await this.isLive(after, commit)) : await this.undeployed(after, commit)) return true;
    return false;
  }

  /** Whether the leader's last ship, on main from another branch than its own, has commits made there since `since` (#3114). */
  private async shippedOther(leader: Pick<Ticket, 'id' | 'branch'>, repo: string, since: number): Promise<boolean> {
    const second = await this.secondPiece(leader, repo);
    return !!second?.commit && !!second.ship.branch && (await this.committed(repo, second.ship.branch, since));
  }

  /**
   * Where following minion `after` stands right now, checked before a chained minion is created:
   * 'go' (start it at once), 'wait' (hold it, with `base` and `since` for chain), or 'unshipped' (refuse).
   */
  async follow(after: number, when: Chain['when']): Promise<{ state: 'go' | 'wait' | 'unshipped'; base: string | null; since: number }> {
    const b = await this.tip(after);
    // Work on main that isn't out yet (its ship runs, it waits for the restart, or its app's deploy failed) is what this waits for, not the leader's next commit.
    const shipping = this.shipping(after);
    const landed = b && !shipping ? await this.landed(b) : null;
    let base = landed ? b!.tip : null;
    if (landed && when === 'live' && (await this.notOut(after, b!.repo, await this.pieces(this.store.getTicket(after)!, b!, landed, true)))) base = null;
    const since = Math.floor(Date.now() / 1000);
    return { state: await this.chainState({ ticket: 0, after, when, message: '', from: '', base, since }), base, since };
  }

  /** Hold a chained minion's brief (after follow said 'wait'). */
  chain(c: Chain): void {
    if (this.outbox) this.outbox.add(this.chainRow(c));
    else this.store.setSetting(CHAINS, [...this.chains().filter((o) => o.ticket !== c.ticket), c]);
  }

  /**
   * What wakes sealed `ticket` by itself: its start_after leader's work, unless the chain is held (only Unseal starts it then),
   * or its wake_when_live reason; null when nothing here does. The list shows such a minion under Waiting, not Sealed.
   */
  wakesOn(ticket: number): string | null {
    const c = this.chains().find((o) => o.ticket === ticket);
    if (c) return c.held ? null : this.heldFor(ticket);
    return this.list().find((w) => w.ticket === ticket)?.reason ?? null;
  }

  /** What `ticket`, sealed on start_after, waits for ("#3 Leader's work has landed"), or null when it isn't. */
  heldFor(ticket: number): string | null {
    const c = this.chains().find((o) => o.ticket === ticket);
    return c ? this.chainWhat(c) : null;
  }

  private chainWhat(c: Chain): string {
    const leader = this.store.getTicket(c.after);
    const who = `#${leader?.number ?? c.after} ${leader?.title ?? ''}`;
    return c.held ? `${who}'s work ${this.chainIsOf(c)}, and ${who} was dismissed without it, so only Unseal starts you` : `${who}'s work ${this.chainIsOf(c)}`;
  }

  /** The brief `ticket` holds until its leader's work is in, for its chat to show read-only; null once it is sent (release) or when there is none. */
  heldBrief(ticket: number): { text: string; from: string; leader: number; when: Chain['when']; is: string } | null {
    const c = this.chains().find((o) => o.ticket === ticket);
    if (!c || !c.message) return null;
    const leader = this.store.getTicket(c.after);
    return { text: c.message, from: c.from, leader: leader?.number ?? c.after, when: c.when, is: this.chainIsOf(c) };
  }

  /** `ticket`'s held brief, kept in the chain, for a start about to run (Start now); null when none, or one already runs. */
  claim(ticket: number): Chain | null {
    if (this.outbox) {
      // Taken (sending), so no check or pass starts it too; a kill before the brief goes leaves it for boot to send again.
      this.migrateChains();
      const [r] = deliveriesOf(this.store, 'chain', { to: ticket, states: ['waiting', 'held'] });
      return r && this.outbox.take(r.id) ? this.chainOf(deliveryOf(this.store, r.id, 'chain')!) : null;
    }
    const c = this.chains().find((o) => o.ticket === ticket) ?? null;
    if (!c || this.starting.has(ticket)) return null;
    this.starting.add(ticket);
    return c;
  }

  /** A start of `ticket` is over, sent or not: the next check() may start it again if its chain is still stored. */
  end(ticket: number): void {
    this.starting.delete(ticket);
  }

  /** A start of a claimed chain row is over: its brief handed as `event`, or (null) back to waiting, unsent. */
  done(c: Chain, event: number | null): void {
    if (c.id != null) this.outbox?.finish(c.id, event);
  }

  /**
   * Take `ticket` off its start_after chain without starting it: `sendBrief` leaves the held brief as held mail (the
   * minion stays sealed), then the chain goes, so its leader's work starting nothing. False when it isn't chained
   * (or its start is running now).
   */
  unchain(ticket: number, sendBrief: (c: Chain) => number | null): boolean {
    const c = this.claim(ticket);
    if (!c) return false;
    let event: number | null;
    try {
      event = sendBrief(c);
    } catch (err) {
      this.done(c, null); // back to waiting, unsent
      this.end(ticket);
      throw err;
    }
    if (this.outbox) this.done(c, event);
    else this.release(ticket);
    this.end(ticket);
    return true;
  }

  /** Take `ticket`'s held brief out of the chain (its start sends it now), or null. */
  release(ticket: number): Chain | null {
    const all = this.chains();
    const c = all.find((o) => o.ticket === ticket) ?? null;
    if (c)
      this.store.setSetting(
        CHAINS,
        all.filter((o) => o !== c),
      );
    return c;
  }

  /** Start each chained minion whose leader's work is in; tell people about leaders dismissed unshipped. */
  private async checkChains(): Promise<number> {
    if (this.outbox) return this.checkChainRows(this.outbox);
    const states = new Map<number, 'go' | 'wait' | 'unshipped'>();
    for (const c of this.chains()) {
      const t = this.store.getTicket(c.ticket);
      if (t && t.status !== 'closed') states.set(c.ticket, await this.chainState(c));
    }
    const keep: Chain[] = [];
    const go: Chain[] = [];
    const hold: Chain[] = [];
    // Read again, and nothing below waits: a chain set or released while git and gh ran stays as it is now.
    for (const c of this.chains()) {
      const t = this.store.getTicket(c.ticket);
      if (!t || t.status === 'closed') continue;
      const state = states.get(c.ticket);
      // Kept until its start sends the brief (release), so a start the server dies in runs again.
      if (state === 'go') {
        keep.push(c);
        if (!this.starting.has(c.ticket)) go.push(c);
      } else keep.push(state === 'unshipped' && !c.held ? (hold.push(c), { ...c, held: true }) : c);
    }
    this.store.setSetting(CHAINS, keep);
    const n = (id: number) => `#${this.store.getTicket(id)?.number ?? id}`;
    for (const c of go) this.starting.add(c.ticket);
    for (const c of go) this.start({ ...c, met: true }, `${n(c.after)}'s work ${this.chainIsOf(c)}`);
    for (const c of hold) this.hold(c, `${n(c.after)} was dismissed without its work shipping`);
    return go.length;
  }

  /**
   * The table's chains: meet each whose leader's work is in (the outbox starts it), and hold each whose leader was dismissed
   * unshipped, telling people once. A row met already, taken by a start, or held for a dismissed follower is the outbox's.
   */
  private async checkChainRows(outbox: Outbox): Promise<number> {
    this.migrateChains();
    // A deleted follower's chain goes, as the old check dropped it (the outbox only holds a dismissed one).
    for (const r of deliveriesOf(this.store, 'chain', { states: ['waiting', 'held'] })) if (!this.store.getTicket(r.to_id)) outbox.cancel(r.id, 'its minion was deleted');
    const open = (r: Delivery) => this.store.getTicket(r.to_id)?.status !== 'closed' && !!this.store.getTicket(r.to_id);
    const ours = (r: Delivery) => (r.state === 'waiting' ? r.met_at == null : r.state === 'held' && r.reason !== HELD_CLOSED) && open(r);
    const rows = deliveriesOf(this.store, 'chain', { states: ['waiting', 'held'] }).filter(ours);
    const states = new Map<number, 'go' | 'wait' | 'unshipped'>();
    for (const r of rows) states.set(r.id, await this.chainState(this.chainOf(r)));
    const n = (id: number) => `#${this.store.getTicket(id)?.number ?? id}`;
    let met = 0;
    for (const was of rows) {
      // Read again: a start, cancel or dismissal while git and gh ran wins.
      const r = deliveryOf(this.store, was.id, 'chain');
      if (!r || r.state !== was.state || !ours(r)) continue;
      const c = this.chainOf(r);
      const now = outbox.clock();
      if (states.get(r.id) === 'go') {
        if (r.state === 'held' && !this.store.updateDelivery(r.id, { state: 'waiting', reason: null, due: null }, ['held'], now)) continue;
        if (outbox.meet(r.id, { why: `${n(c.after)}'s work ${this.chainIsOf(c)}` })) met++;
      } else if (states.get(r.id) === 'unshipped' && r.state === 'waiting') {
        // Held until the check finds its work in after all, or a person starts it; a follower reopened after a dismissal is held again quietly.
        const held = { ...c, held: true };
        if (!this.store.updateDelivery(r.id, { state: 'held', reason: HELD_LEADER, payload: { ...r.payload, told: true, reason: this.chainWhat(held) } }, ['waiting'], now)) continue;
        if (!r.payload.told) this.hold(held, `${n(c.after)} was dismissed without its work shipping`);
      }
    }
    return met;
  }

  /** Pending relays: the table's, and any still in the old key (the dual read). */
  relays(ticket?: number): Relay[] {
    const rows = this.outbox ? deliveriesOf(this.store, 'relay', { states: ['waiting', 'held'] }).map(this.relayOf) : [];
    return [...(this.store.getSetting<Relay[]>(RELAYS) ?? []), ...rows].filter((r) => ticket === undefined || r.ticket === ticket);
  }

  /** Queue a relay; false (it was delivered at once) when its commit is live already. */
  async addRelay(r: Omit<Relay, 'id'>): Promise<{ queued: boolean; relay: Relay }> {
    let relay: Relay = { ...r, id: Math.max(0, ...this.relays().map((o) => o.id)) + 1 };
    // Asked again if a deploy went live meanwhile, as add() does: its check has been and gone without this relay.
    let since: string | null;
    do {
      since = this.proven;
      if ((await this.live({ ticket: r.ticket, commit: r.commit, reason: '', since })) && (await this.afterState(r)).state === 'go') {
        this.deliver(relay);
        return { queued: false, relay };
      }
    } while (since !== this.proven);
    if (r.after?.length && !this.outbox) throw new Error('A relay waiting on minions needs the outbox');
    if (this.outbox) {
      const row = this.outbox.add({ ...this.relayRow(relay), when_kind: (await this.elsewhere(r.ticket)) ? 'merged' : 'live' });
      relay = this.relayOf(row);
      return { queued: true, relay };
    }
    // Read again: another relay may have been queued while git ran.
    const now = this.relays();
    relay.id = Math.max(relay.id, ...now.map((o) => o.id + 1));
    this.store.setSetting(RELAYS, [...now, relay]);
    return { queued: true, relay };
  }

  /** Drop `ticket`'s pending relay `id`; the relay, or null when it has none. */
  cancelRelay(ticket: number, id: number): Relay | null {
    const old = this.store.getSetting<Relay[]>(RELAYS) ?? [];
    const o = old.find((x) => x.id === id && x.ticket === ticket);
    if (o) {
      this.store.setSetting(
        RELAYS,
        old.filter((x) => x !== o),
      );
      return o;
    }
    const row = this.outbox && deliveriesOf(this.store, 'relay', { states: ['waiting', 'held'] }).find((d) => d.id === id && d.payload.ticket === ticket);
    return row && this.outbox!.cancel(row.id) ? this.relayOf(row) : null;
  }

  /** Deliver each relay whose commit is live, once; a dismissed minion's relays go out too. */
  private async checkRelays(): Promise<void> {
    if (this.outbox) {
      this.migrateRelays();
      // The check finds a relay's commit live; the outbox sends it. One batch per minion, text and commit: they share the Taskmaster's note.
      const found: Delivery<'relay'>[] = [];
      const dropped = new Map<number, string[]>(); // sender → its relays dropped on an unshipped `after` minion, told in one message
      for (const r of deliveriesOf(this.store, 'relay', { states: ['waiting'] })) {
        if (r.met_at != null) continue;
        const w = { ticket: r.payload.ticket, commit: r.when_arg, reason: '', since: this.proven };
        const shipped = (await this.live(w)) ? 'live' : await this.shippedRebased(w, r.created_at);
        if (shipped === 'live') {
          const siblings = await this.afterState(this.relayOf(r));
          if (siblings.state === 'go') found.push(r);
          else if (siblings.state === 'unshipped') {
            const why = `#${siblings.number} was dismissed without shipping, so its work will never be live`;
            this.outbox.cancel(r.id, why);
            dropped.set(r.payload.ticket, [...(dropped.get(r.payload.ticket) ?? []), `relay #${r.id} to ${relayDests([this.relayOf(r)])} (${why})`]);
          }
        } else if (shipped === 'dead') this.outbox.cancel(r.id, `#${this.store.getTicket(w.ticket)?.number ?? w.ticket} was dismissed without shipping \`${(w.commit ?? '').slice(0, 7)}\``);
      }
      for (const [from, lines] of dropped) if (this.store.getTicket(from)?.status !== 'closed') this.send(from, `Dropped, never sent: ${lines.join('; ')}. Queue the note again without that minion (relay_when_live), or pass it on yourself.`, true);
      const first = new Map<string, number>();
      for (const r of found) {
        const key = JSON.stringify([r.payload.ticket, r.when_arg, r.payload.text]);
        if (!first.has(key)) first.set(key, r.id);
        this.outbox.meet(r.id, { batch: first.get(key) });
      }
    }
    const ready: Relay[] = [];
    const old = () => this.store.getSetting<Relay[]>(RELAYS) ?? []; // the table's rows are the outbox's: only the old key is delivered here
    for (const r of old()) if (await this.live({ ticket: r.ticket, commit: r.commit, reason: '', since: this.proven })) ready.push(r);
    // Dropped before sending, so a send that throws can't deliver one twice; read again: one cancelled meanwhile stays cancelled.
    const now = old();
    const go = ready.filter((r) => now.some((o) => o.id === r.id));
    if (!go.length) return;
    this.store.setSetting(
      RELAYS,
      now.filter((r) => !go.some((o) => o.id === r.id)),
    );
    for (const r of go) {
      try {
        this.deliver(r);
      } catch (err) {
        console.error(`Relaying #${r.ticket}'s note failed:`, err);
      }
    }
    for (const batch of groupRelays(go)) {
      try {
        this.sent(batch);
      } catch (err) {
        console.error(`Noting #${batch[0].ticket}'s relays failed:`, err);
      }
    }
  }

  /** Every wait not yet sent: the table's, and any still in the old key (the dual read). */
  list(): Waiter[] {
    return [...(this.store.getSetting<Waiter[]>(KEY) ?? []), ...this.rows(['waiting', 'held']).map(this.waiter)];
  }

  /** Only what is still in the old key (list() also has the table's rows): the readout must not show a wait twice. */
  legacy(): Waiter[] {
    return this.store.getSetting<Waiter[]>(KEY) ?? [];
  }

  /** The full hash of a commit the live checkout (unless `only`) or `otherRepo` (the scheme's repo) knows, or null. */
  async resolve(commit: string, otherRepo: string | null, only = false): Promise<string | null> {
    if (!/^[0-9a-f]{4,40}$/i.test(commit)) return null;
    for (const dir of only ? [otherRepo] : [this.repo, otherRepo]) {
      const full = dir && (await git(dir, ['rev-parse', '-q', '--verify', `${commit}^{commit}`]));
      if (full) return full;
    }
    return null;
  }

  /** Whether `commit`, shipped by `ticket`, is live. */
  isLive(ticket: number, commit: string): Promise<boolean> {
    return this.live({ ticket, commit, reason: '', since: null });
  }

  /**
   * Where a commit already on main stands (#3096). Another scheme's goes live by its own deploy, which this server doesn't see.
   * A server just restarted onto it runs it before its restart is confirmed (`proven`), up to 15 min.
   */
  async shipState(ticket: number, commit: string): Promise<{ kind: 'live' | 'restart' | 'landed'; running?: true }> {
    if (await this.elsewhere(ticket)) return { kind: 'landed' };
    if (await this.isLive(ticket, commit)) return { kind: 'live' };
    return { kind: 'restart', ...(this.head && (await within(this.repo, this.head, commit)) ? { running: true as const } : {}) };
  }

  /**
   * Is this waiter's deploy live (in a scheme this server doesn't run: its commit merged)? A commit
   * in a merged PR counts by the PR's merge commit, which a squash or rebase merge needs.
   */
  private async live(w: Waiter): Promise<boolean> {
    const head = this.proven;
    if (!head) return false;
    const other = await this.elsewhere(w.ticket);
    if (other) return !!w.commit && (!!(await this.merged(other, w.commit)) || !!(await this.prs.commit(other, w.commit))?.commit);
    if (!w.commit) return head !== w.since;
    // The live checkout pulls only main, so a branch commit that landed rebased is known only to the
    // scheme's repo, which also has the live commit here (else it would be elsewhere()): look there too.
    const t = this.store.getTicket(w.ticket);
    const scheme = t && this.store.getProject(t.project_id)?.repo_dir;
    const has = async (c: string) => (await within(this.repo, head, c)) !== null || (!!scheme && scheme !== this.repo && (await runsRepoLater(scheme, head)) && (await within(scheme, head, c)) !== null);
    if (await has(w.commit)) return true;
    const pr = await this.prs.commit(this.repo, w.commit);
    return !!pr?.commit && (await has(pr.commit));
  }

  /**
   * A relay's commit that isn't live (#1454): 'live' when the minion that queued it shipped after making that commit and
   * the commit main got is live (elsewhere: shipped is merged), since a rebase that resolved a conflict changes the patch
   * and within() can't match it; 'dead' when it was dismissed over 3 days ago without such a ship (a PR may still merge
   * meanwhile); else null.
   */
  private async shippedRebased(w: Waiter, queued: number): Promise<'live' | 'dead' | null> {
    const t = this.store.getTicket(w.ticket);
    if (!t || !w.commit) return null;
    const scheme = this.store.getProject(t.project_id)?.repo_dir ?? null;
    const ship = this.store.lastShip(t.id);
    let made: string | null = null;
    for (const dir of [scheme, this.repo]) if (dir && !made) made = await git(dir, ['show', '-s', '--format=%ct', `${w.commit}^{commit}`]);
    // A commit neither repo knows (collected away) is dated by when the relay was queued.
    if (ship && (made ? Number(made) * 1000 : queued) <= ship.at) {
      if (!ship.commit) return (await this.elsewhere(t.id)) ? 'live' : null; // "Shipped the branch": another scheme's land.sh, with no commit named
      const full = await this.resolve(ship.commit, scheme);
      return full && (await this.live({ ...w, commit: full })) ? 'live' : null;
    }
    return t.status === 'closed' && t.closed_at != null && t.closed_at < Date.now() - 3 * 86_400_000 ? 'dead' : null;
  }

  /**
   * Wait for `commit` (a full hash, or null for the next deploy). Returns false, storing nothing, when
   * it is live already. A second call for the same ticket and commit replaces the first.
   */
  async add(ticket: number, commit: string | null, reason: string, light = false): Promise<boolean> {
    let w: Waiter;
    let at: string | null; // null: this boot isn't judged yet, so the next deploy counts from what prove() would start at
    // Asked again if a deploy went live meanwhile: its check has been and gone without this waiter.
    do {
      at = this.proven;
      w = { ticket, commit, reason, since: at ?? (await lastGood(this.repo, this.head)), ...(light ? { light: true as const } : {}) };
      if (commit && (await this.live(w))) return false;
    } while (at !== this.proven);
    if (this.outbox) {
      const t = this.store.getTicket(ticket);
      this.store.setSetting(
        KEY,
        this.legacy().filter((o) => o.ticket !== ticket || o.commit !== commit),
      ); // a re-add replaces an unmigrated one
      this.outbox.add({
        project_id: t?.project_id ?? 0,
        kind: 'wake_when_live',
        to_kind: 'minion',
        to_id: ticket,
        when_kind: (await this.elsewhere(ticket)) ? 'merged' : 'live',
        when_arg: commit,
        payload: { reason, since: w.since, ...(light ? { light: true } : {}) },
        set_by: `minion:${ticket}`,
        dedupe_key: `${ticket}:${commit ?? ''}`,
      });
      return true;
    }
    this.store.setSetting(KEY, [...this.legacy().filter((o) => o.ticket !== ticket || o.commit !== commit), w]);
    return true;
  }

  /**
   * The server now runs `head`, or a minion was dismissed: message each waiter whose deploy is live,
   * once, and drop it, and start the chained minions whose leader's work is in. A waiter whose minion
   * was dismissed is dropped without a message. Returns how many were woken or started.
   * Checks run one at a time, off the event loop (#526), and a call while one already waits its turn
   * shares that one: it starts after the call, so it sees all the call would.
   */
  check(head: string | null = this.head): Promise<number> {
    if (head !== this.head) this.head = this.proven = head;
    if (!this.queued) {
      const next = this.last.then(() => {
        this.queued = null;
        return this.checkNow();
      });
      this.queued = next;
      this.last = next.catch(() => {});
    }
    return this.queued;
  }

  private async checkNow(): Promise<number> {
    const head = this.proven;
    const short = (c: string) => c.slice(0, 7);
    const text = async (w: Waiter) => (w.commit && (await this.elsewhere(w.ticket)) ? `\`${short(w.commit)}\` is on the scheme's main now: ${w.reason}` : `${w.commit ? `\`${short(w.commit)}\` is live now` : 'A deploy is live now'} (the server runs \`${short(head!)}\`): ${w.reason}`);
    // The table's waits: the check finds one live, the outbox sends it (and retries a send that throws). A wait of a dismissed minion is the outbox's to hold.
    let met = 0;
    for (const r of this.rows()) {
      const t = this.store.getTicket(r.to_id);
      const w = this.waiter(r);
      if (r.met_at != null || !t || t.status === 'closed' || !(await this.live(w))) continue; // a met row is the outbox's, retrying
      const away = !!w.commit && !!(await this.elsewhere(w.ticket)); // there the wake is not a light one, as before
      if (this.outbox!.meet(r.id, { text: await text(w), ...(away ? { light: false } : {}) })) met++;
    }
    const live: Waiter[] = [];
    for (const w of this.legacy()) {
      const t = this.store.getTicket(w.ticket);
      if (t && t.status !== 'closed' && (await this.live(w))) live.push(w);
    }
    const waiting: Waiter[] = [];
    const woken: Waiter[] = [];
    // Read again, and nothing waits until they are stored: a waiter added while git and gh ran stays.
    for (const w of this.legacy()) {
      const t = this.store.getTicket(w.ticket);
      if (!t || t.status === 'closed') continue;
      (live.some((o) => o.ticket === w.ticket && o.commit === w.commit && o.since === w.since) ? woken : waiting).push(w);
    }
    // Dropped before sending, so a send that throws can't wake anyone twice.
    this.store.setSetting(KEY, waiting);
    for (const w of woken) {
      try {
        this.send(w.ticket, await text(w), w.commit && (await this.elsewhere(w.ticket)) ? undefined : !!w.light);
      } catch (err) {
        console.error(`Waking #${w.ticket} failed:`, err); // the others still get theirs
      }
    }
    await this.checkRelays();
    const started = await this.checkChains();
    return met + woken.length + started + (await this.armed());
  }

  /** Where an armed hand-off's wait stands (#2089): its commit live, or minion `after`'s work as a start_after chain on it sees it. */
  liveState(ticket: number, on: { commit: string } | { after: number; base: string | null; since: number }): Promise<'go' | 'wait' | 'unshipped'> {
    if ('commit' in on) return this.live({ ticket, commit: on.commit, reason: '', since: null }).then((y) => (y ? 'go' : 'wait'));
    return this.chainState({ ticket, after: on.after, when: 'live', message: '', from: '', base: on.base, since: on.since });
  }

  /**
   * A deploy's restart can still be rolled back until deploy.sh has checked it again and tagged it last-good: resolves true
   * once it is, with `proven` at `head`, or false when another commit took over. A server still up after `cap` ms was not
   * rolled back (that would have stopped it), so it counts as proven even when the deploy died before its tag.
   */
  async prove(every = 3000, cap = 15 * 60_000): Promise<boolean> {
    const head = this.head;
    for (const end = Date.now() + cap; ; await sleep(every, undefined, { ref: false })) {
      const good = Date.now() < end ? await lastGood(this.repo, head) : head;
      if (this.head !== head) return false;
      this.proven = good;
      if (good === head) return true;
    }
  }

  /**
   * A minion's last ship when it went from another branch than its own (#3100), with the commit by which main has it (null
   * while it is in line), else null. A hand-off that failed or was stopped never shipped: out of line, and main lacks it.
   */
  private async secondPiece(t: Pick<Ticket, 'id' | 'branch'>, repo: string): Promise<{ ship: { branch?: string; head?: string }; commit: string | null } | null> {
    const ship = await this.lastShip(t.id);
    if (!ship?.branch || ship.branch === t.branch) return null;
    const main = (await defaultBranch(repo)) ?? 'main';
    // By the commit handed off first: the branch may have been caught up to a newer main since, which nobody shipped here.
    const at = (await shippedAt(repo, main, { head: ship.head })) ?? (await shippedAt(repo, main, ship));
    const commit = at && (await git(repo, ['rev-parse', '-q', '--verify', `${at}^{commit}`])); // it can answer with the branch's ref
    return commit || this.shipping(t.id) ? { ship, commit } : null;
  }

  /**
   * The commits on main a leader's work is live by: its own branch's, which can be an older piece, and a second piece's (#3113).
   * With `made` (is there work of its own to wait for?), the own one is its last own commit where this server runs the code, if any:
   * the tip (`landed`) of a branch caught up to a newer main is someone else's (#3114). Else it is that tip, at worst a deploy
   * late: newer work taken in from a helper's branch by a fast-forward isn't in the branch's own commits.
   */
  private async pieces(leader: Pick<Ticket, 'id' | 'branch'>, b: { repo: string; branch: string; tip: string }, landed: string, made = false): Promise<string[]> {
    let own: string | null = landed;
    if (made && landed === b.tip && (await runsRepoLater(b.repo, this.head))) {
      const last = await lastMade(b.repo, b.branch, 0);
      own = last ? await this.merged(b.repo, last) : null;
    }
    return [own, (await this.secondPiece(leader, b.repo))?.commit].filter((c) => c != null);
  }

  /**
   * Minions in pending-deploy whose last shipped work the live commit contains, by hash or by change. A deploy
   * reports only to the minions that ran it, so this also catches one whose commit went live in someone else's
   * restart. A ship from another branch than the minion's own is asked about by that branch, then by the commit
   * handed off (#3100): the own branch can be an older piece, live already. Its commits have to be live too, as
   * the hand-off kept can be older than what it shipped since. One that never shipped doesn't count. A branch the minion never committed on is no
   * evidence: any live commit contains it.
   */
  async pendingLive(): Promise<number[]> {
    if (!this.proven) return [];
    const ids: number[] = [];
    for (const p of this.store.listProjects()) {
      if (!p.repo_dir) continue;
      for (const t of this.store.listTickets(p.id, true)) {
        if (t.state !== 'pending-deploy' || t.status === 'closed' || !t.branch) continue;
        const elsewhere = (await this.secondPiece(t, p.repo_dir))?.ship;
        const own = await this.committed(p.repo_dir, t.branch, 0);
        // A scheme whose repo doesn't have the live commit (another app's) fails here, as it should.
        if (elsewhere ? !(await shippedAt(p.repo_dir, this.proven, elsewhere)) : !own) continue;
        if (!own || (await within(p.repo_dir, this.proven, `refs/heads/${t.branch}`))) ids.push(t.id);
      }
    }
    return ids;
  }
}

/**
 * The commit by which `target` has what was handed off, or null. By the ref of the branch handed off, which land.sh rebased: never
 * HEAD, which a rebase cut off part way leaves on main itself, nor the minion's own branch, which can be an older piece already on
 * main. A branch that went on since, or is gone, is asked by the commit handed off.
 */
export const shippedAt = async (repo: string, target: string, h: { branch?: string; head?: string }) => (h.branch ? await within(repo, target, `refs/heads/${h.branch}`) : null) ?? (h.head ? await within(repo, target, h.head) : null);

/**
 * Start a chained minion (LiveWaiters.start, Start now): catch its branch up to what a new minion would
 * branch from, so it builds on the work it waited for, then send its held brief. Both run on the minion's
 * lane: after a turn running in its worktree now (a sealed minion answering a message) and that turn's
 * save, never under it, and before the brief's turn (#468 S07-2). The brief stays in the chain until it is
 * sent, so a server that dies during the catch-up starts it after the restart. Resolves once it is sent,
 * or at once while a turn runs, so Start now doesn't wait that turn out.
 */
export async function startChained(c: Chain, why: string, { store, runner, waiters }: { store: Store; runner: Pick<Runner, 'onLane' | 'isRunning' | 'emit' | 'send'>; waiters: LiveWaiters }): Promise<void> {
  if (c.id != null) {
    // A claimed outbox row (LiveWaiters.claim took it): done() hands it the brief's event, or puts it back unsent.
    let failed: { err: unknown } | null = null;
    const sent = runner.onLane(c.ticket, 'chained start', async () => {
      let event: number | null = null;
      try {
        event = await chainedStep(c, why, { store, runner });
      } catch (err) {
        failed = { err };
        throw err;
      } finally {
        waiters.done(c, event);
      }
    });
    if (runner.isRunning(c.ticket)) return;
    await sent;
    if (failed) throw (failed as { err: unknown }).err;
    return;
  }
  const t = store.getTicket(c.ticket);
  if (!t) return waiters.end(c.ticket);
  const repo = store.getProject(t.project_id)?.repo_dir ?? null;
  let failed: { err: unknown } | null = null;
  const sent = runner.onLane(c.ticket, 'chained start', async () => {
    try {
      await catchUpTicketDir(t.cwd, repo, t.build).catch((err) => console.error(`Catching up #${t.number}'s branch failed:`, err));
      if (!waiters.release(c.ticket)) return; // dismissed meanwhile
      try {
        runner.emit(c.ticket, 'note', { text: `${why}, so this minion started.` });
        runner.send(c.ticket, c.from, `${c.message}${leaderLine(c, store)}`, [], { brief: true });
      } catch (err) {
        waiters.chain(c); // held again: the next check, or Start now, tries again
        failed = { err };
        throw err;
      }
    } finally {
      waiters.end(c.ticket);
    }
  });
  if (runner.isRunning(c.ticket)) return; // it starts once the turn ends; a failure then is logged
  await sent;
  if (failed) throw (failed as { err: unknown }).err; // the lane only logs it: Start now's caller hears it
}

/**
 * A chained start's work, already on the minion's lane (the outbox's delivery, or startChained): catch its branch up, then
 * send its held brief, with the possible-repeat line when a killed server may have sent it already. The brief's event, or
 * null when the minion is gone or dismissed.
 */
export async function chainedStep(c: Chain, why: string, { store, runner }: { store: Store; runner: Pick<Runner, 'emit' | 'send'> }, repeat = false): Promise<number | null> {
  const t = store.getTicket(c.ticket);
  if (!t || t.status === 'closed') return null;
  await catchUpTicketDir(t.cwd, store.getProject(t.project_id)?.repo_dir ?? null, t.build).catch((err) => console.error(`Catching up #${t.number}'s branch failed:`, err));
  if (store.getTicket(c.ticket)?.status === 'closed') return null; // dismissed meanwhile
  runner.emit(c.ticket, 'note', { text: `${why}, so this minion started.` });
  const tail = repeat ? `\n\n(The server restarted while sending this, so it may repeat delivery #${c.id}.)` : '';
  return runner.send(c.ticket, c.from, `${c.message}${leaderLine(c, store)}${tail}`, [], { brief: true }).event.id;
}

/** A chained brief's last line: read what the leader left (#2890). None where read_minion can't: another scheme's leader, a Taskmaster, or a follower the cloud may take (a session has no Citadel tools). */
function leaderLine(c: Chain, store: Store): string {
  const leader = c.met ? store.getTicket(c.after) : undefined;
  if (!leader || leader.kind === 'coordinator' || leader.project_id !== store.getTicket(c.ticket)?.project_id) return '';
  const type = store.props.forTarget('minion', c.ticket).type;
  if (new CloudPool(store).may(c.ticket, typeof type === 'string' ? type : null)) return '';
  return `\n\n#${leader.number} went first. Read its last reply (read_minion ${leader.number}) for anything it noticed or left to you.`;
}

// wake_at (#722): a minion or Taskmaster asks to be messaged, in its own chat, at a time. The list is in the settings
// table like the waiters, so it outlives a restart; one timer waits for the nearest, and boot catches up on any missed.
const TIMED = 'timed-wakes';
export const MAX_WAKES = 20;
export const MAX_AHEAD_MS = 90 * 86_400_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface TimedWake {
  id: number;
  ticket: number;
  at: number;
  note: string;
  setBy: string;
}

/** `ms` as "Tue 18 Nov, 09:00 PST": every time people read is Pacific. */
export const pacificTime = pacificWeekday;

/** An ISO time ("2026-11-18 09:00", "…T09:00:00Z", "…-08:00") as ms; without an offset it is Pacific. NaN when it isn't a time. */
export function parseWakeTime(text: string): number {
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d)(?::(\d\d))?)?\s*(Z|[+-]\d\d:?\d\d)?$/i.exec(text.trim());
  if (!m) return NaN;
  const [y, mo, d, h = 0, mi = 0, s = 0] = m.slice(1, 7).map((x) => Number(x ?? 0));
  const local = Date.UTC(y, mo - 1, d, h, mi, s);
  if (new Date(local).getUTCMonth() !== mo - 1 || h > 23 || mi > 59 || s > 59) return NaN; // 31 Nov, 24:00, 09:99
  if (m[7] && Number(m[7].slice(-2)) > 59) return NaN;
  if (m[7]) return m[7].toUpperCase() === 'Z' ? local : local - (m[7][0] === '-' ? -1 : 1) * (Number(m[7].slice(1, 3)) * 60 + Number(m[7].slice(-2))) * 60_000;
  // Pacific: guess the zone's offset at that instant, then correct once (the guess can sit across a DST change).
  const offset = (t: number) => {
    const z = new Intl.DateTimeFormat('en-US', { timeZone: ZONE, timeZoneName: 'longOffset' }).formatToParts(t).find((x) => x.type === 'timeZoneName')!.value; // "GMT-08:00"
    const [, sign, hh, mm] = /GMT([+-])(\d\d):(\d\d)/.exec(z)!;
    return (sign === '-' ? -1 : 1) * (Number(hh) * 60 + Number(mm)) * 60_000;
  };
  return local - offset(local - offset(local));
}

export class TimedWakes {
  private store: Store;
  private outbox: Outbox;

  constructor(store: Store, outbox: Outbox) {
    this.store = store;
    this.outbox = outbox;
    outbox.register({
      kind: 'wake_at',
      migrate: () => this.migrate(),
      describe: (r) => `wake_at for ${pacificTime(r.when_arg)}: ${r.payload.note}`,
      deliver: (rows, ctx) =>
        rows.map((r) => {
          const at = Number(r.when_arg);
          // A retry isn't late from downtime: the boot only says so for a wake never tried before it.
          const late = r.reason === 'target closed' ? ' (it came due while this minion was dismissed)' : r.attempts === 0 && at < ctx.bootAt && ctx.now - at >= 60_000 ? ` (${span(ctx.now - at)} late: the server was down when it came due)` : '';
          return ctx.send(r, `Wake you set for ${pacificTime(at)}${late}: ${r.payload.note}`);
        }),
    });
  }

  private wake = (r: Delivery<'wake_at'>): TimedWake => ({ id: r.id, ticket: r.to_id, at: Number(r.when_arg), note: r.payload.note, setBy: r.payload.setBy });

  /** Wakes not yet handed to the chat, in id order: every chat's, or one chat's. The ones cancel() can still stop. */
  list(ticket?: number): TimedWake[] {
    return deliveriesOf(this.store, 'wake_at', { to: ticket, states: ['waiting', 'held'] }).map(this.wake);
  }

  /** The soonest wake of `ticket`, for its list note, or null. */
  next(ticket: number): TimedWake | null {
    return this.list(ticket).sort((a, b) => a.at - b.at)[0] ?? null;
  }

  /** Set a wake; throws a message the caller can pass on when the time is past, too far out, or the chat has too many. */
  add(ticket: number, at: number, note: string, setBy: string): TimedWake {
    const now = this.outbox.clock();
    if (!Number.isFinite(at)) throw new Error('That is not a time: use "2026-11-18 09:00" (Pacific unless it ends in Z or an offset like -08:00).');
    if (at <= now) throw new Error(`${pacificTime(at)} is already past (it is ${pacificTime(now)}). Give a later time.`);
    if (at > now + MAX_AHEAD_MS) throw new Error(`${pacificTime(at)} is more than 90 days away. Set a wake nearer the date, or ask a person.`);
    if (this.list(ticket).length >= MAX_WAKES) throw new Error(`This chat already has ${MAX_WAKES} wakes pending: cancel one first.`);
    const project = this.store.getTicket(ticket)?.project_id ?? 0;
    return this.wake(this.outbox.add({ project_id: project, kind: 'wake_at', to_kind: 'minion', to_id: ticket, when_kind: 'at', when_arg: at, due: at, payload: { note, setBy }, set_by: `minion:${ticket}` }));
  }

  /** Cancel one of `ticket`'s wakes; false when it is gone (already sent, or never its own). */
  cancel(ticket: number, id: number): boolean {
    const r = this.store.getDelivery(id);
    return !!r && r.kind === 'wake_at' && r.to_kind === 'minion' && r.to_id === ticket && this.outbox.cancel(id);
  }

  /** Move the old settings key's wakes into the table, in one transaction that empties the key: none dropped. */
  private migrate() {
    const old = this.store.getSetting<TimedWake[]>(TIMED);
    if (!old) return;
    this.store.importDeliveries(
      TIMED,
      old.map((w) => ({
        id: w.id,
        project_id: this.store.getTicket(w.ticket)?.project_id ?? 0,
        kind: 'wake_at',
        to_kind: 'minion',
        to_id: w.ticket,
        when_kind: 'at',
        when_arg: w.at,
        due: w.at,
        payload: { note: w.note, setBy: w.setBy },
        set_by: `minion:${w.ticket}`,
        origin: `${TIMED}:${createHash('sha256').update(JSON.stringify(w)).digest('hex').slice(0, 16)}`,
      })),
      this.outbox.clock(),
    );
  }
}

/**
 * relay_when_live's `after` (#2502): `raw` (#N or N, or a list) as this scheme's minions whose work must be live too. One live
 * already drops out; one dismissed unshipped, an unknown one or the caller itself is refused.
 */
export async function relayAfter(store: Store, waiters: LiveWaiters, ticket: Pick<Ticket, 'id' | 'project_id'>, raw: unknown): Promise<RelayAfter[]> {
  const asked = raw == null ? [] : Array.isArray(raw) ? raw : [raw];
  if (asked.length > 20) throw new HttpError(400, 'At most 20 minions in `after`');
  const after: RelayAfter[] = [];
  for (const a of asked) {
    const n = Number(String(a).trim().replace(/^#/, ''));
    const m = Number.isInteger(n) && n > 0 ? store.getTicketByNumber(ticket.project_id, n) : null;
    if (!m || m.kind === 'coordinator') throw new HttpError(404, `There is no minion ${String(a).slice(0, 20)} in this scheme for \`after\``);
    if (m.id === ticket.id) throw new HttpError(400, '`after` names other minions: your own work is `commit`');
    const f = await waiters.follow(m.id, 'live');
    if (f.state === 'unshipped') throw new HttpError(409, `#${m.number} was dismissed without shipping, so its work will never be live`);
    if (f.state === 'wait' && !after.some((x) => x.after === m.id)) after.push({ after: m.id, number: m.number!, base: f.base, since: f.since });
  }
  return after;
}

/**
 * update_ticket's `start_after: null` (#1823): take sealed `ticket` off its chain, leaving it sealed with its brief as held mail
 * (read when it is unsealed or woken with unpark). `note`: also set its note to say so. False when it isn't chained.
 */
export function takeOffChain(ticket: Pick<Ticket, 'id'>, by: string, { store, runner, waiters }: { store: Store; runner: Pick<Runner, 'emit' | 'send' | 'broadcastTicket'>; waiters: LiveWaiters }, note: boolean): boolean {
  const leader = store.getTicket(waiters.chains().find((c) => c.ticket === ticket.id)?.after ?? 0);
  const gone = waiters.unchain(ticket.id, (c) => (c.message ? runner.send(ticket.id, c.from, c.message, [], { brief: true, hold: true }).event.id : null));
  if (!gone) return false;
  runner.emit(ticket.id, 'note', { text: `${by} took this minion off its chain${leader ? ` behind #${leader.number}` : ''}: it stays sealed and no longer starts when that work is in. Unseal it, or message it with unpark, to start it.` });
  store.updateTicket(ticket.id, { state: 'parked', ...(note ? { note: 'sealed, off its chain' } : {}) });
  runner.broadcastTicket(ticket.id);
  return true;
}
