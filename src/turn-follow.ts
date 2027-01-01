// A running turn's process: started (in the person's container, or as a child), followed through its turn folder (its
// stream read line by line, its exit seen, its loss noticed) and stopped; and the two records of it, TurnState (saved,
// for a restart) and LiveTurn (this server's). What a line means is src/turn-events.ts; what an end means stays in
// runner.ts (finish). Moved out of runner.ts (#3210): it takes what it needs from the Runner as `TurnFollowDeps`.

import { spawn } from 'node:child_process';
import { close, closeSync, fstat, open, openSync, read, readSync, writeFileSync, type Stats } from 'node:fs';
import { access, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { newCalls, type CardPass, type TurnCalls } from './card-wait.ts';
import type { TurnPlace } from './claude-link.ts';
import type { Clock, ClockTimer } from './clock.ts';
import type { Store } from './db.ts';
import { fallbacks } from './fallbacks.ts';
import { placedAt } from './machine-turn.ts';
import type { PromptHashes } from './prompt-hashes.ts';
import type { Activity } from './quiet.ts';
import { runningTurnOff, START_GRACE_MS, type TurnAt } from './running-turn.ts';
import { claudeConfigDir } from './sessions.ts';
import type { SpendState } from './spend-alert.ts';
import type { StatusFields } from './status-trailer.ts';
import { ensureSupervisor, type SupervisorSpec } from './supervisor-client.ts';
import { thrown } from './thrown.ts';
import type { TurnCpu } from './turn-cpu.ts';
import { readExit, type TurnFiles } from './turn-files.ts';
import { alive, TASKMASTER_SLICE, TURN_SLICE } from './turn-launch.ts';
import type { Retries } from './turn-outcome.ts';
import { argInProc } from './wrapper-alive.ts';
import { execFile } from './program-thread.ts';

/** Whether `path` is there, asked off the server's thread (#1808). */
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );
// A kept-open file asked and read off the server's thread (a followed turn's poll, #2134).
const openOff = (path: string) => new Promise<number>((res, rej) => open(path, 'r', (err, fd) => (err ? rej(err) : res(fd))));
const fstatOff = (fd: number) => new Promise<Stats>((res, rej) => fstat(fd, (err, st) => (err ? rej(err) : res(st))));
const readOff = (fd: number, buf: Buffer, at: number) => new Promise<number>((res, rej) => read(fd, buf, 0, buf.length, at, (err, n) => (err ? rej(err) : res(n))));

/**
 * What a running turn's restart recovery needs, kept in the settings table under `turn:<ticket id>`
 * from the turn's start until the server has handled its end. A restart re-attaches to the turn from
 * this, or resumes it if its process died too.
 */
