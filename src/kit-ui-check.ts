/**
 * The kit check (#2830; Cara, 2026-12-22, "Yes, build it"): when a deploy changes Citadel's live UI kit (public/ui/), each
 * scheme whose tests load that kit gets one CI run on its main as it is now. Passing before and failing now, twice (the
 * failed jobs are re-run once, for a flake): its Taskmaster and the minions that shipped the kit change each hear once.
 * Red the same way before, a flake, a run that never started or was cancelled: nobody does.
 *
 * Affected schemes are read from their repos before each run (loadsKit), so one that starts loading the kit in its tests
 * later is picked up with nothing to set. Its main may never run CI itself (Theory of Crafting's runs on land/** only), so
 * "before" is the newest verdict on any of main's own commits, and the run goes on a scratch branch, as #2824's do.
 *
 * A paused scheme's check waits for its resume. With no state saved, the first deploy only notes what is live. Deploys that come during a run wait for its end and share
 * the next one. Messages go through the outbox before the state is saved, each under a key of its own, so a restart at any point
 * neither loses nor repeats one.
 */
import { promisify } from 'node:util';
import type { Project, Store } from './db.ts';
import type { Suspect, Watched } from './deploy-watch.ts';
import { type CiLog, type CiRun, excerpt, failures, type KitCi, type KitUiCi, sameRed } from './kit-sync-ci.ts';
import type { Outbox } from './outbox.ts';
import { pacific } from './pacific.ts';
import { repoSlug } from './repo-slug.ts';
import type { GithubEnv } from './scheme-repo.ts';
import { execFile } from './program-thread.ts';

/** Settings key: the commit last seen live, and each scheme's check. */
export const KIT_UI_KEY = 'kit-ui-check';
export const KIT_UI = 'public/ui/';

const MIN = 60_000;
/** A check that got no verdict (cancelled, never started, GitHub silent) is tried again this much later, MAX_TRIES times in all; then the next kit change tries. */
export const RETRY_MS = 10 * MIN;
export const MAX_TRIES = 3;
/** No run has shown up this long after its push. */
const START_MS = 15 * MIN;
/** A run queued or going this long gives no verdict: its runners are off. */
const RUN_MS = 3 * 60 * MIN;
/** A push that started no run this long after it gets the workflow dispatched instead, when it can be. */
export const DISPATCH_MS = 2 * MIN;
/** How long an ended run's log may take to be readable; after that the news goes out with the link alone. */
const LOG_MS = 10 * MIN;

type Deploy = Pick<Watched, 'prev' | 'commit' | 'at'>;

/** How the scheme's CI stood on main: a run on GitHub, or the last check. `failures` is unset when a red one's log can't be read. */
interface Verdict {
  red: boolean;
  failures?: string[];
  at: number;
  url: string;
  run: number;
  sha: string;
  path: string;
  branch: string;
  event?: string;
}
interface Check {
  sha: string;
  path: string;
  /** The scratch branch the run was started on; none when a run main's commit already had is read. */
  ref?: string;
  /** The newest kit deploy this run tests. */
  live: number;
  since: number;
  id?: number;
  /** The run's attempt when the check took it on: a later one is the re-run, asked for here or by a person. */
  attempt: number;
  /** Its workflow can be dispatched, for a push that starts no run. */
  dispatch?: boolean;
  /** Set once its failed jobs run again: the attempt that failed first. */
  again?: number;
  before: Verdict | null;
}
interface SchemeCheck {
  /** Kit deploys no verdict covers yet, oldest first. */
  deploys: Deploy[];
  /** When to start the next run; null waits for the next kit change. */
  due: number | null;
  tries: number;
  run?: Check;
  last?: Verdict;
  /** The break its Taskmaster was told of, until its main is green again: CI health doesn't wake it again for the same one. */
  told?: { path: string; failures: string[]; at: number };
  /** Its Taskmaster was asked about paid runners. */
  asked?: boolean;
}
export interface KitUiState {
  live: string | null;
  schemes: Record<string, SchemeCheck>;
}

