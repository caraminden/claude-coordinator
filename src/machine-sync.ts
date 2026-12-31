// The server's side of a minion's state on a machine (Build 7 T3, shared/project/specs/worker-machines.md section 4). The
// machine's side, the git snapshots and the folder lists are public/machine-sync.mjs, which a machine runs in its worker
// container at the start of a turn and at each checkpoint (public/machine-worker.mjs says when); it asks these for what
// this server has and sends what the turn changed. Every call is the machine's own token's, about a turn placed on it
// that this server still follows.
//
// This server's copy is the record. A worktree snapshot from a machine is applied only over the state that machine
// started from: a worktree with a landing running in it, or one that moved meanwhile, is left as it is and the
// machine's copy is kept in refs/citadel/kept/<ticket>/, which the minion's chat says.
import { createHash } from 'node:crypto';
import { access, appendFile, copyFile, link, mkdir, mkdtemp, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Changed, Frames, STAGING, ZERO, beenOn, branchOf, configEntries, cutOff, place, branchesElsewhere, commonDir, complete, frame, git, gitDirOf, inside, listTree, packTo, refsOf, runs, same, snapHead, snapshot, statOf, take, unpack } from '../public/machine-sync.mjs';
import type { Project, Store, Ticket } from './db.ts';
import { HttpError, json, readJson } from './http.ts';
import { ZONE, pacificStampYear } from './pacific.ts';
import { filesSent } from './machine-start.ts';
import type { Placed } from './machine-turn.ts';
import type { FileHead } from '../public/machine-sync.mjs';
import { projectSlug, sessionFiles, validSessionId } from './sessions.ts';

/** In a placed turn's `machine` file: what its syncs need beyond the minion itself, which the database has. */
export interface TurnState {
  ticket: number;
  /** Claude's config folder: this server's copy, and the machine's own in its home. */
  config: { here: string; there: string };
}

export interface StateDeps {
  store: Store;
  files: (t: Ticket) => string;
  /** Pictures people pasted in its chat. */
  uploads: (t: Ticket) => string;
  shared: (p: Project) => string;
  /** A landing of the minion's runs: its worktree is land.sh's. */
  landing: (ticketId: number) => Promise<boolean>;
  note: (ticketId: number, text: string) => unknown;
  /** Say something the minion itself must read at its next turn (an open one's starts it). */
  tell: (ticketId: number, text: string) => unknown;
}

const SCRIPT = join(import.meta.dirname, '..', 'public', 'machine-sync.mjs');
let script: { text: string; hash: string } | null = null;
/** What the machine runs, and its id: a machine with another one fetches it. */
export async function syncScript() {
  if (!script) {
    const text = await readFile(SCRIPT, 'utf8');
    script = { text, hash: createHash('sha256').update(text).digest('hex').slice(0, 16) };
  }
  return script;
}

const there = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

const SHA = /^[0-9a-f]{40}$/;
const isSha = (s: unknown): s is string => typeof s === 'string' && SHA.test(s);
const mark = (ticket: number) => `refs/citadel/machine/${ticket}`;
/** A snapshot being applied: one cut off by a restart is finished from here before anything else is read. */
const next = (ticket: number) => `refs/citadel/machine/${ticket}-next`;

/** A minion's git calls, one at a time: two checkpoints, or one and a look, must not see each other half done. */
const queue = new Map<number, Promise<unknown>>();
function alone<T>(ticket: number, run: () => Promise<T>): Promise<T> {
  const p = (queue.get(ticket) ?? Promise.resolve()).then(run);
  const done = p.catch(() => {});
  queue.set(ticket, done);
  void done.then(() => queue.get(ticket) === done && queue.delete(ticket));
  return p;
}

interface Work {
  cwd: string;
  repo: string;
  gitDir: string;
  common: string;
}

/** The minion's worktree, or null: a scheme without a repo, whose minion works in a plain folder (synced as one). */
async function worktree(t: Ticket, p: Project): Promise<Work | null> {
  if (!p.repo_dir || t.cwd === p.repo_dir || !(await there(join(t.cwd, '.git')))) return null;
  const gitDir = await gitDirOf(t.cwd);
  return { cwd: t.cwd, repo: p.repo_dir, gitDir, common: await commonDir(gitDir) };
}

const refAt = async (common: string, ref: string): Promise<string | null> => (await git(['--git-dir', common, 'rev-parse', '--verify', '--quiet', ref], { ok: [1] })).trim() || null;
const setRef = (common: string, ref: string, sha: string) => git(['--git-dir', common, 'update-ref', ref, sha]);

/** Its own snapshot as the last checkpoint left it: while it still is that, nothing was done here since. */
const left = (ticket: number) => `refs/citadel/machine/${ticket}-home`;
const lines = (...l: string[]) => ({ input: `${l.join('\n')}\n` });

