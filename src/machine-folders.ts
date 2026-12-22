// Folders added from the Machines page (#2373; Cara, 2026-11-29: "Can we make setting up workspace folders for a machine
// a bit less manual?", then "allow you to add a git repo for the relevant scheme automatically"). Its owner types or picks
// a path, or picks one of their schemes to clone, and Citadel sends that to the machine's agent, which checks it and
// writes its own machine-agent.json (public/machine-agent.mjs editFolders, cloneFolder). Citadel never sends a login:
// a clone uses whatever GitHub login that PC already has, and says so when it has none.
import { randomBytes } from 'node:crypto';

/** The first agent that edits its own folders (public/machine-agent.mjs AGENT_VERSION): an older one gets today's file help. */
export const FOLDER_AGENT = 9;
/** The first agent that also edits a folder's tasks, read folders and git_sync, and its screenshots switch (#2468). */
export const TASKS_AGENT = 10;
/** How long an add, a removal or a suggestion waits for the agent's word. */
export const EDIT_MS = 20_000;
/** How long a clone may take before Citadel stops waiting (the agent's own git is stopped at 20 minutes). */
export const CLONE_MS = 21 * 60_000;

/** Its agent adds and takes out its own folders when the page asks (the row's folders_here): connected, managed, run with a config file, new enough. */
export const foldersHere = (agent?: { managed?: boolean | null; configFile?: string | null; report?: { agent?: number } | null }) => !!agent?.managed && !!agent.configFile && (agent.report?.agent ?? 0) >= FOLDER_AGENT;

/** It also edits tasks, read folders, git_sync and screenshots (the row's tasks_here). */
export const tasksHere = (agent?: Parameters<typeof foldersHere>[0]) => foldersHere(agent) && (agent?.report?.agent ?? 0) >= TASKS_AGENT;

export type FolderOp = 'add' | 'remove' | 'suggest' | 'clone' | 'task' | 'untask' | 'read' | 'git_sync' | 'screenshots' | 'server' | 'unserver' | 'jobs' | 'program' | 'unprogram' | 'screen_lock' | 'config';
/** What the agent is asked (public/machine-folders-agent.mjs editFolders says what each op takes). */
export type TaskHint = { say: string; exit?: number; match?: string };
export type FolderAsk = {
  id: string;
  op: FolderOp;
  path?: string;
  name?: string;
  url?: string;
  task?: string;
  was?: string;
  run?: string[];
  about?: string;
  args?: boolean;
  remove?: boolean;
  on?: boolean;
  hints?: TaskHint[];
  screen?: boolean;
  server?: string;
  program?: string;
  max_limit_h?: number | null;
  max_disk_gb?: number;
  gpu?: boolean;
  folders?: Record<string, string>;
};
/** What the page shows of machine-agent.json past the row's summary (#2472; machine-folders-agent.mjs shownConfig). */
export interface MachineConfig {
  servers: { name: string; run: string[]; env?: string[] }[];
  tasks: Record<string, Record<string, { hints: TaskHint[]; screen: boolean }>>;
  jobs: { dir: string; distro?: string; folders: Record<string, string>; max_limit_h: number | null; max_disk_gb: number | null; gpu: boolean } | null;
  /** The programs block as written (#2475): absent from an agent's module from before. */
  programs?: { name: string; path: string; about: string; args: boolean }[];
  /** A test box's screen lock file as written; null when the key isn't there. */
  screen_lock?: string | null;
  hand: string[];
}
export type FolderAnswer = { ok: true; name?: string; path?: string; paths?: string[]; had?: boolean; adopted?: boolean; config?: MachineConfig } | { ok: false; error: string /** No word from the agent (it went, or took too long): what was asked may be done there. */; lost?: true };