export interface TurnState {
  /** Auto-resumes in a row that led to this turn, by kind (src/turn-outcome.ts); absent for a turn people or GitHub started. */
  retries?: Retries;
  /** A row saved before the retries record kept its counts in these four (read with retriesOf). */
  resumes?: number;
  stopped?: true;
  /** A pause stopped it, to carry on after it (#1868). */
  paused?: true;
  /** Ended while only its approval card waited, which is kept for its answer (#1916). */
  card?: true;
  /** As LiveTurn's. */
  unread?: number;
  /** The approved call it may make once without another card. */
  pass?: CardPass;
  /** Present (a reason or null) once the thread asked to close after this turn. */
  closing?: string | null;
  /** That close is the server's own, not its close_self (Closing.keptAtTurnEnd, #3167). */
  closingByServer?: true;
  /** The turn's folder (see src/turn-wrapper.mjs); absent for turns from before they had one. */
  dir?: string;
  /** Its transient unit, or null when it runs as a child of the server (and dies with it). */
  unit?: string | null;
  /** Bytes of its stream.jsonl handled so far. */
  offset?: number;
  /** Whose own secrets it was launched with (#838); absent for the scheme's alone. */
  secretPerson?: number;
  startedAt?: number;
  configDir?: string;
  /** Its session couldn't be put back from the database, so it resumed anyway: a resume that fails then says so, never reruns fresh (#2252). */
  restoreFailed?: true;
  /** The ticket had an effort of its own when the turn started. */
  chosenEffort?: boolean;
  /** Its result event, once seen. */
  result?: { error: boolean; text: string | null };
  /** As EndedTurn's (src/turn-outcome.ts). */
  refused?: string;
  /** Its start left a failure note (missing tools, src/turn-events.ts): its own good end keeps it, the next turn's clears it. */
  startNote?: true;
  /** Its minion's deploy went live mid-turn (see deployLive). */
  deployed?: true;
  /** The minion whose relay started it (Runner.turnFrom): a restart mid-turn keeps whose minion a Taskmaster's create_ticket makes (R3, #1452). */
  from?: number;
  /** Its reply's last status trailer (Runner.statuses), applied with its result (R6, #1452). */
  status?: StatusFields;
  /** A reply of its was sent back (Runner.sentBack, #281): its rewrite replaces it at the result (#1452). */
  sentBack?: true;
  limitTries?: number;
  netTries?: number;
  killTries?: number;
  /** It runs on Codex (src/codex-turn.ts, #337) or Gemini (src/gemini-turn.ts, #2583), not claude. */
  codex?: true;
  gemini?: true;
  /** It runs as a cloud session (src/cloud-turn.mjs, #2153): it holds a cloud place, and its words are sent once, so no steering. */
  cloud?: true;
  /** A Claude turn that starts with the Codex turns before it: their thread is dropped once it succeeds. */
  handBack?: true;
  /** The person it runs for (turnPerson). */
  person?: number | null;
  /** Which of that person's Claude accounts it runs on (#779); absent on a Codex turn. */
  account?: number;
  /** The model it was launched on, null for the default: its minion's pick may change while it runs (#2791). Absent on a Codex turn or a row saved before. */
  model?: string | null;
  /** Who asked for it (Store.turnAsker), which a non-member's relay keeps apart from `person`. */
  asker?: number | null;
  /** What it was launched with (#878), its Claude Code version added from the init event; saved with its row in turns. */
  hashes?: PromptHashes;
  /**
   * The one person whose own typed message it answers (#268): the only person mandate_item may post for.
   * null for a turn no one typed for (GitHub, a relay, a wake, a resume, a contraption's ask), 0 once
   * several people did, which a later steer can't undo.
   */
  typedBy?: number | null;
  /** Their GitHub login it pushes as; null when they haven't linked, absent with GitHub linking not set up. */
  github?: string | null;
  /** The person's Claude container it runs in (#213); absent on the host. */
  container?: string;
  /** The connected machine it runs on, null on this server: saved at its start, so following it reads no `machine` file (Build 7). A row saved before has none. */
  machine?: { id: number; name: string; host?: true } | null;
  /** The people's own machines it got at its start (#306): the only owned ones it may open (routes/machines.ts). */
  owned?: number[];
  /** A Taskmaster's fresh-start step (#406): messages wait behind it rather than steer in. */
  fresh?: 'handoff' | 'compact';
  /** Its prompt carried a fresh session's handoff, which goes once the session exists. */
  handoff?: true;
  /** Its estimated cost so far and the alerts fired (#723, src/spend-alert.ts). */
  spend?: SpendState;
  /** Since when it has been quiet (#906, src/quiet.ts), for the requester's Needs you; cleared by its next output. */
  quiet?: number;
  /** A hidden keepalive turn (#862): messages wait behind it, and a restart drops it. */
  keepalive?: true;
  /** The fingerprint of its cached prefix and its parts (src/keepalive.ts), which a real turn's end starts a keepalive series from. */
  fp?: string;
  fpParts?: Record<string, string>;
  /** It runs at low effort (#951): its batch was only machine notices of success, or it keeps such a turn's cache warm. */
  light?: true;
  /** The kinds of its background tasks that run now (TurnCalls.background), which its stored events don't keep. */
  background?: string[];
  /** The task ids of its background Grunts that run now (src/quiet.ts replayed), which its stored events don't keep either. */
  grunts?: string[];
}

