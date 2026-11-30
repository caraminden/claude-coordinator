// wake_when_file: a minion waits on a file a person drops in its scheme's shared folder (a clip, a log, a save) and
// Citadel wakes it, with no Taskmaster relay. A row of the one outbox (ADR 0021, kind `file_wake`): `when_arg` is the glob,
// relative to the shared folder. A file Citadel writes there (a shared upload, a chunked one, a contraption ask's files)
// checks at once; one written another way (a minion, a desktop sync) is found by the minute's scan. The outbox
// moves a row out of `waiting` once, so a row wakes once; each armed row is its own, so two arms on one file wake twice.
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Store } from './db.ts';
import { HttpError, str, type App } from './http.ts';
import { deliveriesOf, type Outbox } from './outbox.ts';
import { projectSharedDir } from './workspace.ts';

export const MAX_FILE_WAKES = 10;
/** How often the scan looks for a file written some other way (a minute; a test sets FILE_WAKE_SCAN_MS shorter). */
export const FILE_SCAN_MS = Number(process.env.FILE_WAKE_SCAN_MS) || 60_000;

/** Why `glob` is not a path under the shared folder, or null. */
export function globProblem(glob: string): string | null {
  if (!glob || glob.length > 300) return 'path must be 1 to 300 characters';
  if (glob.includes('\0') || glob.includes('\\') || glob.startsWith('/') || /^[a-z]:/i.test(glob)) return 'path is relative to the scheme shared folder, with / between folders';
  const parts = glob.split('/');
  if (parts.some((p) => p === '..' || p === '' || p === '.')) return 'path may not have empty, . or .. parts';
  if (!parts.some((p) => p !== '**')) return 'path must name more than **';
  return null;
}

/** A glob as a regex over a whole relative path: `*` and `?` stay inside one folder, `**` crosses them. */
export function globRegex(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') i++, (re += '(?:.*/)?');
      else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** The files under `shared` that `glob` names, as relative paths (links are not followed; at most `cap`, a folder at most 6 deep past its fixed start). */
export async function filesMatching(shared: string, glob: string, cap = 50): Promise<string[]> {
  const parts = glob.split('/');
  const fixed: string[] = [];
  for (const p of parts.slice(0, -1)) {
    if (/[*?]/.test(p)) break;
    fixed.push(p);
  }
  const deep = parts.slice(fixed.length).some((p) => p.includes('**'));
  const re = globRegex(glob);
  const out: string[] = [];
  const walk = async (rel: string[], depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(join(shared, ...rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= cap) return;
      const path = [...rel, e.name];
      if (e.isFile()) re.test(path.join('/')) && out.push(path.join('/'));
      else if (e.isDirectory() && depth < (deep ? 6 : parts.length - fixed.length - 1)) await walk(path, depth + 1);
    }
  };
  await walk(fixed, 0);
  return out.sort();
}

const textOf = (r: { when_arg: string; payload: { reason: string } }, files: string[]) => {
  const list = files.length ? `${files.length} file${files.length === 1 ? '' : 's'} landed in the shared folder: ${files.slice(0, 10).join(', ')}${files.length > 10 ? ', …' : ''}.` : `A file matching ${r.when_arg} landed in the shared folder.`;
  return `${list} You asked to be woken for it: ${r.payload.reason}`;
};

/** The `file_wake` kind, registered with the outbox before it boots. A row is met by `checkFileWakes`, which looks at the disk. */
export function registerFileWake(store: Store, outbox: Outbox, dataDir: string): void {
  outbox.register({
    kind: 'file_wake',
    describe: (r) => `wake_when_file ${r.when_arg}: ${r.payload.reason}`,
    deliver: (rows, ctx) => rows.map((r) => ctx.send(r, (r.payload as { text?: string }).text ?? textOf(r, []))),
  });
  // A file written some other way is found within a minute: one scan, and only while a row waits.
  const timer = setInterval(() => void checkFileWakes(store, outbox, dataDir).catch((e) => console.error('file wakes:', e)), FILE_SCAN_MS);
  timer.unref();
}

/** Meet each waiting row (of `project`'s, or every scheme's) whose glob has a file: its message names them. The truth is the disk, so a missed call costs nothing. */
export async function checkFileWakes(store: Pick<Store, 'listDeliveries'>, outbox: Outbox, dataDir: string, project?: number): Promise<void> {
  for (const r of deliveriesOf(store, 'file_wake', { states: ['waiting'] })) {
    if ((project != null && r.project_id !== project) || r.met_at != null) continue;
    const files = await filesMatching(projectSharedDir(dataDir, r.project_id), r.when_arg);
    if (files.length) outbox.meet(r.id, { text: textOf(r, files) });
  }
}

export const fileWakesOf = (store: Store, ticket: number) => deliveriesOf(store, 'file_wake', { to: ticket, states: ['waiting', 'held'] });

/** The wake-file route's work: arm (`path`, `reason`), cancel (`cancel`) or list a minion's file wakes. */
export async function fileWakeCall(app: App, ticket: { id: number; project_id: number }, by: string, body: Record<string, unknown>) {
  const { store, outbox, runner } = app;
  if (!outbox) throw new HttpError(503, 'The outbox is not running');
  const view = () => fileWakesOf(store, ticket.id).map((w) => ({ id: w.id, path: w.when_arg, reason: w.payload.reason }));
  if (body.cancel != null) {
    const w = fileWakesOf(store, ticket.id).find((o) => o.id === Number(body.cancel));
    if (!w || !outbox.cancel(w.id, `cancelled by ${by}`)) throw new HttpError(404, `No pending file wake ${Number(body.cancel)} in this chat`);
    runner.broadcastTicket(ticket.id);
    return { cancelled: w.id, wakes: view() };
  }
  if (body.path == null) return { wakes: view() };
  const path = str(body.path, 'Path', 300);
  const problem = globProblem(path);
  if (problem) throw new HttpError(400, problem);
  const reason = str(body.reason, 'Reason', 1000);
  if (fileWakesOf(store, ticket.id).length >= MAX_FILE_WAKES) throw new HttpError(409, `Already ${MAX_FILE_WAKES} file wakes: cancel one first`);
  const w = outbox.add({ project_id: ticket.project_id, kind: 'file_wake', to_kind: 'minion', to_id: ticket.id, when_kind: 'file', when_arg: path, payload: { reason }, set_by: `minion:${ticket.id}` });
  void checkFileWakes(store, outbox, app.dataDir, ticket.project_id); // a file already there wakes at once
  runner.broadcastTicket(ticket.id); // a sealed row moves to Waiting (#718)
  return { set: { id: w.id, path, reason }, wakes: view() };
}
