/**
 * Keeps the server's Claude Code current (#2772). Claude Code's own updater only runs in an interactive start, and turns are
 * headless or have it switched off, so the server does it: each run compares `claude --version` with npm's `latest`, runs
 * `claude update` on a native install, and when what turns run is still more than BEHIND_MS behind, tells the Citadel
 * Taskmaster (the `claude-current` standing check shows it on the Status page too). A new version that doesn't start a whole turn
 * is put back by the guard in claude-bare.ts.
 */
import { basename, dirname } from 'node:path';
import { turnClaude } from './claude-bare.ts';
import type { Store } from './db.ts';
import { resolveClaudeLater } from './claude-link.ts';
import { execResult } from './exec.ts';
import { thrown } from './thrown.ts';

export const CLAUDE_UPDATE_KEY = 'claude_update';
export const BEHIND_MS = 7 * 24 * 3600_000;
const REGISTRY = 'https://registry.npmjs.org/@anthropic-ai/claude-code';

export interface ClaudeUpdateState {
  installed: string;
  /** What turns run: older than `installed` while that one is marked bad (claude-bare.ts). */
  runs: string;
  latest: string;
  /** When npm published the oldest release newer than `runs`; null when current. */
  behindSince: number | null;
  /** The last run that read both versions. */
  checkedAt: number;
  /** Why the last run failed, or `claude update` didn't; null when it was clean. */
  error: string | null;
  toldAt: number | null;
}

/** What npm says: its `latest` tag and each version's publish time. */
export interface Releases {
  latest: string;
  time: Record<string, string>;
}

const VERSION = /^\d+\.\d+\.\d+$/;
const compare = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });

export function behindSince(installed: string, { latest, time }: Releases): number | null {
  const newer = Object.entries(time)
    .filter(([v]) => VERSION.test(v) && compare(v, installed) > 0 && compare(v, latest) <= 0)
    .map(([, at]) => Date.parse(at));
  return newer.length ? Math.min(...newer) : null;
}

/** Why the state is worth telling a person about, or null. */
export function behindText(s: ClaudeUpdateState | null, now: number): string | null {
  if (!s) return null;
  const days = (from: number) => Math.floor((now - from) / (24 * 3600_000));
  const why = s.error ? ` Last error: ${s.error}` : '';
  if (s.behindSince !== null && now - s.behindSince > BEHIND_MS) return `Claude Code turns here run ${s.runs}, ${days(s.behindSince)} days behind (npm's latest is ${s.latest}, ${s.installed} is installed).${why}`;
  if (s.checkedAt && now - s.checkedAt > BEHIND_MS) return `Claude Code's version hasn't been checked against npm for ${days(s.checkedAt)} days (turns ran ${s.runs} then).${why}`;
  return null;
}

export interface ClaudeUpdateDeps {
  store: Store;
  claudeBin: string;
  /** Tells the Citadel Taskmaster. */
  tell: (text: string) => Promise<void>;
  releases?: () => Promise<Releases>;
  /** Runs `claude <args>` and returns its stdout; throws when it fails. */
  run?: (args: string[]) => Promise<string>;
  /** Whether `claude update` can replace this install: the native one, whose link points into a versions folder. */
  native?: () => Promise<boolean>;
  /** The version turns run, given the installed one. */
  turnVersion?: (installed: string) => Promise<string>;
  now?: () => number;
}

async function npmReleases(): Promise<Releases> {
  const res = await fetch(REGISTRY, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`npm answered ${res.status}`);
  const body = (await res.json()) as { 'dist-tags'?: { latest?: string }; time?: Record<string, string> };
  if (!body['dist-tags']?.latest || !body.time) throw new Error("npm's answer had no latest version");
  return { latest: body['dist-tags'].latest, time: body.time };
}

export async function updateClaude(d: ClaudeUpdateDeps): Promise<ClaudeUpdateState> {
  const now = d.now?.() ?? Date.now();
  const run =
    d.run ??
    (async (args: string[]) => {
      const r = await execResult(await resolveClaudeLater(d.claudeBin), args, { timeout: 10 * 60_000 });
      if (r.code !== 0) throw new Error(`claude ${args.join(' ')} failed: ${(r.err || r.fail || r.out).trim().slice(-300)}`);
      return r.out;
    });
  const native = d.native ?? (async () => basename(dirname(await resolveClaudeLater(d.claudeBin))) === 'versions');
  const version = async () => {
    const v = /\d+\.\d+\.\d+/.exec(await run(['--version']))?.[0];
    if (!v) throw new Error('claude --version named no version');
    return v;
  };
  const turnVersion = d.turnVersion ?? (async (installed: string) => VERSION.exec(basename(await turnClaude(d.store, d.claudeBin)))?.[0] ?? installed);
  const before = d.store.getSetting<ClaudeUpdateState>(CLAUDE_UPDATE_KEY);
  // A first run that can't read anything still counts its 7 unchecked days from now.
  let state: ClaudeUpdateState = before ?? { installed: 'unknown', runs: 'unknown', latest: 'unknown', behindSince: null, checkedAt: now, error: null, toldAt: null };
  try {
    const releases = await (d.releases ?? npmReleases)();
    let installed = await version();
    let error: string | null = null;
    // Without the newest release's date nothing could ever count as behind.
    if (!Date.parse(releases.time[releases.latest])) throw new Error(`npm gave no publish date for ${releases.latest}`);
    if (compare(releases.latest, installed) > 0) {
      if (await native()) {
        try {
          await run(['update']);
        } catch (err) {
          error = String(thrown(err).message ?? err);
        }
        installed = await version();
      } else error = "this isn't a native install, so `claude update` is left alone";
    }
    const runs = await turnVersion(installed);
    state = { ...state, installed, runs, latest: releases.latest, behindSince: behindSince(runs, releases), checkedAt: now, error };
  } catch (err) {
    state = { ...state, error: String(thrown(err).message ?? err).slice(0, 300) };
  }
  const text = behindText(state, now);
  if (!text) state.toldAt = null;
  else if (state.toldAt === null || now - state.toldAt > BEHIND_MS) {
    try {
      await d.tell(`${text} The server checks and updates it every 6 hours (src/claude-update.ts), so something is stopping that.`);
      state.toldAt = now;
    } catch (err) {
      console.error('Claude Code is behind, and telling the Taskmaster failed:', err);
    }
  }
  d.store.setSetting(CLAUDE_UPDATE_KEY, state);
  return state;
}
