// What a scheme's pause keeps and its catch-up (#2803), for the server (src/scheme-pause.ts) and the page (public/scheme-pause.js).

/** Who paused a scheme, and when (ms); `until`: when it ends by itself, if they picked a day. */
export interface SchemePause {
  at: number;
  by: string;
  until?: number;
}

/** A schedule whose slot passed during the pause: a repeating one waits for `next`, a one-off starts at it. */
export interface MissedRun {
  id: number;
  name: string;
  due: number;
  next: number | null;
  once: boolean;
}

/** Messages held for one chat: `number` null is the Taskmaster's. */
export interface HeldFor {
  number: number | null;
  title: string;
  count: number;
  items: { author: string; text: string; at: number }[];
}

/** What a resume opens with, kept in its note in the Taskmaster's chat. */
export interface CatchUp {
  from: number;
  to: number;
  pausedBy: string;
  /** Who pressed Resume; null when the pause reached its end date. */
  by: string | null;
  runs: MissedRun[];
  messages: HeldFor[];
  /** Cards that wait on people again, by the minion they are on; `at` is when each was asked. */
  cards: { number: number | null; title: string; event: number; at: number; to?: string }[];
  /** Minions whose wait (a usage limit, the network, a retry) ended meanwhile: they carry on now. */
  resumes: { number: number | null; title: string }[];
  /** A kit change went out to other schemes meanwhile; this one gets it with the next. */
  kit: boolean;
}
