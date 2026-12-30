// A pick on a card starts the minion (#2050; Josh, 2026-11-25, picked "Start" on #2031's choices page; docs/adr/0038).
// A minion's ask_question option can carry `start`: the handoff it starts from and its title, type, model and effort. A
// person's plain pick makes that minion with no Taskmaster turn, through the Taskmaster's own create path (createMinion:
// the duplicate-handoff check, the start card over START_CARD_USD, the worker pool), as the person who picked. A pick that comes with
// typed words or a picture starts nothing: the words may change the brief, so the card's owner is woken, as before.
// Every scheme's cards get this. Choices pages don't yet: their Send still goes to the minion, which passes the picks on.
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import type { Session } from './auth.ts';
import { workLines } from './branch.ts';
import { tellTaskmaster } from './ci-armed.ts';
import { handoffBrief } from './cloud-pool.ts';
import { gitOut } from './git.ts';
import { buildOwnerKey, EFFORTS, MODELS, type Ticket } from './db.ts';
import { buildNumber, HttpError, oneOf, str, type App } from './http.ts';
import { money, START_CARD_USD, startHoldKey } from './minion-budget.ts';
import { createMinion } from './minion-create.ts';
import { thrown } from './thrown.ts';
import { cleanMachineNames, namedTools, offeredMachineNames } from './turn-tools.ts';
import { projectSharedDir } from './workspace.ts';
import { TIERS, tierLabel } from '../public/model-table.js';

/** An option's start, as stored on the card once cleanStart has checked it. `handoff` is its path in the shared folder. */
export interface CardStart {
  handoff: string;
  title: string;
  type: string;
  model?: string;
  effort?: string;
  start_after?: number;
  build?: number;
  /** A sibling option on the same card this one waits for: its label when written, its handoff once the card is posted. */
  after?: string;
  /** With `after`: wait until the sibling is live (default) or merged. */
  when?: 'live' | 'merged';
  /** The machines and server tools its minion has from its first turn, as create_ticket's `machines`. */
  machines?: string[];
}

/** The handoff's path inside the scheme's shared folder (the folder's own spelling, not a link's target), or why not. */
async function handoffPath(shared: string, raw: string, where = ''): Promise<string> {
  // The duplicate check and the brief's cost line read a handoff's path out of the brief's text, which ends a path at a space or quote.
  if (/[\s`'"()<>[\]]/.test(raw)) throw new HttpError(400, `${where}start.handoff ${raw}: rename the file without spaces, quotes or brackets, so its brief can name it`);
  const abs = isAbsolute(raw) ? raw : join(shared, raw);
  let real: string;
  let root: string;
  try {
    real = await realpath(abs);
    root = await realpath(shared);
  } catch {
    throw new HttpError(400, `${where}start.handoff ${raw} does not exist: write the handoff first, then post the card`);
  }
  if (!real.startsWith(`${root}/`) || !real.endsWith('.md') || !(await stat(real)).isFile()) throw new HttpError(400, `${where}start.handoff must be a .md file in this scheme's shared folder (${shared}), not ${raw}`);
  return join(shared, relative(root, real));
}

/** Check an option's `start` when the card is posted, so a bad one is refused to its author rather than at the pick. */
export async function cleanStart(app: App, projectId: number, raw: unknown, where: string): Promise<CardStart> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, `${where} start must be an object: { handoff, title, type, model?, effort?, start_after?, build?, after?, when?, machines? }`);
  const s = raw as Record<string, unknown>;
  const handoff = await handoffPath(projectSharedDir(app.dataDir, projectId), str(s.handoff, `${where} start.handoff`, 1000), `${where} `);
  const title = str(s.title, `${where} start.title`, 120);
  const type = str(s.type, `${where} start.type`, 40);
  try {
    if (!app.store.props.check(projectId, { type }).type?.length) throw new Error(`${type} is not a type here`);
  } catch (err) {
    throw new HttpError(400, `${where} start.type: ${thrown(err).message}`);
  }
  // Checked against the model table: a tier it names (TIERS), both or neither; left out, the table's pick for its type (pickFor).
  const model = oneOf(s.model ?? null, MODELS, `${where} start.model`);
  const effort = oneOf(s.effort ?? null, EFFORTS, `${where} start.effort`);
  if (model || effort) {
    if (!TIERS.some((t) => t.model === model && t.effort === effort))
      throw new HttpError(400, `${where} start: ${model ?? '(no model)'} at ${effort ?? '(no effort)'} isn't a tier of the model table. Give a tier's model and effort (${[...new Set(TIERS.map((t) => tierLabel(t.model, t.effort)))].join(', ')}), or leave both out for the table's pick for its type`);
  }
  if (s.start_after != null && !(Number.isInteger(s.start_after) && (s.start_after as number) > 0)) throw new HttpError(400, `${where} start.start_after must be a minion number`);
  const build = s.build == null ? null : buildNumber(s.build);
  const after = s.after == null ? null : str(s.after, `${where} start.after`, 1000);
  const when = oneOf(s.when ?? null, ['live', 'merged'], `${where} start.when`) as 'live' | 'merged' | null;
  if (when && !after) throw new HttpError(400, `${where} start.when needs start.after`);
  if (after && s.start_after != null) throw new HttpError(400, `${where} start: give start_after (a minion that exists) or after (a sibling option), not both`);
  // Only what is lent to the scheme now (create_ticket also takes a machine not lent yet), so the first turn has it.
  let machines: string[] = [];
  try {
    if (s.machines != null) machines = namedTools(cleanMachineNames(s.machines, offeredMachineNames(app.store, projectId)));
  } catch (err) {
    throw new HttpError(400, `${where} start.machines: ${thrown(err).message}`);
  }
  return { handoff, title, type, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(s.start_after != null ? { start_after: s.start_after as number } : {}), ...(build ? { build } : {}), ...(after ? { after } : {}), ...(when ? { when } : {}), ...(machines.length ? { machines } : {}) };
}

