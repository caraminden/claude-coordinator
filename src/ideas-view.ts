// The Ideas ledger as its page and the agents' tool read it (moved out of src/routes/projects.ts, #3110): the rows with their
// links, the counts by status and the Later rows waiting over two weeks, whole for the tool and a piece at a time for the page.
import { stat } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import type { Project } from './db.ts';
import { landedWithin, type App } from './http.ts';
import { LATER_STALE_MS, STATUSES as IDEA_STATUSES, type Idea } from './ideas.ts';
import { listPage } from './list-page.ts';
import { projectSharedDir } from './workspace.ts';

/** One ledger row as the page shows it: links to its page, handoff and minion, made here so they always open. */
export async function ideaRow(app: App, project: Project, r: Idea) {
  const shared = projectSharedDir(app.dataDir, project.id);
  const inShared = (abs: string) => (abs.startsWith(shared + sep) ? relative(shared, abs).split(sep).join('/') : null);
  const pageRel = r.page ? inShared(r.page) : null;
  const pageArt = r.page && !pageRel ? app.store.latestArtifact(project.id, [r.page]) : undefined;
  const t = r.ticket_id ? app.store.getTicket(r.ticket_id) : undefined;
  const there = r.handoff && (await stat(join(shared, r.handoff)).catch(() => null));
  return {
    ...r,
    page_label: r.page ? (pageRel ?? basename(r.page)) : null,
    page_href: pageRel ? `#/s/${project.id}/${encodeURIComponent(pageRel)}` : pageArt ? `#/a/${pageArt.id}` : null,
    handoff_href: there ? `#/s/${project.id}/${encodeURIComponent(r.handoff!)}` : null,
    minion: t ? { number: t.number, title: t.title, status: t.status } : r.number ? { number: r.number, title: null, status: null } : null,
  };
}

const IDEAS_FRESH_MS = 5 * 60_000;
const ideasSynced = new Map<number, number>();
/** A scheme's first read, while it runs: every request until it ends waits for it (the page sends two at once). */
const firstRead = new Map<number, Promise<void>>();

/** The ledger for the page and the ideas tool: rows (filtered), counts by status, and the Later rows waiting over two weeks. */
export async function ideasView(app: App, project: Project, status: string | null, q: string, page = new URLSearchParams()) {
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
  const all = app.store.ideas.list(project.id);
  const counts = Object.fromEntries(IDEA_STATUSES.map((s) => [s, all.filter((r) => r.status === s).length]));
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hit = (r: Idea) => !words.length || words.every((w) => [r.title, r.card, r.words, r.handoff, r.decided_by, r.pick_label, r.number ? `#${r.number}` : '', r.source_number ? `#${r.source_number}` : ''].some((f) => f?.toLowerCase().includes(w)));
  const cutoff = Date.now() - LATER_STALE_MS;
  const stale = all.filter((r) => r.status === 'later' && (r.decided_at ?? r.created_at) < cutoff);
  const rows = (page.get('waiting') === '1' ? stale : all).filter((r) => (!status || r.status === status) && hit(r));
  const part = listPage(page, rows, (r) => r.id, all);
  if (part) return { ideas: await Promise.all(part.rows.map((r) => ideaRow(app, project, r))), counts, total: all.length, offset: part.offset, matched: part.total };
  const waiting = stale.map((r) => r.id);
  return { ideas: await Promise.all(rows.map((r) => ideaRow(app, project, r))), counts, total: all.length, waiting };
}
