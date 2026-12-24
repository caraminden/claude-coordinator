// Where a skill-loop run happens: a clone of the case with nothing later in reach, and a sandbox (bubblewrap) that holds
// that clone, the kit under test and Claude's own config, and nothing else of the box. Inside, the paths are the same for
// every version (WORK/repo, /kit), so a run can't tell which one it is.
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Case } from './run.ts';

export const REPO = resolve(import.meta.dirname, '../..');
/** A run's folder inside the sandbox. Three deep: verifier-guard.ts takes the folder two up for the other runs' home, and at `/` it refused any command with a lone `/` or a `//` in it. */
const WORK = '/case/run/work';
const raw = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=replay', '-c', 'user.email=replay@localhost', '-c', 'core.hooksPath=/dev/null', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 << 20 });
export const git = (dir: string, ...a: string[]) => raw(dir, ...a).trim();

/** A run's whole change, committed or not, against the code it was given; untrimmed, so `git apply` takes it back. */
export function changeOf(repo: string, base: string): string {
  git(repo, 'add', '-A');
  return raw(repo, 'diff', '--cached', '--binary', base, '--', '.', ':!node_modules');
}

/** The commit a run starts from. */
export const startOf = (c: Case) => (c.fix === undefined ? (c.head ?? c.base) : c.base);

/** The case's clone: `main` and `fix` at `at` (an ask with a `head` has `main` at its base), no other ref, remote, reflog or object, so the real fix isn't in it. Kept in `<out>/ws`. */
export function clone(c: Case, out: string, at = startOf(c)): string {
  const sha = git(REPO, 'rev-parse', `${at}^{commit}`);
  const main = c.fix === undefined ? git(REPO, 'rev-parse', `${c.base}^{commit}`) : sha;
  const dir = join(out, 'ws', `${c.id}-${sha.slice(0, 9)}${main === sha ? '' : `-${main.slice(0, 9)}`}`);
  if (existsSync(join(dir, '.git', 'loop-ready'))) return dir;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dirname(dir), { recursive: true });
  execFileSync('git', ['clone', '-q', '--shared', '--no-checkout', REPO, dir], { stdio: 'ignore' });
  git(dir, 'checkout', '-q', '--detach', sha);
  git(dir, 'remote', 'remove', 'origin');
  for (const r of git(dir, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean)) git(dir, 'update-ref', '-d', r);
  git(dir, 'branch', '-q', 'main', main);
  git(dir, 'checkout', '-q', '-b', 'fix');
  git(dir, 'config', 'user.name', 'Minion');
  git(dir, 'config', 'user.email', 'minion@localhost');
  git(dir, 'reflog', 'expire', '--expire=now', '--all');
  git(dir, 'repack', '-a', '-d', '-q');
  rmSync(join(dir, '.git', 'objects', 'info', 'alternates'), { force: true });
  writeFileSync(join(dir, '.git', 'loop-ready'), '');
  return dir;
}

/** A copy of a clone for one run or one scoring. */
export function copyTree(from: string, to: string) {
  rmSync(to, { recursive: true, force: true });
  mkdirSync(dirname(to), { recursive: true });
  execFileSync('cp', ['-a', '--reflink=auto', from, to]);
}

const claudeBin = () => {
  for (const d of (process.env.PATH ?? '').split(':')) {
    const p = join(d, 'claude');
    // Citadel's pacing wrapper calls the real one by PATH, which the sandbox doesn't have.
    if (existsSync(p) && !realpathSync(p).endsWith('/claude-pace')) return realpathSync(p);
  }
  throw new Error('no claude on PATH');
};

/** GitHub by name leads nowhere inside: the repo is public, and the fix is on it. */
const HOSTS = `127.0.0.1 localhost\n::1 localhost\n${['github.com', 'www.github.com', 'api.github.com', 'raw.githubusercontent.com', 'codeload.github.com'].map((h) => `0.0.0.0 ${h}\n:: ${h}\n`).join('')}`;

