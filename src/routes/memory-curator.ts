// The memory curator's routes (#1111): a run proposes with propose_memory. What is under the limit applies at once
// (applyByItself, #2891); over it, a member approves the large removals on the card, which the run then applies with
// apply_memory (#1803), or picks change by change on the Memory page. Both write through decideTidy, and Put back undoes
// either part for 30 days.
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { cardHref } from '../card-links.ts';
import { memoryLogins } from '../decisions-load.ts';
import { lineDiff } from '../instructions.ts';
import { KIND_LABEL, memoryFolders, noteWriteOn, readFolder, TASKMASTER_SUB, taskmasterOf, type MemoryFolder } from '../memory-files.ts';
import { applyChanges, BY_ITSELF, checkChanges, curatorTarget, countLine, INDEX_FULL, isBigCut, missedText, KEEP_MS, mergeBackup, movedTo, restoreSaved, saveFirst, splitTidy, withDrift, type Change, type Proposal } from '../memory-curator.ts';
import { HttpError, json, readJson, type App, type Route } from '../http.ts';
import type { Project } from '../db.ts';
import { deliverAnswer } from './ticket-cards.ts';
import { postPlan } from './tickets.ts';
import { dropStored } from '../sessions.ts';

const folderOf = (app: App, project: Project, id: string) => memoryFolders(project.repo_dir, memoryLogins(app)).find((f) => f.id === id) ?? null;

/** The proposal's card in its run's chat, if it has one. */
export function tidyCard(app: App, p: Proposal): { id: number; card: { id?: string; status?: string; by?: string } & Record<string, unknown> } | null {
  if (p.ticket_id === null) return null;
  const event = app.store.eventsOfKinds(p.ticket_id, ['plan']).find((e) => JSON.parse(e.data)?.memory?.proposal === p.id);
  return event ? { id: event.id, card: JSON.parse(event.data) } : null;
}

const NOTE_SAVING = 'A memory note is being saved right now. Try again in a moment.';
/** A tidy writes the minions' folder and the Taskmaster's nested in it (#2652): a page save in either holds it off. */
const saving = (dir: string) => noteWriteOn(dir) || noteWriteOn(join(dir, TASKMASTER_SUB));
/** Which folder a moved note goes to, for people. */
const moveTo = (file: string) => (movedTo(file).includes('/') ? KIND_LABEL.taskmaster : KIND_LABEL.minions).replace(/^The /, 'the ');

/** Settle the proposal's card in the run's chat and tell the run, which then closes itself. */
function settleCard(app: App, p: Proposal, status: 'approved' | 'rejected' | 'superseded', by: string, text: string | null) {
  if (p.ticket_id === null) return;
  const found = tidyCard(app, p);
  // A card approved but not yet applied is settled again when the page turns it down or a newer tidy replaces it.
  if (found && (found.card.status === 'pending' || (found.card.status === 'approved' && status !== 'approved'))) {
    const result = { status, by, at: Date.now() };
    app.store.setEventData(found.id, { ...found.card, ...result });
    app.runner.emit(p.ticket_id, 'plan_result', { id: found.card.id, ...result });
  }
  if (text !== null && app.store.getTicket(p.ticket_id)?.status !== 'closed') deliverAnswer(app, p.ticket_id, by, text, { memoryProposal: { id: p.id, status }, ...(status === 'superseded' && { go: undefined }) }); // a newer tidy is no one's click
}

/** What the card's Approve all covers: every change but the flags, which change nothing. Deletes too (Cara, 2026-11-24, on #1803's card: "Include deletes",
 *  over Josh's "Delete, each ticked" of 2026-11-19, which still holds for the Memory page's ticks). */
export const approveAll = (changes: Pick<Change, 'id' | 'action'>[]): number[] => changes.filter((c) => c.action !== 'flag').map((c) => c.id);

/**
 * The one write path for a tidy (#1803): the page's ticks and the run's apply_memory both decide through here. Applies
 * `apply` (none turns it all down) and records the decision; a tidy already decided is refused, so nothing applies twice.
 * Synchronous from the status check to decide(), so a tidy decided meanwhile can't be written.
 */
