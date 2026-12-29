// Urgent tags the server sets by itself (#1888): the minion fixing a red main, the one that starts after it, and the one
// whose deploy failed. At most two at a time (src/urgent.ts), each with its reason, and a person's choice wins. A CI alert, a
// "bug" label or a red nobody is fixing tags nothing.
import type { RedMark } from './ci-problems.ts';
import { UNNAMED } from './fast-mode.ts';
import type { Project, Store, Ticket } from './db.ts';
import { SERVER_FULL, type Urgent, type UrgentBy } from './urgent.ts';
import type { Chain } from './wake.ts';

/** A red main with a minion on it: `key` names the red for as long as it lasts, `run` its newest failure. */
export interface RedFix {
  key: string;
  ticket: number;
  run: string;
  /** What is red, for the reason: "tests.yml is red on main". */
  what: string;
  /** Its scheme. */
  project: number;
  /** A red pinned on a change (fast mode's ledger): the failing ids, which a refusal's output can name (#2704). */
  ids?: string[];
}

/** tools/deploy.sh's report says it restarted and didn't come up, not that it gave up before. */
export const restartFailed = (text: string) => /^Deploy of \S+ failed/.test(text);
/** A report of a restart that came up on the new version; a deployment with no restart says nothing of one that failed. */
export const restartWorked = (text: string) => /^Deployed \S+: the server restarted/.test(text);
/** And it goes to the minion whose commit is the tip, not one "and the newer commits" passed. */
export const ownRestartFailed = (text: string) => restartFailed(text) && !/ This restart was for your \S+ and the newer commits/.test(text);

/** Each scheme's red workflows with the open minion CI health names as the fix, and a fast-mode red's: the minion whose change it was pinned on.
 * `quick`: a scheme whose reds behind a quick train are pinned the same way (#2244), whatever its land mode. */
export function redFixes(store: Pick<Store, 'listProjects' | 'getSetting' | 'getTicketByNumber'>, fixTicket: (p: Project, mark: RedMark) => Ticket | null, fast: (projectId: number) => { ids: string[]; sha: string; n: number | null; at: number }[], quick: (projectId: number) => boolean = () => false): RedFix[] {
  const open = (t: Ticket | null | undefined, rest: Omit<RedFix, 'ticket'>) => (t && t.status !== 'closed' ? [{ ...rest, ticket: t.id }] : []);
  return store
    .listProjects()
    .flatMap((p) => [
      ...Object.entries(store.getSetting<Record<string, RedMark>>(`ci-health:red:${p.id}`) ?? {}).flatMap(([workflow, mark]) => open(fixTicket(p, mark), { key: `${p.id}:${workflow}`, project: p.id, run: String(mark.runs?.at(-1) ?? mark.run), what: `${mark.file ?? 'a workflow'} is red` })),
      ...(p.land_mode === 'fast' || quick(p.id) ? fast(p.id) : []).flatMap((r) => open(r.n === null ? null : store.getTicketByNumber(p.id, r.n), { key: `${p.id}:${r.sha}`, project: p.id, ids: r.ids, run: String(r.at), what: `${r.ids[0] ?? 'the suite'} is red` })),
    ]);
}

/** A minion that owns the fix of a red on main, as a refusal names it: its #N and title, what is red, and the ids pinned on it. */
export interface RedOwner {
  n: number;
  title: string;
  what: string;
  ids?: string[];
}

/**
 * The refusal mail's line on a red on main that another minion owns (#2704, from Peek Auras' Reliability 1.0 retro: the same
 * red was fixed two or three times over, as each refused minion fixed what it saw). `sure`: a failing id of this refusal is
 * one pinned on that owner; else the owner is only fixing some red on main, which may be the one that failed here. `n`:
 * the one owner to wait for, or null when there are several.
 * This is the rule's one home (src/rule-homes.ts, main-red-owned): other text points here rather than repeat it.
 */
