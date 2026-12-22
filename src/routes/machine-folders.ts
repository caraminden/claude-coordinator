// Folders added from the Machines page (#2373, src/machine-folders.ts): the owner's add, removal, suggestions and clone of
// a scheme's repo, and the agent's word on each. Only the machine's owner: the folders are on their computer, and
// minions never reach these (people only).
import { managesMachine } from '../access.ts';
import type { Machine } from '../db.ts';
import { handListed } from '../folder-asks.ts';
import type { FolderAsk, TaskHint } from '../machine-folders.ts';
import { HttpError, json, readJson, type Ctx, type Route } from '../http.ts';
import { repoSlug } from '../repo-slug.ts';

const people = { who: ['person'], refuse: "Only a machine's owner adds its folders" } as const;
const editors = { who: ['person'], refuse: "Only a machine's owner or an admin changes its machine-agent.json" } as const;

/** The machine, when the person is its owner and its agent is here and new enough to edit its own folders. */
function owned({ app, machine, session }: Ctx): Machine {
  if (!managesMachine(session, machine)) throw new HttpError(404, 'No such machine');
  if (machine.owner_id !== session.uid) throw new HttpError(403, `Only ${machine.name}'s owner adds or takes out its folders: they're on their computer`);
  if (!app.machines.isOnline(machine.id)) throw new HttpError(409, `${machine.name} is offline`);
  if (!app.machines.view(machine).folders_here) throw new HttpError(409, `${machine.name}'s agent is from before folders could be added here: update it, or add the folder in machine-agent.json on that computer`);
  return machine;
}

/** The schemes its owner is in that have a GitHub repo, those the machine is lent to first; the others, each with why it isn't one. */
function cloneable(app: Ctx['app'], uid: number | undefined, machine: Machine) {
  const lent = new Set(app.store.machineProjects(machine.id));
  const schemes: { id: number; name: string; repo: string; lent: boolean }[] = [];
  const skipped: { id: number; name: string; why: string }[] = [];
  for (const id of app.store.memberSchemes(uid)) {
    const p = app.store.getProject(id);
    if (!p) continue;
    const repo = repoSlug(p.repo_url);
    if (repo) schemes.push({ id: p.id, name: p.name, repo, lent: lent.has(p.id) });
    else skipped.push({ id: p.id, name: p.name, why: p.repo_url ? `its repo (${p.repo_url}) isn't on GitHub` : 'it has no GitHub repo set' });
  }
  schemes.sort((a, b) => Number(b.lent) - Number(a.lent) || a.name.localeCompare(b.name));
  skipped.sort((a, b) => a.name.localeCompare(b.name));
  return { schemes, skipped };
}

/**
 * The machine, when the person may change what its folders run (#2468): its owner or an admin, as the brief has it
 * ("Only the owner or an admin edits tasks, on the page"), with its agent here and new enough. Minions never reach these.
 */
function tasksEditable({ app, machine, session }: Ctx): Machine {
  if (!managesMachine(session, machine)) throw new HttpError(404, 'No such machine');
  if (!app.machines.isOnline(machine.id)) throw new HttpError(409, `${machine.name} is offline`);
  if (!app.machines.view(machine).tasks_here) throw new HttpError(409, `${machine.name}'s agent is from before a folder's tasks could be changed here: update it, or change them in machine-agent.json on that computer`);
  return machine;
}

const refused = (a: { ok: false; error: string }) => new HttpError(422, a.error);

/**
 * Sends one edit to the agent and answers with the machine's row as it now is, and the file as the page shows it
 * (config: null from an agent whose module is from before). `after` runs once the agent has written it.
 */
async function edit(ctx: Ctx, ask: Omit<FolderAsk, 'id'>, after?: (machine: Machine) => void) {
  const machine = tasksEditable(ctx);
  const a = await ctx.app.machines.folderEdits.ask(machine.id, ask);
  if (!a.ok) throw refused(a);
  after?.(machine);
  return json(ctx.res, 200, { machine: ctx.app.machines.view(ctx.app.store.getMachine(machine.id)!), config: a.config ?? null });
}

/** The ticked server follows a rename, and is unticked when it goes, so the row never keeps a tick on a name that isn't there. */
function moveTick(ctx: Ctx, machine: Machine, from: string, to: string | null) {
  const lend = ctx.app.machines.view(ctx.app.store.getMachine(machine.id)!).lend;
  if (lend?.server !== from) return;
  ctx.app.machines.setLend(machine.id, { ...lend, server: to });
  ctx.app.machines.folderEdits.changed();
}

