// A folder a verifier drives a checkout of Citadel from (#1740): boot.mjs, its state kit and stubs for the box's
// services. The escape-set harness (run.ts) sets one up per case; the opt-in verifier's Grunt sets one up on a
// clone of a minion's worktree (never a link to it: what the Grunt does there must not reach the shared repo, #3115):
//   node tools/review-escapes/verifier-copy.ts <scratch folder>
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const HERE = import.meta.dirname;
// What the box's services would do, refused: a verifier and the old server it boots reach none of them.
export const SHIMMED = ['systemctl', 'loginctl', 'journalctl', 'systemd-run', 'gh', 'podman', 'docker', 'tailscale', 'crontab', 'sudo'];

/** Put the boot helper, the stand-in claude, the clock and the stubs in `dir`; `dir`/repo, the caller's own clone, is what it boots. */
export function setUpCopy(dir: string): void {
  mkdirSync(join(dir, 'shims'), { recursive: true });
  for (const [from, to] of [
    ['verifier-boot.mjs', 'boot.mjs'],
    ['fake-claude.mjs', 'fake-claude.mjs'],
    ['verifier-clock.mjs', 'clock.mjs'],
  ])
    copyFileSync(join(HERE, from), join(dir, to));
  chmodSync(join(dir, 'fake-claude.mjs'), 0o755);
  for (const s of SHIMMED) writeFileSync(join(dir, 'shims', s), `#!/bin/sh\necho "${s}: stubbed in this verifier case (#1740)" >&2\nexit 1\n`, { mode: 0o755 });
}

// Left in a clone's .git, so only a `repo` this made is ever removed.
const MARK = '.git/verifier-copy';

/**
 * `to` as a fresh clone of the checkout at `from`, sharing nothing with it: its HEAD and `main`, no `origin`. Returns
 * the uncommitted paths the clone leaves out.
 */
function cloneInto(from: string, to: string): string[] {
  // No GIT_DIR and the like: they would point the commands below back at the source.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
  const old = lstatSync(to, { throwIfNoEntry: false });
  // A link (what this made before #3115) goes; what it points at stays.
  if (old?.isSymbolicLink()) unlinkSync(to);
  else if (old) {
    if (!existsSync(join(to, MARK))) throw new Error(`${to} is not a clone this made: name another scratch folder`);
    rmSync(to, { recursive: true, force: true });
  }
  const head = git(from, 'rev-parse', 'HEAD');
  // --no-local copies the objects: no hard links and no alternates.
  git(from, 'clone', '-q', '--no-local', '--no-checkout', '-o', 'origin', from, to);
  writeFileSync(join(to, MARK), '');
  const branch = git(from, 'rev-parse', '--abbrev-ref', 'HEAD');
  git(to, 'checkout', '-q', ...(branch === 'HEAD' ? ['--detach'] : ['-B', branch]), head);
  const main = git(from, 'for-each-ref', '--format=%(objectname)', 'refs/heads/main');
  if (main && branch !== 'main') git(to, 'branch', '-q', '--no-track', '-f', 'main', main);
  git(to, 'remote', 'remove', 'origin');
  return git(from, 'status', '--porcelain').split('\n').filter(Boolean);
}

if (import.meta.main) {
  const repo = realpathSync(join(HERE, '../..'));
  const dir = process.argv[2] ? resolve(process.argv[2]) : '';
  if (!dir || dir === repo || dir.startsWith(repo + '/')) {
    console.error('usage: node tools/review-escapes/verifier-copy.ts <scratch folder outside the repo>');
    process.exit(1);
  }
  setUpCopy(dir);
  // Cloned each time: one left by another minion's worktree would boot that one instead.
  const clone = join(dir, 'repo');
  let left: string[];
  try {
    left = cloneInto(repo, clone);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  if (left.length) console.log(`Not in the copy, being uncommitted in ${repo} (commit, then run this again):\n${left.slice(0, 20).join('\n')}${left.length > 20 ? `\n… and ${left.length - 20} more` : ''}`);
  console.log(`Ready: ${dir} boots ${clone}, its own clone of ${repo}.
- The clone has only what was committed there when this ran. Commit first, and run this again after a new commit.
- node ${dir}/boot.mjs start [--fresh] --turns [--clock <iso>]: a real server on empty data (${dir}/data), signed in as the admin. Then: set -a; . ${dir}/dev.env; set +a; curl -s -H "Cookie: \$DEV_COOKIE" "\${DEV_URL}api/..."
- Load dev.env in every shell that starts a tool by hand (src/machine-mcp.ts): without it they call the live Citadel.
- Turns run a stand-in claude, scripted one line a turn in ${dir}/fake/turns.jsonl, all keys optional: {"ticket": 2, "outcome": "success|usage_limit|not_logged_in|error|crash", "text": "...", "delayMs": 15000, "tools": [{"name": "ask_question", "arguments": {}}]}. fake/calls.jsonl shows what each turn was sent.
- Make minions: POST api/projects {"name":"A","source":"none"}, POST api/projects/<id>/tickets {"title":"t","message":"hi"}, POST api/tickets/<id>/messages {"text":"..."}.
- node ${dir}/boot.mjs restart (turns keep running), person <login> (DEV_COOKIE_<LOGIN>), stop. Only Date moves with --clock: not SQL's datetime('now').
- Rows straight into ${dir}/data/coordinator.db with sqlite3, then restart. Pages: node ${clone}/tools/ui-shot.ts '#/<route>' with dev.env loaded.`);
}
