// A role's Set up and self-test (Build 7 M4, specs/machine-connections.md section 3; Josh, 2026-11-25: "Agent, on Set up").
// The owner presses Set up or Test on a role's card; the steps run, each step's line shows on the card as it goes, and a
// run that ends well is the role's green tick. Tools and Minion turns run here (check_machine; T5's worker self-test,
// unchanged); the Windows screen and GPU jobs, and a Windows PC's worker install, run on the PC's agent
// (public/machine-agent.mjs, the `setup` message), which says how each step went. What needs an administrator comes
// back as fixed needs, never a command (public/role-setup.js). CI runners (#2064, on one row per PC) run here: Set up
// shows the runner agent's administrator install and waits for it to connect, and its test asks each runner agent for
// a job and GitHub for each lent scheme's runners there.
// The last run of each role is kept in its machine_roles.setup, as `run`, beside what else is there (CI's runner_agent).
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanAdmin, SETUP_AGENT, SETUP_ROLES } from '../public/role-setup.js';
import { type Listed, onHost, schemeLabels } from './ci-runner.ts';
import type { Machine, Project, Store } from './db.ts';
import { schemeRefused } from './ci-runner.ts';
import { HttpError, untilSaved } from './http.ts';
import { IMAGE } from './machine-jobs.ts';
import { storedReport } from './machine-join.ts';
import { ROLE_NAMES, type Role, roleCannot } from './machine-roles.ts';
import type { CheckResult } from './machines.ts';
import type { SelfTest } from './worker-join.ts';

/** A run whose agent has said nothing new for this long has failed: pulling the GPU test's image is its longest step. */
export const QUIET_MS = 15 * 60_000;
/** How long Set up for Minion turns waits for the worker its owner installs to come up. */
export const WORKER_WAIT_MS = 30 * 60_000;
const MAX_STEPS = 30;
/** The most bytes of the screen test's screenshot. */
export const MAX_SHOT = 20 * 1024 * 1024;

export type SetupRole = 'tools' | 'screen' | 'turns' | 'gpu' | 'ci' | 'builds';
export type StepState = 'waiting' | 'running' | 'ok' | 'fail';
/** `scheme`: a CI line about one scheme's runners, so its failure keeps off only that scheme's jobs (machine-roles.ts setupFailed). */
export type Step = { text: string; state: StepState; scheme?: number };
export type Admin = { needs: string[]; pm: string | null; script?: true; at?: string };
/** One Set up or Test, as the card shows it. */
export type Run = {
  id: string;
  role: SetupRole;
  kind: 'setup' | 'test';
  at: number;
  by: string;
  done: number | null;
  ok: boolean | null;
  why: string | null;
  /** What the PC lacks that needs an administrator; the card makes the one command (public/role-setup.js adminCommand). */
  admin: Admin | null;
  /** The card shows an install command its owner runs, which holds the token: T5's worker (Minion turns on a PC whose agent can't install it), or the runner agent (CI runners). */
  worker_install: boolean;
  steps: Step[];
  /** One line on what passed: "12 tools", "RTX 4080". */
  report: string | null;
  /** When the screen test's screenshot came; null until it does. */
  shot: number | null;
  /** Builds: the images by digest it pulled, so a ship that changes them takes its green tick away. */
  images?: Record<string, string>;
  /** A restart cut it short: red on the card, but not a failed Set up, so the role still gets work (setupFailed). */
  interrupted?: true;
  /** Minion turns: why the last run that ended had failed. It keeps turns off until this run passes (setupFailed). */
  failed_before?: string;
  /** What a boot's refusals() read it from, so that can be put back; the next run drops it. */
  before?: Pick<Run, 'ok' | 'why' | 'steps'>;
};

/** Why Minion turns' last Set up or self-test failed, over a rerun of it that hasn't ended or was cut short; null when it didn't. */
export const turnsFailure = (run: Run | null): string | null => {
  if (!run) return null;
  if (run.interrupted || run.ok === null) return run.failed_before ?? null;
  return run.ok ? null : (run.why ?? 'a step failed');
};

/**
 * What a failed run says of why, in words that stand on their own: "its line says why" points at a step's line, so that line
 * (not a scheme GitHub refuses, whose line fails without failing the run). `step` is that step's name, for a reason too raw to show.
 */
export function reasonOf(run: Pick<Run, 'steps'>, why: string | null): { why: string | null; step: string | null } {
  const line = run.steps?.find((s) => s.state === 'fail' && !schemeRefused(s.text))?.text ?? null;
  const step =
    line
      ?.replace(/^Self-test: /, '')
      .split(/\n|: /)[0]!
      .slice(0, 80) ?? null;
  return { why: line && why && /its line says why\.?$/.test(why) ? line : why, step };
}

/** A Minion turns run whose worker is here and whose self-test waits for a ship's tests, or another self-test, to end (testWait). */
export const waitsToTest = (run: Run | null) => run?.role === 'turns' && run.done === null && !!run.steps?.at(-1)?.text.startsWith(WAITING);
const WAITING = 'Waiting for ';

type Phase = 'server' | 'agent' | 'worker' | 'test' | 'runner';
type Active = { run: Run; machineId: number; phase: Phase; heard: number; test?: string /** It began by hand, and the agent took it over. */; tookOver?: true };

