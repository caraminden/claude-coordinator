// The memory curator (#1111, E1 from #1092; Josh picked it 2026-11-19): a weekly run proposes a tidier memory store,
// note by note. A small tidy applies by itself (#2891; Cara, 2026-12-22: "small changes are able to go ahead
// automatically", then "Only above 3"): over 3 deletes or 3 big cuts in one tidy, all its deletes and big cuts wait for a
// member and the rest still applies (splitTidy; docs/adr/0061). Each part is its own row, so Put back undoes either alone.
// Josh's grilling answers, 2026-11-19, hold for what waits: "Any scheme member" approves; the old notes are kept
// "30 days" with a put-back button; "Delete, each ticked" (on the page, deletes start unticked; the card's Approve all covers them since #1803); the "Run stays open with a card" until it's decided.
// A proposal is a list of changes, each to one note: its text, its MEMORY.md line, or both. Each change remembers the
// note as it was proposed against, so an approve skips a note someone changed since instead of overwriting it unseen.
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_NAME } from './auth.ts';
import { HttpError } from './http.ts';
import { deleteNote, frontmatter, memoryFolders, noteFile, plain, readFolder, taskmasterOf, withoutLink, writeAtomic, type FolderView, type MemoryFolder, type MemoryLogin } from './memory-files.ts';
import { thrown } from './thrown.ts';

/** How long an applied proposal's old notes are kept for Put back (Josh, 2026-11-19: "30 days"). */
export const KEEP_MS = 30 * 86_400_000;
/** Claude Code loads only MEMORY.md's first 200 lines / 25 KB (as src/memory-files.ts's indexNote). */
const INDEX_LINES = 200;
const INDEX_BYTES = 25 * 1024;
export const INDEX_FULL = 'MEMORY.md would pass the 200 lines or 25 KB that load';

/** Who a part that applied by itself is recorded as decided by (#2891): no person approved it. */
export const BY_ITSELF = 'Citadel';
/** Up to this many deletes, and this many big cuts, in one tidy go ahead by themselves (Cara, 2026-12-22: "Only above 3"). */
const LARGE_LIMIT = 3;

export const ACTIONS = ['edit', 'add', 'delete', 'index', 'flag', 'move'] as const;
export type Action = (typeof ACTIONS)[number];

/**
 * A tidy covers both of a login's folders (#2652): a note in the Taskmaster's is named `taskmaster/<file>`, one in the
 * minions' just `<file>`. A `move` takes a note (and its index line) to the other folder.
 */
// TASKMASTER_SUB's folder, spelled out: memory-files.ts and this file import each other (through sessions.ts), so its constant isn't set yet here.
const SUB = 'taskmaster';
const TM = `${SUB}/`;
/** Where a change's note lives: its folder under the tidy's (minions') folder, and its own file name there. */
export const place = (dir: string, file: string): { d: string; f: string } => (file.startsWith(TM) ? { d: join(dir, SUB), f: file.slice(TM.length) } : { d: dir, f: file });
/** The same note's name in the other folder: where a move takes it. */
export const movedTo = (file: string): string => (file.startsWith(TM) ? file.slice(TM.length) : `${TM}${file}`);
/** A change's note name, `taskmaster/` allowed: null when it isn't one (path tricks, an index). */
const changeFile = (raw: unknown): string | null => (typeof raw === 'string' && raw.startsWith(TM) ? noteFile(raw.slice(TM.length)) && raw : noteFile(raw));
/** The files a change writes: a move writes its note's new place too. */
const touched = (c: Pick<Change, 'action' | 'file'>): string[] => (c.action === 'move' ? [c.file, movedTo(c.file)] : [c.file]);

/** One change as a run proposes it. */
export interface ProposedChange {
  action: Action;
  file: string;
  text?: string;
  line?: string;
  reason: string;
}

/** One change as stored: the proposal, the note as it was then (for the diff and the changed-since check), and what became of it. */
export interface Change {
  id: number;
  action: Action;
  file: string;
  /** The new text (edit, add). */
  text: string | null;
  /** The new MEMORY.md line (add, index, and optionally edit or move: a move's line goes in the other folder's index). */
  line: string | null;
  reason: string;
  /** The note's text and index line when proposed (null for an add, or a note with no line). */
  was: string | null;
  wasLine: string | null;
  /** Set once the proposal is decided: applied, turned down, changed since, noted (a flag), or failed: why. */
  outcome?: string;
}

