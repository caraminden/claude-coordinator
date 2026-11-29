/**
 * Which of the machines and server tools offered to a minion's turn it actually gets (#2351; Cara, 2026-11-28, "Off unless the minion names
 * them"). A minion keeps a list of names (tickets.machines, one per line): a machine's name, a server tool's name (perigee-godot), or
 * `windows` for the pooled Windows tools. Everything else lent to the scheme stays off, and the prompt names it so the minion can ask.
 */
import { POOLED_WINDOWS } from './machine-pick.ts';
import type { Store } from './db.ts';
import type { TurnMachine } from './prompts.ts';
import { SERVER_TOOLS, serverToolsFor, type ServerTool } from './server-tools.ts';

/** The name a minion lists for the pooled mcp__windows__ tools (Build 7 M5), which come from any machine lending its screen: the pooled server's own. */
export const WINDOWS_POOL = POOLED_WINDOWS;

/** Whether a machine lends this turn MCP servers of its own: no `servers` means its one MCP server (machineServers). */
const lendsServers = (m: TurnMachine) => (m.servers ?? ['mcp']).length > 0;

/** A minion's saved list, one name per line, as a clean list: trimmed, no blanks or repeats. */
export function namedTools(saved: string | null | undefined): string[] {
  return [
    ...new Set(
      (saved ?? '')
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

/** What a list of names may hold: the offered machines and server tools, and `windows` when any machine lends its screen. */
export function offeredNames(machines: readonly TurnMachine[], serverTools: readonly ServerTool[]): string[] {
  return [...new Set([...serverTools.map((t) => t.name), ...machines.filter(lendsServers).map((m) => m.name), ...(machines.some((m) => m.screen) ? [WINDOWS_POOL] : [])])];
}

/**
 * The offered machines and server tools cut to the names a minion lists. A named machine keeps its servers, and its screen only when
 * `windows` is named too; `windows` keeps every screen-lending machine for the pool. `notOn` is what was offered but not named, for the prompt.
 */
export function handedTools(names: readonly string[], machines: readonly TurnMachine[], serverTools: readonly ServerTool[]): { machines: TurnMachine[]; serverTools: ServerTool[]; notOn: string[] } {
  const named = new Set(names);
  const pool = named.has(WINDOWS_POOL);
  // A named machine's screen feeds the pooled windows server, which is a name of its own: without it, the machine comes without its screen.
  const kept = machines.flatMap((m): TurnMachine[] => {
    if (named.has(m.name)) return [pool || !m.screen ? m : (({ screen: _, ...rest }) => rest)(m)];
    return pool && m.screen ? [{ ...m, servers: [] }] : [];
  });
  return {
    machines: kept.filter((m) => lendsServers(m) || m.screen),
    serverTools: serverTools.filter((t) => named.has(t.name)),
    notOn: offeredNames(machines, serverTools).filter((n) => !named.has(n)),
  };
}

/** The prompt's lines for what is lent but off on this minion, and for media when it is off, so it can ask for one rather than work around it. */
export function notOnLine(notOn: readonly string[], mediaOff = false): string[] {
  const ask = 'ask the Taskmaster (message_coordinator, need ask) to turn it on; it is on from your next turn.';
  const list = notOn.map((n) => (n === WINDOWS_POOL ? 'windows (the pooled Windows test machines)' : n)).join(', ');
  return [...(notOn.length ? [`Lent to this scheme but not on this minion: ${list}. If your work needs one, ${ask}`] : []), ...(mediaOff ? [`Media tools (generate_image, edit_image, generate_audio, generate_speech) are off on this minion. If your work needs made images or sound, ${ask}`] : [])];
}

/**
 * A machines list as sent (an array of names, or null / [] to clear), checked against the names a scheme can use: its machines, its
 * server tools and `windows`. Returns the saved form, one per line; throws on anything else, naming what it may hold.
 */
export function cleanMachineNames(v: unknown, known: readonly string[]): string {
  if (v === null || v === '') return '';
  if (!Array.isArray(v) || v.some((n) => typeof n !== 'string')) throw new Error('machines must be a list of names, or null or [] for none');
  const names = namedTools((v as string[]).join('\n'));
  const unknown = names.filter((n) => !known.includes(n));
  if (unknown.length) throw new Error(`No machine or server tool named ${unknown.join(', ')} here. It can name: ${known.length ? known.join(', ') : 'nothing (none is lent to this scheme)'}.`);
  return names.join('\n');
}

/**
 * What a minion of a scheme may name: the scheme's server tools, any machine in Citadel (bar an old row named like a server tool) and
 * `windows`. Lending still decides at the turn whether a named machine comes (Machines page), so one can be named before it is lent.
 */
export function machineNamesFor(store: Pick<Store, 'listMachines'>, projectId: number): string[] {
  const tools = serverToolsFor(projectId, 'ticket').map((t) => t.name);
  return [
    ...new Set([
      ...tools,
      ...store
        .listMachines()
        .map((m) => m.name)
        .filter((n) => !SERVER_TOOLS.some((t) => t.name === n)),
      WINDOWS_POOL,
    ]),
  ];
}

/**
 * What the composer's Tools menu offers a minion: the scheme's server tools, each machine whose tools are lent to the scheme (who asks
 * decides the rest at the turn), and `windows` when a machine lends it a screen and its tools. A machine lent only elsewhere would hand nothing here.
 */
export function offeredMachineNames(store: Pick<Store, 'listMachines' | 'roleGrants'>, projectId: number): string[] {
  const machines = store.listMachines();
  const lent = (id: number, role: 'tools' | 'screen') => store.roleGrants(id, role, projectId);
  const tools = serverToolsFor(projectId, 'ticket').map((t) => t.name);
  const named = machines.filter((m) => lent(m.id, 'tools') && !SERVER_TOOLS.some((t) => t.name === m.name)).map((m) => m.name);
  return [...new Set([...tools, ...named, ...(machines.some((m) => lent(m.id, 'screen') && lent(m.id, 'tools')) ? [WINDOWS_POOL] : [])])];
}

/**
 * The runtime guard (#2351; Cara, 2026-11-28, "Check: both"): of the MCP servers a turn started with (Claude's init event), the ones its
 * launch didn't build (`built`, the keys of the turn's mcp.json): a machine it didn't name, a server from a person's own Claude settings
 * or a claude.ai connector. A plugin's servers (`plugin:<plugin>:<server>`) come with the plugin folders the minion picked, so they pass.
 * Empty when the turn got only what it was built with.
 */
export function unbuiltServers(started: readonly string[], built: readonly string[]): string[] {
  const ok = new Set(built);
  return started.filter((n) => !ok.has(n) && !n.startsWith('plugin:'));
}
