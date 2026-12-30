// What the down-alert watchdog (src/watchdog.ts, tools/watchdog.ts) keeps between rounds, and the live server reads
// (src/down-alerts.ts), so nothing here may block its thread.
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface Entry {
  title: string;
  /** When a check first found it down. */
  since: number;
  why: string;
  /** Whether the down push went out. */
  alerted: boolean;
  /** Whose devices it went straight to, by user id, Citadel or Mandate being down: Mandate then shows it without a ring (src/down-alerts.ts). */
  pushed?: number[];
  /** When an alerted one was found up again (or stopped being watched), until the all-clear goes out. */
  upAt?: number;
  /** How long it was down, once known. */
  upWhy?: string;
}

export type WatchState = Record<string, Entry>;

/** A state file not rewritten for this long means nobody is doing rounds. */
export const STALE_MS = 5 * 60_000;
/** Where the system timer's rounds keep their state (deploy/system/citadel-watchdog.service's StateDirectory). */
export const SYSTEM_STATE = '/var/lib/citadel-watchdog/state.json';

/** What the watchdog doing the rounds last saw: the system one's state, or the account's own; null when neither has done a round lately. */
export async function watchState(files = [SYSTEM_STATE, join(homedir(), '.local/state/citadel-watchdog/state.json')], now = Date.now()): Promise<WatchState | null> {
  for (const f of files) {
    const at = await stat(f).then(
      (s) => s.mtimeMs,
      () => 0,
    );
    if (now - at < STALE_MS) return JSON.parse(await readFile(f, 'utf8'));
  }
  return null;
}