/** A note's state saved before an approved change, for Put back: null text means it didn't exist. */
export interface Saved {
  file: string;
  text: string | null;
  line: string | null;
}

export interface Proposal {
  id: number;
  project_id: number;
  /** The run that proposed it, whose card waits on it. */
  ticket_id: number | null;
  folder: string;
  status: 'open' | 'applied' | 'dismissed' | 'superseded';
  changes: Change[];
  created_at: number;
  decided_by: string | null;
  decided_at: number | null;
  /** The old notes, until KEEP_MS after the decision; null once dropped or put back. */
  backup: Saved[] | null;
  restored_by: string | null;
  restored_at: number | null;
}

/** A big cut: an edit whose new text is under half the length of the old. */
export const isBigCut = (c: Pick<Change, 'action' | 'text' | 'was'>): boolean => c.action === 'edit' && c.text !== null && c.text.length < (c.was ?? '').length / 2;

/**
 * What of a tidy applies by itself and what waits for a member (#2891). `earlier` is what this run's earlier proposals
 * already applied by themselves: it counts too, so a tidy sent in pieces has the same limit as one sent whole.
 */
export function splitTidy(changes: Change[], earlier: Change[] = []): { auto: Change[]; waiting: Change[] } {
  const all = [...earlier, ...changes];
  const over = all.filter((c) => c.action === 'delete').length > LARGE_LIMIT || all.filter(isBigCut).length > LARGE_LIMIT;
  const waits = (c: Change) => over && (c.action === 'delete' || isBigCut(c));
  return { auto: changes.filter((c) => !waits(c)), waiting: changes.filter(waits) };
}

/** An edit or new note that didn't take: a delete may rest on it (the note merged into it), so the tidy's deletes are held back. */
export const missedText = (done: Change[]): boolean => done.some((c) => (c.action === 'edit' || c.action === 'add') && c.outcome !== 'applied');

export const hashText = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);

/** The index line that links a note, or null. */
export const lineFor = (index: string, file: string): string | null => index.split('\n').find((l) => l.includes(`](${file})`)) ?? null;

/** A MEMORY.md line for `file`: one line, a markdown list item that links it (by its name in its own folder). */
function cleanLine(raw: unknown, file: string, i: number, f = place('', file).f): string {
  if (typeof raw !== 'string') throw new HttpError(400, `Change ${i + 1} (${file}) needs line: its MEMORY.md line`);
  const line = raw.trim();
  if (line.includes('\n')) throw new HttpError(400, `Change ${i + 1} (${file}): line must be one line`);
  if (!line.startsWith('- ') || !line.includes(`](${f})`)) throw new HttpError(400, `Change ${i + 1} (${file}): line must be a list item that links the note, like "- [Name](${f}) — what it holds"`);
  if (line.length > 300) throw new HttpError(400, `Change ${i + 1} (${file}): line is ${line.length} characters; keep it under about 150`);
  return line;
}

/**
 * A run's changes, checked against the folders as they are now (the minions' and, when given, the Taskmaster's, whose
 * notes are named `taskmaster/<file>`): one change per note, notes that exist for everything but an add, a move's new
 * place free, and only real changes. Throws a 400 naming the first bad change.
 */
