// Folders added when first needed (#2599; Cara, 2026-12-01, picked "When first needed": "The role shows 'no folder yet'
// per scheme, and the first minion that needs one sends you a one-click card that clones the repo and adds the standard
// tasks. No disk is used until a scheme really asks."). A Windows screen role lent to a scheme with no folder of its
// there is no use to that scheme's minions: the pooled Windows tools (routes/machines.ts pickWindows) ask here, the
// machine's owner gets one card per machine and scheme, and its Approve clones the repo through #2373's clone
// (src/machine-folders.ts), adds the test box's standard tasks (tools/win-test-box/add-scheme.ps1) and ticks it. The
// minions that asked are messaged once the folder is there, however it got there. A folder already there is never changed.
import { cardHref } from './card-links.ts';
import type { App } from './http.ts';
import type { Role } from './machine-roles.ts';
import { CLONE_MS } from './machine-folders.ts';
import { postPlan } from './plan-cards.ts';
import { repoSlug } from './repo-slug.ts';
import { thrown } from './thrown.ts';

/** The roles a scheme can't use on a machine without a folder of its own there: the pooled Windows tools run a folder's tasks. */
export const FOLDER_ROLES: readonly Role[] = ['screen'];

/** A folder as the machine's agent reports it. */
type Folder = { name: string; path: string; tasks?: { name: string; run: string[]; about: string; args: boolean }[] };

/** A GitHub repo's name ("peek-auras"), lowercase, from a scheme's repo URL; null off GitHub. */
export const repoName = (repoUrl: string | null) => repoSlug(repoUrl)?.split('/')[1] ?? null;

/** A name with only its letters and digits, lowercase: "peekauras", "Peek Auras" and "peek-auras" are one. */
const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

type Scheme = { name: string; repo_url: string | null };
const base = (p: string) =>
  p
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() ?? '';
/** Whether a folder's name or its path's last part is the scheme's repo name or its own, whatever the dashes and spaces. */
const named = (f: Folder, scheme: Scheme) => {
  const want = [repoName(scheme.repo_url), scheme.name]
    .filter((n): n is string => !!n)
    .map(plain)
    .filter(Boolean);
  return [f.name, base(f.path)].some((n) => want.includes(plain(n)));
};

/**
 * The ticked folder that is this scheme's: one named for it (dragonbox's peekauras is Peek Auras'), else, given `all` the
 * schemes, a ticked folder named for none of them, which may be its own under another name (one added by hand before
 * #2599 keeps working). shortcut: by name, not by the folder's git origin (the agent doesn't report it); report origins if a hand-named folder is missed.
 */
export function schemeFolder(folders: readonly Folder[], ticked: readonly string[], scheme: Scheme, all?: readonly Scheme[]): string | null {
  const lent = folders.filter((f) => ticked.includes(f.name));
  return (lent.find((f) => named(f, scheme)) ?? (all ? lent.find((f) => !all.some((s) => named(f, s))) : undefined))?.name ?? null;
}

/** The schemes a folder role is lent to with no folder of theirs on the machine, for the role's card; null while its folders aren't known (offline). */
export function noFolder(roles: readonly { role: Role; on: boolean; projects: number[] }[], folders: readonly Folder[] | null, ticked: readonly string[], schemeOf: (id: number) => Scheme | undefined, all?: readonly Scheme[]): number[] | null {
  if (!folders) return null;
  const ids = new Set(roles.filter((r) => r.on && FOLDER_ROLES.includes(r.role)).flatMap((r) => r.projects));
  return [...ids].filter((id) => {
    const p = schemeOf(id);
    return !!p && !schemeFolder(folders, ticked, p, all);
  });
}

/** Of the PCs a scheme's Windows tools could use, the one its owner is already asked about, else the first. */
export function askedMachine(app: Pick<App, 'store' | 'machines'>, projectId: number, ids: readonly number[]): number | undefined {
  const asks = Object.values(read(app));
  const adds = (id: number) => !!app.machines.addsFolders().some((m) => m.id === id);
  return ids.find((id) => asks.some((a) => a.machine === id && a.scheme === projectId)) ?? ids.find(adds) ?? ids[0];
}

/** What each standard task lets minions do, in the card's words. */
const CARD_WORDS: Record<string, string> = { run: 'tests and apps that need the screen', build: 'builds and tests with no screen', 'run-gpu': 'like run, with the GPU on' };

