// A minion's hand-off to the server (#706) and the checks it must pass, for both who start one: the minion itself
// (hand_off_land) and, since #1930 (Josh, 2026-11-25, "Yes, server ships it"), a member's Ship It on a card the minion
// posted with its hand-off prepared, which the server ships with no turn and no worker.
import { access, readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { needsGo } from '../public/shipping.js';
import { APP_NAME } from './appname.ts';
import { armedKey } from './db-keys.ts';
import { criticRefusal } from './critic-gate.ts';
import type { Ticket } from './db.ts';
import { fixLine, fixProofProblem, parseFixProof } from './fix-proof.ts';
import { gitOut } from './git.ts';
import { HANDOFF_FIX, HttpError, oneOf, str, untilSaved, type App } from './http.ts';
import { landArgs, landConflict, landPhase, type Handoff, type Landing, type LandResult } from './land.ts';
import { pacificStamp } from './pacific.ts';
import { reviewRefusal } from './review-gate.ts';
import type { ChangeBy } from './db/wait-records.ts';
import { asksAnyway, AUTO_LINE, shipHold, shipsByItself, type Hold } from './ship-hold.ts';
import { holdsLane, pipelineChanges, sharedPipelineFiles, SHIP_LANE } from './ship-lane.ts';
import { defaultBranch } from './release-targets.ts';
import { parseLearned, touchedFiles } from './ship-lessons.ts';
import { givenWords, type Words, wordsReply } from './ship-words.ts';
import { offSkills } from './skills.ts';
import { thrown } from './thrown.ts';
import { shippedAt } from './wake.ts';
import { inBuild } from './workspace.ts';
import { armForLane, joinLane, takeFreeLane } from './armed-handoff.ts';
import { shipPrepKey } from './waits-on.ts';
import { COMMAND_MS } from './exec.ts';
import { owedRefusal } from './owed-steps.ts';
import { execFile } from './program-thread.ts';

/** A hand-off that passed every check, ready for startHandoff. */
interface Ready {
  cwd: string;
  env: Record<string, string>;
  args: string[];
  h: Handoff;
  /** What it changes for people; null when it came with none, left out on a re-queue, whose words are saved already. */
  words?: Words | null;
}

const hasLand = (cwd: string) =>
  access(join(cwd, 'tools', 'land.sh')).then(
    () => true,
    () => false,
  );

/**
 * tools/commit-titles.sh's refusal, over the commits land.sh gives it (lost_title in tools/land/prepare.sh), or null: fine, or
 * no verdict (no such script here, a git error, a hang), which land.sh's own check then settles.
 * It runs the branch's own script, so with land.sh's environment, never the server's. A build's ship isn't checked there either.
 */
function lostTitle(cwd: string, env: Record<string, string>, args: string[]): Promise<string | null> {
  if (args[0] === '--build') return Promise.resolve(null);
  const range = args[0] === '--into' ? [`refs/heads/${args[1]}`] : ['--cherry-pick', '--right-only', 'main...HEAD'];
  return new Promise((done) => {
    execFile(join(cwd, 'tools', 'commit-titles.sh'), range, { cwd, env, timeout: 30_000 }, (err, out) => done(err?.code === 1 ? out.trim() || null : null));
  });
}

/**
 * Whether a minion's handed-off ship is still in line or running (#3016). hasHandoff alone stays true while a ship that
 * ended is being reported, which is when its wake starts. Unread is false: the kit's status line check then judges as usual.
 */
export const shipInLine = async (landings: Pick<App['landings'], 'hasHandoff' | 'look'>, ticketId: number) => landings.hasHandoff(ticketId) && (await landings.look(ticketId).catch(() => null))?.code === null;

/**
 * Every check a hand-off must pass; throws the refusal. `caller` is the calling turn's token, or with no turn calling, what
 * throws if one has started meanwhile: minting a token here would cut that turn off its tools.
 */
export async function checkHandoff(app: App, ticket: Ticket, body: Record<string, unknown>, caller: string | (() => void)): Promise<Ready> {
  if (ticket.kind !== 'ticket' || !ticket.cwd) throw new HttpError(403, 'Only a minion with a worktree lands with tools/land.sh');
  if (!(await hasLand(ticket.cwd))) throw new HttpError(404, 'This worktree has no tools/land.sh: land the way the scheme instructions say');
  // No risk label is high (Q10, Build 4): a scheme whose pre-ship review is off, with nothing else giving the label, has every ship wait for a person's go.
  const labeller = app.store.reviews.labelGiver(ticket.project_id);
  const unlabelled = labeller ? '' : "this scheme's pre-ship review is off and nothing else gives the risk label";
  const h: Handoff = unlabelled
    ? { summary: str(body.summary, 'Summary', 300, HANDOFF_FIX), risk: 'high', reason: `No risk label: ${unlabelled}${typeof body.risk_reason === 'string' && body.risk_reason.trim() ? `. ${body.risk_reason.trim()}` : ''}`.slice(0, 300) }
    : { summary: str(body.summary, 'Summary', 300, HANDOFF_FIX), risk: oneOf(body.risk, ['low', 'medium', 'high'], 'Risk') as Handoff['risk'], reason: str(body.risk_reason, 'Risk reason', 300, ': call hand_off_land again with risk_reason: one line on why that label, plus what you chose not to fix') };
  // The scheme's go threshold (#1043, Shipping in Minion rules): from that label up, a change ships only on a person's go.
  // A feeder's merge into its build branch is covered by the build's go card (buildLines in prompts.ts).
  const project = app.store.getProject(ticket.project_id);
  const goFrom = project?.go_from ?? 'high';
  const hasGo = typeof body.go === 'string' && !!body.go.trim();
  const reviewOff = !!project && offSkills(project).includes('self-review');
  if (body.into === undefined && (unlabelled || needsGo(goFrom, h.risk)) && !hasGo && body.fix_proof !== undefined && !unlabelled && goFrom !== 'all' && !reviewOff) {
    // #1398 (Cara, 2026-11-20, "Fixes ship; data still asks"): a bug fix that proves itself ships with no go, and its
    // shipped line says so. Not where every change waits for a person, nor with no label; data and auth always ask.
    let proof;
    try {
      proof = parseFixProof(body.fix_proof);
    } catch (err) {
      throw new HttpError(400, thrown(err).message!);
    }
    const why = await fixProofProblem(ticket.cwd, proof, app.store.props.forTarget('minion', ticket.id).type);
    if (why) throw new HttpError(400, `Not handed off as a fix without a go: ${why}. Ask with a ship card (kind ship) and hand it off with go instead`);
    // The reason carries the line, so the shipped line says it (and Releases reads it there) without a field in land.ts, a pipeline file.
    h.reason = `${h.reason.replace(/[.\s]+$/, '')}. ${fixLine(proof)}`;
  } else if (body.into === undefined && goFrom === 'auto' && h.risk === 'high' && !unlabelled && !reviewOff && !hasGo) {
    // #2848 (Cara, 2026-12-22): it ships by itself while ships and main are healthy (shipHold), but for the kinds that always ask.
    const why = await asksAnyway(app, ticket, body.risk_kind);
    if (why) throw new HttpError(400, `Not handed off: this high-risk change waits for a person's go, since ${why}. Ask with a ship card (kind ship), or pass go naming who gave it and when. A bug fix that proves itself passes fix_proof instead (self-review skill, "The go threshold")`);
    h.reason = `${h.reason.replace(/[.\s]+$/, '')}. ${AUTO_LINE}`; // as fixLine's: the shipped line says it with no field in land.ts
  } else if (body.into === undefined && (unlabelled || needsGo(goFrom, h.risk))) {
    if (!hasGo)
      throw new HttpError(
        400,
        unlabelled
          ? `Not handed off: ${unlabelled}, so this ship waits for a person's go. Ask with a ship card (kind ship), then hand it off again with go naming who gave it and when`
          : `In this scheme ${goFrom === 'all' ? 'every change' : `a ${h.risk}-risk change`} ships only on a person's go: name who gave it and when in go, or ask with a ship card (kind ship) first${goFrom === 'all' || reviewOff ? '' : '. A bug fix that proves itself passes fix_proof instead (self-review skill, "The go threshold")'}`,
      );
    h.go = str(body.go, 'Go', 200);
  } else if (body.into === undefined && project && offSkills(project).includes('self-review')) {
    // Cara's Q10 (#1062, ADR 0014): with self-review off nothing labels a change's risk, so every ship waits for a person's go.
    if (typeof body.go !== 'string' || !body.go.trim()) throw new HttpError(400, "This scheme has turned self-review off, so every change ships only on a person's go: name who gave it and when in go, or ask with a ship card (kind ship) first");
    h.go = str(body.go, 'Go', 200);
  }
  // A blocking reviewer or critic whose last verdict on this minion failed holds the ship (Q7, Block or advise), a feeder's merge too, until it passes or a person gives the go.
  const holds = app.store.reviews.holds(ticket.project_id, ticket.id);
  if (holds.length && !h.go) {
    if (typeof body.go !== 'string' || !body.go.trim())
      throw new HttpError(
        400,
        `Not handed off: ${holds.map((x) => `${x.name} (\`${x.slug}\`, last verdict ${x.verdict})`).join(', ')} ${holds.length > 1 ? 'block' : 'blocks'} this ship. Fix what it found and run it again until it passes (record each round with review_set run), or ask a person with a ship card (kind ship) and hand it off again with go naming who gave it and when`,
      );
    h.go = str(body.go, 'Go', 200);
  }
  if (body.deploy !== undefined && typeof body.deploy !== 'boolean') throw new HttpError(400, 'deploy must be true or false');
  if (body.deploy === false) h.deploy = false;
  if (body.stay_open !== undefined && typeof body.stay_open !== 'boolean') throw new HttpError(400, 'stay_open must be true or false');
  if (body.waiting_on !== undefined && body.stay_open !== true) throw new HttpError(400, 'waiting_on goes with stay_open: true');
  if (body.stay_open === true) {
    h.stayOpen = true;
    if (body.waiting_on !== undefined) h.waitingOn = str(body.waiting_on, 'waiting_on', 120);
  }
  // A step by hand still owed (#3141). Only where the minion can answer (its own call, or posting a ship card): a click or an armed
  // ship goes, and the close at its end keeps the minion open (keptOpen, deployLive).
  const owed = typeof caller === 'string' && !h.stayOpen && owedRefusal(app.store, ticket.id);
  if (owed) throw new HttpError(409, `Not handed off: ${owed}`);
  let args: string[];
  try {
    args = landArgs(body, ticket.cwd);
  } catch (err) {
    throw new HttpError(400, thrown(err).message!);
  }
  // The critic gate (#1504): a critic this change matches runs before the ship, a feeder's merge too.
  const unjudged = await criticRefusal(app.store.reviews, { ...ticket, cwd: ticket.cwd! }, args, body.fix === true);
  if (unjudged) throw new HttpError(400, unjudged);
  // The build minion's take-in of main isn't the end of its work: a clean one would dismiss it mid-build.
  if (args.includes('--full')) throw new HttpError(400, 'A build minion takes main in within its turn: run tools/land.sh --into build/<n> --full yourself (in a container, the land tool)');
  // As land.sh's own first check, but now, before the minion ends its turn on a land that would refuse at once.
  const dirty = await new Promise<string>((done) => execFile('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: ticket.cwd!, timeout: COMMAND_MS }, (err, out) => done(err ? `git status failed: ${err.message}` : out.trim())));
  if (dirty) throw new HttpError(409, `Not handed off: your worktree has uncommitted changes. Commit them first.\n${dirty.slice(0, 2000)}`);
  // The review gate (#1938): a minion's reviewer reads every ship before it goes.
  const unread = await reviewRefusal(app.store, ticket, args, hasGo);
  if (unread) throw new HttpError(400, unread);
  if (typeof caller === 'function') caller();
  if (body.fix === true) h.fix = true;
  if (body.outage === true) h.outage = true;
  const env = landEnv(app, ticket, h, typeof caller === 'string' ? caller : undefined);
  if (body.into === undefined) {
    const shares = await besideRefusal(app, ticket);
    if (shares) throw new HttpError(409, `Not handed off: ${shares}, so it doesn't ship beside it. You are told when the lane is yours; hand off then`);
  }
  // Commit titles, as land.sh's smoke check reads them, but in the minion's own turn (#2897): #2835 was refused in 1 s and lost 22 min to its next turn.
  const lost = await lostTitle(ticket.cwd, env, args);
  if (lost) throw new HttpError(409, `Not handed off: ${lost}`);
  // A branch that wouldn't rebase cleanly is sent back now, in the minion's own turn, not after its wait in line (#770).
  const clash = await landConflict(ticket.cwd, env, args);
  if (clash) throw new HttpError(409, `Not handed off: ${clash}`);
  // The commit a re-queue (#2030) checks the branch still holds, read after the last check that waits.
  const head = await gitOut(['rev-parse', 'HEAD'], ticket.cwd);
  if (head) h.head = head;
  const branch = await gitOut(['symbolic-ref', '-q', '--short', 'HEAD'], ticket.cwd);
  if (branch) h.branch = branch;
  // Its three lines (#1119) ride with the hand-off and queue on a clean land; they never refuse it.
  const learned = parseLearned(body.learned);
  if (learned !== null) {
    h.learned = learned;
    h.touched = await touchedFiles(ticket.cwd, args[0] === '--into' ? [args[1], `origin/${args[1]}`, 'main'] : undefined);
  }
  return { cwd: ticket.cwd, env, args, h, words: givenWords(body) };
}

/** land.sh's environment for a hand-off: the turn's (`token` its own, when one calls), and the hand-off's flags. */
function landEnv(app: App, ticket: Ticket, h: Handoff, token?: string): Record<string, string> {
  const env = app.runner.hostEnv(ticket, token);
  if (h.fix) env.LAND_FIX = '1';
  env.LAND_RISK = h.risk; // land.sh logs whether the ship would ride the quick train (#1912)
  if (h.outage) env.LAND_URGENT = '1'; // its restart skips deploy.sh's starved-box hold (#1417)
  // Fast mode (#1017): low and medium lands go live on the smoke check; every land in the scheme is let through on known reds.
  const scheme = app.store.getProject(ticket.project_id);
  if (scheme?.land_mode === 'fast') {
    if (h.risk !== 'high') env.LAND_FAST = '1';
    const known = app.fastMode?.knownRed(ticket.project_id);
    if (known) env.LAND_KNOWN_RED = known;
  }
  return env;
}

const buildOf = (args: string[]) => (args[0] === '--into' ? args[1] : null);

/** The land tool's ship: tools/land.sh started for a turn that waits for its output, and its words saved. A call while one runs changes nothing. */
export async function startLand(app: App, ticket: Pick<Ticket, 'id' | 'project_id'>, cwd: string, env: Record<string, string>, args: string[], body: Record<string, unknown>): Promise<Landing & { words?: string }> {
  const running = (await app.landings.look(ticket.id))?.code === null;
  const run = await app.landings.start(ticket.id, cwd, env, args);
  if (running || run.code !== null) return run;
  await untilSaved(() => app.store.shipWords.say(ticket, givenWords(body), 'ship', buildOf(args))); // it runs now: an error would lose them (#3153)
  return { ...run, words: wordsReply(body, app.store.shipWords.waiting(ticket.id, 'ship')) };
}

/** The land tool's look at its ship: one that ended well finishes its words. */
export async function lookLand(app: App, ticketId: number): Promise<Landing | null> {
  const run = await app.landings.look(ticketId);
  if (run?.code === 0 && !app.landings.hasHandoff(ticketId)) app.store.shipWords.landedHere(ticketId);
  return run;
}

/** An armed hand-off's words, kept if it is ruled out and handed off again; not over those of a ship still running, or ended and not reported yet. Before it is armed: a refused save then arms nothing, and it can be asked for again (#3153). */
export async function keepWords(app: App, ticket: Ticket, words: Words | null) {
  const run = await app.landings.look(ticket.id);
  // Once its words are finished, an ended ship still reporting (its app deploys) has none left to protect.
  const owed = app.landings.hasHandoff(ticket.id) && app.store.shipWords.waiting(ticket.id, 'ship');
  if (run?.code !== null && !owed) app.store.shipWords.say(ticket, words, 'ship');
}

/** What a posted ship card's reply says when its hand-off came with no words. */
export function wordlessCard(app: App, ticketId: number, { args }: Prepared): string | null {
  return givenWords(args) ? null : `The ship on this card: ${wordsReply({}, app.store.shipWords.waiting(ticketId, 'ship'))}`;
}

/** Start it: land.sh runs and the minion shows as landing. False when a landing already runs for it. `again`: a re-queue (#2030), in its ended hand-off's place. */
export async function startHandoff(app: App, ticket: Ticket, { cwd, env, args, h, words }: Ready, by?: ChangeBy, again = false): Promise<boolean> {
  if (!(await app.landings.handOff(ticket.id, cwd, env, args, h, again))) return false;
  // It runs now, whatever the disk does: a refused save here would report it as not started (#3080).
  if (words !== undefined) await untilSaved(() => app.store.shipWords.say(ticket, words, 'ship', buildOf(args)));
  await untilSaved(() => app.store.claims.handedOff(ticket.id));
  app.store.deleteSetting(armedKey(ticket.id)); // a ship that started outdates one armed before it (#2046)
  app.store.deleteSetting(shipPrepKey(ticket.id)); // the go's "preparing the ship" ends with its hand-off (#2339)
  app.runner.places.refused(ticket.id, false);
  app.runner.shipHandedOff(ticket.id);
  app.store.updateTicket(ticket.id, { state: 'outside', note: landPhase('') }, by);
  app.runner.broadcastTicket(ticket.id);
  return true;
}

/**
 * Whether the branch at `cwd` holds the same change as `head`, its commit at the hand-off: the same commit, or land.sh's
 * rebase of it: the same lines added and removed, whitespace and all, from where each left main. Any edit is a move.
 */
export async function sameChange(cwd: string, head: string): Promise<boolean> {
  const now = await gitOut(['rev-parse', 'HEAD'], cwd);
  if (!now) return false;
  if (now === head) return true;
  const lines = async (tip: string) => {
    const base = await gitOut(['merge-base', 'main', tip], cwd);
    const diff = base && (await gitOut(['diff', '--no-color', '--no-ext-diff', '--no-renames', '-U0', base, tip], cwd, { trim: false }));
    return typeof diff === 'string' ? diff.replace(/^(index |@@ ).*\n/gm, '') : null;
  };
  const [was, is] = await Promise.all([lines(head), lines(now)]);
  return was !== null && was === is;
}

/** The test files a refusal's output says failed in the full run and passed alone, every run's. */
const aloneFiles = (output: string) => [...new Set([...output.matchAll(/run-tests: (\S+\.test\.ts): failed in the full run, passed alone/g)].map((m) => m[1]))];

/**
 * The broken test among `files` (#1487: red in too many of the last hours' runs), by land.sh's own tools/known-flakes.ts;
 * land.sh asks it only of a first CI red's files, never of the fresh run's. '' when none is; null when it can't tell.
 */
export function brokenTest(files: string[], branch: string, env: Record<string, string>, script = join(import.meta.dirname, '..', 'tools', 'known-flakes.ts')): Promise<string | null> {
  return new Promise((done) =>
    execFile(process.execPath, ['--no-warnings', script, branch, ...files], { env, timeout: 30_000 }, (err, out) => {
      const broken = /^broken test, not a flake: (\S+)/m.exec(out ?? '');
      done(broken ? broken[1] : out ? '' : err ? null : '');
    }),
  );
}

/**
 * Put a hand-off refused through no fault of its change (requeueReason) back in line, as its minion handed it off, with no turn (#2030, Josh, 2026-11-25,
 * "Yes, re-queue it"). At the end of the line, like any hand-off: land.sh's own keeps in place (flake_keep) are used up by
 * now, and the time behind the others is time for the load to pass. Null once it is in line; else why not, for the wake.
 */
export async function requeueShip(app: App, ticketId: number, h: Handoff & { args: string[] }, output: string): Promise<string | null> {
  const t = app.store.getTicket(ticketId);
  if (!t || t.kind !== 'ticket' || !t.cwd) return 'it has no worktree';
  const why = async () => {
    const now = app.store.getTicket(ticketId);
    if (!now || now.status === 'closed') return 'you were dismissed';
    if (app.runner.parked(now)) return 'you were sealed';
    if (app.runner.busy(ticketId)) return 'your turn was running';
    if (await app.landings.wasTalked(ticketId)) return 'someone wrote to you while it was in line';
    return null;
  };
  const early = await why();
  if (early) return early;
  if (!h.head) return "its hand-off didn't record the commit it was at";
  // A land.sh cut off mid-way (#2051) can leave a rebase stopped with a clean tree, or main already moved. Before sameChange
  // (#3096): once main has the rebased branch, the branch has no diff of its own left to compare.
  if (!(await gitOut(['symbolic-ref', '-q', 'HEAD'], t.cwd))) return 'your worktree is not on its branch (a rebase may be in progress)';
  const target = await shipTarget(t.cwd, h.args);
  const left = await gitOut(['cherry', target, 'HEAD'], t.cwd); // '+' a commit not there; a ship train's copy of one is '-'
  if (left === null) return `it couldn't tell whether your commits are already on ${target}`;
  if (await shippedAt(t.cwd, target, h)) return `your commits are already on ${target}, so check what is left to do`;
  if (!(await sameChange(t.cwd, h.head))) return 'your branch moved since the hand-off';
  const dirty = await gitOut(['status', '--porcelain', '--untracked-files=no'], t.cwd);
  if (dirty !== '') return 'your worktree has uncommitted changes or a rebase in progress';
  if (!/^\+/m.test(left)) return `your commits are already on ${target}, so check what is left to do`;
  const lane = (await laneRefusal(app, t)) ?? (h.args.length ? null : await besideRefusal(app, t));
  if (lane) return lane;
  const hold = shipHold(app, t, h);
  if (hold) return `high-risk ships wait now: ${hold.why}. Hand it off again and it goes by itself after`;
  const env = landEnv(app, t, h);
  const alone = aloneFiles(output);
  const broken = alone.length ? await brokenTest(alone, t.branch ?? '', { ...env, LAND_FLAKE_DB: join(app.dataDir, 'coordinator.db') }) : '';
  if (broken === null) return "it couldn't tell whether the failed files are broken tests (tools/known-flakes.ts gave no answer)";
  if (broken) return `${broken} is a broken test, not a flake: red in too many of the last hours' runs`;
  const late = await why();
  if (late) return late;
  const { args, ...rest } = h;
  try {
    if (!(await startHandoff(app, t, { cwd: t.cwd, env, args, h: { ...rest, requeued: true } }, { kind: 'server' }, true))) return 'a ship of yours already ran';
  } catch (err) {
    return `starting it again failed (${thrown(err).message})`;
  }
  return null;
}

/** A minion's newest hand-off: the one not reported yet, else the last one reported (Landings.settled renames it). */
export async function lastHandoff(landings: Pick<App['landings'], 'readHandoff'>, dataDir: string, ticketId: number): Promise<Handoff | null> {
  const pending = await landings.readHandoff(ticketId);
  if (pending) return pending;
  try {
    return JSON.parse(await readFile(join(resolve(dataDir), 'run', 'landings', String(ticketId), 'handoff.done.json'), 'utf8'));
  } catch {
    return null; // never handed off
  }
}

/** The branch a hand-off ships to: its build, or the repo's default branch. */
const shipTarget = async (cwd: string, args: string[]) => (args[0] === '--into' ? args[1] : ((await defaultBranch(cwd)) ?? 'main'));

/** How a killed ship went, when the branch it ships to has its work all the same (#3096), else null. */
export async function shippedAnyway(app: App, ticketId: number, h: Handoff & { args: string[] }, how: (commit: string) => Promise<Pick<LandResult, 'kind' | 'running'>>): Promise<LandResult | null> {
  const t = app.store.getTicket(ticketId);
  if (!t?.cwd) return null;
  const target = await shipTarget(t.cwd, h.args);
  const at = await shippedAt(t.cwd, target, h);
  const [commit, short, subject] = (at && (await gitOut(['log', '-1', '--format=%H%n%h%n%s', at], t.cwd)))?.split('\n') ?? [];
  return commit ? { ...(h.args[0] === '--into' ? { kind: 'landed' as const } : await how(commit)), commit: short, subject } : null;
}

/** A ship card's prepared hand-off: hand_off_land's arguments but the go, and the commit they were tested and reviewed at. */
export interface Prepared {
  args: Record<string, unknown>;
  head: string;
}

/** What a prepared hand-off takes: hand_off_land's arguments for a plain ship to main, less the go, which is the click. */
const PREPARED_KEYS = ['summary', 'words', 'words_page', 'words_try', 'learned', 'risk', 'risk_reason', 'risk_kind', 'fix', 'deploy', 'stay_open', 'waiting_on'];
export const isShipOption = (label: unknown) => /^ship it$/i.test(String(label ?? '').trim());
/** A minion on a tools/land.sh ship path, whose every ship checkHandoff reads. */
const handsOff = async (app: App, ticket: Ticket) => ticket.kind === 'ticket' && !!ticket.cwd && (app.store.getProject(ticket.project_id)?.ship_path ?? 'citadel') === 'citadel' && (await hasLand(ticket.cwd));
/** Whether a ship card here is one the server could ship: outside a build (a build's cards go to its minions). A pull-request scheme's card stays the minion's. */
const serverShips = async (app: App, ticket: Ticket) => (await handsOff(app, ticket)) && !(await inBuild(app.store, ticket));

/**
 * A Ship It card with no hand_off waits for a review too (#3139). Cara, 2026-12-30, picked "Review before Ship It": twice
 * she said yes before the review, which then found real bugs. A feeder's Merge card never comes here.
 */
export async function refuseUnread(app: App, ticket: Ticket): Promise<void> {
  const unread = (await handsOff(app, ticket)) && (await reviewRefusal(app.store, ticket, [], true));
  if (unread) throw new HttpError(400, `Card not posted, since the ship it asks for would be refused: ${unread}. For this card: once the review is back and its findings are fixed, post this card again`);
}

/** Whether checkHandoff would let this high-risk change ship with nobody asked (#2906): no blocking reviewer holds it, and asksAnyway has no reason. */
async function needsNoGo(app: App, ticket: Ticket, args: Record<string, unknown>): Promise<boolean> {
  const { reviews } = app.store;
  const project = app.store.getProject(ticket.project_id);
  // A scheme that has changes tried first has a card of its own to ask.
  if (!project || !shipsByItself(project) || project.try_first !== 'never' || args.risk !== 'high') return false;
  if (!reviews.labelGiver(project.id) || reviews.holds(project.id, ticket.id).length) return false;
  return !(await asksAnyway(app, ticket, args.risk_kind));
}

/** A ship card's hand_off, checked as the hand-off itself will be, so what it refuses is fixed in the minion's turn and not after the click. */
export async function prepareHandoff(app: App, ticket: Ticket, raw: unknown, questions: { multiSelect?: boolean; options: { label: string }[] }[], token: string): Promise<Prepared> {
  const bad = (why: string) => new HttpError(400, `Card not posted: ${why}`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad("hand_off is an object: hand_off_land's arguments, without go");
  if (!(await serverShips(app, ticket))) throw bad("hand_off is for a minion's own ship to main with hand_off_land, not a build's card or a pull request: leave it out and the answer comes to you");
  // The ended live-probe trial's field (ADR 0030): an old prompt may still send it; it is ignored.
  delete (raw as Record<string, unknown>).probe;
  const unknown = Object.keys(raw).filter((k) => !PREPARED_KEYS.includes(k));
  if (unknown.length) throw bad(`hand_off takes no ${unknown.join(', ')} (it takes ${PREPARED_KEYS.join(', ')}; the click is the go)`);
  const ships = questions[0]?.options.filter((o) => isShipOption(o.label)).length;
  if (questions.length !== 1 || questions[0].multiSelect || ships !== 1) throw bad('a card with hand_off asks one question, pick one, with one option labelled "Ship It"');
  const args = { ...raw } as Record<string, unknown>;
  const head = await gitOut(['rev-parse', 'HEAD'], ticket.cwd!);
  if (!head) throw bad("git couldn't read your worktree's commit");
  try {
    await checkHandoff(app, ticket, { ...args, go: 'the click' }, token);
  } catch (err) {
    if (err instanceof HttpError) throw new HttpError(err.status, `Card not posted, since the ship it prepares would be refused: ${err.message}`);
    throw err;
  }
  if (await needsNoGo(app, ticket, args))
    throw bad(
      "this change needs no person's go: high risk ships by itself in this scheme, and nothing here is of a kind that always asks. Call hand_off_land with these same arguments instead, whatever your brief says of high risk. Only when a person asked to see or try this change first: post the card without hand_off, saying so",
    );
  return { args, head };
}

/** Whether a change touches the ship pipeline (tools/pipeline-files.txt, where a repo has one) and so ships only from the `pipeline-lane` claim's holder; null when it may ship. */
export async function laneRefusal(app: App, ticket: Ticket): Promise<string | null> {
  if (holdsLane(app.store.claims, ticket)) return null;
  const changed = await pipelineChanges(ticket.cwd!);
  if (changed === null) return "it couldn't tell whether the change needs the pipeline lane";
  return changed.length ? `${changed[0]} is a pipeline file and you don't hold the pipeline lane` : null;
}

/** Why one let in beside the lane's holder may not hand off after all (#1985): since it was, the two came to share a pipeline file. */
async function besideRefusal(app: App, ticket: Ticket): Promise<string | null> {
  const lane = app.store.claims.besideOf(ticket.project_id, ticket.id);
  const holder = lane && app.store.getTicket(lane.holder);
  if (!holder?.cwd) return null;
  const both = await sharedPipelineFiles(ticket.cwd!, holder.cwd);
  if (both?.length === 0) return null;
  app.store.claims.besideRefused(ticket.id);
  return both ? `you and #${holder.number}, which holds the pipeline lane, both change ${both.join(', ')}` : `it couldn't tell whether you and #${holder.number} share a ship-script file`;
}

/** What the chat and the queue say now that rules out shipping with no turn; null when nothing does. Read again after the slow checks. */
function chatRefusal(app: App, ticketId: number, since: number, what: string): string | null {
  const { store, runner } = app;
  const t = store.getTicket(ticketId);
  if (!t || t.status === 'closed') return 'you were dismissed';
  if (runner.noTurns) return 'this is a preview';
  if (runner.parked(t)) return 'you were sealed';
  if (runner.busy(ticketId)) return 'your turn was running or about to';
  const wrote = store.eventsOfKinds(ticketId, ['user_message'], since).some((e) => {
    const d = JSON.parse(e.data);
    return !d.from && runner.personOf?.(d.author) != null;
  });
  return wrote ? `a person wrote to you after ${what}` : null;
}

/** How a prepared hand-off ships with no turn: since which event the chat must be quiet, and how the refusals name it. */
export interface NoTurnShip {
  /** The event it was prepared at: the card, or the armed line. */
  since: number;
  /** "the card", "you armed it". */
  what: string;
  /** Whose login its pushes, and a failure's wake, run on; null: the minion's own. */
  person: number | null;
  by: ChangeBy;
  /** The go for its shipped line, at any risk. */
  go?: string;
  /** What else rules it out, read again after the slow checks. */
  still?: () => string | null;
}

/**
 * Ship a prepared hand-off now, with no turn (#1930 Ship It, #2046 armed hand-offs), through every guard: not sealed or
 * dismissed, no turn running or due, nobody wrote since, the branch unchanged, and checkHandoff's own checks. Null once
 * it started; else why not, or `{ lane }` when only the pipeline lane stands in the way, `{ hold }` when only a hold does (#2848).
 */
export async function shipPrepared(app: App, ticket: Ticket, prepared: Prepared, o: NoTurnShip): Promise<string | null | { lane: string } | { hold: Hold }> {
  try {
    const clear = () => {
      const now = chatRefusal(app, ticket.id, o.since, o.what) ?? o.still?.();
      if (now) throw new HttpError(409, now);
    };
    clear();
    // A copy of the data (a dev copy) names the live worktrees: nothing pressed there may ship them.
    if (!resolve(ticket.cwd!).startsWith(resolve(app.dataDir) + sep)) return "your worktree isn't in this server's own folder";
    const moved = async () => (await gitOut(['rev-parse', 'HEAD'], ticket.cwd!)) !== prepared.head && `your branch moved since ${o.what}`;
    const early = await moved();
    if (early) return early;
    const held = holdsLane(app.store.claims, ticket);
    const lane = await laneRefusal(app, ticket);
    if (lane) return (await pipelineChanges(ticket.cwd!))?.length ? { lane } : lane;
    const ready = await checkHandoff(app, { ...ticket, person_id: o.person ?? ticket.person_id }, { ...prepared.args, ...(o.go && { go: o.go }) }, clear);
    if (o.go) ready.h.go = o.go; // on its shipped line at any risk
    // The checks take seconds: what came meanwhile still counts, and nothing below the last read of the commit waits.
    const late = await moved();
    if (late) return late;
    clear();
    if (held && !holdsLane(app.store.claims, ticket)) return 'the pipeline lane moved on while the checks ran';
    const hold = shipHold(app, ticket, ready.h);
    if (hold) return { hold };
    if (!(await startHandoff(app, ticket, ready, o.by))) return 'a ship of yours already ran';
    // A ship that fails wakes it on that login, as the turn it stands in for would have run on it.
    if (o.person != null && o.person !== ticket.person_id) app.store.updateTicket(ticket.id, { person_id: o.person });
    return null;
  } catch (err) {
    return thrown(err)
      .message!.replace(/^Not handed off: /, '')
      .replace(/\s+/g, ' ')
      .slice(0, 400);
  }
}

/**
 * A member pressed Ship It: ship it now as its minion prepared it, with no turn. Null once it started, or was armed for
 * the pipeline lane (#2046); else why it goes to the minion as an ordinary answer, or '' for a card the server never
 * ships (a build's, a pull-request scheme's). `record` keeps the answer in the chat, and what the minion's next turn, if
 * it has one, reads of it.
 */
export async function shipOnClick(app: App, ticket: Ticket, card: { event: number; data: { kind?: string; into?: number; handoff?: Prepared } }, answer: { by: string; uid: number | null; picked: string[]; added: boolean; record(held: string): void }): Promise<string | null> {
  const { data } = card;
  if (data.kind !== 'merge' || data.into || !(await serverShips(app, ticket))) return '';
  if (answer.picked.length !== 1 || !isShipOption(answer.picked[0])) return "the pick wasn't Ship It";
  if (answer.added) return 'the answer had words or files added';
  const prepared = data.handoff;
  if (!prepared) return 'the card had no hand-off prepared (hand_off)';
  const go = `${answer.by}, ${pacificStamp(Date.now())}, by Ship It (the server shipped it with no turn)`.slice(0, 200);
  const unsettled = () => {
    const fresh = app.store.eventsOfKinds(ticket.id, ['question'], card.event - 1).find((e) => e.id === card.event);
    return !fresh || JSON.parse(fresh.data).settled ? 'you settled the card meanwhile' : null;
  };
  const by = { kind: 'person', name: answer.by } as const;
  const ship = () => shipPrepared(app, ticket, prepared, { since: card.event, what: 'the card', person: answer.uid, by, go, still: unsettled });
  let why = await ship();
  if (why && typeof why !== 'string' && (holdsLane(app.store.claims, ticket) || takeFreeLane(app, ticket))) why = await ship();
  if (typeof why === 'string') return why;
  if (why && 'lane' in why) {
    // Not the lane's holder (#2046): the click's go waits in the lane's queue, and ships when the lane passes to it.
    // First what a slow disk can refuse: the card is then still open to press again (#3153).
    await keepWords(app, ticket, givenWords(prepared.args));
    joinLane(app, ticket);
    // Then the answer: one written after the armed line would rule its own ship out.
    answer.record(
      `${answer.by} answered your ship card: Ship It. ${why.lane}, so ${APP_NAME} armed your hand-off as you prepared it, with their go: it waits in the lane's queue and ships when the lane passes to you, with no turn of yours. End your turn and don't hand off again; if something rules the ship out then, you are woken with why. If it has to go again and what they approved is unchanged, hand it off with go "${go}".`,
    );
    armForLane(app, ticket, { ...prepared.args, go }, prepared.head, answer.uid, `${answer.by}'s Ship It`, by);
    return null;
  }
  answer.record(`${answer.by} answered your ship card: Ship It. ${APP_NAME} handed your ship off as you prepared it, with no turn of yours. If it has to go again and what they approved is unchanged, hand it off with go "${go}".`);
  app.runner.emit(ticket.id, 'note', { text: `${answer.by} pressed Ship It, so ${APP_NAME} started this ship with no turn.` });
  return null;
}