export interface KitUiDeps {
  store: Store;
  outbox: Outbox;
  /** This server's checkout: the kit's own history. */
  dir: string;
  /** The schemes that may be checked: not this server's own (its CI has the kit's tests). */
  schemes(): Project[];
  /** A paused scheme's check waits for its resume (ADR 0054). */
  paused(p: Project): boolean;
  /** The scheme owner's GitHub login, as every server read of a scheme's repo (#321). */
  env(p: Project): GithubEnv;
  ci: KitUiCi;
  log(repo: string, run: number, env: GithubEnv): Promise<CiLog | null>;
  /** The minions that shipped a deploy, and its commits none did. */
  who(d: Deploy): Promise<{ suspects: Suspect[]; unowned: { sha: string; subject: string }[] }>;
  /** The run CI health woke the scheme's Taskmaster about since `since`, for this workflow red on main. */
  alerted(project: number, path: string, since: number): number | null;
  now?: () => number;
}

const run = promisify(execFile);
const git = async (cwd: string, args: string[]) => (await run('git', args, { cwd, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 << 20 })).stdout;
const listed = (out: string) => out.split('\n').filter(Boolean);
/** git grep exits 1 when nothing matches. */
const grep = (cwd: string, args: string[]) =>
  git(cwd, ['grep', '-lIE', ...args]).then(listed, (err: { code?: unknown }) => {
    if (err.code === 1) return [];
    throw err;
  });

/** Where a repo keeps its tests, their runner's settings and its CI. */
const TESTS = ['**/*.test.*', '**/*.spec.*', '**/test/**', '**/tests/**', '**/__tests__/**', '**/e2e/**', '**/*vitest*', '**/*playwright*', '**/*jest*', '**/vite.config.*', '.github/workflows/*'].map((g) => `:(glob)${g}`);
const ADDRESS = 'CITADEL_URL|:8573|citadel\\.zip';

/**
 * Whether a scheme's tests load the live kit: one test, test-runner config or workflow file names both the kit's path and an address
 * of Citadel's. Stubs of the kit name only its path, and a dev server that proxies to it isn't a test file.
 * shortcut: a config that gets the address from a helper outside these paths is missed; name both in a comment there, or add its path.
 */
export const loadsKit = async (dir: string) => (await grep(dir, ['--all-match', '-e', '_citadel/ui', '-e', ADDRESS, 'HEAD', '--', ...TESTS])).length > 0;

const short = (sha: string) => sha.slice(0, 8);
const RED = ['failure', 'timed_out'];
const verdict = (r: CiRun) => r.status === 'completed' && (r.conclusion === 'success' || RED.includes(r.conclusion ?? ''));

/** The failing lines of `after` that `before` didn't have. */
const fresh = (before: string[], after: string[]) => after.filter((l) => !sameRed(before, [l]));

/** The `kit_ui` kind, registered before the outbox boots. `wake` messages a scheme's Taskmaster; false when it has none. */
export function registerKitUi(outbox: Outbox, wake: (project: number, text: string) => boolean): void {
  outbox.register({
    kind: 'kit_ui',
    // The minion that shipped the change is usually dismissed by now: the news reopens it, as the post-deploy watch's does.
    onDismiss: 'deliver',
    describe: (r) => `kit check: ${r.payload.text.slice(0, 120)}`,
    deliver: (rows, ctx) =>
      rows.map((r) => {
        if (r.to_kind === 'minion') return ctx.send(r, r.payload.text);
        const again = ctx.repeat(r) ? '\n\n(The server restarted while sending this, so it may repeat.)' : '';
        return wake(r.to_id, r.payload.text + again) ? { state: 'accepted' } : { state: 'drop', reason: 'no Taskmaster to wake' };
      }),
  });
}

export class KitUiCheck {
  private d: KitUiDeps;
  private chain: Promise<void> = Promise.resolve();
  private ticking = false;

  constructor(d: KitUiDeps) {
    this.d = d;
  }

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  state(): KitUiState {
    return this.d.store.getSetting<KitUiState>(KIT_UI_KEY) ?? { live: null, schemes: {} };
  }

