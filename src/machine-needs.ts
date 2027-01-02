// What a minion's turns need of the place they run (specs/machine-needs.md, N1): a command on PATH, a path that exists,
// or `windows` (its scheme's lent Windows tools can serve it). Citadel checks the list itself on every place, so nobody
// types "this machine has X" anywhere. A minion's needs are its scheme's (found: `mise` for a repo pinning its tools
// with mise, #2456's rule; set: a saved list) plus its own (a `needs:<ticket>` setting). Workers answer the asked list
// in their turn box (public/machine-worker.mjs), perigee in a host turn's environment here (PerigeeNeeds); the turn's
// wrapper checks once more just before Claude starts (src/needs-probe.mjs). `lacks` is the one matcher: the machine
// pools (MachinePools.refuses), the turn line's perigee check and the scheduler's tryTier all call it.
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Store } from './db.ts';
import type { Ticket } from './db-rows.ts';
import { hostPath } from './host-reach.ts';
import { NEEDS_SH, needsHere, readAnswers } from './needs-probe.mjs';
import { execFile } from './program-thread.ts';

/** At most this many needs of a minion's own, and of a scheme's set list (starting values, section 5). */
export const MINION_NEEDS = 8;
export const SCHEME_NEEDS = 16;
/** A need no open minion or scheme has declared for this long drops from the asked list. */
export const ASKED_MS = 7 * 24 * 3600_000;
/** A place's answers are asked again this often, so a "no" turns "yes" once the tool is installed; a repo's files too. */
export const NEEDS_MS = 10 * 60_000;
/** A path need's longest form. */
const PATH_MAX = 200;

const OWN = 'needs:';
const WAIVED = 'needs-waived:';
const SCHEME = 'scheme-needs:';
const ASKED = 'needs-asked';

/** The files mise reads its config from at a project's root (mise's docs, "Configuration"); a repo pinning tools has one. */
export const MISE_FILES = ['mise.toml', '.mise.toml', 'mise/config.toml', '.mise/config.toml', '.config/mise.toml', '.config/mise/config.toml'];

export type NeedKind = 'cmd' | 'path' | 'windows';

/** A need's kind, or null for a shape that isn't one: a command `[A-Za-z0-9._+-]{1,40}` starting with a letter or digit, a path starting `/` or `~/`, or `windows`. */
export function needKind(n: string): NeedKind | null {
  if (n === 'windows') return 'windows';
  if (/^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/.test(n)) return 'cmd';
  // Printable, no `..` step: what `test -e` reads is what the person wrote.
  if ((n.startsWith('/') || n.startsWith('~/')) && n.length <= PATH_MAX && !/[\x00-\x1f\x7f]/.test(n) && !n.split('/').includes('..')) return 'path';
  return null;
}

/** A list of needs as given (an array of strings), trimmed and without repeats, or why it can't be one. */
export function checkNeeds(raw: unknown, cap: number): { needs: string[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: 'needs is a list of strings: commands (cargo), paths (/data or ~/data) or windows' };
  const needs: string[] = [];
  for (const r of raw) {
    const n = typeof r === 'string' ? r.trim() : '';
    if (!needKind(n)) return { error: `${JSON.stringify(r)} is not a need: a command name (letters, digits, . _ + -, at most 40), a path starting / or ~/ (at most ${PATH_MAX}, no ..), or windows` };
    if (!needs.includes(n)) needs.push(n);
  }
  if (needs.length > cap) return { error: `at most ${cap} needs, and this is ${needs.length}` };
  return { needs };
}

type Rows = Pick<Store, 'getSetting' | 'setSetting' | 'deleteSetting'>;

const save = (store: Rows, key: string, raw: unknown, cap: number): string[] => {
  const r = checkNeeds(raw, cap);
  if ('error' in r) throw new Error(r.error);
  if (r.needs.length) store.setSetting(key, r.needs);
  else store.deleteSetting(key);
  return r.needs;
};
/** A saved list read back: only the needs still of a known shape (a row written by hand can't place a turn wrongly). */
const read = (store: Pick<Store, 'getSetting'>, key: string): string[] => {
  const v = store.getSetting<unknown>(key);
  return Array.isArray(v) ? v.filter((n): n is string => typeof n === 'string' && needKind(n) !== null) : [];
};

