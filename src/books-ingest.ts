// The books' two placers that live outside the server (Plot 13 S0): perigee's heavy slots (tools/citadel-heavy, bash
// and flock files) and the cloud picker (src/cloud-helper.ts, client side). Each writes a line per job as it ends, to
// $CITADEL_HEAVY_DIR/history and cloud-history; the server reads what is new every minute and books those lines.
// Only perigee's own heavy jobs are read from history: a line that ran on a machine (on:) is that machine job's row,
// one sent to CI (ci:) is its CI jobs', and perigee's CI fallback runner's are the runner pool's.
import { createHash } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Store } from './db.ts';
import type { BookRow } from './books.ts';
import { schemeOfWho } from './host-load.ts';

const FILES = ['history', 'cloud-history'] as const;
type File = (typeof FILES)[number];
const SEEN = 'books-ingest';
/** Rows to the writer at once, so a first read of a whole history doesn't post one huge message. */
const CHUNK = 2000;

const keyOf = (line: string) => createHash('sha1').update(line).digest('hex').slice(0, 20);
const secs = (v: string | undefined) => (v !== undefined && v !== '' && v !== '-' && Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * One history line as a row, or null for one the books get elsewhere or can't read. history: started (when it asked),
 * who, what, where, wait s, run s, status, pressure, CPU s, what it waited on. cloud-history: when it ended, who, what,
 * cloud, 0, run s, status, and `k:<its books key>` when the server booked it as it asked (Plot 13 S6). A heavy job the
 * server booked (Plot 13 S5, src/heavy-book.ts) ends its history line with `k:<its books key>`, an 11th column, so the
 * line fills in that row rather than booking a second.
 */
export function historyBook(line: string, file: File, projects: ReadonlyMap<string, number>): BookRow | null {
  const [when, who, what, where, wait, run, status, booked, cpu, why, heavy] = line.split('\t');
  // A cloud step the server booked as it asked (Plot 13 S6) has its row already.
  if (file === 'cloud-history' && booked?.startsWith('k:')) return null;
  const at = Date.parse(when ?? '');
  const runS = secs(run);
  if (!who || !Number.isFinite(at) || runS === null) return null;
  const base = { key: heavy && /^k:heavy-[0-9a-z-]{1,40}$/.test(heavy) ? heavy.slice(2) : keyOf(line), asker: who, label: what ?? null, project_id: projects.get(schemeOfWho(who).toLowerCase()) ?? null, outcome: status === '0' ? 'done' : `exit ${status}` };
  if (file === 'cloud-history') return { ...base, kind: 'cloud-step', place: 'cloud', machine_id: null, asked_at: at - runS * 1000, started_at: at - runS * 1000, ended_at: at };
  if (where !== 'here' || who === 'CI fallback') return null;
  const waited = secs(wait) ?? 0;
  const cpuS = secs(cpu);
  const started = at + waited * 1000;
  return {
    ...base,
    kind: 'build',
    place: 'perigee',
    machine_id: null,
    asked_at: at,
    started_at: started,
    ended_at: started + runS * 1000,
    wait_why: !why || why === 'none' || why === 'light' ? null : why,
    cores: cpuS !== null && runS > 0 ? Math.round((cpuS / runS) * 10) / 10 : null,
  };
}

/** How far each file was read: its size then and its first line's key, which a trim (it keeps the newest half) changes. */
type Seen = Partial<Record<File, { at: number; head: string }>>;

/** Read what is new in each file since the last read and book it. */
export class BooksIngest {
  private store: Pick<Store, 'bookJobs' | 'getSetting' | 'setSetting' | 'listProjects'>;
  private dir: string;
  constructor(store: BooksIngest['store'], dir: string) {
    this.store = store;
    this.dir = dir;
  }

  async run() {
    const seen = this.store.getSetting<Seen>(SEEN) ?? {};
    const projects = new Map(this.store.listProjects().map((p) => [p.name.toLowerCase(), p.id]));
    for (const file of FILES) {
      const got = await this.read(file, seen[file]);
      if (!got) continue;
      const rows = got.lines.flatMap((l) => historyBook(l, file, projects) ?? []);
      for (let i = 0; i < rows.length; i += CHUNK) this.store.bookJobs(rows.slice(i, i + CHUNK));
      seen[file] = got.seen;
    }
    this.store.setSetting(SEEN, seen);
  }

  /** The whole lines past where it was read to (all of it when trimmed or new), and where that leaves it; null: nothing new. */
  private async read(file: File, was: Seen[File]): Promise<{ lines: string[]; seen: { at: number; head: string } } | null> {
    const path = join(this.dir, file);
    const size = await stat(path).then(
      (s) => s.size,
      () => null,
    );
    if (size === null) return null;
    const fh = await open(path, 'r');
    try {
      const firstBuf = Buffer.alloc(Math.min(size, 4096));
      await fh.read(firstBuf, 0, firstBuf.length, 0);
      const first = firstBuf.toString('utf8');
      const head = keyOf(first.slice(0, first.indexOf('\n') + 1 || undefined));
      const from = was && was.head === head && was.at <= size ? was.at : 0;
      if (from === size) return null;
      const buf = Buffer.alloc(size - from);
      await fh.read(buf, 0, buf.length, from);
      const text = buf.toString('utf8');
      const end = text.lastIndexOf('\n') + 1;
      // A line still being written waits for the next read.
      return { lines: text.slice(0, end).split('\n').filter(Boolean), seen: { at: from + Buffer.byteLength(text.slice(0, end)), head } };
    } finally {
      await fh.close();
    }
  }
}