const NAME = /^[A-Za-z0-9_-]{1,40}$/;
/** A folder's or task's name from the route. */
function named(v: string | undefined, what: string): string {
  if (!v || !NAME.test(v)) throw new HttpError(400, `${what} is letters, digits, - and _, at most 40`);
  return v;
}

/** The task a body holds: a fixed command (the program, then each argument on its own), no shell. */
function taskBody(body: Record<string, unknown>) {
  const run = body.run;
  if (!Array.isArray(run) || !run.length || run.length > 50 || !run.every((a): a is string => typeof a === 'string' && a.length > 0 && a.length <= 1000 && !a.includes('\0'))) throw new HttpError(400, 'run must be the program and its arguments, each a string, 1 to 50 of them');
  if (body.about !== undefined && (typeof body.about !== 'string' || body.about.length > 200 || /[\r\n]/.test(body.about))) throw new HttpError(400, 'about must be one line of at most 200 characters');
  if (body.args !== undefined && typeof body.args !== 'boolean') throw new HttpError(400, 'args must be true or false');
  if (body.was !== undefined && (typeof body.was !== 'string' || !NAME.test(body.was))) throw new HttpError(400, "was must be the task's old name");
  if (body.screen !== undefined && typeof body.screen !== 'boolean') throw new HttpError(400, 'screen must be true or false');
  return {
    run,
    ...(typeof body.about === 'string' ? { about: body.about } : {}),
    ...(body.args === true ? { args: true } : {}),
    ...(typeof body.was === 'string' ? { was: body.was } : {}),
    ...(body.hints !== undefined ? { hints: hintsBody(body.hints) } : {}),
    ...(typeof body.screen === 'boolean' ? { screen: body.screen } : {}),
  };
}

/** A task's hints: what to tell the minion when it exits with a code, or its output matches a pattern (the agent checks the pattern). */
function hintsBody(v: unknown): TaskHint[] {
  if (!Array.isArray(v) || v.length > 20) throw new HttpError(400, 'hints must be a list of at most 20');
  return v.map((x) => {
    if (!x || typeof x !== 'object' || Array.isArray(x)) throw new HttpError(400, 'each hint is { say, exit or match }');
    const { say, exit, match } = x as Record<string, unknown>;
    if (typeof say !== 'string' || !say.trim() || say.length > 500 || /[\r\n]/.test(say)) throw new HttpError(400, "a hint's say is one line of at most 500 characters");
    if (exit !== undefined && !Number.isInteger(exit)) throw new HttpError(400, "a hint's exit is a whole number");
    if (match !== undefined && (typeof match !== 'string' || !match || match.length > 300)) throw new HttpError(400, "a hint's match is a pattern of at most 300 characters");
    if (exit === undefined && match === undefined) throw new HttpError(400, 'each hint needs an exit code or a match pattern');
    return { say, ...(exit !== undefined ? { exit: exit as number } : {}), ...(match !== undefined ? { match: match as string } : {}) };
  });
}

const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,59}$/;
/** A server's name from the route, as the agent takes it (machine-agent.mjs SERVER_NAME). */
function serverNamed(v: string | undefined): string {
  if (!v || !SERVER_NAME.test(v)) throw new HttpError(400, "A server's name is letters, digits, -, _ and ., at most 60, starting with a letter or digit");
  return v;
}

const PROGRAM_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;
/** A program's name from the route, as the agent takes it (machine-agent.mjs PROGRAM_NAME). */
function programNamed(v: string | undefined): string {
  if (!v || !PROGRAM_NAME.test(v)) throw new HttpError(400, "A program's name is letters, digits, -, _ and ., at most 40, starting with a letter or digit");
  return v;
}

/** A program already in the file, as the route or a rename names it: any key, so one loadPrograms skips can still go. */
const programThere = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200 && !/[\0-\x1f]/.test(v);