/**
 * What a card with starts may be, and its `stay_open`: why its minion carries on after a pick that starts everything, shown on
 * the card (Cara, 2026-12-30: "Yes, let it say so"). A start is a minion's plain card: a Taskmaster starts its own with create_ticket.
 */
export function cleanStayOpen(raw: unknown, questions: { options: { start?: CardStart }[] }[], plain: boolean): string | null {
  const starts = questions.some((q) => q.options.some((o) => o.start));
  if (starts && !plain) throw new HttpError(400, "start goes on a minion's own question card, not a ship card or a Taskmaster's (a Taskmaster starts minions with create_ticket)");
  if (raw == null) return null;
  if (!starts) throw new HttpError(400, 'stay_open goes on a card whose options carry a start: no other pick closes you');
  return str(raw, 'stay_open', 160);
}

/** Once every option is cleaned: turn each `after` (a sibling's label or handoff) into that sibling's handoff, refusing an unknown sibling, itself, or a loop. */
export function resolveAfters(questions: { options: { label: string; start?: CardStart }[] }[]): void {
  const opts = questions.flatMap((q) => q.options.filter((o) => o.start));
  for (const o of opts) {
    const a = o.start!.after;
    if (!a) continue;
    const leader = opts.find((x) => x !== o && (x.label === a || x.start!.handoff === a || x.start!.handoff.endsWith(`/${a}`)));
    if (!leader) throw new HttpError(400, `Option "${o.label}" start.after "${a}" must be the label or handoff of another option on this card that has a start`);
    o.start!.after = leader.start!.handoff;
  }
  for (const o of opts) {
    const seen = new Set([o.start!.handoff]);
    for (let a = o.start!.after; a; a = opts.find((x) => x.start!.handoff === a)?.start!.after) {
      if (seen.has(a)) throw new HttpError(400, `Option "${o.label}" start.after loops back to itself: a chain of options needs a first one that waits for nothing`);
      seen.add(a);
    }
  }
}

/** The first line of the brief a pick starts: the handoff is the whole brief (citadel:briefing). Named "the handoff" so the duplicate check finds it wherever it sits. */
export const startBrief = (handoff: string) => `Start from the handoff ${handoff}`;

// Handoffs being started right now: a second pick of the same one, on another card, waits for none and is refused.
const starting = new Set<string>();

interface Answer {
  selected: string[];
  other?: string;
}
interface Question {
  options: { label: string; start?: CardStart }[];
}

