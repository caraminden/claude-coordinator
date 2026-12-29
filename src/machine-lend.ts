// propose_machine_lend (#1638; Cara, 2026-11-22, picked "Propose, card, link", "Who can save the page", "Both", and
// "Machine switches"): a minion or Taskmaster asks for a machine's lending to change, a card in its chat shows the change,
// and Approve saves it through the Machines page's own PATCH (patchMachine), so the agent is told and sessions on what is
// no longer lent end exactly as a page save does. The card keeps the change, not a copy of the old ticks: Approve applies
// it to the machine as it is then, so a tick made on the page in between isn't undone.
// A job (a role: GPU jobs, CI runners...) goes to the scheme or comes off it the same way (#3107; Cara, 2026-12-29: "a button
// to just do it"), through the PATCH its scheme chips use (patchRoles).
import { isRole, type Role, ROLE_NAMES, ROLES, type RoleRow } from './machine-roles.ts';
import { SERVER_NAME, WORKSPACE_NAME, type Lend } from './machines.ts';

/** What a proposal changes. Each field left out stays as it is. */
export type LendChange = {
  /** Put the proposing scheme on the machine's list (true) or take it off (false). */
  here?: boolean;
  /** Workspaces (folders) to tick and to untick. */
  tick?: string[];
  untick?: string[];
  /** The MCP server to lend, or null to untick it. */
  server?: string | null;
  /** The switches: workspace tools (an agent from before ticks) and always on. */
  workspace_tools?: boolean;
  always_on?: boolean;
  /** The GPU jobs switch (#1175): false refuses GPU tasks and stops one running. */
  gpu?: boolean;
  /** Jobs to lend to the proposing scheme, and to take back from it. */
  lend_jobs?: Role[];
  take_jobs?: Role[];
  /** Of lend_jobs, those that were off when asked, so the card says it switches them on (set by the route). One switched off since stays off. */
  switch_on?: Role[];
};

/** The machine's state a change applies to: what the Machines page shows. */
export type MachineNow = { projects: number[]; lend: Lend | null; workspace_tools: boolean; always_on: boolean; managed?: boolean | null; roles?: Pick<RoleRow, 'role' | 'on' | 'projects' | 'caps'>[]; owner?: string | null };

const names = (v: unknown, what: string): string[] | undefined => {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > 50 || !v.every((w) => typeof w === 'string' && WORKSPACE_NAME.test(w))) throw new Error(`${what} must be a list of workspace names, as list_machines shows them`);
  return [...new Set(v as string[])];
};
const jobs = (v: unknown, what: string): Role[] | undefined => {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every(isRole)) throw new Error(`${what} must be a list of jobs: ${ROLES.join(', ')}`);
  return [...new Set(v)];
};
const bool = (v: unknown, what: string): boolean | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') throw new Error(`${what} must be true or false`);
  return v;
};

/** A proposal's change from the tool's arguments; throws a message for the caller on anything malformed. */
export function parseLendChange(body: Record<string, unknown>): LendChange {
  const change: LendChange = {};
  const here = bool(body.here, 'here');
  if (here !== undefined) change.here = here;
  const tick = names(body.tick, 'tick');
  const untick = names(body.untick, 'untick');
  if (tick?.length) change.tick = tick;
  if (untick?.length) change.untick = untick;
  if (tick && untick && tick.some((w) => untick.includes(w))) throw new Error('A workspace is in both tick and untick');
  const lend = jobs(body.lend_jobs, 'lend_jobs');
  const take = jobs(body.take_jobs, 'take_jobs');
  if (lend?.length) change.lend_jobs = lend;
  if (take?.length) change.take_jobs = take;
  if (lend && take && lend.some((r) => take.includes(r))) throw new Error('A job is in both lend_jobs and take_jobs');
  if (here !== undefined && (lend?.length || take?.length)) throw new Error('here covers every job switched on there; give either here or the jobs, not both');
  if (body.server !== undefined) {
    if (body.server !== null && !(typeof body.server === 'string' && SERVER_NAME.test(body.server))) throw new Error("server must be an MCP server's name, as list_machines shows it, or null to untick it");
    change.server = body.server;
  }
  for (const k of ['workspace_tools', 'always_on', 'gpu'] as const) {
    const v = bool(body[k], k);
    if (v !== undefined) change[k] = v;
  }
  if (change.gpu !== undefined && (lend?.includes('gpu') || take?.includes('gpu'))) throw new Error('lend_jobs switches GPU jobs on where it is off, and take_jobs leaves the switch alone: leave gpu out with them');
  return change;
}