/** A minion's own needs, beyond its scheme's (beside its `runs-on:<ticket>` row). */
export const ownNeeds = (store: Pick<Store, 'getSetting'>, ticketId: number) => read(store, OWN + ticketId);
/** Set a minion's own needs (an empty list clears them); throws on a bad one. N2's tools and the tests set them here. */
export const setOwnNeeds = (store: Rows, ticketId: number, needs: unknown) => save(store, OWN + ticketId, needs, MINION_NEEDS);
/** Its scheme's needs this one minion goes without: a Drop that need on N3's card (src/needs-wait.ts). */
export const waivedNeeds = (store: Pick<Store, 'getSetting'>, ticketId: number) => read(store, WAIVED + ticketId);
export const setWaivedNeeds = (store: Rows, ticketId: number, needs: unknown) => save(store, WAIVED + ticketId, needs, SCHEME_NEEDS);
/** A scheme's set needs, for every one of its turns. */
export const schemeSet = (store: Pick<Store, 'getSetting'>, projectId: number) => read(store, SCHEME + projectId);
export const setSchemeNeeds = (store: Rows, projectId: number, needs: unknown) => save(store, SCHEME + projectId, needs, SCHEME_NEEDS);

/** A place's last answer for one need, and when it was asked (ms). */
export interface Said {
  ok: boolean;
  at: number;
}
/** A place's answers, by need. */
export type Has = Record<string, Said>;

/** The newer answer of two for each need: a turn-start miss corrects a refresh's yes until the place answers again. */
export function newer(a: Has | null | undefined, b: Has | null | undefined): Has | null {
  if (!a || !b) return a ?? b ?? null;
  const out: Has = { ...a };
  for (const [n, s] of Object.entries(b)) if (!out[n] || s.at >= out[n].at) out[n] = s;
  return out;
}

/** Why a place can't run a turn with these needs. `never`: not until something there changes (a tool installed). */
export interface Lack {
  why: string;
  never?: true;
  /** What it said no to. */
  missing: string[];
  /** What it hasn't said. */
  unsaid: string[];
  /** It may have the folder, and this turn wouldn't see it: why, and the way out (noFolders). */
  sealed?: string;
}

export const words = (ns: readonly string[]) => (ns.length < 2 ? (ns[0] ?? '') : `${ns.slice(0, -1).join(', ')} and ${ns.at(-1)}`);

/**
 * Why a turn needing `needs` can't run where `has` was said, or null: it may. `needs` null: still being read (a scheme's
 * repo). `windows`: whether its scheme's lent Windows tools can serve it now (no place answers that). `mise`: an agent
 * from before the asked list says only this (#2456), which counts for `mise`. `unsaidOk`: a need not answered yet
 * doesn't keep it off (perigee: the turn-start check answers it at no Claude cost); elsewhere it waits for an answer.
 * `sealed`: why this turn sees none of the place's own folders (noFolders), so its yes to a /host path is a no here.
 */
export function lacks(needs: readonly string[] | null, has: Has | null | undefined, o: { windows?: boolean; mise?: boolean | null; unsaidOk?: boolean; sealed?: string | null } = {}): Lack | null {
  if (!needs) return { why: "Citadel is still reading which tools this scheme's repo needs", missing: [], unsaid: [] };
  const missing: string[] = [];
  const unsaid: string[] = [];
  let windows = false;
  let sealed = false;
  for (const n of needs) {
    if (n === 'windows') {
      windows = !o.windows;
      continue;
    }
    const ok = has?.[n]?.ok ?? (n === 'mise' && typeof o.mise === 'boolean' ? o.mise : undefined);
    if (ok === false) missing.push(n);
    else if (o.sealed && hostPath(n)) {
      missing.push(n);
      sealed = true;
    } else if (ok === undefined && !o.unsaidOk) unsaid.push(n);
  }
  if (missing.length) return { why: `it has no ${words(missing)}, which this minion needs${sealed ? `: ${o.sealed}` : ''}`, never: true, missing, unsaid, ...(sealed ? { sealed: o.sealed! } : {}) };
  if (windows) return { why: 'no Windows machine lent to its scheme can serve its Windows tools now', missing: ['windows'], unsaid };
  if (unsaid.length) return { why: `it hasn't said whether it has ${words(unsaid)}${has ? '' : ': its agent may need an update'}`, missing, unsaid };
  return null;
}