export type RoleSetupDeps = {
  store: Store;
  online(machineId: number): boolean;
  /** Sends the agent a message on its stream; false when it isn't connected. */
  send(machineId: number, msg: unknown): boolean;
  check(machineId: number): Promise<CheckResult[]>;
  workers: { here(id: number): boolean; testing(id: number): boolean; startTest(m: Machine): SelfTest; view(m: Machine): { test: SelfTest | null } } | null;
  lendsWorker(m: Machine): boolean;
  ships(machineId: number): boolean;
  /** Update this PC is still running there: it may stop WSL or install it, so nothing else installs meanwhile. */
  updating?(machineId: number): boolean;
  /** CI runners: the runner agents connected on the row, a list job through one, the schemes its CI is lent to, and GitHub's runners of one. */
  ci?: {
    agents(machineId: number): { os: 'windows' | 'linux'; host: string }[];
    list(machineId: number, os: 'windows' | 'linux'): Promise<{ ok: boolean; output: string }>;
    lent(m: Machine): Project[];
    listed(project: Project): Promise<Listed[]>;
    /** Its repo has no CI workflows, so it needs no runner; false when that can't be told. Left out, nobody knows. */
    noCi?(project: Project): Promise<boolean>;
    /** F9: a real job on that PC (src/machine-proof.ts); left out, no proof. */
    proof?(machineId: number, os: 'windows' | 'linux'): Promise<{ ok: boolean; seconds: number; why: string | null }>;
    /** The scheme whose repo that job runs from: refused, the job could only fail. */
    proofScheme?(): number | undefined;
  };
  shotDir: string;
  /** The build image list's text a Builds Set up reads (tests give their own); the shipped file's by default. */
  buildImages?: string;
  changed(): void;
  now(): number;
};

/** What a Builds Set up pulls and makes: tools/build-images/images.json, each image pinned by digest. */
const BUILD_KINDS = ['android', 'node', 'rust'];
export type BuildImages = { images: Record<string, string>; volumes: string[] };
export const BUILD_IMAGES_FILE = fileURLToPath(new URL('../tools/build-images/images.json', import.meta.url));
/** That file as this release shipped it, read once at load (a ship that changes it restarts the server). */
const SHIPPED_IMAGES = (() => {
  try {
    return readFileSync(BUILD_IMAGES_FILE, 'utf8');
  } catch (err) {
    return err as Error;
  }
})();

/**
 * The build images to pull, from the file's text. Throws a 409 until all three are published, so a green tick means a
 * machine has every one, and a 500 when the file is broken.
 */
export function buildImages(text: string | Error = SHIPPED_IMAGES): BuildImages {
  let raw: { images?: Record<string, { image?: unknown } | null>; volumes?: unknown };
  try {
    if (text instanceof Error) throw text;
    raw = JSON.parse(text);
  } catch (err) {
    throw new HttpError(500, `Citadel's build image list (tools/build-images/images.json) can't be read: ${(err as Error).message}`);
  }
  const images: Record<string, string> = {};
  for (const [kind, v] of Object.entries(raw.images ?? {})) {
    if (v?.image == null) continue;
    if (!/^[a-z]+$/.test(kind) || typeof v.image !== 'string' || !IMAGE.test(v.image)) throw new HttpError(500, `Citadel's build image list has a bad ${kind} image: each is pinned by digest`);
    images[kind] = v.image;
  }
  const missing = BUILD_KINDS.filter((k) => !images[k]);
  if (missing.length) throw new HttpError(409, `Citadel's build images aren't all published yet (${missing.map((k) => `citadel-build-${k}`).join(', ')}): try again once they are`);
  const volumes = Array.isArray(raw.volumes) ? raw.volumes.filter((v): v is string => typeof v === 'string' && /^citadel-[a-z]+$/.test(v)) : [];
  return { images, volumes };
}

/** The images this release pulls, or none while they aren't all published. */
export const shippedImages = (text?: string) => {
  try {
    return buildImages(text).images;
  } catch {
    return {};
  }
};

/** Who a daily check's run names (src/machine-notices.ts): its card reads "Tested by the daily check 3 hours ago." */
export const CHECK_BY = 'the daily check';
/** Why a ship that changed the build images stopped a PC. Saved runs are known by it (imagesChanged): reworded, keep matching this one too. */
const IMAGES_CHANGED = "Citadel's build images changed since this Set up: press Set up again to pull the new ones.";
const NOTHING_TICKED = 'Tick an MCP server or a folder on Tools and folders, then test again.';
/** Whether Tools' last run failed for want of a tick only: once something is ticked, it says nothing about it. */
export const untested = (run: Run | null) => run?.role === 'tools' && run.ok === false && run.why === NOTHING_TICKED;
/** Whether a ship's new build images stopped this Builds run's PC. Only a Set up pulls them, so a Test can't fix it. */
export const imagesChanged = (run: Run | null) => run?.role === 'builds' && run.ok === false && run.why === IMAGES_CHANGED;
/** Whether a Builds Test found an image missing (public/role-setup-agent.mjs's words): the same fix, Set up. */
export const imagesMissing = (run: Run | null) => run?.role === 'builds' && run.kind === 'test' && run.ok === false && / isn't pulled on this PC: press Set up\.$/.test(run.why ?? '');

