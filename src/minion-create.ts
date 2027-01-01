// A new minion: createMinion, the create path the POST route, a card pick and cabal_start share, with its checks (#2677, moved out of src/routes/projects.ts).
import { join } from 'node:path';
import { handoffIn } from './ideas.ts';
import { cleanPluginPicks } from './approvals.ts';
import { AGENT_NAME, type Session } from './auth.ts';
import { askerKey, buildOwnerKey, EFFORTS, MODELS, type Project, type Ticket } from './db.ts';
import { pickFor, pickReason, tierLabel } from '../public/model-table.js';
import { FLAG_RULE, bugLine, findRepeats, flagBlock, flagNote, ownBrief, steppedTier } from './repeat-bugs.ts';
import { newMark } from './cloud-pool.ts';
import { schemeAsks } from './contraption-asks.ts';
import { postCard } from './ci-armed.ts';
import { briefNeeds, needsPick, runsOnPick, setMinionNeeds, whereLine } from './routes/workers.ts';
import { MODEL_REQUIRED } from './routes/schedule-api.ts';
import { thrown } from './thrown.ts';
import { chainIs, type Chain } from './wake.ts';
import { EFFORT_KEY, effortFor } from './effort-retros.ts';
import { projectSharedDir } from './workspace.ts';
import { shipsByItself } from './ship-hold.ts';
import { briefWarning, namedFiles, type ProofContext, proofWarnings, shipGoWarning } from './brief-lint.ts';
import { namesWarning, openMinion, shippedWarning } from './brief-names.ts';
import { POOLED_WINDOWS } from './machine-pick.ts';
import { ownNeeds } from './machine-needs.ts';
import { namedTools } from './turn-tools.ts';
import { budgetKey, type BudgetState, expectedCost, money, START_CARD_USD, startCard, startHoldKey, startNote } from './minion-budget.ts';
import { TWIN_SCORE, type MemoryHit } from './memory.ts';
import { cabalLead, putOnCabal } from './routes/cabals.ts';
import { buildNumber, HttpError, isRecord, oneOf, ownWrites, readJson, send, untilSaved, str, ticketView, workflowSwitch, machinePicks, mediaSwitch, type App, type TicketView } from './http.ts';

/** What a proof brief's check reads (#2626): its leader, the scheme's other open minions, and the machines its needs, runs_on or handed tools name. */
function proofContext(app: App, projectId: number, id: number, title: string, leader: Ticket | undefined, needs: string[], places: (string | undefined)[]): ProofContext {
  const { store } = app;
  const rows = store.listMachines();
  const wanted = [...new Set([...needs, ...places].filter((n): n is string => !!n).map((n) => n.toLowerCase()))];
  const machines = wanted.flatMap((n) => {
    if (n === POOLED_WINDOWS) return [{ name: POOLED_WINDOWS, notes: 'the pooled Windows test machines', report: null }];
    const m = rows.find((r) => r.name.toLowerCase() === n);
    return m ? [{ name: m.name, notes: m.notes, report: m.report ?? null }] : [];
  });
  const open = store
    .listTickets(projectId, true)
    .filter((t) => t.kind !== 'coordinator' && t.status !== 'closed' && t.id !== id && t.number != null)
    .map((t) => ({ number: t.number!, build: t.build, needs: ownNeeds(store, t.id), runsOn: app.runner.runsOn.get(t.id)?.name ?? null }));
  return { title, leader: leader?.number == null ? null : { number: leader.number, build: leader.build }, open, machines, needs };
}

/**
 * After a start: a person's gets a quiet note in its chat naming open minions that read like the same work (#689);
 * in a split scheme the Overlord hears of every start but its own as held mail, and gets a card when one reads like
 * another person's open minion (#921). Never blocks the start; a failed search says nothing.
 */
