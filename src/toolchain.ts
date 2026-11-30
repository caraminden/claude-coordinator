// What a scheme's repo needs of a machine before a minion turn may run there (#2456). A repo that pins its tools with mise
// (Peek Auras' Rust) runs its checks, pre-push hook and builds through `mise`, so a turn placed where mise is missing
// fails at its first check ("mise: command not found"). The worker says what its turn container has
// (public/machine-worker.mjs miseHere); MachinePools.refuses asks `lacks`. mise installs the versions the file pins
// itself, on the first `mise exec` or `mise install`, so mise being there is what a machine needs.
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

/** The files mise reads its config from at a project's root (mise's docs, "Configuration"); a repo pinning tools has one. */
export const MISE_FILES = ['mise.toml', '.mise.toml', 'mise/config.toml', '.mise/config.toml', '.config/mise.toml', '.config/mise/config.toml'];
/** A repo's needs are read again this often, so a mise.toml added later is seen without a restart. */
export const NEEDS_MS = 10 * 60_000;

export interface RepoNeeds {
  mise: boolean;
}
/** What a worker said its turn container has; null or left out: it didn't say (an agent from before #2456). */
export interface ToolsThere {
  mise?: boolean | null;
}

/** Why a turn of a repo needing `need` can't run where the worker said `has`, or null. `never`: not until that machine changes. */
export function lacks(need: RepoNeeds | null, has: ToolsThere | null): { why: string; never?: true } | null {
  if (!need) return { why: "Citadel is still reading which tools this scheme's repo needs" };
  if (!need.mise || has?.mise === true) return null;
  if (has?.mise === false) return { why: "it has no mise, which this scheme's mise.toml needs: mise goes in its worker image", never: true };
  return { why: "its worker hasn't said whether it has mise, which this scheme's mise.toml needs" };
}

/** What the repo checked out at `dir` needs, from its files. Rejects when a file can't be looked at (not a plain "not there"). */
export async function repoNeeds(dir: string, look: (path: string) => Promise<unknown> = stat): Promise<RepoNeeds> {
  const missing = (err: unknown) => ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException)?.code ?? '');
  const found = await Promise.all(
    MISE_FILES.map((f) =>
      look(join(dir, f)).then(
        () => true,
        (err: unknown) => {
          if (missing(err)) return false;
          throw err;
        },
      ),
    ),
  );
  return { mise: found.includes(true) };
}

/** Each scheme's needs, read off the server's thread (the server's sync-calls rule) and again once NEEDS_MS old, the last read holding meanwhile; null until the first read is in. */
export class RepoNeedsCache {
  private seen = new Map<number, { needs: RepoNeeds; at: number }>();
  private looking = new Set<number>();
  private dirOf: (projectId: number) => string | null;
  private changed: () => void;
  private now: () => number;
  private read: (dir: string) => Promise<RepoNeeds>;

  /** `changed`: a scheme's first read is in, so a turn waiting on it may be placed now. */
  constructor(dirOf: (projectId: number) => string | null, o: { changed?: () => void; now?: () => number; read?: (dir: string) => Promise<RepoNeeds> } = {}) {
    this.dirOf = dirOf;
    this.changed = o.changed ?? (() => {});
    this.now = o.now ?? Date.now;
    this.read = o.read ?? repoNeeds;
  }

  get(projectId: number): RepoNeeds | null {
    const dir = this.dirOf(projectId);
    // A scheme with no checkout here has no files to need anything from.
    if (!dir) return { mise: false };
    const seen = this.seen.get(projectId);
    if ((!seen || this.now() - seen.at >= NEEDS_MS) && !this.looking.has(projectId)) {
      this.looking.add(projectId);
      void this.read(dir)
        // Unreadable: the last read holds, or the stricter rule, so nothing runs where it would fail.
        .catch(() => seen?.needs ?? { mise: true })
        .then((needs) => {
          this.seen.set(projectId, { needs, at: this.now() });
          this.looking.delete(projectId);
          if (!seen) this.changed();
        });
    }
    return seen?.needs ?? null;
  }
}
