// What needs a person, what's stuck and what's moving, per scheme (#2352, from #2344's picked take B, "A strip on top of
// every page", and "One dot per scheme: Yes", Cara 2026-11-28). One list of items built from facts the readout pages
// already have: the release waits (#2339), CI's open problems, the runner pool's
// pauses and queue, the Status verdicts and the machines' role states (#2341's demand). Each scheme's one dot and word
// come from it, so no two pages disagree. Pure: src/routes/attention.ts gathers the facts. Notes and free text never
// make an item (#2335, "Facts beat notes").
import type { Problem } from './ci-problems.ts';
import type { Role } from './machine-roles.ts';
import type { Next, Target } from './releases.ts';
import type { Verdict as StatusVerdict } from './status-page.ts';
import { blocked, ciPage, itself, type WaitsOn } from './waits-on.ts';

/**
 * you: a person is named and nothing moves until they act. stuck: it won't move by itself and nobody is on it, or a
 * pause holds it. moving: it frees by itself. quiet: a failure that blocks nothing; it never counts toward a dot.
 */
export type Group = 'you' | 'stuck' | 'moving' | 'quiet';
export type Page = 'releases' | 'ci' | 'status' | 'machines';
export type Action = { label: string; href: string } | { label: string; post: string; body: Record<string, unknown> };

export interface Item {
  /** Stable across reads: a fixed item turns green at once while its request runs, then is gone. */
  id: string;
  scheme: number;
  group: Group;
  /** What it is, in a line: "Server: its CI failed on main". */
  what: string;
  waitsOn: WaitsOn;
  /** The pages whose strip shows it. */
  pages: Page[];
  action?: Action;
  /** What else the action does: "also lets Theory of Crafting back on". */
  alt?: string;
  /** When a moving one should be done, ms. */
  eta?: number | null;
}

/** A scheme's one dot: its tone, and the word every list row and pill shows beside it. */
export interface Verdict {
  tone: 'you' | 'stuck' | 'moving' | 'clear';
  word: string;
}

export interface Facts {
  schemes: { id: number; name: string }[];
  /** Each release target's next release (src/releases.ts view), only the fields read here. */
  releases: { target: Pick<Target, 'id' | 'projectId' | 'name'>; next: Pick<Next, 'since' | 'text' | 'eta' | 'waitsOn'> | null }[];
  /** CI's open problems per scheme (src/ci-health.ts snapshot). */
  ci: { scheme: number; problems: Problem[] }[];
  /** Status verdicts with the scheme they belong to: each app's, and the server's on the scheme that ships it. */
  /** `target` is what Investigate names (citadel, app:<name>); `fixing` the tiles an open minion is on. */
  status: { scheme: number; name: string; target: string; verdict: StatusVerdict; fixing: string[] }[];
  /** Machines that hold CI: the pool's pause (P4) or Pause all with CI among the roles it switched off. */
  pauses: { machine: number; name: string; by: string | null; words: string; kind: 'ci' | 'all'; schemes: number[]; manages: boolean }[];
  /**
   * The runner pool's jobs that wait with no machine to start on, each with the paused machines that hold it: set only when
   * every machine lending its scheme CI is paused or off, so a job waiting for room on a busy one isn't blamed on a pause.
   * shortcut: a pool scheme's only, since a pause doesn't hold standing runners yet; take theirs too once #2342 ships.
   */
  waiting: { scheme: number; since: number; ship: boolean; heldBy: number[] }[];
  /** Failed ship tries of the last 12 hours not shipped, tried again or closed (the Releases dot's, #1423): its minion fixing it, or idle. */
  failedTries: { scheme: number; target: string; minion: number | null; title: string; kind: string; at: number; fixing: boolean }[];
  /**
   * Each machine's roles that are on but can't do their work, per scheme they serve: `blocks` from demand(), `failed` a set
   * up that failed, `setting` a Set up running now, `manages` whether the viewer may press Set up (its owner),
   * `run` the id of the role's last run.
   */
  machines: { machine: number; name: string; role: Role; roleName: string; schemes: number[]; blocks: boolean; failed: boolean; setting?: boolean; manages?: boolean; run?: string | null; why?: string | null }[];
  /** The viewer's own workers that are on and here with a Claude sign-in to make (src/worker-join.ts signInTrouble): the accounts `expired` there, and those it `works` with, none when no turn of theirs starts there. */
  signIns: { machine: number; name: string; schemes: number[]; expired: number[]; works: number[] }[];
  now: number;
}