export const isSetupRole = (v: unknown): v is SetupRole => typeof v === 'string' && SETUP_ROLES.includes(v);
const clean = (v: unknown, n: number) =>
  typeof v === 'string'
    ? v
        .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
        .trim()
        .slice(0, n)
    : '';

const noCiStep = (p: Project): Step => ({ text: `${p.name}: no CI workflows, so it needs no runner`, state: 'ok', scheme: p.id });

/** A role's last run, as kept. */
export function storedRun(store: Store, machineId: number, role: Role): Run | null {
  const run = store.machineRoles(machineId).find((r) => r.role === role)?.setup?.run;
  return run && typeof run === 'object' ? (run as Run) : null;
}

export class RoleSetups {
  private d: RoleSetupDeps;
  /** The run going on each machine: its agent does one at a time. */
  private active = new Map<number, Active>();
  /** Minion turns' self-test on each machine, or its Set up waiting to start one: the worker's program runs it, so it goes beside another role's run, whose wait may be 30 minutes. */
  private selfTests = new Map<number, Active>();
  /** The roles still to set up again on each machine after its restart (F8's paste at sign-in), one at a time. */
  private resumes = new Map<number, SetupRole[]>();

  /** Runs whose agent failed after taking over from a pasted command, which may still connect, by run id. */
  private late = new Map<string, { a: Active; until: number }>();

  constructor(d: RoleSetupDeps) {
    this.d = d;
    const shipped = shippedImages(d.buildImages);
    // An unreadable image list says nothing about a PC's images, and Set up can't pull from it: no PC is stopped for it
    // (heavy-builds.ts buildsReady places nothing meanwhile), and the next boot that reads it compares.
    const known = Object.keys(shipped).length > 0;
    // A run this process didn't start was cut off by a restart.
    for (const m of d.store.listMachines()) {
      for (const r of d.store.machineRoles(m.id)) {
        const run = r.setup?.run as Run | undefined;
        // Any run the daily check would repeat, not only a pass: its Test can't pull, so on new images it could only fail. An
        // owner's own failed press keeps its reason.
        const repeats = run?.ok || run?.done === null || run?.interrupted || run?.by === CHECK_BY;
        if (run?.role === 'builds' && known && repeats && JSON.stringify(run.images ?? {}) !== JSON.stringify(shipped)) this.save(m.id, { ...run, done: run.done ?? d.now(), ok: false, interrupted: undefined, why: IMAGES_CHANGED });
        else if (run?.role === 'ci' && run.done !== null) this.refusals(m.id, run);
        else if (run && typeof run === 'object' && run.done === null) this.save(m.id, { ...run, done: d.now(), ok: false, interrupted: true, why: 'Citadel restarted while it ran: press it again.' });
      }
    }
  }

  /**
   * At boot: a CI run saved before #3077 as failed only because GitHub refused a scheme passed, as far as this PC goes, and
   * the line of a scheme with no CI workflows is no trouble at all.
   */
  private refusals(machineId: number, run: Run) {
    const projects = this.d.store.listProjects();
    const of = (s: Step) => (s.state === 'fail' && schemeRefused(s.text) ? projects.find((p) => (s.scheme === undefined ? s.text.startsWith(`${p.name}: `) : p.id === s.scheme)) : undefined);
    const fails = (run.steps ?? []).filter((s) => s.state === 'fail');
    if (!fails.length || run.interrupted || !fails.every(of)) return;
    const passed: Run = { ...run, before: run.before ?? { ok: run.ok, why: run.why, steps: run.steps }, ok: true, why: null, steps: run.steps.map((s) => ({ ...s, ...(of(s) && { scheme: of(s)!.id }) })) };
    if (!run.ok) this.save(machineId, passed);
    void Promise.all(
      passed.steps.map(async (s) => {
        const p = of(s);
        return p && (await this.d.ci?.noCi?.(p)) ? noCiStep(p) : s;
      }),
    ).then((steps) => {
      // A newer run may have been pressed meanwhile.
      if (steps.some((s, i) => s !== passed.steps[i]) && storedRun(this.d.store, machineId, 'ci')?.id === run.id) this.save(machineId, { ...passed, steps });
    });
  }

