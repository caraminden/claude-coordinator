// The review gate (#1938): a ship is handed off only once a reviewer has read it. Josh, 2026-11-25, on #1938's card,
// picked "Refuse every one": "It's ok for no human to review, but we should ALWAYS have at least minion reviews". Until
// then a hook only logged it, and 204 of 326 low ships over four days went out with no reviewer at all.
// Every scheme that ships with hand_off_land or the land tool; a pull-request ship never passes here.
// Since #2999 (Cara, 2026-12-27, "we should use new agents with different context to judge a minions work") what was
// written after that review needs a new reader too, once it is more than LATE_LINES: docs/adr/0067.
import { LATE_LINES_SINCE } from './db-keys.ts';
import type { Store } from './db.ts';
import { gitOut } from './git.ts';
import { defaultBranch } from './release-targets.ts';
import { readOff } from './off-thread-reads.ts';
import { offSkills } from './skills.ts';
import { execFile } from './program-thread.ts';

/** More lines than this changed since the last review need a new reader: a starting value, from the "about 50" of the option Cara said yes to (docs/adr/0067). */
const LATE_LINES = 50;
/** Files nobody writes by hand. Tests do count: a fix that loosens one is what a second reader is for. */
const GENERATED = ['*.lock', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml'].map((f) => `:(exclude,glob)**/${f}`).concat(':(exclude,attr:linguist-generated)', ':(exclude,attr:linguist-generated=true)');

/**
 * The lines added and removed on the branch at `cwd` since `at` (ms), and the tree they are counted from: the branch as it
 * was then, with what it has since taken from its base merged in, so a rebase, a merge or a squash counts nothing. The
 * branch's reflog says where it was. Null when git can't say (a branch made anew since, a git error).
 * A build's own ship counts its feeders' later merges: each had a reviewer, but none read them with the rest.
 */
async function linesSince(cwd: string, at: number, base: string): Promise<{ lines: number; from: string } | null> {
  const branch = await gitOut(['symbolic-ref', '-q', 'HEAD'], cwd);
  let was: string | undefined;
  // HEAD's own log for a branch started after the review; the branch's first, as it outlives a worktree made again.
  for (const ref of [branch, 'HEAD']) {
    const log = ref && (await gitOut(['log', '-g', '--format=%H %gd', '--date=unix', ref, '--'], cwd));
    // Its times are whole seconds, so a commit counts from the end of its second.
    was = (log || '')
      .split('\n')
      .find((l) => (Number(/@\{(\d+)\}$/.exec(l)?.[1] ?? Infinity) + 1) * 1000 <= at)
      ?.split(' ')[0];
    if (was) break;
  }
  // Origin's copy too, where a minion has rebased onto that and the local one lags: git takes the nearer.
  const theirs = `origin/${base.replace(/^(refs\/heads|origin)\//, '')}`;
  const onto = was && ((await gitOut(['merge-base', 'HEAD', base, theirs], cwd)) || (await gitOut(['merge-base', 'HEAD', base], cwd)));
  if (!was || !onto) return null;
  // It exits 1 on a conflict, with the tree still made: the two sides between markers.
  const merge = ['-c', 'merge.conflictStyle=merge', 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', was, onto];
  const [from, ...conflicts] = await new Promise<string[]>((done) => execFile('git', merge, { cwd, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }, (err, out) => done(err && err.code !== 1 ? [] : out.split('\0').filter(Boolean))));
  const stat = from && (await gitOut(['diff', '--numstat', '-z', '-M', from, 'HEAD', '--', '.', ...GENERATED], cwd));
  if (!from || stat == null) return null;
  let lines = 0;
  // A renamed file's row ends at the tab, its two names after it; a binary file counts "-".
  for (const [, added, removed, name] of stat.matchAll(/(?:^|\0)(\d+)\t(\d+)\t([^\0]*)/g)) {
    // shortcut: in a file whose rebase conflicted only lines neither side had count, so what was only deleted there doesn't.
    lines += Number(added) + (conflicts.includes(name) ? 0 : Number(removed));
  }
  return { lines, from };
}

/** A ship's refusal for having no review, or too much written since it, or null. Not a build's take-in of main, nor a scheme whose people switched the review off. */
export async function reviewRefusal(store: Store, ticket: { id: number; project_id: number; cwd?: string | null }, args: string[], go = false): Promise<string | null> {
  if (args.includes('--full')) return null;
  const pre = store.reviews.kit(ticket.project_id, 'pre-ship-review');
  const project = store.getProject(ticket.project_id);
  if ((pre && !pre.enabled) || (project && offSkills(project).includes('self-review'))) return null;
  // Set by the first ship after this went live, so one reviewed before that isn't sent back for a rule its minion never saw.
  const since = store.getSetting<number>(LATE_LINES_SINCE) ?? Date.now();
  store.setSetting(LATE_LINES_SINCE, since);
  await store.allWritten();
  const { read, codexFailed } = await readOff(store.db, 'reviewsSinceShip', { id: ticket.id });
  // A Codex or Gemini turn that tried and couldn't be reviewed has no other reviewer, so a person decides.
  if (codexFailed && go) return null;
  if (read !== null) {
    const late = read >= since && ticket.cwd ? await linesSince(ticket.cwd, read, args[0] === '--into' ? `refs/heads/${args[1]}` : ((await defaultBranch(ticket.cwd)) ?? 'main')) : null;
    if (!late || late.lines <= LATE_LINES) return null;
    return `Not handed off: ${late.lines} lines changed since the last review began, more than ${LATE_LINES}, and only you have read them (tests count, and so does what wasn't committed when it began; lockfiles and what your base brought in don't). Have a new reviewer read just those: \`git diff ${late.from.slice(0, 12)} HEAD\` in your worktree shows them. Start one citadel:reviewer Grunt in the foreground, not an earlier one resumed, its description starting "Re-read" and its brief saying the change is that diff, not main...HEAD (on a Codex turn, citadel-codex-review with that brief; on a Gemini turn, citadel-gemini-review; when that fails, ask a person with a ship card and name their go). Fix what is real and hand off again: up to ${LATE_LINES} more lines ship without another (self-review skill, section 3, "Re-read")`;
  }
  return `Not handed off: no reviewer has read this change. Every ship is reviewed first, whatever its size or risk (Josh, 2026-11-25: "we should ALWAYS have at least minion reviews"). Run citadel:self-review: start its citadel:reviewer Grunt in the foreground; one in the background or resumed with SendMessage counts only once its report is back, \`Risk:\` line included, after reading the change, and a review from before your last ship never does, even for a one-line fix (on a Codex turn, citadel-codex-review; on a Gemini turn, citadel-gemini-review; when that fails, ask a person with a ship card and name their go), fix what is real, then hand off again. Opening the skill is not a review; a fix of more than ${LATE_LINES} lines after the review needs a new reviewer, and once the hand-off is armed, end your turn: a turn of yours after that disarms it`;
}