  private edit(change: (s: KitUiState) => void) {
    const s = this.state();
    change(s);
    this.d.store.setSetting(KIT_UI_KEY, s);
  }

  /** Save a scheme's check; deploys live() added meanwhile are kept. */
  private save(id: number, c: SchemeCheck, seen: number) {
    this.edit((s) => {
      const added = (s.schemes[id]?.deploys ?? []).filter((d) => d.at > seen);
      s.schemes[id] = { ...c, deploys: [...c.deploys, ...added], ...(added.length && !c.run ? { due: this.now(), tries: 0 } : {}) };
    });
  }

  /** The server now runs `head`, for good (a restart that could still be rolled back isn't told). */
  live(head: string | null): Promise<void> {
    this.chain = this.chain.then(() => this.went(head)).catch((err) => console.error('Kit check: reading a deploy failed:', err));
    return this.chain;
  }

  private async went(head: string | null) {
    const prev = this.state().live;
    if (!head || head === prev) return;
    const at = this.now();
    // A diff, not the log: a rollback changes the kit too. One git can't make (a lost commit) counts as a change.
    const kit =
      prev !== null &&
      (await git(this.d.dir, ['diff', '--name-only', prev, head, '--', KIT_UI]).then(
        (o) => o !== '',
        () => true,
      ));
    const schemes = kit ? this.d.schemes().filter((p) => p.repo_dir && repoSlug(p.repo_url)) : [];
    this.edit((s) => {
      s.live = head;
      for (const p of schemes) {
        const c = (s.schemes[p.id] ??= { deploys: [], due: null, tries: 0 });
        c.deploys.push({ prev: prev!, commit: head, at });
        c.due = at;
        c.tries = 0;
      }
    });
  }

  /** Start the checks that are due and look at the ones going. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const { schemes } = this.state();
      for (const p of this.d.schemes()) {
        const c = schemes[p.id];
        if (!c || this.d.paused(p) || !(c.run || (c.deploys.length && c.due !== null && c.due <= this.now()))) continue;
        const seen = c.deploys.at(-1)?.at ?? 0;
        try {
          await (c.run ? this.look(p, c, c.run) : this.start(p, c));
        } catch (err) {
          console.error(`Kit check of ${p.name} failed:`, err);
          if (!c.run) this.later(p, c, 'it threw');
        }
        this.save(p.id, c, seen);
      }
    } finally {
      this.ticking = false;
    }
  }

  /** No verdict: try again later, and after MAX_TRIES at the next kit change, which this one's deploys then share. */
  private later(p: Project, c: SchemeCheck, why: string) {
    delete c.run;
    c.tries++;
    c.due = c.tries < MAX_TRIES ? this.now() + RETRY_MS : null;
    console.warn(`Kit check of ${p.name}: no verdict (${why}); ${c.due ? 'trying again' : 'the next kit change tries again'}.`);
  }