const GROUP_OF: Record<WaitsOn['on'], Group> = { person: 'you', machine: 'stuck', blocked: 'stuck', rest: 'quiet', minion: 'moving', self: 'moving', runner: 'moving' };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const listOf = (names: string[]) => (names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
/** A person's Claude accounts by number: "account 1", "accounts 1 and 2". */
const accounts = (ns: number[]) => `account${ns.length === 1 ? '' : 's'} ${listOf(ns.map(String))}`;
const actionOf = (w: WaitsOn): Action | undefined => (w.card ? { label: 'Open the card', href: w.card } : w.page);

/** Every item of the schemes in `facts`, the ones that need a person first, then stuck, moving and quiet, oldest first in each. */
export function attentionItems(f: Facts): Item[] {
  const name = (id: number) => f.schemes.find((s) => s.id === id)?.name ?? `Scheme ${id}`;
  const shown = new Set(f.schemes.map((s) => s.id));
  const items: Item[] = [];

  // A pause that holds waiting CI jobs: one stuck item per scheme it holds, its Resume naming the others it lets back on.
  const held = new Map<number, Item>();
  for (const p of f.pauses) {
    const holds = p.schemes.filter((s) => f.waiting.some((j) => j.scheme === s && j.heldBy.includes(p.machine)));
    for (const s of holds.filter((s) => shown.has(s))) {
      const jobs = f.waiting.filter((j) => j.scheme === s && j.heldBy.includes(p.machine));
      const since = Math.min(...jobs.map((j) => j.since));
      const others = holds.filter((o) => o !== s && shown.has(o)).map(name); // a scheme the viewer can't see stays unnamed
      const resume = p.kind === 'ci' ? { post: `api/machines/${p.machine}/ci-pause`, body: { for: null } } : { post: `api/machines/${p.machine}/pause`, body: { pause: false } };
      const item: Item = {
        id: `pause:${p.machine}:${s}`,
        scheme: s,
        group: 'stuck',
        what: `${plural(jobs.length, 'CI job')} wait${jobs.length === 1 ? 's' : ''}: ${p.name} is paused ${p.words}`,
        waitsOn: {
          on: 'machine',
          who: p.name,
          since,
          chip: `Waits on ${p.name}`,
          why: `${p.name} is paused ${p.words}${p.by ? ` by ${p.by}` : ''}, and ${jobs.length === 1 ? 'its CI job has' : 'its CI jobs have'} nowhere else to start`,
          next: p.manages ? `Resume ${p.name}` : `${p.by ?? 'Its owner'} resumes ${p.name}`,
          page: { label: 'Machines', href: `#/p/${s}/machines` },
          blocks: jobs.some((j) => j.ship) ? 'the next release' : plural(jobs.length, 'CI job'),
        },
        pages: ['ci', 'machines', ...(jobs.some((j) => j.ship) ? (['releases'] as const) : [])],
        ...(p.manages && { action: { label: 'Resume', ...resume } }),
        ...(others.length && { alt: `also lets ${listOf(others)} back on` }),
      };
      held.set(s, item);
      items.push(item);
    }
  }

  for (const { target: t, next } of f.releases) {
    if (!next || !shown.has(t.projectId)) continue;
    const w = next.waitsOn ?? itself(next.text, next.since, 'On its way', 'it goes live by itself');
    // A release whose CI waits for a runner a pause holds is that pause's item: Resume is what moves it.
    const pause = w.on === 'runner' ? held.get(t.projectId) : undefined;
    if (pause) {
      if (!pause.pages.includes('releases')) pause.pages.push('releases');
      pause.waitsOn = { ...pause.waitsOn, blocks: 'the next release' };
      continue;
    }
    items.push({ id: `release:${t.projectId}:${t.id}`, scheme: t.projectId, group: GROUP_OF[w.on], what: `${t.name}: ${next.text}`, waitsOn: w, pages: ['releases'], ...(actionOf(w) && { action: actionOf(w) }), ...(next.eta != null && { eta: next.eta }) });
  }

  // A failed ship try with its minion idle is stuck; one its minion is fixing moves.
  for (const t of f.failedTries) {
    if (!shown.has(t.scheme)) continue;
    const who = t.minion != null ? `#${t.minion}` : 'Its minion';
    const why = `${who}'s ship failed (${t.kind}) and it hasn't shipped since`;
    items.push({
      id: `try:${t.scheme}:${t.target}:${t.minion ?? t.at}`,
      scheme: t.scheme,
      group: t.fixing ? 'moving' : 'stuck',
      what: `${who} ${t.title}: its ship failed (${t.kind})`,
      waitsOn: t.fixing
        ? { on: 'minion', who, since: t.at, chip: `${who} is fixing it`, why, next: `Nothing to do: ${who} fixes it and ships again` }
        : blocked(why, t.at, 'Ship failed', `Nudge ${who} or close it`, t.minion != null ? { label: `open ${who}`, href: `#/p/${t.scheme}/t/${t.minion}` } : undefined, 'its change'),
      pages: ['releases'],
      ...(t.minion != null && { action: { label: `Open ${who}`, href: `#/p/${t.scheme}/t/${t.minion}` } }),
    });
  }

  // A Ship It go is not here: it stays in its minion's chat and the Needs-you list, not on Releases (Cara, 2026-11-29).

  for (const { scheme, problems } of f.ci) {
    if (!shown.has(scheme)) continue;
    for (const x of problems) {
      const what = x.plain?.what ?? x.title.replace(/^CI: /, '');
      const since = x.since ?? f.now;
      const page = x.link ? { label: x.link.label, href: x.link.href } : ciPage(scheme);
      // A red or a slow land holds up deploys too: the Releases strip shows it.
      const pages: Page[] = x.key.startsWith('red:') || x.key === 'land:slow' ? ['ci', 'releases'] : ['ci'];
      const fixer = x.fixMinion && !x.fixMinion.closed ? `#${x.fixMinion.number}` : null;
      // Quiet while its Taskmaster, woken at once, gets someone on it; it rings at `held` (or noFix.ringsAt) if still open (#1662).
      const ringsAt = x.quiet ? (x.held ?? (x.noFix && !x.noFix.late ? x.noFix.ringsAt : null)) : null;
      let item: Omit<Item, 'id' | 'scheme' | 'what' | 'pages'>;
      if (fixer) item = { group: 'moving', waitsOn: { on: 'minion', who: fixer, since, chip: `${fixer} is fixing it`, why: x.why ?? what, next: `Nothing to do: ${fixer} fixes it`, page } };
      else if (ringsAt != null) item = { group: 'moving', eta: ringsAt, waitsOn: { on: 'minion', who: 'Taskmaster', since, chip: 'The Taskmaster is on it', why: x.why ?? what, next: 'Nothing to do yet: it asks for a person if nobody is on it soon', page } };
      else if (x.quiet) item = { group: 'quiet', waitsOn: { on: 'rest', who: null, since, chip: 'Blocks nothing', why: x.why ?? what, next: x.plain?.next ?? 'Nothing to do', page } };
      else item = { group: 'stuck', waitsOn: blocked(x.why ?? what, since, 'Nobody on it', x.plain?.next ?? x.fix ?? 'Start a fix minion', page, pages.includes('releases') ? 'the next release' : 'CI') };
      // A red nobody is on starts its fix minion from the strip, as its row's Investigate does (#1491).
      const workflow = x.key.startsWith('red:') ? Number(x.key.slice(4)) : NaN;
      const investigate = item.group === 'stuck' && Number.isInteger(workflow) ? { label: 'Investigate', post: `api/projects/${scheme}/ci/investigate`, body: { workflow } } : null;
      items.push({ id: `ci:${scheme}:${x.key}`, scheme, what, pages, ...item, ...(investigate ? { action: investigate } : item.waitsOn.page && { action: item.waitsOn.page }) });
    }
  }

  // Each Status reading that rings is an item of its own (#2354; Cara, 2026-11-28: "keep the rest minimized with summaries"): bad with
  // nobody on it is stuck, with Investigate to press; a minion on its tile moves it; a warning blocks nothing. CI's reading is the CI
  // page's (its reds are items there), so Status leaves it out.
  for (const s of f.status) {
    if (!shown.has(s.scheme) || s.verdict.tone === 'ok') continue;
    // Status readings show only on the Status page's own strip, so they link nowhere: Investigate is the one thing to press.
    // One item per tile: two failed services are one Services reading.
    const byTile = new Map<string, { tone: string; reasons: string[] }>();
    s.verdict.reasons.forEach((r, k) => {
      const tile = s.verdict.tiles[k] ?? 'status';
      if (tile === 'ci') return;
      const t = byTile.get(tile) ?? { tone: s.verdict.tones?.[k] ?? s.verdict.tone, reasons: [] };
      t.reasons.push(r);
      byTile.set(tile, t);
    });
    for (const [tile, { tone, reasons }] of byTile) {
      const why = reasons.join('; ');
      const group: Group = tone === 'warn' ? 'quiet' : s.fixing.includes(tile) ? 'moving' : 'stuck';
      const waitsOn: WaitsOn =
        group === 'stuck'
          ? blocked(why, f.now, 'Nobody on it', 'Press Investigate: it sends the reading to your Taskmaster', undefined, s.name)
          : group === 'moving'
            ? { on: 'minion', who: null, since: f.now, chip: 'A minion is on it', why, next: 'Nothing to do: a minion is looking' }
            : { on: 'rest', who: null, since: f.now, chip: 'Worth a look', why, next: 'Nothing to do now' };
      const investigate = { label: 'Investigate', post: 'api/status/investigate', body: { target: s.target, tile, title: `${s.name} ${tile}`.slice(0, 60), value: reasons[0].slice(0, 200), reasons: reasons.slice(0, 10) } };
      items.push({ id: `status:${s.scheme}:${s.target}:${tile}`, scheme: s.scheme, group, what: `${s.name}: ${reasons[0]}`, waitsOn, pages: ['status'], ...(group === 'stuck' && { action: investigate }) });
    }
  }

  // A role that can't do the work waiting for it is stuck; one whose set up failed with nothing asked of it is quiet (#2341).
  // Its fix is the role card's own Set up (#2400); while one runs, it moves.
  for (const m of f.machines) {
    if (!m.blocks && !m.failed) continue;
    for (const s of m.schemes.filter((x) => shown.has(x))) {
      const page = { label: 'Machines', href: `#/p/${s}/machines/${m.name}` };
      const why = m.failed ? `${m.roleName} set up failed on ${m.name}` : `${m.name} can't do ${m.roleName} yet`;
      // Its last run is in the id, so a Set up pressed here that then fails is a new item, not one the strip holds as done.
      const id = `machine:${m.machine}:${m.role}:${s}${m.run ? `:${m.run}` : ''}`;
      // What waits, in words: GPU jobs and builds are the only work a role is asked for (Machines.demand).
      const work = m.role === 'gpu' ? 'GPU jobs' : m.role === 'builds' ? 'Builds' : `${m.roleName} jobs`;
      if (m.setting) {
        items.push({ id, scheme: s, group: 'moving', what: `Setting up ${m.roleName} on ${m.name}`, waitsOn: { on: 'self', who: m.name, since: f.now, chip: 'Setting up', why: `Setting up ${m.roleName} on ${m.name}`, next: 'Nothing to do: it says here if it fails', page }, pages: ['machines'], action: page });
        continue;
      }
      const setUp = m.failed ? 'Set up again' : 'Set up';
      // Its owner's own minions wait on it, so it is theirs to act on. One item over its retests, so none comes back each hour (#3087).
      if (m.role === 'turns' && m.failed && m.manages) {
        items.push({
          id: `machine:${m.machine}:turns:${s}`,
          scheme: s,
          group: 'you',
          what: `${m.name} gets no minion turns: its last set-up or self-test failed`,
          waitsOn: { on: 'person', who: null, since: f.now, chip: 'Needs a look', why: `${m.why ? `${m.why.replace(/\.$/, '')}. ` : ''}Your turns run elsewhere until it passes`, next: `Press ${setUp}: with its worker connected, that only runs the self-test`, page },
          pages: ['machines'],
          action: { label: setUp, post: `api/machines/${m.machine}/roles/turns/setup`, body: { kind: 'setup' } },
        });
        continue;
      }
      items.push({
        id,
        scheme: s,
        group: m.blocks ? 'stuck' : 'quiet',
        what: m.blocks ? `${work} wait: ${why}` : why,
        waitsOn: m.blocks
          ? { ...blocked(why, f.now, `Waits on ${m.name}`, m.manages ? `Press ${setUp}` : `Its owner sets up ${m.roleName} on ${m.name}`, page, work), on: 'machine', who: m.name }
          : { on: 'rest', who: null, since: f.now, chip: 'Blocks nothing', why: `${why}, and nothing waits for it`, next: 'Nothing to do until a job needs it', page },
        pages: ['machines'],
        action: m.manages ? { label: setUp, post: `api/machines/${m.machine}/roles/${m.role}/setup`, body: { kind: 'setup' } } : page,
      });
    }
  }

  // A worker of the viewer's own that is signed out of Claude, or whose sign-in expired: only they can sign in. An expired
  // one is listed until it is made again, also once its card (src/login-notices.ts) is put away; nothing here pings.
  for (const w of f.signIns) {
    const lost = w.expired.length ? `${w.name}'s sign-in to your Claude ${accounts(w.expired)} expired` : '';
    const what = !lost ? `${w.name} needs a Claude sign-in: no minion turn of yours starts there` : w.works.length ? `${lost}: ${accounts(w.works)} ${w.works.length === 1 ? 'is' : 'are'} still signed in there` : `${lost}: no minion turn of yours starts there`;
    const why = !lost ? `${w.name}'s worker is signed out of Claude, so your turns run elsewhere` : `${lost}, so your turns ${w.works.length ? 'there no longer use it' : 'run elsewhere'}`;
    for (const s of w.schemes.filter((x) => shown.has(x))) {
      const href = `#/p/${s}/machines/${w.name}${lost ? `/signin/${w.expired[0]}` : ''}`;
      items.push({
        id: `signin:${w.machine}:${s}`,
        scheme: s,
        group: 'you',
        what,
        waitsOn: { on: 'person', who: null, since: f.now, chip: 'Needs your sign-in', why, next: lost ? `Sign in again from ${w.name}'s row` : `Sign in to Claude on ${w.name} itself` },
        pages: ['machines'],
        action: { label: 'Sign in', href },
      });
    }
  }

  const order: Group[] = ['you', 'stuck', 'moving', 'quiet'];
  return items.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group) || a.waitsOn.since - b.waitsOn.since);
}