  /** Start a role's Set up or Test on the owner's press. Throws an HttpError when it can't start, before anything runs. */
  start(machine: Machine, role: unknown, kind: unknown, person: { id: number; name: string; admin: boolean }): Run {
    if (!isSetupRole(role)) throw new HttpError(400, `role must be one of ${SETUP_ROLES.join(', ')}`);
    if (kind !== 'setup' && kind !== 'test') throw new HttpError(400, 'kind must be setup or test');
    const name = ROLE_NAMES[role];
    // It runs installers and programs on that PC: its owner's press (a shared machine's: an admin's).
    if (machine.owner_id !== person.id) throw new HttpError(403, `Only ${machine.name}'s owner sets up and tests its roles`);
    // Its self-test may have ended since the last tick: "Test again" right after isn't refused.
    const turnsRun = () => [this.selfTests.get(machine.id), this.active.get(machine.id)].find((a) => a?.run.role === 'turns');
    const testing = turnsRun();
    if (testing?.phase === 'test') this.mirror(testing, machine);
    const alone = role === 'turns' && !!this.d.workers?.here(machine.id);
    const going = alone ? turnsRun() : ((role === 'turns' ? turnsRun() : undefined) ?? this.active.get(machine.id));
    if (going) throw new HttpError(409, `${ROLE_NAMES[going.run.role]} ${going.run.kind === 'setup' ? 'Set up' : 'test'} is still running on ${machine.name}: one at a time`);
    const report = storedReport(machine);
    const fresh = (report?.agent ?? 0) >= SETUP_AGENT;
    const online = this.d.online(machine.id);
    let phase: Phase = 'server';
    let workerInstall = false;
    let images: BuildImages | null = null;
    if (role === 'ci') {
      // The runner agent is its own program (as administrator), so the machine agent may be off or absent.
      if (!this.d.ci) throw new HttpError(503, 'No CI runners here');
      if (report?.os === 'macos') throw new HttpError(409, 'CI runners need Windows or Linux');
      if (this.d.ci.agents(machine.id).length) phase = 'test';
      else if (kind === 'test') throw new HttpError(409, `No runner agent is connected to ${machine.name}: press Set up`);
      // Its own agent writes the one administrator script (H2), then Citadel waits for the runner agent.
      else if (fresh && online) phase = 'agent';
      else {
        phase = 'runner';
        workerInstall = true;
      }
    } else if (role === 'turns') {
      const w = this.d.workers;
      if (!w) throw new HttpError(503, 'No worker machines here');
      const cannot = roleCannot(report, role);
      if (cannot) throw new HttpError(409, cannot);
      if (w.here(machine.id)) {
        this.canTest(machine);
        phase = 'test';
      } else if (kind === 'test') throw new HttpError(409, `${machine.name}'s worker isn't running: press Set up`);
      // Windows: the agent runs the worker's installer. Linux: it writes the elevate script that does (H2).
      else if (fresh && online) phase = 'agent';
      else {
        phase = 'worker';
        workerInstall = true;
      }
    } else {
      if (!online) throw new HttpError(409, `${machine.name} is offline: start it, then press it again`);
      if (role !== 'tools') {
        if (!fresh) throw new HttpError(409, `${machine.name}'s agent is from before Set up: press Update on its row, run that command there, then press it again`);
        if (role === 'screen' && report?.os !== 'windows') throw new HttpError(409, `The Windows screen needs a Windows PC, and ${machine.name} runs ${report?.os_name || report?.os || 'something else'}`);
        if (role === 'gpu' && report?.os === 'macos') throw new HttpError(409, 'GPU jobs need Linux or WSL with an NVIDIA GPU');
        if (role === 'builds' && report?.os === 'macos') throw new HttpError(409, 'Builds need Linux, or Windows with WSL');
        if (role === 'builds') images = buildImages(this.d.buildImages);
        phase = 'agent';
      }
    }
    const now = this.d.now();
    const last = role === 'turns' ? storedRun(this.d.store, machine.id, role) : null;
    // In words that stand on their own: this run's steps have no line of the last one's.
    const failedBefore = last && reasonOf(last, turnsFailure(last)).why;
    const run: Run = { id: randomBytes(6).toString('hex'), role, kind, at: now, by: person.name, done: null, ok: null, why: null, admin: null, worker_install: workerInstall, steps: [], report: null, shot: null, ...(images ? { images: images.images } : {}), ...(failedBefore ? { failed_before: failedBefore } : {}) };
    const a: Active = { run, machineId: machine.id, phase, heard: now };
    (alone ? this.selfTests : this.active).set(machine.id, a);
    if (workerInstall && role === 'ci') run.steps.push({ text: 'Run the install commands below on that PC', state: 'running' }, { text: "The runner agent connects to Citadel (it's waited for up to 30 minutes)", state: 'waiting' });
    else if (workerInstall) run.steps.push({ text: 'Run the install command below on that PC, as its owner', state: 'running' }, { text: "The worker connects to Citadel (it's waited for up to 30 minutes)", state: 'waiting' });
    this.save(machine.id, run);
    if (phase === 'agent') {
      if (!this.ask(run, machine.id, images)) this.finish(a, false, `${machine.name} went offline`);
    } else if (phase === 'test' && role === 'ci') void this.ciTest(a, machine);
    else if (phase === 'test') this.startTest(a, machine);
    else if (role === 'tools') void this.tools(a);
    return { ...run };
  }

  /** Sends the agent a run's steps to do; false when it isn't connected. */
  private ask({ id, role, kind, by }: Run, machineId: number, images: BuildImages | null = null): boolean {
    // Minion turns' caps go to the worker's install; Builds' threads cap to its self-test.
    const caps = this.d.store.machineRoles(machineId).find((r) => r.role === role)?.caps ?? {};
    const { ticks: _, ...own } = caps;
    const also = this.waitingOnAdmin(machineId, role);
    // The elevate script installs a waiting worker too, with Minion turns' own caps.
    const turnsCaps = also.includes('turns') ? (({ ticks: _t, ...c }) => c)(this.d.store.machineRoles(machineId).find((r) => r.role === 'turns')?.caps ?? {}) : null;
    return this.d.send(machineId, { setup: { id, role, kind, ...(by === CHECK_BY ? { daily: true } : {}), ...(role === 'turns' || role === 'builds' ? { caps: own } : {}), ...(turnsCaps ? { turns_caps: turnsCaps } : {}), ...(images ? { builds: images } : {}), ...(also.length ? { also } : {}) } });
  }

