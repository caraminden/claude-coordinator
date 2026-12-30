// The git habits every scheme shares: the tripwire's git rules, which gitReason in src/tripwire.ts runs for each `git` call.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { hard, under, type TripwireConfig, type Verdict, type Word } from './tripwire-base.ts';

// CLAUDE.md's "commit before you move", ported from Delve's git guard (tools/mods/delve/hooks, judgeGit).
const NEVER_PATH =
  "A pattern, a path it can't read or a flag like -f, -p or --overlay on a checkout or restore can throw uncommitted work away unsaved. Files and folders named plainly, from the index, HEAD or another commit (`git checkout -- .`, `git checkout main -- src`, `git restore path`), pass: the tripwire saves their diff under $TMPDIR first. To see an old version, use `git show <ref>:path` or `git diff`; otherwise commit first (a WIP commit is fine).";
const STASH_WHY = 'The stash stack is shared by every worktree of the repo, so another session can pop your entry, or you theirs. Commit work in progress instead (a WIP commit is fine), and use `git show HEAD:path` or `git diff` to see the old version.';
const PROTECTED = /^(main|master)$/;
const MAIN_WHY = "main changes only through the scheme's own route (tools/land.sh and tools/deploy.sh, or a merged pull request), never a push from a minion's worktree. Push your minion branch.";

const CLEAN_HOW = 'List what would go with `git clean -n` (plus the -d, -x or -X you meant), move anything you need aside, and delete named scratch with `rm`. A clone in $TMPDIR is yours to clean.';

/**
 * Whether a `git clean` only lists: the last of -n (alone or in a short cluster, before its -e pattern), --dry-run
 * and --no-dry-run decides, abbreviated as git takes them (--dry, --no-d). A word it can't read could be any of them.
 */
function cleanDryRun(args: Word[]): boolean {
  let dry = false;
  for (let k = 0; k < args.length; k++) {
    const { text, unknown } = args[k];
    if (text === '--') break;
    if (unknown) return false;
    if (text.startsWith('--')) {
      const name = text.slice(2).split('=')[0];
      if (name && 'dry-run'.startsWith(name)) dry = true;
      else if (name.length >= 4 && 'no-dry-run'.startsWith(name)) dry = false;
      else if (name && 'exclude'.startsWith(name) && !text.includes('=')) k++;
    } else if (text.length > 1 && text.startsWith('-')) {
      // -e takes the rest of the cluster as its pattern, or the next word when it ends the cluster.
      const e = text.indexOf('e');
      if ((e < 0 ? text : text.slice(0, e)).includes('n')) dry = true;
      if (e === text.length - 1) k++;
    }
  }
  return dry;
}

/** Runs git in dir: null when it can't run there (no such folder, not a repo) or a word is one the tripwire can't read (spawnSync throws on its \0), so the guard lets the call through. */
function git(dir: string, ...args: string[]): { status: number; out: string } | null {
  if ([dir, ...args].some((a) => a.includes('\0'))) return null;
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 3000 });
  return r.error || r.status === null ? null : { status: r.status, out: r.stdout };
}

/** git again once when it timed out: a busy disk (a btrfs stall) answers the second time, and a save can't be judged without it. */
function gitRetry(dir: string, ...args: string[]): { status: number; out: string } | null {
  return git(dir, ...args) ?? (Date.now() < retryUntil ? git(dir, ...args) : null);
}
/** Retries stop 4 s into a save check, so its calls stay inside the hook's 10 s. */
let retryUntil = 0;

/** A minion's worktree: <data>/projects/<id>/tickets/<n>, in any scheme. */
function inWorktree(dir: string, cfg: TripwireConfig): boolean {
  const projects = join(cfg.data, 'projects');
  return under(dir, projects) && /^\d+\/tickets\/[^/]+/.test(dir.slice(projects.length + 1));
}

/** A repo whose whole working tree is under the turn's TMPDIR: a scratch clone, whose changes nobody else has. */
function scratchClone(dir: string, cfg: TripwireConfig): boolean {
  const tmp = (cfg.env ?? process.env).TMPDIR;
  const top = tmp && under(dir, tmp) ? git(dir, 'rev-parse', '--show-toplevel') : null;
  return !!top && top.status === 0 && under(top.out.trim(), tmp!) && top.out.trim() !== tmp;
}

/** What overwrites or deletes files in the work tree. */
const DISCARDS = new Set(['checkout', 'switch', 'restore', 'clean', 'merge', 'rebase', 'pull', 'cherry-pick']);

/**
 * Why a call that names its git folder or work tree on the side (`--work-tree`, `GIT_DIR`) is blocked: the checks below
 * ask git about the folder it runs in, so they can't see whose files it writes over. All in scratch passes (#2919).
 */
export function sideTreeReason(sub: string, args: Word[], sides: (string | null)[], cfg: TripwireConfig): Verdict | null {
  if (!DISCARDS.has(sub) && !(sub === 'reset' && args.some((w) => w.unknown || /^--(hard|merge|keep)$/.test(w.text)))) return null;
  if (sub === 'clean' && cleanDryRun(args)) return null;
  const tmp = (cfg.env ?? process.env).TMPDIR;
  const scratch = (dir: string) => {
    try {
      const real = realpathSync(dir);
      return !!tmp && under(real, tmp) && real !== tmp;
    } catch {
      return false;
    }
  };
  const bad = sides.find((d) => !d || !scratch(d));
  if (bad === undefined) return null;
  return hard(
    `\`git ${sub}\` with its work tree or git folder named on the side (--work-tree, --git-dir, GIT_WORK_TREE or GIT_DIR) is blocked: ${bad ?? "one the tripwire can't read"} is not an existing folder under your $TMPDIR, and the tripwire doesn't check work there for uncommitted changes. Run it as \`git -C <the worktree> ${sub} …\`, which is checked and saved first; to write a commit's files elsewhere, use \`git archive <ref> <paths> | tar -x -C <folder>\`.`,
  );
}