/** A clone that is running or failed, for the machine's row: it shows there until the folder arrives or the next try. */
export interface FolderClone {
  scheme: string;
  repo: string;
  state: 'cloning' | 'failed';
  error: string | null;
  since: number;
}

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : undefined);

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const strings = (v: unknown, n: number, max: number) =>
  Array.isArray(v)
    ? v
        .filter((x): x is string => typeof x === 'string')
        .slice(0, n)
        .map((x) => x.slice(0, max))
    : [];
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The config an agent sent, cut to the shape the page reads; null when it sent none (an agent's module from before). */
/** A server's env as the page keeps it (#2628): variable names only, so a value an agent sent by mistake is dropped. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
function envNames(v: unknown): { env?: string[] } {
  const names = (Array.isArray(v) ? v : []).filter((n): n is string => typeof n === 'string' && ENV_NAME.test(n)).slice(0, 50);
  return names.length ? { env: names } : {};
}

export function cleanConfig(v: unknown): MachineConfig | null {
  if (!isObject(v)) return null;
  const servers = (Array.isArray(v.servers) ? v.servers : []).slice(0, 100).flatMap((x) => (isObject(x) && typeof x.name === 'string' ? [{ name: x.name.slice(0, 60), run: strings(x.run, 50, 1000), ...envNames(x.env) }] : []));
  const tasks: MachineConfig['tasks'] = {};
  for (const [folder, ts] of Object.entries(isObject(v.tasks) ? v.tasks : {}).slice(0, 200)) {
    if (!isObject(ts)) continue;
    for (const [name, t] of Object.entries(ts).slice(0, 200)) {
      if (!isObject(t)) continue;
      const hints = (Array.isArray(t.hints) ? t.hints : []).slice(0, 20).flatMap((x) => (isObject(x) && typeof x.say === 'string' ? [{ say: x.say.slice(0, 500), ...(Number.isInteger(x.exit) ? { exit: x.exit as number } : {}), ...(typeof x.match === 'string' ? { match: x.match.slice(0, 300) } : {}) }] : []));
      (tasks[folder.slice(0, 40)] ??= {})[name.slice(0, 40)] = { hints, screen: t.screen !== false };
    }
  }
  const j = v.jobs;
  const jobs = isObject(j)
    ? {
        dir: text(j.dir, 500) ?? '',
        ...(typeof j.distro === 'string' ? { distro: j.distro.slice(0, 60) } : {}),
        folders: Object.fromEntries(
          Object.entries(isObject(j.folders) ? j.folders : {})
            .slice(0, 40)
            .flatMap(([n, p]) => (typeof p === 'string' ? [[n.slice(0, 40), p.slice(0, 500)]] : [])),
        ),
        max_limit_h: num(j.max_limit_h),
        max_disk_gb: num(j.max_disk_gb),
        gpu: j.gpu === true,
      }
    : null;
  const programs = Array.isArray(v.programs) ? v.programs.slice(0, 100).flatMap((x) => (isObject(x) && typeof x.name === 'string' && typeof x.path === 'string' ? [{ name: x.name.slice(0, 40), path: x.path.slice(0, 500), about: text(x.about, 300) ?? '', args: x.args === true }] : [])) : undefined;
  const screen = v.screen_lock === undefined ? {} : { screen_lock: text(v.screen_lock, 500) ?? null };
  return { servers, tasks, jobs, ...(programs ? { programs } : {}), ...screen, hand: strings(v.hand, 40, 60) };
}

/** The agent's answer as it sent it, checked. */
export function cleanAnswer(body: Record<string, unknown>): FolderAnswer {
  if (body.ok !== true) return { ok: false, error: text(body.error, 1000) || 'the agent refused it' };
  const paths = Array.isArray(body.paths)
    ? body.paths
        .filter((p): p is string => typeof p === 'string')
        .slice(0, 40)
        .map((p) => p.slice(0, 500))
    : undefined;
  return { ok: true, name: text(body.name, 40), path: text(body.path, 500), ...(paths ? { paths } : {}), ...(body.had === true ? { had: true } : {}), ...(body.adopted === true ? { adopted: true } : {}), ...(isObject(body.config) ? { config: cleanConfig(body.config)! } : {}) };
}

/**
 * The ticked folders still in the agent's config, by its report (#2793: a removal whose answer was lost, or one taken out
 * by hand, left its tick behind). A tick stays when the report can't tell: the folder is there but the agent couldn't use
 * it (it says so in `problems`: an unplugged drive), or it lists no folders and didn't say it read its config (an agent
 * from before config_read, a missing file, or one half saved).
 */
export function stillTicked(ticked: string[], agent: { workspaces: readonly { name: string }[]; problems: readonly string[] }, configRead: boolean): string[] {
  if (!agent.workspaces.length && !configRead) return ticked;
  return ticked.filter((n) => agent.workspaces.some((w) => w.name === n) || agent.problems.some((p) => p.startsWith(`workspace ${n}:`)));
}

/** Asks sent to machines' agents and waiting for their word (POST /api/machines/folder-done), by id; and each machine's clone. */
export class FolderEdits {
  private waiting = new Map<string, { machineId: number; done: (a: FolderAnswer) => void; timer: NodeJS.Timeout }>();
  readonly clones = new Map<number, FolderClone>();

  private send: (machineId: number, msg: FolderAsk) => boolean;
  /** The machines' rows changed: the page hears it. */
  changed: () => void;

  constructor(send: (machineId: number, msg: FolderAsk) => boolean, changed: () => void = () => {}) {
    this.send = send;
    this.changed = changed;
  }

  /** Clone a scheme's GitHub repo there and add it as a folder: its row shows it cloning, then the folder or why not. Resolves with the agent's answer. */
  clone(machineId: number, scheme: string, slug: string): Promise<FolderAnswer> {
    const at: FolderClone = { scheme, repo: slug, state: 'cloning', error: null, since: Date.now() };
    this.clones.set(machineId, at);
    this.changed();
    return this.ask(machineId, { op: 'clone', url: `https://github.com/${slug}.git` }).then((a) => {
      // A newer try took its place.
      if (this.clones.get(machineId) !== at) return a;
      if (a.ok) this.clones.delete(machineId);
      else this.clones.set(machineId, { ...at, state: 'failed', error: a.error });
      this.changed();
      return a;
    });
  }

  ask(machineId: number, msg: Omit<FolderAsk, 'id'>, ms = msg.op === 'clone' ? CLONE_MS : EDIT_MS): Promise<FolderAnswer> {
    const id = randomBytes(8).toString('hex');
    return new Promise((done) => {
      const timer = setTimeout(() => this.settle(id, { ok: false, error: `the machine's agent didn't answer within ${Math.round(ms / 1000)} seconds`, lost: true }), ms);
      timer.unref?.();
      this.waiting.set(id, { machineId, done, timer });
      if (!this.send(machineId, { id, ...msg })) this.settle(id, { ok: false, error: "the machine's agent isn't connected", lost: true });
    });
  }

  /** The agent's word; false when it isn't an ask this machine was sent. */
  answer(machineId: number, body: Record<string, unknown>): boolean {
    const id = typeof body.id === 'string' ? body.id : '';
    if (this.waiting.get(id)?.machineId !== machineId) return false;
    this.settle(id, cleanAnswer(body));
    return true;
  }

  /** Its agent went: what waits on it fails now (a clone may still finish there, and shows up when it connects again). */
  dropped(machineId: number) {
    for (const [id, w] of this.waiting) if (w.machineId === machineId) this.settle(id, { ok: false, error: "the machine's agent disconnected", lost: true });
  }

  private settle(id: string, a: FolderAnswer) {
    const w = this.waiting.get(id);
    if (!w) return;
    this.waiting.delete(id);
    clearTimeout(w.timer);
    w.done(a);
  }
}
