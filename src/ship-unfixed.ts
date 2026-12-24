// The faults a ship named and left (#2926): the "Not fixed" and "Left" parts of its risk_reason, read back per scheme so
// each gets an owner or a no instead of ending in a closed chat. They live only in the note src/land.ts posts on a ship,
// so this reads those notes, old ones too; only the "handled" marks are stored (ship_unfixed_takes). The weekly Ship
// lessons run (kit/schedules/ship-lessons.md) works through the list with the ship_lessons tool's unfixed mode.
import type { Store } from './db.ts';
import { readOff } from './off-thread-reads.ts';
import { OPEN_WINDOW_MS } from './ship-lessons.ts';
import { parseShipNote } from './ship-risk.ts';

export interface Unfixed {
  /** The ship note's event id: what take marks. */
  id: number;
  number: number | null;
  at: number;
  lines: string;
  taken_at: number | null;
  taken_note: string | null;
}

/** At most this many come back a read, newest first; total says how many there are. */
export const MAX_UNFIXED = 200;

/** What src/land.ts writes after the reason, so a fault's text ends where the minion's did ("Landed." is the old "Shipped."). */
const TAIL = /\. (?:Go: |The ship script formatted \d|Shipped past known flakes |Shipped through main's red |Shipped as a fix without a go|Kept its place in line after |It changed lines other members |Live now\.|Waiting for the restart|Merged into build\/|Not live until |Shipped\.|Landed\.)[^]*$/;
/** "Not fixed", "left unfixed", or a sentence that opens on "Left" or "Unfixed". */
const MARK = /\bnot fixed\b|\bleft unfixed\b|(?<=^|[.;] )(?:Left\b(?!-| (?:column|edge|side|rail|bar|panel|hand)\b)|Unfixed\b)/gi;
/** "Not fixed: nothing", but not "nothing in x stops y", which is a fault. */
const NOTHING = /^[\s:,-]*(?:nothing|none|n\/a|no)\s*(?:$|[.;(]|,(?! (?:but|except)\b)|(?:found|real|open|left|known|new|else)\b)/i;
/** "nothing left unfixed", "no findings left unfixed": right before the mark only, as "no" earlier in the sentence is part of a fault. */
const NONE_LEFT = /\b(?:nothing|none|(?:no|0) (?:[\w-]+ ){0,2}(?:finding|fault|issue|bug|point|note)s?)(?: (?:is|are|was|were))?\s*$/i;

/** The unfixed part of a ship's risk_reason, from its first real mark to the end; null when it left nothing. */
export function faultsIn(reason: string): string | null {
  for (const m of reason.matchAll(MARK)) {
    const after = reason.slice(m.index + m[0].length);
    const start = Math.max(reason.lastIndexOf('. ', m.index), reason.lastIndexOf('; ', m.index));
    const before = reason.slice(start < 0 ? 0 : start + 2, m.index);
    // "Not fixed: x" says what after the mark; "x is real but not fixed" says it before, so keep its sentence.
    const label = /^(?:\s*\([^)]*\)| [\w ]{1,25})?:/.test(after) || !before.trim();
    if (NOTHING.test(after) || (!label && NONE_LEFT.test(before))) continue;
    return reason
      .slice(label ? m.index : m.index - before.length)
      .trim()
      .replace(/\.$/, '');
  }
  return null;
}

/** The same from a whole ship note; null for any other note. */
export const unfixedOf = (text: string): string | null => (parseShipNote(text) ? faultsIn(text.replace(/^[^]*?\. Risk (?:low|medium|high)[:.]\s*/, '').replace(TAIL, '')) : null);

/** A scheme's ships since `since` that left something, newest first; those already marked only when `taken`. Read on a worker: weeks of notes can be cold on disk (#2869). */
export async function shipUnfixed(store: Store, projectId: number, opts: { since?: number; taken?: boolean } = {}, now = Date.now()): Promise<{ total: number; lessons: Unfixed[] }> {
  const marks = store.unfixedTakes(projectId);
  const all = (await readOff(store.db, 'shipNotesSince', { since: opts.since ?? now - OPEN_WINDOW_MS }))
    .filter((n) => n.project_id === projectId && (opts.taken || !marks.has(n.id)))
    .flatMap((n) => {
      const lines = unfixedOf(n.text);
      return lines ? [{ id: n.id, number: n.number, at: n.created_at, lines, taken_at: marks.get(n.id)?.at ?? null, taken_note: marks.get(n.id)?.note ?? null }] : [];
    })
    .reverse();
  return { total: all.length, lessons: all.slice(0, MAX_UNFIXED) };
}
