// A page of the Files view (#3129): the search, the folder and the counts are worked out here over every file of the shared
// folder, and only the rows about to be drawn are sent. public/files.js asks, and puts the minions' own files among them.
import { fileType, type FoundArtifact } from './artifacts.ts';
import { listPage } from './list-page.ts';

/** Files each folder shows on All: the most `each` can ask for. */
const MAX_EACH = 20;
/** The most folders All is sent at once: a folder a minion or two adds up to hundreds. */
const MAX_SECTIONS = 40;

export type WalkedFile = FoundArtifact & { missing?: number };
/** What a page holds, with its rows as `F`. */
export interface FilesPage<F> {
  files: F[];
  offset: number;
  /** All the files that match, this page's included. */
  total: number;
  /** Every folder of the shared folder with its count, whatever was asked; '' is the top level. */
  folders: Record<string, number>;
  /** The files in the folder or search asked for, by kind, before `kinds` narrowed them. */
  kinds: Record<string, number>;
  /** With `each`: the newest few files that match in each of a page of folders, with how many there are. */
  sections: { folder: string; files: F[]; total: number }[];
  /** All the folders with a file that matches. */
  sectioned: number;
  /** The file at `open` as it is now, or null when it is gone. */
  open: F | null;
}

export const folderOf = (path: string) => (path.includes('/') ? path.slice(0, path.indexOf('/')) : '');
const words = (s: string | null) => (s ?? '').split(',').filter(Boolean);

/**
 * The page `q` asks for of `all` (newest first): `folder` alone, or all but those in `skip`; `q`'s words, each somewhere in the
 * path; `kinds`; `each`, that many of a page of folders: those in `first`, then by name, the top level last, on from `past`;
 * `open`, one file besides; `limit` and `after` as in src/list-page.ts.
 */
export function filesPage(q: URLSearchParams, all: WalkedFile[]): FilesPage<WalkedFile> {
  const skip = new Set(words(q.get('skip')));
  const wanted = new Set(words(q.get('kinds')));
  const folder = q.get('folder');
  const terms = (q.get('q') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const each = Math.min(Math.max(0, Math.trunc(Number(q.get('each')) || 0)), MAX_EACH);
  // Maps, so a folder named like one of Object's own keys counts as any other.
  const folders = new Map<string, number>();
  const kinds = new Map<string, number>();
  const sections = new Map<string, { folder: string; files: WalkedFile[]; total: number }>();
  const rows: WalkedFile[] = [];
  for (const f of all) {
    const at = folderOf(f.path);
    folders.set(at, (folders.get(at) ?? 0) + 1);
    if (folder === null ? skip.has(at) : at !== folder) continue;
    if (terms.length) {
      const text = (at ? f.path : `${f.path} top level`).toLowerCase();
      if (!terms.every((t) => text.includes(t))) continue;
    }
    const kind = fileType(f.path)?.kind ?? 'text';
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    if (wanted.size && !wanted.has(kind)) continue;
    rows.push(f);
    if (!each) continue;
    const s = sections.get(at) ?? { folder: at, files: [], total: 0 };
    sections.set(at, s);
    if (++s.total <= each) s.files.push(f);
  }
  const asked = new URLSearchParams(q);
  if (!asked.has('limit')) asked.set('limit', '0'); // never the whole list: no limit is the longest page
  const page = listPage(asked, rows, (f) => f.path, all)!;
  const first = words(q.get('first')).filter((k) => sections.has(k));
  const named = [...sections.keys()].filter((k) => k && !first.includes(k)).sort();
  const order = [...first, ...named, ...(sections.has('') ? [''] : [])];
  const past = q.get('past');
  const from = past === null ? 0 : order.indexOf(past) + 1;
  const open = q.get('open');
  return {
    files: page.rows,
    offset: page.offset,
    total: page.total,
    folders: Object.fromEntries(folders),
    kinds: Object.fromEntries(kinds),
    sections: order.slice(from, from + MAX_SECTIONS).map((k) => sections.get(k)!),
    sectioned: order.length,
    open: (open && all.find((f) => f.path === open)) || null,
  };
}