export function checkChanges(folder: FolderView, raw: unknown, taskmaster: FolderView | null = null): Change[] {
  if (!Array.isArray(raw) || !raw.length) throw new HttpError(400, 'changes must be a list of at least one change');
  if (raw.length > 300) throw new HttpError(400, 'At most 300 changes in one proposal');
  const notes = new Map([...folder.notes.map((n) => [n.file, n.text] as const), ...(taskmaster?.notes ?? []).map((n) => [`${TM}${n.file}`, n.text] as const)]);
  const indexOf = (file: string) => (file.startsWith(TM) ? (taskmaster?.index ?? '') : folder.index);
  const seen = new Set<string>();
  return raw.map((c: Record<string, unknown>, i): Change => {
    const action = c?.action as Action;
    if (!ACTIONS.includes(action)) throw new HttpError(400, `Change ${i + 1}: action must be one of ${ACTIONS.join(', ')}`);
    // MEMORY.md itself can only be flagged (a long or stale line no note owns): its lines change through each note's change.
    const file = action === 'flag' && (c.file === 'MEMORY.md' || c.file === `${TM}MEMORY.md`) ? c.file : changeFile(c.file);
    if (!file) throw new HttpError(400, `Change ${i + 1}: file must be a note's file name, like some-note.md, or ${TM}some-note.md for one in the ${AGENT_NAME}'s notes (MEMORY.md only with flag)`);
    if ((file.startsWith(TM) || action === 'move') && !taskmaster) throw new HttpError(400, `Change ${i + 1}: this tidy can't reach the ${AGENT_NAME}'s notes`);
    if (touched({ action, file }).some((t) => seen.has(t))) throw new HttpError(400, `Change ${i + 1}: ${file} has two changes; make it one (an edit can change its text and its line)`);
    for (const t of touched({ action, file })) seen.add(t);
    const reason = typeof c.reason === 'string' ? c.reason.trim() : '';
    if (!reason || reason.length > 500) throw new HttpError(400, `Change ${i + 1} (${file}) needs a reason under 500 characters: people decide from it`);
    const index = indexOf(file);
    const was = place('', file).f === 'MEMORY.md' ? index : (notes.get(file) ?? null);
    if (action === 'add' ? was !== null : was === null) throw new HttpError(400, action === 'add' ? `Change ${i + 1}: ${file} already exists; edit it instead` : `Change ${i + 1}: there is no note ${file}`);
    if (action === 'move' && notes.has(movedTo(file))) throw new HttpError(400, `Change ${i + 1}: ${movedTo(file)} already exists, so ${file} can't move there; merge them with an edit and a delete instead`);
    const wasLine = lineFor(index, place('', file).f);
    let text: string | null = null;
    let line: string | null = null;
    if (action === 'edit' || action === 'add') {
      if (typeof c.text !== 'string' || !c.text.trim() || c.text.length > 200_000) throw new HttpError(400, `Change ${i + 1} (${file}) needs text: the note's whole new text, under 200 KB`);
      text = c.text.endsWith('\n') ? c.text : `${c.text}\n`;
    }
    const given = c.line !== undefined && c.line !== null && c.line !== '';
    if (action === 'add' || action === 'index' || ((action === 'edit' || action === 'move') && given)) line = cleanLine(c.line, file, i);
    if (action === 'edit' && line === wasLine) line = null;
    // A move keeps its index line unless it brings a new one; a note with none gets one made from its frontmatter, or it would land unreachable.
    if (action === 'move' && line === null) line = wasLine ?? madeLine(file, was ?? '');
    if (action === 'edit' && text === was && line === null) throw new HttpError(400, `Change ${i + 1}: that is ${file} as it is now`);
    if (action === 'index' && line === wasLine) throw new HttpError(400, `Change ${i + 1}: that is ${file}'s line as it is now`);
    return { id: i + 1, action, file, text, line, reason, was, wasLine };
  });
}

/** An index line for a note that has none, from its frontmatter, as indexNote writes one. */
function madeLine(file: string, text: string): string {
  const f = place('', file).f;
  const fm = frontmatter(text);
  const name = (fm.name || f.replace(/\.md$/, '')).replace(/[[\]\n]/g, ' ');
  return `- [${name}](${f})${fm.description ? ` — ${fm.description.replace(/\n/g, ' ')}` : ''}`;
}

/** MEMORY.md with `file`'s line set (replacing the first that links it, dropping any others) or, for null, removed. */
export function withLine(index: string, file: string, line: string | null): string {
  const links = (l: string) => l.includes(`](${file})`);
  const lines = index ? index.replace(/\n$/, '').split('\n') : [];
  const at = lines.findIndex(links);
  const out = lines.flatMap((l, i) => {
    if (!links(l)) return [l];
    if (i === at && line !== null) return [line];
    const left = withoutLink(l, file); // a line that links another note too keeps it (ME3)
    return left === null ? [] : [left];
  });
  if (at < 0 && line !== null) out.push(line);
  return out.length ? `${out.join('\n')}\n` : '';
}