/** The jobs block's limits a body changes; at least one. */
function jobsBody(body: Record<string, unknown>) {
  const out: Pick<FolderAsk, 'max_limit_h' | 'max_disk_gb' | 'gpu' | 'folders'> = {};
  if (body.max_limit_h !== undefined) {
    if (body.max_limit_h !== null && (typeof body.max_limit_h !== 'number' || !(body.max_limit_h > 0) || body.max_limit_h > 48)) throw new HttpError(400, 'max_limit_h must be hours, more than 0 and at most 48, or null');
    out.max_limit_h = body.max_limit_h;
  }
  if (body.max_disk_gb !== undefined) {
    if (typeof body.max_disk_gb !== 'number' || !(body.max_disk_gb > 0) || body.max_disk_gb > 100_000) throw new HttpError(400, 'max_disk_gb must be a number of GB');
    out.max_disk_gb = body.max_disk_gb;
  }
  if (body.gpu !== undefined) {
    if (typeof body.gpu !== 'boolean') throw new HttpError(400, 'gpu must be true or false');
    out.gpu = body.gpu;
  }
  if (body.folders !== undefined) {
    const f = body.folders;
    if (!f || typeof f !== 'object' || Array.isArray(f) || Object.keys(f).length > 40) throw new HttpError(400, 'folders must be { <name>: <path> }, at most 40');
    for (const [n, p] of Object.entries(f)) if (!NAME.test(n) || typeof p !== 'string' || !p.trim() || p.length > 500) throw new HttpError(400, 'each jobs folder is a name (letters, digits, - and _) and a full path');
    out.folders = f as Record<string, string>;
  }
  if (!Object.keys(out).length) throw new HttpError(400, 'give max_limit_h, max_disk_gb, gpu or folders');
  return out;
}

export const machineFolderRoutes: Route[] = [
  {
    // Paths of git repos the agent found in the usual places there, and the schemes it could clone.
    method: 'GET',
    path: '/api/machines/:machine/folders/suggest',
    ...people,
    async handler(ctx) {
      const machine = owned(ctx);
      const a = await ctx.app.machines.folderEdits.ask(machine.id, { op: 'suggest' });
      return json(ctx.res, 200, { paths: a.ok ? (a.paths ?? []) : [], ...cloneable(ctx.app, ctx.session.uid, machine) });
    },
  },
  {
    // { path, name? }: the agent checks the folder is there and writes it into its config.
    method: 'POST',
    path: '/api/machines/:machine/folders',
    ...people,
    async handler(ctx) {
      const machine = owned(ctx);
      const body = await readJson(ctx.req, 10_000);
      if (typeof body.path !== 'string' || !body.path.trim() || body.path.length > 500) throw new HttpError(400, 'path must be a full path on that computer');
      if (body.name !== undefined && (typeof body.name !== 'string' || body.name.length > 40)) throw new HttpError(400, 'name must be text of at most 40 characters');
      const a = await ctx.app.machines.folderEdits.ask(machine.id, { op: 'add', path: body.path.trim(), ...(body.name?.trim() ? { name: body.name.trim() } : {}) });
      if (!a.ok) throw refused(a);
      if (a.name) handListed(ctx.app, machine.id, a.name);
      return json(ctx.res, 200, { name: a.name, path: a.path, machine: ctx.app.machines.view(ctx.app.store.getMachine(machine.id)!) });
    },
  },
  {
    // { scheme: id }: the agent clones that scheme's repo and adds it; the row shows it cloning, then the folder or why not.
    method: 'POST',
    path: '/api/machines/:machine/folders/clone',
    ...people,
    async handler(ctx) {
      const machine = owned(ctx);
      const body = await readJson(ctx.req, 10_000);
      const scheme = cloneable(ctx.app, ctx.session.uid, machine).schemes.find((s) => s.id === body.scheme);
      if (!scheme) throw new HttpError(400, 'scheme must be one of your schemes with a GitHub repo');
      if (ctx.app.machines.folderEdits.clones.get(machine.id)?.state === 'cloning') throw new HttpError(409, `${machine.name} is already cloning a repo: wait for it`);
      // Listed because its owner pressed Clone, so it's theirs, as one added by its path is.
      void ctx.app.machines.folderEdits.clone(machine.id, scheme.name, scheme.repo).then((a) => a.ok && !a.had && a.name && handListed(ctx.app, machine.id, a.name));
      return json(ctx.res, 202, { machine: ctx.app.machines.view(ctx.app.store.getMachine(machine.id)!) });
    },
  },
  {
    // Takes the folder out of its config and unticks it; the folder itself stays on that computer.
    method: 'DELETE',
    path: '/api/machines/:machine/folders/:name',
    ...people,
    async handler(ctx) {
      const machine = owned(ctx);
      const a = await ctx.app.machines.folderEdits.ask(machine.id, { op: 'remove', name: ctx.params.name });
      if (!a.ok) throw refused(a);
      // Unticked too, so its row doesn't keep it as ticked but gone.
      const lend = ctx.app.machines.view(ctx.app.store.getMachine(machine.id)!).lend;
      if (lend?.workspaces.includes(ctx.params.name)) ctx.app.machines.setLend(machine.id, { ...lend, workspaces: lend.workspaces.filter((n) => n !== ctx.params.name) });
      ctx.app.machines.folderEdits.changed();
      return json(ctx.res, 200, { machine: ctx.app.machines.view(ctx.app.store.getMachine(machine.id)!) });
    },
  },
];

