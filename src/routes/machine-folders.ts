// Folders added from the Machines page (#2373, src/machine-folders.ts): the owner's add, removal, suggestions and clone of
// a scheme's repo, and the agent's word on each. Only the machine's owner: the folders are on their computer, and
// minions never reach these (people only).
import { managesMachine } from '../access.ts';
import type { Machine } from '../db.ts';
import { HttpError, json, readJson, type Ctx, type Route } from '../http.ts';
import { repoSlug } from '../repo-slug.ts';

const people = { who: ['person'], refuse: "Only a machine's owner adds its folders" } as const;

/** The machine, when the person is its owner and its agent is here and new enough to edit its own folders. */
function owned({ app, machine, session }: Ctx): Machine {
  if (!managesMachine(session, machine)) throw new HttpError(404, 'No such machine');
  if (machine.owner_id !== session.uid) throw new HttpError(403, `Only ${machine.name}'s owner adds or takes out its folders: they're on their computer`);
  if (!app.machines.isOnline(machine.id)) throw new HttpError(409, `${machine.name} is offline`);
  if (!app.machines.view(machine).folders_here) throw new HttpError(409, `${machine.name}'s agent is from before folders could be added here: update it, or add the folder in machine-agent.json on that computer`);
  return machine;
}

/** The schemes its owner is in that have a GitHub repo, those the machine is lent to first. */
function cloneable(app: Ctx['app'], uid: number | undefined, machine: Machine) {
  const lent = new Set(app.store.machineProjects(machine.id));
  return [...app.store.memberSchemes(uid)]
    .map((id) => app.store.getProject(id))
    .flatMap((p) => {
      const repo = p && repoSlug(p.repo_url);
      return p && repo ? [{ id: p.id, name: p.name, repo, lent: lent.has(p.id) }] : [];
    })
    .sort((a, b) => Number(b.lent) - Number(a.lent) || a.name.localeCompare(b.name));
}

const refused = (a: { ok: false; error: string }) => new HttpError(422, a.error);

export const machineFolderRoutes: Route[] = [
  {
    // Paths of git repos the agent found in the usual places there, and the schemes it could clone.
    method: 'GET',
    path: '/api/machines/:machine/folders/suggest',
    ...people,
    async handler(ctx) {
      const machine = owned(ctx);
      const a = await ctx.app.machines.folderEdits.ask(machine.id, { op: 'suggest' });
      return json(ctx.res, 200, { paths: a.ok ? (a.paths ?? []) : [], schemes: cloneable(ctx.app, ctx.session.uid, machine) });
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
      const scheme = cloneable(ctx.app, ctx.session.uid, machine).find((s) => s.id === body.scheme);
      if (!scheme) throw new HttpError(400, 'scheme must be one of your schemes with a GitHub repo');
      if (ctx.app.machines.folderEdits.clones.get(machine.id)?.state === 'cloning') throw new HttpError(409, `${machine.name} is already cloning a repo: wait for it`);
      ctx.app.machines.folderEdits.clone(machine.id, scheme.name, scheme.repo);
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

/** The agent's side, in routes/machines.ts's agentRoutes. */
export const machineFolderAgentRoutes: Route[] = [
  {
    method: 'POST',
    path: '/api/machines/folder-done',
    who: 'machine',
    async handler({ req, res, app }) {
      const machine = app.machines.authenticate(req);
      if (!machine) throw new HttpError(401, 'Unknown machine token; make a new one in the Machines panel');
      if (!app.machines.folderEdits.answer(machine.id, await readJson(req, 50_000))) throw new HttpError(404, 'No such folder ask waits for this machine');
      return json(res, 202, {});
    },
  },
];