/** One scheme's dot from its items (or the items of a page, or of every scheme): quiet ones never count. */
export function verdictOf(items: Item[]): Verdict {
  const you = items.filter((i) => i.group === 'you');
  const stuck = items.filter((i) => i.group === 'stuck').length;
  const moving = items.filter((i) => i.group === 'moving').length;
  const youWord = !you.length ? '' : you.length === 1 ? 'needs you' : `${you.length} need you`;
  const words = [youWord, stuck ? `${stuck} stuck` : ''].filter(Boolean);
  // Red for stuck, since nobody is on it; amber keeps its meaning, a person must answer.
  if (stuck) return { tone: 'stuck', word: words.join(' · ') };
  if (you.length) return { tone: 'you', word: youWord };
  if (moving) return { tone: 'moving', word: `${moving} moving` };
  return { tone: 'clear', word: 'all clear' };
}

const PAGES: Page[] = ['releases', 'ci', 'status', 'machines'];

/**
 * GET /api/attention's answer: the items, each scheme's verdict by id, the verdict of all of them (the All schemes row),
 * and each page's across every scheme (the sidebar's Releases, CI and Status pills).
 */
export function attention(f: Facts): { items: Item[]; verdicts: Record<number, Verdict>; all: Verdict; pages: Record<Page, Verdict> } {
  const items = attentionItems(f);
  return {
    items,
    verdicts: Object.fromEntries(f.schemes.map((s) => [s.id, verdictOf(items.filter((i) => i.scheme === s.id))])),
    all: verdictOf(items),
    pages: Object.fromEntries(PAGES.map((p) => [p, verdictOf(items.filter((i) => i.pages.includes(p)))])) as Record<Page, Verdict>,
  };
}