  private isOn(machineId: number, role: Role): boolean {
    return this.d.store.machineRoles(machineId).some((r) => r.role === role && r.on);
  }

  /** What a Minion turns or CI run waits for is there: its worker, or a runner agent. */
  private connected(a: Active): boolean {
    return a.run.role === 'turns' ? !!this.d.workers?.here(a.machineId) : !!this.d.ci?.agents(a.machineId).length;
  }

  /** The pasted command's install connected though the agent's failed: the run goes on, and the next tick tests it. */
  private pasteWon(a: Active) {
    const turns = a.run.role === 'turns';
    a.phase = turns ? 'worker' : 'runner';
    a.heard = this.d.now();
    Object.assign(a.run, { done: null, ok: null, why: null, admin: null, steps: [{ text: `The ${turns ? 'worker' : 'runner agent'} connects to Citadel`, state: 'running' }] });
    this.active.set(a.machineId, a);
    this.save(a.machineId, a.run);
  }

  /**
   * A run waiting on a pasted command goes on through the PC's agent once one that does Set up is connected (#3172: Update
   * this PC, while it waits). The same run, so nothing shows as failed, and once: from here it ends as any agent's run does.
   */
  private takeOver(a: Active, machine: Machine) {
    const { role } = a.run;
    if (!a.run.worker_install || (storedReport(machine)?.agent ?? 0) < SETUP_AGENT || !this.d.online(machine.id) || this.d.updating?.(machine.id)) return;
    // Switched off meanwhile: nothing installs by itself.
    if (!this.isOn(machine.id, role) || !this.ask(a.run, machine.id)) return;
    Object.assign(a, { phase: 'agent', heard: this.d.now(), tookOver: true });
    Object.assign(a.run, { worker_install: false, steps: [] });
    // The update's own Set up of it, queued behind this run, is this one.
    const queued = this.resumes.get(machine.id)?.filter((r) => r !== role);
    if (queued?.length) this.resumes.set(machine.id, queued);
    else this.resumes.delete(machine.id);
    this.save(machine.id, a.run);
  }

  /**
   * The lend paste ran again at sign-in after the restart WSL's install needed (friends' PCs F8): each role that is on
   * there and whose Set up hasn't passed runs it again, as its owner, one at a time on the tick. Returns them. `all`: an
   * Update this PC paste, after which every role that is on runs Set up again, which updates its helper (the worker, say).
   */
  resume(machine: Machine, { all = false } = {}): SetupRole[] {
    const now = this.active.get(machine.id);
    const roles = this.d.store
      .machineRoles(machine.id)
      .filter((r) => r.on && isSetupRole(r.role) && !(now?.tookOver && now.run.role === r.role) && (all || !storedRun(this.d.store, machine.id, r.role)?.ok))
      .map((r) => r.role as SetupRole);
    if (roles.length) this.resumes.set(machine.id, roles);
    else this.resumes.delete(machine.id);
    return roles;
  }

  /** The next role of a resume, on a machine with no run going. One its start refuses (offline, say) is left for its card. */
  private nextResume() {
    for (const [id, roles] of [...this.resumes]) {
      if (this.active.has(id)) continue;
      const machine = this.d.store.getMachine(id);
      const owner = machine?.owner_id == null ? null : this.d.store.getUser(machine.owner_id);
      // Minion turns still waiting or testing beside the others: its own turn comes once that ends.
      const at = roles.findIndex((r) => r !== 'turns' || !this.selfTests.has(id));
      if (at < 0) continue;
      const [role] = roles.splice(at, 1);
      if (!roles.length) this.resumes.delete(id);
      if (!machine || !owner || !role) continue;
      try {
        this.start(machine, role, 'setup', { id: owner.id, name: owner.name, admin: !!owner.admin });
      } catch {
        // Its card shows the role not set up, with its Set up button.
      }
    }
  }

  /**
   * The other roles that are on there and still wait on what an administrator installs (H2): CI with no runner agent
   * connected, Minion turns with no worker, Builds not yet set up. Their needs go in the same elevate script, so turning
   * on several roles is one administrator paste.
   */
  private waitingOnAdmin(machineId: number, role: Role): Role[] {
    return this.d.store
      .machineRoles(machineId)
      .filter((r) => r.on && r.role !== role)
      .flatMap((r) => {
        if (r.role === 'ci') return this.d.ci && !this.d.ci.agents(machineId).length ? ['ci' as const] : [];
        if (r.role === 'turns') return this.d.workers && !this.d.workers.here(machineId) ? ['turns' as const] : [];
        if (r.role === 'builds') return storedRun(this.d.store, machineId, 'builds')?.ok ? [] : ['builds' as const];
        return [];
      });
  }

  /** T5's own refusals (routes/machines.ts self-test), so Set up and the old button agree. */
  private canTest(machine: Machine) {
    if (!this.d.lendsWorker(machine)) throw new HttpError(409, `Minion turns are off for ${machine.name}: switch them on, then press it again`);
    const wait = this.testWait(machine.id);
    if (wait) throw new HttpError(409, wait.refusal);
  }