/** A turn this server follows: its folder, read up to `offset`. */
export interface LiveTurn extends TurnFiles {
  /** Its exit is being handled: finish reads its last files, then wraps it up. */
  ending?: boolean;
  unit: string | null;
  offset: number;
  startedAt: number;
  configDir: string;
  chosenEffort: boolean;
  container: string | null;
  machine: { id: number; name: string; host?: true } | null;
  timer: NodeJS.Timeout;
  ticks: number;
  stopTimer?: ClockTimer;
  /** A stop's SIGINT-to-SIGTERM wait. */
  stopGraceTimer?: ClockTimer;
  /** What it last did and the tool calls still open (#906): when it counts as quiet. */
  activity: Activity;
  /** Its open calls and background work, for what it does while a card waits (#1916). */
  calls: TurnCalls;
  /** When it was last steered, until claude has surely read it: a process that may hold an unread message isn't ended for a card. */
  unread?: number;
  /** Being ended for its card (TurnState.card). */
  card?: boolean;
  /** Stopped before its claude had started (no pid.json): signalled once it has. */
  stopPending?: boolean;
  /** Resolves once the turn has ended and its session is saved: its step on the minion's lane. */
  ended: Promise<void>;
  end: () => void;
  /** What the config dir held when the turn started, which its save may prune (null: nothing; a re-attached turn doesn't know). */
  had: Set<string> | null;
  /** Handed to the turn supervisor and its shell not yet running (#1343): starts its wrapper unit, should the supervisor give it back or lose it. */
  restart?: () => void;
  /**
   * Its stream.jsonl and its folder, kept open while it's followed (#1562): a tick asks their sizes and times with fstat,
   * which needs no file-name lookup (the part that blocked in btrfs at load). Closed by unfollow.
   */
  streamFd?: number;
  dirFd?: number;
  /** Its poll under way, waiting on the disk: the next tick does nothing, so its lines are handled once and in order (#2134). */
  polling?: Promise<void>;
  /** No longer followed: a poll that returns now closes what it had open. */
  unfollowed?: boolean;
  /** The folder's mtime at the last look, and whether the next tick looks again (dirChanged). */
  dirSeen?: number;
  dirAgain?: boolean;
  /** exit.json was there at the last look: looked for again each tick, folder change or not (poll). */
  exitSeen?: boolean;
}

/** The most the stream reader takes in one read; its buffer grows only for a line longer than this (readStream). */
const STREAM_CHUNK = 1 << 20;

/** What following a turn needs from the Runner; what server.ts and tests set later is read through functions. */
export interface TurnFollowDeps {
  store: Store;
  turns: Map<number, LiveTurn>;
  turnCpu: TurnCpu;
  clock: () => Clock;
  units: () => boolean;
  unitTag: () => string;
  supervisor: () => boolean;
  supervisorSpec: () => SupervisorSpec;
  pollMs: () => number;
  containerStartMs: () => number;
  stopGraceMs: () => number;
  stopKillMs: () => number;
  signal: (live: TurnAt, sig: NodeJS.Signals) => Promise<void>;
  emit: (ticketId: number, kind: string, data: unknown) => unknown;
  saveTurn: (ticketId: number, patch: Partial<TurnState>) => void;
  handleLine: (ticketId: number, line: string, onResult: (isError: boolean, result: string | null) => void) => void;
  checkQuiet: (ticketId: number, live: LiveTurn) => void;
  finish: (ticketId: number, live: LiveTurn, exit: { code: number | null; signal: string | null; error?: string } | null) => void;
}

export class TurnFollow {
  private d: TurnFollowDeps;

  constructor(d: TurnFollowDeps) {
    this.d = d;
  }

