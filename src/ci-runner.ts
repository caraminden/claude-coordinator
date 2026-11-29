// Self-hosted CI runners for every scheme (#320; Josh, 2026-11-05: "we should set up a single CI setup that
// all schemes can use"). GitHub refuses hosted Actions jobs on the caraminden account, so each scheme's repo
// gets its own runner instance on a CI PC (first Cara's desktop), installed by tools/ci-runner/add-runner.ps1. That script
// needs a runner registration token, which only a repo admin can mint, so Citadel mints it with the scheme
// owner's linked GitHub login and hands back just the token: it lasts about an hour and is never stored.
// The caller is a machine's agent key (the Machines page), the same credential that PC already uses.
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { lendsRole, ownerAsked } from './access.ts';
import type { Machine, Project, Store } from './db.ts';
import type { GithubLink } from './github-link.ts';
import type { MachineRelay } from './machines.ts';
import { HttpError } from './http.ts';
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
/** GitHub lists a repo's runners at most 100 to a page; ten pages is far past any repo here. */
const RUNNERS_PAGE = 100;
const RUNNERS_PAGES = 10;

type Fetch = typeof fetch;

/** What the installer gets: the token, when it runs out, and the names its runner takes. Never the owner's login or token. */
export interface RunnerToken {
  scheme: string;
  /** owner/name of the scheme's repo, for config.cmd --url. */
  repo: string;
  /** The runner's label, `<scheme-slug>-ci`, which the workflows' runs-on picks. */
  label: string;
  /** Null when the caller asked for the names only (`mint: false`), so a re-run can check before minting. */
  token: string | null;
  expires_at: string | null;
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
 * The per-scheme switch (Plot 11, P3): a scheme whose setting is on has its CI jobs started by the runner pool
 * (src/runner-pool.ts), one one-job runner each, and takes no standing runners; off, the default, it keeps them. A setting,
 * not a column: P6 moves every scheme over and P7 drops it. Here, not in runner-pool.ts, because runner-pool imports
 * heavy-place, which imports this file: a loop that left HEAVY_SIZES unset when heavy-place loaded first.
 */
export const poolKey = (scheme: number) => `ci_pool:${scheme}`;
export const poolOn = (store: { getSetting<T>(key: string): T | null }, scheme: number) => store.getSetting<boolean>(poolKey(scheme)) === true;

/**
 * Citadel's own one-job runners, by name: the runner pool's (src/runner-slots.ts poolName, `pool-m…`) and perigee's CI
 * fallback (src/runner-fallback.ts perigeeRunner, `perigee-<job>`). They come and go per job, so they never count as a
 * scheme's standing runners. A new kind of one-job runner adds its prefix here.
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
 * Whether this machine's key may fetch a runner token for the scheme. Its CI role on: if lent there, and a person's
 * own one's owner is in the scheme (access.ts lendsRole). A CI runner host, or a row a runner agent connected to, with
 * CI off: never. A machine no runner agent has connected to yet that never had CI switched on (the first connection
 * switches it on, lent where the machine is: MachineRelay.connectRunner): if its owner is in the scheme (an admin is in
 * all of them; every machine has an owner, Build 10 H1, and one with none fetches nothing). The token lets a PC run the repo's CI jobs,
 * which a member can already do by pushing a workflow. With `removing` (a removal token, unregister, a remove
 * job), any PC that hosts CI may: taking its own runners off a scheme it no longer lends to only stops it serving there
 * (#2064: unticking a scheme under CI removes its runners); unregister then takes off only runners named for its hosts.
 */
export function mayFetch(store: Store, machine: Machine, project: Project, removing = false): boolean {
  const role = store.machineRoles(machine.id).find((r) => r.role === 'ci');
  const ci = role?.on ?? false;
  if (removing && (ci || role?.setup?.runner_agent)) return true;
  // A PC's row a runner agent has connected to is one too: its CI role decides, so off is off.
  if (ci || role?.setup?.runner_agent) return lendsRole(store, machine, 'ci', project);
  return ownerAsked(store, machine.owner_id, [machine.owner_id ?? -1], project.id);
}

/** A PC lends CI to the scheme: its CI role is on and the scheme ticked (and, for a person's own, they're in it). A one-job runner's config needs it (#2269). */
export function lendsCi(store: Store, machine: Machine, project: Project): boolean {
  return (store.machineRoles(machine.id).find((r) => r.role === 'ci')?.on ?? false) && lendsRole(store, machine, 'ci', project);
}

/** lendsCi by its box alone, its Set up aside: a failed self-test (a GitHub lookup that timed out, say) doesn't take a scheme's standing runners off (ci-auto remove). */
export function ticksCi(store: Store, machine: Machine, project: Project): boolean {
  return store.roleTicked(machine.id, 'ci', project.id) && ownerAsked(store, machine.owner_id, [machine.owner_id ?? -1], project.id);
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
  /** Told after each token handed out and each runner taken off GitHub, for a note in the scheme Taskmaster's chat (or a runner job's, when one asked for it). */
  onFetched: (project: Project, words: string, machine: Machine) => void = () => {};

  /** The hostnames a machine's runner agents report (MachineRelay.runnerHost): a PC that may only remove takes off only runners named for them. */
  hostsOf: (machine: Machine) => string[] = () => [];

  /** Whether Citadel itself took that label off the runner and owes it back (src/runner-cap.ts): it still counts as carrying it. */
  owed: (id: number, label: string) => boolean = () => false;

  constructor(store: Store, link: GithubLink, live: boolean, fetch: Fetch = globalThis.fetch) {
    this.store = store;
    this.link = link;
    this.live = live;
    this.fetch = fetch;
  }

  /**
   * Mint a registration token (or, with kind 'remove', a removal token: remove-runner.sh's, the Windows script asks `unregister`) for `schemeRef`'s repo as its owner, for `machine`'s
   * installer; with `mint` false, only the repo and label, after the same checks, asking GitHub nothing. Throws an HttpError saying why not.
   */
  async issue(machine: Machine, schemeRef: unknown, mint = true, kind: 'register' | 'remove' = 'register'): Promise<RunnerToken> {
    const project = findScheme(this.store, schemeRef);
    // A scheme this machine can't act for looks the same as one that doesn't exist.
    if (!project || !mayFetch(this.store, machine, project, kind === 'remove')) throw new HttpError(404, `No scheme "${String(schemeRef ?? '')}" that machine ${machine.name} may fetch a runner token for`);
    const { slug, owner, ownerToken, label, hint } = this.repoOf(project);
    if (!mint) return { scheme: project.name, repo: slug, label, token: null, expires_at: null };
    const r = await this.github(ownerToken, 'POST', `/repos/${slug}/actions/runners/${kind === 'remove' ? 'remove-token' : 'registration-token'}`);
    if (r.status !== 201) throw new HttpError(502, await refused(r, owner.name, slug, hint));
    const body = (await r.json().catch(() => ({}))) as { token?: unknown; expires_at?: unknown };
    if (typeof body.token !== 'string' || !body.token) throw new HttpError(502, `GitHub answered ${r.status} without a token`);
    const expires = typeof body.expires_at === 'string' ? body.expires_at : '';
    this.onFetched(project, `Machine ${machine.name} fetched a CI runner ${kind === 'remove' ? 'removal' : 'registration'} token for ${slug} (label ${label}), made with ${owner.name}'s GitHub login${expires ? `; it runs out at ${expires}` : ''}. Citadel didn't keep it.`, machine);
    return { scheme: project.name, repo: slug, label, token: body.token, expires_at: expires || null };
  }

  /**
   * Take the runner named `name` off GitHub for `schemeRef`'s repo, as its owner, for `machine`'s remove-runner.ps1 (#476): that
   * script runs as SYSTEM and a CI job can write the runner's folder, so it no longer runs the folder's `config.cmd remove`.
   * The name may come from a file a job wrote, so it only ever picks a runner of this repo carrying `label`: the one of the
   * scheme's own labels that the kind of runner being removed has, which the script takes from what an admin made (the scheme's
   * label for a service, the logon task's for a session runner). So a forged name reaches at most another runner of that same
   * kind. A name GitHub doesn't list is already gone (`removed` false). Throws an HttpError saying why not.
   */
  async unregister(machine: Machine, schemeRef: unknown, name: unknown, label: unknown): Promise<{ scheme: string; repo: string; name: string; removed: boolean }> {
    const project = findScheme(this.store, schemeRef);
    if (!project || !mayFetch(this.store, machine, project, true)) throw new HttpError(404, `No scheme "${String(schemeRef ?? '')}" that machine ${machine.name} may remove a runner for`);
    // Only ever compared with the names GitHub lists, never put in a URL: GitHub's own limit is 64 characters.
    if (typeof name !== 'string' || !/^[^\p{Cc}]{1,64}$/u.test(name)) throw new HttpError(400, "name must be the runner's name, 1 to 64 characters");
    const { slug, owner, ownerToken, hint } = this.repoOf(project);
    const own = schemeLabels(project.name);
    if (typeof label !== 'string' || !own.includes(label)) throw new HttpError(400, `label must be one of ${own.join(', ')}: the label the runner being removed carries`);
    const answer = { scheme: project.name, repo: slug, name };
    let found: GhRunner | null | undefined;
    for (let page = 1; !found; page++) {
      const r = await this.github(ownerToken, 'GET', `/repos/${slug}/actions/runners?per_page=${RUNNERS_PAGE}&page=${page}`);
      if (r.status !== 200) throw new HttpError(502, await refused(r, owner.name, slug, hint));
      const body = (await r.json().catch(() => ({}))) as { runners?: (GhRunner | null)[] };
      const runners = Array.isArray(body.runners) ? body.runners : [];
      found = runners.find((x) => x?.name === name);
      if (!found && (runners.length < RUNNERS_PAGE || page >= RUNNERS_PAGES)) return { ...answer, removed: false };
    }
    if (!this.owed(Number(found.id), label) && (!Array.isArray(found.labels) || !found.labels.some((l: { name?: unknown } | null) => l?.name === label || l?.name === roleLabels('check', label)[0]))) {
      throw new HttpError(403, `The runner ${name} of ${slug} doesn't carry the label ${label}, so it isn't the kind of runner being removed and Citadel won't remove it; nothing changed.`);
    }
    // A PC that no longer lends to the scheme (#2064) only takes its own runners off: ones named for its hosts, as add-runner names them.
    if (!mayFetch(this.store, machine, project) && !this.hostsOf(machine).some((h) => onHost(name, h))) {
      throw new HttpError(403, `The runner ${name} of ${slug} isn't on ${machine.name}, which no longer runs CI for ${project.name}; nothing changed.`);
    }
    if (!Number.isSafeInteger(found.id)) throw new HttpError(502, `GitHub listed the runner ${name} without an id`);
    const r = await this.github(ownerToken, 'DELETE', `/repos/${slug}/actions/runners/${found.id}`);
    // Listed a moment ago and not there now: something else removed it meanwhile.
    if (r.status === 404) return { ...answer, removed: false };
    if (r.status !== 204) throw new HttpError(502, await refused(r, owner.name, slug, hint));
    this.onFetched(project, `Machine ${machine.name} took the CI runner ${name} of ${slug} off GitHub, with ${owner.name}'s GitHub login.`, machine);
    return { ...answer, removed: true };
  }

  /**
   * A just-in-time config for one one-job runner of `project`'s repo (runner pool P2, #2269), as its owner, named `name` with
   * exactly `labels`, working in the slot's `_work`. Only for a machine whose CI role is on and lent to the scheme
   * (`lendsCi`). The config is a credential: the caller hands it out once (src/runner-slots.ts) and never stores or logs it.
   * No note in the Taskmaster's chat, as a registration token gets: this runs once per CI job.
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

  /** Make `labels` a runner's custom labels, instead of those it had (GitHub's own, self-hosted and the OS, stay), as the repo's owner (#1934). */
  async setLabels(project: Project, id: number, labels: string[]): Promise<void> {
    const { slug, owner, ownerToken, hint } = this.repoOf(project);
    const r = await this.github(ownerToken, 'PUT', `/repos/${slug}/actions/runners/${id}/labels`, { labels });
    if (r.status !== 200) throw new HttpError(502, await refused(r, owner.name, slug, hint));
  }

  /** Take one custom label off a runner, as the repo's owner; one it doesn't have is already off (src/runner-cap.ts). */
  async dropLabel(project: Project, id: number, label: string): Promise<void> {
    const { slug, owner, ownerToken, hint } = this.repoOf(project);
    const r = await this.github(ownerToken, 'DELETE', `/repos/${slug}/actions/runners/${id}/labels/${encodeURIComponent(label)}`);
    if (r.status !== 200 && r.status !== 404) throw new HttpError(502, await refused(r, owner.name, slug, hint));
  }

  /** Give a runner one more custom label, as the repo's owner; false when GitHub finds no such runner. */
  async addLabel(project: Project, id: number, label: string): Promise<boolean> {
    const { slug, owner, ownerToken, hint } = this.repoOf(project);
    const r = await this.github(ownerToken, 'POST', `/repos/${slug}/actions/runners/${id}/labels`, { labels: [label] });
    if (r.status === 404) return false;
    if (r.status !== 200) throw new HttpError(502, await refused(r, owner.name, slug, hint));
    return true;
  }

  /** The runners GitHub lists for a scheme's repo, asked with the owner's login (#328). */
  async listed(project: Project): Promise<Listed[]> {
    const { slug, owner, ownerToken, hint } = this.repoOf(project);
    const r = await this.github(ownerToken, 'GET', `/repos/${slug}/actions/runners?per_page=100`);
    if (r.status !== 200) throw new HttpError(502, await refused(r, owner.name, slug, hint));
    const body = (await r.json().catch(() => null)) as { runners?: (GhRunner | null)[] } | null;
    // Not an empty list: an add would take every runner it sees later for a new one.
    if (!Array.isArray(body?.runners)) throw new HttpError(502, `GitHub sent a list of ${slug}'s runners Citadel can't read`);
    return body.runners.flatMap((x) => (x && Number.isSafeInteger(x.id) ? [{ id: Number(x.id), name: String(x.name), status: String(x.status), busy: x.busy === true, labels: (Array.isArray(x.labels) ? x.labels : []).map((l: { name?: unknown } | null) => String(l?.name)) }] : []));
  }

  /** The scheme's repo, owner, owner's GitHub token and runner label; throws an HttpError saying what's missing. */
  private repoOf(project: Project) {
    if (!this.live) throw new HttpError(403, 'A boot check or preview never asks GitHub for runner tokens');
    const slug = repoSlug(project.repo_url);
    if (!slug) throw new HttpError(409, `${project.name} has no GitHub repo, so it has nothing to register a runner with; set its repo in the scheme's settings first.`);
    const owner = this.store.getUser(project.owner_id ?? -1);
    if (!this.link.configured) throw new HttpError(409, "Citadel has no GitHub linking set up, so it holds no one's GitHub login to ask with.");
    const ownerToken = owner ? this.link.token(owner) : null;
    if (!owner || !ownerToken) throw new HttpError(409, `${owner?.name ?? "The scheme's owner"} (who owns ${project.name}) hasn't linked a working GitHub in Settings → Your account, so Citadel can't ask GitHub for a runner token for ${slug}.`);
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

export type RunnerOp = 'add' | 'list' | 'logs' | 'remove';
/** Which agent a job goes to (#510): the Windows one, or a Linux one (in WSL on a Windows PC, or plain Linux), whose runners take the label <scheme-slug>-ci-linux. */
export type RunnerOs = 'windows' | 'linux';
/** GitHub runs one job per runner, and Josh picked four of them for Peek Auras' builds. */
export const MAX_RUNNERS = 4;

// ---- The runner agent updates itself (#2310; Cara, 2026-11-28: "Can we make it able to update itself?") ----
// Citadel sends each runner agent the SHA-256 of every file its install put in its folder, as this server serves them;
// the agent fetches the ones that differ over the address it already dials, checks each hash, and swaps them between
// jobs (public/runner-agent.mjs SelfUpdate).

/** What each OS's agent keeps in its folder: install-runner-agent.ps1's and .sh's download lists, which test/runner-self-update.test.ts pins. */
export const AGENT_FILES: Record<RunnerOs, readonly string[]> = {
  windows: ['runner-agent.mjs', 'add-runner.ps1', 'list-runners.ps1', 'remove-runner.ps1', 'sample-load.ps1', 'keep-runners.ps1', 'runner-slot.ps1', 'launch-slot.ps1', 'start-runner.ps1'],
  linux: ['runner-agent.mjs', 'add-runner.sh', 'list-runners.sh', 'remove-runner.sh', 'runner-slot.sh', 'launch-slot.sh'],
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
/** What a runner is for (#1934): which of its scheme's jobs it takes, by its labels (tools/ci-runner/README.md, "Runner roles"). */
const ROLES = ['land', 'side', 'long', 'check'] as const;
export type RunnerRole = (typeof ROLES)[number];
/** A role's labels, from its scheme's label for that OS. Every role but check keeps that label: side and long jobs ask for it beside their own. */
export function roleLabels(role: RunnerRole, label: string): string[] {
  if (role === 'check') return [`${label}-check`];
  if (role === 'land') return [label];
  return role === 'side' ? [label, `${label}-side`] : [label, `${label}-side`, `${label}-long`];
}
const IDLE_WAIT_MS = 120_000;
const IDLE_POLL_MS = 5_000;
/** The most of a job's output its note keeps; the tool's answer has all of it. */
const NOTE_LINES = 60;

/** A job as people and tools see it: what was asked, by whom, and how it ended (ok null while running). */
export interface RunnerJobView {
  op: RunnerOp;
  count: number | null;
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

/** Runner names start with their PC's hostname (add-runner.sh, .ps1). shortcut: a hostname that is another's name plus -something (desk, desk-2) is told apart by the dash only, fix when two PCs are named like that. */
/** A runner of the PC `host`: its name is the hostname, or starts with it and a dash (DESK-2). */
/** A 409 that passes: a runner job is going for the scheme, or on the agent asked. Citadel's own asks (src/ci-auto.ts) try again in minutes. */
export class RunnerBusy extends HttpError {
  constructor(message: string) {
    super(409, message);
  }
}

export function onHost(name: string, host: string | undefined): boolean {
  const h = host?.toLowerCase();
  return !h || name.toLowerCase() === h || name.toLowerCase().startsWith(`${h}-`);
}
const state = (x: Listed) => (x.status !== 'online' ? x.status : x.busy ? 'Active' : 'Idle');

type Relay = Pick<MachineRelay, 'runnerMachines' | 'runnerJob' | 'runnerHost'>;

/** A failed job's reason for its one-line note: its output's last line, cut to 160 characters. */
function why(text: string): string {
  const last = text.trim().split('\n').at(-1)!.trim();
  return last.length > 160 ? `${last.slice(0, 159)}…` : last;
}

/** `host` names one PC (its machine name or its hostname); left out, add takes any idle one and list and remove reach every PC. */
export type RunnerAsk = { op: RunnerOp; count: number | null; os: RunnerOs; host?: string; role?: RunnerRole; slot?: number };

/** The ask from a route body: an op, for add a count of 1 to MAX_RUNNERS (default 1) and maybe a role, and an os (default windows). Throws a 400 otherwise. */
export function runnerAsk(body: { op?: unknown; count?: unknown; os?: unknown; host?: unknown; role?: unknown; slot?: unknown }): RunnerAsk {
  const ask: RunnerAsk = runnerAskBase(body);
  // logs (#2443): with a slot (1 to 16), that slot's logs as well as the agent's.
  if (body.slot !== undefined && body.slot !== null) {
    if (ask.op !== 'logs') throw new HttpError(400, 'slot goes with logs only');
    if (!Number.isInteger(body.slot) || (body.slot as number) < 1 || (body.slot as number) > 16) throw new HttpError(400, 'slot must be a whole number from 1 to 16');
    ask.slot = body.slot as number;
  }
  if (body.role !== undefined && body.role !== null) {
    const role = ROLES.find((r) => r === body.role);
    if (!role) throw new HttpError(400, `role must be one of ${ROLES.join(', ')}`);
    if (ask.op !== 'add') throw new HttpError(400, 'role goes with add only');
    ask.role = role;
  }
  if (body.host === undefined || body.host === null || body.host === '') return ask;
  if (typeof body.host !== 'string' || !/^[^\p{Cc}]{1,64}$/u.test(body.host)) throw new HttpError(400, "host must be a PC's machine name or hostname, 1 to 64 characters");
  return { ...ask, host: body.host };
}

function runnerAskBase(body: { op?: unknown; count?: unknown; os?: unknown }): RunnerAsk {
  if (body.op !== 'add' && body.op !== 'list' && body.op !== 'logs' && body.op !== 'remove') throw new HttpError(400, 'op must be add, list, logs or remove');
  const os = body.os ?? 'windows';
  if (os !== 'windows' && os !== 'linux') throw new HttpError(400, 'os must be windows or linux');
  if (body.op !== 'add') {
    if (body.count !== undefined && body.count !== null) throw new HttpError(400, 'count goes with add only');
    return { op: body.op, count: null, os };
  }
  const count = body.count ?? 1;
  if (!Number.isInteger(count) || (count as number) < 1 || (count as number) > MAX_RUNNERS) throw new HttpError(400, `count must be a whole number from 1 to ${MAX_RUNNERS}`);
  return { op: 'add', count: count as number, os };
}

/** The role of a new runner nobody named one for: side on a PC with no land runner for the scheme while another PC has one; else what the PC's script gives by position. */
function defaultRole(before: Listed[], label: string, host: string | undefined): RunnerRole | undefined {
  const land = before.filter((x) => x.labels.includes(label) && !x.labels.includes(`${label}-side`));
  return host && land.length && !land.some((x) => onHost(x.name, host)) ? 'side' : undefined;
}

export class RunnerJobs {
  private store: Store;
  private tokens: RunnerTokens;
  private relay: Relay;
  private idleWaitMs: number;
  private pollMs: number;
  /** The running or last job of each scheme, by scheme id. */
  private jobs = new Map<number, { view: RunnerJobView; done: Promise<void> }>();
  /** Machines with a job out: an agent runs one at a time. */
  // By `<machine id>:<os>`: a PC's Windows and Linux runner agents (one row since Build 7 M2b) each take their own job.
  private busy = new Set<string>();
  /** Told each add's or remove's outcome, for the scheme Taskmaster's chat: one line, and the output to show under it. */
  onNote: (project: Project, words: string, detail: string) => void = () => {};
  /** Token notes a running job's scripts caused, by scheme id, with the job's machine: they go under its note, not beside it. */
  private tokenNotes = new Map<number, { machineIds: Set<number>; lines: string[] }>();

  constructor(store: Store, tokens: RunnerTokens, relay: Relay, idleWaitMs = IDLE_WAIT_MS, pollMs = IDLE_POLL_MS) {
    this.store = store;
    this.tokens = tokens;
    this.relay = relay;
    this.idleWaitMs = idleWaitMs;
    this.pollMs = pollMs;
  }

  /**
   * Start a job for `project`, asked by person `askerId`, who must be a member (an admin is in every scheme), or by Citadel
   * itself (`auto`, the words its note names it by: src/ci-auto.ts). It runs in the background: wait() follows it. Throws an
   * HttpError when it can't start, before anything reaches the PC.
   */
  async start(project: Project, askerId: number | null, ask: RunnerAsk, auto?: string): Promise<RunnerJobView> {
    const asker = askerId === null ? undefined : this.store.getUser(askerId);
    if (!auto && (!asker || asker.disabled_at || !this.store.canSee({ uid: asker.id, admin: !!asker.admin }, project.id))) {
      throw new HttpError(403, `Only ${project.name}'s members can change its CI runners, and this ask isn't from one.`);
    }
    // A scheme on the runner pool (Build 11 P3) is never on standing runners too: ci-auto takes them off, so an add would only flap.
    if (ask.op === 'add' && poolOn(this.store, project.id)) throw new HttpError(409, `${project.name} runs its CI jobs on the runner pool, so it takes no standing runners. To go back to standing runners, switch the pool off on its CI page.`);
    const by = auto ?? asker?.name ?? '';
    // What GitHub lists before an add: the runners it makes are the ones that aren't there yet, and only those get a role.
    const before = ask.op === 'add' ? await this.tokens.listed(project) : [];
    const running = this.jobs.get(project.id);
    if (running && running.view.ok === null) throw new RunnerBusy(`${project.name} already has a runner job running (${running.view.op}, asked by ${running.view.by}); wait for it.`);
    const online = this.relay.runnerMachines(ask.os).filter((m) => mayFetch(this.store, m, project, ask.op === 'remove'));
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
    // An add goes to one PC (the named one, else the first idle); list and remove reach every PC asked, which must all be free.
    const free = machines.filter((m) => !this.busy.has(`${m.id}:${ask.os}`));
    const targets = ask.op === 'add' ? free.slice(0, 1) : free.length === machines.length ? machines : [];
    if (!targets.length) throw new RunnerBusy(`The runner agent on ${(free.length ? machines.filter((m) => this.busy.has(`${m.id}:${ask.os}`)) : machines).map((m) => m.name).join(', ')} is busy with another scheme's job; try again in a few minutes.`);
    const machine = targets[0];
    // The same checks the PC's scripts meet (a repo, the owner's GitHub link, a label), so a missing one fails here.
    const names = ask.op === 'list' || (ask.op === 'logs' && ask.slot === undefined) ? null : await this.tokens.issue(machine, project.id, false, ask.op === 'remove' ? 'remove' : 'register');
    const view: RunnerJobView = { op: ask.op, count: ask.count, os: ask.os, scheme: project.name, machine: targets.map((m) => m.name).join(', '), by, started_at: Date.now(), finished_at: null, ok: null, text: '' };
    for (const m of targets) this.busy.add(`${m.id}:${ask.os}`);
    this.tokenNotes.set(project.id, { machineIds: new Set(targets.map((m) => m.id)), lines: [] });
    // A Linux runner's label (#510): add-runner.sh makes the same one from the label Citadel hands it.
    const label = names ? (ask.os === 'linux' ? `${names.label}-linux` : names.label) : '';
    const done = this.run(project, targets, ask, label, view, before)
      .catch((err) => Object.assign(view, { ok: false, text: `Citadel failed while following the job: ${err?.message ?? err}`, finished_at: Date.now() }))
      .then(() => this.note(project, view, !!auto))
      .catch((err) => console.error(`Couldn't note ${project.name}'s runner job:`, err))
      .finally(() => {
        for (const m of targets) this.busy.delete(`${m.id}:${ask.os}`);
        this.tokenNotes.delete(project.id);
      }) as Promise<void>;
    this.jobs.set(project.id, { view, done });
    return { ...view };
  }

  private async run(project: Project, machines: Machine[], ask: RunnerAsk, label: string, view: RunnerJobView, before: Listed[]) {
    // A logs job names the slot folder by its repo, which only Citadel knows from the scheme.
    const repo = ask.op === 'logs' && ask.slot !== undefined ? (await this.tokens.issue(machines[0], project.id, false, 'register')).repo.split('/').pop() : undefined;
    const job = ask.op === 'add' ? { op: 'add' as const, scheme: project.id, count: ask.count! } : ask.op === 'remove' ? { op: 'remove' as const, scheme: project.id } : ask.op === 'logs' ? { op: 'logs' as const, ...(repo ? { repo, slot: ask.slot } : {}) } : { op: 'list' as const };
    let ok = true;
    const parts: string[] = [];
    let given: { ok: boolean; text: string; none?: true } | null = null;
    for (const machine of machines) {
      const sent = this.relay.runnerJob(machine.id, job, ask.os);
      const host = this.relay.runnerHost(machine.id, ask.os);
      const role = ask.op === 'add' ? (ask.role ?? defaultRole(before, label, host)) : undefined;
      if (role) given = await this.giveRole(project, role, label, host, before, sent);
      const r = await sent;
      const out = r.output.trim() || '(it printed nothing)';
      parts.push(machines.length > 1 ? `== ${machine.name} ==\n${out}` : out);
      ok = ok && r.ok;
    }
    let text = parts.join('\n\n');
    if (given && !ok) {
      // The PC's own reason stays last: the note quotes the last line.
      text = `On GitHub: ${given.text}\n\n${text}`;
    } else if (given && (ask.role || !given.none)) {
      ok = given.ok;
      text += `\n\nOn GitHub: ${given.text}`;
    } else if (ok && ask.op === 'add') {
      const idle = await this.waitIdle(project, ask.count!, label, this.relay.runnerHost(machines[0].id, ask.os));
      ok = idle.ok;
      text += `\n\nOn GitHub (label ${label}): ${idle.text}`;
    }
    Object.assign(view, { ok, text, finished_at: Date.now() });
  }

  /**
   * Take a token note when `machine` is running a job for `project` (its scripts fetch the tokens), so it goes under
   * that job's note instead of beside it; false when no job of theirs is running, and the caller notes it as before.
   */
  absorb(project: Project, machine: Machine, words: string): boolean {
    const held = this.tokenNotes.get(project.id);
    if (!held || !held.machineIds.has(machine.id)) return false;
    held.lines.push(words);
    return true;
  }

  /** An add's or remove's one note, when it ends however it ends: who, what, where, how it went; the output goes under it. */
  private note(project: Project, view: RunnerJobView, auto: boolean) {
    // Citadel's own add or remove that went through is plumbing (#2064: "feels like just one connection"): only a failure is told.
    if (view.op === 'list' || view.op === 'logs' || (auto && view.ok)) return;
    const linux = view.os === 'linux' ? 'Linux ' : '';
    const what = view.op === 'add' ? `${view.count} ${linux}CI runner${view.count === 1 ? '' : 's'} for ${project.name}` : `${project.name}'s ${linux}CI runners`;
    const words = view.ok ? `✓ ${view.by} ${view.op === 'add' ? 'added' : 'removed'} ${what} on ${view.machine}` : `✗ ${view.by} tried to ${view.op} ${what} on ${view.machine}, and it failed: ${why(view.text)}`;
    const lines = view.text.split('\n');
    const kept = lines.length > NOTE_LINES ? [`(${lines.length - NOTE_LINES} earlier lines left out)`, ...lines.slice(-NOTE_LINES)] : lines;
    this.onNote(project, words, [...(this.tokenNotes.get(project.id)?.lines ?? []), ...kept].join('\n'));
  }

  /**
   * Give the runners an add makes their role's labels (#1934), from the moment GitHub lists each: until then one carries
   * the labels its PC's script gave it, and could take a ship's job. Then wait for them to come online, up to idleWaitMs after the PC's answer.
   */
  private async giveRole(project: Project, role: RunnerRole, label: string, host: string | undefined, before: Listed[], job: Promise<{ ok: boolean; output: string }>): Promise<{ ok: boolean; text: string; none?: true }> {
    const want = roleLabels(role, label);
    const had = new Set(before.map((x) => x.id));
    const given = new Set<number>();
    let result: { ok: boolean; output: string } | null = null;
    void job.then((r) => {
      result = r;
    });
    let end = Infinity;
    let last = '';
    for (;;) {
      // Read before GitHub is asked: a list asked for after the answer has what the PC registered.
      const answer = result as { ok: boolean; output: string } | null;
      if (answer && end === Infinity) end = Date.now() + this.idleWaitMs;
      let fresh: Listed[] = [];
      try {
        fresh = (await this.tokens.listed(project)).filter((x) => !had.has(x.id) && onHost(x.name, host) && (given.has(x.id) || x.labels.includes(label)));
        for (const x of fresh) {
          if (given.has(x.id)) continue;
          await this.tokens.setLabels(project, x.id, want);
          given.add(x.id);
        }
        last = fresh.map((x) => `${x.name} ${state(x)}, role ${role} (${want.join(', ')})`).join('; ');
        // The scripts say "Registering <name> on <repo>" for each; GitHub may list one a moment later.
        const due = [...(answer?.output ?? '').matchAll(/^Registering (\S+) on /gm)].map((m) => m[1]);
        if (answer && !due.length && !fresh.length) return { ok: false, none: true, text: `No new runner, so none got the role ${role}; runners already there keep their labels.` };
        // A failed add waits for what it did register to get its role, not to come online.
        if (answer && due.every((n) => fresh.some((x) => x.name === n)) && (!answer.ok || fresh.every((x) => x.status === 'online'))) return { ok: true, text: last };
        if (!last) last = 'none listed yet';
      } catch (err) {
        const left = fresh.find((x) => !given.has(x.id));
        const byHand = left ? ` ${left.name} still has the labels its PC gave it (${left.labels.join(', ')}); if that stays, as the repo's admin: gh api -X PUT repos/${repoSlug(project.repo_url)}/actions/runners/${left.id}/labels ${want.map((l) => `-f 'labels[]=${l}'`).join(' ')}` : '';
        last = `couldn't set the role ${role}: ${thrown(err).message}.${byHand}`;
      }
      if (Date.now() >= end) return { ok: false, text: `${last} (gave up after ${Math.round(this.idleWaitMs / 1000)}s)` };
      await sleep(this.pollMs);
    }
  }

  /** Wait until GitHub shows at least `count` of the scheme's runners with `label` (on `host`, when given) online and not busy, up to idleWaitMs. */
  private async waitIdle(project: Project, count: number, label: string, host?: string): Promise<{ ok: boolean; text: string }> {
    const end = Date.now() + this.idleWaitMs;
    let last = '';
    for (;;) {
      try {
        // Only that PC's own runners count.
        const runners = (await this.tokens.listed(project)).filter((x) => x.labels.includes(label) && onHost(x.name, host));
        const idle = runners.filter((x) => x.status === 'online' && !x.busy).length;
        last = runners.length ? runners.map((x) => `${x.name} ${state(x)}`).join(', ') : 'none listed yet';
        if (idle >= count) return { ok: true, text: last };
      } catch (err) {
        last = `couldn't ask GitHub: ${thrown(err).message}`;
      }
      if (Date.now() >= end) return { ok: false, text: `${last}; fewer than ${count} Idle after ${Math.round(this.idleWaitMs / 1000)}s` };
      await sleep(this.pollMs);
    }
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