/** Make the worktree, which is `from`, hold `snap`. Its branch goes along unless another worktree here has it. Throws Changed, and has changed nothing, when it no longer is. */
async function apply(d: StateDeps, w: Work, ticket: number, snap: string, from: string, refs: string[] = []) {
  const { branch, head } = await snapHead(w.common, snap);
  const ours = !!branch && !(await branchesElsewhere(w.common, w.gitDir)).has(branch) && ((await refAt(w.common, branch)) === head || refs.some((r) => r.startsWith(`update ${branch} ${head} `)));
  const aside = (dir: string, paths: string[]) => d.note(ticket, `${paths.join(', ')}: files here that git ignores were in the way of the turn's own, and are in ${dir} now.`);
  await place(w.common, w.cwd, mark(ticket), snap, { asBranch: ours, why: 'citadel: from its machine', from, refs, aside });
  await settle(w, ticket, snap);
}

async function settle(w: Work, ticket: number, snap: string) {
  const now = await snapshot(w.cwd);
  // Files saved here in that moment are a change of here's: the next checkpoint keeps them.
  const asLeft = now.tree === (await refAt(w.common, `${snap}:work`)) ? now.sha : snap;
  await git(['--git-dir', w.common, 'update-ref', '--stdin'], lines(`update ${mark(ticket)} ${snap}`, `update ${left(ticket)} ${asLeft}`, `delete ${next(ticket)}`, `delete ${mark(ticket)}-from`));
}

async function keep(w: Work, ticket: number, dir: string, name: string, sha: string) {
  const ref = `refs/citadel/kept/${ticket}/${basename(dir)}/${name}`;
  await setRef(w.common, ref, sha);
  return ref;
}

/** An apply a restart cut off is finished, unless work was done here since. */
async function finish(d: StateDeps, dir: string, at: string, w: Work, ticket: number) {
  const cut = await cutOff(w.common, w.cwd, mark(ticket));
  if (!cut) return;
  if (cut.now.sha === cut.snap) return settle(w, ticket, cut.snap);
  try {
    if (!cut.pure) throw new Changed('work was done in it since');
    await apply(d, w, ticket, cut.snap, cut.now.sha, cut.refs);
  } catch (err) {
    if (!(err instanceof Changed)) throw err;
    const ref = await keep(w, ticket, dir, 'work', cut.snap);
    await git(['--git-dir', w.common, 'update-ref', '--stdin'], lines(`delete ${next(ticket)}`, `delete ${mark(ticket)}-from`));
    once(d, dir, ticket, 'cut', `Putting the turn's files from ${at} in place here was cut off by a restart (${err.message}), so the worktree may hold some of them; all of them are in ${ref} (its work/ folder).`);
  }
}

interface StateRoot {
  id: string;
  /** Here, and on the machine. */
  home: string;
  path: string;
  partial?: boolean;
  session?: boolean;
}

function rootsOf(d: StateDeps, s: TurnState, t: Ticket, p: Project): StateRoot[] {
  const roots: StateRoot[] = [];
  const add = (id: string, home: string, path = home, more: Partial<StateRoot> = {}) => roots.push({ id, home, path, ...more });
  add('files', d.files(t));
  add('uploads', d.uploads(t));
  add('shared', d.shared(p));
  if (p.repo_dir) add('memory', join(s.config.here, 'projects', projectSlug(p.repo_dir), 'memory'), join(s.config.there, 'projects', projectSlug(p.repo_dir), 'memory'));
  else add('work', t.cwd);
  const own = { partial: true, session: true };
  add('session', join(s.config.here, 'projects', projectSlug(t.cwd)), join(s.config.there, 'projects', projectSlug(t.cwd)), own);
  if (validSessionId(t.session_id)) add('tasks', join(s.config.here, 'tasks', t.session_id!), join(s.config.there, 'tasks', t.session_id!), own);
  return roots;
}

/** Settings a minion's git needs there, and no more: a remote's address without its login, none of this machine's helpers, and of the branches' only those of `branches`. */
async function gitConfig(common: string, branches: Set<string>): Promise<[string, string][]> {
  const keep = /^(remote\.[^\n]+\.(url|fetch)|core\.(hookspath|commentchar)|user\.(name|email)|branch\.[^.\n]+)$/i;
  return configEntries(await git(['--git-dir', common, 'config', '--local', '--list', '-z']))
    .filter(([k]) => keep.test(k) || branches.has(branchOf(k) ?? ''))
    .map(([k, v]) => [k, k.endsWith('.url') ? v.replace(/^(\w+:\/\/)[^/@]+@/, '$1') : v]);
}

