// The one way a list route sends a page of its rows (#3110): `?limit=` (at most PAGE_MAX), with `?after=` or `?before=` a row
// the page already has, or `?at=` for the page that holds one row. By row, not by position: rows that came, left or moved
// between two pieces would make a position skip some and repeat others. The browser draws it with public/growlist.js.
// test/list-bounds.test.ts asks every route and opens every page with 400 of everything, and fails on one that isn't paged.

/** Rows a page can ask for at once. */
export const PAGE_MAX = 200;

export interface ListPage<T> {
  rows: T[];
  /** Where the page starts among all the rows. */
  offset: number;
  /** All the rows there are, this page's included. */
  total: number;
}

/**
 * The page of `rows` that `q` asks for, or null when it names no `limit` (an agent's tool reads the list whole). `every`: the
 * same list before a search or filter took rows out, so the row to go on from is still found once it was changed out of them.
 */
export function listPage<T>(q: URLSearchParams, rows: T[], id: (row: T) => string | number, every: T[] = rows): ListPage<T> | null {
  if (!q.has('limit')) return null;
  const n = Math.trunc(Number(q.get('limit')) || PAGE_MAX);
  const limit = Math.min(Math.max(1, n), PAGE_MAX);
  const find = (key: string | null, list: T[]) => (key ? list.findIndex((r) => String(id(r)) === key) : -1);
  /** How many of `rows` come before the row `key`; -1 when the list no longer has it at all. */
  const until = (key: string) => {
    const i = find(key, rows);
    if (i >= 0) return i;
    const j = find(key, every);
    if (j < 0) return -1;
    const ahead = new Set(every.slice(0, j).map(id));
    return rows.filter((r) => ahead.has(id(r))).length;
  };
  let start = 0;
  let end = 0;
  const [after, before, at] = [q.get('after'), q.get('before'), q.get('at')];
  if (after) {
    start = Math.max(0, until(after));
    if (find(after, rows) >= 0) start++;
  } else if (before) {
    end = Math.max(0, until(before));
    start = Math.max(0, end - limit);
    return { rows: rows.slice(start, end), offset: start, total: rows.length };
  } else if (at) {
    const i = find(at, rows);
    if (i >= 0) start = i - (i % limit);
  }
  return { rows: rows.slice(start, start + limit), offset: start, total: rows.length };
}