  /** What a self-test there waits for, which ends by itself: a press is refused meanwhile, a Set up's own test waits. */
  private testWait(machineId: number): { refusal: string; step: string } | null {
    if (this.d.ships(machineId)) return { refusal: "A ship's tests are running on that PC: run it once they end", step: `${WAITING}a ship's tests on that PC to end; the self-test starts by itself then` };
    if (this.d.workers?.testing(machineId)) return { refusal: 'Its self-test is already running', step: `${WAITING}the self-test already running there to end; this one starts by itself then` };
    return null;
  }

  /** Tools: nothing to install; its test is check_machine, the way a turn would use it. */
  private async tools(a: Active) {
    const { run } = a;
    if (run.kind === 'setup') this.step(a, 0, { text: 'Nothing to install: Tools and folders need only the agent, which is connected', state: 'ok' });
    const at = run.steps.length;
    this.step(a, at, { text: 'Starting the ticked MCP server and workspace tools, and listing their tools', state: 'running' });
    let results: CheckResult[];
    try {
      results = await this.d.check(a.machineId);
    } catch (err) {
      return this.finish(a, false, `The check failed: ${(err as Error).message}`);
    }
    if (this.active.get(a.machineId) !== a) return;
    if (!results.length) {
      this.step(a, at, { text: 'Nothing is ticked to check', state: 'fail' });
      return this.finish(a, false, NOTHING_TICKED);
    }
    results.forEach((r, i) => this.step(a, at + i, { text: `${r.server === 'ws' ? 'Workspace tools' : 'MCP server'}: ${r.ok ? `${r.tools.length} tool${r.tools.length === 1 ? '' : 's'}${r.tools.length ? `: ${clean(r.tools.join(', '), 240)}` : ''}` : (r.error ?? 'failed')}`, state: r.ok ? 'ok' : 'fail' }));
    const ok = results.every((r) => r.ok);
    run.report = ok ? `${results.reduce((n, r) => n + r.tools.length, 0)} tools` : null;
    this.finish(a, ok, ok ? null : 'A server failed to list its tools: its line says why.');
  }

  /**
   * CI runners' self-test: each runner agent connected answers a list job, and for each scheme its CI is lent to, GitHub
   * lists this PC's runners registered and idle (or busy). A scheme with none yet passes: one registers when its CI first
   * asks (src/ci-auto.ts).
   */
  private async ciTest(a: Active, machine: Machine) {
    const ci = this.d.ci!;
    a.phase = 'test';
    const agents = ci.agents(machine.id);
    const kinds = (os: string) => (os === 'linux' ? 'Linux' : 'Windows');
    for (const g of agents) this.step(a, a.run.steps.length, { text: `${kinds(g.os)} runner agent connected, from ${clean(g.host, 80)}`, state: 'ok' });
    let ok = true;
    for (const g of agents) {
      const at = a.run.steps.length;
      this.step(a, at, { text: `The ${kinds(g.os)} runner agent answers a job (it lists its runners)`, state: 'running' });
      const r = await ci.list(machine.id, g.os).catch((err: Error) => ({ ok: false, output: err.message }));
      if (this.active.get(a.machineId) !== a) return;
      const last = clean(r.output.trim().split('\n').at(-1), 160);
      this.step(a, at, { text: `The ${kinds(g.os)} runner agent answers a job${r.ok ? '' : `: ${last || 'it failed'}`}`, state: r.ok ? 'ok' : 'fail' });
      ok &&= r.ok;
    }
    let runners = 0;
    const refusals: number[] = [];
    const schemes = ci.lent(machine);
    for (const p of schemes) {
      const at = a.run.steps.length;
      this.step(a, at, { text: `${p.name}: asking GitHub for its runners here`, state: 'running', scheme: p.id });
      let mine: Listed[];
      try {
        const labels = new Set(schemeLabels(p.name));
        // Its labels and their role labels (land, side, long, check) all start with one of the scheme's labels.
        const ofScheme = (l: string) => [...labels].some((x) => l === x || l.startsWith(`${x}-`));
        mine = (await ci.listed(p)).filter((x) => agents.some((g) => onHost(x.name, g.host)) && x.labels.some(ofScheme));
      } catch (err) {
        const why = (err as Error).message;
        const refused = schemeRefused(why);
        const none = refused && !!(await ci.noCi?.(p));
        if (this.active.get(a.machineId) !== a) return;
        this.step(a, at, none ? noCiStep(p) : { text: `${p.name}: ${clean(why, 400)}`, state: 'fail', scheme: p.id });
        if (refused && !none) refusals.push(p.id);
        // A refusal is that scheme's trouble, not this PC's: its line keeps its own jobs off (setupFailed), the rest goes on.
        ok &&= refused;
        continue;
      }
      if (this.active.get(a.machineId) !== a) return;
      runners += mine.length;
      const off = mine.filter((x) => x.status !== 'online');
      const words = mine.map((x) => `${clean(x.name, 60)} ${x.status !== 'online' ? x.status : x.busy ? 'busy' : 'idle'}`).join(', ');
      this.step(a, at, { text: mine.length ? `${p.name}: ${words}` : `${p.name}: no runner here yet; one registers by itself when its CI first asks`, state: off.length ? 'fail' : 'ok', scheme: p.id });
      ok &&= !off.length;
    }
    // F9: the proof. A real job on this PC, so "Lent" means one ran, not that a runner registered.
    // While a scheme is refused the check comes back each hour (machine-notices.ts checkIfDue): only a person's press runs the job.
    const proof = ok && !refusals.includes(ci.proofScheme?.() ?? -1) && !(refusals.length && a.run.by === CHECK_BY) ? ci.proof : undefined;
    let seconds = 0;
    if (proof) {
      for (const g of agents) {
        const at = a.run.steps.length;
        this.step(a, at, { text: `A real job runs on this PC's ${kinds(g.os)} runner (a few seconds)`, state: 'running' });
        const p = await proof(machine.id, g.os).catch((err: Error) => ({ ok: false, seconds: 0, why: err.message }));
        if (this.active.get(a.machineId) !== a) return;
        this.step(a, at, { text: p.ok ? `First real job ran in ${p.seconds} s on the ${kinds(g.os)} runner` : `The ${kinds(g.os)} job failed: ${clean(p.why ?? 'it did not run', 240)}`, state: p.ok ? 'ok' : 'fail' });
        ok &&= p.ok;
        seconds = Math.max(seconds, p.seconds);
      }
    }
    const served = schemes.length - refusals.length;
    a.run.report = !ok ? null : proof && agents.length ? `First real job ran in ${seconds} s` : served || !refusals.length ? `${runners} runner${runners === 1 ? '' : 's'} for ${served} scheme${served === 1 ? '' : 's'}` : null;
    this.finish(a, ok, ok ? null : 'A check failed: its line says why.');
  }