/**
 * Start the minions a person's pick names. Null when no picked option carries a start: the answer goes as usual. Otherwise
 * `held` says the card's owner hears it as held mail (every pick started, nothing else picked); else it is woken, with `text`
 * (what started, what didn't and why) after the answer.
 */
export async function startPicked(app: App, owner: Ticket, questions: Question[], answers: Answer[], session: Session, added: boolean): Promise<{ held: boolean; text: string; started: string[] } | null> {
  const { store } = app;
  const picks = questions.flatMap((q, i) => (answers[i]?.selected ?? []).map((label) => q.options.find((o) => o.label === label)));
  const picked = [...new Map(picks.flatMap((o) => (o?.start ? [[o.start.handoff, o.start] as const] : []))).values()];
  if (!picked.length) return null;
  // The nearest picked option before `s` on its chain, past the ones not picked (#2992); resolveAfters refused loops at the post.
  const offered = questions.flatMap((q) => q.options.flatMap((o) => o.start ?? []));
  const leadOf = (s: CardStart) => {
    const skipped: string[] = [];
    for (let a = s.after; a; a = offered.find((x) => x.handoff === a)?.after) {
      const lead = picked.find((x) => x.handoff === a);
      if (lead) return { lead, skipped };
      skipped.push(a);
    }
    return { lead: undefined, skipped };
  };
  // Leaders first: a follower's leader is started before it, and the follower chains on its new number.
  const starts: CardStart[] = [];
  const place = (s: CardStart) => {
    if (starts.includes(s)) return;
    const { lead } = leadOf(s);
    if (lead) place(lead);
    starts.push(s);
  };
  for (const s of picked) place(s);
  const number = new Map<string, number>(); // handoff -> the minion it started
  if (added) return { held: false, started: [], text: `(Citadel started nothing by itself: words or a picture came with the pick, and they may change a brief. Act on them, and have your Taskmaster start what they picked, as before.)` };
  const project = store.getProject(owner.project_id)!;
  const started: string[] = [];
  const refused: string[] = [];
  const warned: string[] = []; // for the Taskmaster: nobody reads a pick's create reply (#2994)
  for (const s of starts) {
    if (starting.has(s.handoff)) {
      refused.push(`${s.title}: another pick is starting ${s.handoff} right now`);
      continue;
    }
    const { lead, skipped } = leadOf(s);
    if (lead && !number.has(lead.handoff)) {
      refused.push(`${s.title}: it waits for ${lead.title}, which didn't start`);
      continue;
    }
    starting.add(s.handoff);
    try {
      // Again at the pick: a handoff moved or deleted since the card was posted would start a minion with no brief.
      const shared = projectSharedDir(app.dataDir, owner.project_id);
      const text = await readFile(await handoffPath(shared, s.handoff), 'utf8');
      const leader = lead ? number.get(lead.handoff) : undefined;
      // Pieces before it that weren't picked: its brief names them.
      const unpicked = skipped.length ? `\n\nNote: this handoff was written to start after ${skipped.map((a) => `"${a}"`).join(' and ')}, which ${skipped.length > 1 ? 'were' : 'was'} not picked with it. Check that ${skipped.length > 1 ? 'their' : 'its'} work is on main before you rely on it.` : '';
      const after = leader ?? s.start_after;
      const t = await createMinion(
        app,
        project,
        {
          title: s.title,
          message: handoffBrief(startBrief(s.handoff), text, s.type, shared) + unpicked, // #2153
          properties: { type: s.type },
          model: s.model ?? null,
          effort: s.effort ?? null,
          parent: owner.number,
          ...(after != null ? { start_after: after, ...(leader != null && s.when ? { start_when: s.when } : {}) } : {}),
          machines: s.machines ?? null,
          build: s.build ?? null, // a pick joins no build or chain unless its start says so, never the card owner's
        },
        session,
        owner,
        true,
      );
      if (t.number != null) number.set(s.handoff, t.number);
      if (t.warnings.length) warned.push(`\n#${t.number} brief warnings: ${t.warnings.join(' ')}`);
      const waits = store.getSetting(startHoldKey(t.id)) ? `, waiting for its start card (its brief expects over ${money(START_CARD_USD)})` : t.state === 'parked' ? `, sealed until #${after}'s work is in` : '';
      started.push(`#${t.number} ${t.title} (${t.model ?? ''} ${t.effort ?? ''}, from ${s.handoff}${waits})`.replace(/\( +/, '('));
    } catch (err) {
      refused.push(`${s.title}: ${thrown(err).message}`);
    } finally {
      starting.delete(s.handoff);
    }
  }
  const lines = [...(started.length ? [`Citadel started ${started.join('; ')}, as ${session.name}'s.`] : []), ...(refused.length ? [`Not started: ${refused.join('; ')}.`] : [])];
  if (started.length) {
    app.runner.emit(owner.id, 'note', { text: lines[0] });
    await tellTaskmaster(app, owner, `(for your tracking${warned.length ? '' : '; nothing to do'}) ${session.name} picked on #${owner.number}'s card, and ${lines.join(' ')}${warned.join('')}`, false, false, 'fyi', true); // notice: a reply the minion owes another Taskmaster keeps its way back
  }
  // Held only when the pick was all starts and all of them went: anything else is the owner's to act on.
  const held = !refused.length && picks.every((o) => o?.start);
  const tail = refused.length ? ' Fix what refused them, or have your Taskmaster start them.' : held ? '' : ' Act on the rest of the answer.';
  return { held, started, text: `${lines.join(' ')}${tail}` };
}

/**
 * Why the owner of a card whose pick started everything still has something left for people, or null when nothing is (#2175):
 * then the server dismisses it, as the Closing rule asks. Kept open by a branch with work main lacks (commits, or files not
 * committed yet), or one git can't read; another card; a state other than ready (try, pending-deploy, sealed, outside,
 * complete, blocked); a turn running or owed; work the server still does for it (a job, a handed-over wait, a wake it set, #3167); leading a build or cabal; and belonging to a Plot (a feeder closes itself on merge, so a member still open has work owed, #2314). The git reads come first, so the checks that
 * can change meanwhile are read last, with no wait between them and the close.
 */
export async function leftForPeople(app: { store: Pick<App['store'], 'getTicket' | 'getProject' | 'getCabal' | 'getSetting'>; runner: Pick<App['runner'], 'busy' | 'keptOpen' | 'stillWorks'> }, id: number): Promise<string | null> {
  const { store, runner } = app;
  const first = store.getTicket(id);
  const repo = first && store.getProject(first.project_id)?.repo_dir;
  if (repo && first.branch) {
    // Fail closed: a git call that fails (a timeout under load) keeps the minion open.
    const tip = await gitOut(['for-each-ref', '--format=%(objectname)', `refs/heads/${first.branch}`], repo);
    if (tip === null) return "git couldn't read its branch";
    if (tip) {
      const main = (await gitOut(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], repo))?.replace(/^origin\//, '') || 'main';
      const ahead = await gitOut(['rev-list', '--count', `refs/heads/${main}..${tip}`], repo);
      if (ahead === null) return `git couldn't compare its branch with ${main}`;
      if (Number(ahead) > 0) return `its branch has commits ${main} lacks`;
    }
    if (first.cwd) {
      const status = await gitOut(['--no-optional-locks', 'status', '--porcelain'], first.cwd, { trim: false });
      if (status === null) return "git couldn't read its worktree";
      if (workLines(status)) return 'its worktree has work not committed';
    }
  }
  const t = store.getTicket(id);
  if (!t || t.status === 'closed') return 'it is closed already';
  if (t.kind !== 'ticket') return 'it is a Taskmaster';
  if (t.state && t.state !== 'ready') return `its state is ${t.state}`;
  if (runner.busy(id)) return 'a turn of its own runs or is owed';
  const kept = runner.keptOpen(id, true);
  if (kept) return kept;
  const works = runner.stillWorks(id);
  if (works) return works;
  if (store.getCabal(id) || (t.build != null && store.getSetting<number>(buildOwnerKey(t.project_id, t.build)) === id)) return 'it leads a build or cabal';
  // Still in a Plot with nothing on its branch: mid-job (waiting on others, or carrying on), not a pure proposer (#2314).
  if (t.build != null) return 'it is a Plot member, still in its job';
  return null;
}