  private async start(p: Project, c: SchemeCheck) {
    const dir = p.repo_dir!;
    if (!(await loadsKit(dir))) {
      c.deploys = [];
      c.due = null;
      return;
    }
    const repo = repoSlug(p.repo_url)!;
    const env = this.d.env(p);
    const live = c.deploys.at(-1)!.at;
    const sha = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    const runs = await this.d.ci.recent(repo, env);
    if (!runs) return this.later(p, c, 'GitHub gave no list of its runs');
    const onMain = new Set(listed(await git(dir, ['rev-list', '-n', '500', 'HEAD'])));
    const flows = async (words: string) => new Set((await grep(dir, ['-e', words, 'HEAD', '--', '.github/workflows'])).map((f) => f.replace(/^HEAD:/, '')));
    const [naming, testing] = await Promise.all([flows(`_citadel/|${ADDRESS}`), flows('test|playwright|jest')]);
    const quiet = new Set((p.ci_quiet ?? '').split('\n').map((l) => l.trim()));
    // A scheme's fast lane (land/fast/**) skips tests, so its green says too little.
    const all = runs.filter((r) => onMain.has(r.sha) && r.event !== 'schedule' && !quiet.has(r.path.split('/').at(-1)!) && !r.branch.startsWith('land/fast/'));
    // The workflow that names Citadel, else one that runs tests (a lint's green says nothing of the kit), else any.
    // shortcut: one workflow a scheme, the newest of those; check each once a scheme's tests load the kit in two.
    const mine = [naming, testing].map((set) => all.filter((r) => set.has(r.path))).find((rs) => rs.length) ?? all;
    const pushed = mine.filter((r) => r.event === 'push');
    const pool = pushed.length ? pushed : mine;
    const was = pool.find((r) => verdict(r) && r.at < c.deploys[0].at);
    let before: Verdict | null = c.last && (!mine.length || mine.some((r) => r.path === c.last!.path)) ? c.last : null;
    if (was && was.at > (before?.at ?? 0)) {
      before = { red: was.conclusion !== 'success', at: was.at, url: was.url, run: was.id, sha: was.sha, path: was.path, branch: was.branch, event: was.event };
      if (before.red) before.failures = await this.read(repo, was.id, env);
    }
    const path = before?.path ?? pool[0]?.path;
    const from = before ?? pool[0];
    if (!path || !from) return this.later(p, c, "no run of its CI on any of main's commits");
    const check: Check = { sha, path, live, since: this.now(), attempt: 1, before };
    // A ship's own run on main's commit since the kit went live has tested it already, and so has one a killed server started.
    const has = runs.find((r) => r.sha === sha && r.path === path && r.at >= live && r.event !== 'schedule' && !r.branch.startsWith('land/fast/') && (r.status !== 'completed' || verdict(r)));
    if (has) {
      c.run = { ...check, id: has.id, attempt: has.attempt, ...(has.branch.includes('kit-ui/') && { ref: has.branch }) };
      return;
    }
    if (p.gh_runners !== 'ok' && (await this.d.ci.billed(repo, before?.run ?? pool[0].id, env))) {
      c.due = null;
      if (c.asked) return;
      c.asked = true;
      this.tell(
        p,
        'taskmaster',
        p.id,
        'billed',
        `Kit check: ${p.name}'s tests load Citadel's live UI kit, which just changed, but its CI runs on GitHub's paid runners, so Citadel didn't start a run. If a member says such runs are fine, set gh_runners to ok in this scheme's Minion rules and the next kit change is tested; you won't be asked again.`,
      );
      return;
    }
    const lane = /^(land\/(?:.*?\/)??)(?:ticket|kit-sync|kit-ui|build)\//.exec(from.branch)?.[1] ?? (from.branch.startsWith('land/') ? 'land/' : null);
    // Whether a push to the scratch branch starts a run is GitHub's to say (`on:` filters), so a dispatch waits to see (look()).
    const dispatch = /^\s*workflow_dispatch\b|\bon:.*workflow_dispatch/m.test(await git(dir, ['show', `HEAD:${path}`]));
    const ref = `${lane ?? 'citadel-'}kit-ui/${short(sha)}`;
    if (!(await this.d.ci.push(dir, sha, ref, env))) return this.later(p, c, 'GitHub refused the scratch branch');
    c.run = { ...check, ref, ...(dispatch && { dispatch }) };
  }

  private async dropRef(p: Project, r: Check) {
    if (r.ref) await this.d.ci.push(p.repo_dir!, null, r.ref, this.d.env(p));
  }

  private async read(repo: string, id: number, env: GithubEnv): Promise<string[] | undefined> {
    const log = await this.d.log(repo, id, env).catch(() => null);
    return log ? failures(log.text) : undefined;
  }