async function startChecks(app: App, projectId: number, id: number, startedBy: string, caller: Ticket | null | undefined, text: string) {
  const { store } = app;
  const minion = store.getTicket(id);
  const overlord = store.isSplit(projectId) ? store.getOverlord(projectId) : undefined;
  const watching = overlord && overlord.id !== caller?.id ? overlord : undefined;
  if (!minion) return;
  if (watching) app.runner.leaveMail(watching.id, 'Citadel', `${startedBy} started #${minion.number} ${minion.title}`);
  if ((caller && !watching) || !app.memory.indexed(projectId)) return;
  try {
    const hits = await app.store.memory.search(projectId, text.slice(0, 1000), app.memory.embed, app.memory.model, { limit: 3, openMinions: true });
    const twins = minionHits(app, hits).filter((h) => h.twin && h.ticket_id !== id);
    if (!twins.length || !store.getTicket(id)) return;
    if (!caller) app.runner.emit(id, 'note', { text: `Similar and open: ${twins.map((h) => `#${h.number} '${h.title}'${h.owner ? `, ${h.owner}'s` : ''}`).join('; ')}` });
    // The Overlord only flags another person's: a person's own look-alikes are theirs and their Taskmaster's to see.
    const mine = store.minionOwner(minion) ?? (caller ? caller.coordinator_of : null);
    const theirs = twins.map((h) => ({ ...h, by: store.minionOwner({ id: h.ticket_id }) })).find((h) => h.by != null && h.by !== mine);
    if (!watching || !theirs) return;
    const who = store.getUser(theirs.by!)?.name ?? 'someone';
    postCard(app, watching, {
      questions: [
        {
          header: 'Duplicate start?',
          question: `${startedBy} started #${minion.number} '${minion.title}', which reads like ${who}'s #${theirs.number} '${theirs.title}' (match ${theirs.score.toFixed(2)}). Same work?`,
          multiSelect: false,
          options: [
            { label: 'Both stay', description: 'Different work after all; nothing to do.', recommended: true },
            { label: `Dismiss #${minion.number}`, description: `#${theirs.number} carries on; #${minion.number} is dismissed and its starter told why.`, why_not: 'Only the wording matched, and this stops work someone asked for.' },
            { label: 'Merge into one', description: `Both owners' Taskmasters are sent a note, which they read on their next turn, to agree which minion carries on with both briefs.`, why_not: "It costs both owners' Taskmasters a turn, for a match in wording alone." },
          ],
        },
      ],
    });
  } catch {}
}

/** A new minion's `parent` (#N in this scheme), or null for none; a number with no minion here is refused. */
function parentMinion(store: App['store'], projectId: number, n: unknown): Ticket | null {
  if (n === null) return null;
  const t = Number.isInteger(n) ? store.getTicketByNumber(projectId, n as number) : undefined;
  if (!t) throw new HttpError(400, `parent must be a minion number in this scheme; there is no #${String(n).slice(0, 20)} here`);
  return t;
}

/** The minion with this id, if it is one of this scheme's (not its Taskmaster). */
function sameScheme(store: App['store'], projectId: number, id: number | null): Ticket | null {
  const t = id === null ? undefined : store.getTicket(id);
  return t && t.project_id === projectId && t.kind === 'ticket' ? t : null;
}

/** A stand-in title from the start of a first message, cut at a word near 40 characters. */
function provisionalTitle(message: string): string {
  const line = message
    .split('\n')
    .find((l) => l.trim())!
    .replace(/\s+/g, ' ')
    .trim();
  if (line.length <= 40) return line;
  const cut = line.slice(0, 40);
  const space = cut.lastIndexOf(' ');
  return `${(space > 20 ? cut.slice(0, space) : cut).replace(/[\s,.;:-]+$/, '')}…`;
}

/** Minion hits with each one's owner (its `assigned`, for the duplicate checks' "Josh's") and whether it's close enough to be a twin. */
export function minionHits(app: App, hits: MemoryHit[]): (MemoryHit & { owner: string | null; twin: boolean })[] {
  return hits.map((h) => ({ ...h, owner: String(app.store.props.forTarget('minion', h.ticket_id).assigned ?? '') || null, twin: h.score >= TWIN_SCORE }));
}

// A new minion, from a person (`caller` null) or a Taskmaster (`caller` its ticket). `picked` (#2050): a person's pick on
// minion `caller`'s card: the agent's checks run, but the minion is the picker's (`session`) and runs on their login. `cabal` (#2091): cabal_start's row and the dollars its forming card approved (no start card up to them).
export async function createMinion(app: App, project: Project, body: Awaited<ReturnType<typeof readJson>>, session: Session, caller: Ticket | null, picked = false, cabal?: { row: number; usd: number | null }): Promise<TicketView & { notes: string[]; warnings: string[] }> {
  if (app.preview) throw new HttpError(403, "A preview can't start minions");
  const { store, runner, waiters } = app;
  // Every new minion gets a git worktree in the scheme's real repo.
  const message = str(body.message, 'First message', 100_000);
  // Without a title (the New thread form sends none) start from the message's opening words;
  // the thread renames itself once it knows what the work is.
  const title = body.title === undefined ? provisionalTitle(message) : str(body.title, 'Title', 120);
  // Insert first so concurrent creates get distinct ids, then build the working dir.
  // Every start names its model and effort (#698): the Taskmaster picks them from its table, a person's start with none gets the table's pick for its type below.
  if (caller && !picked && (body.model == null || body.effort == null)) throw new HttpError(400, MODEL_REQUIRED('create_ticket'));
  let model = oneOf(body.model ?? null, MODELS, 'Model');
  let effort = oneOf(body.effort ?? null, EFFORTS, 'Effort');
  const workflow = body.workflow == null ? 0 : workflowSwitch(body.workflow);
  // Its expected cost (#1674): the larger of create_ticket's expected_cost and the brief's (or its handoff's) "Expected cost: $N" line,
  // so a low param can't slip a big brief past its start card.
  const briefText = `${message}\n${await namedFiles(message, projectSharedDir(app.dataDir, project.id))}`;
  const givenCost = body.expected_cost == null ? null : Number(body.expected_cost);
  if (givenCost != null && !(Number.isFinite(givenCost) && givenCost > 0 && givenCost <= 100_000)) throw new HttpError(400, 'expected_cost must be dollars, more than 0');
  const lineCost = expectedCost(briefText);
  const estimate = givenCost == null || lineCost == null ? (givenCost ?? lineCost) : Math.max(givenCost, lineCost);
  let plugins = '';
  try {
    plugins = cleanPluginPicks(body.plugin_dirs, project.optional_plugin_dirs);
  } catch (err) {
    throw new HttpError(400, thrown(err).message!);
  }
  // The machines and media tools it is handed (#2351): checked here too, before it exists.
  const named = body.machines == null ? '' : machinePicks(store, { kind: 'ticket', project_id: project.id }, body.machines);
  const media = body.media == null ? 0 : mediaSwitch(body.media);
  // Properties are checked before the minion exists, so a bad one doesn't leave half a minion.
  const props = body.properties == null ? {} : body.properties;
  if (!isRecord(props)) throw new HttpError(400, 'properties must be an object of key: value');
  // Spelled as the registry matches keys (src/properties.ts `loose`): effort_name is effortName.
  const loose = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const given = (key: string) => Object.keys(props).some((k) => loose(k) === loose(key));
  if ((!caller || picked) && !given('requestedBy')) props.requestedBy = session.name;
  // The minion it is started for (#273): `parent` (#N, null for none), else the minion whose relay the Taskmaster's turn answers.
  const parent = body.parent !== undefined ? parentMinion(store, project.id, body.parent) : caller ? sameScheme(store, project.id, runner.relayedBy(caller.id)) : null;
  // A new minion is its starter's: the person, or for the Taskmaster the minion that asked for it, else the person of its turn.
  if (!given('assigned')) {
    const assigned = !caller || picked ? session.name : (parent && store.props.forTarget('minion', parent.id).assigned) || (caller.person_id && store.getUser(caller.person_id)?.name);
    if (assigned) props.assigned = assigned;
  }
  const planned = store.props.check(project.id, props);
  if (caller && !planned.type?.length) {
    throw new HttpError(400, 'Every new minion needs a type in properties (e.g. properties: { type: "feature" }). If none fits, use "other" and ask people where it belongs.');
  }
  // #1488: a Taskmaster's second start from one handoff (Nov 20: two flake minions) is refused, memory index or not; not_duplicate overrides.
  if (caller && body.not_duplicate !== true) {
    const shared = projectSharedDir(app.dataDir, project.id);
    // A closed minion's handoff is tidied into handoffs/shipped/ or not-picked/ (#1371): the same file either way.
    const fileOf = (text: string) => handoffIn(text, shared)?.replace(/^handoffs\/(?:shipped|not-picked)\//, 'handoffs/') ?? null;
    const rel = fileOf(message);
    const held = new Map(waiters.chains().map((c) => [c.ticket, c.message]));
    const textOf = (data: string | null) => {
      try {
        return String(JSON.parse(data ?? '{}').text ?? '');
      } catch {
        return '';
      }
    };
    const twins = rel ? store.briefsSince(project.id, Date.now() - 3 * 86_400_000).filter((t) => fileOf(held.get(t.id) ?? textOf(t.data)) === rel) : [];
    if (twins.length) {
      throw new HttpError(
        409,
        `Not created: ${twins.map((t) => `#${t.number} ${t.title} (${t.status})`).join('; ')} already started from ${rel} (open, or closed in the last 3 days). ` +
          (picked ? 'If it is the same work, message it instead. If not, ask your Taskmaster to start it.' : 'If it is the same work, message it instead (message_ticket, or reopen it). If not, call create_ticket again with not_duplicate: true.'),
      );
    }
  }
  const table = pickFor(planned.type?.[0]);
  // Why it runs on this model (#1061): the table's pick for its type (the Taskmaster picks from the table), or a person's own choice.
  const chosen = model !== null || effort !== null;
  const byHand = !caller && chosen;
  model ??= table.model;
  effort ??= table.effort;
  // A card's start (#2050) carries the model its author picked from the table, or none for the table's pick by type.
  const pickBy = byHand ? session.name : picked ? (chosen ? `#${caller!.number}'s card` : 'table') : caller ? 'Taskmaster' : 'table';
  let because = pickReason(byHand || (picked && chosen) ? pickBy : 'table', planned.type?.[0], model, effort, typeof body.pick_reason === 'string' ? body.pick_reason.slice(0, 200) : '');
  // Third fix (#1157): a bug that looks like 2+ earlier fixes of the last 14 days starts with "diagnose first", one tier up from the table's pick.
  const repeat = planned.type?.[0] === 'bug' ? await findRepeats(store, project, { title, brief: ownBrief(message), at: Date.now() }).catch(() => []) : [];
  const stepped = repeat.length ? steppedTier({ model: model!, effort: effort! }, table) : null;
  const tierWas = tierLabel(model, effort);
  if (stepped) {
    ({ model, effort } = stepped);
    because = `third fix (${repeat.map((m) => `#${m.number}`).join(', ')}): one tier up → ${tierLabel(model, effort)}`;
  }
  const brief0 = repeat.length ? `${flagBlock(repeat)}${FLAG_RULE}${message}` : planned.type?.[0] === 'bug' ? bugLine(project) + message : message;
  // Chained: start_after #N holds the brief until #N's work is live (or merged, with start_when).
  let follow: { leader: Ticket; when: Chain['when']; base: string | null; since: number } | null = null;
  let leader: Ticket | undefined;
  if (body.start_after != null) {
    const when = (oneOf(body.start_when ?? null, ['live', 'merged'], 'start_when') ?? 'live') as Chain['when'];
    leader = Number.isInteger(Number(body.start_after)) ? store.getTicketByNumber(project.id, Number(body.start_after)) : undefined;
    if (!leader) throw new HttpError(400, `No minion #${String(body.start_after).slice(0, 20)} in this scheme to start after`);
    const f = await waiters.follow(leader.id, when);
    if (f.state === 'unshipped') throw new HttpError(400, `#${leader.number} was dismissed without its work shipping, so nothing can start after it`);
    if (f.state === 'wait') follow = { leader, when, base: f.base, since: f.since };
  }
  // Its build: the one the create sets (null: none), as `build` or the build property; else its parent's, else its start_after leader's.
  const build = body.build !== undefined ? buildNumber(body.build) : given('build') ? undefined : (parent?.build ?? leader?.build ?? null);
  // Its effort (#1751, src/effort-retros.ts): its own, else its leader's, else its parent's; an unnamed chain is named after its leader.
  const effortOf = (t: Ticket | null | undefined) => (t ? ((store.props.forTarget('minion', t.id)[EFFORT_KEY] as string | undefined) ?? null) : null);
  const joins = given(EFFORT_KEY) ? null : effortFor(null, leader ? { number: leader.number!, effort: effortOf(leader) } : null, effortOf(parent));
  if (joins?.name) props[EFFORT_KEY] = joins.name;
  if (joins?.stampLeader && leader) await store.props.set('minion', leader.id, project.id, { [EFFORT_KEY]: joins.name }, session.name);
  const owner = body.build_owner === true; // the build's own minion (specs/build-branches.md): it keeps the list and ships the build
  if (owner && !build && !given('build')) throw new HttpError(400, "build_owner needs a build: pass build (the scheme's highest build number plus one for a new one)");
  const leads = owner || body.lead === true; // a Plot's Overseer (#2095): its board exists from its first turn, so it gets the Plot tools
  if (leads && body.cabal != null) throw new HttpError(400, "A Plot's Overseer can't be on another cabal: leave out cabal, or lead and build_owner");
  if (body.cabal != null) cabalLead(store, project.id, body.cabal, null, typeof body.title === 'string' ? body.title : ''); // refused before anything is made
  // Where its turns run (Build 7 T4), checked as the person who asked: only a machine's owner picks it.
  // Its own machine needs (machine needs N2): create_ticket's needs, else its brief's (or handoff's) `Machine needs:` line.
  const lined = body.needs === undefined ? briefNeeds(briefText) : undefined;
  let needs: string[] | undefined;
  try {
    needs = needsPick(body.needs ?? lined);
  } catch (err) {
    throw lined ? new HttpError(400, `The brief's Machine needs line: ${thrown(err).message}`) : err;
  }
  const runsOn = body.runs_on == null ? null : runsOnPick(app, project.id, body.runs_on, caller && !picked ? caller.person_id : (session.uid ?? null));
  const asked = newMark(project.repo_url, body.cloud, props.type, message, projectSharedDir(app.dataDir, project.id)); // #2153
  const cloudOff = !app.runner.cloud.on(); // the admin switch (#2193): off, a mark it can't keep is no refusal, the minion runs here
  if (typeof asked === 'string' && !cloudOff) throw new HttpError(400, asked);
  const cloud = typeof asked === 'string' ? null : asked;
  // The contraption asks it is for (#2604): checked before it is made, linked once it is.
  const asks = schemeAsks(body.asks, project.id, (a) => store.contraptionAsk(a));
  const { id, notes } = await app.newMinion(project, { title, props, model, effort, build, picked: true }, session.name);
  for (const a of asks) await store.linkContraptionAsk(a, id);
  if (runsOn) app.runner.runsOn.set(id, runsOn, session.name);
  if (cloud) app.runner.cloud.made(id, cloud, session.name);
  if (cloudOff && asked) notes.push(`Cloud sessions are off for every scheme right now (an admin switch), so it runs at perigee${typeof asked === 'string' ? `; its cloud mark wasn't kept (${asked})` : ''}.`);
  // Its first turn runs for whoever asked: the person, or the person of the Taskmaster's turn that made it.
  store.addPick(id, model, effort, pickBy, because);
  store.updateTicket(id, { picked_because: because, person_id: caller && !picked ? caller.person_id : (session.uid ?? null), parent: parent?.number ?? null, ...(workflow ? { workflow } : {}), ...(plugins ? { plugin_dirs: plugins } : {}), ...(named ? { machines: named } : {}), ...(media ? { media } : {}) });
  if (needs?.length) setMinionNeeds(app, id, needs, session.name);
  await ownWrites(); // its build owner and the reply read the row back (#1244)
  // It is made: a stuck disk here delays its place on the board, and doesn't leave it half made (#3080).
  if (body.cabal != null) await untilSaved(() => putOnCabal(app, { id, project_id: project.id, title }, body.cabal, session.name, cabal?.row));
  else if (leads) await untilSaved(() => store.ensureCabal(id, project.id));
  const ownBuild = owner ? (store.getTicket(id)?.build ?? null) : null;
  if (ownBuild) store.setSetting(buildOwnerKey(project.id, ownBuild), id);
  // And it is that turn's asker's ask (#255), so its messages back count as theirs.
  const asker = caller && !picked && store.turnAsker(caller.id);
  if (asker && asker !== caller!.person_id) store.setSetting(askerKey(id), asker);
  // The ideas ledger (#1150): a minion started from a handoff (a brief naming one) marks its idea started, a chained one too.
  try {
    const shared = projectSharedDir(app.dataDir, project.id);
    const rel = handoffIn(message, shared);
    if (rel) await store.ideas.linkHandoff(project.id, shared, rel, store.getTicket(id)!);
  } catch (e) {
    console.error(`ideas: linking #${id}: ${(e as Error).message}`);
  }
  // A split scheme's other Taskmasters read it in their next turn's digest (#919).
  if (store.isSplit(project.id)) {
    const by = caller?.kind === 'coordinator' ? caller : null;
    const who = !by ? session.name : by.coordinator_of == null ? 'The Overlord' : `${store.getUser(by.coordinator_of)?.name ?? 'Someone'}'s ${AGENT_NAME}`;
    store.noteDigest(project.id, by?.id ?? 0, `${who} started #${store.getTicket(id)!.number} ${title}`);
  }
  if (estimate) store.setSetting(budgetKey(id), { estimate } satisfies BudgetState);
  // Over START_CARD_USD, an agent's brief waits for a person's start card; a person starting their own is their OK. Every message
  // to it is held meanwhile (runner.send), a chained one's brief too.
  if (caller && estimate && estimate > START_CARD_USD && !(cabal?.usd && estimate <= cabal.usd)) {
    const t = store.getTicket(id)!;
    const owner = store.minionOwner(t);
    const to = owner != null ? store.getUser(owner)?.name : undefined;
    const card = postCard(app, t, { questions: [startCard(t.number!, title, estimate)], startCost: estimate, ...(to ? { to } : {}) });
    store.setSetting(startHoldKey(id), { usd: estimate, card: card.id });
    // Not sealed (#1757): it waits on a person, so it lists and counts as needing one; the setting above holds its turns.
    if (!follow) store.updateTicket(id, { note: startNote(estimate) });
    notes.push(
      `Held: its brief expects about ${money(estimate)}, over ${money(START_CARD_USD)}, so no turn runs until a person answers its start card (${card.href}): Start, or Split first (it is dismissed and you split the brief). It isn't sealed: it shows as waiting on a person. Link that card in your reply; you can't answer it or start it yourself.`,
    );
  }
  if (follow) {
    const { leader, when } = follow;
    waiters.chain({ ticket: id, after: leader.id, when, message: brief0, from: session.name, base: follow.base, since: follow.since });
    store.updateTicket(id, { state: 'parked', note: `starts when #${leader.number} ${chainIs(when, leader.build, leader.build != null && store.getSetting<number>(buildOwnerKey(leader.project_id, leader.build)) === leader.id)}` }, { kind: session.agent === undefined ? 'person' : 'agent', name: session.name });
    runner.emit(id, 'note', {
      text: `Created by ${session.name}; its brief is held until #${leader.number} ${leader.title}'s work ${chainIs(when, leader.build, leader.build != null && store.getSetting<number>(buildOwnerKey(leader.project_id, leader.build)) === leader.id)}. Messages to it wait for that start; Unseal starts it now.`,
    });
    runner.broadcastTicket(id);
    notes.push(`Sealed: it starts by itself once #${leader.number}'s work ${chainIs(when, leader.build, leader.build != null && store.getSetting<number>(buildOwnerKey(leader.project_id, leader.build)) === leader.id)}. Messages to it are held for that start; message_ticket with \`unpark\` starts it now.`);
  } else {
    runner.send(id, session.name, brief0, [], { brief: true, ...(session.agent === undefined ? { go: true as const } : {}) }); // a person's new minion starts in a paused scheme too (#2803)
  }
  if (repeat.length) {
    const tier = stepped ? { from: tierWas, to: tierLabel(model, effort) } : null;
    notes.push(flagNote(repeat, tier));
    runner.emit(id, 'note', { text: `Third-fix flag: looks like ${repeat.map((m) => `#${m.number}`).join(', ')}, so its brief starts with "diagnose first"${tier ? ` and it runs on ${tier.to}` : ''}.` });
  }
  // A Plot has its own branch by default (#2272); without one only when Builds is off or its members are all in other schemes, which can't be told apart here, so a warning.
  if (body.lead === true && !owner && !build && project.builds !== 'off')
    notes.push("Plots get a branch by default: a Plot goes without one only when the scheme's Builds setting is off, or all its members are in other schemes (they ship to their own main). Otherwise make it with build and build_owner: true, as the Taskmaster prompt says. It was still created.");
  const where = whereLine(app, { id, project_id: project.id });
  if (where) notes.push(where);
  const from = notes.length; // the brief's warnings are the notes from here on
  // A brief an agent wrote (the Taskmaster's) is checked for its person's words and done-when (#1108); a person's own typed ask is already their words.
  if (caller) {
    const warning = briefWarning(briefText, planned.type?.[0]);
    if (warning) notes.push(warning);
    const stops = shipsByItself(project) ? shipGoWarning(briefText) : null;
    if (stops) notes.push(stops);
    // A check that fails says nothing: it only ever warns.
    const names = await namesWarning(briefText, { repo: project.repo_dir, lead: leads, refs: ['main', 'origin/main', 'HEAD', ...(build ? [`build/${build}`] : [])] }).catch(() => null);
    if (names) notes.push(names);
    // Every minion it waits for, down the chain: a pick's second piece starts after its first, which starts after another.
    const held = new Map(waiters.chains().map((c) => [c.ticket, c.after]));
    const after: number[] = [];
    for (let t = leader; t && !after.includes(t.number!); t = store.getTicket(held.get(t.id) ?? 0)) after.push(t.number!);
    const claim = { text: briefText, after, build };
    const shipped = await shippedWarning([claim], { repo: project.repo_dir, open: openMinion(store, project.id), advice: (list) => `The minion was still created and start_after can't be added now: tell it with message_ticket to wait until ${list} ships, or ignore this if that work is on main.` }).catch(() => null);
    if (shipped) notes.push(shipped);
    notes.push(...proofWarnings(briefText, proofContext(app, project.id, id, title, leader, needs ?? [], [runsOn?.name, ...namedTools(named)])));
    if (estimate == null) notes.push(`Cost check: the brief has no "Expected cost: $N" line (citadel:briefing, part 8), so its budget marks use the usual cost for its type. Put one in your next brief.`);
  }
  // The Taskmaster's create_ticket checks for look-alikes before it creates (#488); startChecks covers the rest.
  void startChecks(app, project.id, id, session.name, caller, `${title}\n${message}`);
  return { ...ticketView(app, id), notes, warnings: notes.slice(from) };
}
