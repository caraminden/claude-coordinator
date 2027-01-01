// Self-hosted CI runners for every scheme (#320; Josh, 2026-11-05: "we should set up a single CI setup that
// all schemes can use"). GitHub refuses hosted Actions jobs on the caraminden account, so each scheme's repo
// gets one-job runners on the PCs that lend it CI (the runner pool, Build 11). Each runner's just-in-time config needs
// a repo admin, so Citadel asks GitHub with the scheme owner's linked GitHub login and hands the config out once; it is
// never stored. Standing runners, and the add-runner and remove-runner scripts that made them, retired in P7 (#2426).
// The caller is a machine's agent key (the Machines page), the same credential that PC already uses.
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { lendsRole, ownerAsked } from './access.ts';
import type { Machine, Project, Store } from './db.ts';
import type { GithubLink } from './github-link.ts';
import type { MachineRelay } from './machines.ts';
import { HttpError } from './http.ts';
import { type RoleRow, setupFailed } from './machine-roles.ts';
import { repoSlug } from './prlinks.ts';
import { thrown } from './thrown.ts';

/** A self-hosted runner as GitHub lists it: the fields read here, checked before use. */
interface GhRunner {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  busy?: unknown;
  labels?: unknown;
}

const API = 'https://api.github.com';
const GITHUB_WAIT_MS = 10_000;

type Fetch = typeof fetch;

/** What a runner slot gets (runner-slot.ps1, .sh): the names its runners take. Never the owner's login or token. */
export interface RunnerNames {
  scheme: string;
  /** owner/name of the scheme's repo, for config.cmd --url. */
  repo: string;
  /** The runner's label, `<scheme-slug>-ci`, which the workflows' runs-on picks. */
  label: string;
}

/** A scheme's runner label: its name in lowercase with dashes, then -ci ("Peek Auras" → peek-auras-ci, "Delve" → delve-ci); '' when its name has no a-z or 0-9. */
export function runnerLabel(schemeName: string): string {
  const slug = schemeName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug ? `${slug}-ci` : '';
}

/** Every label a scheme's runners carry: its Windows service runners', its Linux runners' (#510) and its session runner's (add-runner.ps1 -Session); none when its name makes no label. */
export function schemeLabels(schemeName: string): string[] {
  const label = runnerLabel(schemeName);
  return label ? [label, `${label}-linux`, `${label.replace(/-ci$/, '')}-desktop`] : [];
}

/**
 * Citadel's own one-job runners, by name: the runner pool's (src/runner-slots.ts poolName, `pool-m…`) and perigee's CI
 * fallback (src/runner-fallback.ts perigeeRunner, `perigee-<job>`). They come and go per job, so they never count as a
 * scheme's other runners. A new kind of one-job runner adds its prefix here.
 */
export const ONE_JOB_RUNNER = /^(?:pool|perigee)-/i;

/** The scheme a caller names: its id, its name (any case) or its label's slug. Throws a 409 when that names more than one. */
export function findScheme(store: Store, ref: unknown): Project | undefined {
  if (typeof ref === 'number' || (typeof ref === 'string' && /^\d+$/.test(ref))) return store.getProject(Number(ref));
  if (typeof ref !== 'string' || !ref.trim()) return undefined;
  const want = ref.trim().toLowerCase();
  const label = `${want.replace(/-ci$/, '')}-ci`;
  const found = store.listProjects().filter((p) => p.name.toLowerCase() === want || runnerLabel(p.name) === label);
  if (found.length > 1) throw new HttpError(409, `"${ref}" names more than one scheme (${found.map((p) => `${p.name}, id ${p.id}`).join('; ')}); pass its id instead.`);
  return found[0];
}

/**
 * Whether this machine's key may fetch the scheme's runner names, or list its runners. Its CI role on: if lent there, and a person's
 * own one's owner is in the scheme (access.ts lendsRole). A CI runner host, or a row a runner agent connected to, with
 * CI off: never. A machine no runner agent has connected to yet that never had CI switched on (the first connection
 * switches it on, lent where the machine is: MachineRelay.connectRunner): if its owner is in the scheme (an admin is in
 * all of them; every machine has an owner, Build 10 H1, and one with none fetches nothing). The token lets a PC run the repo's CI jobs,
 * which a member can already do by pushing a workflow.
 */
