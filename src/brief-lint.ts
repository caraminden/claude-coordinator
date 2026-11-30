// The check on a new minion's brief (#1108, citadel:briefing): it warns, never refuses, when the brief
// an agent wrote has no quoted words from a person, no "Done when", no "Already shipped on this" or no "Leave alone".
import { readFile, realpath, stat } from 'node:fs/promises';

/** A person's words in quotes: three or more words between "…" or “…”, or a `>` quote line. */
const QUOTE = /"[^"\n]*\S\s+\S+\s+\S[^"\n]*"|“[^”\n]*\S\s+\S+\s+\S[^”\n]*”|^\s*>\s*\S/m;
const DONE_WHEN = /\bdone[\s-]*when\b/i;
const SHIPPED = /\balready[\s-]*shipped\b/i;
const LEAVE_ALONE = /\bleave[\s-]*alone\b/i;

/** The handoffs and specs a brief names by full path inside `shared` (the scheme's shared folder), read so a pointer brief is judged by its file. */
export async function namedFiles(text: string, shared: string): Promise<string> {
  const escaped = shared.replace(/\/+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const paths = new Set([...text.matchAll(new RegExp(`${escaped}/[^\\s\`'"()<>\\[\\]]+\\.md`, 'g'))].map(([p]) => p));
  const read = [...paths].slice(0, 5).map(async (p) => {
    // Only a plain file of at most 200 kB that really sits in the shared folder (no link out, no FIFO to hang on); a missing or unreadable one adds nothing.
    try {
      const real = await realpath(p);
      if (!real.startsWith(`${await realpath(shared)}/`)) return '';
      const st = await stat(real);
      return st.isFile() && st.size <= 200_000 ? await readFile(real, 'utf8') : '';
    } catch {
      return '';
    }
  });
  return (await Promise.all(read)).join('\n');
}

/** What the brief (with the files it names) is missing, as one warning line, or null when it has both parts. */
export function briefWarning(text: string): string | null {
  const missing = [
    !QUOTE.test(text) && 'no quoted words from a person (their ask in quotes, with who and the date)',
    !DONE_WHEN.test(text) && 'no "Done when" (the end state a person can see or check)',
    !SHIPPED.test(text) && 'no "Already shipped on this" (what git and the minions list show today, with the main sha it was checked on, and the date, or "nothing found")',
    !LEAVE_ALONE.test(text) && 'no "Leave alone" (what the minion must not touch)',
  ].filter(Boolean);
  if (!missing.length) return null;
  return `Brief check (citadel:briefing): it has ${missing.join(' and ')}. The minion was still created: send the missing part with message_ticket now, or ignore this if there is none to give.`;
}

/** A handoff's "Done when" section: from its heading to the next heading, or else the paragraph that first mentions it. */
function doneWhen(text: string): string {
  const head = /^#+\s*done[\s-]*when\b.*$/im.exec(text);
  if (!head) {
    const at = DONE_WHEN.exec(text);
    return at ? text.slice(at.index).split(/\n\s*\n/)[0] : '';
  }
  const rest = text.slice(head.index + head[0].length);
  const next = /^#+\s/m.exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

/**
 * A thing a Done when names that must exist or be built: a route (`/api/x`), a flag (`--dry`), a tool (a snake_case code
 * span such as `hand_off_land`), or a button or endpoint. A file path or a plain command in a code span is not one.
 */
const NAMES_THING = /(?:^|[\s(`])\/[a-z][\w-]*\/[\w:.-]*|(?:^|[\s`])--[a-z][\w-]+|`[a-z]+(?:_[a-z]+)+`|\b(?:buttons?|endpoints?)\b/im;
/** What backs a named thing: the `rg -n` line that finds it, or a mark that this handoff builds it. */
const BACKED = /\brg\s+-n\b|\bnew:\s*built\s+here\b/i;

/**
 * A set of two or more handoffs on one card (#2401; docs/retros/effort-chain-from-2352-2026-11-28.md, fix 1): each whose
 * Done when names a button, route, tool or flag with no `rg -n` line anywhere in it and no "new: built here" mark, as one
 * warning line, or null. It warns, never refuses, like briefWarning. `files` are the handoffs' paths and texts.
 */
export function handoffSetWarning(files: { path: string; text: string }[]): string | null {
  if (files.length < 2) return null;
  const bare = files.filter((f) => NAMES_THING.test(doneWhen(f.text)) && !BACKED.test(f.text)).map((f) => f.path.split('/').slice(-2).join('/'));
  if (!bare.length) return null;
  return `Handoff check (citadel:briefing): ${bare.join(', ')} ${bare.length === 1 ? 'names' : 'name'} a button, route, tool or flag in Done when with no \`rg -n\` line that finds it and no "new: built here" mark. The card was still posted: add the line (or the mark) to each before you end the turn; a start reads its handoff when it is picked.`;
}
