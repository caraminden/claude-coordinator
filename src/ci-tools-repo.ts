// A scheme's CI tools read from its repo (Cara, 2026-12-01: "Can we autofill these based on what we know schemes need? also
// set it up as part of the new scheme flow?"): the tools the pick list (src/ci-tools.ts) has, proposed from what the default
// branch holds. A scheme with nothing ticked and no person's pick yet gets the proposal ticked by itself; one a person ticked
// (or cleared) is never changed, only shown what else the repo uses. Every scheme with a repo is read, a new one included, as
// soon as its CI page or the pool looks at it. MSVC isn't read: a Rust scheme needs it on its builds without picking it.
import { defaultBranch } from './release-targets.ts';
import { git } from './releases.ts';
import type { Project, Store } from './db.ts';
import { CI_TOOLS, schemeTools, type ToolId } from './ci-tools.ts';

/** A tool the repo shows it needs, and what showed it. */
export interface RepoTool {
  id: ToolId;
  why: string;
}

/** What the last read of the repo said (setting `ci-tools-read:<scheme>`); `filled`: the ids it ticked by itself. */
export interface RepoRead {
  found: RepoTool[];
  filled: ToolId[];
  at: number;
}

const READ = 'ci-tools-read:';
const BY_PERSON = 'ci-tools-by:';
const MAX_FILES = 25;
const MAX_BYTES = 200_000;

/** The tools a repo needs, from its file list and a way to read a file (null when it can't). Pure of git, so fixtures test it. */
export async function detectTools(tree: readonly string[], read: (path: string) => Promise<string | null>): Promise<RepoTool[]> {
  const out = new Map<ToolId, string>();
  const texts = async (paths: string[]) => await Promise.all(paths.slice(0, MAX_FILES).map(async (p) => [p, ((await read(p)) ?? '').slice(0, MAX_BYTES)] as const));
  const projects = await texts(tree.filter((p) => /\.(cs|fs)proj$/i.test(p) || /(^|\/)Directory\.(Build|Packages)\.props$/i.test(p)));
  const globals = await texts(tree.filter((p) => /(^|\/)global\.json$/i.test(p)));
  const workflows = await texts(tree.filter((p) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p)));
  const godot = await texts(tree.filter((p) => /(^|\/)project\.godot$/.test(p)));

  const net8 = projects.find(([, t]) => /<TargetFrameworks?>[^<]*\bnet8\./i.test(t));
  const sdk8 = globals.find(([, t]) => /"version"\s*:\s*"8\./.test(t));
  const wf8 = workflows.find(([, t]) => /dotnet-version:\s*['"]?8\b/.test(t));
  if (net8) out.set('dotnet-8', `${net8[0]} targets net8`);
  else if (sdk8) out.set('dotnet-8', `${sdk8[0]} pins SDK 8`);
  else if (wf8) out.set('dotnet-8', `${wf8[0]} installs .NET 8`);

  const sdk = projects.find(([, t]) => /Godot\.NET\.Sdk\/4\.7\./.test(t));
  const feat = godot.find(([, t]) => /config\/features\s*=.*"4\.7"/.test(t) && /"C#"/.test(t));
  if (sdk) out.set('godot-4.7.2-mono', `${sdk[0]} uses Godot.NET.Sdk 4.7`);
  else if (feat) out.set('godot-4.7.2-mono', `${feat[0]} is a Godot 4.7 C# project`);

  const gpu = workflows.find(([, t]) => t.split('\n').some((l) => !/^\s*#/.test(l) && /\bgpu\.ps1\b|\bnvidia-smi\b|runs-on:.*\bgpu\b/i.test(l)));
  if (gpu) out.set('gpu', `${gpu[0]} asks for a GPU`);
  return CI_TOOLS.flatMap((t) => (out.has(t.id) ? [{ id: t.id, why: out.get(t.id)! }] : []));
}

/** Read a clone's default branch and say what it needs; null when there is no clone or branch. */
export async function readRepoTools(dir: string): Promise<RepoTool[] | null> {
  const branch = await defaultBranch(dir);
  if (!branch) return null;
  const files = await git(['ls-tree', '-r', '--name-only', branch], dir);
  if (files == null) return null;
  return detectTools(files.split('\n').filter(Boolean), (path) => git(['show', `${branch}:${path}`], dir));
}

/** A person's pick or clearing of a scheme's tools: from now on the repo's read is only shown, never ticked. */
export function markPicked(store: Pick<Store, 'setSetting'>, projectId: number): void {
  store.setSetting(BY_PERSON + projectId, true);
}

/** The last read of a scheme's repo, or null before its first. */
export function lastRead(store: Pick<Store, 'getSetting'>, projectId: number): RepoRead | null {
  return store.getSetting<RepoRead>(READ + projectId) ?? null;
}

/**
 * Keep a read of the repo, and tick it when the scheme has no pick and no person ever made one. A person's pick (even an
 * empty one) and an earlier fill are left alone. Returns the ids it ticked.
 */
export function applyRead(store: Pick<Store, 'getSetting' | 'setSetting' | 'deleteSetting'>, projectId: number, found: readonly RepoTool[], now = Date.now()): ToolId[] {
  const before = lastRead(store, projectId);
  const open = !store.getSetting<boolean>(BY_PERSON + projectId) && !schemeTools(store, projectId).length && !before?.filled.length;
  const fill = open ? found.map((f) => f.id) : [];
  if (fill.length) store.setSetting('ci-tools:' + projectId, fill);
  store.setSetting(READ + projectId, { found: [...found], filled: fill.length ? fill : (before?.filled ?? []), at: now } satisfies RepoRead);
  return fill;
}

/** Looks at each scheme's repo off the server's thread, at most once every 10 minutes, and keeps what it found. */
export class RepoToolsReader {
  private readonly at = new Map<number, number>();
  private readonly store: Pick<Store, 'getSetting' | 'setSetting' | 'deleteSetting'>;
  private readonly read: (dir: string) => Promise<RepoTool[] | null>;
  private readonly every: number;
  constructor(store: Pick<Store, 'getSetting' | 'setSetting' | 'deleteSetting'>, read: (dir: string) => Promise<RepoTool[] | null> = readRepoTools, every = 10 * 60_000) {
    this.store = store;
    this.read = read;
    this.every = every;
  }

  /** Start a look when one is due; the answer is in lastRead() once it is done. */
  look(p: Pick<Project, 'id' | 'repo_dir'>, now = Date.now()): Promise<void> {
    if (!p.repo_dir || now - (this.at.get(p.id) ?? 0) < this.every) return Promise.resolve();
    this.at.set(p.id, now);
    return this.read(p.repo_dir).then(
      (found) => void (found && applyRead(this.store, p.id, found, now)),
      () => void this.at.delete(p.id),
    );
  }
}

/** The CI page's part: what the repo showed, whether it ticked the pick, and what it shows that isn't ticked. */
export function repoView(store: Pick<Store, 'getSetting'>, projectId: number) {
  const r = lastRead(store, projectId);
  const picked = schemeTools(store, projectId);
  return {
    found: r?.found ?? [],
    /** The pick was ticked from the repo and is still what it ticked. */
    filled: !!r?.filled.length && r.filled.every((id) => picked.includes(id)),
    /** In the repo's read, not in the pick. */
    more: (r?.found ?? []).filter((f) => !picked.includes(f.id)),
  };
}