/** What a scheme's repo needs, from its files (#2456). */
export interface RepoNeeds {
  mise: boolean;
}

/** What the repo checked out at `dir` needs, from its files. Rejects when a file can't be looked at (not a plain "not there"). */
export async function repoNeeds(dir: string, look: (path: string) => Promise<unknown> = stat): Promise<RepoNeeds> {
  const missingFile = (err: unknown) => ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException)?.code ?? '');
  const found = await Promise.all(
    MISE_FILES.map((f) =>
      look(join(dir, f)).then(
        () => true,
        (err: unknown) => {
          if (missingFile(err)) return false;
          throw err;
        },
      ),
    ),
  );
  return { mise: found.includes(true) };
}

/** Each scheme's needs, read off the server's thread (the server's sync-calls rule) and again once NEEDS_MS old, the last read holding meanwhile; null until the first read is in. */
export class RepoNeedsCache {
  private seen = new Map<number, { needs: RepoNeeds; at: number }>();
  private looking = new Set<number>();
  private dirOf: (projectId: number) => string | null;
  private changed: () => void;
  private now: () => number;
  private read: (dir: string) => Promise<RepoNeeds>;

  /** `changed`: a scheme's first read is in, so a turn waiting on it may be placed now. */
  constructor(dirOf: (projectId: number) => string | null, o: { changed?: () => void; now?: () => number; read?: (dir: string) => Promise<RepoNeeds> } = {}) {
    this.dirOf = dirOf;
    this.changed = o.changed ?? (() => {});
    this.now = o.now ?? Date.now;
    this.read = o.read ?? repoNeeds;
  }

  get(projectId: number): RepoNeeds | null {
    const dir = this.dirOf(projectId);
    // A scheme with no checkout here has no files to need anything from.
    if (!dir) return { mise: false };
    const seen = this.seen.get(projectId);
    if ((!seen || this.now() - seen.at >= NEEDS_MS) && !this.looking.has(projectId)) {
      this.looking.add(projectId);
      void this.read(dir)
        // Unreadable: the last read holds, or the stricter rule, so nothing runs where it would fail.
        .catch(() => seen?.needs ?? { mise: true })
        .then((needs) => {
          this.seen.set(projectId, { needs, at: this.now() });
          this.looking.delete(projectId);
          if (!seen) this.changed();
        });
    }
    return seen?.needs ?? null;
  }
}

/** One place, as whereMet reads it. */
export interface PlaceSaid {
  name: string;
  /** Its own list where it differs (perigee's: MachineNeeds.atPerigee). */
  needs?: readonly string[];
  has: Has | null;
  /** Why it takes no turn now (off, away, busy), or null. */
  off: string | null;
  mise?: boolean | null;
  unsaidOk?: boolean;
  /** Why this minion's turns see none of its own folders (noFolders), or null. */
  sealed?: string | null;
}

/**
 * Where a minion's needs are met, place by place (section 7), for N2's replies and N3's card. `now`: a place meets them
 * and may take the turn; `later`: one meets them but is off or busy (not now); `none`: no place says yes to them all.
 */
export interface Met {
  met: 'now' | 'later' | 'none';
  text: string;
  /** The needs no place says yes to (N3's "waits: no machine has cargo"); empty when each is met somewhere, just not all in one place. */
  nobody: string[];
  /** A place that may have a folder it needs doesn't show it to this minion: why, and the way out. */
  sealed?: string;
  /** The first place that meets them all but can't take the turn now, and why. */
  waits: { name: string; off: string } | null;
  /** Each place's own words, for the Runs on dialog. ok: it has them all, null: it may take the turn but hasn't said about some, false: it lacks one. */
  places: { name: string; said: string; ok: boolean | null }[];
}