export function decideTidy(app: App, project: Project, p: Proposal, apply: number[], by: string) {
  if (p.status !== 'open') throw new HttpError(409, p.status === 'superseded' ? 'A newer tidy replaced this one' : `${p.decided_by} already decided this tidy`);
  const folder = folderOf(app, project, p.folder);
  if (!folder && apply.length) throw new HttpError(409, 'The memory folder this tidy was for is gone');
  if (folder && apply.length && saving(folder.dir)) throw new HttpError(409, NOTE_SAVING);
  // The old notes are stored before the first write: a kill between the writes and decide() still leaves Put back its copy (2ME7).
  if (folder && apply.length) app.store.memoryProposals.keepFirst(p.id, mergeBackup(folder.dir, p.changes, saveFirst(folder.dir, p.changes, new Set(apply)), p.backup));
  const done = folder ? applyChanges(folder.dir, p.changes, new Set(apply), (file) => dropStored(app.store, join(folder.rel, file))) : { changes: p.changes.map((c) => ({ ...c, outcome: c.action === 'flag' ? 'noted' : 'turned down' })), backup: [] };
  const { changes } = done;
  const backup = folder ? mergeBackup(folder.dir, changes, done.backup, p.backup) : done.backup;
  const status = apply.length ? ('applied' as const) : ('dismissed' as const);
  if (!app.store.memoryProposals.decide(p.id, { status, changes, backup, by })) throw new HttpError(409, 'Someone decided this tidy just now');
  const applied = changes.filter((c) => c.outcome === 'applied');
  const skipped = changes.filter((c) => c.outcome === 'changed since' || c.outcome?.startsWith('failed'));
  const line = `${by} applied ${applied.length} of your memory changes (${countLine(applied) || 'none took'}).${skipped.length ? ` Skipped: ${skipped.map((c) => `${c.file} (${c.outcome})`).join(', ')}.` : ''}`;
  return { changes, status, line, applied, skipped };
}

/**
 * Apply a tidy's part that needs no one's go (#2891), with no await from its record to its last write. `edited` holds
 * the notes changed since the run began: it may have read them before that, and no person sees the diff first, so they are skipped.
 * Edits and new notes go first, and the deletes only once all of those took: one may delete the note merged into another.
 * One a full MEMORY.md refused is written without its index line, which goes in after the deletes made room; `unlisted` holds the lines still without room.
 */
function applyByItself(app: App, p: Pick<Proposal, 'project_id' | 'ticket_id' | 'folder' | 'changes'>, folder: MemoryFolder, edited: Set<string>): { done: Change[]; unlisted: Change[] } {
  const { memoryProposals } = app.store;
  const apply = new Set(p.changes.filter((c) => !edited.has(c.file)).map((c) => c.id));
  const id = memoryProposals.begin(p, saveFirst(folder.dir, p.changes, apply));
  const run = (cs: Change[]) => {
    const r = applyChanges(folder.dir, cs, apply, (file) => dropStored(app.store, join(folder.rel, file)));
    return { backup: r.backup, changes: r.changes.map((c) => (c.outcome === 'turned down' ? { ...c, outcome: 'changed since' } : c)) };
  };
  const isText = (c: Change) => c.action === 'edit' || c.action === 'add';
  const first = run(p.changes.filter(isText));
  const full = first.changes.filter((c) => c.outcome === `failed: ${INDEX_FULL}`);
  const alone = run(full.map((c) => ({ ...c, line: null })));
  const texts = { backup: [...first.backup, ...alone.backup], changes: first.changes.map((c) => ({ ...c, outcome: alone.changes.find((x) => x.id === c.id)?.outcome ?? c.outcome })) };
  const held = missedText(texts.changes) ? p.changes.filter((c) => c.action === 'delete').map((c) => ({ ...c, outcome: 'held back' })) : [];
  // The deletes before the index lines: they make room in a full MEMORY.md.
  const deletes = run(held.length ? [] : p.changes.filter((c) => c.action === 'delete'));
  const rest = run(p.changes.filter((c) => !isText(c) && c.action !== 'delete'));
  const changes = [...texts.changes, ...held, ...deletes.changes, ...rest.changes].sort((a, b) => a.id - b.id);
  // The texts' own copies hold the old notes and lines, so these index writes need none.
  const lines = run(full.filter((c) => alone.changes.some((x) => x.id === c.id && x.outcome === 'applied')).map((c) => ({ ...c, action: 'index', was: c.text, text: null })));
  memoryProposals.finish(id, changes, [...texts.backup, ...deletes.backup, ...rest.backup]);
  return { done: changes, unlisted: lines.changes.filter((c) => c.outcome !== 'applied').map(({ outcome: _, ...c }) => c) };
}