async function look(d: StateDeps, dir: string, at: string, s: TurnState, t: Ticket, p: Project, body: { start?: unknown; git?: unknown; roots?: unknown }) {
  const start = body.start === true;
  const only = Array.isArray(body.roots) ? body.roots : null;
  const roots = [];
  for (const { home, ...r } of rootsOf(d, s, t, p)) {
    if (only && !only.includes(r.id)) continue;
    const skipped = new Map<string, 'link' | 'unread'>();
    let files = [...(await listTree(home, skipped))];
    if (start && r.id === 'session') {
      // Its own conversation, not those of sessions before it.
      const own = new Set((await sessionFiles(t, p, s.config.here)).map((f) => join(s.config.here, f)));
      files = files.filter(([f]) => own.has(join(home, f)));
    }
    roots.push({ ...r, files: files.map(([f, [size, mtime]]) => [f, size, mtime]), skipped: [...skipped.keys()] });
  }
  const w = body.git === false ? null : await worktree(t, p);
  return { now: Date.now(), ticket: t.id, git: w && (await alone(t.id, () => lookGit(d, dir, at, t, w, start))), roots };
}

async function lookGit(d: StateDeps, dir: string, at: string, t: Ticket, w: Work, start: boolean) {
  const shipping = await d.landing(t.id);
  if (!shipping) await finish(d, dir, at, w, t.id);
  const last = await refAt(w.common, mark(t.id));
  const base = { repo: w.repo, cwd: w.cwd, name: basename(w.gitDir), last };
  const onBranch = /^ref: (.+)$/m.exec(await readFile(join(w.common, 'HEAD'), 'utf8'))?.[1] ?? null;
  // What a ship of its is checked against, which another's ship moves mid-turn (#3138).
  const refsNow = async () => {
    const names = [...(onBranch ? [onBranch] : []), ...(t.build != null ? [`refs/heads/build/${t.build}`] : [])];
    return names.length ? refsOf(w.common, names) : {};
  };
  // Mid-landing its worktree is half way between two states: the machine keeps what it has.
  if (!start && last && shipping) return { ...base, shipsTo: await refsNow(), snap: last, moved: false };
  const { sha: snap, branch } = await snapshot(w.cwd);
  if (!start) return { ...base, shipsTo: await refsNow(), snap, branch, moved: snap !== (await refAt(w.common, left(t.id))) };
  await git(['--git-dir', w.common, 'update-ref', '--stdin'], lines(`update ${mark(t.id)} ${snap}`, `update ${left(t.id)} ${snap}`));
  const head = await refAt(w.common, 'HEAD');
  return {
    ...base,
    // The branches its worktree is or has been on, and the main checkout's: a scheme's repo can hold thousands of others.
    config: await gitConfig(w.common, await beenOn(w.gitDir, branch, t.branch, ...(onBranch ? [onBranch] : []))),
    exclude: await readFile(join(w.common, 'info', 'exclude'), 'utf8').catch(() => ''),
    main: head ? { head, branch: onBranch } : null,
    refs: Object.fromEntries(Object.entries(await refsOf(w.common, ['refs/heads', 'refs/remotes', 'refs/tags', `refs/citadel/kept/${t.id}`])).filter(([r]) => !GONE.test(r))),
    snap,
  };
}

/** A ref keepLost made. */
const GONE = /^refs\/citadel\/kept\/\d+\/[^/]+\/gone-[0-9a-f]+$/;
/** Files deleted at once that the chat hears of: what a turn does by itself is no news, a whole folder may be a mistake. */
const MANY = 50;

/** The last notes said, by turn: a machine offers the same again at every checkpoint. */
const told = new Set<string>();
function once(d: StateDeps, dir: string, ticket: number, kind: string, text: string) {
  const key = `${dir}\n${kind}`;
  if (told.has(key)) return;
  told.add(key);
  if (told.size > 200) told.delete(told.values().next().value!);
  d.note(ticket, text);
}

interface Commit {
  snap?: unknown;
  prev?: unknown;
  refs?: unknown;
  nested?: unknown;
}

/** What the turn deleted, or replaced for the first time, that neither a commit nor its new files hold: the worktree as it was is the last that has it, and is kept. Returns what to do once it is applied. */
async function keepLost(d: StateDeps, dir: string, at: string, t: Ticket, w: Work, cur: { sha: string; head: string }, snap: string) {
  const g = async (...args: string[]) => (await git(['--git-dir', w.common, ...args])).split('\0').filter(Boolean);
  // `:<mode> <mode> <old blob> <new blob> <D or M>`, then the path.
  const diff = await g('diff-tree', '-r', '-z', '--no-renames', '--diff-filter=DM', cur.sha, snap, '--', 'work');
  const was = diff.filter((_, i) => i % 2 === 0).map((l) => l.split(' '));
  if (!was.length) return;
  const held = new Set((await Promise.all([...(cur.head ? [cur.head] : []), `${snap}:work`].map((tree) => g('ls-tree', '-r', '-z', tree)))).flat().map((l) => l.split(/[ \t]/)[2]));
  const lost = was.filter((l) => !held.has(l[2]));
  const deleted = lost.filter((l) => l[4] === 'D').length;
  if (!deleted && (!lost.length || Object.keys(await refsOf(w.common, [`refs/citadel/kept/${t.id}/${basename(dir)}`])).some((r) => GONE.test(r)))) return;
  const ref = await keep(w, t.id, dir, `gone-${cur.sha.slice(0, 12)}`, cur.sha);
  console.log(`machine sync: ${pacificStampYear(Date.now())} #${t.number ?? t.id} from ${at}, worktree: ${deleted} deleted, ${lost.length - deleted} replaced, kept in ${ref}`);
  return () => deleted >= MANY && once(d, dir, t.id, `dropped work ${deleted}`, `${deleted} files in the worktree that no commit holds were deleted on ${at}, so they are deleted here too. If that was a mistake: they are kept in ${ref} (its work/ folder).`);
}