export function mayFetch(store: Store, machine: Machine, project: Project): boolean {
  const role = store.machineRoles(machine.id).find((r) => r.role === 'ci');
  const ci = role?.on ?? false;
  // A PC's row a runner agent has connected to is one too: its CI role decides, so off is off.
  if (ci || role?.setup?.runner_agent) return lendsRole(store, machine, 'ci', project);
  return ownerAsked(store, machine.owner_id, [machine.owner_id ?? -1], project.id);
}

/** A PC lends CI to the scheme: its CI role is on and the scheme ticked (and, for a person's own, they're in it). A one-job runner's config needs it (#2269). */
export function lendsCi(store: Store, machine: Machine, project: Project): boolean {
  return (store.machineRoles(machine.id).find((r) => r.role === 'ci')?.on ?? false) && lendsRole(store, machine, 'ci', project);
}

/**
 * The ids of `projects` this machine lends CI to: `lendsCi` for each, but its roles read once and the names setupFailed
 * reads taken from `projects`, so a pass over many schemes costs one read, not several per scheme (#2587: the pool's
 * machine list ran `lendsCi` for every machine and scheme, up to 3 times a look, and held the server for up to a second).
 * `projects` must be every scheme: a failed line from before lines named their scheme is read by name against it.
 */
export function ciSchemes(store: Store, machine: Machine, projects: readonly Project[], roles: readonly RoleRow[] = store.machineRoles(machine.id)): number[] {
  const ci = roles.find((r) => r.role === 'ci')!;
  if (!ci.on) return [];
  const names = () => new Map(projects.map((p) => [p.id, p.name] as const));
  return projects.filter((p) => ci.projects.includes(p.id) && !setupFailed(ci, p.id, names) && ownerAsked(store, machine.owner_id, [machine.owner_id ?? -1], p.id)).map((p) => p.id);
}

/**
 * Whether this machine hosts CI (its role on, or a runner agent connected) and its owner is in the scheme: enough to report
 * a slot's end there, so a PC that just stopped lending to the scheme still gets its last runner cleaned up (#2269).
 */
export function hostsCi(store: Store, machine: Machine, project: Project): boolean {
  const role = store.machineRoles(machine.id).find((r) => r.role === 'ci');
  return Boolean(role?.on || role?.setup?.runner_agent) && ownerAsked(store, machine.owner_id, [machine.owner_id ?? -1], project.id);
}

/**
 * The config with the runner's own self-update off: slots link to one shared copy of the runner program, which an update
 * from inside a job would rewrite under every slot, so the agent updates the copy between jobs instead (runner-slot.ps1
 * Update). The runner reads `disableUpdate` from `.runner`, one of the config's base64 files. A config in a shape this
 * doesn't know passes unchanged.
 */
export function noSelfUpdate(encoded: string): string {
  try {
    const files = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as Record<string, unknown>;
    if (typeof files['.runner'] !== 'string') return encoded;
    const runner = JSON.parse(Buffer.from(files['.runner'], 'base64').toString('utf8')) as Record<string, unknown>;
    if (!runner || typeof runner !== 'object' || Array.isArray(runner)) return encoded;
    runner.disableUpdate = true;
    files['.runner'] = Buffer.from(JSON.stringify(runner)).toString('base64');
    return Buffer.from(JSON.stringify(files)).toString('base64');
  } catch {
    return encoded;
  }
}

export class RunnerTokens {
  private store: Store;
  private link: GithubLink;
  private fetch: Fetch;
  /** False in a boot check or preview: they run on a copy of the data and must not reach GitHub. */
  private live: boolean;
  constructor(store: Store, link: GithubLink, live: boolean, fetch: Fetch = globalThis.fetch) {
    this.store = store;
    this.link = link;
    this.live = live;
    this.fetch = fetch;
  }

  /** The repo and label of `schemeRef` for `machine`'s runner slot (runner-slot.ps1, .sh), asking GitHub nothing. Throws an HttpError saying why not. */
  names(machine: Machine, schemeRef: unknown): RunnerNames {
    const project = findScheme(this.store, schemeRef);
    // A scheme this machine can't act for looks the same as one that doesn't exist.
    if (!project || !mayFetch(this.store, machine, project)) throw new HttpError(404, `No scheme "${String(schemeRef ?? '')}" that machine ${machine.name} may run CI for`);
    const { slug, label } = this.repoOf(project);
    return { scheme: project.name, repo: slug, label };
  }