/** One change as the page shows it: its diff, whether it is a big cut, and whether its note moved on since. */
const shown = ({ text, was, ...c }: Change & { drifted?: boolean }) => ({
  ...c,
  cut: isBigCut({ action: c.action, text, was }),
  ...(c.action === 'move' ? { to: moveTo(c.file) } : {}),
  diff: c.action === 'index' ? lineDiff(c.wasLine ?? '', c.line ?? '') : c.action === 'flag' || c.action === 'move' ? [] : lineDiff(was ?? '', c.action === 'delete' ? '' : (text ?? '')),
});

function view(app: App, project: Project) {
  const { memoryProposals } = app.store;
  memoryProposals.prune();
  const open = memoryProposals.open(project.id);
  const dir = open ? folderOf(app, project, open.folder)?.dir : null;
  const card = open && tidyCard(app, open)?.card;
  return {
    open: open && {
      id: open.id,
      created_at: open.created_at,
      ticket: open.ticket_id === null ? null : (app.store.getTicket(open.ticket_id)?.number ?? null),
      // Approved on its card (#1803) and waiting for the run to apply it: the page says so, and its ticks still work.
      approved_by: (card?.status === 'approved' && card.by) || null,
      changes: (dir ? withDrift(dir, open.changes) : open.changes).map(shown),
    },
    kept: memoryProposals.kept(project.id).map((p) => ({
      id: p.id,
      status: p.status,
      decided_by: p.decided_by,
      decided_at: p.decided_at,
      until: (p.decided_at ?? 0) + KEEP_MS,
      counts: countLine(p.changes.filter((c) => c.outcome === 'applied')),
      // No person saw these first (#2891), so the page lists them.
      ...(p.decided_by === BY_ITSELF ? { by_itself: true, changes: p.changes.map(shown) } : {}),
    })),
  };
}