async function commit(d: StateDeps, dir: string, at: string, t: Ticket, w: Work, body: Commit) {
  const { snap, prev } = body;
  const refs = (Array.isArray(body.refs) ? body.refs : []) as { name: string; old: string | null; sent: string[]; sha: string }[];
  const bad = (r: (typeof refs)[number]) => !isSha(r?.sha) || !(r.old === null || isSha(r.old)) || !Array.isArray(r.sent) || !r.sent.every(isSha) || typeof r.name !== 'string' || !/^refs\/(heads|tags|stash)\/[^\s~^:?*[\\\x00-\x1f]+$/.test(r.name) || r.name.includes('..');
  if (!isSha(snap) || !isSha(prev) || refs.some(bad)) throw new HttpError(400, 'Not a checkpoint');
  if (!(await d.landing(t.id))) await finish(d, dir, at, w, t.id);
  if (!(await complete(w.common, [snap, ...refs.map((r) => r.sha)]))) return { need: true };
  const incoming = await snapHead(w.common, snap);
  const elsewhere = await branchesElsewhere(w.common, w.gitDir);
  const nested = Array.isArray(body.nested) ? body.nested.filter((n): n is string => typeof n === 'string' && !!n) : [];
  if (nested.length) once(d, dir, t.id, 'nested', `${nested.join(', ')}: git repos of their own inside the worktree on ${at}, so they stay there and don't come here.`);
  // Where the machine left it, or put it in a call whose answer it never had.
  const from = (r: (typeof refs)[number], here: string | null) => here === r.old || here === r.sha || (!!here && r.sent.includes(here));
  const accepted: string[] = [];
  let cur = await snapshot(w.cwd);
  let kept: string | null = null;
  let applied = false;
  const aside = async (kind: string, what: string) => {
    const ref = await keep(w, t.id, dir, 'work', snap);
    kept = `the worktree here ${what} while the turn worked on ${at}, so what the turn changed there is kept in ${ref} (its files are that commit's work/ folder) and not put over it. A new turn starts from the worktree here, with that ref beside it`;
    once(d, dir, t.id, kind, `${kept[0].toUpperCase()}${kept.slice(1)}.`);
  };
  for (let tries = 1; ; tries++, cur = await snapshot(w.cwd)) {
    if (cur.sha === snap) {
      await settle(w, t.id, snap);
      applied = true;
      break;
    }
    if (await d.landing(t.id)) {
      await aside('shipping', 'is being shipped');
      break;
    }
    const asLeft = await refAt(w.common, left(t.id));
    if (cur.sha !== asLeft && cur.sha !== prev) {
      // Nothing new on the machine: it takes what is here at its next look.
      if (snap === prev) break;
      const known = await Promise.all([prev, ...(asLeft ? [asLeft] : [])].map((s) => snapHead(w.common, s).catch(() => null)));
      const at0 = (h: { head: string; branch: string | null } | null) => h?.head === cur.head && h.branch === cur.branch;
      if (![incoming, ...known].some(at0)) {
        await aside('moved', 'moved');
        break;
      }
      const ref = await keep(w, t.id, dir, `before-${cur.sha.slice(0, 12)}`, cur.sha);
      once(d, dir, t.id, 'files', `Files in the worktree here changed while the turn worked on ${at}. The turn's copy is in place now; the one from here is kept in ${ref} (its work/ folder).`);
    } else if (nested.length && (await git(['--git-dir', w.common, 'diff-tree', '-r', '--name-only', '--no-renames', '--diff-filter=D', cur.sha, snap, '--', ...nested.map((n) => `:(literal)work/${n}`)])).trim()) {
      const ref = await keep(w, t.id, dir, `before-${cur.sha.slice(0, 12)}`, cur.sha);
      once(d, dir, t.id, 'nested-files', `The files of ${nested.join(', ')} that were here are kept in ${ref} (its work/ folder).`);
    }
    const say = await keepLost(d, dir, at, t, w, cur, snap);
    const own: string[] = [];
    const moves: string[] = [];
    for (const r of refs) {
      if ((r.name !== cur.branch && r.name !== incoming.branch) || elsewhere.has(r.name)) continue;
      const here = await refAt(w.common, r.name);
      if (!from(r, here)) continue;
      own.push(r.name);
      if (here !== r.sha) moves.push(`update ${r.name} ${r.sha} ${here ?? ZERO}`);
    }
    try {
      await apply(d, w, t.id, snap, cur.sha, moves);
      say?.();
      accepted.push(...own);
      applied = true;
      break;
    } catch (err) {
      if (!(err instanceof Changed)) throw err;
      if (tries < 3) continue;
      await aside('busy', `could not be changed (${err.message})`);
      break;
    }
  }
  for (const r of refs) {
    if (accepted.includes(r.name)) continue;
    if (r.name.startsWith('refs/stash/')) {
      const ref = await keep(w, t.id, dir, `stash-${r.sha.slice(0, 12)}`, r.sha);
      accepted.push(r.name);
      once(d, dir, t.id, r.name, `A git stash made on ${at} is kept in ${ref} (git stash apply takes it).`);
      continue;
    }
    if (!applied && (r.name === cur.branch || r.name === incoming.branch)) continue;
    const here = await refAt(w.common, r.name);
    const moved =
      !elsewhere.has(r.name) &&
      from(r, here) &&
      (await git(['--git-dir', w.common, 'update-ref', '-m', `citadel: from ${at}`, r.name, r.sha, here ?? ZERO]).then(
        () => true,
        () => false,
      ));
    if (moved || (await refAt(w.common, r.name)) === r.sha) accepted.push(r.name);
    else once(d, dir, t.id, r.name, `${r.name.replace(/^refs\/(heads|tags)\//, '')} moved here and on ${at} both; the one from ${at} is kept in ${await keep(w, t.id, dir, r.name.slice('refs/'.length), r.sha)}.`);
  }
  return { applied, refs: accepted, kept };
}

/** A file's time here: never at or before the copy it replaces, or the session's save (sessions.ts) would take it for an older one. */
const timeHere = (skew: number) => (f: { mtime: number }, here: [number, number] | null) => Math.max(Math.round(f.mtime + skew), (here?.[1] ?? 0) + 1);

/** A time as a ref's or folder's name, in Pacific time: 20261125-141305. */
export function stamp(ms: number): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(ms).map((x) => [x.type, x.value]));
  return `${p.year}${p.month}${p.day}-${p.hour}${p.minute}${p.second}`;
}

