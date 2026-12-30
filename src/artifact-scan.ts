// Artifact scanning: which of a minion's files its replies linked, kept in the store and told to open
// pages. Moved out of server.ts (docs/adr/0002-background-jobs-out-of-server.md); importing it starts nothing.
import { access, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { fileType, findByName, gitAdded, isArtifact, linkedPaths, listable, MAX_FILES, sharedListable, type FoundArtifact } from './artifacts.ts';
import { filesPage, type FilesPage, type WalkedFile } from './files-page.ts';
import { onFileThread } from './file-thread.ts';
import { orLast } from './last-known.ts';
import type { Store, Ticket } from './db.ts';
import type { SharedFile } from './http.ts';
import { projectDir, projectSharedDir } from './workspace.ts';

// Rescan a ticket's folder shortly after it may have written files, at most once per delay.
export const SCAN_DELAY_MS = 2000;
// After a tool result, look again at most this often (#1542): each look starts several `git` processes on the server's
// one thread, and tool results come many times a minute per running turn. A reply that links a file, or the turn's end,
// looks within SCAN_DELAY_MS.
export const TOOL_GAP_MS = 45_000;

/**
 * The artifacts a ticket has made in its working directory so far (or, in a plain folder, the files `keep` takes, up to
 * `max`). Read on the file thread (src/file-thread.ts), hidden and dependency directories skipped.
 */
export async function findArtifacts(cwd: string, isGit: boolean, keep: typeof listable | typeof sharedListable = listable, max = MAX_FILES): Promise<FoundArtifact[]> {
  if (!cwd) return [];
  if (isGit) return onFileThread('stats', cwd, (await gitAdded(cwd)).filter(keep).slice(0, max));
  return onFileThread('walk', cwd, keep === sharedListable ? 'sharedListable' : 'listable', max);
}

/** One pending run per ticket: `soon` runs within `delayMs`, otherwise no sooner than `gapMs` after the last run. */
export class ScanTimers {
  private timers = new Map<number, { at: number; timer: NodeJS.Timeout }>();
  private last = new Map<number, number>();
  private run: (ticketId: number) => void;
  private delayMs: number;
  private gapMs: number;

  constructor(run: (ticketId: number) => void, delayMs: number, gapMs: number) {
    this.run = run;
    this.delayMs = delayMs;
    this.gapMs = gapMs;
  }

  schedule(ticketId: number, soon = false) {
    const now = Date.now();
    const at = Math.max(now + this.delayMs, soon ? 0 : (this.last.get(ticketId) ?? -Infinity) + this.gapMs);
    const pending = this.timers.get(ticketId);
    if (pending && pending.at <= at) return;
    if (pending) clearTimeout(pending.timer);
    this.timers.set(ticketId, {
      at,
      timer: setTimeout(() => {
        this.timers.delete(ticketId);
        this.last.set(ticketId, Date.now());
        this.run(ticketId);
      }, at - now),
    });
  }
}
// The file a broken link's name finds (findByName), kept a while: a scan runs every few seconds, and
// broken links stay in the replies for good.
const NAME_FIX_MS = 10 * 60_000;
/** Claude events read per step of a reply scan, with the loop let go between steps (#609). */
const REPLY_PAGE = 200;

/** A shared folder's files, and when the walk that found them began. */
type Walk = { files: FoundArtifact[]; at: number };

export class ArtifactScanner {
  private timers: ScanTimers;
  private scanning = new Map<number, Promise<void>>();
  // What each project's shared folder held at the last scan, so a change can tell open pages to refresh.
  private sharedSeen = new Map<number, FoundArtifact[]>();
  // Each project's last walk of its shared folder, for a page asking on a busy box.
  private sharedLast = new Map<number, Walk>();
  private nameFixes = new Map<string, { match: string | null; at: number }>();
  // The paths each ticket's replies linked, up to the last event read: a scan reads only what came since (#609). A reply's
  // text never changes once stored (strikes and replaced only add fields; the one rewrite, events_slimmed, runs at boot).
  private links = new Map<number, { cwd: string; upTo: number; linked: Set<string> }>();

  private store: Store;
  private dataDir: string;
  private broadcast: (msg: object) => void;

  constructor(store: Store, dataDir: string, broadcast: (msg: object) => void, delayMs = SCAN_DELAY_MS, gapMs = TOOL_GAP_MS) {
    this.store = store;
    this.dataDir = dataDir;
    this.broadcast = broadcast;
    this.timers = new ScanTimers((id) => this.scan(id).catch((err) => console.error(`Artifact scan of ticket ${id} failed:`, err)), delayMs, gapMs);
  }

  /** Where a ticket keeps files it fetched or made to show people, outside its repo. */
  sharedDir = (ticket: Ticket): string => join(projectDir(this.dataDir, ticket.project_id), 'shared', String(ticket.id));

  /** Scan a ticket's files again: `soon` after a reply that links one or a turn's end, else throttled (ScanTimers). */
  schedule(ticketId: number, soon = false) {
    this.timers.schedule(ticketId, soon);
  }

  /**
   * The project's shared folder walked now, however many files it holds (#3129). `quick`, for a page: a slow walk gets the
   * last one's files (src/last-known.ts), and open pages are told once it ends if files came or went.
   */
  private async walkShared(projectId: number, quick: boolean): Promise<Walk> {
    const last = quick ? this.sharedLast.get(projectId) : undefined;
    let served: Walk | undefined;
    const paths = (walk: Walk) =>
      walk.files
        .map((f) => f.path)
        .sort()
        .join('\n');
    const at = Date.now();
    const walk = findArtifacts(projectSharedDir(this.dataDir, projectId), false, sharedListable, Infinity).then((files) => {
      const found = { files, at };
      this.sharedLast.set(projectId, found);
      // Files come or gone only: one being written all the time would have every page ask again after each walk.
      if (served && paths(served) !== paths(found)) this.broadcast({ type: 'artifacts', projectId });
      return found;
    });
    const shown = await orLast(walk, last);
    if (shown === last) served = last; // a walk that ended first is its own
    return shown;
  }

  /**
   * The documents, pages, pictures, clips and sound in a project's shared folder, newest first, paths relative to it, with
   * their pins. A pinned file that is gone stays listed as missing, like a pinned artifact.
   */
  sharedFiles = async (projectId: number): Promise<SharedFile[]> => this.asShared(await this.withPins(projectId, (await this.walkShared(projectId, false)).files), this.pinsOf(projectId));

  /**
   * The page of them the Files view asks for (src/files-page.ts). Cut from the last walk, so typing in its search walks
   * nothing; `fresh` in `q`, as the view opens or hears of a change, walks again.
   */
  sharedPage = async (projectId: number, q: URLSearchParams): Promise<FilesPage<SharedFile> & { walked: number }> => {
    const walk = (!q.has('fresh') && this.sharedLast.get(projectId)) || (await this.walkShared(projectId, true));
    const page = filesPage(q, await this.withPins(projectId, walk.files));
    const pins = this.pinsOf(projectId);
    const rows = (files: WalkedFile[]) => this.asShared(files, pins);
    return {
      ...page,
      files: rows(page.files),
      sections: page.sections.map((s) => ({ ...s, files: rows(s.files) })),
      open: page.open && rows([page.open])[0],
      walked: walk.at, // a file newer than this may not be in it yet
    };
  };

  /** The pinned files alone, each looked up by its path: all a scheme's sidebar draws, so opening one walks no folder (#2892). */
  pinnedFiles = async (projectId: number): Promise<SharedFile[]> => this.asShared(await this.withPins(projectId, []), this.pinsOf(projectId));

  /** `walked` and the pinned files it doesn't have, newest first. */
  private async withPins(projectId: number, walked: FoundArtifact[]): Promise<WalkedFile[]> {
    const files: WalkedFile[] = [...walked];
    const pins = this.store.sharedPins(projectId);
    const seen = new Set(pins.length ? files.map((f) => f.path) : []);
    const rest = pins.filter((p) => !seen.has(p.path));
    // Not walked, or gone. A symlink on the way out of the folder counts as gone, as the walk skips it.
    const there = rest.length
      ? new Map(
          (
            await onFileThread(
              'inside',
              projectSharedDir(this.dataDir, projectId),
              rest.map((p) => p.path),
            )
          ).map((f) => [f.path, f]),
        )
      : null;
    for (const p of rest) files.push(there?.get(p.path) ?? { path: p.path, size: 0, mtime: p.pinned_at, missing: 1 });
    return files.sort((a, b) => b.mtime - a.mtime);
  }

  private pinsOf = (projectId: number) => new Map(this.store.sharedPins(projectId).map((p) => [p.path, p]));

  /** Files of the shared folder as the pages take them. */
  private asShared(files: WalkedFile[], pins: ReturnType<ArtifactScanner['pinsOf']>): SharedFile[] {
    return files.map((f) => ({
      ...f,
      name: basename(f.path),
      kind: fileType(f.path)?.kind ?? 'text',
      display_path: `scheme shared/${f.path}`,
      pinned_at: pins.get(f.path)?.pinned_at ?? null,
      pinned_by: pins.get(f.path)?.pinned_by ?? null,
      missing: f.missing ?? 0,
    }));
  }

  private async scanShared(projectId: number) {
    const found = (await this.walkShared(projectId, false)).files;
    const seen = this.sharedSeen.get(projectId);
    this.sharedSeen.set(projectId, found);
    // The first look after a start only records what is there. Compared in place: text of 15,000 files is megabytes a scan.
    if (!seen || (seen.length === found.length && seen.every((f, i) => f.path === found[i].path && f.size === found[i].size && f.mtime === found[i].mtime))) return;
    this.broadcast({ type: 'artifacts', projectId });
  }

  /** The paths a ticket's replies linked so far, reading only the events since the last call, a page at a time. */
  private async linkedSoFar(ticketId: number, cwd: string): Promise<Set<string>> {
    let seen = this.links.get(ticketId);
    if (seen?.cwd !== cwd) this.links.set(ticketId, (seen = { cwd, upTo: 0, linked: new Set() }));
    for (let more = true; more; ) {
      const page = this.store.replyTexts(ticketId, seen.upTo, REPLY_PAGE);
      for (const p of linkedPaths(page.texts, cwd)) seen.linked.add(p);
      seen.upTo = page.upTo;
      more = page.more;
      if (more) await new Promise((r) => setImmediate(r));
    }
    return seen.linked;
  }

  async scan(ticketId: number) {
    // One scan per ticket at a time; a request during a scan waits for it, then rescans.
    while (this.scanning.has(ticketId)) await this.scanning.get(ticketId);
    const job = (async () => {
      const ticket = this.store.getTicket(ticketId);
      // A dismissed minion whose worktree the sweep removed (#660) keeps its rows until a reopen brings the folder back.
      if (
        !ticket?.cwd ||
        !(await access(ticket.cwd).then(
          () => true,
          () => false,
        ))
      )
        return;
      const shared = this.sharedDir(ticket);
      const found = [
        ...(await findArtifacts(ticket.cwd, !!ticket.branch)),
        // Files in the shared folder are stored by absolute path, since they sit outside the working directory.
        ...(await findArtifacts(shared, false)).map((f) => ({ ...f, path: join(shared, f.path) })),
      ];
      // Only files a reply linked are meant for people; the rest are the ticket's own working files.
      // A pinned file stays listed either way.
      const linked = new Set(await this.linkedSoFar(ticketId, ticket.cwd));
      // A link with the wrong folders counts for the one file of its name, as the chat opens it (#281).
      for (const abs of [...linked]) {
        if (!isArtifact(abs) || (await realpath(abs).catch(() => null))) continue;
        const key = `${ticketId}\0${abs}`;
        let fix = this.nameFixes.get(key);
        if (!fix || Date.now() - fix.at > NAME_FIX_MS) {
          this.nameFixes.set(key, (fix = { match: await findByName(abs, [ticket.cwd, shared, projectSharedDir(this.dataDir, ticket.project_id)]), at: Date.now() }));
        }
        if (fix.match) linked.add(fix.match);
      }
      const pinned = new Set(this.store.pinnedArtifactPaths(ticketId));
      const shown = found.filter((f) => linked.has(isAbsolute(f.path) ? f.path : join(ticket.cwd, f.path)) || pinned.has(f.path));
      if (await this.store.syncArtifacts(ticket, shown)) this.broadcast({ type: 'artifacts', projectId: ticket.project_id });
      await this.scanShared(ticket.project_id);
    })();
    this.scanning.set(ticketId, job);
    try {
      await job;
    } finally {
      this.scanning.delete(ticketId);
    }
  }
}