export const MAIN_RED_OWNED = (owners: string, sure: boolean, n: number | null) => {
  return `${sure ? `Main's red, not yours: ${owners}.` : `Main has a red another minion is fixing: ${owners}. If what failed here is that red, it is not yours either.`} Don't fix it here, whatever the Kind line below says of it: its fix is theirs, and a second fix of the same red only collides with it. Fix only your own failures, if any. If that red is all that stopped this ship, hand it off again now with hand_off_land's \`when: {"live": "#${n ?? '<its owner>'}"}\`: it ships once their fix is live (or, with more work to do first, seal with wake_when_live on their fix's commit once it is on main).`;
};

/** The owners of the reds on main in `ticketId`'s scheme, as its refusal names them: not itself, nor a minion with no #N. */
export function redOwners(store: Pick<Store, 'getTicket'>, reds: RedFix[], ticketId: number): RedOwner[] {
  const scheme = store.getTicket(ticketId)?.project_id;
  return reds.flatMap((r) => {
    const o = r.project === scheme && r.ticket !== ticketId ? store.getTicket(r.ticket) : undefined;
    return o?.number != null ? [{ n: o.number, title: o.title, what: r.what, ...(r.ids ? { ids: r.ids } : {}) }] : [];
  });
}

/** A refusal on failing tests, or one saying main is red: what an unsure owner line is for (not a conflict or a parse error). */
const TEST_RED = /✖ |tests? failed|failed (in CI|again alone)|red on main|main's own tip|fails on main|red on \S+'s tip too/i;

/** The owner line for a refusal's `output`, from the owners of its scheme's reds on main (not the refused minion's own); null when none. */
export function mainRedOwnedLine(output: string, owners: RedOwner[]): string | null {
  // An id names a file or a test ("<file>::<test>"): it failed here when the output prints it whole, or prints both its
  // file and its test ("✖ <file> › <test>"); a file alone may be another test of it. A workflow-wide id ("CI",
  // "ci:<workflow>", "the check") would match every output, so it only ever makes the unsure line.
  const named = (id: string) => {
    const cargo = /^(?:ci:)?cargo:(.+)$/.exec(id)?.[1];
    if (cargo) return ['', ' - should panic', ' - compile', ' - compile fail'].some((how) => output.includes(`test ${cargo}${how} ... FAILED`));
    if (UNNAMED.includes(id) || /^ci:/i.test(id)) return false;
    const [file, test] = id.split('::', 2);
    return output.includes(id) || (!!test && output.includes(file) && output.includes(test));
  };
  const byN = new Map<number, { o: RedOwner; hit: string[] }>();
  for (const o of owners) {
    const e = byN.get(o.n) ?? byN.set(o.n, { o, hit: [] }).get(o.n)!;
    e.hit.push(...(o.ids ?? []).filter(named));
  }
  const sure = [...byN.values()].filter((e) => e.hit.length);
  const who = (e: { o: RedOwner }) => `#${e.o.n} (${e.o.title})`;
  const one = (es: { o: RedOwner }[]) => (es.length === 1 ? es[0].o.n : null);
  if (sure.length) return MAIN_RED_OWNED(sure.map((e) => `${[...new Set(e.hit)].map((id) => `\`${id}\``).join(', ')} failed here and fails on main, and ${who(e)} owns its fix`).join('; '), true, one(sure));
  if (!byN.size || !TEST_RED.test(output)) return null;
  const all = [...byN.values()];
  return MAIN_RED_OWNED(all.map((e) => `${e.o.what}, ${who(e)} is fixing it`).join('; '), false, one(all));
}

export interface UrgentFixesDeps {
  store: Pick<Store, 'getTicket' | 'getSetting' | 'setSetting'>;
  urgent: Urgent;
  from: string;
  reds: () => RedFix[];
  chains: () => Chain[];
}

/** Red → the fix tagged for it and the newest failure then, so one that shipped isn't tagged again while its re-run goes. */
const TAGGED = 'urgent-reds';
const red = (key: string) => `red:${key}`;

export class UrgentFixes {
  private d: UrgentFixesDeps;
  /** A failed deploy whose minion found no place: tried again until a good deploy. shortcut: in memory, so a restart forgets it. */
  private unplaced = new Map<string, { ticket: number; reason: string }>();

  constructor(d: UrgentFixesDeps) {
    this.d = d;
  }

  tick() {
    const { store, urgent } = this.d;
    const reds = this.d.reds();
    const all = this.d.chains();
    const chains = all.filter((c) => !c.held);
    // Its red is green again or another minion has it now; or its chain was held or set behind another before it started.
    urgent.passed((m) => {
      if (m.cause?.startsWith('red:')) return !reds.some((r) => red(r.key) === m.cause && r.ticket === m.ticket);
      const c = m.cause?.startsWith('after:') && all.find((o) => o.ticket === m.ticket);
      return !!c && (!!c.held || `after:${c.after}` !== m.cause);
    });
    for (const [cause, w] of this.unplaced) if (this.tag(w.ticket, cause, w.reason)) this.unplaced.delete(cause);
    const was = store.getSetting<Record<string, { ticket: number; run: string }>>(TAGGED) ?? {};
    const tagged: typeof was = {};
    for (const r of reds) {
      const again = was[r.key]?.ticket === r.ticket && was[r.key].run === r.run && !urgent.get(r.ticket);
      if (again || this.tag(r.ticket, red(r.key), `Fixing main: ${r.what}`, true)) tagged[r.key] = { ticket: r.ticket, run: r.run };
    }
    if (JSON.stringify(tagged) !== JSON.stringify(was)) store.setSetting(TAGGED, tagged);
    for (const r of reds) if (tagged[r.key]) this.followers(r.ticket, chains, new Set([r.ticket]));
  }

  /** The minions chained behind a fix, the nearest first: tagged until they ship, since the red clears as they start. */
  private followers(lead: number, chains: Chain[], seen: Set<number>) {
    const n = this.d.store.getTicket(lead)?.number;
    const behind = chains.filter((c) => c.after === lead && !seen.has(c.ticket));
    for (const c of behind) {
      seen.add(c.ticket);
      this.tag(c.ticket, `after:${lead}`, `Starts after #${n}, which is fixing main`);
    }
    for (const c of behind) this.followers(c.ticket, chains, seen);
  }

  /** Whether it is Urgent now, by this or anyone. `over`: a follow-up gives up its place for it when both are taken. */
  private tag(ticketId: number, cause: string, reason: string, over = false): boolean {
    const t = this.d.store.getTicket(ticketId);
    if (!t || t.status === 'closed' || t.kind === 'coordinator') return false;
    const how: UrgentBy = { kind: 'server', by: this.d.from, reason, cause };
    const { urgent } = this.d;
    if (urgent.get(ticketId)) return true;
    const why = urgent.set(ticketId, how);
    const last = over && why === SERVER_FULL && urgent.list().findLast((m) => m.kind === 'server' && m.cause?.startsWith('after:'));
    if (!last) return why === null;
    urgent.passed((m) => m.ticket === last.ticket);
    return urgent.set(ticketId, how) === null;
  }

  /** A deploy ended: one that failed or rolled back tags the minion that ran it (null: nobody's) in place of an earlier failure's; the next good one takes it off. */
  deployEnded(name: string, ticketId: number | null, ok: boolean, reason: string) {
    const cause = `deploy:${name}`;
    if (!ok && ticketId === null) return;
    this.unplaced.delete(cause);
    this.d.urgent.passed((m) => m.cause === cause && (ok || m.ticket !== ticketId));
    if (!ok && ticketId !== null && !this.tag(ticketId, cause, reason)) this.unplaced.set(cause, { ticket: ticketId, reason });
  }

  /**
   * tools/deploy.sh's report of this app's own restart, to each minion in it. Only one that restarted and didn't come up
   * tags, not one that gave up before; and of its minions the one whose commit is the tip, not those "and the newer commits" passed.
   */
  deployReported(app: string, ticketId: number, ok: boolean, text: string) {
    if (ok || ownRestartFailed(text)) this.deployEnded(app, ticketId, ok, `Its deploy of ${app} failed`);
  }
}