/** Files each turn put here itself, as it left them: a newer version from the same turn goes over one with nothing kept. */
const mine = new Map<string, [number, number]>();
function putBy(dir: string, file: string, st: [number, number]) {
  mine.set(`${dir}\n${file}`, st);
  if (mine.size > 20_000) mine.delete(mine.keys().next().value!);
}

/**
 * What a machine's copy deletes or replaces in a folder here, kept beside that folder, on its disk and in no listing:
 * .citadel-sync/kept/<time>-<minion>-<x>/<folder>/, and log.txt there says what came when. Nothing clears it: that would
 * be a delete for good that nobody asked for.
 */
function keeper(root: StateRoot, t: Ticket, at: string) {
  const under = join(dirname(root.home), STAGING, 'kept');
  let to: string | null = null;
  let count = 0;
  return {
    under,
    /** One about to be deleted moves there; one about to be replaced stays until it is. */
    async keep(rel: string, deleted: boolean) {
      if (!to) {
        await mkdir(under, { recursive: true });
        to = await mkdtemp(join(under, `${stamp(Date.now())}-${t.number ?? t.id}-`));
      }
      const kept = join(to, root.id, rel);
      await mkdir(dirname(kept), { recursive: true });
      const file = join(root.home, rel);
      const copy = () => copyFile(file, kept);
      // A link is refused for a file another account owns; neither crosses to another disk.
      if (!deleted) await link(file, kept).catch(copy);
      else
        await rename(file, kept).catch(async (err) => {
          if (err.code !== 'EXDEV') throw err;
          await copy();
          await unlink(file);
        });
      count++;
    },
    async log(what: 'deleted' | 'replaced') {
      if (!count) return;
      const line = `${pacificStampYear(Date.now())} #${t.number ?? t.id} from ${at}, ${root.id}: ${count} ${what}, kept in ${to}`;
      console.log(`machine sync: ${line}`);
      await appendFile(join(under, 'log.txt'), `${line}\n`).catch(() => {});
    },
  };
}

/** The scheme repo's own git folder, whether or not the minion's worktree is still here. */
async function repoCommon(p: Project): Promise<string | null> {
  return p.repo_dir && (await there(join(p.repo_dir, '.git'))) ? commonDir(await gitDirOf(p.repo_dir)) : null;
}

