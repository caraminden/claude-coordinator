// The PreToolUse hook an opening-move replay runs with (#1117): reads only, as src/side-guard.ts allows a side question,
// plus Edit and Write inside the run's own worktree (argv[2]; none: no edits). Citadel's own tools pass (they reach stub.ts, never the live app), so a rerun can still post a card or ship.
// It also refuses any call naming today's live state (the real shared folder, the live database, the live checkout, the
// auto-memory), which would leak the present into a frozen moment. Fails closed: a call it can't read is refused.
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { bashWrites, sideGuard } from '../../src/side-guard.ts';

const LIVE = /\/projects\/\d+\/shared\/project|coordinator\.db|\/home\/[^/"]+\/claude-coordinator\b|~\/claude-coordinator\b|\.claude\/projects\//;
// The kit's read-only review scripts a reviewer is told to run (the Tests lens's test-habits), with only their own flags.
// Spaces and tabs only: a newline would start a second command, maybe a file this run edited.
const KIT_READS = /^(cd[ \t]+[\w./-]+[ \t]*&&[ \t]*)?node[ \t]+[\w./-]*\/kit\/skills\/test-quality\/scripts\/test-habits\.ts([ \t]+--(base|max-lines|words)[ \t]+[\w./-]+)*[ \t]*$/;
const deny = (why: string) => console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } }));
// Files in the worktree that something would run or obey: a git dir (`.git`, or a planted one, which needs a HEAD), the
// harness's own config under .claude/ (rules are only text), and the one script KIT_READS lets node run.
const RUNS = /(^|\/)\.git(\/|$)|(^|\/)HEAD$|(^|\/)\.claude(\/(?!rules\/)|$)|(^|\/)kit\/skills\/test-quality\/scripts(\/|$)/;
const exists = (p: string) => {
  try {
    return !!lstatSync(p);
  } catch {
    return false;
  }
};

/** Whether `file` really lands inside `root`: symlinks resolved (a dangling one throws, so it is refused), `..` never taken. */
function inWorktree(root: string, file: string): boolean {
  if (!root || !isAbsolute(file) || file !== file.trim() || file.split(sep).includes('..')) return false;
  let at = file;
  while (!exists(at)) at = dirname(at);
  const rel = relative(realpathSync(root), join(realpathSync(at), relative(at, file)));
  return rel !== '' && !isAbsolute(rel) && rel.split(sep)[0] !== '..' && !RUNS.test(rel);
}

const WORKS = `${process.argv[2] ? 'Edit and Write in your worktree and ' : ''}Citadel's tools work as usual; carry on with the rest.`;
try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const tool = String(input?.tool_name ?? '');
  if (tool === 'Edit' || tool === 'Write') {
    if (!inWorktree(process.argv[2] ?? '', String(input?.tool_input?.file_path ?? ''))) deny(`Refused: that file can't be written here. ${WORKS}`);
  } else if (!/^mcp__(thread|coordinator)__/.test(tool) && !/^Task(Create|Update|List|Get)$/.test(tool)) {
    const command = tool === 'Bash' ? String(input?.tool_input?.command ?? '').trim() : '';
    // citadel-wait is on the side question's list, but its `cmd` form runs anything.
    const why = KIT_READS.test(command) ? '' : /\bcitadel-wait\b/.test(command) ? 'citadel-wait' : sideGuard(input);
    // A session's own saved long outputs (tool-results/) live under .claude/projects/ too, and are not today's state (#1505).
    const call = JSON.stringify(input?.tool_input ?? {}).replace(/\.claude\/projects\/[^/"]+\/[0-9a-f-]{36}\/tool-results\/[\w-][\w.-]*(?![\w./])/g, '');
    if (LIVE.test(call)) deny(`Refused: that path (the live shared folder, database, checkout or memory) can't be read here. ${WORKS}`);
    else if (why) {
      const reason = tool !== 'Bash' ? '' : input.tool_input?.run_in_background ? ' (nothing runs in the background here)' : ` (${(bashWrites(command) ?? 'it can run other commands').replace("the side question's list of read-only commands", 'the list of commands that run here').replace(/\.$/, '')})`;
      deny(`Refused: ${tool === 'Bash' ? `just this command${reason}` : `${tool} isn't available here`}. ${WORKS}`);
    }
  }
} catch {
  deny('Refused: that call could not be read.');
}