  /**
   * A just-in-time config for one one-job runner of `project`'s repo (runner pool P2, #2269), as its owner, named `name` with
   * exactly `labels`, working in the slot's `_work`. Only for a machine whose CI role is on and lent to the scheme
   * (`lendsCi`). The config is a credential: the caller hands it out once (src/runner-slots.ts) and never stores or logs it.
   */
  async jit(machine: Machine, project: Project, name: string, labels: string[]): Promise<string> {
    if (!lendsCi(this.store, machine, project)) throw new HttpError(404, `No scheme "${project.name}" that machine ${machine.name} runs CI for`);
    const { slug, owner, ownerToken, hint } = this.repoOf(project);
    const ask = () => this.github(ownerToken, 'POST', `/repos/${slug}/actions/runners/generate-jitconfig`, { name, runner_group_id: 1, labels, work_folder: '_work' });
    let r = await ask();
    // shortcut: listed() reads GitHub's first page (100 runners), so a stale name past it keeps its 409; page it when a repo nears that many.
    // "Already exists": a start for this job whose runner never came up, as across a server handover (Peek, 2026-11-28). A
    // one-job runner's name is its job's, so one offline and idle is that dead start's: taken off, and asked again once.
    if (r.status === 409 && ONE_JOB_RUNNER.test(name)) {
      const stale = (await this.listed(project)).find((x) => x.name === name && x.status === 'offline' && !x.busy);
      if (stale) {
        // False: something else took it off meanwhile, which frees the name as well.
        await this.removeById(project, stale.id);
        r = await ask();
      }
    }
    if (r.status !== 201) throw new HttpError(502, await refused(r, owner.name, slug, hint));
    const body = (await r.json().catch(() => ({}))) as { encoded_jit_config?: unknown };
    if (typeof body.encoded_jit_config !== 'string' || !/^[A-Za-z0-9+/=]{100,}$/.test(body.encoded_jit_config)) throw new HttpError(502, `GitHub answered ${r.status} without a runner config`);
    return noSelfUpdate(body.encoded_jit_config);
  }

  /** Take the runner with GitHub id `id` off `project`'s repo, as its owner; false when GitHub no longer has it. GitHub refuses (502 here) while it runs a job. */
  async removeById(project: Project, id: number): Promise<boolean> {
    const { slug, owner, ownerToken, hint } = this.repoOf(project);
    const r = await this.github(ownerToken, 'DELETE', `/repos/${slug}/actions/runners/${id}`);
    if (r.status === 404) return false;
    if (r.status !== 204) throw new HttpError(502, await refused(r, owner.name, slug, hint));
    return true;
  }

  /** The runners GitHub lists for a scheme's repo, asked with the owner's login (#328). */
  async listed(project: Project): Promise<Listed[]> {
    const { slug, owner, ownerToken, hint } = this.repoOf(project);
    const r = await this.github(ownerToken, 'GET', `/repos/${slug}/actions/runners?per_page=100`);
    if (r.status !== 200) throw new HttpError(502, await refused(r, owner.name, slug, hint));
    const body = (await r.json().catch(() => null)) as { runners?: (GhRunner | null)[] } | null;
    // Not an empty list: a stale one-job runner's name would look free (jit).
    if (!Array.isArray(body?.runners)) throw new HttpError(502, `GitHub sent a list of ${slug}'s runners Citadel can't read`);
    return body.runners.flatMap((x) => (x && Number.isSafeInteger(x.id) ? [{ id: Number(x.id), name: String(x.name), status: String(x.status), busy: x.busy === true, labels: (Array.isArray(x.labels) ? x.labels : []).map((l: { name?: unknown } | null) => String(l?.name)) }] : []));
  }

