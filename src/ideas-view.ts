// The Ideas ledger's read, for its page and the agents' tool (#3110): brings it up to date here, then has a worker build the
// rows (src/idea-rows.ts), whole for the tool and a piece at a time for the page.
import type { Project } from './db.ts';
import { landedWithin, type App } from './http.ts';
import { readOff } from './off-thread-reads.ts';
import { projectSharedDir } from './workspace.ts';

const IDEAS_FRESH_MS = 5 * 60_000;
const ideasSynced = new Map<number, number>();
/** A scheme's first read, while it runs: every request until it ends waits for it (the page sends two at once). */
const firstRead = new Map<number, Promise<void>>();

/** The ledger for the page and the ideas tool, as JSON: rows (filtered), counts by status, and the Later rows waiting over two weeks. */
export async function ideasView(app: App, project: Project, status: string | null, q: string, page = new URLSearchParams()): Promise<string> {
  const shared = projectSharedDir(app.dataDir, project.id);
  const stuck = !(await landedWithin(1000)); // a save is: the ledger as last read, since the scan saves on the server's thread (#3080)
  const first = !ideasSynced.has(project.id); // after that wait: two requests at once are not both the first
  if (!stuck && (first || Date.now() - ideasSynced.get(project.id)! > IDEAS_FRESH_MS)) {
    ideasSynced.set(project.id, Date.now());
    // The first look in a server's life reads everything first, so the page opens full; later ones refresh behind it.
    // Paced either way: the read yields to other requests between its steps (#1414).
    if (first)
      firstRead.set(
        project.id,
        app.store.ideas.now(project.id, shared).finally(() => firstRead.delete(project.id)),
      );
    else app.store.ideas.soon(project.id, shared, 0);
  } else if (!stuck && !firstRead.has(project.id)) await app.store.ideas.restatus(project.id);
  if (!stuck) await firstRead.get(project.id);
  // What the look above, or whoever asks, just changed is saved before the worker reads.
  if (!stuck) await landedWithin(1000);
  return readOff(app.store.db, 'ideaRows', { projectId: project.id, shared, status, q, page: String(page) });
}