  /**
   * Start a turn's wrapper in the person's container, detached. Rootless podman leaves an exec's conmon
   * in the caller's cgroup, so a restart of this server's unit SIGTERMs it (conmon passes that on to the
   * wrapper, which ignores it), waits out the stop timeout and SIGKILLs it (#258). So with units,
   * `podman exec` runs in a transient scope under the turns slice (a Taskmaster's under theirs), which the restart leaves alone and
   * which goes once the turn ends. The wrapper's pids are the container's, so the `container` file
   * tells wrapperAlive to go by its heartbeat instead, and on a stale one by whether the wrapper is still in /proc.
   */
  spawnInContainer(place: Extract<TurnPlace, { host: false }>, dir: string, wrapper: string[], ticketId: number) {
    // Its `container` and first beat are written already (containerFiles); later beats go off the thread too (#1808).
    const beat = () => void writeFile(join(dir, 'beat'), '').catch(() => {});
    // Starting the container (building its image, the first time) can take minutes; it counts as running meanwhile.
    const starting = setInterval(beat, 5_000);
    // Both return as soon as the wrapper is started. One that hangs (a stuck podman lock) would keep the turn "running" for good.
    const run = ([cmd, ...args]: string[]) =>
      new Promise<void>((resolve, reject) => {
        execFile(cmd, args, { timeout: this.d.containerStartMs() }, (err, _out, stderr) => (err ? reject(new Error(err.killed ? `${cmd} did not return within ${this.d.containerStartMs() / 1000} s` : String(stderr).trim() || err.message)) : resolve()));
      });
    // Stopped while it started (stop() wrote exit.json), and maybe finished since: nothing more to start or to say. exit.json first: a folder renamed away between a look at it and one at its exit.json read as a live turn (#2319).
    const over = async () => (await exists(join(dir, 'exit.json'))) || !(await exists(dir));
    const exec = ['podman', 'exec', '-d', place.container, ...wrapper];
    const scoped = ['systemd-run', '--user', '--scope', '--collect', '--quiet', `--unit=citadel-turn-${this.d.unitTag()}-${basename(dir)}`, `--slice=${this.d.store.getTicket(ticketId)?.kind === 'coordinator' ? TASKMASTER_SLICE : TURN_SLICE}`, ...exec];
    place
      .ensure()
      // As with host turns, a failed systemd-run still runs the turn, though a restart then SIGKILLs its conmon.
      // Only an exec that then starts counts as a fallback: one that fails both ways was podman's trouble.
      .then(async () =>
        (await over())
          ? undefined
          : this.d.units()
            ? run(scoped).then(
                () => fallbacks.started('scope'),
                (err) => run(exec).then(() => fallbacks.record(ticketId, `A turn in ${place.container}`, err.message, Date.now(), 'scope')),
              )
            : run(exec),
      )
      .catch(async (err) => !(await over()) && writeFile(join(dir, 'exit.json'), JSON.stringify({ code: null, signal: null, error: `${place.container}: ${err.message}` })))
      .catch((err) => console.error(`Minion ${ticketId}: could not write its turn's exit.json:`, err))
      .finally(() => clearInterval(starting));
  }

  /** Start a turn's wrapper as a detached child: no unit, so it dies when the service restarts. */
  spawnWrapper([command, ...args]: string[], dir: string) {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.on('error', (err) => writeFileSync(join(dir, 'exit.json'), JSON.stringify({ code: null, signal: null, error: err.message })));
    child.unref();
  }

  /** Start tailing a turn's folder; the turn counts as running from here until finish(). */
  follow(ticketId: number, turn: TurnState): LiveTurn {
    let end!: () => void;
    const ended = new Promise<void>((resolve) => (end = resolve));
    const live: LiveTurn = {
      dir: turn.dir!,
      unit: turn.unit ?? null,
      offset: turn.offset ?? 0,
      startedAt: turn.startedAt ?? Date.now(),
      configDir: turn.configDir ?? claudeConfigDir(process.env),
      chosenEffort: !!turn.chosenEffort,
      container: turn.container ?? null,
      // A row from before Build 7 saved it has its folder's `machine` file read once, at the restart that follows it.
      machine: turn.machine !== undefined ? turn.machine : turn.unit || turn.container ? null : (placedAt(turn.dir!) ?? null),
      ticks: 0,
      timer: setInterval(() => this.poll(ticketId), this.d.pollMs()),
      ended,
      end,
      had: null,
      // After a restart the clock starts again: what ran before isn't known.
      activity: { at: Date.now(), tools: [] },
      calls: newCalls(turn.background),
      ...(turn.card ? { card: true } : {}),
      ...(turn.unread ? { unread: turn.unread } : {}),
    };
    // The server's listener keeps the process up; a Runner alone (a test) can exit with turns followed.
    live.timer.unref();
    this.d.turns.set(ticketId, live);
    if (!turn.cloud) this.d.turnCpu.watch(ticketId, live.dir, !!live.machine);
    return live;
  }