/** The Machines page's PATCH body that makes a change on the machine as it is now: only the fields that would differ, so {} is nothing to do. */
export function lendPatch(change: LendChange, now: MachineNow, schemeId: number): { projects?: number[]; lend?: Lend; workspace_tools?: boolean; always_on?: boolean } {
  const patch: ReturnType<typeof lendPatch> = {};
  if (change.here !== undefined && change.here !== now.projects.includes(schemeId)) {
    patch.projects = change.here ? [...now.projects, schemeId] : now.projects.filter((id) => id !== schemeId);
  }
  const gpuFlip = change.gpu !== undefined && change.gpu === !!now.lend?.gpu_off;
  if (now.managed === false) {
    // An agent from before ticks: the page's GPU switch saves only that (public/settings-machines.js).
    if (gpuFlip) patch.lend = { server: null, workspaces: [], before_ticks: true, ...(now.lend?.worker ? { worker: true as const } : {}), ...(change.gpu ? {} : { gpu_off: true as const }) };
  } else if (change.tick || change.untick || change.server !== undefined || gpuFlip) {
    // As a tick on the page does: the stored lend with this change, keeping its GPU switch unless the change sets it.
    const { before_ticks: _, gpu_off: off, ...base } = now.lend ?? { server: null, workspaces: [] };
    const workspaces = [...base.workspaces.filter((w) => !change.untick?.includes(w)), ...(change.tick ?? []).filter((w) => !base.workspaces.includes(w))];
    const server = change.server !== undefined ? change.server : base.server;
    const gpuOff = change.gpu !== undefined ? !change.gpu : !!off;
    if (server !== base.server || workspaces.length !== base.workspaces.length || workspaces.some((w) => !base.workspaces.includes(w)) || gpuOff !== !!off || now.lend?.before_ticks) {
      patch.lend = { ...base, server, workspaces, ...(gpuOff ? { gpu_off: true as const } : {}) };
    }
  }
  for (const k of ['workspace_tools', 'always_on'] as const) if (change[k] !== undefined && change[k] !== now[k]) patch[k] = change[k];
  return patch;
}

/**
 * The roles PATCHes that lend or take back jobs, on their lists as they are now: only what would differ. A job in switch_on
 * is switched on with its own list plus this scheme, as the page's switch keeps it (not lend.gpu_off's, which replaces it).
 */
export function jobPatches(change: LendChange, roles: Pick<RoleRow, 'role' | 'on' | 'projects'>[], schemeId: number): { role: Role; projects?: number[]; on?: true }[] {
  return roles.flatMap(({ role, on, projects }) => {
    const has = projects.includes(schemeId);
    if (change.take_jobs?.includes(role) && has) return [{ role, projects: projects.filter((id) => id !== schemeId) }];
    if (!change.lend_jobs?.includes(role)) return [];
    const flip = !on && !!change.switch_on?.includes(role);
    return has && !flip ? [] : [{ role, ...(has ? {} : { projects: [...projects, schemeId] }), ...(flip ? { on: true as const } : {}) }];
  });
}

/** What a scheme gets with a job, in words. */
const JOB_USE: Record<Role, string> = {
  tools: 'its minions can use the folders and tools lent there',
  screen: 'its minions can run apps on that Windows screen',
  ci: 'its CI can run there',
  turns: 'its minion turns can run there',
  gpu: 'its minions can run GPU work there',
  builds: 'its builds can run there',
};