  /** The scheme's repo, owner, owner's GitHub token and runner label; throws an HttpError saying what's missing. */
  private repoOf(project: Project) {
    if (!this.live) throw new HttpError(403, 'A boot check or preview never asks GitHub about runners');
    const slug = repoSlug(project.repo_url);
    if (!slug) throw new HttpError(409, `${project.name} has no GitHub repo, so it has no runners; set its repo in the scheme's settings first.`);
    const owner = this.store.getUser(project.owner_id ?? -1);
    if (!this.link.configured) throw new HttpError(409, "Citadel has no GitHub linking set up, so it holds no one's GitHub login to ask with.");
    const ownerToken = owner ? this.link.token(owner) : null;
    if (!owner || !ownerToken) throw new HttpError(409, `${owner?.name ?? "The scheme's owner"} (who owns ${project.name}) hasn't linked a working GitHub in Settings → Your account, so Citadel can't ask GitHub for runners of ${slug}.`);
    const label = runnerLabel(project.name);
    if (!label) throw new HttpError(409, `${project.name}'s name has no letters a-z or digits to make a runner label from; rename the scheme first.`);
    // Two schemes with one label would share runs-on, and one's jobs could run on the other's runner.
    const twin = this.store.listProjects().find((p) => p.id !== project.id && runnerLabel(p.name) === label);
    if (twin) throw new HttpError(409, `${project.name} and ${twin.name} would share the runner label ${label}; rename one first.`);
    return { slug, owner, ownerToken: ownerToken.secret, label, hint: this.link.installHint(ownerToken.limited, slug) };
  }

  private async github(token: string, method: string, path: string, body?: object): Promise<Response> {
    try {
      return await this.fetch(`${API}${path}`, {
        method,
        signal: AbortSignal.timeout(GITHUB_WAIT_MS),
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'Citadel', ...(body && { 'Content-Type': 'application/json' }) },
        ...(body && { body: JSON.stringify(body) }),
      });
    } catch (err) {
      throw new HttpError(502, `Couldn't reach GitHub (${thrown(err).message ?? err}); try again.`);
    }
  }
}

/** Whether a line says GitHub refused a scheme's login (refused() below, repoOf's unlinked one): that scheme's trouble, no PC's. Saved set-ups are known by it: reworded, keep matching the old words too. */
export const schemeRefused = (text: string) => /'s GitHub (login (isn't an admin of|can't manage runners on)|link (stopped working|lacks the repo permission))|hasn't linked a working GitHub/.test(text) && !/rate limit/i.test(text);

/** Why GitHub wouldn't mint the token: a dead link, a missing scope, or a login that isn't the repo's admin. */
async function refused(r: Response, ownerName: string, slug: string, hint = ''): Promise<string> {
  const body = (await r.json().catch(() => null)) as { message?: string } | null;
  const said = body?.message ? `GitHub said "${body.message}" (${r.status})` : `GitHub answered ${r.status}`;
  if (r.status === 401) return `${ownerName}'s GitHub link stopped working; they link it again in Settings → Your account. (${said})`;
  // A limited link (#464) is refused like a missing repo where the App isn't installed.
  if (hint && (r.status === 403 || r.status === 404)) return `${ownerName}'s GitHub login can't manage runners on ${slug}: registering one needs admin on the repo.${hint} (${said})`;
  // A limited link has no scopes to lack.
  const scopes = r.headers.get('x-oauth-scopes');
  if (!hint && scopes !== null && !scopes.split(/[ ,]+/).includes('repo')) return `${ownerName}'s GitHub link lacks the repo permission, which runner tokens need; they link it again in Settings → Your account. (${said})`;
  // GitHub answers 404 (or 403) when the login isn't an admin of the repo: registering runners needs admin.
  if (r.status === 403 || r.status === 404) return `${ownerName}'s GitHub login isn't an admin of ${slug} (or the repo is gone or renamed), and registering a runner needs admin on the repo. (${said})`;
  return said;
}

// ---------- runner jobs (#328) ----------
// Josh, 2026-11-05: "Citadel installs it itself". A CI runner agent (public/runner-agent.mjs) runs elevated on
// the desktop and does three things for a scheme: add its runners, list what's there, remove its runners. People
// and minions ask for one here. An add or remove ends in one note in the scheme Taskmaster's chat, its output
// collapsed under it; a list notes nothing (Josh, 2026-11-05: "this seems too spammy, can we consolidate these
// messages?"): it changes nothing, and the caller already has its output.

/** The runner jobs left: list a PC's runner services, and read its runner logs (#2443); add and remove retired with standing runners, Build 11 P7. */
export type RunnerOp = 'list' | 'logs';
/** Which agent a job goes to (#510): the Windows one, or a Linux one (in WSL on a Windows PC, or plain Linux), whose runners take the label <scheme-slug>-ci-linux. */
export type RunnerOs = 'windows' | 'linux';

