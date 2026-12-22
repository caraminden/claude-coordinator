// The look book's routes (#2843, src/look-book.ts): a scheme's rounds of art and its style guide, whether an open page
// is one of its rounds, "Make this a rule", and a person's edit of the guide.
import { stat } from 'node:fs/promises';
import { relative } from 'node:path';
import { fileType, resolveFile } from '../artifacts.ts';
import type { Project } from '../db.ts';
import { HttpError, json, readJson, str, type App, type Route } from '../http.ts';
import { addRule, GUIDE, guideVersion, MAX_GUIDE, pictureName, readGuide, readPageArt, rounds, saveGuide, type Piece } from '../look-book.ts';
import { projectSharedDir } from '../workspace.ts';
import { resolveTicketFile } from './files.ts';

/** Where a page lives: the scheme's shared folder, or the minion whose folder it is in; null when neither shows it. */
function homeOf(app: App, project: Project, page: string) {
  if (/[/\\]shared[/\\]project[/\\]/.test(page)) return { ticket: null };
  const id = Number(/[/\\](?:shared|tickets)[/\\](\d+)[/\\]/.exec(page)?.[1]);
  const ticket = id ? app.store.getTicket(id) : undefined;
  return ticket?.project_id === project.id ? { ticket } : null;
}

/** A file as the app opens it: its viewer link and its bytes. */
function links(app: App, project: Project, home: NonNullable<ReturnType<typeof homeOf>>, path: string) {
  const p = encodeURIComponent(home.ticket ? path : relative(projectSharedDir(app.dataDir, project.id), path));
  return home.ticket ? { href: `#/f/${home.ticket.id}/${p}`, src: `api/tickets/${home.ticket.id}/file?path=${p}` } : { href: `#/s/${project.id}/${p}`, src: `api/projects/${project.id}/shared/file?path=${p}` };
}

/** The kinds of file a piece can be. */
const SHOWN = new Set(['image', 'video']);

const guideView = (text: string | null) => ({ text, version: guideVersion(text), path: GUIDE });

/** The piece's picture, only where its page's own minion or the shared folder may show it. */
async function pictureOf(app: App, project: Project, page: string, piece: Piece): Promise<string> {
  const home = homeOf(app, project, page);
  const shared = projectSharedDir(app.dataDir, project.id);
  const found = !home ? null : home.ticket ? await resolveTicketFile(app, home.ticket, piece.img) : await resolveFile(piece.img, shared, [shared]);
  if (!found || !SHOWN.has(found.type.kind)) throw new HttpError(404, 'The picture is no longer there');
  return found.file;
}

export const lookBookRoutes: Route[] = [
  {
    method: 'GET',
    path: '/api/projects/:project/look-book',
    who: ['person', 'taskmaster', 'minion'],
    everyScheme: true,
    async handler({ res, app, project }) {
      const guide = await readGuide(projectSharedDir(app.dataDir, project.id));
      const shown = (await rounds(app.store, project.id)).flatMap((r) => {
        const home = homeOf(app, project, r.page);
        return home ? [{ r, home }] : [];
      });
      const view = await Promise.all(
        shown.map(async ({ r, home }) => ({
          page: r.page,
          href: links(app, project, home, r.page).href,
          title: r.title,
          at: r.at,
          number: home.ticket?.number ?? null,
          pieces: await Promise.all(
            r.pieces.map(async ({ img, ...p }) => ({
              ...p,
              kind: fileType(img)?.kind,
              src: SHOWN.has(fileType(img)?.kind ?? '') && (await stat(img).catch(() => null)) ? links(app, project, home, img).src : null,
              ruled: !!guide?.includes(pictureName(r.page, { ...p, img })),
            })),
          ),
        })),
      );
      json(res, 200, { rounds: view, guide: guideView(guide) });
    },
  },
  {
    // Whether the scheme has a look book, and with a page (?path=, and ?ticket= for a minion's file) whether it is a round of art.
    method: 'GET',
    path: '/api/projects/:project/look-book/has',
    who: ['person'],
    async handler({ res, url, app, project }) {
      const path = url.searchParams.get('path');
      const id = Number(url.searchParams.get('ticket'));
      if (path) {
        const ticket = id ? app.store.getTicket(id) : undefined;
        const shared = projectSharedDir(app.dataDir, project.id);
        const found = id ? ticket?.project_id === project.id && (await resolveTicketFile(app, ticket, path)) : await resolveFile(path, shared, [shared]);
        if (!found || !(await readPageArt(found.file))) return json(res, 200, { has: false });
      }
      json(res, 200, { has: (await rounds(app.store, project.id)).some((r) => homeOf(app, project, r.page)) });
    },
  },
  {
    method: 'POST',
    path: '/api/projects/:project/look-book/rule',
    who: ['person'],
    async handler({ req, res, app, project }) {
      const body = await readJson(req);
      const text = str(body.text, 'text', 1000).trim();
      if (!text) throw new HttpError(400, 'Write the rule first');
      const round = (await rounds(app.store, project.id)).find((r) => r.page === body.page);
      const piece = round?.pieces.find((p) => p.id === body.id);
      if (!round || !piece) throw new HttpError(404, 'That piece is no longer in the look book');
      const img = await pictureOf(app, project, round.page, piece);
      const guide = await addRule(projectSharedDir(app.dataDir, project.id), round, { ...piece, img }, text);
      app.broadcast({ type: 'artifacts', projectId: project.id });
      json(res, 200, { guide: guideView(guide) });
    },
  },
  {
    method: 'POST',
    path: '/api/projects/:project/look-book/guide',
    who: ['person'],
    async handler({ req, res, app, project }) {
      const body = await readJson(req, 4 * MAX_GUIDE);
      if (typeof body.text !== 'string' || typeof body.version !== 'string') throw new HttpError(400, 'text and version are needed');
      const guide = await saveGuide(projectSharedDir(app.dataDir, project.id), body.text, body.version);
      app.broadcast({ type: 'artifacts', projectId: project.id });
      json(res, 200, { guide: guideView(guide) });
    },
  },
];