export function whereMet(needs: readonly string[], places: readonly PlaceSaid[], windows: boolean): Met {
  const each = places.map((p) => ({ p, lack: lacks(p.needs ?? needs, p.has, { windows, mise: p.mise, unsaidOk: p.unsaidOk, sealed: p.sealed }) }));
  const yes = each.filter((e) => !e.lack);
  const met = yes.some((e) => !e.p.off) ? 'now' : yes.length ? 'later' : 'none';
  // Perigee (unsaidOk) may take a turn on needs it hasn't answered: say so rather than "has it all".
  const unsaid = ({ p, lack }: (typeof each)[number]) => (lack || !p.unsaidOk ? [] : (p.needs ?? needs).filter((n) => n !== 'windows' && p.has?.[n] === undefined && !(n === 'mise' && typeof p.mise === 'boolean')));
  const line = (e: (typeof each)[number]) => {
    const { p, lack } = e;
    const open = unsaid(e);
    const all = open.length ? `hasn't said about ${words(open)}; its turn-start check asks` : 'has it all';
    const said = lack ? [lack.missing.length ? `no ${words(lack.missing)}${lack.sealed ? `: ${lack.sealed}` : ''}` : '', lack.unsaid.length ? `hasn't said about ${words(lack.unsaid)}` : ''].filter(Boolean).join(', ') : all;
    return p.off ? `${p.off}, last said ${lack || open.length ? said : 'it has it all'}` : said;
  };
  const says = (p: PlaceSaid, n: string) => !(p.needs ?? needs).includes(n) || !lacks([n], p.has, { windows, mise: p.mise, sealed: p.sealed });
  const later = yes.find((e) => e.p.off);
  const sealed = each.find((e) => e.lack?.sealed)?.lack?.sealed;
  // One place's words may hold a "; " themselves, so the dialog gets them as a list.
  const list = each.map((e) => ({ name: e.p.name, said: line(e), ok: e.lack ? false : unsaid(e).length ? null : true }));
  return {
    met,
    text: list.length ? list.map((l) => `${l.name}: ${l.said}`).join('; ') : 'no place may run its turns',
    nobody: needs.filter((n) => !places.some((p) => says(p, n))),
    ...(sealed ? { sealed } : {}),
    waits: met === 'later' && later?.p.off ? { name: later.p.name, off: later.p.off } : null,
    places: list,
  };
}

/** What the runner (src/runner.ts) asks of machine needs, set by server.ts. */
export interface RunnerNeeds {
  /** A minion's whole list (its scheme's and its own; no id: its scheme's alone); null while its scheme's repo is still read. */
  of(ticket: { id?: number; project_id: number }): string[] | null;
  /** Its list as perigee checks it (MachineNeeds.atPerigee). */
  atPerigee(ticket: Pick<Ticket, 'id' | 'project_id'>): string[] | null;
  /** Its own needs alone. */
  own(ticketId: number): string[];
  /** Perigee's answers in the box this person's turns run in there: the host, or their own Claude container. */
  home(person: number | null): { box: string; has: Has | null };
  /** A machine's answers (its agent's, a start miss recorded here where newer). */
  has(machineId: number): Has | null;
  /** Its scheme's lent Windows tools can serve this person's minion now. */
  windows(projectId: number, person: number | null): boolean;
  /** A turn-start check found `missing` lacking where its turn ran: perigee's `box`, or a machine. */
  missed(at: { machine: number } | { box: string }, missing: string[]): void;
  /** A minion's or scheme's needs were set: places are asked the new list, and the line looks again. */
  changed(): void;
}

/** Why perigee can't take this minion's turn now, for the turn line (MachineHost.home); null: it may, or it has no needs. */
export function perigeeLack(n: RunnerNeeds, ticket: Pick<Ticket, 'id' | 'project_id'>, person: () => number | null): { why: string; never?: true } | null {
  const needs = n.atPerigee(ticket);
  // No needs, or its scheme's repo still being read (milliseconds): perigee as before; the start check still asks.
  if (!needs?.length) return null;
  const who = person();
  const lack = lacks(needs, n.home(who).has, { windows: needs.includes('windows') && n.windows(ticket.project_id, who), unsaidOk: true });
  return lack && { why: `perigee: ${lack.why}`, ...(lack.never ? { never: true as const } : {}) };
}

/** whereMet for one minion: perigee in its person's box, then `machines` (theirs that may run it, `block` why not now). */
export function metWhere(n: RunnerNeeds, ticket: Pick<Ticket, 'id' | 'project_id'>, person: number | null, machines: readonly { id: number; name: string; block?: { why: string } | null; sealed?: string | null }[], perigee = true) {
  const needs = n.of(ticket);
  if (!needs) return null;
  const places: PlaceSaid[] = [...(perigee ? [{ name: 'perigee', needs: n.atPerigee(ticket) ?? needs, has: n.home(person).has, off: null, unsaidOk: true }] : []), ...machines.map((m) => ({ name: m.name, has: n.has(m.id), off: m.block?.why ?? null, mise: null, sealed: m.sealed }))];
  // windows() reads every machine's lend: only a minion that needs Windows pays for it.
  return whereMet(needs, places, needs.includes('windows') && n.windows(ticket.project_id, person));
}