export const memoryCuratorRoutes: Route[] = [
  {
    // propose_memory: a curator run's tidy, checked against the folder now. What splitTidy lets through applies here; the rest waits on a card.
    method: 'POST',
    path: '/api/tickets/:ticket/memory-proposal',
    who: ['minion'],
    refuse: 'Only the curator run itself can propose a memory tidy in its chat',
    async handler({ req, res, app, ticket }) {
      const project = app.store.getProject(ticket.project_id)!;
      const t = await curatorTarget(project.repo_dir, memoryLogins(app));
      if (!t) throw new HttpError(404, 'This scheme has no memory folder Citadel can reach, so there is nothing to tidy: say so in one line and close yourself');
      const body = await readJson(req);
      if (Array.isArray(body.changes) && !body.changes.length) throw new HttpError(400, 'Nothing to propose: say so in one line and close yourself with close_self');
      const tm = taskmasterOf(t.folder);
      const [minions, taskmaster] = [await readFolder(t.folder, () => false), await readFolder(tm, () => false)];
      const changes = checkChanges(minions, body.changes, taskmaster);
      // A tidy that writes the Taskmaster's folder finds it there when applied, before its first turn has made it (the apply can't await).
      if (changes.some((c) => c.action === 'move' || c.file.startsWith(`${TASKMASTER_SUB}/`))) await mkdir(tm.dir, { recursive: true });
      // Nothing awaits from here to the card, so no page save or decision lands in between.
      const { memoryProposals } = app.store;
      const { auto, waiting } = splitTidy(changes, memoryProposals.byItself(ticket.id));
      if (auto.some((c) => c.action !== 'flag') && saving(t.folder.dir)) throw new HttpError(409, NOTE_SAVING);
      const edited = new Set([...minions.notes.map((n) => ({ file: n.file, at: n.modified })), ...taskmaster.notes.map((n) => ({ file: `${TASKMASTER_SUB}/${n.file}`, at: n.modified }))].filter((n) => n.at > ticket.created_at).map((n) => n.file));
      const mine = { project_id: project.id, ticket_id: ticket.id, folder: t.folder.id };
      const superseded = memoryProposals.supersede(project.id);
      const { done, unlisted } = auto.length ? applyByItself(app, { ...mine, changes: auto }, t.folder, edited) : { done: [], unlisted: [] };
      const missed = missedText(done);
      // A new note's line with no room yet goes on the card after the deletes, which make it.
      const onCard = missed || !waiting.length ? [] : [...waiting, ...unlisted];
      const proposal = onCard.length ? memoryProposals.create({ ...mine, changes: onCard }).proposal : null;
      // The run's own earlier proposal is settled but not told: "close yourself" would withdraw the card it just made (2ME2).
      for (const old of superseded) settleCard(app, old, 'superseded', 'Citadel', old.ticket_id === ticket.id ? null : `A newer memory tidy (from #${ticket.number}) replaced this one; nothing on its card was applied. Close yourself with close_self.`);
      const list = (cs: Change[], why: (c: Change) => string | undefined) => cs.map((c) => `${c.file} (${why(c)})`).join(', ');
      const missedOnes = list(
        done.filter((c) => c.outcome === 'changed since' || c.outcome?.startsWith('failed')),
        (c) => c.outcome,
      );
      const skipped = [missedOnes, ...(proposal ? [] : unlisted.map((c) => `the index line of ${c.file} (MEMORY.md is full)`))].filter(Boolean).join(', ');
      const flagged = list(
        done.filter((c) => c.action === 'flag'),
        (c) => c.reason,
      );
      const held = list(missed ? [...done.filter((c) => c.outcome === 'held back'), ...waiting] : [], (c) => c.action);
      const counts = countLine(onCard);
      const took = done.filter((c) => c.outcome === 'applied');
      const applied = countLine(took);
      const names = took.slice(0, 4).map((c) => c.file);
      const event =
        proposal &&
        postPlan(app, ticket.id, {
          summary: `Memory tidy: ${counts} to approve`,
          plan: onCard.map((c) => `- **${c.action}** \`${c.file}\`${isBigCut(c) ? ' (cut by more than half)' : ''}: ${c.reason}`).join('\n'),
          memory: { proposal: proposal.id, project: project.id, counts, applied: applied && `${applied} (${names.join(', ')}${took.length > 4 ? ` and ${took.length - 4} more` : ''})`, skipped, flagged },
        });
      const line = [`Applied by itself: ${applied || 'nothing'}.`, skipped && `Skipped: ${skipped}.`, flagged && `Flagged: ${flagged}.`, held && `Held back: ${held}.`, counts && `Waiting for a member: ${counts}.`].filter(Boolean).join(' ');
      return json(res, 201, { proposal: proposal?.id ?? null, href: event && cardHref(ticket, event.id), page: `#/p/${project.id}/memory`, folder: t.folder.dir, counts, held: !!held, line });
    },
  },
  {
    method: 'GET',
    path: '/api/projects/:project/memory-proposals',
    who: ['person'],
    handler: ({ res, app, project }) => json(res, 200, view(app, project)),
  },
  {
    // Apply the ticked changes and turn down the rest; none ticked turns the whole tidy down (Josh, 2026-11-19: "Any scheme member").
    method: 'POST',
    path: '/api/projects/:project/memory-proposals/:id/decide',
    who: ['person'],
    async handler({ req, res, app, project, params, session }) {
      // The body first: from the status check to decide() nothing awaits, so a tidy superseded or decided meanwhile can't be written.
      const body = await readJson(req);
      const p = app.store.memoryProposals.get(Number(params.id));
      if (!p || p.project_id !== project.id) throw new HttpError(404, 'No such memory tidy');
      if (!Array.isArray(body.apply) || body.apply.some((n: unknown) => !Number.isInteger(n))) throw new HttpError(400, "apply must list the ticked changes' ids");
      const { changes, status, line } = decideTidy(app, project, p, body.apply, session.name);
      settleCard(app, p, status === 'applied' ? 'approved' : 'rejected', session.name, status === 'applied' ? `${line} Nothing more to do: close yourself with close_self.` : `${session.name} turned the memory tidy down; nothing on its card was applied. Close yourself with close_self.`);
      return json(res, 200, { changes, view: view(app, project) });
    },
  },
  {
    // apply_memory (#1803; Cara, 2026-11-24: "We should make it something a minion can do with approval"): the run applies
    // its own tidy once a member pressed Approve on its card, through the same decideTidy as the page's ticks.
    method: 'POST',
    path: '/api/tickets/:ticket/memory-proposal/apply',
    who: ['minion'],
    refuse: 'Only the curator run itself applies its approved tidy',
    handler({ res, app, ticket }) {
      const project = app.store.getProject(ticket.project_id)!;
      const p = app.store.memoryProposals.latestOf(ticket.id);
      if (!p) throw new HttpError(404, 'This minion has proposed no memory tidy');
      if (p.status !== 'open')
        throw new HttpError(
          409,
          p.status === 'superseded' ? 'A newer tidy replaced yours; nothing on its card was applied. Close yourself with close_self.' : `${p.decided_by} already ${p.status === 'applied' ? 'applied' : 'turned down'} this tidy; nothing more to apply. Report that and close yourself with close_self.`,
        );
      const card = tidyCard(app, p)?.card;
      if (card?.status !== 'approved') throw new HttpError(409, 'Not approved: a member approves the tidy on its card (or ticks it on the Memory page), and the answer comes as a message. Apply nothing yourself; end your turn in state ready.');
      const { changes, applied, skipped } = decideTidy(app, project, p, approveAll(p.changes), card.by!);
      const line = `Applied ${applied.length} of the ${approveAll(p.changes).length} changes ${card.by} approved (${countLine(applied) || 'none took'}).${skipped.length ? ` Skipped: ${skipped.map((c) => `${c.file} (${c.outcome})`).join(', ')}.` : ''}`;
      return json(res, 200, { line, changes: changes.map((c) => ({ action: c.action, file: c.file, outcome: c.outcome })) });
    },
  },
  {
    // Put back: every note an applied tidy touched goes back as it was, while its copy is kept (30 days).
    method: 'POST',
    path: '/api/projects/:project/memory-proposals/:id/restore',
    who: ['person'],
    async handler({ res, app, project, params, session }) {
      app.store.memoryProposals.prune();
      const p = app.store.memoryProposals.get(Number(params.id));
      if (!p || p.project_id !== project.id) throw new HttpError(404, 'No such memory tidy');
      if (!p.backup) throw new HttpError(409, p.restored_by ? `${p.restored_by} already put it back` : 'Its old notes are no longer kept (30 days)');
      const folder = folderOf(app, project, p.folder);
      if (!folder) throw new HttpError(409, 'The memory folder this tidy was for is gone');
      if (saving(folder.dir)) throw new HttpError(409, NOTE_SAVING);
      const lineOnly = new Set(p.changes.filter((c) => c.action === 'index').map((c) => c.file));
      const { restored, failed } = restoreSaved(folder.dir, p.backup, (file) => dropStored(app.store, join(folder.rel, file)), lineOnly);
      // Its copy stays until every note is back: putting one back twice writes the same text, so a retry is safe.
      if (failed.length) throw new HttpError(409, `Put back ${restored} of ${p.backup.length}; not ${failed.join(', ')}. Fix that and press Put back again.`);
      app.store.memoryProposals.restored(p.id, session.name);
      return json(res, 200, { restored, view: view(app, project) });
    },
  },
];