  private startTest(a: Active, machine: Machine) {
    a.phase = 'test';
    a.test = this.d.workers!.startTest(machine).id;
    a.heard = this.d.now();
    this.mirror(a, machine);
  }

  /** T5's self-test lines, shown as this run's steps after any of its own. */
  private mirror(a: Active, machine: Machine) {
    const test = this.d.workers?.view(machine).test;
    if (!test || test.id !== a.test) return this.finish(a, false, "The worker's self-test went away before it ended");
    const base = a.run.steps.findIndex((s) => s.text.startsWith('Self-test: '));
    const at = base < 0 ? a.run.steps.length : base;
    test.lines.forEach((l, i) => this.step(a, at + i, { text: `Self-test: ${l.name}${l.text ? `: ${l.text}` : ''}`, state: l.state }, false));
    if (test.done !== null) {
      a.run.report = test.ok ? 'every check passed' : null;
      return this.finish(a, test.ok, test.ok ? null : (test.why ?? 'A check failed: its line says why.'));
    }
    this.save(a.machineId, a.run);
  }

  /** Each few seconds: a turns run moves on, and a run whose agent went quiet or offline ends. */
  tick() {
    const now = this.d.now();
    for (const a of [...this.active.values(), ...this.selfTests.values()]) {
      const machine = this.d.store.getMachine(a.machineId);
      if (!machine) {
        this.active.delete(a.machineId);
        this.selfTests.delete(a.machineId);
        continue;
      }
      if (a.phase === 'agent' && !this.d.online(a.machineId)) this.finish(a, false, `${machine.name} went offline before its steps ended`);
      else if (a.phase === 'agent' && now - a.heard > QUIET_MS) this.finish(a, false, `${machine.name}'s agent said nothing for ${QUIET_MS / 60_000} minutes`);
      else if (a.phase === 'worker') {
        if (this.d.workers?.here(a.machineId)) {
          const wait = this.d.lendsWorker(machine) ? this.testWait(a.machineId) : null;
          if (wait) a.heard = now; // a worker that drops meanwhile gets its whole wait again
          if (wait && a.run.steps.at(-1)?.text === wait.step) continue;
          const at = a.run.steps.findIndex((s) => s.text.startsWith('The worker connects'));
          // Every step before it is done now: the install command (one to paste, or the agent's own) worked.
          a.run.steps = a.run.steps.map((s) => (s.state === 'running' ? { ...s, state: 'ok' } : s));
          if (at >= 0) this.step(a, at, { text: 'The worker connected to Citadel', state: 'ok' }, false);
          a.run.worker_install = false;
          if (wait) {
            // No limit: ships may follow one another, and beside the self-tests it holds up no other role's run.
            if (this.active.get(a.machineId) === a) this.active.delete(a.machineId);
            this.selfTests.set(a.machineId, a);
            this.step(a, a.run.steps.length, { text: wait.step, state: 'running' });
            continue;
          }
          try {
            this.canTest(machine);
          } catch (err) {
            this.finish(a, false, (err as Error).message);
            continue;
          }
          this.startTest(a, machine);
        } else if (now - a.heard > WORKER_WAIT_MS) this.finish(a, false, `No worker came up on ${machine.name} in ${WORKER_WAIT_MS / 60_000} minutes: run the install command there, then press Set up again`);
        else this.takeOver(a, machine);
      } else if (a.phase === 'runner') {
        if (this.d.ci?.agents(a.machineId).length) {
          a.run.steps = a.run.steps.map((s) => (s.text.startsWith('The runner agent connects') ? { text: 'The runner agent connected to Citadel', state: 'ok' } : { ...s, state: s.state === 'fail' ? 'fail' : 'ok' }));
          a.run.worker_install = false;
          void this.ciTest(a, machine);
        } else if (now - a.heard > WORKER_WAIT_MS) this.finish(a, false, `No runner agent connected to ${machine.name} in ${WORKER_WAIT_MS / 60_000} minutes: run the install command there as administrator, then press Set up again`);
        else this.takeOver(a, machine);
      } else if (a.phase === 'test' && a.run.role !== 'ci') this.mirror(a, machine);
    }
    for (const { a, until } of this.late.values()) {
      const id = a.machineId;
      // Pressed again since: that run is the one.
      if (now > until || storedRun(this.d.store, id, a.run.role)?.id !== a.run.id) this.late.delete(a.run.id);
      else if (!this.active.has(id) && this.connected(a) && this.isOn(id, a.run.role)) {
        this.late.delete(a.run.id);
        this.pasteWon(a);
      }
    }
    this.nextResume();
  }