/** The test box's tasks (add-scheme.ps1), without its mise wrapper (a friend's PC may have no mise): a PowerShell command line in the clone. */
const POWERSHELL = ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command'];
export function standardTasks(siblings: readonly Folder[]): { task: string; run: string[]; about: string; screen: boolean }[] {
  // run-gpu needs the box's GPU script, which only a test box set up with gpu-host.ps1 has: copied from a folder that already has it.
  const gpu = siblings.flatMap((f) => f.tasks ?? []).find((t) => t.name === 'run-gpu' && t.run.length);
  return [
    { task: 'run', run: POWERSHELL, about: 'a PowerShell command line, given as one argument, with the screen: tests that open windows, or the app (then screenshot, then stop_job)', screen: true },
    { task: 'build', run: POWERSHELL, about: 'a PowerShell command line, given as one argument, that needs no screen: builds and plain tests', screen: false },
    ...(gpu ? [{ task: 'run-gpu', run: gpu.run, about: gpu.about || 'like run, with the GPU on while it runs', screen: true }] : []),
  ];
}

/** A card open for one machine and scheme: where it is, and the minions to tell when the folder is there. */
export type FolderAsk = { machine: number; scheme: number; ticket: number; event: number; card: string; waiting: number[] };
/** The card's own part (plan-cards.ts kind folder:<machine>:<scheme>). */
export type FolderCard = { id: number; name: string; owner: string | null; scheme: { id: number; name: string }; repo: string; page: string };

const KEY = 'folder_asks';
const askKey = (machine: number, scheme: number) => `${machine}:${scheme}`;
const read = (app: Pick<App, 'store'>) => app.store.getSetting<Record<string, FolderAsk>>(KEY) ?? {};
const write = (app: Pick<App, 'store'>, all: Record<string, FolderAsk>) => (Object.keys(all).length ? app.store.setSetting(KEY, all) : app.store.deleteSetting(KEY));

/**
 * The adds Citadel began and hasn't finished, by askKey: the folders listed on that machine when it began (#2793). The
 * ask itself is dropped when an add fails, so this is what tells the next try that a folder now listed is Citadel's own
 * to finish, and not one its owner listed by hand. An add that failed before #2793 has no entry: its folder counts as its owner's.
 */
const ADDS = 'folder_adds';
const begun = (app: Pick<App, 'store'>) => app.store.getSetting<Record<string, string[]>>(ADDS) ?? {};
const setBegun = (app: Pick<App, 'store'>, k: string, listed: string[] | null) => {
  const { [k]: was, ...rest } = begun(app);
  const all = listed ? { ...rest, [k]: listed } : rest;
  if (Object.keys(all).length) app.store.setSetting(ADDS, all);
  else if (was) app.store.deleteSetting(ADDS);
};

/**
 * Its owner added this folder on the page, by its path or its Clone button: no add Citadel began there may take it for its own.
 * shortcut: a folder written into machine-agent.json by hand after a clone's answer was lost still looks like Citadel's, and gets the tasks it lacks.
 */
export function handListed(app: Pick<App, 'store'>, machineId: number, name: string) {
  for (const [k, listed] of Object.entries(begun(app))) if (k.startsWith(`${machineId}:`)) setBegun(app, k, [...listed, name]);
}

const page = (projectId: number, machine: string) => `#/p/${projectId}/machines/${machine}`;

/**
 * A minion of `projectId` wants the Windows tools and none of the PCs lent for them has its folder: the words its call
 * fails with. The first ask posts the card to `machineId`'s owner in the minion's chat; one while that card is open only
 * adds the minion to those told. With nothing to click (no GitHub repo, an agent too old to add tasks) it says who adds it by hand.
 */
