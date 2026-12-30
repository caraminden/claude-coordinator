// A turn's folder, filled once its launch is built: the prompt fingerprint a keepalive checks, the session put back from
// the database, the prompt itself and the spec, cloud and machine files its wrapper starts from.
// Moved out of runner.ts's launchTurn (#2624, ADR 0024): it takes what it needs from the Runner as `TurnFolderDeps`.
import { rm, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import type { AltThreads } from './alt-threads.ts';
import { exists } from './build-output.ts';
import { accountDir, type TurnPlace } from './claude-link.ts';
import type { ClaudeEvent, ContentBlock } from './claude-events.ts';
import { CLOUD_PLACE, type CloudPool } from './cloud-pool.ts';
import type { Project, Store, Ticket } from './db.ts';
import type { Fresh } from './fresh.ts';
import { changedParts, claudeStamp, contextText, fingerprint, keepaliveKey, prefixParts, treeHash, turnDate, type KeepaliveSeries } from './keepalive.ts';
import type { KeepaliveRun } from './keepalive-run.ts';
import { containerFiles, type TurnLaunches } from './launch-build.ts';
import type { RunnerNeeds } from './machine-needs.ts';
import { placeTurn } from './machine-turn.ts';
import type { NeedsWait } from './needs-wait.ts';
import { promptHashes } from './prompt-hashes.ts';
import type { Holds } from './prompt-hold.ts';
import { COMPACT_COMMAND, freshStartText, LOST_DIGEST_ENTRIES, loadImages, lostSessionText, promptMessage, promptText } from './prompts.ts';
import { mergeTaskmasterMemory, projectSlug, restoreSession, storedPaths, transcriptPath } from './sessions.ts';
import { thrown } from './thrown.ts';
import { unreachedKey } from './turn-keys.ts';
import { TURN_NODE, wrapperSpec } from './turn-launch.ts';
import type { QueuedMessage } from './turn-messages.ts';

/** What filling a turn's folder needs from the Runner. */
export interface TurnFolderDeps {
  store: Store;
  emit(ticketId: number, kind: string, data: unknown): unknown;
  now(): number;
  payerOf(uid: number | null): number | null;
  turnSecrets: Map<number, Map<string, string>>;
  keepaliveRun(): KeepaliveRun;
  fresh(): Fresh;
  promptHolds(): Holds;
  altThreads(): AltThreads;
  cloud(): CloudPool;
  needs(): RunnerNeeds | null;
  needsWait(): NeedsWait;
  /** This server has handed its turns to the next one. */
  detached(): boolean;
}

/** What launchTurn decided before the folder, that the folder's files are made from. */
export interface TurnFolderInput {
  project: Project;
  ticket: Ticket;
  batch: QueuedMessage[];
  built: Awaited<ReturnType<TurnLaunches['buildLaunch']>>;
  person: number | null;
  model: string | null;
  effort: string | null;
  keepalive: boolean;
  step: 'handoff' | 'compact' | undefined;
  codex: boolean;
  gemini: boolean;
  /** A fresh session's first turn starts from the old session's handoff. */
  handoff: string | null;
  /** System lines after the session's own, before the batch: hand-back, cancelled close, digest, waiting minions. */
  lines: QueuedMessage[];
  memoryDir: string | null;
  filesDir: string | null;
  /** The Codex or Gemini thread it resumes. */
  resume: string | null;
  /** Where startPlace placed it: 0 here, CLOUD_PLACE, or a machine's id. */
  at: number;
  worker: { id: number; name: string } | null;
  place: TurnPlace;
}

/**
 * Fills the turn's folder. Undefined when a keepalive has nothing to keep warm (its prompt changed, or no session):
 * its series is stopped, the folder removed and the turn's secrets dropped.
 */
export async function writeTurnFolder(d: TurnFolderDeps, i: TurnFolderInput) {
  const { project, ticket, batch, built, person, model, effort, keepalive, step, codex, gemini, handoff, memoryDir, filesDir, resume, at, worker, place } = i;
  const { plan, dir, system, parts, pins, github, hold } = built;
  let { context } = built;
  const { command, args, env, configDir } = plan;
  // What its cached prefix is built from (#862), before --resume joins the arguments: a keepalive runs only while it is the
  // one its last real turn cached. A minion's alone: Taskmasters and Codex get no keepalives.
  const fpParts =
    ticket.kind === 'coordinator' || codex || gemini || !ticket.cwd
      ? null
      : prefixParts({
          dir,
          systemPrompt: system,
          args,
          files: plan.files,
          env,
          pinned: await treeHash(pins.MCP_DIR),
          claude: await claudeStamp(command, env.PATH),
          context: await contextText(
            ticket.cwd,
            configDir,
            [ticket.cwd, project.repo_dir].filter((p): p is string => !!p).map((p) => join(configDir, 'projects', projectSlug(p), 'memory', 'MEMORY.md')),
          ),
          date: turnDate(Date.now(), env.TZ),
        });
  const fp = fpParts && fingerprint(fpParts);
  if (keepalive) {
    const s = d.store.getSetting<KeepaliveSeries>(keepaliveKey(ticket.id));
    if (!fp || s?.fp !== fp) {
      console.log(`[keepalive] minion ${ticket.id}: its prompt changed since its last turn (${changedParts(s?.parts ?? {}, fpParts ?? {}).join(', ')}), so its keepalives stop`);
      d.keepaliveRun().stopSeries(ticket.id, 'dirty');
      await rm(dir, { recursive: true, force: true });
      d.turnSecrets.delete(ticket.id);
      return;
    }
  }
  const hashes = promptHashes(parts, plan.env, model, effort, d.payerOf(person), !!hold?.decision.held);
  // Written before anything of the minion's changes below, so a launch that can't be written leaves who it runs for as it was.
  for (const f of plan.files) await writeFile(join(dir, f.name), f.text, f.mode === undefined ? {} : { mode: f.mode });

  // The session's transcript, task list and memory live in the database too; put back anything this
  // config dir lacks (another account, a fresh machine) before resuming.
  let restoreFailed = false;
  let had: Set<string> | null = null;
  // A session that is gone for good: the fresh one starts from a short digest of the chat (#899).
  let lost: { text: string; entries: number } | null = null;
  try {
    const restored = await restoreSession(d.store, ticket, project, configDir);
    // Everything stored is back now, but for notes deleted since, so the end-of-turn save may prune what the turn deletes.
    had = storedPaths(d.store, ticket, project);
    if (restored) console.log(`Ticket ${ticket.id}: restored the Claude session from the database (${restored} file${restored === 1 ? '' : 's'}).`);
  } catch (err) {
    d.emit(ticket.id, 'note', { text: `Could not restore the session from the database: ${thrown(err).message}` });
    restoreFailed = true;
  }
  // With no copy of its transcript on this login or in the database, --resume would fail every turn from now on.
  // A restore that failed (disk full, say) still resumes and fails loudly: the database's copy may be fine.
  const transcript = ticket.session_id ? transcriptPath(configDir, ticket.cwd, ticket.session_id) : null;
  // One claude couldn't open where its last turn ran, though it looked to be there (#2252), isn't tried again.
  const unreached = !!ticket.session_id && d.store.getSetting<string>(unreachedKey(ticket.id)) === ticket.session_id;
  if (ticket.session_id && transcript && !unreached && (restoreFailed || (await exists(transcript)))) {
    if (!codex && !gemini) args.push('--resume', ticket.session_id);
  } else if (keepalive) {
    // No session to keep warm: its next real turn says so.
    d.keepaliveRun().stopSeries(ticket.id, 'failed');
    await rm(dir, { recursive: true, force: true });
    d.turnSecrets.delete(ticket.id);
    return;
  } else if (ticket.session_id) {
    lost = lostSessionText(ticket.session_id, ticket.note, chatDigest(d.store, ticket.id, batch));
    d.emit(ticket.id, 'note', {
      text: `This minion's conversation (session ${ticket.session_id}) ${unreached ? "couldn't be opened where its last turn ran" : "isn't on this Claude login or in the database"}, so this turn starts a fresh session. Its branch, worktree and chat are all still here; Claude doesn't remember the earlier turns, so it starts from ${lost.entries ? `its status note and its last ${lost.entries} chat entries` : 'its status note'}.`,
    });
    d.store.updateTicket(ticket.id, { session_id: null });
    d.store.deleteSetting(unreachedKey(ticket.id));
  }
  // The Taskmaster's auto-memory moved to the repo memory (#98); bring its old notes along once.
  // shortcut: mergeMemory's own calls are sync, but a merge renames the old folder away, so after the first turn this off-thread look is all that runs.
  const oldMemory = memoryDir && join(configDir, 'projects', projectSlug(ticket.cwd), 'memory');
  // Never the minions' folder the Taskmaster's own sits in (#2652): a Taskmaster working in the repo itself would move every minion note.
  if (memoryDir && oldMemory && oldMemory !== memoryDir && oldMemory !== dirname(memoryDir) && (await exists(oldMemory))) {
    try {
      mergeTaskmasterMemory(d.store, ticket, oldMemory, memoryDir);
    } catch (err) {
      d.emit(ticket.id, 'note', { text: `Could not move the Taskmaster's old memory into ${memoryDir}: ${thrown(err).message}` });
    }
  }

  if (hold && !keepalive) {
    let h = hold.decision;
    // A session that turned out lost starts a new one. The held prompt and its note together are the current rules,
    // so it keeps both and the new session adopts the hold (ran fills in its id); only a note about going back is moot.
    if (lost) {
      h = { ...h, record: { ...h.record, session: null } };
      if (h.note && !h.held) {
        delete parts.turn.rulesChanged;
        context = promptText(parts.turn);
      }
    }
    // A /compact step carries no note, so it has delivered none.
    d.promptHolds().save(ticket.id, step ? { ...h, record: { ...h.record, pending: undefined } } : h);
    if (h.reload) console.log(`[prompt-hold] minion ${ticket.id}: takes the current prompt (${h.reload})`);
  }
  // Refused messages were written before what started this turn (#3092), as were those no turn heard (#3159); they come behind it in the batch, so it decides the turn.
  const early = (m: QueuedMessage) => !!(m.refused || m.rides);
  const asked = [...batch.filter(early), ...batch.filter((m) => !early(m))];
  const prompt =
    step === 'compact'
      ? JSON.stringify({ type: 'user', message: { role: 'user', content: COMPACT_COMMAND } }) + '\n'
      : keepalive
        ? promptMessage(batch, await loadImages(batch))
        : promptMessage(
            [
              ...(context ? [{ author: 'System', text: context, images: [] }] : []),
              ...(github ? [{ author: 'System', text: github.line, images: [] }] : []),
              ...(handoff ? [{ author: 'System', text: freshStartText(await d.fresh().opening(ticket, handoff)), images: [] }] : []),
              ...(lost ? [{ author: 'System', text: lost.text, images: [] }] : []),
              ...i.lines,
              ...asked,
            ],
            await loadImages(batch),
          );
  await writeFile(join(dir, 'prompt.jsonl'), prompt);
  for (const f of ['stream.jsonl', 'stderr.log', 'steer.jsonl']) await writeFile(join(dir, f), '');
  if (codex || gemini) await d.altThreads().handover(dir, ticket.id, person!, codex ? 'codex' : 'gemini', transcript, resume);
  // Holds the turn's token: private, and the wrapper deletes it once read.
  // A cloud turn (#2153): the turn's wrapper runs the cloud driver in claude's place, on the same login and with the same env.
  const flag = (f: string) => (plan.args.includes(f) ? (plan.args[plan.args.indexOf(f) + 1] ?? null) : null); // the minion's model and effort, as its claude would get them
  const cloudJob = at === CLOUD_PLACE && ticket.cwd ? d.cloud().job({ ...ticket, cwd: ticket.cwd }, asked, plan.command, filesDir, d.now(), { model: flag('--model'), effort: flag('--effort') }) : null;
  if (cloudJob) await writeFile(join(dir, 'cloud.json'), JSON.stringify(cloudJob));
  const spec = cloudJob ? { ...plan, command: join(dir, 'pin', 'bin', TURN_NODE), args: [join(dir, 'pin', 'cloud-turn.mjs'), join(dir, 'cloud.json')] } : plan;
  // Its needs go with it, for the start check in its box; not a cloud job's: the cloud takes no minion with needs of its own.
  await writeFile(join(dir, 'spec.json'), JSON.stringify(wrapperSpec(spec, ticket.cwd, cloudJob ? [] : ((at > 0 ? d.needs()?.of(ticket) : d.needsWait().take(ticket.id) ? [] : d.needs()?.atPerigee(ticket)) ?? []))), { mode: 0o600 });
  if (plan.spawn.how === 'container') await containerFiles(dir, place as Extract<TurnPlace, { host: false }>);
  // Its `machine` file and first beat: the machine's agent fetches the folder and starts it (src/machine-turn.ts), from its account's own folder there (#2061).
  const projects = join(dirname(d.store.path), 'projects');
  const roots = [dirname(dir), projects, ...(project.repo_dir && !project.repo_dir.startsWith(projects + sep) ? [project.repo_dir] : [])];
  const state = { ticket: ticket.id, config: { here: configDir, there: join(env.HOME ?? '', accountDir(place.account ?? 1)) } };
  // Not from a server that has handed over: the next one runs the message again and wouldn't know of this turn (#3112).
  if (plan.spawn.how === 'machine') await placeTurn(dir, worker!, { wrapper: plan.spawn.wrapper, cwd: ticket.cwd, home: env.HOME ?? '', roots, state, account: place.account ?? 1, ...(env.COORDINATOR_HOST_REACH ? { host: true as const } : {}) }, () => !d.detached());
  return { fp, fpParts, hashes, restoreFailed, had, cloudJob };
}

/**
 * The chat's last few entries before this turn's messages, oldest first, for a fresh session that lost its old one
 * (#899): people's messages and the minion's replies, each as `[author]: text`.
 */
function chatDigest(store: Store, ticketId: number, batch: QueuedMessage[]): string[] {
  const asked = new Set(batch.map((m) => m.text));
  const out: string[] = [];
  for (const e of store.chatTextEvents(ticketId, 0, LOST_DIGEST_ENTRIES + batch.length + 20).reverse()) {
    const ev: ClaudeEvent & { text?: string; author?: string } = JSON.parse(e.data);
    if (e.kind === 'user_message' && typeof ev.text === 'string' && !asked.has(ev.text)) out.push(`[${ev.author}]: ${ev.text}`);
    else if (e.kind === 'claude') {
      const text = ((ev.message?.content ?? []) as ContentBlock[])
        .filter((b) => b?.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n');
      if (text.trim()) out.push(`[You]: ${text}`);
    }
    if (out.length === LOST_DIGEST_ENTRIES) break;
  }
  return out.reverse();
}