/** The note a turn's start-check miss leaves in its chat. */
export function lackedNote(where: string, missing: readonly string[]): string {
  return `Its turn didn't start on ${where}: ${words(missing)} ${missing.length === 1 ? 'is' : 'are'} missing there now, which this minion needs. No Claude ran; the turn is back in line for a place that has ${missing.length === 1 ? 'it' : 'them'}.`;
}

/** The setting keys of minions with needs of their own: `needs:<ticket>`. */
export const ownNeedKeys = (store: Pick<Store, 'settingKeys'>) => store.settingKeys(OWN).flatMap((k) => (/^needs:\d+$/.test(k) ? [Number(k.slice(OWN.length))] : []));

export interface NeedsDeps {
  store: Pick<Store, 'getSetting' | 'setSetting' | 'deleteSetting' | 'settingKeys'> & { getTicket(id: number): Pick<Ticket, 'project_id' | 'status'> | undefined; listProjects(): readonly { id: number }[] };
  repo: Pick<RepoNeedsCache, 'get'>;
  now: () => number;
}

/** The asked list's memory is written at most this often per need: a declared need is stamped hourly, not on every look. */
const STAMP_MS = 3600_000;
/** The asked list is worked out again at most this often (workers sync every second). */
const ASK_MS = 15_000;

/** Every minion's and scheme's needs, and the list of needs places are asked about. */
export class MachineNeeds {
  private d: NeedsDeps;
  private last: { at: number; asked: Map<number, string[]> } | null = null;

  constructor(d: NeedsDeps) {
    this.d = d;
  }

  /** A scheme's needs: found from its repo, then its set list; null while its repo's first read is out. */
  scheme(projectId: number): string[] | null {
    const found = this.d.repo.get(projectId);
    if (!found) return null;
    return [...new Set([...(found.mise ? ['mise'] : []), ...schemeSet(this.d.store, projectId)])];
  }

  /** A minion's whole list: its scheme's (less those it was let off), then its own. No id: its scheme's alone (a Runs on pick for the scheme). */
  of(t: { id?: number; project_id: number }): string[] | null {
    const scheme = this.scheme(t.project_id);
    const waived = t.id === undefined ? [] : waivedNeeds(this.d.store, t.id);
    return scheme && [...new Set([...scheme.filter((n) => !waived.includes(n)), ...(t.id === undefined ? [] : ownNeeds(this.d.store, t.id))])];
  }

  /**
   * Its list as perigee checks it: the mise a repo's mise.toml implies is left out, unless the scheme or minion set it
   * too, as #2456 never held perigee's turns for it (its people's turn containers have none).
   */
  atPerigee(t: { id?: number; project_id: number }): string[] | null {
    const all = this.of(t);
    const set = (n: string) => schemeSet(this.d.store, t.project_id).includes(n) || (t.id !== undefined && ownNeeds(this.d.store, t.id).includes(n));
    return all && (this.d.repo.get(t.project_id)?.mise && !set('mise') ? all.filter((n) => n !== 'mise') : all);
  }

  /** The needs places are asked about, by scheme: those declared now, and those declared within ASKED_MS. Never `windows`. */
  asked(): Map<number, string[]> {
    const now = this.d.now();
    if (this.last && now - this.last.at < ASK_MS) return this.last.asked;
    const declared = new Map<string, number>();
    const add = (p: number, ns: readonly string[]) => ns.forEach((n) => n !== 'windows' && declared.set(`${p}:${n}`, now));
    for (const p of this.d.store.listProjects()) add(p.id, this.scheme(p.id) ?? []);
    for (const id of ownNeedKeys(this.d.store)) {
      const t = this.d.store.getTicket(id);
      // Only open minions' needs are asked: a closed one's row is left as it is.
      if (t && t.status !== 'closed') add(t.project_id, ownNeeds(this.d.store, id));
    }
    const kept = this.d.store.getSetting<Record<string, number>>(ASKED) ?? {};
    const next: Record<string, number> = {};
    let write = false;
    for (const [k, at] of Object.entries(kept)) {
      if (declared.has(k) && now - at >= STAMP_MS) write = true;
      else if (!declared.has(k) && now - at >= ASKED_MS) {
        write = true;
        continue;
      }
      next[k] = declared.has(k) && now - at >= STAMP_MS ? now : at;
    }
    for (const k of declared.keys()) if (!(k in next)) [next[k], write] = [now, true];
    if (write) this.d.store.setSetting(ASKED, next);
    const asked = new Map<number, string[]>();
    for (const k of Object.keys(next)) {
      const at = k.indexOf(':');
      const p = Number(k.slice(0, at));
      asked.set(p, [...(asked.get(p) ?? []), k.slice(at + 1)]);
    }
    this.last = { at: now, asked };
    return asked;
  }