function writeIndex(dir: string, next: string) {
  const path = join(dir, 'MEMORY.md');
  if (existsSync(path) && !plain(path)) throw new Error('MEMORY.md is not a plain file');
  const was = readIndex(dir);
  if (next === was) return;
  // Refuse a cap crossed, or one already crossed and grown: an index over the cap can still be shortened, line by line (2ME3).
  const lines = next.split('\n').length - 1;
  const bytes = Buffer.byteLength(next);
  const grew = (over: boolean, now: number, before: number) => over && now > before;
  if (grew(lines > INDEX_LINES, lines, was.split('\n').length - 1) || grew(bytes > INDEX_BYTES, bytes, Buffer.byteLength(was))) throw new Error(INDEX_FULL);
  writeAtomic(path, next);
}

const readIndex = (dir: string) => (plain(join(dir, 'MEMORY.md')) ? readFileSync(join(dir, 'MEMORY.md'), 'utf8') : '');
const readNote = (dir: string, file: string) => (plain(join(dir, file)) ? readFileSync(join(dir, file), 'utf8') : null);
/** A change's note and its index line, wherever it lives (`taskmaster/` or not), read from the tidy's folder. */
const noteAt = (dir: string, file: string) => {
  const { d, f } = place(dir, file);
  return { d, f, text: readNote(d, f), line: lineFor(readIndex(d), f) };
};

/**
 * Apply the approved changes to the folder, in order. A change whose note moved on since it was proposed is skipped
 * ("changed since"); one that throws is "failed" and the rest go on. Returns the changes with outcomes and what each
 * applied change replaced, for Put back. `gone` is told each note file this removes (its saved copy goes too).
 */
export function applyChanges(dir: string, changes: Change[], approved: Set<number>, gone: (file: string) => void = () => {}): { changes: Change[]; backup: Saved[] } {
  const backup: Saved[] = [];
  const out = changes.map((c): Change => {
    if (c.action === 'flag') return { ...c, outcome: 'noted' };
    if (!approved.has(c.id)) return { ...c, outcome: 'turned down' };
    const { d, f, text: now, line: nowLine } = noteAt(dir, c.file);
    if (c.action === 'add' ? now !== null : now === null || hashText(now) !== hashText(c.was ?? '')) return { ...c, outcome: 'changed since' };
    // A line moved on too (someone added it to the index by hand): the line part would undo theirs. A move's line is for the other index.
    if (c.line !== null && c.action !== 'add' && c.action !== 'move' && nowLine !== c.wasLine) return { ...c, outcome: 'changed since' };
    let wrote = false;
    try {
      if (c.action === 'move') {
        const to = noteAt(dir, movedTo(c.file));
        // The same note there already: an earlier run was killed before the old copy went, so only that is left to do.
        const half = to.text !== null && hashText(to.text) === hashText(now!);
        if (to.text !== null && !half) return { ...c, outcome: 'changed since' };
        // The new place first, line then note, so a full index refuses before anything moves; the old copy goes last.
        // The Taskmaster's folder is there: its turns make it, and so does the proposal of a tidy that writes it.
        backup.push({ file: movedTo(c.file), text: null, line: half ? null : to.line });
        wrote = true;
        if (!half) {
          writeIndex(to.d, withLine(readIndex(to.d), to.f, c.line));
          writeAtomic(join(to.d, to.f), now!);
        }
        deleteNote(d, f);
        gone(c.file);
      } else if (c.action === 'delete') {
        deleteNote(d, f);
        wrote = true;
        gone(c.file);
      } else {
        // The line first: a full MEMORY.md refuses the change before its note is touched.
        if (c.line !== null) writeIndex(d, withLine(readIndex(d), f, c.line));
        wrote = c.line !== null;
        if (c.text !== null) writeAtomic(join(d, f), c.text);
      }
      backup.push({ file: c.file, text: now, line: nowLine });
      return { ...c, outcome: 'applied' };
    } catch (err) {
      // A change that failed after its first write (the line went in, the note didn't) still keeps its old copy for Put back (ME6).
      if (wrote) backup.push({ file: c.file, text: now, line: nowLine });
      return { ...c, outcome: `failed: ${thrown(err).message}` };
    }
  });
  return { changes: out, backup };
}