  /**
   * A tick of a followed turn. Everything it asks of the turn's folder is asked off the server's thread (#2134), and one
   * poll of a turn runs at a time: a tick that finds the last one still waiting on the disk does nothing, so the
   * stream's lines are handled once and in order.
   */
  poll(ticketId: number) {
    const live = this.d.turns.get(ticketId);
    if (!live || live.polling) return;
    live.polling = this.pollOnce(ticketId, live)
      .catch((err) => console.error(`Ticket ${ticketId}: following its turn failed:`, err))
      .finally(() => {
        live.polling = undefined;
        if (live.unfollowed) this.unfollow(live); // what it had open while the turn stopped being followed
      });
  }

  private async pollOnce(ticketId: number, live: LiveTurn) {
    // Each wait on the disk lets the rest of the server run: a turn no longer followed after one isn't this poll's to end.
    const over = () => this.d.turns.get(ticketId) !== live || !!live.unfollowed;
    // Checked before reading: once exit.json is there, everything claude wrote is in the stream. Only after the folder
    // changed (dirChanged), so a quiet tick makes no file-name lookup at all (#1562).
    // Once seen, it is looked for every tick until handled: a tick that failed on it can't leave the turn running.
    const exited = (live.exitSeen = (live.exitSeen || (await this.dirChanged(live))) && (await exists(join(live.dir, 'exit.json'))));
    if (over()) return;
    await this.readStream(ticketId, live, exited);
    if (over()) return;
    const exit = exited ? await readExit(live.dir) : null;
    // Whether its claude has started (pid.json), looked up only while a stop or a rescue waits on it.
    const started = !!(live.stopPending || live.restart) && (await exists(join(live.dir, 'pid.json')));
    if (over()) return;
    // stop()'s own exit.json, but claude has started since: the turn ends with its wrapper's, once the signal below lands.
    if (exit?.stopped && live.stopPending && started) {
      await rm(join(live.dir, 'exit.json'), { force: true });
      if (over()) return;
    } else if (exit) return this.d.finish(ticketId, live, exit);
    // Stopped while still starting: its claude has a pid now (#468 S03-2). The SIGKILL retry still follows.
    if (live.stopPending && started) {
      live.stopPending = false;
      this.stopSignals(live, ticketId);
    }
    if (live.ticks % 40 === 0) this.d.checkQuiet(ticketId, live);
    await this.rescue(ticketId, live, started);
    if (over()) return;
    // Gone without a word: killed with its unit (out of memory, say).
    if (++live.ticks % 20 === 0) {
      if (!(await this.gone(live))) return over() || !this.d.supervisor() ? undefined : (await runningTurnOff(live)).keepUp(() => ensureSupervisor(this.d.supervisorSpec()));
      if (over()) return;
      await this.readStream(ticketId, live, true);
      if (!over()) this.d.finish(ticketId, live, null);
    }
  }

  /**
   * Whether an entry in the turn's folder was made, renamed or removed since the last look (exit.json, pid.json): its
   * kept-open folder's mtime, by fstat. A change is looked at on that tick and the next, since a file's times are as
   * coarse as the kernel's tick and a second file made in the same tick leaves the mtime as it was. When the folder
   * can't be opened or asked, the tick counts as a change, as every tick looked before.
   */
  private async dirChanged(live: LiveTurn): Promise<boolean> {
    try {
      live.dirFd ??= await openOff(live.dir);
      const at = (await fstatOff(live.dirFd)).mtimeMs;
      if (at !== live.dirSeen) {
        live.dirSeen = at;
        live.dirAgain = true;
        return true;
      }
    } catch {
      return true;
    }
    if (!live.dirAgain) return false;
    live.dirAgain = false;
    return true;
  }