/** The change in words, one line each, for the card and its notification: what differs from now, and what it lends after. */
export function lendLines(change: LendChange, now: MachineNow, scheme: { id: number; name: string }, machine: string): string[] {
  const patch = lendPatch(change, now, scheme.id);
  const lend = patch.lend ?? now.lend ?? { server: null, workspaces: [] };
  const was = now.lend ?? { server: null, workspaces: [] };
  const lines: string[] = [];
  if (patch.projects) lines.push(change.here ? `+ Lend ${machine} to ${scheme.name}` : `− Take ${machine} from ${scheme.name}: its minions lose it now, mid-turn too`);
  for (const { role, projects, on } of jobPatches(change, now.roles ?? [], scheme.id)) {
    // Not lent to everyone, a job a turn asks for goes only to its owner's turns (access.ts lendsRole).
    const only = role !== 'ci' && role !== 'builds' && !now.roles?.find((r) => r.role === role)?.caps.everyone && now.owner ? `, in turns ${now.owner} asks for` : '';
    const row = now.roles?.find((r) => r.role === role);
    const job = `${ROLE_NAMES[role]} on ${machine}`;
    if (on) {
      const others = row?.projects.filter((id) => id !== scheme.id).length ?? 0;
      lines.push(`+ Switch ${job} on: it is off now${others ? `, and ${others} other scheme${others === 1 ? '' : 's'} already on its list get${others === 1 ? 's' : ''} it too` : ''}`);
    }
    if (!projects) continue;
    lines.push(change.lend_jobs?.includes(role) ? `+ Lend ${job} to ${scheme.name}: ${JOB_USE[role]}${only}` : `− Take ${job} from ${scheme.name}: ${role === 'tools' ? 'its minions lose them now, mid-turn too' : 'nothing new of its starts there'}`);
  }
  if (patch.lend) {
    for (const w of lend.workspaces.filter((w) => !was.workspaces.includes(w))) lines.push(`+ Tick the ${w} workspace`);
    for (const w of was.workspaces.filter((w) => !lend.workspaces.includes(w))) lines.push(`− Untick the ${w} workspace: every scheme it is lent to loses it`);
    if (lend.server !== was.server) lines.push(lend.server ? `+ Lend the ${lend.server} MCP server${was.server ? ` in place of ${was.server}` : ''}` : `− Untick the ${was.server} MCP server`);
    if (!!lend.gpu_off !== !!was.gpu_off) lines.push(lend.gpu_off ? '− Switch GPU jobs off: GPU tasks are refused and a running one stops' : '+ Switch GPU jobs on');
  }
  if (patch.workspace_tools !== undefined) lines.push(`${patch.workspace_tools ? '+ Switch workspace tools on' : '− Switch workspace tools off'}`);
  if (patch.always_on !== undefined) lines.push(patch.always_on ? '+ Always on: offline over 5 minutes shows as Down' : '− Not always on: offline shows as Asleep');
  return lines;
}

/** What the machine lends once a change is made, in one line: the check a person reads before approving. */
export function lendAfter(change: LendChange, now: MachineNow, schemeId: number): Lend {
  const patch = lendPatch(change, now, schemeId);
  return patch.lend ?? now.lend ?? { server: null, workspaces: [] };
}

/** What Citadel knows of one job on a machine, for jobNeed. */
export type JobFacts = { role: Role; on: boolean; paused: boolean; ready: boolean; failed: boolean; failure?: string; ownerIn: boolean; owner: string | null; lendsNothing: boolean };

/**
 * What still keeps a lent job from starting there, and what a person does about it, or null when nothing does: said on the
 * card, so its Approve is never a yes that changes nothing unseen.
 */
export function jobNeed(f: JobFacts, machine: string, scheme: string): string | null {
  const job = ROLE_NAMES[f.role];
  const who = f.owner ?? 'Its owner';
  if (!f.ownerIn) return `${who} isn't in ${scheme}, and a computer only works for schemes its owner is in. Add ${who} to ${scheme} first.`;
  if (!f.on) return `${machine} has ${job} ${f.paused ? 'paused' : 'switched off'}, so nothing starts there yet. ${who}${f.role === 'turns' ? '' : ' or an admin'} also has to ${f.paused ? 'resume it' : 'switch it on'}.`;
  if (f.failed) return `${machine} failed its last ${job} set up or test${f.failure ? ` (${f.failure})` : ''}, so nothing starts there yet. It also has to be set up again and pass.`;
  if (!f.ready) return `${machine} isn't set up for ${job}, so nothing starts there yet. It also has to be set up.`;
  if (f.lendsNothing) return `${machine} has no folder or server ticked, so there is nothing to use there yet. One also has to be ticked.`;
  return null;
}