/** What each approved change is about to replace, taken before any write so a kill mid-write still leaves Put back its copy (2ME7). */
export function saveFirst(dir: string, changes: Change[], approved: Set<number>): Saved[] {
  return changes
    .filter((c) => c.action !== 'flag' && approved.has(c.id))
    .flatMap(touched)
    .map((file) => {
      const { text, line } = noteAt(dir, file);
      return { file, text, line };
    });
}

/** Whether a change's write is on disk now: how a re-applied tidy tells a note an earlier, killed run wrote from one a person edited since. */
function landed(dir: string, c: Change): boolean {
  const at = noteAt(dir, c.file);
  if (c.action === 'delete') return at.text === null;
  if (c.action === 'move') return at.text === null && noteAt(dir, movedTo(c.file)).text === c.was;
  if (c.text !== null && at.text !== c.text) return false;
  return c.line === null || at.line === c.line;
}

/**
 * The copies a decision keeps: this apply's own, with those a killed earlier apply of the same tidy stored first. Those
 * hold the real originals (this apply read the notes after the kill's writes), so they win for their file, unless the
 * note was changed again since (its change reads "changed since" and its write isn't what is on disk).
 */
export function mergeBackup(dir: string, changes: Change[], mine: Saved[], earlier: Saved[] | null): Saved[] {
  const first = new Map((earlier ?? []).map((s) => [s.file, s]));
  const keep = (s: Saved) => {
    const e = first.get(s.file);
    const c = changes.find((x) => touched(x).includes(s.file));
    return e && !(c && c.outcome === 'changed since' && !landed(dir, c)) ? e : s;
  };
  const out = mine.map(keep);
  const have = new Set(out.map((s) => s.file));
  for (const e of first.values()) if (!have.has(e.file) && changes.some((c) => touched(c).includes(e.file) && (c.outcome === undefined || landed(dir, c)))) out.push(e);
  return out;
}

/**
 * Put each saved note back as it was: its text (or no file, for a note the proposal added) and its MEMORY.md line.
 * A note that can't go back (MEMORY.md full, a file that isn't plain) is listed in `failed` with why, and the rest go on.
 * A note in `lineOnly` (an index change's) gets back only its line: its text wasn't the change's, and another part's Put back may have moved it.
 */
export function restoreSaved(dir: string, saved: Saved[], gone: (file: string) => void = () => {}, lineOnly = new Set<string>()): { restored: number; failed: string[] } {
  let restored = 0;
  const failed: string[] = [];
  // The lines that go first: they make room for the ones that come back.
  const leaves = (s: Saved) => Number(s.text !== null && s.line !== null);
  for (const s of saved.toSorted((a, b) => leaves(a) - leaves(b))) {
    const { d, f } = place(dir, s.file);
    const path = join(d, f);
    try {
      const there = existsSync(path);
      if (there && !plain(path)) throw new Error('not a plain file');
      if (lineOnly.has(s.file)) {
        if (there) writeIndex(d, withLine(readIndex(d), f, s.line));
        restored++;
        continue;
      }
      // The line first, as in applyChanges: a full MEMORY.md refuses before the note is touched.
      writeIndex(d, withLine(readIndex(d), f, s.text === null ? null : s.line));
      if (s.text === null) {
        if (there) {
          rmSync(path);
          gone(s.file);
        }
      } else writeAtomic(path, s.text);
      restored++;
    } catch (err) {
      failed.push(`${s.file} (${thrown(err).message})`);
    }
  }
  return { restored, failed };
}

/** The changes as the Memory page shows them: whether each note has moved on since, so a person sees it before approving. */
export function withDrift(dir: string, changes: Change[]): (Change & { drifted: boolean })[] {
  return changes.map((c) => {
    const { text: now, line } = noteAt(dir, c.file);
    const drifted = c.action === 'add' ? now !== null : now === null || hashText(now) !== hashText(c.was ?? '') || (c.action === 'move' ? noteAt(dir, movedTo(c.file)).text !== null : c.line !== null && line !== c.wasLine);
    return { ...c, drifted };
  });
}