// ---- The runner agent updates itself (#2310; Cara, 2026-11-28: "Can we make it able to update itself?") ----
// Citadel sends each runner agent the SHA-256 of every file its install put in its folder, as this server serves them;
// the agent fetches the ones that differ over the address it already dials, checks each hash, and swaps them between
// jobs (public/runner-agent.mjs SelfUpdate).

/** What each OS's agent keeps in its folder: install-runner-agent.ps1's and .sh's download lists, which test/runner-self-update.test.ts pins. */
export const AGENT_FILES: Record<RunnerOs, readonly string[]> = {
  windows: ['runner-agent.mjs', 'tool-install.mjs', 'list-runners.ps1', 'sample-load.ps1', 'runner-slot.ps1', 'launch-slot.ps1', 'install-msvc.ps1', 'install-tools.ps1'],
  linux: ['runner-agent.mjs', 'tool-install.mjs', 'list-runners.sh', 'runner-slot.sh', 'launch-slot.sh'],
};

/** One OS's files by name, each its SHA-256, and their version: what the Machines row shows (public/runner-agent.mjs filesVersion makes the same). */
export type RunnerManifest = { version: string; files: Record<string, string> };

export const filesVersion = (files: Record<string, string>) =>
  createHash('sha256')
    .update(
      Object.keys(files)
        .sort()
        .map((n) => `${n} ${files[n]}\n`)
        .join(''),
    )
    .digest('hex')
    .slice(0, 12);

/** Each OS's manifest from the bodies as served; null for an OS with a file missing, which no agent should chase. */
export function runnerManifests(body: (name: string) => Buffer | undefined): Record<RunnerOs, RunnerManifest | null> {
  const one = (os: RunnerOs): RunnerManifest | null => {
    const files: Record<string, string> = {};
    for (const name of AGENT_FILES[os]) {
      const b = body(name);
      if (!b) return null;
      files[name] = createHash('sha256').update(b).digest('hex');
    }
    return { version: filesVersion(files), files };
  };
  return { windows: one('windows'), linux: one('linux') };
}

/** Where an agent's update stands, as it reports it (POST /api/machines/runner-update), checked. */
export type RunnerUpdate = { version: string; state: 'current' | 'waiting' | 'updating' | 'failed'; why: string; at: number };
const UPDATE_STATES = new Set(['current', 'waiting', 'updating', 'failed']);

export function runnerUpdate(body: { version?: unknown; state?: unknown; why?: unknown }, now = Date.now()): RunnerUpdate {
  if (typeof body.version !== 'string' || !/^[0-9a-f]{12}$/.test(body.version)) throw new HttpError(400, 'version must be 12 hex digits');
  if (typeof body.state !== 'string' || !UPDATE_STATES.has(body.state)) throw new HttpError(400, 'state must be current, waiting, updating or failed');
  const why = typeof body.why === 'string' ? body.why.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 300) : '';
  return { version: body.version, state: body.state as RunnerUpdate['state'], why, at: now };
}
/** A job as people and tools see it: what was asked, by whom, and how it ended (ok null while running). */
export interface RunnerJobView {
  op: RunnerOp;
  os: RunnerOs;
  scheme: string;
  machine: string;
  by: string;
  started_at: number;
  finished_at: number | null;
  ok: boolean | null;
  text: string;
}

/** A runner as GitHub lists it, checked. */
export interface Listed {
  id: number;
  name: string;
  status: string;
  busy: boolean;
  labels: string[];
}

/** A 409 that passes: a runner job is going for the scheme, or on the agent asked. */
export class RunnerBusy extends HttpError {
  constructor(message: string) {
    super(409, message);
  }
}

/** A runner of the PC `host`: its name is the hostname, or starts with it and a dash (DESK-2). shortcut: a hostname that is another's name plus -something (desk, desk-2) is told apart by the dash only, fix when two PCs are named like that. */
export function onHost(name: string, host: string | undefined): boolean {
  const h = host?.toLowerCase();
  return !h || name.toLowerCase() === h || name.toLowerCase().startsWith(`${h}-`);
}
type Relay = Pick<MachineRelay, 'runnerMachines' | 'runnerJob' | 'runnerHost'>;

/** `host` names one PC (its machine name or its hostname); left out, the job reaches every PC. `slot` (logs only): that slot's logs too. */
export type RunnerAsk = { op: RunnerOp; os: RunnerOs; host?: string; slot?: number };

