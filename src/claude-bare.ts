/**
 * AG-05 (#2691): Claude Code says `--bare` "will become the default for `-p` in a future release". A bare turn runs no hooks (the
 * tripwire among them), skips CLAUDE.md and auto memory and never reads an OAuth login, and its init raises no load error for any
 * of it. So each Claude turn's init is checked for what every turn has. A version whose init fails is marked bad, and new turns on
 * perigee go back to the last version whose init passed (the auto-updater keeps several in its versions folder) until a newer
 * version passes.
 */
import { readdir, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { ClaudeEvent } from './claude-events.ts';
import type { Store } from './db.ts';
import { resolveClaudeLater } from './claude-link.ts';

/** The last Claude Code version whose turn init passed, and each one whose init didn't, with what it lacked. */
export const CLAUDE_VERSIONS_KEY = 'claude_versions';
export interface ClaudeVersions {
  good?: string;
  bad?: Record<string, { at: number; missing: string[] }>;
}

/**
 * What a turn's init lacks of what every Claude turn has, or [] when it looks whole. Read off a real `claude -p --bare` start beside
 * a normal one on 2.1.339 (2026-12-08): bare drops the kit plugin's agents, cuts the tools to Bash, Edit and Read, and has no
 * memory_paths. Two signs at least, since a person's own settings can turn auto memory (or a tool) off on its own. apiKeySource
 * isn't one: it reads "none" under an OAuth login too, and a turn with no login fails loudly anyway. Hooks aren't in init at all.
 * Only a Claude Code init with its tools list is judged (a Codex or Gemini shim's has no version); a missing agents list counts as
 * no kit agents.
 */
export function bareSigns(ev: ClaudeEvent): string[] {
  if (typeof ev.claude_code_version !== 'string' || !Array.isArray(ev.tools)) return [];
  const missing = [...((ev.agents ?? []).some((a) => typeof a === 'string' && a.startsWith('citadel:')) ? [] : ["the citadel kit's agents"]), ...(ev.tools.includes('Skill') ? [] : ['the Skill tool']), ...(ev.memory_paths ? [] : ['auto memory'])];
  return missing.length >= 2 ? missing : [];
}

/**
 * Judges a turn's init. Returns the error text for the turn's chat when it failed (null when it passed or wasn't judged). A perigee
 * turn's (`perigee`) verdict is recorded for its version, and its error names the version new turns go back to; a machine runs its
 * own claude, so its turn only says so.
 */
export function judgeInit(store: Store, ev: ClaudeEvent, perigee: boolean): string | null {
  const version = ev.claude_code_version;
  if (typeof version !== 'string' || !Array.isArray(ev.tools)) return null;
  const seen = store.getSetting<ClaudeVersions>(CLAUDE_VERSIONS_KEY) ?? {};
  const missing = bareSigns(ev);
  if (!missing.length) {
    if (perigee && seen.good !== version && !seen.bad?.[version]) store.setSetting(CLAUDE_VERSIONS_KEY, { ...seen, good: version });
    return null;
  }
  const what = `This turn started without ${missing.join(', ')}: Claude Code ${version} looks to run \`claude -p\` in bare mode, so its hooks (the tripwire), CLAUDE.md and the person's login may be off too.`;
  if (!perigee) return `${what} It ran on a machine, whose own Claude Code needs going back by hand.`;
  if (!seen.bad?.[version]) store.setSetting(CLAUDE_VERSIONS_KEY, { ...seen, bad: { ...seen.bad, [version]: { at: Date.now(), missing } } });
  const back =
    seen.good && seen.good !== version
      ? `New turns go back to Claude Code ${seen.good}, the last version whose turns started whole, until a newer one does.`
      : 'No version has started a whole turn here yet, so new turns go back to the newest older one installed, untried; with none, they stay on it: tell the Citadel Taskmaster.';
  return `${what} ${back}`;
}

/** Version folder names in order, oldest first: 2.1.9 before 2.1.10. */
const byVersion = (a: string, b: string) => {
  const [x, y] = [a.split('.').map(Number), b.split('.').map(Number)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

/**
 * The `claude` a perigee turn runs: `bin` itself, unless the version it points at is marked bad; then the last good version beside
 * it, else the newest one there older than it and not marked bad (one from before the change, never a newer one no turn has
 * tried). With none of those, `bin` (its turns keep saying so).
 */
export async function turnClaude(store: Store, bin: string): Promise<string> {
  const bad = store.getSetting<ClaudeVersions>(CLAUDE_VERSIONS_KEY)?.bad;
  if (!bad || !Object.keys(bad).length) return bin;
  const real = await resolveClaudeLater(bin).catch(() => null);
  if (!real || !bad[basename(real)]) return bin;
  const good = store.getSetting<ClaudeVersions>(CLAUDE_VERSIONS_KEY)?.good;
  const there = (await readdir(dirname(real)).catch(() => [] as string[])).filter((v) => /^\d+(\.\d+)+$/.test(v) && !bad[v] && byVersion(v, basename(real)) < 0).sort(byVersion);
  const pick = good && there.includes(good) ? good : there.at(-1);
  if (!pick) return bin;
  console.error(`Claude Code ${basename(real)} is marked bad (bare-mode start); this turn runs ${pick}.`);
  return realpath(join(dirname(real), pick)).catch(() => bin);
}