  private async look(p: Project, c: SchemeCheck, k: Check) {
    const repo = repoSlug(p.repo_url)!;
    const env = this.d.env(p);
    const ci: Pick<KitCi, 'run' | 'on' | 'rerun'> = this.d.ci;
    const r = k.id ? await ci.run(repo, k.id, env) : await ci.on(repo, k.sha, k.path, k.since - MIN, env, k.ref);
    if (r) k.id = r.id;
    const waited = this.now() - k.since;
    if (!r && !k.id && k.ref && k.dispatch && waited >= DISPATCH_MS) {
      delete k.dispatch;
      if (await this.d.ci.dispatch(repo, k.path, k.ref, env)) return;
      await this.dropRef(p, k);
      return this.later(p, c, 'GitHub refused the dispatch');
    }
    if (r?.status !== 'completed' || (k.again && r.attempt <= k.again)) {
      if (waited < (k.id ? RUN_MS : START_MS)) return;
      await this.dropRef(p, k);
      return this.later(p, c, k.id ? `${r?.url ?? `run ${k.id}`} didn't end in ${RUN_MS / MIN / 60} h` : 'no run started');
    }
    if (r.conclusion === 'success') return this.settle(p, c, k, r, []);
    if (!RED.includes(r.conclusion ?? '')) {
      await this.dropRef(p, k);
      return this.later(p, c, `${r.url} ended ${r.conclusion}`);
    }
    if (c.deploys.at(-1)!.at > k.live) {
      // The kit moved on under a red run: the newest kit is what matters, so it is tested afresh.
      await this.dropRef(p, k);
      delete c.run;
      c.due = this.now();
      return;
    }
    const log = await this.d.log(repo, r.id, env).catch(() => null);
    if (!log && this.now() - (r.updated ?? r.at) < LOG_MS) return;
    const fails = failures(log?.text ?? '');
    const b = k.before;
    // Red before too: only failures it didn't have then are news (none readable then, or none named now, is no news).
    const news = b?.red ? (b.failures && fresh(b.failures, fails)) || [] : fails;
    if (!b || (b.red && !news.length)) return this.settle(p, c, k, r, fails);
    if (r.attempt <= k.attempt) {
      if (!(await ci.rerun(repo, r.id, env))) {
        await this.dropRef(p, k);
        return this.later(p, c, `GitHub refused to re-run ${r.url}`);
      }
      k.again = r.attempt;
      k.since = this.now();
      return;
    }
    await this.report(p, c, k, r, news, log);
    c.told = { path: k.path, failures: fails, at: this.now() };
    await this.settle(p, c, k, r, fails);
  }

  private async settle(p: Project, c: SchemeCheck, k: Check, r: CiRun, fails: string[]) {
    await this.dropRef(p, k);
    const red = r.conclusion !== 'success';
    c.last = { red, ...(red && { failures: fails }), at: this.now(), url: r.url, run: r.id, sha: k.sha, path: k.path, branch: r.branch, event: r.event };
    if (!red) delete c.told;
    delete c.run;
    c.deploys = c.deploys.filter((d) => d.at > k.live);
    c.tries = 0;
    c.due = c.deploys.length ? this.now() : null;
  }

  /** One message, through the outbox. Its key outlives the send (a sent row stays a day), so a restart before the state is saved adds no second one. */
  private tell(p: Project, to: 'minion' | 'taskmaster', id: number, what: string, text: string) {
    const dedupe_key = `${p.id}:${what}:${to}:${id}`;
    if (this.d.store.listDeliveries({ kind: 'kit_ui', dedupe: dedupe_key }).length) return;
    this.d.outbox.add({ project_id: p.id, kind: 'kit_ui', to_kind: to, to_id: id, when_kind: 'now', due: this.now(), set_by: 'citadel', dedupe_key, payload: { text } });
  }