/** Whether a merge, rebase, cherry-pick or revert is stopped mid-way in this repo. */
function midMerge(dir: string): boolean {
  const states = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'];
  const r = git(dir, 'rev-parse', ...states.flatMap((s) => ['--git-path', s]));
  return r?.status === 0 && r.out.split('\n').some((p) => p && existsSync(resolve(dir, p)));
}

/** Whether every path names a file with a conflict still open: `--ours` on any other file throws away its changes. */
function conflicted(dir: string, paths: Word[]): boolean {
  if (!paths.length || paths.some((w) => w.unknown || /[*?[]/.test(w.text))) return false;
  const top = git(dir, 'rev-parse', '--show-toplevel');
  const u = git(dir, 'diff', '--name-only', '--diff-filter=U');
  if (top?.status !== 0 || u?.status !== 0) return false;
  const open = new Set(
    u.out
      .split('\n')
      .filter(Boolean)
      .map((f) => resolve(top.out.trim(), f)),
  );
  return paths.every((w) => open.has(resolve(dir, w.text)));
}

/**
 * The git habits every scheme shares: no stash; files or folders checked out or restored, from the index, HEAD or
 * another commit, only once their diff is saved (pushed onto `saves`, which the hook writes once the whole call
 * passes); no checkout, merge, rebase or reset over uncommitted tracked changes; from a minion's worktree,
 * no push to main and no plain force; outside a clone under the turn's TMPDIR, no `git clean` but a dry run. With the folder unknown it checks only what the words alone show.
 */
export function gitHabitReason(sub: string, args: Word[], dir: string | null, cfg: TripwireConfig, committed = false, moved = false, saves?: Save[]): Verdict | null {
  const words = args.map((w) => w.text);
  const has = (...flags: string[]) => words.some((a) => flags.includes(a));
  const plain = args.filter((w) => !w.text.startsWith('-'));
  let move: string | null = null;
  switch (sub) {
    case 'stash':
      return ['list', 'show'].includes(words[0]) ? null : hard(`\`git stash\` is blocked. ${STASH_WHY}`);
    case 'restore': {
      if (dir && scratchClone(dir, cfg)) return null;
      // Options come before `--` (a file may be named `-S`); short ones can come together (`-SW`).
      const opts = words.includes('--') ? words.slice(0, words.indexOf('--')) : words;
      const flag = (long: string, f: string) => opts.some((a) => a === long || new RegExp(`^-[qSW]*${f}[qSW]*$`).test(a));
      const staged = flag('--staged', 'S');
      if (staged && !flag('--worktree', 'W')) return null;
      // Files and folders from the index, HEAD or another commit, saved first (#1716, #2038); any other flag (-p, --ours) stays refused.
      const refused = hard(`\`git restore ${words.join(' ')}\` is blocked. ${NEVER_PATH}`);
      let source: Word | undefined;
      const paths: Word[] = [];
      for (let k = 0; k < args.length; k++) {
        const t = args[k].text;
        if (t === '--') {
          paths.push(...args.slice(k + 1));
          break;
        }
        if (t === '-s' || t === '--source') {
          source = args[++k];
          if (!source) return refused;
        } else if (t.startsWith('--source=')) source = { ...args[k], text: t.slice('--source='.length) };
        else if (t.startsWith('-')) {
          if (!/^(-[qSW]+|--quiet|--worktree|--staged)$/.test(t)) return refused;
        } else paths.push(args[k]);
      }
      // --staged with the worktree is from HEAD unless named; the worktree alone is from the index unless named.
      if (staged && !source) source = { text: 'HEAD', unknown: false };
      return savePaths(`git restore ${words.join(' ')}`, paths, source, staged, false, dir, cfg, saves);
    }
    case 'clean':
      // Only a dry run passes: -f, -i or clean.requireForce=false all delete untracked files nothing can bring back (#2063).
      return (dir && scratchClone(dir, cfg)) || cleanDryRun(args) ? null : hard(`\`git clean ${words.join(' ')}\` is blocked: it deletes untracked files, which no commit or diff can bring back. ${CLEAN_HOW}`);
    case 'checkout': {
      // A clone under the turn's TMPDIR is scratch; --ours and --theirs pick a side of an open conflict (#485).
      if (dir && (scratchClone(dir, cfg) || (has('--ours', '--theirs') && midMerge(dir) && conflicted(dir, plain)))) return null;
      const dd = words.indexOf('--');
      const quiet = (ws: string[]) => ws.every((a) => !a.startsWith('-') || a === '-q' || a === '--quiet');
      if (dd >= 0) {
        // Files and folders from the index, HEAD or another commit: saved first (#1716, #2038). Any flag but -q stays refused.
        const ref = plain.filter((w) => args.indexOf(w) < dd);
        // `git checkout <branch> --` names no path: a switch.
        if (dd === words.length - 1 && ref.length === 1) {
          move = `git checkout ${ref[0].text}`;
          break;
        }
        if (quiet(words.slice(0, dd)) && ref.length <= 1) return savePaths(`git checkout ${words.join(' ')}`, args.slice(dd + 1), ref[0], ref.length === 1, true, dir, cfg, saves);
        return hard(`\`git checkout ${words.join(' ')}\` is blocked. ${NEVER_PATH}`);
      }
      // A new branch keeps the working tree as it is.
      if (has('-b', '-B', '--orphan') && !has('-f', '--force')) return null;
      if (plain.length > 1) {
        // git reads the first word as the commit when it names one (`git checkout main src`).
        if (quiet(words) && dir && !plain[0].unknown && (!existsSync(dir) || git(dir, 'rev-parse', '--verify', '--quiet', `${plain[0].text}^{commit}`)?.status === 0)) return savePaths(`git checkout ${words.join(' ')}`, plain.slice(1), plain[0], true, true, dir, cfg, saves);
        return hard(`\`git checkout <ref> <path>\` is blocked. ${NEVER_PATH}`);
      }
      if (plain.length === 0) {
        if (has('-')) move = 'git checkout -';
        // With no branch, -f still resets the working tree to HEAD (#468 S01-3).
        else if (words.some((a) => a === '--force' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a))) move = 'git checkout --force';
        break;
      }
      if (!dir) return null;
      const target = plain[0];
      // git takes a commit's name as a switch, and a file or glob as a path; any other name (a remote
      // branch to set up, a typo) it sorts out itself. Exit 1 is "not a commit"; other codes can't tell.
      const isRef = git(dir, 'rev-parse', '--verify', '--quiet', `${target.text}^{commit}`)?.status !== 1;
      if (!target.unknown && !isRef && (/[*?[]/.test(target.text) || existsSync(resolve(dir, target.text)))) {
        if (quiet(words) && !/[*?[]/.test(target.text)) return savePaths(`git checkout ${words.join(' ')}`, [target], undefined, false, true, dir, cfg, saves);
        return hard(`\`git checkout ${target.text}\` names a path, not a branch or commit. ${NEVER_PATH}`);
      }
      move = `git checkout ${target.text}`;
      break;
    }
    case 'switch':
      if (!has('-c', '-C', '--create', '--force-create')) move = 'git switch';
      break;
    case 'merge':
      if (!has('--abort', '--continue', '--quit')) move = 'git merge';
      break;
    case 'reset':
      if (has('--hard', '--merge', '--keep')) move = `git reset ${words.find((a) => /^--(hard|merge|keep)$/.test(a))}`;
      else if (dir && !moved) {
        // `git reset <commit> -- <paths>` resets only those paths; a bare `--` after the commit changes nothing.
        const dd = words.indexOf('--');
        const ref = plain.filter((w) => dd < 0 || args.indexOf(w) < dd);
        if ((dd < 0 || dd === words.length - 1) && ref.length === 1 && !ref[0].unknown) return staleSquashReason(ref[0].text, words, dir);
      }
      break;
    case 'rebase':
    case 'pull':
    case 'cherry-pick':
      if (!has('--abort', '--continue', '--quit', '--skip')) move = `git ${sub}`;
      break;
    case 'push':
      // A folder it lost track of (a cd to a variable) may be a worktree: the words alone still show main
      // or a plain force (#468 S01-9). A known folder outside one is left to the scheme.
      return !dir || inWorktree(dir, cfg) ? pushReason(args, dir) : null;
  }
  if (!move || !dir || committed) return null;
  const st = git(dir, 'status', '--porcelain', '--untracked-files=no');
  const dirty =
    st?.status === 0
      ? st.out
          .split('\n')
          .map((l) => l.slice(3))
          .filter(Boolean)
      : [];
  if (!dirty.length) return null;
  return hard(`Commit first: \`${move}\` with ${dirty.length} uncommitted tracked file(s) (${dirty.slice(0, 5).join(', ')}${dirty.length > 5 ? ', …' : ''}) can lose them. Commit (a WIP commit is fine) before any checkout, merge, rebase or reset; to see another version of a file, use \`git show <ref>:path\`.`);
}

/**
 * Files whose uncommitted changes the hook saves under the turn's TMPDIR before a checkout or restore throws them away
 * (#1716); `head`: the index is written too, so staged changes go as well; `undo`: the steps that put the files back
 * where the patches apply (from the index or HEAD), when the call leaves them at another commit's version.
 */
export interface Save {
  dir: string;
  top: string;
  head: boolean;
  paths: string[];
  undo: string[];
}

// Raw and from the repo's top whatever the config: a textconv, an external diff, colour, noprefix or diff.relative would make a patch `git apply` can't take.
const RAW = ['--binary', '--no-color', '--no-ext-diff', '--no-textconv', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/'];
/** What a checkout or restore that writes the index throws away (staged, then unstaged), or one that writes only the worktree (unstaged only). */
const parts = (head: boolean) => (head ? [['staged', '--cached'], ['unstaged']] : [['unstaged']]);
/** An unknown word as the command wrote it: `$F/a.txt`, or `$(…)` for a substitution. */
const shownWord = (w: Word) => (w.tmpl ?? w.text).replace(/\0([A-Za-z_]\w*)?\0/g, (_, n) => (n && !n.startsWith('__cut') ? `$${n}` : '$(…)')); // a ${f%.x} cut (#2695) shows as before
const shq = (p: string) => (/^[\w./@:+=-]+$/.test(p) ? p : `'${p.replace(/'/g, "'\\''")}'`);

/** Each listed path with its mode, from `git ls-files -s -z` or `git ls-tree -r -z`: a NUL-ended `<mode> ...\t<path>` per entry. */
const entries = (out: string) =>
  new Map(
    out
      .split('\0')
      .filter(Boolean)
      .map((e) => [e.slice(e.indexOf('\t') + 1), e.slice(0, e.indexOf(' '))] as const),
  );

/**
 * What a checkout or restore from `source` (a commit, or the index when null) would write over that no diff holds:
 * `lost`, each file it writes where the disk has something untracked (a file the index lacks, a folder, or a file
 * where a folder goes); `indexOnly`, whether the index has files the source lacks.
 */
function inTheWay(dir: string, source: string | null, paths: string[]): { lost: string[]; indexOnly: boolean } | null {
  const top = gitRetry(dir, 'rev-parse', '--show-toplevel');
  const index = gitRetry(dir, 'ls-files', '-s', '-z', '--full-name', '--', ...paths);
  const tree = source ? gitRetry(dir, 'ls-tree', '-r', '-z', '--full-name', source, '--', ...paths) : index;
  if (top?.status !== 0 || tree?.status !== 0 || index?.status !== 0) return null;
  const inTree = entries(tree.out);
  const inIndex = entries(index.out);
  const lost = [...inTree].filter(([f, mode]) => {
    // A submodule is a folder by design.
    if (mode === '160000') return false;
    try {
      const st = lstatSync(join(top.out.trim(), f), { throwIfNoEntry: false });
      return !!st && (st.isDirectory() || !inIndex.has(f));
    } catch {
      // ENOTDIR: a file where the source puts a folder.
      return true;
    }
  });
  return { lost: lost.map(([f]) => f), indexOnly: [...inIndex.keys()].some((f) => !inTree.has(f)) };
}

/**
 * A checkout or restore of files or folders, from `source` (a commit) or the index: through, once their uncommitted
 * changes are queued on `saves` (nothing queued when they are clean). `index`: the call writes the index as well as
 * the worktree; `overlay`: it leaves files the source lacks as they are (checkout does, restore doesn't). A pattern,
 * a path or source it can't read, an untracked file the source would overwrite, an open conflict, or nowhere to save
 * (no TMPDIR, no saves list, a folder that isn't a repo) is refused.
 */
function savePaths(cmd: string, paths: Word[], source: Word | undefined, index: boolean, overlay: boolean, dir: string | null, cfg: TripwireConfig, saves?: Save[]): Verdict | null {
  retryUntil = Date.now() + 4000;
  // Each refusal says which reason applied: a pattern or unknown path, a source it can't read, or git itself not answering.
  const refuse = (why: string) => hard(`\`${cmd}\` is blocked: ${why} ${NEVER_PATH}`);
  const gitDown = (what: string) => refuse(`git failed or did not answer (${what}) in ${dir}, so the tripwire can't tell whether the file holds uncommitted work. This is usually a busy disk: run the same command again.`);
  // Codex turns' hook has no saves list: there the old way still holds.
  if (!dir || !saves || !(cfg.env ?? process.env).TMPDIR) return hard(`\`${cmd}\` is blocked: this turn can't save the file's uncommitted changes first. Commit first (a WIP commit is fine), or write it over from HEAD on purpose: \`git show HEAD:./path > path\`.`);
  if (!existsSync(dir)) return hard(`\`${cmd}\` is blocked: ${dir} doesn't exist yet, so the tripwire can't check it for uncommitted work. If this call makes it (a \`git clone\`, say), run that in its own call first, then this one.`);
  // A pathspec's magic (`:/`, `:(glob)`), a pattern or a brace list (bash expands `{a,b}.txt` to two files) can reach
  // more than the word it names. A folder or `.` names what it holds, which `git diff` of it saves (#2038).
  {
    const bad = paths.find((w) => w.unknown || /[*?[{}]/.test(w.text) || w.text.startsWith(':'));
    if (bad) return refuse(bad.unknown ? `the tripwire can't tell what ${shownWord(bad)} holds, so the path could be anything.` : `\`${bad.text}\` is a pattern, a brace list or a pathspec with magic, which can reach more files than it names.`);
  }
  if (!paths.length) return null;
  const texts = paths.map((w) => w.text);
  if (source) {
    if (source.unknown || source.text.startsWith('-')) return refuse(`the tripwire can't tell which commit \`${shownWord(source)}\` is.`);
    const tree = gitRetry(dir, 'rev-parse', '--verify', '--quiet', `${source.text}^{tree}`);
    if (!tree) return gitDown('rev-parse');
    if (tree.status !== 0) return refuse(`\`${source.text}\` is not a commit the tripwire can read.`);
  }
  // Untracked things where the files go are written over, which no diff holds.
  const seen = inTheWay(dir, source?.text ?? null, texts);
  if (!seen) return gitDown('ls-files');
  const lost = seen.lost;
  if (lost.length) return hard(`\`${cmd}\` is blocked: it would write over ${lost.length} untracked file(s) (${lost.slice(0, 5).join(', ')}${lost.length > 5 ? ', …' : ''}), which the tripwire can't save. Move them aside or commit them first (a WIP commit is fine).`);
  // A checkout keeps the index's files its source lacks, staged edits and all, so the patches can't recreate them until they're cleared.
  const stray = overlay && seen.indexOnly;
  if (source) {
    // An open conflict's markers and hand edits make no patch `git apply` takes back.
    const open = gitRetry(dir, 'diff', '--name-only', '--diff-filter=U', '--', ...texts);
    if (open?.status !== 0) return gitDown('diff --diff-filter=U');
    if (open.out.trim())
      return hard(`\`${cmd}\` is blocked: it would write over the open conflict in ${open.out.trim().split('\n').slice(0, 5).join(', ')}, which the tripwire can't save. Take a side with \`git checkout --ours -- path\` or \`--theirs\` (they pass mid-merge), or finish the file and \`git add\` it first.`);
  }
  const quiet = parts(index).map(([, ...flags]) => gitRetry(dir, 'diff', '--quiet', ...flags, '--', ...texts)?.status);
  if (quiet.some((q) => q !== 0 && q !== 1)) return gitDown('diff --quiet');
  if (!quiet.includes(1)) return null;
  // The patches apply to HEAD's version (index too) or the index's (worktree only); another source leaves the files elsewhere.
  const back = index ? (source?.text === 'HEAD' && !stray ? '' : 'restore --source=HEAD --staged --worktree') : source ? 'restore' : '';
  const top = gitRetry(dir, 'rev-parse', '--show-toplevel')?.out.trim() || dir;
  const undo = back ? [`git -C ${shq(dir)} ${back} -- ${texts.map(shq).join(' ')}`] : [];
  // The same worktree reached again (a loop over it and a folder in it) joins the first save: of two patches that overlap, the second wouldn't apply.
  const twin = saves.find((s) => s.head === index && s.top === top);
  if (twin) Object.assign(twin, { dir, paths: [...new Set([...twin.paths.map((p) => resolve(twin.dir, p)), ...texts.map((p) => resolve(dir, p))])], undo: [...new Set([...twin.undo, ...undo])] });
  else saves.push({ dir, top, head: index, paths: texts, undo });
  return null;
}

/** Writes each queued save's patches under $TMPDIR/tripwire-saves: the note for the turn, or throws when one can't be saved. */
export function writeSaves(saves: Save[], cfg: TripwireConfig): string {
  const folder = join((cfg.env ?? process.env).TMPDIR!, 'tripwire-saves');
  mkdirSync(folder, { recursive: true });
  return saves
    .map((s, k) => {
      const name = `${Date.now()}-${k}-${basename(s.paths[0]).replace(/[^\w.-]/g, '_')}${s.paths.length > 1 ? `-and-${s.paths.length - 1}-more` : ''}`;
      // Patches name paths from the repo's top, so they apply from there.
      const steps = s.undo.map((u) => `\`${u}\``);
      for (const [kind, ...flags] of parts(s.head)) {
        if (git(s.dir, 'diff', '--quiet', ...flags, '--', ...s.paths)?.status === 0) continue;
        const file = join(folder, `${name}.${kind}.patch`);
        if (git(s.dir, 'diff', ...RAW, `--output=${file}`, ...flags, '--', ...s.paths)?.status !== 0) throw new Error(`couldn't save the ${kind} changes of ${s.paths.join(', ')}`);
        steps.push(`\`git -C ${s.top} apply${kind === 'staged' ? ' --index' : ''} ${file}\``);
      }
      return `[tripwire] Saved the uncommitted changes of ${s.paths.join(', ')} before this call throws them away: ${steps.join(', then ')} puts them back.`;
    })
    .join('\n');
}

/**
 * A soft or mixed reset keeps the working tree, so onto a commit HEAD lacks (main's tip, from a branch that started
 * further back) the next commit has that commit as its parent and the branch's old tree: a fast-forward that quietly
 * reverts everything that landed since (Peek Auras #309 undid Peek Auras #310 so). By ancestry, not by name: any default branch.
 * Two git calls on the usual path, a third only when it would refuse.
 */
function staleSquashReason(target: string, words: string[], dir: string): Verdict | null {
  const sha = git(dir, 'rev-parse', '--verify', '--quiet', `${target}^{commit}`);
  if (sha?.status !== 0) return null; // a path, not a commit
  if (git(dir, 'merge-base', '--is-ancestor', sha.out.trim(), 'HEAD')?.status !== 1) return null;
  // Only a commit on some branch is other work: the commit before an amend (HEAD@{1}) is on none, and undoing an amend reverts nothing.
  const on = git(dir, 'for-each-ref', '--count=1', '--contains', sha.out.trim(), '--format=%(refname)', 'refs/heads', 'refs/remotes');
  if (on?.status !== 0 || !on.out.trim()) return null;
  return hard(
    `\`git reset ${words.join(' ')}\` keeps this branch's files but puts it on ${target}, which has commits this branch doesn't: the next commit would revert them (Peek Auras #309 undid a landing that way, and land saw a clean fast-forward). To squash, rebase first (\`git rebase ${target}\`) and then reset, or squash where the branch started: \`git reset --soft $(git merge-base HEAD ${target})\`. To move a branch with no work of its own up to ${target}, use \`git reset --keep ${target}\`.`,
  );
}

/** Why a `git push` from a minion's worktree is blocked: it reaches main, or forces without a lease. With dir null, the current branch is unknown. */
function pushReason(args: Word[], dir: string | null): Verdict | null {
  const pos: Word[] = [];
  let repo = false;
  let tags = false;
  for (let k = 0; k < args.length; k++) {
    const t = args[k].text;
    if (t === '--') {
      pos.push(...args.slice(k + 1));
      break;
    }
    if (/^--(all|mirror|branches)$/.test(t)) return hard(`\`git push ${t}\` pushes main too. ${MAIN_WHY}`);
    if (t === '--force' || (/^-[A-Za-z0-9]+$/.test(t) && t.includes('f'))) return hard('Plain force pushes are blocked: use `--force-with-lease`, and only on your own branch.');
    if (t === '--tags') tags = true;
    else if (t === '--repo') (repo = true), k++;
    else if (t.startsWith('--repo=')) repo = true;
    else if (/^(-o|--push-option|--receive-pack|--exec)$/.test(t) || /^-[A-Za-z0-9]*o$/.test(t)) k++;
    else if (!t.startsWith('-')) pos.push(args[k]);
  }
  const refspecs = repo ? pos : pos.slice(1);
  let branch: string | undefined;
  const current = () => (branch ??= (dir && git(dir, 'symbolic-ref', '--short', '-q', 'HEAD')?.out.trim()) || '');
  // With no refspec git pushes the current branch (--tags alone pushes only tags).
  if (!refspecs.length && !tags && PROTECTED.test(current())) return hard(`This push names no branch, and the current branch is ${current()}. ${MAIN_WHY}`);
  for (const w of refspecs) {
    if (w.unknown) continue;
    const r = w.text;
    if (r.startsWith('+')) return hard(`\`${r}\` is a force push: use \`--force-with-lease\`, and only on your own branch.`);
    if (r === ':') return hard(`\`git push <remote> :\` pushes every matching branch, main included. ${MAIN_WHY}`);
    const colon = r.indexOf(':');
    let dst = colon < 0 ? r : r.slice(colon + 1) || r.slice(0, colon);
    if (dst === 'HEAD' || dst === '@') dst = current();
    // git completes heads/main to refs/heads/main, as guard.sh knows.
    dst = dst.replace(/^refs\/heads\//, '').replace(/^heads\//, '');
    if (PROTECTED.test(dst)) return hard(`Pushing to ${dst} is blocked. ${MAIN_WHY}`);
    if (dst.includes('*')) return hard(`The wildcard refspec \`${r}\` could push main. Push your minion branch by name.`);
  }
  return null;
}

/**
 * What the call has done that git can't show yet (#3120), in order. `from`: folders that will lead elsewhere: a link or a
 * copy (no `kind`), a worktree the call adds from `src` ('tree'), a folder it takes away ('gone': one made there next
 * belongs to its parent, `src`), or a repo it makes ('own'). `on`: the branch each worktree was switched to.
 */
export interface RepoNotes {
  from: { to: string; src: string; kind?: 'tree' | 'gone' | 'own' }[];
  on: { tree: string; name: string }[];
  /** What git answered so far: nothing the call does has run yet, so a loop over many worktrees asks each thing once. */
  asked?: Map<string, ReturnType<typeof git>>;
}

const REMOTE_VERBS = /^(add|remove|rm|rename|set-url|set-branches)$/;
/** The options that take the next word as their value, for the calls below: that word names no branch. */
const VALUED: Record<string, RegExp> = {
  branch: /^(-u|--set-upstream-to|--sort|--format|--points-at|--(no-)?(contains|merged))$/,
  'update-ref': /^-m$/,
  'symbolic-ref': /^-m$/,
  fetch: /^(-o|-j|--(upload-pack|server-option|depth|deepen|jobs|refmap|negotiation-tip|shallow-since|shallow-exclude|filter))$/,
  pull: /^(-o|-j|-s|-X|--(upload-pack|server-option|depth|deepen|jobs|strategy|strategy-option|shallow-since|shallow-exclude|filter))$/,
  rebase: /^(-s|-X|-x|--(onto|strategy|strategy-option|exec))$/,
  config: /^(--(type|default|comment|value|url))$/,
  worktree: /^(-[a-z]*[bB]|--reason)$/,
  init: /^(-[a-z]*b|--(initial-branch|template|separate-git-dir|object-format|ref-format))$/,
  clone: /^(-[a-z]*[bocuj]|--(branch|origin|config|upload-pack|jobs|depth|reference|reference-if-able|template|separate-git-dir|filter|shallow-since|shallow-exclude|server-option|revision))$/,
};
/** A branch as `git fetch` and `git update-ref` complete it. */
const fullRef = (r: string) => (r.startsWith('refs/') ? r : r.startsWith('heads/') ? `refs/${r}` : `refs/heads/${r}`);

/** The branch a checkout, switch or worktree add makes (-b, -c), or makes over (-B, -C: `force`), in every spelling git takes. */
function madeBranch(sub: string, words: string[]): { name: string; force: boolean } | null {
  const short = sub === 'switch' ? /^-[^-cC]*([cC])(.*)$/ : /^-[^-bB]*([bB])(.*)$/;
  for (let k = 0; k < words.length && words[k] !== '--'; k++) {
    const m = short.exec(words[k]);
    if (m) return { name: m[2] || (words[k + 1] ?? ''), force: /[BC]/.test(m[1]) };
    const long = sub === 'switch' ? /^--(force-)?cr?[a-z]*(?:=(.*))?$/.exec(words[k]) : null;
    if (long && !words[k].startsWith('--conf')) return { name: long[2] ?? words[k + 1] ?? '', force: !!long[1] };
  }
  return null;
}

/** By its words alone, the refs a git call moves, rewrites or deletes ('HEAD': the current branch; `*` as git reads it), or 'remotes' when it changes those. */
function changedRefs(sub: string, args: Word[]): string[] | 'remotes' {
  const words = args.map((w) => (w.unknown ? '\0' : w.text));
  const opts: string[] = [];
  const plain: string[] = [];
  for (let k = 0; k < words.length; k++) {
    if (!words[k].startsWith('-')) plain.push(words[k]);
    else if (words[k] !== '--') opts.push(words[k]);
    if (Object.hasOwn(VALUED, sub) && VALUED[sub].test(words[k])) k++;
  }
  const flags = opts.filter((o) => /^-[a-tv-zA-Z]+$/.test(o)).join('');
  const has = (short: RegExp | null, ...long: string[]) => !!short?.test(flags) || opts.some((o) => o.length > 3 && long.some((l) => l.startsWith(o.split('=')[0])));
  switch (sub) {
    case 'branch': {
      const heads = (names: string[]) => names.map((n) => (n === 'HEAD' ? n : `refs/heads/${n}`));
      if (has(/r/, '--remotes')) return [];
      if (has(/d/i, '--delete')) return heads(plain);
      if (has(/m/i, '--move')) return heads(plain.length === 1 ? ['HEAD', ...plain] : plain);
      if (has(/c/i, '--copy')) return heads(plain.slice(-1));
      return has(/f/, '--force') ? heads(plain.slice(0, 1)) : [];
    }
    case 'update-ref':
      return has(null, '--stdin') ? ['refs/*'] : plain.slice(0, 1);
    case 'symbolic-ref':
      // HEAD to another branch is a switch: it moves none.
      return (plain.length > 1 || has(/d/, '--delete')) && plain[0] !== 'HEAD' ? plain.slice(0, 1) : [];
    case 'checkout':
    case 'switch':
    case 'worktree': {
      const made = sub !== 'worktree' || plain[0] === 'add' ? madeBranch(sub, words) : null;
      return made?.force ? [`refs/heads/${made.name}`] : [];
    }
    case 'fetch':
    case 'pull':
      return plain.slice(1).flatMap((r) => (r.includes(':') && !r.endsWith(':') ? [fullRef(r.slice(r.indexOf(':') + 1))] : []));
    case 'rebase': {
      if (has(null, '--abort', '--continue', '--quit', '--skip', '--edit-todo', '--show-current-patch')) return [];
      const branch = plain[has(null, '--root') ? 0 : 1];
      return [branch ? `refs/heads/${branch}` : 'HEAD'];
    }
    case 'filter-branch':
      return opts.some((o) => /^--(all|branches)$/.test(o)) ? ['refs/*'] : ['HEAD', ...plain.map(fullRef)];
    case 'filter-repo':
      return ['refs/*'];
    case 'reset':
      return plain.length === 1 ? ['HEAD'] : [];
    case 'commit':
      return has(null, '--amend') ? ['HEAD'] : [];
    case 'remote':
      return REMOTE_VERBS.test(plain[0] ?? '') ? 'remotes' : [];
    case 'config': {
      // Another file than the repo's own, or a read.
      if (opts.some((o) => /^(--(global|system|file|blob|get|list|show)|-[fl])/.test(o))) return [];
      const verb = /^(get|list|set|unset|edit|(rename|remove)-section)$/.exec(plain[0] ?? '')?.[1];
      const keys = verb ? plain.slice(1) : plain;
      const writes = verb ? !/^(get|list|edit)$/.test(verb) : keys.length > 1 || opts.some((o) => /^--(unset|add|replace|re(name|move)-section)/.test(o));
      return writes && /^(remote\.|url\..*\.(push)?insteadof$)/i.test(keys[0] ?? '') ? 'remotes' : [];
    }
  }
  return [];
}

/** The scheme's shared repo a folder's git writes to (<data>/projects/<id>/repo, whose worktrees and links to them all lead there), or null: a clone has its own. */
function sharedRepo(dir: string, cfg: TripwireConfig): string | null {
  let projects: string;
  let real: string;
  try {
    projects = realpathSync(join(cfg.data, 'projects'));
    real = realpathSync(dir);
  } catch {
    // Not there yet: a clone or `git init` in the same call makes it.
    return null;
  }
  const within = (p: string, folders: string) => (under(p, projects) ? new RegExp(`^(\\d+)/(${folders})(?=/|$)`).exec(p.slice(projects.length + 1)) : null);
  retryUntil = Date.now() + 4000;
  const r = gitRetry(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  // With no answer (a busy disk) the folder's own place decides.
  const m = r ? (r.status === 0 ? within(r.out.trim(), 'repo') : null) : within(real, 'repo|tickets');
  return m ? join(projects, m[1], 'repo') : null;
}

/** Whether a `git reset` takes `branch` off its commit; one that names paths, or no other commit, doesn't. HEAD is `branch`: the call may have switched to it, which git can't show yet. */
function resetMoves(args: Word[], dir: string, branch: string, notes: RepoNotes): boolean {
  const dd = args.findIndex((w) => w.text === '--');
  const plain = (dd < 0 ? args : args.slice(0, dd)).filter((w) => !w.text.startsWith('-'));
  if (plain.length !== 1 || (dd >= 0 && dd < args.length - 1)) return false;
  // These never take a path, so the word is a commit even when git can't read it yet (a fetch in the same call makes FETCH_HEAD).
  const commit = args.some((w) => /^--(ha|so|me|k)/.test(w.text));
  // Where HEAD was some moves ago: another commit, whatever it says before the call has run.
  if (/^(HEAD|@)?@\{[1-9]/.test(plain[0].text)) return true;
  if (plain[0].unknown || /^(FETCH|ORIG)_HEAD/.test(plain[0].text)) return commit;
  const [to, head] = [plain[0].text.replace(/^(HEAD|@)(?=$|[~^])/, branch), branch].map((c) => ask(notes, dir, 'rev-parse', '--verify', '--quiet', `${c}^{commit}`));
  return to?.status === 0 ? to.out !== head?.out : commit;
}

const MAKE_CLONE = (repo: string) => `To try something out, use a clone of your own (\`git clone ${repo} "$TMPDIR/try"\`): everything in it is yours to change.`;

/**
 * Why a git call that moves, rewrites or deletes the default branch of a scheme's shared repo, or changes its remotes, is
 * blocked (#3120): its worktrees share one set of branches and remotes, so a Verifier in a link to a worktree moved `main`
 * for everyone. `dirs`: the folders git runs in; `read`: the values a word may hold. A folder or a branch it can't read
 * passes, as does git inside a script: tools/land.sh works that way.
 */
export function sharedRepoReason(sub: string, args: Word[], dirs: (string | null)[], read: (w: Word) => Word[], cfg: TripwireConfig, notes: RepoNotes): Verdict | null {
  const values = args.map((w) => read(w));
  // Each value of every word once (a loop's `$b`), not every mix of them.
  const calls = Array.from({ length: Math.max(1, ...values.map((v) => v.length)) }, (_, t) => values.flatMap((v) => v.slice(Math.min(t, v.length - 1)).slice(0, 1)));
  const shared = new Map<string, string | null>();
  for (const call of calls) {
    const refs = changedRefs(sub, call);
    if (!refs.length) continue;
    for (const named of dirs) {
      if (!named) continue;
      const at = leadsTo(named, notes);
      if (!at) continue;
      const { dir, tree } = at;
      if (!shared.has(dir)) shared.set(dir, sharedRepo(dir, cfg));
      const repo = shared.get(dir);
      if (!repo) continue;
      const cmd = `\`git ${sub} ${call.map(shownWord).join(' ')}\``;
      const where = `${repo}${under(named, repo) ? '' : ` (${named} leads there)`}, which every worktree of the scheme shares`;
      if (refs === 'remotes') return hard(`${cmd} is blocked: it changes the repo's remotes (its link to GitHub) in ${where}. To reach another repo, name its address in the command (\`git fetch <url> <branch>\`); if the link itself is wrong, ask a person. ${MAKE_CLONE(repo)}`);
      const main = movedMain(sub, call, refs, dir, tree, notes);
      if (main)
        return hard(
          `${cmd} is blocked: it moves, rewrites or deletes ${main} in ${where} and every ship builds on. ${main} changes only through the scheme's own route (tools/land.sh and tools/deploy.sh, or a merged pull request). ${/^(fetch|pull)$/.test(sub) ? 'For the newest main from GitHub, run \`git fetch origin\` and use \`origin/main\`' : 'To put your own branch on another commit, use \`git reset --hard <commit>\` in your worktree'}. ${MAKE_CLONE(repo)}`,
        );
    }
  }
  for (const call of calls) for (const dir of dirs) if (dir) noteGit(sub, call, dir, notes);
  return null;
}

/** Where a folder leads once the call's own links, copies and removals have run: the folder to ask git in, and the worktree it is in when the call adds that one. Null in a repo the call makes. */
function leadsTo(named: string, notes: RepoNotes): { dir: string; tree?: string; gone?: boolean } | null {
  let at = named;
  let gone = false;
  for (const l of notes.from.toReversed()) {
    if (!under(at, l.to)) continue;
    if (l.kind === 'own') return null;
    if (l.kind === 'tree') return { dir: l.src, tree: l.to };
    gone ||= l.kind === 'gone';
    at = l.kind === 'gone' ? l.src : l.src + at.slice(l.to.length);
  }
  return { dir: basename(at) === '.git' ? dirname(at) : at, gone };
}

function ask(notes: RepoNotes, dir: string, ...args: string[]): ReturnType<typeof git> {
  notes.asked ??= new Map();
  const key = [dir, ...args].join('\n');
  if (!notes.asked.has(key)) notes.asked.set(key, git(dir, ...args));
  return notes.asked.get(key)!;
}
const topOf = (dir: string, notes: RepoNotes) => ask(notes, dir, 'rev-parse', '--show-toplevel')?.out.trim() || dir;
const currentBranch = (dir: string, notes: RepoNotes) => ask(notes, dir, 'symbolic-ref', '-q', '--short', 'HEAD')?.out.trim();

/** The branches the call has switched a worktree to, in order. */
function switches(dir: string, tree: string | undefined, notes: RepoNotes): string[] {
  if (!notes.on.length) return [];
  const here = tree ?? topOf(dir, notes);
  return notes.on.filter((o) => o.tree === here).map((o) => o.name);
}

/** Which default branch these refs reach in `dir`, or null. */
function movedMain(sub: string, args: Word[], refs: string[], dir: string, tree: string | undefined, notes: RepoNotes): string | null {
  const origin = ask(notes, dir, 'symbolic-ref', '-q', 'refs/remotes/origin/HEAD')?.out.trim().replace('refs/remotes/origin/', '');
  const isMain = (b: string | undefined) => !!b && (PROTECTED.test(b) || b === origin);
  for (const ref of refs) {
    if (ref === 'HEAD') {
      const branch = switches(dir, tree, notes).at(-1) ?? currentBranch(dir, notes);
      if (isMain(branch) && (sub !== 'reset' || resetMoves(args, dir, branch!, notes))) return branch!;
    } else if (ref.includes('*')) {
      const [start, end] = ref.split('*');
      const hit = [origin, 'main'].find((b) => b && `refs/heads/${b}`.startsWith(start) && `refs/heads/${b}`.endsWith(end));
      if (hit) return hit;
    } else if (ref.startsWith('refs/heads/') && isMain(ref.slice('refs/heads/'.length))) return ref.slice('refs/heads/'.length);
  }
  return null;
}

/** Notes a switch, a worktree the call adds or removes, and a repo it makes: git can't show any of them until the call has run. */
function noteGit(sub: string, args: Word[], named: string, notes: RepoNotes): void {
  if (!/^(checkout|switch|worktree|init|clone)$/.test(sub)) return;
  const words = args.map((w) => (w.unknown ? '\0' : w.text));
  const made = madeBranch(sub, words);
  const plain = words.filter((t, k) => (t === '-' || !t.startsWith('-')) && !VALUED[sub]?.test(words[k - 1] ?? ''));
  const detached = words.some((t) => /^(--detach|-[fq]*d[fq]*)$/.test(t));
  if (sub === 'init' || sub === 'clone') {
    // A clone with no folder named goes by its address: x/repo.git and x/repo/.git make `repo`.
    const to = resolve(named, (sub === 'init' ? plain[0] : (plain[1] ?? basename((plain[0] ?? '').replace(/\/?(\.git)?\/*$/, '')))) ?? '.');
    const at = leadsTo(to, notes);
    // `git init` where a repo is already changes nothing.
    if (at && (sub === 'clone' || at.gone || (!at.tree && !look(join(at.dir, '.git'))))) notes.from.push({ to, src: to, kind: 'own' });
    return;
  }
  const at = leadsTo(named, notes);
  if (!at) return;
  const { dir, tree } = at;
  if (sub === 'worktree') {
    if (!plain[1]) return;
    const to = resolve(named, plain[1]);
    if (plain[0] === 'remove') notes.from.push({ to, src: dirname(to), kind: 'gone' });
    if (plain[0] !== 'add') return;
    notes.from.push({ to, src: dir, kind: 'tree' });
    notes.on.push({ tree: to, name: made?.name ?? (detached ? 'HEAD' : (plain[2] ?? basename(to))) });
    return;
  }
  let name = made?.name ?? (detached ? 'HEAD' : undefined);
  if (!name && plain.length === 1 && !words.slice(0, -1).includes('--')) {
    if (/^(-|@\{-1\})$/.test(plain[0])) {
      // Back to the branch before this one: the call's own switches first, then what git remembers.
      const was = switches(dir, tree, notes);
      name = (was.length > 1 ? was.at(-2) : tree ? '' : was.length ? currentBranch(dir, notes) : ask(notes, dir, 'rev-parse', '--abbrev-ref', '@{-1}')?.out.trim()) || 'HEAD';
    } else if (plain[0] !== 'HEAD' && (sub === 'switch' || !look(resolve(named, plain[0])) || ask(notes, dir, 'rev-parse', '--verify', '--quiet', `${plain[0]}^{commit}`)?.status === 0)) name = plain[0]; // else a file, or no switch
  }
  if (name) notes.on.push({ tree: tree ?? topOf(dir, notes), name });
}

/** What is at a path, or undefined. A throw here (ENOTDIR: a file has no `.git` in it; a word it can't read) would let the whole call through. */
function look(p: string) {
  try {
    return lstatSync(p, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

/** Notes a link to a worktree, or a copy of one (its .git file still names the shared repo), that an `ln` or `cp` makes, and what an `rm` takes away. */
export function noteLink(name: string, args: Word[], path: (w: Word) => string[], notes: RepoNotes): void {
  const words = args.filter((w) => !w.text.startsWith('-'));
  if (name === 'rm') {
    for (const p of words.flatMap(path)) {
      const to = basename(p) === '.git' ? dirname(p) : p;
      notes.from.push({ to, src: dirname(to), kind: 'gone' });
    }
    return;
  }
  const tos = words.length > 1 ? path(words.pop()!) : [];
  for (const w of words)
    for (const src of path(w)) {
      const git = look(join(src, '.git'));
      if (!git || (name === 'cp' && !git.isFile())) continue;
      // `cp -r <src>/. <to>` puts what is in it straight into `to`.
      const inside = name === 'cp' && /(^|\/)\.\/?$/.test(w.text);
      for (const to of tos) {
        const old = look(to);
        // Into a folder that is there; over a link to one, `ln -n` decides, and the call may make or remove one: both, the deeper one read first.
        if (inside || !old?.isDirectory() || notes.from.some((l) => l.kind === 'gone' && under(to, l.to))) notes.from.push({ to, src });
        if (!inside) notes.from.push({ to: join(to, basename(src)), src });
      }
    }
}

/** Why a file git keeps the shared repo's main branch or remotes in is not written by hand, or null. */
export function sharedRepoFile(p: string, cfg: TripwireConfig): string | null {
  const projects = join(cfg.data, 'projects');
  if (!under(p, projects) || !/^\d+\/repo\/\.git\/(config|packed-refs|refs\/heads\/(main|master))$/.test(p.slice(projects.length + 1))) return null;
  return `${p} is the shared repo's own: its main branch and its link to GitHub, for every worktree of the scheme. ${MAIN_WHY}`;
}