/** bwrap's arguments: `box` (a folder with repo/ and tmp/) is WORK, `kit` is /kit, `given` is WORK/given; with `net`, the network and Claude's config too. */
export function sandbox(box: string, o: { kit?: string; given?: string; net?: boolean } = {}): string[] {
  const home = process.env.HOME ?? '/home/user';
  for (const d of ['tmp', 'etc']) mkdirSync(join(box, d), { recursive: true });
  writeFileSync(join(box, 'etc', 'hosts'), HOSTS);
  const args = ['--unshare-pid', '--unshare-ipc', '--unshare-uts', '--die-with-parent', '--new-session', '--ro-bind', '/usr', '/usr', '--ro-bind', '/etc', '/etc', '--ro-bind', join(box, 'etc', 'hosts'), '/etc/hosts'];
  for (const l of ['bin', 'sbin', 'lib', 'lib64']) args.push('--symlink', `usr/${l}`, `/${l}`);
  args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/run', '--tmpfs', home, '--dir', WORK, '--bind', join(box, 'repo'), `${WORK}/repo`, '--bind', join(box, 'tmp'), `${WORK}/tmp`);
  const mods = join(REPO, 'node_modules');
  if (existsSync(mods)) args.push('--ro-bind', realpathSync(mods), `${WORK}/repo/node_modules`);
  // node, when it isn't the system's (CI, mise).
  const node = realpathSync(process.execPath);
  if (!node.startsWith('/usr/')) args.push('--ro-bind', dirname(dirname(node)), dirname(dirname(node)));
  if (o.kit) args.push('--ro-bind', realpathSync(o.kit), '/kit');
  if (o.given) args.push('--ro-bind', realpathSync(o.given), `${WORK}/given`);
  if (o.net) {
    const dns = existsSync('/etc/resolv.conf') ? realpathSync('/etc/resolv.conf') : '';
    if (dns.startsWith('/run/')) args.push('--ro-bind', dns, dns);
    const bin = claudeBin();
    args.push('--ro-bind', bin, bin);
    copyFileSync(join(REPO, 'tools/review-escapes/verifier-guard.ts'), join(box, 'etc', 'guard.ts'));
    args.push('--ro-bind', join(box, 'etc', 'guard.ts'), '/guard/guard.ts');
    // The real config folder, as Claude Code refreshes its login there; the other sessions' transcripts, the notes and
    // the person's own CLAUDE.md stay out.
    const cfg = realpathSync(process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'));
    args.push('--bind', cfg, cfg);
    for (const d of ['projects', 'file-history', 'backups', 'shell-snapshots', 'session-env']) if (existsSync(join(cfg, d))) args.push('--tmpfs', realpathSync(join(cfg, d)));
    // A linked one leads out of the sandbox, so it is gone already.
    const mine = join(cfg, 'CLAUDE.md');
    if (existsSync(mine) && !lstatSync(mine).isSymbolicLink()) args.push('--ro-bind', '/dev/null', mine);
    args.push('--setenv', 'CLAUDE_CONFIG_DIR', cfg);
  } else args.push('--unshare-net');
  return [...args, '--setenv', 'HOME', home, '--setenv', 'TMPDIR', `${WORK}/tmp`, '--setenv', 'CLAUDE_CODE_TMPDIR', `${WORK}/tmp`, '--setenv', 'PATH', `${dirname(node)}:/usr/local/bin:/usr/bin`, '--chdir', `${WORK}/repo`];
}

const KEEP = /^(USER|LOGNAME|LANG|LC_\w+|TERM|SHELL|TZ|ANTHROPIC_\w+)$/;
export const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => KEEP.test(k) || k === 'PATH' || k === 'HOME'));

/** Off in a run unless its set allows one: a Grunt's work is hard to compare, and the web may hold the answer. */
const OFF = ['Agent', 'Task', 'WebFetch', 'WebSearch'];

/** The claude command inside the sandbox: the kit as a plugin, edits allowed, a guard on every call but the allowed tools'. */
export function claudeCommand(o: { model: string; effort: string; budget: number; allow?: string[] }): string[] {
  const allow = OFF.filter((t) => o.allow?.includes(t) || (t === 'Task' && o.allow?.includes('Agent')));
  const guard = { hooks: { PreToolUse: [{ matcher: allow.length ? `^(?!(${allow.join('|')})$)` : '.*', hooks: [{ type: 'command', command: `'${realpathSync(process.execPath)}' /guard/guard.ts ${WORK} /kit`, timeout: 10 }] }] } };
  return [
    claudeBin(),
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-mode',
    'bypassPermissions',
    '--plugin-dir',
    '/kit',
    '--model',
    o.model,
    '--effort',
    o.effort,
    '--disallowedTools',
    OFF.filter((t) => !allow.includes(t)).join(','),
    '--settings',
    JSON.stringify(guard),
    '--setting-sources',
    'project',
    '--strict-mcp-config',
    '--max-turns',
    '150',
    '--max-budget-usd',
    String(o.budget),
    '--no-session-persistence',
  ];
}

export type Tests = { ok: string[]; bad: string[] };
/** Runs test files in `<box>/repo` with no network; each test's own name, passed or failed. A name in both counts as failed. */
export async function runTests(box: string, files: string[], only = ''): Promise<Tests> {
  if (!files.length) return { ok: [], bad: [] };
  // Awaited, so the other runs go on meanwhile. Red tests are an error here and their output is still wanted.
  const text = await new Promise<string>((done) => {
    execFile('timeout', ['-k', '10', '300', 'bwrap', ...sandbox(box), realpathSync(process.execPath), '--test', '--test-reporter=tap', '--test-timeout=60000', ...(only ? [`--test-name-pattern=/${only}/`] : []), ...files], { env: cleanEnv(), maxBuffer: 256 << 20 }, (_, stdout) => done(stdout));
  });
  const ok = new Set<string>(),
    bad = new Set<string>();
  for (const m of text.matchAll(/^\s*(not )?ok \d+ - (.+?)( # (?:SKIP|TODO).*)?$/gm)) {
    if (m[3]) continue;
    // TAP escapes # and \ in a name.
    const name = m[2].replace(/\\([#\\])/g, '$1');
    (m[1] ? bad : ok).add(name);
  }
  return { ok: [...ok].filter((n) => !bad.has(n)), bad: [...bad] };
}

/** Puts `files` as they are at `at` (in this repo) into `<box>/repo`; one that isn't there is removed. */
export function putFiles(box: string, files: string[], at: string) {
  for (const f of files) {
    const to = join(box, 'repo', f);
    const r = spawnSync('git', ['-C', REPO, 'show', `${at}:${f}`], { maxBuffer: 64 << 20 });
    if (r.status === 0) {
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, r.stdout);
    } else rmSync(to, { force: true });
  }
}

export const readJson = <T>(file: string): T | null => (existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as T) : null);