/** The ask from a route body: op list or logs (with a slot of 1 to 16, maybe) and an os (default windows). add and remove are retired. Throws a 400 otherwise. */
export function runnerAsk(body: { op?: unknown; os?: unknown; host?: unknown; slot?: unknown }): RunnerAsk {
  if (body.op === 'add' || body.op === 'remove') throw new HttpError(400, `${body.op} is retired (the runner pool, 2026-11-29): the pool starts a one-job runner for each CI job, so no scheme needs runners added or taken off`);
  if (body.op !== 'list' && body.op !== 'logs') throw new HttpError(400, 'op must be list or logs');
  const os = body.os ?? 'windows';
  if (os !== 'windows' && os !== 'linux') throw new HttpError(400, 'os must be windows or linux');
  const ask: RunnerAsk = { op: body.op, os };
  // logs (#2443): with a slot (1 to 16), that slot's logs as well as the agent's.
  if (body.slot !== undefined && body.slot !== null) {
    if (ask.op !== 'logs') throw new HttpError(400, 'slot goes with logs only');
    if (!Number.isInteger(body.slot) || (body.slot as number) < 1 || (body.slot as number) > 16) throw new HttpError(400, 'slot must be a whole number from 1 to 16');
    ask.slot = body.slot as number;
  }
  if (body.host === undefined || body.host === null || body.host === '') return ask;
  if (typeof body.host !== 'string' || !/^[^\p{Cc}]{1,64}$/u.test(body.host)) throw new HttpError(400, "host must be a PC's machine name or hostname, 1 to 64 characters");
  return { ...ask, host: body.host };
}

export class RunnerJobs {
  private store: Store;
  private relay: Relay;
  /** The running or last job of each scheme, by scheme id. */
  private jobs = new Map<number, { view: RunnerJobView; done: Promise<void> }>();
  /** Machines with a job out: an agent runs one at a time. */
  // By `<machine id>:<os>`: a PC's Windows and Linux runner agents (one row since Build 7 M2b) each take their own job.
  private busy = new Set<string>();

  constructor(store: Store, relay: Relay) {
    this.store = store;
    this.relay = relay;
  }

  /**
   * List `project`'s runner services, or read the runner logs (logs), on every PC asked, for person `askerId`, who must be a member (an admin is in every
   * scheme). It runs in the background: wait() follows it. Throws an HttpError when it can't start, before anything reaches the PC.
   */
  async start(project: Project, askerId: number | null, ask: RunnerAsk): Promise<RunnerJobView> {
    const asker = askerId === null ? undefined : this.store.getUser(askerId);
    if (!asker || asker.disabled_at || !this.store.canSee({ uid: asker.id, admin: !!asker.admin }, project.id)) {
      throw new HttpError(403, `Only ${project.name}'s members can list or read its CI runners, and this ask isn't from one.`);
    }
    const running = this.jobs.get(project.id);
    if (running && running.view.ok === null) throw new RunnerBusy(`${project.name} already has a runner job running (asked by ${running.view.by}); wait for it.`);
    const online = this.relay.runnerMachines(ask.os).filter((m) => mayFetch(this.store, m, project));
    const named = ask.host?.toLowerCase();
    const machines = named ? online.filter((m) => m.name.toLowerCase() === named || this.relay.runnerHost(m.id, ask.os)?.toLowerCase() === named) : online;
    if (online.length && !machines.length) {
      throw new HttpError(409, `No CI runner host named ${ask.host} may act for ${project.name} here; the ones online are ${online.map((m) => `${m.name} (${this.relay.runnerHost(m.id, ask.os) ?? '?'})`).join(', ')}.`);
    }
    if (!machines.length) {
      const where = ask.os === 'linux' ? 'Linux CI runner agent' : 'CI runner agent';
      const install = ask.os === 'linux' ? '"Linux runners in WSL" or "Linux runners on plain Linux"' : '"Install the runner agent"';
      throw new HttpError(
        409,
        `No ${where} that may act for ${project.name} is online. It is installed once on each PC that hosts CI (tools/ci-runner/README.md, ${install}); if it is installed, that PC is off or asleep${ask.os === 'linux' ? ', its WSL is stopped' : ''}, or its owner (an admin, for a shared one) hasn't added ${project.name} to it under Settings → Machines.`,
      );
    }
    // A logs job with a slot names the slot folder by its repo, which only Citadel knows from the scheme.
    const repo = ask.op === 'logs' && ask.slot !== undefined ? repoSlug(project.repo_url)?.split('/').pop() : undefined;
    if (ask.op === 'logs' && ask.slot !== undefined && !repo) throw new HttpError(409, `${project.name} has no GitHub repo, so it has no slot folders to read; set its repo in the scheme's settings first.`);
    // A job reaches every PC asked, which must all be free.
    if (machines.some((m) => this.busy.has(`${m.id}:${ask.os}`)))
      throw new RunnerBusy(
        `The runner agent on ${machines
          .filter((m) => this.busy.has(`${m.id}:${ask.os}`))
          .map((m) => m.name)
          .join(', ')} is busy with another scheme's job; try again in a few minutes.`,
      );
    const view: RunnerJobView = { op: ask.op, os: ask.os, scheme: project.name, machine: machines.map((m) => m.name).join(', '), by: asker.name, started_at: Date.now(), finished_at: null, ok: null, text: '' };
    for (const m of machines) this.busy.add(`${m.id}:${ask.os}`);
    const job = ask.op === 'logs' ? { op: 'logs' as const, ...(repo ? { repo, slot: ask.slot } : {}) } : { op: 'list' as const };
    const done = this.run(machines, job, ask.os, view)
      .catch((err) => Object.assign(view, { ok: false, text: `Citadel failed while following the job: ${err?.message ?? err}`, finished_at: Date.now() }))
      .finally(() => {
        for (const m of machines) this.busy.delete(`${m.id}:${ask.os}`);
      }) as Promise<void>;
    this.jobs.set(project.id, { view, done });
    return { ...view };
  }

