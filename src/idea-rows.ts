// The Ideas ledger's rows as its page and the agents' tool read them (#3081): built on a worker (`ideaRows` in
// src/off-thread-reads.ts), since the whole of a big ledger held everyone else's requests for seconds.
import { existsSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { artifactQueries } from './db/artifacts.ts';
import type { Store } from './db.ts';
import { Ideas, LATER_STALE_MS, STATUSES as IDEA_STATUSES, type Idea } from './ideas.ts';
import { listPage } from './list-page.ts';

/** One ledger row as the page shows it: links to its page, handoff and minion, made here so they always open. `there`: its handoff file exists. */
export function ideaRow(db: DatabaseSync, shared: string, r: Idea, there: boolean) {
  const inShared = (abs: string) => (abs.startsWith(shared + sep) ? relative(shared, abs).split(sep).join('/') : null);
  const pageRel = r.page ? inShared(r.page) : null;
  const pageArt = r.page && !pageRel ? artifactQueries.latestArtifact.call({ db } as Store, r.project_id, [r.page]) : undefined;
  const t = r.ticket_id ? (db.prepare('SELECT number, title, status FROM tickets WHERE id = ?').get(r.ticket_id) as { number: number; title: string; status: string } | undefined) : undefined;
  return {
    ...r,
    page_label: r.page ? (pageRel ?? basename(r.page)) : null,
    page_href: pageRel ? `#/s/${r.project_id}/${encodeURIComponent(pageRel)}` : pageArt ? `#/a/${pageArt.id}` : null,
    handoff_href: there ? `#/s/${r.project_id}/${encodeURIComponent(r.handoff!)}` : null,
    minion: t ? { ...t } : r.number ? { number: r.number, title: null, status: null } : null,
  };
}

export interface IdeasAsk {
  projectId: number;
  /** The scheme's shared folder, where pages and handoffs are. */
  shared: string;
  status: string | null;
  q: string;
  /** The page's own query, as text: `limit`, `after`, `waiting` and the like (src/list-page.ts). */
  page: string;
}

/** The ledger as JSON: rows (filtered), counts by status, and the Later rows waiting over two weeks. Never on the server's thread. */
export function ideaRows(db: DatabaseSync, { projectId, shared, status, q, page: query }: IdeasAsk): string {
  const page = new URLSearchParams(query);
  const row = (r: Idea) => ideaRow(db, shared, r, !!r.handoff && existsSync(join(shared, r.handoff)));
  const all = new Ideas(db).list(projectId);
  const counts = Object.fromEntries(IDEA_STATUSES.map((s) => [s, all.filter((r) => r.status === s).length]));
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hit = (r: Idea) => !words.length || words.every((w) => [r.title, r.card, r.words, r.handoff, r.decided_by, r.pick_label, r.number ? `#${r.number}` : '', r.source_number ? `#${r.source_number}` : ''].some((f) => f?.toLowerCase().includes(w)));
  const cutoff = Date.now() - LATER_STALE_MS;
  const stale = all.filter((r) => r.status === 'later' && (r.decided_at ?? r.created_at) < cutoff);
  const rows = (page.get('waiting') === '1' ? stale : all).filter((r) => (!status || r.status === status) && hit(r));
  const part = listPage(page, rows, (r) => r.id, all);
  if (part) return JSON.stringify({ ideas: part.rows.map(row), counts, total: all.length, offset: part.offset, matched: part.total });
  const waiting = stale.map((r) => r.id);
  return JSON.stringify({ ideas: rows.map(row), counts, total: all.length, waiting });
}