  /** Close what following a turn kept open (#1562): once it's no longer followed, and no poll is reading it (poll closes it then). */
  unfollow(live: LiveTurn) {
    live.unfollowed = true;
    if (live.polling) return;
    for (const fd of [live.streamFd, live.dirFd]) if (fd != null) close(fd, () => {});
    live.streamFd = live.dirFd = undefined;
  }

  /**
   * Handle the stream's new complete lines, and with `toEnd` a last line without its newline. The file stays open
   * (unfollow closes it) and its size is asked first, so a tick with nothing new reads nothing (#1562). Asked and read
   * off the server's thread (#2134); only poll calls it, one call at a time for a turn.
   */
  private async readStream(ticketId: number, live: LiveTurn, toEnd: boolean) {
    try {
      live.streamFd ??= await openOff(join(live.dir, 'stream.jsonl'));
    } catch {
      return;
    }
    const fd = live.streamFd;
    const left = (await fstatOff(fd)).size - live.offset;
    if (left <= 0) return;
    // One byte over what is new, so a read that takes it all knows it reached the end.
    let buf = Buffer.allocUnsafe(Math.min(left + 1, STREAM_CHUNK));
    for (;;) {
      const n = await readOff(fd, buf, live.offset);
      if (this.d.turns.get(ticketId) !== live || live.unfollowed) return;
      const next = this.takeLines(ticketId, live, buf, n, toEnd);
      if (!next) return;
      if (next !== buf.length) buf = Buffer.allocUnsafe(next);
    }
  }