  /**
   * The agent's word on its run: { id, step?: { n, text, state }, admin?: { needs, pm }, done?: { ok, report?, why? } }.
   * False when no such run is going on that machine (it ended, or the server restarted).
   */
  heard(machine: Machine, body: Record<string, unknown>): boolean {
    const a = this.active.get(machine.id);
    if (!a || a.phase !== 'agent' || body.id !== a.run.id) return false;
    a.heard = this.d.now();
    const s = body.step as { n?: unknown; text?: unknown; state?: unknown } | undefined;
    const state = (['running', 'ok', 'fail'] as const).find((x) => x === s?.state);
    if (s && Number.isInteger(s.n) && (s.n as number) >= 0 && (s.n as number) < MAX_STEPS && state) this.step(a, Math.min(s.n as number, a.run.steps.length), { text: clean(s.text, 300) || '…', state }, false);
    if (body.admin !== undefined) a.run.admin = cleanAdmin(body.admin);
    const done = body.done as { ok?: unknown; report?: unknown; why?: unknown } | undefined;
    if (done && typeof done === 'object') {
      const ok = done.ok === true;
      // A Windows PC's worker is installed: Citadel waits for it, then runs T5's self-test.
      if (ok && a.run.role === 'turns') {
        a.phase = 'worker';
        a.run.steps.push({ text: "The worker connects to Citadel (it's waited for up to 30 minutes)", state: 'running' });
      } else if (ok && a.run.role === 'ci') {
        // The agent wrote the administrator script (H2): Citadel waits for the runner agent it installs, then tests it.
        a.phase = 'runner';
        a.run.steps.push({ text: "The runner agent connects to Citadel (it's waited for up to 30 minutes)", state: 'running' });
      } else {
        a.run.report = ok ? clean(done.report, 200) || null : null;
        this.finish(a, ok, ok ? null : clean(done.why, 400) || 'A step failed: its line says why.');
        return true;
      }
    }
    this.save(machine.id, a.run);
    return true;
  }

  /** The screen test's screenshot, from its agent; false when no screen run of that id is going there. */
  async shot(machine: Machine, id: string, bytes: Buffer): Promise<boolean> {
    const a = this.active.get(machine.id);
    if (!a || a.run.id !== id || a.run.role !== 'screen') return false;
    await mkdir(this.d.shotDir, { recursive: true });
    await writeFile(this.shotFile(machine.id), bytes);
    a.heard = this.d.now();
    a.run.shot = a.heard;
    this.save(machine.id, a.run);
    return true;
  }

  shotFile(machineId: number) {
    return join(this.d.shotDir, `${machineId}-screen.png`);
  }

  /** The screenshot people may see: only one this machine's own last screen run took, since machine ids are reused. */
  servedShot(machineId: number): string | null {
    return storedRun(this.d.store, machineId, 'screen')?.shot ? this.shotFile(machineId) : null;
  }

  running(machineId: number): Run | null {
    return this.active.get(machineId)?.run ?? null;
  }

  private step(a: Active, n: number, step: Step, save = true) {
    a.run.steps[Math.min(n, a.run.steps.length)] = step;
    if (save) this.save(a.machineId, a.run);
  }

  private finish(a: Active, ok: boolean, why: string | null) {
    // The pasted command may be at work still: what it installs wins, connected by now or in the next 30 minutes.
    if (!ok && a.tookOver && a.phase === 'agent') {
      if (this.connected(a)) return this.pasteWon(a);
      this.late.set(a.run.id, { a, until: this.d.now() + WORKER_WAIT_MS });
    }
    for (const runs of [this.active, this.selfTests]) if (runs.get(a.machineId) === a) runs.delete(a.machineId);
    // Steps still going when it ended didn't finish.
    for (const s of a.run.steps) if (s.state === 'running' || s.state === 'waiting') s.state = ok ? 'ok' : 'fail';
    const { failed_before: _, ...run } = a.run;
    this.save(a.machineId, { ...run, done: this.d.now(), ok, why });
  }

  private save(machineId: number, run: Run) {
    if (!this.d.store.getMachine(machineId)) return;
    void untilSaved(() => this.d.store.writeMachineRoles(machineId, (roles) => roles.map((r) => (r.role === run.role ? { ...r, setup: { ...(r.setup ?? {}), run } } : r))));
    this.d.changed();
  }
}