  private async run(machines: Machine[], job: Parameters<Relay['runnerJob']>[1], os: RunnerOs, view: RunnerJobView) {
    let ok = true;
    const parts: string[] = [];
    for (const machine of machines) {
      const r = await this.relay.runnerJob(machine.id, job, os);
      const out = r.output.trim() || '(it printed nothing)';
      parts.push(machines.length > 1 ? `== ${machine.name} ==\n${out}` : out);
      ok = ok && r.ok;
    }
    Object.assign(view, { ok, text: parts.join('\n\n'), finished_at: Date.now() });
  }

  /** The scheme's running or last job, waiting up to `waitMs` for a running one to end; null if it has had none since the server started. */
  async wait(projectId: number, waitMs: number): Promise<RunnerJobView | null> {
    const job = this.jobs.get(projectId);
    if (!job) return null;
    if (job.view.ok === null && waitMs > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        job.done,
        new Promise((r) => {
          timer = setTimeout(r, waitMs);
        }),
      ]);
      clearTimeout(timer);
    }
    return { ...job.view };
  }
}

/**
 * Whether a job's labels name one of GitHub's standard hosted runners, free on a public repo. Larger runners, billed on any
 * repo, have names of their own (ubuntu-latest-8-cores, macos-latest-xlarge), so a name this doesn't know counts as one.
 * https://docs.github.com/en/actions/reference/runners/github-hosted-runners
 */
const standardHosted = (labels: string[]): boolean => labels.length === 1 && /^(ubuntu-(latest|slim|\d\d\.04(-arm)?)|windows-(latest|20\d\d(-vs20\d\d)?|11(-vs20\d\d)?-arm)|macos-(latest|\d\d(-intel)?))$/i.test(labels[0]);

/**
 * Where the next run of a workflow whose last one had these `jobs` goes (#3250): the scheme's own runners, GitHub's standard
 * ones ('free' on a public repo), or what may be billed ('unknown' too: no jobs or labels to read, or a job since
 * moved onto GitHub by the repo variable CI_RUNNER=github, the kit's convention (`toGithub`), which doesn't show the runner it gets).
 */
export function runnersFor(jobs: { labels: string[]; conclusion: string | null }[], toGithub: boolean): 'own' | 'free' | 'unknown' {
  const own = (j: { labels: string[] }) => j.labels.some((l) => l.toLowerCase() === 'self-hosted');
  if (!jobs.length) return 'unknown';
  if (!toGithub && jobs.every(own)) return 'own';
  return jobs.every((j) => standardHosted(j.labels) || (own(j) && (!toGithub || j.conclusion === 'skipped'))) ? 'free' : 'unknown';
}
