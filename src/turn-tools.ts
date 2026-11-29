/**
 * Which of the machines and server tools offered to a minion's turn it actually gets (#2351; Cara, 2026-11-28, "Off unless the minion names
 * them"). A minion keeps a list of names (tickets.machines, one per line): a machine's name, a server tool's name (perigee-godot), or
 * `windows` for the pooled Windows tools. Everything else lent to the scheme stays off, and the prompt names it so the minion can ask.
 */
import type { TurnMachine } from './prompts.ts';
import { SERVER_TOOLS, serverToolsFor, type ServerTool } from './server-tools.ts';

/** The name a minion lists for the pooled mcp__windows__ tools (Build 7 M5), which come from any machine lending its screen. */
export const WINDOWS_POOL = 'windows';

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
 * The offered machines and server tools cut to the names a minion lists. A named machine keeps everything it lends (its servers and its
 * screen); `windows` keeps every screen-lending machine for the pool alone. `notOn` is what was offered but not named, for the prompt.
 */
export function handedTools(names: readonly string[], machines: readonly TurnMachine[], serverTools: readonly ServerTool[]): { machines: TurnMachine[]; serverTools: ServerTool[]; notOn: string[] } {
  const named = new Set(names);
  const pool = named.has(WINDOWS_POOL);
  const kept = machines.flatMap((m): TurnMachine[] => {
    if (named.has(m.name)) return [m];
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

/** What a minion of a scheme may name: Citadel's machines (bar an old row named like a server tool), the scheme's server tools and `windows`. */
export function machineNamesFor(machines: readonly { name: string }[], projectId: number): string[] {
  const tools = serverToolsFor(projectId, 'ticket').map((t) => t.name);
  return [...new Set([...tools, ...machines.map((m) => m.name).filter((n) => !SERVER_TOOLS.some((t) => t.name === n)), WINDOWS_POOL])];
}