  private async report(p: Project, c: SchemeCheck, k: Check, r: CiRun, news: string[], log: CiLog | null) {
    const by = new Map<number, { number: number | null; subjects: string[] }>();
    const loose: string[] = [];
    for (const d of c.deploys) {
      const kit = new Set(listed(await git(this.d.dir, ['log', '--format=%H', `${d.prev}..${d.commit}`, '--', KIT_UI]).catch(() => '')));
      const { suspects, unowned } = await this.d.who(d);
      for (const s of suspects) {
        const own = s.commits.filter((x) => kit.has(x.sha)).map((x) => x.subject);
        if (own.length) by.set(s.ticketId, { number: s.number, subjects: [...(by.get(s.ticketId)?.subjects ?? []), ...own] });
      }
      loose.push(...unowned.filter((x) => kit.has(x.sha)).map((x) => `${short(x.sha)} ${x.subject}`));
    }
    const minions = [...by.values()].map((m) => `Citadel #${m.number} (${m.subjects.slice(0, 3).join('; ').slice(0, 200)})`);
    const all = [...minions, ...loose.slice(0, 5)];
    const changes = all.length > 1 ? `Several kit changes went live together, so which one did it isn't known: ${all.join(', ')}.` : all.length ? `The kit change: ${all[0]}.` : 'No commit names the change (a rollback of the kit also counts as one).';
    const was = k.before!;
    const newer = was.sha === k.sha ? 0 : Number(await git(p.repo_dir!, ['rev-list', '--count', `${was.sha}..${k.sha}`]).catch(() => 0));
    const facts = [
      `Failing: ${
        news.length
          ? news
              .slice(0, 5)
              .map((l) => `"${l}"`)
              .join(', ')
          : 'its log names no test'
      }${news.length > 5 ? ` and ${news.length - 5} more` : ''}${log?.job ? ` (job "${log.job}")` : ''}.`,
      `Run on main (${short(k.sha)}), its failed jobs re-run once: ${r.url}`,
      `Before the change, ${was.red ? 'red, but not on this' : 'passing'}, ${pacific(was.at)}: ${was.url}${newer ? ` (on ${short(was.sha)}; main has ${newer} newer commit${newer > 1 ? 's' : ''} since, which could be the cause instead)` : ''}`,
      changes,
    ].join('\n');
    const block = log ? `\n\`\`\`\n${excerpt(log.text).replaceAll('```', "'''")}\n\`\`\`` : '';
    const when = pacific(c.deploys[0].at);
    const key = `${r.id}:${r.attempt}`;
    const alert = this.d.alerted(p.id, k.path, k.live);
    const alerted = alert === null ? undefined : await this.read(repoSlug(p.repo_url)!, alert, this.d.env(p));
    // Only an alert that shows this same failure stands in for the message.
    const heard = !!alerted && news.length > 0 && !fresh(alerted, news).length;
    if (!heard)
      this.tell(
        p,
        'taskmaster',
        p.id,
        key,
        `Kit check: ${p.name}'s tests fail on main since a change to Citadel's live UI kit (${KIT_UI}) went live ${when}. Until it is fixed, ships here go red on it too.\n${facts}\nGet it fixed: start a minion if the tests rely on something the kit never promised (a mock that differs from the real part, say). If the kit itself broke, tell Citadel's Taskmaster. ${by.size ? `${by.size > 1 ? 'Those minions have' : 'That minion has'} been told too.` : ''}${block}`,
      );
    for (const [id] of by)
      this.tell(
        p,
        'minion',
        id,
        key,
        `Kit check: ${p.name}'s tests fail on main since ${by.size > 1 ? 'your kit change and others' : 'your change to the live UI kit'} went live ${when}.\n${facts}\nLook at whether the kit broke something apps rely on: if so, fix it here. If only that scheme's test is off, its Taskmaster ${heard ? 'was already woken by the CI alert for this red, without the cause: message the Taskmaster (relay) to pass it on' : 'has this too and gets it fixed there'}; don't edit its repo.${block}`,
      );
  }

  /** CI health found this workflow red on the scheme's main: whether its Taskmaster already heard of that break from here. */
  async heard(p: Project, file: string, runId: number): Promise<boolean> {
    const told = this.state().schemes[p.id]?.told;
    const repo = repoSlug(p.repo_url);
    if (!told || !repo || !told.path.endsWith(`/${file}`)) return false;
    const env = this.d.env(p);
    const runs = await this.d.ci.recent(repo, env);
    if (!runs) return false;
    // Green on main since: this red is a new break, whatever its lines say.
    const onMain = new Set(listed(await git(p.repo_dir!, ['rev-list', '-n', '500', 'HEAD'])));
    if (runs.some((r) => r.path === told.path && r.at > told.at && r.status === 'completed' && r.conclusion === 'success' && onMain.has(r.sha))) return false;
    const now = await this.read(repo, runId, env);
    return !!now?.length && !fresh(told.failures, now).length;
  }
}