export function folderNeeded(app: App, machineId: number, projectId: number, ticketId: number): string {
  const { store, machines } = app;
  const machine = store.getMachine(machineId)!;
  const project = store.getProject(projectId)!;
  const owner = store.getUser(machine.owner_id ?? -1)?.name ?? null;
  const who = owner ? `${owner} (its owner)` : 'its owner';
  const link = `[${machine.name} on the Machines page](${page(projectId, machine.name)})`;
  const head = `${machine.name} has no folder for ${project.name} yet, so the Windows tools have nothing of this scheme's to run there.`;
  const slug = repoSlug(project.repo_url);
  if (!slug) return `${head} Citadel can't clone one: ${project.name} has no GitHub repo set. ${who} can add a folder by hand on ${link}.`;
  if (!machines.view(machine).tasks_here) return `${head} Its agent is too old for Citadel to add one: ${who} updates it, or adds the folder by hand on ${link}.`;
  const all = read(app);
  const k = askKey(machineId, projectId);
  const told = "You get a message in this chat when the folder is ready: do what doesn't need Windows meanwhile, or end your turn.";
  const open = all[k];
  if (open && cardOpen(app, open)) {
    if (!open.waiting.includes(ticketId)) write(app, { ...all, [k]: { ...open, waiting: [...open.waiting, ticketId] } });
    const t = store.getTicket(open.ticket)!;
    return `${head} ${who} already has a card to clone ${slug} there (${cardHref(t, open.event)}). ${told}`;
  }
  const fa: FolderCard = { id: machine.id, name: machine.name, owner, scheme: { id: project.id, name: project.name }, repo: slug, page: page(projectId, machine.name) };
  const minion = store.getTicket(ticketId)!;
  const event = postPlan(app, ticketId, {
    summary: `Clone ${project.name} onto ${machine.name}`,
    plan: [
      `#${minion.number} in ${project.name} asked for the Windows tools, and ${machine.name} has no folder for ${project.name} yet.`,
      '',
      `Approve and ${machine.name} clones [${slug}](https://github.com/${slug}) into \`C:\\work\` with its own GitHub login, adds it as a folder with the standard tasks, and lends it to minions here:`,
      ...standardTasks(machines.view(machine).workspaces).map((t) => `- **${t.task}**: ${CARD_WORDS[t.task]}`),
      '',
      `Nothing is cloned until you approve. A clone of it already there is added as it is.`,
      '',
      `[${machine.name} on the Machines page](${fa.page})`,
    ].join('\n'),
    folderAdd: fa,
    ...(owner ? { to: owner } : {}),
  });
  write(app, { ...all, [k]: { machine: machineId, scheme: projectId, ticket: ticketId, event: event.id, card: JSON.parse(event.data).id, waiting: [ticketId] } });
  return `${head} Citadel sent ${who} a card to clone ${slug} there: ${cardHref(minion, event.id)}. ${told}`;
}

/** Its card is still waiting on its owner, or approved within a clone's time: one dismissed, withdrawn or gone (or a clone a restart lost) makes way for a new card. */
function cardOpen(app: Pick<App, 'store'>, ask: FolderAsk): boolean {
  if (!app.store.getTicket(ask.ticket)) return false;
  const ev = app.store.eventsOfKinds(ask.ticket, ['plan']).find((e) => JSON.parse(e.data).id === ask.card);
  const card = ev && (JSON.parse(ev.data) as { status: string; at?: number });
  return !!card && (card.status === 'pending' || (card.status === 'approved' && Date.now() - (card.at ?? 0) < 2 * CLONE_MS));
}

/** Forget an ask; the ask it was, if any. */
function drop(app: App, k: string): FolderAsk | undefined {
  const all = read(app);
  const ask = all[k];
  if (!ask) return undefined;
  delete all[k];
  write(app, all);
  return ask;
}

/** Tell each minion waiting on a machine and scheme's folder, and forget the ask. */
function finish(app: App, k: string, text: string, skipCardChat = false) {
  const ask = drop(app, k);
  if (!ask) return;
  for (const t of new Set([ask.ticket, ...ask.waiting])) if (!(skipCardChat && t === ask.ticket) && app.store.getTicket(t)) app.machines.tellMinion(t, text);
}

/**
 * The card's Approve, once the route has checked who clicked: clone, the standard tasks, the tick. Runs behind the click
 * (a clone can take minutes); the waiting minions hear from check() once the folder shows up, or from here why it didn't.
 * What a failed or lost try began is finished by the next card's Approve (ADDS).
 * shortcut: a restart mid-clone loses its failure (a success still shows up in folderCheck), so those minions hear nothing; keep the clone's word in the ask if that bites.
 */