  /** The needs one place is asked: those of the schemes `lent` says it runs turns of (all, for perigee), sorted. */
  askedOf(lent: (projectId: number) => boolean): string[] {
    return [...new Set([...this.asked()].flatMap(([p, ns]) => (lent(p) ? ns : [])))].sort();
  }

  /** The asked list changed (a need set): worked out again on the next look. */
  changed() {
    this.last = null;
  }
}

/** A box on perigee: the host's, or a person's own Claude container by name. */
export type PerigeeBox = 'host' | string;

/**
 * Perigee's answers, per box: the host's asked in a host turn's env (hostTurnEnv) at each refresh; a container's
 * learned from its turns' start checks and asked again at each refresh while it runs (`podman exec`). An unanswered
 * need doesn't keep a turn off perigee: its start check answers it, before any model call.
 */
export class PerigeeNeeds {
  private said = new Map<PerigeeBox, Has>();
  private asking = false;
  private at = -Infinity;
  private list = '';
  private o: {
    now: () => number;
    probe: (box: PerigeeBox, needs: string[]) => Promise<Record<string, boolean> | null>;
    changed: () => void;
  };

  /** `env`: a host turn's env as src/turn-launch.ts builds it (hostTurnEnv there), so the host is asked with a turn's PATH. */
  constructor(o: { env: () => Record<string, string>; changed: () => void; now?: () => number; probe?: PerigeeNeeds['o']['probe'] }) {
    this.o = { now: o.now ?? Date.now, probe: o.probe ?? ((box, needs) => probePerigee(box, needs, o.env)), changed: o.changed };
  }

  /** A box's answers; null: none yet (unsaid). */
  has(box: PerigeeBox): Has | null {
    return this.said.get(box) ?? null;
  }

  /** A turn-start check found these missing in `box`. */
  missed(box: PerigeeBox, missing: readonly string[]) {
    const now = this.o.now();
    this.said.set(box, { ...this.said.get(box), ...Object.fromEntries(missing.map((n) => [n, { ok: false, at: now }])) });
    this.o.changed();
  }

  /** Ask `asked` again when it changed or the last ask is NEEDS_MS old; off the thread, one ask at a time. */
  refresh(asked: string[]) {
    const list = asked.join('\n');
    if (this.asking || (list === this.list && this.o.now() - this.at < NEEDS_MS)) return;
    this.asking = true;
    this.list = list;
    const boxes: PerigeeBox[] = ['host', ...[...this.said.keys()].filter((b) => b !== 'host')];
    void Promise.all(
      boxes.map(async (box) => {
        const said = asked.length ? await this.o.probe(box, asked).catch(() => null) : {};
        if (!said) return;
        const now = this.o.now();
        this.said.set(box, { ...this.said.get(box), ...Object.fromEntries(Object.entries(said).map(([n, ok]) => [n, { ok, at: now }])) });
      }),
    ).finally(() => {
      this.asking = false;
      this.at = this.o.now();
      this.o.changed();
    });
  }
}

/** Ask perigee's `box`: the host in a host turn's env, a container by `podman exec` (null when it isn't running). */
function probePerigee(box: PerigeeBox, needs: string[], env: () => Record<string, string>): Promise<Record<string, boolean> | null> {
  if (box === 'host') return needsHere(needs, env());
  return new Promise((done) =>
    execFile('podman', ['exec', box, 'sh', '-c', NEEDS_SH, 'sh', ...needs], { timeout: 30_000 }, (err, out) => {
      const said = readAnswers(String(out ?? ''), needs);
      done(err && !Object.keys(said).length ? null : said);
    }),
  );
}
