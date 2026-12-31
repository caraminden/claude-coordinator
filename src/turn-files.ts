// What the server reads and writes in a running turn's folder for a steer and at the turn's end, off its own thread
// (#2137): on a busy disk each blocking call there held every request for as long as the disk took.
import { readFileSync } from 'node:fs';
import { appendFile, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { neverTaken } from './machine-turn.ts';
import type { Steer } from './minion-queue.ts';
import type { QueuedMessage } from './runner.ts';
import { track } from './settled.ts';
import type { TurnEnd } from './turn-outcome.ts';
import { TOOLS_LINE } from './turn-run.mjs';

/** The part of a followed turn these use. */
export interface TurnFiles {
  dir: string;
  /** The steers still on their way into the file, in order. */
  steerTail?: Promise<void>;
}

/** A steer's `end` until its text is in the file: past any size steer.sent can name, so a turn that ends first gives it back. */
export const STEER_PENDING = Number.MAX_SAFE_INTEGER;

/**
 * Append `text` to the turn's steer file, after the steers before it. `written` gets the file's size once it is in:
 * the steer's end, which steer.sent is compared with. A write that fails is logged and `written` never runs, so the
 * steer keeps STEER_PENDING and the next turn gets it. So does one written to a file no wrapper reads (a turn from
 * before steering had none, which was once looked for first): nothing is passed on, and the turn's end gives it back.
 */
export function steerLater(live: TurnFiles, text: () => string | Promise<string>, written?: (end: number) => void): void {
  const file = join(live.dir, 'steer.jsonl');
  live.steerTail = track(
    'steers',
    (live.steerTail ?? Promise.resolve())
      .then(async () => {
        await appendFile(file, await text());
        written?.((await stat(file)).size);
      })
      .catch((err) => console.error(`${file}: a steer could not be written:`, err)),
  );
}

/** The turn's exit.json; null for none, or one that doesn't read: a box that dies as it is written can leave it empty (#3159). */
export async function readExit(dir: string): Promise<(NonNullable<TurnEnd['exit']> & { stopped?: true }) | null> {
  const text = await readFile(join(dir, 'exit.json'), 'utf8').catch((err) => {
    if (err.code === 'ENOENT') return '';
    throw err;
  });
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** What a turn's end reads of its folder: null for a file that isn't there. */
export interface EndFiles {
  sent: string | null;
  stderr: string | null;
  codexLog: string | null;
  /** A Gemini turn's log parts (src/gemini-turn.ts, #2583). */
  geminiLog: string | null;
  /** The machine it was given to, when that one never said it had taken it (#3112). */
  neverTaken: string | null;
}

/** Read them once every steer on its way is in the file. Never rejects. */
export async function endFiles(live: TurnFiles): Promise<EndFiles> {
  await live.steerTail;
  const text = (name: string) => readFile(join(live.dir, name), 'utf8').catch(() => null);
  const [sent, stderr, codexLog, geminiLog, never] = await Promise.all([text('steer.sent'), text('stderr.log'), text('codex-log.jsonl'), text('gemini-log.jsonl'), neverTaken(live.dir)]);
  return { sent, stderr, codexLog, geminiLog, neverTaken: never };
}

/** A turn's stderr as its lines about its tool server (src/turn-run.mjs keepPooled), and the rest, which a failure quotes. */
export function splitToolsLines(stderr: string | null): [string[], string[]] {
  const lines = (stderr ?? '').split('\n').filter(Boolean);
  return [lines.filter((l) => l.startsWith(TOOLS_LINE)), lines.filter((l) => !l.startsWith(TOOLS_LINE))];
}

/** A turn's steers its wrapper never passed to claude (see src/turn-wrapper.mjs), from its steer.sent's text (null: none passed on). */
export function unsentSteers(turn: { steered?: Steer[]; dir?: string }, sentText: string | null): QueuedMessage[] {
  if (!turn.steered?.length || !turn.dir) return [];
  const text = sentText ?? '0';
  const sent = /^\d+$/.test(text) ? Number(text) : NaN;
  // Unreadable (an older wrapper killed mid-write): some were passed on, so resending risks doubles.
  if (Number.isNaN(sent)) {
    console.error(`${turn.dir}: steer.sent reads ${JSON.stringify(text)}, so its turn's steers are taken as sent.`);
    return [];
  }
  return turn.steered.filter((s) => s.end > sent).map((s) => s.msg);
}

/** A cut-off turn's steers its wrapper never passed on, read at boot before the server listens. */
export function unsentSteersAtBoot(turn: { steered?: Steer[]; dir?: string }): QueuedMessage[] {
  let text: string | null = null;
  try {
    if (turn.steered?.length && turn.dir) text = readFileSync(join(turn.dir, 'steer.sent'), 'utf8');
  } catch {
    // None passed on.
  }
  return unsentSteers(turn, text);
}