const isAncestor = (common: string, a: string, b: string) =>
  git(['--git-dir', common, 'merge-base', '--is-ancestor', a, b]).then(
    () => true,
    () => false,
  );

/**
 * Work a machine held that never came home, into places of its own here (Build 7 T6): refs/citadel/away/<ticket>/<time>
 * (the worktree as a snapshot; `-heads/x`, `-tags/x`, `-stash/<sha>` for refs), and files the machine put aside
 * before this call. Nothing the minion has is changed; it is told what came. Work already here is not kept twice.
 */
async function away(d: StateDeps, at: string, t: Ticket, p: Project, body: { refs?: unknown; files?: unknown }) {
  const refs = (Array.isArray(body.refs) ? body.refs : []) as { at: number; name: string; sha: string }[];
  const bad = (r: (typeof refs)[number]) => !isSha(r?.sha) || !Number.isFinite(r.at) || typeof r.name !== 'string' || (r.name !== '' && (!/^(heads|tags|stash)\/[^\s~^:?*[\\\x00-\x1f]+$/.test(r.name) || r.name.includes('..')));
  if (refs.some(bad)) throw new HttpError(400, 'Not refs');
  const common = refs.length ? await repoCommon(p) : null;
  if (refs.length && !common) throw new HttpError(409, 'This minion has no repo');
  const made: string[] = [];
  if (common) {
    if (
      !(await complete(
        common,
        refs.map((r) => r.sha),
      ))
    )
      return { need: true };
    const have = new Set(Object.values(await refsOf(common, [`refs/citadel/away/${t.id}`])));
    for (const r of refs) {
      if (have.has(r.sha)) continue;
      if (!r.name) {
        if ([await refAt(common, mark(t.id)), await refAt(common, left(t.id))].includes(r.sha)) continue;
      } else if (!r.name.startsWith('stash/')) {
        const here = await refAt(common, `refs/${r.name}`);
        if (here && (here === r.sha || (await isAncestor(common, r.sha, here)))) continue;
      }
      // Two in the same second (or the same wall time twice, at the fall back) get a number: none is written over.
      let ref = `refs/citadel/away/${t.id}/${stamp(r.at)}${r.name ? `-${r.name}` : ''}`;
      for (let i = 2; await refAt(common, ref); i++) ref = `refs/citadel/away/${t.id}/${stamp(r.at)}.${i}${r.name ? `-${r.name}` : ''}`;
      await setRef(common, ref, r.sha);
      have.add(r.sha);
      made.push(ref);
    }
  }
  const files = Math.max(0, Math.floor(Number(body.files)) || 0);
  if (made.length || files) {
    const what = [
      ...made.map((r) => (/\/\d{8}-\d{6}(\.\d+)?$/.test(r) ? `${r} (the worktree as it was there: the commit's work/ folder; git stash apply does not take it, git restore --source=${r} -- . does)` : r)),
      ...(files ? [`${files} file${files === 1 ? '' : 's'} in ${join(d.files(t), 'away')}/<time>/<folder>/`] : []),
    ];
    d.tell(t.id, `Work from ${at} that never came home is here now, beside yours; nothing of it was merged: ${what.join('; ')}. Look through it and take what you still need.`);
  }
  return { refs: made };
}

/**
 * A machine's call about a turn's state: `op` is the path past /api/machines/state/. `copy`: about a copy the machine
 * holds of a minion that is no longer running there (src/machine-away.ts): it may only send what it has home, aside.
 */
export async function stateCall(d: StateDeps, op: string, dir: string, at: Placed, req: IncomingMessage, res: ServerResponse, copy = false): Promise<void> {
  const s = at.state;
  const t = s ? d.store.getTicket(s.ticket) : null;
  const p = t ? d.store.getProject(t.project_id) : null;
  if (!s || !t || !p) throw new HttpError(410, 'This turn has no state to sync');
  if (copy) return copyCall(d, op, at, s, t, p, req, res);
  // Ended here (killed while its machine was away): nothing more of it is taken in.
  if (await there(join(dir, 'exit.json'))) throw new HttpError(410, 'This turn has ended');
  // Its git is next, which makes no calls for as long as a checkout takes (src/machine-start.ts).
  if (op === 'worktree') return json(res, 200, {});
  const work = async () => {
    const w = await worktree(t, p);
    if (!w) throw new HttpError(409, 'This minion has no worktree');
    return w;
  };
  const rootAt = (id: unknown) => rootsOf(d, s, t, p).find((r) => r.id === id) ?? null;
  if (op === 'look') return json(res, 200, await look(d, dir, at.name, s, t, p, await readJson(req)));
  if (op === 'pack') {
    const { want, have, snaps = [] } = await readJson(req, 5_000_000);
    if (!Array.isArray(want) || !Array.isArray(have) || !Array.isArray(snaps) || !want.length || ![...want, ...have, ...snaps].every(isSha)) throw new HttpError(400, 'want and have must be commit ids');
    const pack = await packTo((await work()).common, want, have, snaps);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    return pipeline(pack, res);
  }
  if (op === 'unpack') {
    const { common } = await work();
    // A pack against something this repo no longer has does not resolve: the machine then sends everything.
    return json(
      res,
      200,
      await unpack(common, req).then(
        () => ({}),
        (err: Error) => ({ need: err.message }),
      ),
    );
  }
  if (op === 'commit') {
    const body = await readJson(req, 5_000_000);
    const w = await work();
    return json(res, 200, await alone(t.id, () => commit(d, dir, at.name, t, w, body)));
  }
  if (op === 'get') {
    const { files, left } = await readJson(req);
    const out: { file: string; root: string; rel: string; size: number; mtime: number; x: boolean }[] = [];
    for (const f of Array.isArray(files) ? files.slice(0, 1000) : []) {
      const root = rootAt(f?.root);
      const file = root && (await inside(root.home, f.rel));
      const st = file ? await statOf(file) : null;
      if (file && st) out.push({ file, root: f.root, rel: f.rel, size: st[0], mtime: st[1], x: await runs(file) });
    }
    filesSent(
      dir,
      out.reduce((n, f) => n + f.size, 0),
      left,
    );
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    return pipeline(Readable.from(frame({ files: out.map(({ file: _, ...f }) => f) }, out)), res);
  }
  if (op === 'put') {
    const frames = new Frames(req);
    const head = await frames.json();
    if (head?.aside !== undefined) return json(res, 200, await putAside(d, t, frames, head));
    const skew = Number.isFinite(head?.now) ? Date.now() - head.now : 0;
    const files = Array.isArray(head?.files) ? head.files : [];
    const place = async (f: { root: string; rel: string }) => {
      const root = rootAt(f.root);
      return root && (await inside(root.home, f.rel)) ? { root: root.home, file: join(root.home, f.rel) } : null;
    };
    const keepers = new Map<string, ReturnType<typeof keeper>>();
    const said = await take(frames, files, place, timeHere(skew), async (f, to) => {
      if (same(await statOf(to.file), mine.get(`${dir}\n${to.file}`))) return;
      let k = keepers.get(f.root);
      if (!k) keepers.set(f.root, (k = keeper(rootAt(f.root)!, t, at.name)));
      await k.keep(f.rel, false);
    }).finally(() => Promise.all([...keepers.values()].map((k) => k.log('replaced'))));
    for (const [i, r] of said.entries()) if ('ok' in r) putBy(dir, join(rootAt(files[i].root)!.home, files[i].rel), r.ok);
    return json(res, 200, { files: said });
  }
  if (op === 'drop') {
    const body = await readJson(req);
    const root = rootAt(body.root);
    const files = Array.isArray(body.files) ? body.files : [];
    const dropped: string[] = [];
    if (!root) return json(res, 200, { dropped });
    const kept = keeper(root, t, at.name);
    try {
      for (const f of files) {
        const file = await inside(root.home, f?.rel);
        const st = file && (await statOf(file));
        if (!st || !same(st, f.expect)) continue;
        await kept.keep(f.rel, true);
        dropped.push(f.rel);
      }
    } finally {
      await kept.log('deleted');
    }
    const all = typeof body.all === 'number' ? body.all : files.length;
    if (dropped.length && all >= MANY) once(d, dir, t.id, `dropped ${root.id} ${all}`, `${all} files in ${root.home} were deleted on ${at.name}, so they are deleted here too. If that was a mistake: they are kept in ${kept.under}/ (its log.txt says which folder).`);
    return json(res, 200, { dropped });
  }
  if (op === 'done') {
    // When the last whole checkpoint looked: a turn that ends away carries on from there.
    const { at: when } = await readJson(req);
    if (typeof when === 'number' && Number.isFinite(when)) await writeFile(join(dir, 'checkpoint'), String(Math.round(when)));
    return json(res, 200, {});
  }
  if (op === 'away') return json(res, 200, await alone(t.id, async () => away(d, at.name, t, p, await readJson(req, 1_000_000))));
  if (op === 'failed') {
    const { error, files } = await readJson(req);
    const names = Array.isArray(files) ? files.map(String) : null;
    const why = names ? `${names.slice(0, 5).join(', ').slice(0, 300)}${names.length > 5 ? ` and ${names.length - 5} more` : ''} could not be written here` : String(error ?? '').slice(0, 300);
    once(d, dir, t.id, `failed ${why}`, `${at.name} could not send this turn's latest files home: ${why}. They are still on ${at.name}.`);
    return json(res, 200, {});
  }
  throw new HttpError(404, 'No such call');
}

/** Files a machine sends aside: into the minion's files folder, away/<time>/<folder>/, never over one there. */
async function putAside(d: StateDeps, t: Ticket, frames: Frames, head: { aside?: unknown; files?: unknown }) {
  if (!Number.isFinite(head.aside)) throw new HttpError(400, 'aside must be a time');
  const files = d.files(t);
  const under = join(files, 'away', stamp(Number(head.aside)));
  const place = async (f: { root: string; rel: string }) => {
    const file = typeof f.root === 'string' && /^\w+$/.test(f.root) ? await inside(join(under, f.root), f.rel) : null;
    return file ? { root: files, file } : null;
  };
  const heads: FileHead[] = Array.isArray(head.files) ? head.files : [];
  // Sent again after a try that failed partway (same folder, same time): a file that already arrived whole is taken again.
  for (const f of heads) {
    const to = await place(f);
    const here = to && (await statOf(to.file));
    if (here && same(here, [f.size, f.mtime])) f.expect = here;
  }
  return { files: await take(frames, heads, place, (f) => f.mtime) };
}

/** A copy's calls: what it holds, its look, and what it sends aside. */
async function copyCall(d: StateDeps, op: string, at: Placed, s: TurnState, t: Ticket, p: Project, req: IncomingMessage, res: ServerResponse) {
  if (op === 'look') {
    if ((await readJson(req)).rescue !== true) throw new HttpError(410, 'This turn has ended');
    const roots = [];
    for (const { home, ...r } of rootsOf(d, s, t, p)) roots.push({ ...r, files: [...(await listTree(home))].map(([f, [size, mtime]]) => [f, size, mtime]) });
    return json(res, 200, { now: Date.now(), ticket: t.id, git: p.repo_dir && t.cwd !== p.repo_dir ? { repo: p.repo_dir, cwd: t.cwd } : null, roots });
  }
  if (op === 'unpack') {
    const common = await repoCommon(p);
    if (!common) throw new HttpError(409, 'This minion has no repo');
    return json(
      res,
      200,
      await unpack(common, req).then(
        () => ({}),
        (err: Error) => ({ need: err.message }),
      ),
    );
  }
  if (op === 'put') {
    const frames = new Frames(req);
    const head = await frames.json();
    if (head?.aside === undefined) throw new HttpError(410, 'This turn has ended');
    return json(res, 200, await putAside(d, t, frames, head));
  }
  if (op === 'away') return json(res, 200, await alone(t.id, async () => away(d, at.name, t, p, await readJson(req, 1_000_000))));
  throw new HttpError(410, 'This turn has ended');
}

/** Where a machine keeps what both sides had when they were last the same, and its copy of the script: under the turns' root, so inside its container. */
export const syncDir = (dir: string) => join(dirname(dir), '.sync');

const MUST = /^api\/tickets\/\d+\/(land|land\/handoff|preview|mark-image|cabal\/start)$/;
const DISK = /^api\/(tickets\/\d+\/(openrouter|questions|jobs|learned|wake|memory-proposal(\/apply)?|cabal|cabal\/taskmaster|coordinator|minion-message|messages)|projects\/\d+\/(tickets|desktop\/publish|releases\/publish|reviews\/.+)|contraptions\/[^/]+\/deploy)$/;
/**
 * A tool call (its path, no leading slash) that reads or writes the minion's worktree or folders here. What the turn
 * changed on its machine comes home before one (src/routes/machines.ts, turnCall); what one wrote goes back after it.
 * 'must': it would work on stale files, so it waits for them or is refused. 'may': it goes on without (a question asked
 * from a machine whose sync is broken still reaches its person). A Plot's cabal_start (#2417) starts a member from the
 * build/<n> branch and handoff its Overseer just made, which reach here only with a checkpoint. A message to the Taskmaster
 * or a minion (#2540) may name a handoff the turn just wrote: a checkpoint is tried first (best effort, so a broken sync still lets it send).
 */
export const readsDisk = (path: string): 'must' | 'may' | null => (MUST.test(path) ? 'must' : DISK.test(path) ? 'may' : null);

/**
 * A closed minion's worktree went (src/dismissed-cleanup.ts, after its work was saved): the marks its machine turns synced
 * by go, and what was kept or sent aside goes only once its branch holds it. Work nothing else holds stays.
 */
export async function dropMachineRefs(p: Project, ticket: number, branch: string): Promise<number> {
  const common = await repoCommon(p);
  if (!common) return 0;
  const refs = await refsOf(common, [mark(ticket), next(ticket), left(ticket), `refs/citadel/kept/${ticket}`, `refs/citadel/away/${ticket}`]);
  const gone: string[] = [];
  for (const [name, sha] of Object.entries(refs)) if (name === mark(ticket) || name === left(ticket) || (await isAncestor(common, sha, `refs/heads/${branch}`))) gone.push(`delete ${name} ${sha}`);
  if (gone.length) await git(['--git-dir', common, 'update-ref', '--stdin'], { input: `${gone.join('\n')}\n` });
  return gone.length;
}
