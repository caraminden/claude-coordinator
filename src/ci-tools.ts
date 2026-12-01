// The tools a scheme's Windows CI jobs need (#2576; Cara, 2026-12-01, on #2576's card: "Pick list on its CI page"): a
// list Citadel knows how to look for (and, next, install), picked per scheme. Each Windows CI runner agent reports which it
// found (public/runner-agent.mjs toolsHere), and the pool starts a scheme's Windows job only where every tool it picked is.
// Not machine needs (src/machine-needs.ts): those are a minion's turns' commands and paths, any a person types.
import type { Store } from './db.ts';
import { HttpError } from './http.ts';

/** Every tool a scheme can pick. `perf`: only its perf jobs (`<slug>-perf`) need it. The ids are what agents report. */
export const CI_TOOLS = [
  { id: 'msvc', name: 'C++ Build Tools (MSVC)', what: 'Rust and C++ builds link with it (a Rust scheme needs it on its builds without picking it)' },
  { id: 'dotnet-8', name: '.NET 8 SDK', what: 'builds and tests C# (a Godot .NET game too)' },
  { id: 'godot-4.7.2-mono', name: 'Godot 4.7.2 (.NET)', what: 'the engine, for a game made in Godot with C#' },
  { id: 'gpu', name: 'A GPU', what: 'perf jobs only: drawing on the CPU gives wrong numbers', perf: true },
] as const satisfies readonly { id: string; name: string; what: string; perf?: true }[];

export type ToolId = (typeof CI_TOOLS)[number]['id'];
/** What a machine's agent said of each tool: true found, false not there; a tool left out: it didn't say. */
export type ToolsFound = Partial<Record<ToolId, boolean>>;

const IDS = new Set<string>(CI_TOOLS.map((t) => t.id));
const PERF = new Set<string>(CI_TOOLS.filter((t) => 'perf' in t).map((t) => t.id));
const isTool = (v: unknown): v is ToolId => typeof v === 'string' && IDS.has(v);
export const toolName = (id: ToolId) => CI_TOOLS.find((t) => t.id === id)!.name;

const KEY = 'ci-tools:';

/** The tools a scheme picked, in the catalog's order; none when it picked none. */
export function schemeTools(store: Pick<Store, 'getSetting'>, projectId: number): ToolId[] {
  const raw = store.getSetting<unknown>(KEY + projectId);
  return Array.isArray(raw) ? CI_TOOLS.map((t) => t.id).filter((id) => raw.includes(id)) : [];
}

/** Save a scheme's pick: a list of catalog ids, anything else refused. */
export function setSchemeTools(store: Pick<Store, 'setSetting' | 'deleteSetting'>, projectId: number, raw: unknown): ToolId[] {
  if (!Array.isArray(raw) || !raw.every(isTool)) throw new HttpError(400, `tools is a list of: ${[...IDS].join(', ')}`);
  const tools = CI_TOOLS.map((t) => t.id).filter((id) => raw.includes(id));
  if (tools.length) store.setSetting(KEY + projectId, tools);
  else store.deleteSetting(KEY + projectId);
  return tools;
}

/** An agent's `tools` report, kept only as catalog ids with true or false; null when it sent none. */
export function cleanFound(v: unknown): ToolsFound | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: ToolsFound = {};
  for (const [k, x] of Object.entries(v)) if (isTool(k) && typeof x === 'boolean') out[k] = x;
  return out;
}

/** The tools a job needs: its scheme's picks on a Windows job, the GPU on a perf job only. */
export function jobTools(picked: readonly ToolId[], os: 'windows' | 'linux' | null, perf: boolean): ToolId[] {
  if (os !== 'windows') return [];
  return picked.filter((id) => perf || !PERF.has(id));
}

/**
 * The needed tools a machine lacks. A test-box VM must have said it has each one (a box starts bare, #2556); a PC lacks one
 * only once its agent said so, since an agent from before the look says nothing and a PC that ran these jobs had the tools.
 */
export function lacking(found: ToolsFound | null | undefined, vm: boolean, need: readonly ToolId[]): ToolId[] {
  return need.filter((id) => (vm ? found?.[id] !== true : found?.[id] === false));
}

/** A machine's word on each tool, MSVC's own probe (#2390) as the `msvc` tool; null: it said nothing of any. */
export function toolsOf(found: ToolsFound | undefined, msvc: boolean | undefined): ToolsFound | null {
  return found || msvc !== undefined ? { ...found, ...(msvc === undefined ? {} : { msvc }) } : null;
}