/** A short count of a proposal's changes by kind, for the card and the page: "3 edits, 11 index lines, 2 deletes, 8 flags". */
export function countLine(changes: Pick<Change, 'action'>[]): string {
  const names: Record<Action, [string, string]> = { edit: ['edit', 'edits'], add: ['new note', 'new notes'], delete: ['delete', 'deletes'], index: ['index line', 'index lines'], flag: ['flag', 'flags'], move: ['move', 'moves'] };
  return ACTIONS.map((a) => [a, changes.filter((c) => c.action === a).length] as const)
    .filter(([, n]) => n)
    .map(([a, n]) => `${n} ${names[a][n === 1 ? 0 : 1]}`)
    .join(', ');
}

export const MEMORY_PROPOSALS_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_proposals (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  ticket_id INTEGER,
  folder TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  changes TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  decided_by TEXT,
  decided_at INTEGER,
  backup TEXT,
  restored_by TEXT,
  restored_at INTEGER
);
CREATE INDEX IF NOT EXISTS memory_proposals_project ON memory_proposals(project_id, status);
`;

type Row = Omit<Proposal, 'changes' | 'backup'> & { changes: string; backup: string | null };
const parse = (r: Row | undefined): Proposal | null => (r ? { ...r, changes: JSON.parse(r.changes), backup: r.backup ? JSON.parse(r.backup) : null } : null);

/** The proposals table. The schema is in src/db.ts's SCHEMA, so a new database makes it in its one setup commit. */
export class MemoryProposals {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }

  get(id: number): Proposal | null {
    return parse(this.db.prepare('SELECT * FROM memory_proposals WHERE id = ?').get(id) as Row | undefined);
  }

  /** The scheme's open proposal, if any (a new one supersedes the old). */
  open(projectId: number): Proposal | null {
    return parse(this.db.prepare("SELECT * FROM memory_proposals WHERE project_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1").get(projectId) as Row | undefined);
  }

  /** The newest proposal a run made, whatever became of it (#1803: its apply_memory applies only this one). */
  latestOf(ticketId: number): Proposal | null {
    return parse(this.db.prepare('SELECT * FROM memory_proposals WHERE ticket_id = ? ORDER BY id DESC LIMIT 1').get(ticketId) as Row | undefined);
  }

  /** Decided proposals whose old notes are still kept, newest first (a copy stored before an undecided tidy's writes, open or since superseded, is not offered). */
  kept(projectId: number): Proposal[] {
    return (this.db.prepare("SELECT * FROM memory_proposals WHERE project_id = ? AND backup IS NOT NULL AND status IN ('applied', 'dismissed') ORDER BY decided_at DESC").all(projectId) as Row[]).map((r) => parse(r)!);
  }

  /** The scheme's open proposals become superseded, and are returned so their cards can say so. */
  supersede(projectId: number, now = Date.now()): Proposal[] {
    const superseded = (this.db.prepare("SELECT * FROM memory_proposals WHERE project_id = ? AND status = 'open'").all(projectId) as Row[]).map((r) => parse(r)!);
    this.db.prepare("UPDATE memory_proposals SET status = 'superseded', decided_at = ? WHERE project_id = ? AND status = 'open'").run(now, projectId);
    return superseded;
  }

  /**
   * A part about to apply by itself (#2891), recorded as applied with its old notes before its first write: a kill
   * between the two still leaves Put back its copy. `finish` then says what became of each change.
   */
  begin(p: Pick<Proposal, 'project_id' | 'ticket_id' | 'folder' | 'changes'>, backup: Saved[], now = Date.now()): number {
    const r = this.db
      .prepare("INSERT INTO memory_proposals (project_id, ticket_id, folder, status, changes, created_at, decided_by, decided_at, backup) VALUES (?, ?, ?, 'applied', ?, ?, ?, ?, ?)")
      .run(p.project_id, p.ticket_id, p.folder, JSON.stringify(p.changes), now, BY_ITSELF, now, backup.length ? JSON.stringify(backup) : null);
    return Number(r.lastInsertRowid);
  }

  finish(id: number, changes: Change[], backup: Saved[]) {
    this.db.prepare('UPDATE memory_proposals SET changes = ?, backup = ? WHERE id = ?').run(JSON.stringify(changes), backup.length ? JSON.stringify(backup) : null, id);
  }

  /** What a run's earlier proposals applied by themselves, for the limit; one a kill cut short counts whole. */
  byItself(ticketId: number): Change[] {
    const rows = this.db.prepare("SELECT * FROM memory_proposals WHERE ticket_id = ? AND status = 'applied' AND decided_by = ?").all(ticketId, BY_ITSELF) as Row[];
    return rows.flatMap((r) => parse(r)!.changes).filter((c) => c.outcome === undefined || c.outcome === 'applied');
  }

  /** A new open proposal; the scheme's earlier open ones become superseded (supersede). */
  create(p: Pick<Proposal, 'project_id' | 'ticket_id' | 'folder' | 'changes'>, now = Date.now()): { proposal: Proposal; superseded: Proposal[] } {
    const superseded = this.supersede(p.project_id, now);
    const r = this.db.prepare('INSERT INTO memory_proposals (project_id, ticket_id, folder, changes, created_at) VALUES (?, ?, ?, ?, ?)').run(p.project_id, p.ticket_id, p.folder, JSON.stringify(p.changes), now);
    return { proposal: this.get(Number(r.lastInsertRowid))!, superseded };
  }

  /** Record the decision: applied (with the old notes) or dismissed. Only an open proposal can be decided; false otherwise. */
  decide(id: number, d: { status: 'applied' | 'dismissed'; changes: Change[]; backup: Saved[]; by: string }, now = Date.now()): boolean {
    const r = this.db.prepare("UPDATE memory_proposals SET status = ?, changes = ?, backup = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'open'").run(d.status, JSON.stringify(d.changes), d.backup.length ? JSON.stringify(d.backup) : null, d.by, now, id);
    return Number(r.changes) === 1;
  }

  /** The old notes of an open tidy, stored before its files are written: a kill after the writes and before decide() keeps them (2ME7). */
  keepFirst(id: number, backup: Saved[]) {
    this.db.prepare("UPDATE memory_proposals SET backup = ? WHERE id = ? AND status = 'open'").run(backup.length ? JSON.stringify(backup) : null, id);
  }

  /** The old notes were put back: they are dropped, so Put back can't run twice. */
  restored(id: number, by: string, now = Date.now()) {
    this.db.prepare('UPDATE memory_proposals SET backup = NULL, restored_by = ?, restored_at = ? WHERE id = ?').run(by, now, id);
  }

  /** Drop old notes kept past KEEP_MS. Returns how many proposals lost theirs. */
  prune(now = Date.now()): number {
    // The curator's page asks on every view: a write that changes nothing would still wait for the write queue (#3080).
    if (!this.db.prepare('SELECT 1 FROM memory_proposals WHERE backup IS NOT NULL AND decided_at < ? LIMIT 1').get(now - KEEP_MS)) return 0;
    return Number(this.db.prepare('UPDATE memory_proposals SET backup = NULL WHERE backup IS NOT NULL AND decided_at < ?').run(now - KEEP_MS).changes);
  }
}

/**
 * The folder a tidy works on: the scheme's reachable minions' folder with the most notes (one per scheme in practice).
 * Its tidy reaches the Taskmaster's folder nested in it too (#2652), whose notes count here as well.
 */
export async function curatorTarget(repoDir: string | null, logins: MemoryLogin[]): Promise<{ folder: MemoryFolder; notes: number } | null> {
  const all = memoryFolders(repoDir, logins);
  const count = async (f: MemoryFolder) => {
    const view = await readFolder(f, () => false);
    return view.reachable ? view.notes.length : null;
  };
  const counted = await Promise.all(all.filter((f) => f.kind === 'minions').map(async (folder) => ({ folder, mine: await count(folder), theirs: (await count(taskmasterOf(folder))) ?? 0 })));
  return (
    counted
      .filter((c) => c.mine !== null)
      .map(({ folder, mine, theirs }) => ({ folder, notes: mine! + theirs }))
      .sort((a, b) => b.notes - a.notes)[0] ?? null
  );
}