  /** readStream to the stream's end on the thread, for a turn found ended at boot (reattach): its lines reach the chat before recovery goes on. */
  readStreamAtBoot(ticketId: number, live: LiveTurn) {
    let fd: number;
    try {
      fd = openSync(join(live.dir, 'stream.jsonl'), 'r');
    } catch {
      return;
    }
    try {
      for (let buf = Buffer.allocUnsafe(STREAM_CHUNK), next = buf.length; next; next = this.takeLines(ticketId, live, buf, readSync(fd, buf, 0, buf.length, live.offset), true)) {
        if (next !== buf.length) buf = Buffer.allocUnsafe(next);
      }
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Handle the lines in `n` bytes read into `buf` at the turn's offset. Returns the size of buffer to read on with: 0
   * when the stream's end was reached, a larger one for a line longer than this buffer.
   */
  private takeLines(ticketId: number, live: LiveTurn, buf: Buffer, n: number, toEnd: boolean): number {
    const size = buf.length;
    if (!n) return 0;
    const atEnd = n < size;
    const end = buf.lastIndexOf(10, n - 1) + 1;
    if (!end && !atEnd) return size * 2;
    const take = toEnd && atEnd ? n : end;
    if (!take) return 0;
    const base = live.offset;
    for (let start = 0; start < take; ) {
      const nl = buf.indexOf(10, start);
      const stop = nl < 0 || nl >= take ? take : nl;
      const line = buf.toString('utf8', start, stop);
      start = stop + 1;
      try {
        this.d.handleLine(ticketId, line, (error, text) => this.d.saveTurn(ticketId, { result: { error, text } }));
      } catch (err) {
        this.d.emit(ticketId, 'note', { text: `Could not process output line: ${thrown(err).message}` });
      }
      // Saved per line, so a restart carries on from the next one: nothing shown twice or skipped.
      live.offset = base + Math.min(start, take);
      this.d.saveTurn(ticketId, { offset: live.offset });
    }
    return atEnd ? 0 : size;
  }

  /**
   * A turn handed to the supervisor whose shell isn't running yet, started in its wrapper unit instead when the
   * supervisor gave it back (its scope wouldn't start) or lost it (it died between taking the turn and starting it: its
   * claimed spec is left, its pid dead). Not a fallback: the wrapper unit has the turn's slice and limits, and a unit
   * that won't start is counted there (start). Armed too after a hand-off that timed out, as the supervisor may have
   * taken the turn after all, leaving the wrapper started meanwhile nothing to run.
   */
  private async rescue(ticketId: number, live: LiveTurn, started: boolean) {
    if (!live.restart) return;
    const dir = live.dir;
    if (started) {
      live.restart = undefined;
      return;
    }
    // Not given back: null.
    const why = await readFile(join(dir, 'handback'), 'utf8').catch(() => null);
    if (why !== null) {
      await rm(join(dir, 'handback'), { force: true }).catch(() => {});
      console.error(`Ticket ${ticketId}: its scope from the turn supervisor didn't start (${why}); it starts in its wrapper unit.`);
    } else {
      // Nothing still names the folder: a systemd-run the dead supervisor left starting the turn's scope would run it yet.
      const lost = (await readdir(dir)).find((n) => /^spec\.json\.\d+$/.test(n) && !alive(Number(n.slice(10))));
      if (!lost || (await argInProc(dir))) return;
      await rename(join(dir, lost), join(dir, 'spec.json'));
    }
    // The turn may have ended while the disk was asked.
    const restart = live.restart;
    if (!restart || this.d.turns.get(ticketId) !== live) return;
    live.restart = undefined;
    restart();
  }

  /**
   * A followed turn's process ended without writing exit.json: it isn't running (started, or still starting), and
   * left none. Liveness goes first: the wrapper writes exit.json, then exits. reattach asks the same on the thread, at boot.
   * With one there, poll missed it, so its next tick looks again: a rename stamps the folder before the name can be seen,
   * and a long enough stall in between would outlast both of dirChanged's looks (#2899).
   */
  private async gone(live: LiveTurn): Promise<boolean> {
    if ((await (await runningTurnOff(live)).aliveOff()) ?? Date.now() - live.startedAt < START_GRACE_MS) return false;
    live.exitSeen = !!(await readExit(live.dir));
    return !live.exitSeen;
  }

  /** Ends a followed turn: its folder is asked off the server's thread (#2134), so its signals go out a moment after the call. */
  endLive(live: LiveTurn, ticketId: number) {
    void exists(join(live.dir, 'pid.json')).then((started) => {
      if (this.d.turns.get(ticketId) !== live) return; // ended meanwhile
      live.stopPending = !started;
      // claude has a pid: SIGINT first, so it writes its result (cost, usage) before it exits. Not yet: nothing to
      // interrupt, so as before (this stops its unit); poll sends the SIGINT chain once claude starts.
      if (live.stopPending) void this.d.signal(live, 'SIGTERM');
      else this.stopSignals(live, ticketId);
      // A container's or machine's turn with no claude yet ends here (RunningTurn.endStart); `stopped` tells poll it is not the wrapper's.
      if (live.stopPending)
        runningTurnOff(live)
          .then((turn) => turn.endStart())
          .catch((err) => console.error(`Ticket ${ticketId}: could not end its stopped start:`, err));
      // A turn that ignores the stop (or hadn't started claude yet) gets killed.
      if (live.stopPending) this.armKill(live, ticketId);
    });
  }

  private armKill(live: LiveTurn, ticketId: number) {
    this.d.clock().clearTimeout(live.stopTimer);
    live.stopTimer = this.d.clock().setTimeout(() => void (this.d.turns.get(ticketId) === live && this.d.signal(live, 'SIGKILL')), this.d.stopKillMs());
    live.stopTimer.unref();
  }

  /**
   * A stop on a started claude: SIGINT, so it ends its turn with a result event (SIGTERM exits 143 with none, so the
   * turn's cost went unrecorded, AG-04); then SIGTERM after the grace period; then the SIGKILL retry.
   */
  private stopSignals(live: LiveTurn, ticketId: number) {
    if (live.stopGraceTimer) return; // a second Stop must not restart the grace period or push the SIGKILL out
    void this.d.signal(live, 'SIGINT');
    this.d.clock().clearTimeout(live.stopGraceTimer);
    live.stopGraceTimer = this.d.clock().setTimeout(() => void (this.d.turns.get(ticketId) === live && this.d.signal(live, 'SIGTERM')), this.d.stopGraceMs());
    live.stopGraceTimer.unref();
    this.armKill(live, ticketId);
  }
}