/** A folder's tasks, read folders and git_sync, and the screenshots switch, from the page (#2468), its servers, tasks' hints and jobs block (#2472), and its programs and screen lock (#2475): the agent writes each. */
export const machineTaskRoutes: Route[] = [
  {
    // { run: [argv], about?, args?, was? }: adds or changes task :task of folder :name (renamed from was).
    method: 'PUT',
    path: '/api/machines/:machine/folders/:name/tasks/:task',
    ...editors,
    async handler(ctx) {
      tasksEditable(ctx);
      const name = named(ctx.params.name, "A folder's name");
      const task = named(ctx.params.task, "A task's name");
      return edit(ctx, { op: 'task', name, task, ...taskBody(await readJson(ctx.req, 100_000)) });
    },
  },
  {
    method: 'DELETE',
    path: '/api/machines/:machine/folders/:name/tasks/:task',
    ...editors,
    handler(ctx) {
      tasksEditable(ctx);
      return edit(ctx, { op: 'untask', name: named(ctx.params.name, "A folder's name"), task: named(ctx.params.task, "A task's name") });
    },
  },
  {
    // { path, remove? }: a folder minions may read too, added or taken out.
    method: 'POST',
    path: '/api/machines/:machine/folders/:name/read',
    ...editors,
    async handler(ctx) {
      tasksEditable(ctx);
      const name = named(ctx.params.name, "A folder's name");
      const body = await readJson(ctx.req, 10_000);
      if (typeof body.path !== 'string' || !body.path.trim() || body.path.length > 500) throw new HttpError(400, 'path must be a full path on that computer');
      return edit(ctx, { op: 'read', name, path: body.path.trim(), ...(body.remove === true ? { remove: true } : {}) });
    },
  },
  {
    // { git_sync: boolean }
    method: 'PATCH',
    path: '/api/machines/:machine/folders/:name',
    ...editors,
    async handler(ctx) {
      tasksEditable(ctx);
      const name = named(ctx.params.name, "A folder's name");
      const body = await readJson(ctx.req, 10_000);
      if (typeof body.git_sync !== 'boolean') throw new HttpError(400, 'git_sync must be true or false');
      return edit(ctx, { op: 'git_sync', name, on: body.git_sync });
    },
  },
  {
    // The parts of machine-agent.json the page shows past the row (#2472): servers' commands, tasks' hints and screen, the jobs block.
    method: 'GET',
    path: '/api/machines/:machine/config',
    ...editors,
    handler(ctx) {
      return edit(ctx, { op: 'config' });
    },
  },
  {
    // { run: [argv], env?: [NAMES], was? }: adds or changes MCP server :server (renamed from was). env is variable names only, never values: a server gets the agent's own environment.
    method: 'PUT',
    path: '/api/machines/:machine/servers/:server',
    ...editors,
    async handler(ctx) {
      tasksEditable(ctx);
      const server = serverNamed(ctx.params.server);
      const body = await readJson(ctx.req, 100_000);
      const run = body.run;
      if (!Array.isArray(run) || !run.length || run.length > 50 || !run.every((a): a is string => typeof a === 'string' && a.length > 0 && a.length <= 1000 && !a.includes('\0'))) throw new HttpError(400, 'run must be the program and its arguments, each a string, 1 to 50 of them');
      if (body.was !== undefined && (typeof body.was !== 'string' || !SERVER_NAME.test(body.was))) throw new HttpError(400, "was must be the server's old name");
      const was = typeof body.was === 'string' ? body.was : undefined;
      const env = body.env;
      if (env !== undefined && (!Array.isArray(env) || env.length > 50 || !env.every((n): n is string => typeof n === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,99}$/.test(n)))) throw new HttpError(400, 'env must be the names of environment variables (letters, digits and _), never their values');
      return edit(ctx, { op: 'server', server, run, ...(env !== undefined ? { env } : {}), ...(was ? { was } : {}) }, (m) => was && was !== server && moveTick(ctx, m, was, server));
    },
  },
  {
    method: 'DELETE',
    path: '/api/machines/:machine/servers/:server',
    ...editors,
    handler(ctx) {
      tasksEditable(ctx);
      const server = serverNamed(ctx.params.server);
      return edit(ctx, { op: 'unserver', server }, (m) => moveTick(ctx, m, server, null));
    },
  },
  {
    // { path, about?, args?, was? }: adds or changes program :program (renamed from was), one minions marked for this PC
    // may start with run_on_host (#2475). The agent checks the path is a program there, as its own list reads it.
    method: 'PUT',
    path: '/api/machines/:machine/programs/:program',
    ...editors,
    async handler(ctx) {
      tasksEditable(ctx);
      const program = programNamed(ctx.params.program);
      const body = await readJson(ctx.req, 10_000);
      if (typeof body.path !== 'string' || !body.path.trim() || body.path.length > 500 || body.path.includes('\0')) throw new HttpError(400, "path must be the program's full path on that computer");
      if (body.about !== undefined && (typeof body.about !== 'string' || body.about.length > 300 || /[\r\n]/.test(body.about))) throw new HttpError(400, 'about must be one line of at most 300 characters');
      if (body.args !== undefined && typeof body.args !== 'boolean') throw new HttpError(400, 'args must be true or false');
      if (body.was !== undefined && !programThere(body.was)) throw new HttpError(400, "was must be the program's old name");
      return edit(ctx, { op: 'program', program, path: body.path.trim(), ...(typeof body.about === 'string' ? { about: body.about } : {}), ...(body.args === true ? { args: true } : {}), ...(typeof body.was === 'string' ? { was: body.was } : {}) });
    },
  },
  {
    method: 'DELETE',
    path: '/api/machines/:machine/programs/:program',
    ...editors,
    handler(ctx) {
      tasksEditable(ctx);
      let program: string | undefined;
      try {
        program = decodeURIComponent(ctx.params.program ?? '');
      } catch {}
      if (!programThere(program)) throw new HttpError(400, 'Name the program to take out');
      return edit(ctx, { op: 'unprogram', program });
    },
  },
  {
    // { path }: a test box's screen lock file (#2475); an empty path takes it out.
    method: 'PUT',
    path: '/api/machines/:machine/screen-lock',
    ...editors,
    async handler(ctx) {
      tasksEditable(ctx);
      const body = await readJson(ctx.req, 10_000);
      if (typeof body.path !== 'string' || body.path.length > 500 || body.path.includes('\0')) throw new HttpError(400, "path must be the lock file's full path on that computer, or empty to take it out");
      return edit(ctx, { op: 'screen_lock', path: body.path.trim() });
    },
  },
  {
    // { max_limit_h?, max_disk_gb?, gpu?, folders? }: the jobs block's limits and the folders jobs may read.
    method: 'PATCH',
    path: '/api/machines/:machine/jobs-block',
    ...editors,
    async handler(ctx) {
      tasksEditable(ctx);
      return edit(ctx, { op: 'jobs', ...jobsBody(await readJson(ctx.req, 50_000)) });
    },
  },
  {
    // { on: boolean }: whether minions there may take screenshots (a test box).
    method: 'PUT',
    path: '/api/machines/:machine/screenshots',
    ...editors,
    async handler(ctx) {
      tasksEditable(ctx);
      const body = await readJson(ctx.req, 10_000);
      if (typeof body.on !== 'boolean') throw new HttpError(400, 'on must be true or false');
      return edit(ctx, { op: 'screenshots', on: body.on });
    },
  },
];

/** The agent's side, in routes/machines.ts's agentRoutes. */
export const machineFolderAgentRoutes: Route[] = [
  {
    method: 'POST',
    path: '/api/machines/folder-done',
    who: 'machine',
    async handler({ req, res, app }) {
      const machine = app.machines.authenticate(req);
      if (!machine) throw new HttpError(401, 'Unknown machine token; make a new one in the Machines panel');
      if (!app.machines.folderEdits.answer(machine.id, await readJson(req, 500_000))) throw new HttpError(404, 'No such folder ask waits for this machine');
      return json(res, 202, {});
    },
  },
];
