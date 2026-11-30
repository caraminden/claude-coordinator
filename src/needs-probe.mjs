// Whether a turn's box has what its minion needs (specs/machine-needs.md section 5): each command on its PATH, each path
// there, `~/` being the turn's own home. One `sh -c` answers a whole list, the needs passed as its arguments, never
// pasted into the script. The turn's wrapper and the supervisor ask it just before Claude starts, with the turn's own
// env, so a need that went missing since the last refresh ends the start before any model call; the server asks it for
// perigee's answers. Plain JS: the wrapper imports it (src/turn-wrapper.mjs). public/machine-worker.mjs has the same
// script, as NEEDS_SH (test/machine-needs.test.ts holds them equal): the worker is one file its agent downloads.
import { execFile } from 'node:child_process';

/** One line per need, in order: `need-yes <i>` or `need-no <i>`. `windows` is no box's to answer, so it is never asked. */
export const NEEDS_SH = [
  'i=0',
  'for n in "$@"; do',
  '  case "$n" in',
  '    "~/"*) p="$HOME/${n#??}" ;;',
  '    /*) p="$n" ;;',
  '    *) p="" ;;',
  '  esac',
  '  if [ -n "$p" ]; then if [ -e "$p" ]; then r=yes; else r=no; fi',
  '  elif command -v "$n" >/dev/null 2>&1; then r=yes; else r=no; fi',
  '  echo "need-$r $i"',
  '  i=$((i+1))',
  'done',
].join('\n');

/**
 * The answers in `out` to `needs`, by index; a need with no line (the script cut short) is left out: not known.
 * @param {string} out @param {readonly string[]} needs @returns {Record<string, boolean>}
 */
export function readAnswers(out, needs) {
  /** @type {Record<string, boolean>} */
  const said = {};
  for (const [, r, i] of out.matchAll(/^need-(yes|no) (\d+)$/gm)) {
    const need = needs[Number(i)];
    if (need !== undefined) said[need] = r === 'yes';
  }
  return said;
}

/**
 * Ask `needs` (no `windows`) in this process's box with `env`, as a turn there sees it. Null when the shell couldn't
 * answer (it failed to run, or timed out): not known.
 * @param {readonly string[]} needs @param {Record<string, string | undefined>} env
 * @returns {Promise<Record<string, boolean> | null>}
 */
export function needsHere(needs, env) {
  if (!needs.length) return Promise.resolve({});
  return new Promise((done) => {
    execFile('/bin/sh', ['-c', NEEDS_SH, 'sh', ...needs], { env: /** @type {NodeJS.ProcessEnv} */ (env), timeout: 20_000 }, (err, out) => {
      const said = readAnswers(String(out ?? ''), needs);
      done(err && !Object.keys(said).length ? null : said);
    });
  });
}

/**
 * The needs of a turn's spec that its box lacks now: [] when it has them all, or when the shell couldn't say (a start
 * is never refused on a check that didn't run; the place's refresh answers again).
 * @param {{ needs?: unknown, env: Record<string, string> }} spec @returns {Promise<string[]>}
 */
export async function missingAtStart(spec) {
  const needs = Array.isArray(spec.needs) ? spec.needs.filter((n) => typeof n === 'string' && n !== 'windows') : [];
  if (!needs.length) return [];
  const said = await needsHere(needs, spec.env);
  return said ? needs.filter((n) => said[n] === false) : [];
}
