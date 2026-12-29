// The jobs minions started with a PC's workspace tools, and whose they are (#2856). The pooled Windows tools book the
// PC's screen at a session's first call; reading a job's result or stopping it needs neither the screen nor a thread, so
// such a call goes through without booking, for a job (or its folder) this server saw the same scheme start. The PC's agent knows no
// schemes, so a call on any other job still waits for the screen as new work does. Kept in a setting: a job outlives a restart.
import type { Store } from './db.ts';
import { ofKind, type Outbox } from './outbox.ts';

/** The agent's words (public/machine-agent.mjs report()) for a job waiting, running, ended, or forgotten by a restart. */
export const JOB_WORDS = {
  room: /waiting for room on this computer \(job ([0-9a-f]+)\)/,
  queued: /waiting in line for the screen \(job ([0-9a-f]+)\)/,
  running: /still running after \d+ s \(job ([0-9a-f]+)\)/,
  ended: /\. Job ([0-9a-f]+); full log/,
  gone: /^No job \S+ here/,
};
/** A JSON-RPC reply from a machine's MCP server, as far as Citadel reads it. */
export type RpcReply = { id?: unknown; result?: { content?: { type?: string; text?: unknown }[]; tools?: { name?: unknown }[] }; error?: { message?: string } } | null | undefined;
export const replyText = (reply: RpcReply): string => String(reply?.result?.content?.[0]?.text ?? reply?.error?.message ?? '');
/** A job reply's head, without the output tail, which can quote any of JOB_WORDS. */
export const replyHead = (text: string): string => text.split('\n--- ')[0];

/** A job not started yet, waiting for room or in the screen's line: its id and "<task> in <workspace>". */
export function waitingJob(head: string): { job: string; what: string } | null {
  const job = (JOB_WORDS.room.exec(head) ?? JOB_WORDS.queued.exec(head))?.[1];
  return job ? { job, what: /^(.+?) is waiting (?:for room|in line)/.exec(head)?.[1]?.slice(0, 200) ?? 'a task' } : null;
}
/** The job a reply says is still on the PC, waiting or running. */
export function unendedJob(reply: RpcReply): string | undefined {
  const head = replyHead(replyText(reply));
  return waitingJob(head)?.job ?? JOB_WORDS.running.exec(head)?.[1];
}

/** A tools/call's name and the arguments read here. */
export type ToolCall = { name?: string; arguments?: { task?: string; id?: unknown; workspace?: unknown } };
type BoxJob = { machine: number; job: string; ticket: number; project: number; workspace: string };
const BOX_JOBS = 'box-jobs';
/** The newest kept for each PC: its agent remembers its last 50. */
const KEEP = 60;

export class BoxJobs {
  private store: Pick<Store, 'getSetting' | 'setSetting'>;
  constructor(store: Pick<Store, 'getSetting' | 'setSetting'>) {
    this.store = store;
  }

  private all(): BoxJob[] {
    return this.store.getSetting<BoxJob[]>(BOX_JOBS) ?? [];
  }

  /** The PC answered a minion's run_task: the job it started, if it says one. A refusal can name another's job ("busy: … (job …)"), so only the report's own words count. */
  started(at: Omit<BoxJob, 'job'>, reply: RpcReply) {
    const head = replyHead(replyText(reply));
    const { room, queued, running, ended } = JOB_WORDS;
    const job = [room, queued, running, ended].map((r) => r.exec(head)?.[1]).find(Boolean);
    if (!job) return;
    const all = [...this.all(), { ...at, job }];
    const old = new Set(all.filter((j) => j.machine === at.machine).slice(0, -KEEP));
    this.store.setSetting(
      BOX_JOBS,
      all.filter((j) => !old.has(j)),
    );
  }

  /** Whether a call only reads what a job of this scheme left on that PC, or stops one (which frees room, #3049), so it needs no screen and no thread there. */
  needsNoRoom(machine: number, project: number | null, call: ToolCall | undefined): boolean {
    const { id, workspace } = call?.arguments ?? {};
    if (call?.name === 'workspaces') return true;
    if (call?.name === 'job' || call?.name === 'stop_job') return this.all().some((j) => j.machine === machine && j.project === project && j.job === id);
    if (!['read_file', 'list_files', 'fetch_file'].includes(call?.name ?? '')) return false;
    return this.all().some((j) => j.machine === machine && j.project === project && j.workspace === workspace);
  }

  /** Whose job it is: the minion it was recorded for, else, for one that asks for room before the PC answers its run_task, the one minion with a run_task unanswered there (#3062). */
  ticketOf(machine: number, job: string, sessions: Iterable<{ machineId: number; ticketId: number | null; jobAsks?: ReadonlyMap<unknown, string | null> }>): number | null {
    const known = this.all().findLast((j) => j.machine === machine && j.job === job);
    if (known) return known.ticket;
    const asking = new Set([...sessions].filter((s) => s.machineId === machine && [...(s.jobAsks?.values() ?? [])].some((w) => w !== null)).map((s) => s.ticketId));
    return asking.size === 1 ? [...asking][0] : null;
  }

  /** The PC a minion last started a job on. */
  lastMachine(ticket: number): number | null {
    return this.all().findLast((j) => j.ticket === ticket)?.machine ?? null;
  }
}

/** A PC was removed: ids are reused, and a new PC must not inherit its jobs. */
export function forgetBoxJobs(store: Pick<Store, 'getSetting' | 'setSetting'>, machine: number) {
  const all = store.getSetting<BoxJob[]>(BOX_JOBS) ?? [];
  if (all.some((j) => j.machine === machine))
    store.setSetting(
      BOX_JOBS,
      all.filter((j) => j.machine !== machine),
    );
}

/** How news of a followed job (#1425) reaches its minion's chat. `job` names it on its PC; a text without one is no job's. */
export type BoxNews = {
  /** `start`: it says only that the job started. Any later news of the job replaces that one if it still waits. */
  tell(ticketId: number, text: string, job?: string, start?: boolean): void;
  /** The minion read the job's state itself: what still waits to say so is old. `startOnly`: the job runs on, so its end is still news. */
  drop(ticketId: number, job: string, startOnly: boolean): void;
};

/** The news as `box_job` rows of the outbox. A job's is sent `fyi`: it wakes the minion, but nobody wrote, so a ship or a close goes on past it (#3063). */
export function boxNews(store: Store, outbox: Outbox): BoxNews {
  outbox.register({ kind: 'box_job', describe: (r) => `test box news: ${String(r.payload.text).slice(0, 120)}`, deliver: (rows, ctx) => rows.map((r) => ctx.send(r, String(r.payload.text))) });
  const drop = (ticketId: number, job: string, startOnly: boolean) => {
    for (const r of store.listDeliveries({ kind: 'box_job', to: ticketId, states: ['waiting', 'held', 'sending'] })) {
      if (ofKind(r, 'box_job') && r.payload.job === job && (r.payload.start || !startOnly)) outbox.withdraw(r.id, 'old news');
    }
  };
  return {
    drop,
    tell(ticketId, text, job, start = false) {
      if (job) drop(ticketId, job, true);
      const now = outbox.clock();
      const payload = job ? { text, job, start, fyi: true as const } : { text };
      outbox.add({ project_id: store.getTicket(ticketId)?.project_id ?? 0, kind: 'box_job', to_kind: 'minion', to_id: ticketId, when_kind: 'at', when_arg: now, due: now, payload, set_by: 'server' });
    },
  };
}