export async function addFolder(app: App, fa: FolderCard): Promise<void> {
  const { machines } = app;
  const k = askKey(fa.id, fa.scheme.id);
  const fail = (why: string) => finish(app, k, `Citadel couldn't add ${fa.scheme.name}'s folder on ${fa.name}: ${why}. Asking for the Windows tools again sends its owner a new card.`);
  try {
    const before = app.store.getMachine(fa.id);
    const now = before && machines.view(before);
    const prior = begun(app)[k];
    // Only while its agent has said what it lists: an empty list from one that is offline would make every folder Citadel's.
    if (!prior && now?.tasks_here)
      setBegun(
        app,
        k,
        now.workspaces.map((w) => w.name),
      );
    const a = await machines.folderEdits.clone(fa.id, fa.scheme.name, fa.repo);
    if (!a.ok) {
      // The agent's own no to a first try: nothing of Citadel's is there. Without its word the clone may yet finish, and an earlier try may have listed the folder.
      if (!a.lost && !prior) setBegun(app, k, null);
      return fail(a.error);
    }
    const name = a.name!;
    // It wasn't listed until now, so it is Citadel's to finish, whatever fails next.
    if (!a.had)
      setBegun(
        app,
        k,
        (begun(app)[k] ?? []).filter((n) => n !== name),
      );
    // Listed by hand (or under another path's name): kept as it is, only ticked. One an earlier try of Citadel's listed gets the tasks it lacks.
    const ours = !a.had || (!!prior && !begun(app)[k]?.includes(name));
    if (ours) {
      const machine = app.store.getMachine(fa.id);
      const folders = machine ? machines.view(machine).workspaces : [];
      const has = folders.find((w) => w.name === name)?.tasks ?? [];
      for (const t of standardTasks(folders.filter((w) => w.name !== name))) {
        if (has.some((h) => h.name === t.task)) continue;
        const r = await machines.folderEdits.ask(fa.id, { op: 'task', name, task: t.task, run: t.run, about: t.about, args: true, screen: t.screen });
        if (!r.ok) return fail(`the folder ${name} is there, but its ${t.task} task wasn't added: ${r.error}`);
      }
    }
    const machine = app.store.getMachine(fa.id);
    if (!machine) return fail('the machine was removed');
    const lend = machines.view(machine).lend ?? { server: null, workspaces: [] };
    if (!lend.workspaces.includes(name)) machines.setLend(fa.id, { ...lend, workspaces: [...lend.workspaces, name] });
    setBegun(app, k, null);
    machines.folderEdits.changed();
  } catch (err) {
    fail(thrown(err).message ?? 'it failed');
  }
}

/** The card was turned down: the other minions waiting hear it (the card's own hears its answer), and the next ask makes a new card. */
export function folderRejected(app: App, fa: FolderCard, by: string) {
  finish(app, askKey(fa.id, fa.scheme.id), `${by} turned down cloning ${fa.scheme.name} onto ${fa.name}, so the Windows tools have no folder of this scheme's there. Ask the Taskmaster if you still need it.`, true);
}

/**
 * The machines changed: an ask whose folder is now there (from the card, or added by hand on the page) is done. Its
 * card settles if nobody answered it, and every minion that asked is told.
 */
export function folderCheck(app: App) {
  for (const k of Object.keys(begun(app))) {
    const [machine, scheme] = k.split(':').map(Number);
    if (!app.store.getMachine(machine!) || !app.store.getProject(scheme!)) setBegun(app, k, null);
  }
  for (const [k, ask] of Object.entries(read(app))) {
    const machine = app.store.getMachine(ask.machine);
    const project = app.store.getProject(ask.scheme);
    if (!machine || !project || !app.store.getTicket(ask.ticket)) {
      drop(app, k);
      continue;
    }
    if (!app.machines.isOnline(machine.id)) continue;
    const v = app.machines.view(machine);
    const name = schemeFolder(v.workspaces, v.lend?.workspaces ?? [], project, app.store.listProjects());
    if (!name) continue;
    const ev = app.store.eventsOfKinds(ask.ticket, ['plan']).find((e) => JSON.parse(e.data).id === ask.card);
    const card = ev && JSON.parse(ev.data);
    if (ev && card.status === 'pending') {
      const settled = { status: 'settled', at: Date.now() };
      app.store.setEventData(ev.id, { ...card, ...settled });
      app.runner.emit(ask.ticket, 'plan_result', { id: card.id, ...settled });
      app.runner.broadcastTicket(ask.ticket);
    }
    finish(app, k, `${machine.name} has ${project.name}'s folder now (${name}): call mcp__windows__workspaces and check out your branch there.`);
  }
}
