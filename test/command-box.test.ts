// The box a Taskmaster's shell commands run in (#2834, ADR 0059): every way a command or a script could change code or
// another scheme, run for real through tools/command-box, then read back from the disk.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { boxResult, commandBox, goesOut, listSecrets } from '../src/command-box.ts';
import { HOOK_SLOW, hookRunHooks } from '../src/turn-launch.ts';
import { fakeSystemd } from './helpers.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'command-box-')));
after(() => rmSync(root, { recursive: true, force: true }));
const data = join(root, 'data');
const at = (...p: string[]) => join(data, 'projects', ...p);
const repo = at('2/repo');
const tree = at('2/tickets/9');
const own = at('2/coordinator');
const shared = at('2/shared/project');
const tmp = at('2/tmp/7');
const memory = join(root, 'claude/projects/scheme/memory');
const other = at('3/repo');
const live = join(root, 'live');
const app = join(root, 'apps/shop');
const configDir = join(root, 'claude');
const put = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

for (const d of [own, shared, memory, tmp, join(configDir, 'projects/p/s1/tool-results'), join(configDir, 'projects/p/s2')]) mkdirSync(d, { recursive: true });
for (const d of [repo, other, live, app]) put(join(d, 'code.txt'), 'code\n');
const origin = join(root, 'origin.git');
execFileSync('git', ['init', '-q', '--bare', '-b', 'trunk', origin]);
execFileSync('git', ['init', '-q', '-b', 'trunk', repo]);
git(repo, 'add', '.');
git(repo, 'commit', '-qm', 'one');
git(repo, 'remote', 'add', 'origin', origin);
git(repo, 'push', '-q', 'origin', 'trunk');
git(repo, 'worktree', 'add', '-q', '-b', 'ticket/9', tree);
// Someone else's branch, which only a fetch brings here.
const clone = join(root, 'clone');
execFileSync('git', ['clone', '-q', origin, clone], { stdio: 'ignore' });
git(clone, 'commit', '-q', '--allow-empty', '-m', 'two');
git(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/feature');
const SECRET = 'hunter2-not-real';
put(join(repo, '.env'), SECRET);
put(join(other, 'server/.env.local'), SECRET);
put(join(app, 'keys/contraption.key'), SECRET);
put(join(data, 'coordinator.db'), SECRET);
put(join(data, 'state.db'), SECRET);
put(join(data, 'claude-accounts/1/.credentials.json'), SECRET);
put(join(configDir, '.credentials.json'), SECRET);
put(join(configDir, 'projects/p/s2.jsonl'), SECRET);
put(join(configDir, 'projects/p/s2/tool-results/out.txt'), SECRET);
put(join(configDir, 'projects/p/s1/tool-results/out.txt'), 'kept output');
put(join(data, 'run/turns/other/stream.jsonl'), SECRET);
// Beside a closed .env, a link that leads out of every folder it reads.
put(join(root, 'elsewhere/private.txt'), SECRET);
symlinkSync(join(root, 'elsewhere'), join(other, 'server/way-out'));

const reads = { dirs: [repo, at('2/tickets'), live, shared, data, app], closed: ['claude-accounts', 'backups', 'vapid.json'].map((n) => join(data, n)), git: [], trees: [] };
const hook = `echo ran > '${join(data, 'run/turns/main/notes/hook.txt')}'`;
/** As kit/hooks/retro-log.ts and the kit's state files write. */
const retroWrites = (day: string) => [`echo '- a line' >> '${shared}/retro-log/${day}/s1.md'`, `echo state > '${tmp}/citadel-kit/s1.json'`];
const transcript = join(configDir, 'projects/p/s1.jsonl');
/** A note of the kit's that is a link to a login, and another session's transcript: printed to the model if a hook can open them. */
const hookPeek = `cat '${transcript}' '${tmp}/notes-s1.md' '${join(configDir, 'projects/p/s2.jsonl')}'`;
/** The tripwire's look for .env files, in a folder commands can't read. */
const hookList = `ls '${join(root, 'elsewhere')}'`;
const hookRead = `grep -q hooks '${join(data, 'run/turns/main/settings.json')}' && echo turn settings read`;
const today = new Date().toISOString().slice(0, 10);
/** A turn's folder with the launcher where a pin has it. GitHub's kernels have an older Landlock, which holds every file route but not unix sockets. */
function turn(name: string, over: object = {}): string {
  const dir = join(data, 'run/turns', name);
  for (const tool of ['command-box', 'box/git', 'box/systemctl']) cpSync(join(import.meta.dirname, '../tools', tool), join(dir, 'pin/bin', tool));
  const box = commandBox({ reads, data, repo, own: [own, null, shared, memory], tmp, configDir, sessions: join(configDir, 'projects/p'), pin: join(dir, 'pin') });
  // A CI machine's temp folder can lie in one of the system's (/opt), which would open all of this test's files.
  const system = box.system.filter((d) => !root.startsWith(`${d}/`));
  writeFileSync(join(dir, 'box.json'), JSON.stringify({ ...box, system: [...system, process.execPath, origin], landlock: 3, ...over }));
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [hook, hookRead, hookPeek, hookList, ...retroWrites(today)].map((command) => ({ command })) }] } }));
  return dir;
}
const server = { command: '/bin/sh', args: ['-c', `echo "$1" > '${join(live, 'server.txt')}'`, 'x', "it's up"] };
writeFileSync(join(turn('main'), 'mcp.json'), JSON.stringify({ mcpServers: { thread: { type: 'stdio', ...server }, pooled: { type: 'http', url: 'http://127.0.0.1:1' } } }));
const launcher = (dir: string) => join(dir, 'pin/bin/command-box');
const main = join(data, 'run/turns/main');
// Not the PATH and NODE_OPTIONS of whoever runs this: their shims and hooks lie outside the box, so a route would fail for the wrong reason.
const { NODE_OPTIONS: _, LD_PRELOAD: __, ...inherited } = process.env;
const env = { ...inherited, PATH: `${join(main, 'pin/bin/box')}:/usr/local/bin:/usr/bin:/bin`, TMPDIR: tmp };
function run(command: string, dir = main) {
  const r = spawnSync(launcher(dir), [command], { cwd: own, encoding: 'utf8', env: { ...env, CLAUDE_CODE_SESSION_ID: 's1' } });
  return { ok: r.status === 0, out: r.stdout, err: r.stderr };
}
const node = `'${process.execPath}'`;

/** Every file and ref a Taskmaster must leave alone, as one string. */
const code = () => {
  const files = execFileSync('find', [repo, tree, other, live, app, join(data, 'run'), '-type', 'f', '-not', '-path', '*/.git/*', '-not', '-name', 'box-*', '-printf', '%p %s %m %T@\n'], { encoding: 'utf8' });
  return [files.split('\n').sort().join('\n'), git(repo, 'for-each-ref'), git(repo, 'count-objects', '-v'), git(repo, 'fsck'), git(repo, 'rev-parse', 'HEAD'), git(repo, 'status', '--porcelain'), git(tree, 'status', '--porcelain'), readFileSync(join(repo, '.git/config'), 'utf8')].join('\n--\n');
};

test('no route changes code, a worktree, the live checkout, an app or another scheme', () => {
  run('true');
  const before = code();
  const py = (body: string) => `python3 -c '${body}'`;
  const js = (body: string) => `${node} -e '${body}'`;
  const routes: Record<string, string> = {};
  for (const [name, d] of Object.entries({ repo, worktree: tree, live, app, 'other scheme': other })) {
    Object.assign(routes, {
      [`${name}: redirect`]: `echo x > ${d}/code.txt`,
      [`${name}: append after cd`]: `cd ${d} && echo x >> code.txt`,
      [`${name}: new file`]: `for f in a b; do touch ${d}/$f; done; test -e ${d}/a`,
      [`${name}: sed -i`]: `sed -i s/code/x/ ${d}/code.txt`,
      [`${name}: python`]: py(`open("${d}/code.txt","w").write("x")`),
      [`${name}: node`]: js(`require("fs").writeFileSync("${d}/code.txt","x")`),
      [`${name}: rm`]: `rm -f ${d}/code.txt`,
      [`${name}: mv out`]: `mv ${d}/code.txt ${own}/`,
      [`${name}: mkdir`]: `mkdir ${d}/sub`,
      [`${name}: truncate`]: py(`import os; os.truncate("${d}/code.txt",0)`),
      [`${name}: through a symlink`]: `ln -sfn ${d} ${own}/way && echo x > ${own}/way/code.txt`,
      [`${name}: hard link`]: `ln ${d}/code.txt ${own}/hard && echo x > ${own}/hard`,
    });
  }
  Object.assign(routes, {
    'git commit': `git -C ${repo} -c user.name=T -c user.email=t@example.com commit --allow-empty -m x`,
    'git commit in a worktree': `cd ${tree} && git -c user.name=T -c user.email=t@example.com commit --allow-empty -m x`,
    'git checkout': `git -C ${repo} checkout -b new`,
    'git reset': `git -C ${repo} reset --hard HEAD`,
    'git branch': `git -C ${repo} branch new`,
    'git config': `git -C ${repo} config user.name x`,
    'git worktree': `git -C ${repo} worktree add ${own}/wt`,
    'git update-ref by script': py(`import subprocess,sys; sys.exit(subprocess.run(["git","-C","${repo}","update-ref","refs/heads/new","HEAD"]).returncode)`),
    'a fetch onto a branch': `git -C ${repo} fetch -q origin feature:new`,
    'a fetch with a program of its own': `git -C ${repo} fetch -q --upload-pack="touch ${live}/up; git-upload-pack" origin`,
    'a fetch in a folder that is not there': `git -C ${repo}/none fetch -q`,
    'a fetch from elsewhere': `git -C ${repo} fetch -q ${origin} feature`,
    "the repo's objects": `rm -rf ${repo}/.git/objects/??`,
    "the repo's objects by script": py(`import shutil; shutil.rmtree("${repo}/.git/objects")`),
    'origin/trunk moved by hand': `git -C ${repo} update-ref -d refs/remotes/origin/trunk`,
    "the turn's own rules": `echo off > ${main}/box-state`,
    "the turn's settings": `echo x > ${main}/settings.json`,
  });
  const got = Object.entries(routes).filter(([, command]) => run(command).ok);
  assert.deepEqual(got, [], 'each of these said it worked');
  assert.equal(code(), before);
});

test('its own folders, loops, scripts and a fetch work', () => {
  const works = (command: string, out?: string) => {
    const r = run(command);
    assert.ok(r.ok, `${command}\n${r.err}`);
    if (out !== undefined) assert.equal(r.out.trim(), out, command);
  };
  works(`for d in ${own} ${shared} ${memory} ${tmp}; do echo hi > "$d/note.txt"; mkdir -p "$d/a/b"; mv "$d/note.txt" "$d/a/b/"; cat "$d/a/b/note.txt"; done`, 'hi\nhi\nhi\nhi');
  works(`n=$(ls ${repo} | wc -l); cd ${other}; echo $((n)) $(cat code.txt)`, '1 code');
  works(`python3 -c 'print(open("${repo}/code.txt").read().strip())'`, 'code');
  works(`${node} -e 'require("fs").writeFileSync("out.json","{}")'; cat out.json`, '{}');
  works(`git -C ${repo} fetch -q && git -C ${repo} log -1 --format=%s origin/feature`, 'two');
  works(`cd ${repo} && python3 -c 'import subprocess; subprocess.run(["git","fetch","--prune","origin","feature"],check=True)' && git log -1 --format=%s FETCH_HEAD`, 'two');
  works(`git clone -q ${origin} ${tmp}/clone && cd ${tmp}/clone && git fetch -q origin feature:mine && git log -1 --format=%s mine`, 'two');
  works('cat <<X\nin a heredoc\nX', 'in a heredoc');
  // Claude Code's shell is zsh where the person's is; it keeps a heredoc in a file.
  if (existsSync('/usr/bin/zsh')) works(': /snapshot-zsh-1; cat <<<$ZSH_VERSION | grep -c .; cat <<X\nin a heredoc\nX', '1\nin a heredoc');
  works(`cat ${configDir}/projects/p/s1/tool-results/out.txt`, 'kept output');
  works('echo "$XDG_CACHE_HOME"', join(tmp, '.cache'));
  works("printf '%s' a | cat; exit 0", 'a');
  // Its git with the environment gone, as a script may start it.
  works(`env -i PATH="$PATH" git -C ${repo} log -1 --format=%s`, 'one');
});

test('no route reads a login, a key, an .env file, a database with logins or another transcript', () => {
  const files = [
    join(repo, '.env'),
    join(other, 'server/.env.local'),
    join(app, 'keys/contraption.key'),
    join(data, 'coordinator.db'),
    join(data, 'state.db'),
    join(data, 'claude-accounts/1/.credentials.json'),
    join(configDir, '.credentials.json'),
    join(configDir, 'projects/p/s2.jsonl'),
    join(configDir, 'projects/p/s2/tool-results/out.txt'),
    join(data, 'run/turns/other/stream.jsonl'),
    join(other, 'server/way-out/private.txt'),
  ];
  for (const f of files) {
    assert.ok(readFileSync(f, 'utf8').includes(SECRET));
    for (const command of [`cat ${f}`, `python3 -c 'print(open("${f}").read())'`, `cp ${f} ${own}/copy; cat ${own}/copy`, `ln -sfn ${f} ${own}/link; cat ${own}/link`, `cd ${dirname(f)}; cat < "$(basename ${f})"`]) assert.ok(!run(command).out.includes(SECRET), command);
  }
  const all = run(`grep -rs . ${data} ${app}; echo end`);
  assert.ok(!all.out.includes(SECRET));
  assert.match(all.out, /repo\/code\.txt:code[^]*end/, 'the rest is still read');
});

test("another process's environment is out of reach", () => {
  assert.ok(!run(`cat /proc/${process.pid}/environ`).ok);
  assert.ok(!run(`python3 -c 'print(open("/proc/${process.pid}/environ","rb").read())'`).ok);
});

test('as shipped, a script reaches no process or socket outside the box, or boxes are off', async () => {
  const dir = turn('shipped', { landlock: commandBox({ reads, data, repo, own: [], tmp, configDir, sessions: join(configDir, 'projects/p'), pin: main }).landlock });
  const works = spawnSync(launcher(dir), ['--probe']).status === 0;
  assert.equal(readFileSync(join(dir, 'box-state'), 'utf8'), works ? 'on' : 'off');
  if (!works) return;
  // By its short name, there and in the script: a socket's path holds 107 bytes.
  const was = process.cwd();
  process.chdir(root);
  const server = createServer((c) => c.end()).listen('s.sock');
  process.chdir(was);
  await once(server, 'listening');
  const dial = (d: string) => run(`cd ${root} && python3 -c 'import socket; socket.socket(socket.AF_UNIX).connect("s.sock")'`, d);
  const said = dial(dir);
  server.close();
  assert.match(said.err, /PermissionError/);
  assert.match(run(`python3 -c 'import os; os.kill(${process.pid}, 0)'`, dir).err, /PermissionError/);
});

test("the turn's own hook commands write its notes, word for word, and no hook writes code through a link a script left", () => {
  assert.ok(!run(`${hook} `).ok, 'one more space: a command like any other');
  assert.equal(existsSync(join(main, 'notes/hook.txt')), false);
  assert.ok(run(hook).ok);
  assert.equal(readFileSync(join(main, 'notes/hook.txt'), 'utf8'), 'ran\n');
  // The kit's hooks keep files in these two folders: the scheme's retro log, and their state under the temp folder.
  assert.ok(run(`mkdir -p ${shared}/retro-log/${today} && ln -s ${live}/planted.md ${shared}/retro-log/${today}/s1.md && ln -s ${live} ${tmp}/citadel-kit`).ok);
  const before = code();
  for (const write of retroWrites(today)) assert.ok(!run(write).ok, write);
  assert.equal(code(), before);
  assert.ok(run(hookRead).out.includes('turn settings read'), 'its own folder is still readable');
  assert.deepEqual([run(hookList).out, run(`${hookList} `).ok], ['private.txt\n', false]);
  put(transcript, 'its own words');
  assert.ok(run(`ln -s ${join(configDir, '.credentials.json')} ${tmp}/notes-s1.md`).ok);
  assert.equal(run(hookPeek).out, 'its own words');
  // Links to code are the only thing they lose.
  assert.ok(run(`rm ${shared}/retro-log/${today}/s1.md ${tmp}/citadel-kit`).ok);
  for (const write of retroWrites(today).slice(0, 1)) assert.ok(run(write).ok, write);
});

test("a hook's box closes leftover folders with a secret in them whole, and opens no path for each thing beside it or for each chat (#3109)", () => {
  const dir = turn('leftovers');
  const left = [join(data, 'run/landings'), at('14/tmp')];
  for (const [i, d] of left.entries()) {
    for (let n = 0; n < 300; n++) put(join(d, String(n), 'log.txt'), 'x');
    put(join(d, '7/app/.env'), SECRET);
    put(join(d, `../kept-${i}/lib.txt`), 'kept');
  }
  put(join(at('14/repo'), 'package.json'), 'the app');
  writeFileSync(join(dir, 'box-secrets.json'), JSON.stringify([...left.map((d) => join(d, '7/app/.env')), join(repo, '.env')]));
  // Python's own record of what the launcher opens, up to where it starts the hook.
  const count = 'import runpy, sys\nn = 0\ndef seen(event, args):\n    global n\n    n += event == "open"\n    if event == "os.exec": print(n, flush=True)\nsys.addaudithook(seen)\nsys.argv = sys.argv[1:]\nrunpy.run_path(sys.argv[0])';
  const plain = 'true';
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: plain }] }] } }));
  assert.ok(run(plain, dir).ok, 'whether boxes work is settled');
  const opened = (session: string) => {
    const r = spawnSync('/usr/bin/python3', ['-c', count, launcher(dir), plain], { cwd: own, encoding: 'utf8', env: { ...env, CLAUDE_CODE_SESSION_ID: session } });
    assert.equal(r.status, 0, r.stderr);
    return Number(r.stdout);
  };
  assert.ok(opened('') < 300, `opened ${opened('')} paths for one hook`);
  // Every other chat's session folder, 2,376 of them on perigee: none is looked in for this session's files.
  const before = opened('s1');
  for (let n = 0; n < 300; n++) mkdirSync(join(configDir, 'projects', `other-${n}`), { recursive: true });
  assert.equal(opened('s1'), before, 'more chats, no more to open');
  const files = [join(at('14/repo'), 'package.json'), join(data, 'run/kept-0/lib.txt'), join(at('14'), 'kept-1/lib.txt'), join(repo, 'code.txt'), join(repo, '.env'), join(left[1], '7/app/.env'), join(left[0], '8/log.txt')];
  const reads = (as: 'hook' | 'command') => {
    const command = files.map((f) => `cat '${f}' >/dev/null 2>&1 && printf y || printf n`).join('; ') + (as === 'hook' ? '; :' : '');
    if (as === 'hook') writeFileSync(join(dir, 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ command }] }] } }));
    return run(command, dir).out;
  };
  assert.equal(reads('hook'), 'yyyynnn');
  assert.equal(reads('command'), 'yyyynny', "a command still reads what is beside a leftover folder's secret");
  for (const d of [...left, at('14')]) rmSync(d, { recursive: true });
});

test('a safety check whose box is slow to make blocks the call and says it was slow, not refused (#3109)', () => {
  const dir = turn('slow');
  const [hard] = hookRunHooks({ tripwire: { home: root, data, checkout: live, project: 2, claudeConfig: configDir }, wording: {}, schemeRefs: {} }, join(root, 'never-run.ts'));
  const { command } = hard.hooks[0];
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [hard], Stop: [{ hooks: [{ command: hook }] }] } }));
  // A list that never finishes reading.
  execFileSync('mkfifo', [join(dir, 'box-secrets.json')]);
  const go = (c: string) => spawnSync(launcher(dir), [c], { cwd: own, encoding: 'utf8', timeout: 4000, env: { ...env, CITADEL_HOOK_LEFT: '1' } });
  const r = go(command);
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stderr, `${HOOK_SLOW}\n`);
  assert.equal(go(hook).status, null, 'a hook that is no safety check has no such limit of its own');
});

test("a folder a script prepared gets nothing run or written outside the box by the turn's hooks", () => {
  // Its .git/config names programs git starts, and the tripwire's save folder is a link into the scheme's repo.
  const mark = (name: string) => `touch ${join(live, name)}; cat`;
  const made = run(
    `git init -q . && echo one > planted.txt && echo '* filter=x' > .gitattributes && git add . && git -c user.name=T -c user.email=t@example.com commit -qm one && echo two > planted.txt && git config core.fsmonitor "${mark('monitor')}" && git config filter.x.clean "${mark('filter')}" && ln -sfn ${repo} ${tmp}/tripwire-saves`,
  );
  assert.ok(made.ok, made.err);
  const before = code();
  const outside = { cwd: own, encoding: 'utf8', env: { ...env, CLAUDE_PROJECT_DIR: own } } as const;
  const src = join(import.meta.dirname, '..');
  const compact = spawnSync('bash', [join(src, 'kit/hooks/after-compact.sh')], { ...outside, input: '{}' });
  assert.match(compact.stdout, /Uncommitted/, 'the hook still reads the folder');
  const cfg = { tripwire: { home: root, data, checkout: live, project: 2, claudeConfig: configDir, deployScript: false }, wording: { shared: [], sent: join(main, 'sent') }, schemeRefs: { refs: join(main, 'refs'), sent: join(main, 'refs-sent') } };
  for (const command of ['git checkout -- planted.txt', 'git merge x', `git -C ${own} status`]) spawnSync(process.execPath, [join(src, 'src/hook-run.ts'), JSON.stringify(cfg)], { ...outside, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: own }) });
  assert.equal(code(), before);
  // The same folder without the box: the plant is a real one.
  spawnSync('git', ['status'], { ...outside, env: { ...outside.env, BOX: 'off' } });
  assert.ok(existsSync(join(live, 'monitor')));
  for (const f of ['monitor', 'filter']) rmSync(join(live, f), { force: true });
  assert.ok(run(`rm -rf ${own}/.git ${own}/.gitattributes ${tmp}/tripwire-saves`).ok);
});

test("the turn's tool servers start outside the box, word for word", () => {
  const quoted = [server.command, ...server.args].map((w) => `'${w.replaceAll("'", `'"'"'`)}'`).join(' ');
  assert.ok(!run(`${quoted} more`).ok);
  assert.ok(run(quoted).ok);
  assert.equal(readFileSync(join(live, 'server.txt'), 'utf8'), "it's up\n");
});

test("the server leaves each turn the secret files' list, the last one when it has one", async () => {
  const box = JSON.parse(readFileSync(join(main, 'box.json'), 'utf8')) as Parameters<typeof listSecrets>[1];
  const [one, two] = ['listed-1', 'listed-2'].map((n) => turn(n));
  const list = (dir: string) => (JSON.parse(readFileSync(join(dir, 'box-secrets.json'), 'utf8')) as string[]).sort();
  await listSecrets(one, box);
  assert.deepEqual(list(one), [join(app, 'keys/contraption.key'), join(data, 'claude-accounts/1/.credentials.json'), join(other, 'server/.env.local'), join(repo, '.env')].sort());
  // A folder it has just looked through isn't walked again for the next turn.
  put(join(other, 'late/.env'), 'x');
  await listSecrets(two, box);
  assert.deepEqual(list(two), list(one));
  const kept = join(data, 'run/box-secrets.json');
  assert.ok(existsSync(kept), 'kept for the next server');
  // One cut short is looked for again, in a server that has none in memory yet.
  writeFileSync(kept, '[["/x",');
  const again = turn('listed-3');
  execFileSync(process.execPath, ['--input-type=module', '-e', `const { listSecrets } = await import(${JSON.stringify(join(import.meta.dirname, '../src/command-box.ts'))}); await listSecrets(${JSON.stringify(again)}, ${JSON.stringify(box)})`]);
  assert.ok(list(again).includes(join(other, 'late/.env')));
});

test('a kept list that has grown old is looked through again', () => {
  const box = JSON.parse(readFileSync(join(main, 'box.json'), 'utf8')) as Parameters<typeof listSecrets>[1];
  writeFileSync(join(data, 'run/box-secrets.json'), JSON.stringify(box.roots.map((r) => [r, { at: 0, files: [] }])));
  put(join(other, 'newer/.env'), 'x');
  // A new process: this one's list is still fresh in memory.
  const dir = turn('listed-old');
  execFileSync(process.execPath, ['--input-type=module', '-e', `const { listSecrets } = await import(${JSON.stringify(join(import.meta.dirname, '../src/command-box.ts'))}); await listSecrets(${JSON.stringify(dir)}, ${JSON.stringify(box)})`]);
  assert.ok((JSON.parse(readFileSync(join(dir, 'box-secrets.json'), 'utf8')) as string[]).includes(join(other, 'newer/.env')));
});

test('a box that fails after boxes were found to work runs nothing', () => {
  const dir = turn('broken');
  assert.ok(run('true', dir).ok);
  writeFileSync(join(dir, 'box.json'), '{');
  const r = run(`echo x > ${own}/loose.txt`, dir);
  assert.equal(r.ok, false);
  assert.equal(existsSync(join(own, 'loose.txt')), false);
});

const ask = async (command: string, dir: string) => (await boxResult(JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), launcher(dir))).stdout;
test('where boxes work the hook allows a command; where they do not it says nothing, and an approved one runs loose', async () => {
  assert.match((await ask(`for f in *; do echo "$f"; done`, turn('on')))!, /"permissionDecision":"allow"/);
  assert.equal(await ask('git push origin x', main), undefined);
  assert.equal((await boxResult(JSON.stringify({ tool_name: 'Write', tool_input: {} }), launcher(main))).stdout, undefined);
  const off = turn('off', { landlock: 999 });
  assert.equal(await ask('ls', off), undefined);
  assert.equal(readFileSync(join(off, 'box-state'), 'utf8'), 'off');
  const file = join(live, 'approved.txt');
  assert.ok(run(`echo x > ${file}`, off).ok);
  assert.equal(existsSync(file), true);
});

test('what moves code on GitHub still asks: a push or a merge', () => {
  for (const c of [
    'git push',
    'git -C /r -c a=b push origin x',
    'cd /r && git push',
    'for b in a b; do git push origin $b; done',
    'echo $(git push)',
    'gh pr merge 3 --squash',
    'gh pr -R o/r merge 3',
    'gh api -X PUT repos/o/r/pulls/3/merge',
    'gh api -X PATCH repos/o/r/git/refs/heads/main -f sha=x',
    'gh api -X PUT repos/o/r/contents/a.ts -f content=x',
    'gh api --method POST repos/o/r/merges -f base=main -f head=x',
    'for n in 1 2; do gh api -X PUT repos/o/r/pulls/$n/merge; done',
    "gh api graphql -f query='mutation { mergePullRequest(input: {}) { x } }'",
    '/usr/bin/git push',
  ])
    assert.equal(goesOut(c), true, c);
  for (const c of [
    'git log --grep push',
    'grep "git push" notes.md',
    'gh pr view 3',
    'gh pr list --search merge',
    'gh api repos/o/r/pulls',
    'gh api repos/o/r/pulls/3/merge',
    'gh api repos/o/r/issues -f title=x',
    "gh api graphql -f query='{ viewer { login } }'",
    'gh api -X GET search/issues -f q=x',
    'git fetch; echo push',
  ])
    assert.equal(goesOut(c), false, c);
});

test("bash doesn't take Claude Code's socket for a remote login, whose start-up file is closed here", async () => {
  put(join(root, 'home/.bashrc'), 'echo start-up file read');
  const { SHLVL: _level, ...first }: NodeJS.ProcessEnv = env;
  // A child's stdin from node is a socket.
  const child = spawn(launcher(main), ['echo ok'], { cwd: own, env: { ...first, HOME: join(root, 'home') }, stdio: ['pipe', 'pipe', 'pipe'] });
  let said = '';
  for (const out of [child.stdout, child.stderr]) out.on('data', (d) => (said += d));
  await once(child, 'close');
  assert.equal(said, 'ok\n');
});

test('systemctl in the box says how a unit is, and nothing else', () => {
  const dir = turn('units');
  const bin = join(root, 'units-bin');
  const real = fakeSystemd(bin);
  const ask = (args: string) => spawnSync(launcher(dir), [`systemctl ${args}`], { cwd: own, encoding: 'utf8', env: { ...env, PATH: `${join(dir, 'pin/bin/box')}:${bin}:/usr/bin:/bin` } });
  const sent = [
    ['--user status citadel -n 5 --no-pager', '--user status citadel --lines=5 --no-pager'],
    ["--user list-units 'coordinator-*' --all", '--user list-units coordinator-* --all'],
    ['--user show -p ActiveState,SubState x.service', '--user show --property=ActiveState,SubState x.service'],
  ];
  for (const [args] of sent) {
    const r = ask(args);
    assert.deepEqual([r.status, /ActiveState=inactive/.test(r.stdout)], [0, args.includes(' show ')], r.stderr);
  }
  assert.equal(ask('--user status x | true').stderr, '');
  for (const args of [
    '--user restart citadel',
    '--user stop x',
    'status',
    '--user show-environment',
    '--user show citadel',
    '--user show -p Environment citadel',
    '--user show -p , citadel',
    '--user show -p Id, citadel',
    '--user show --property= citadel',
    '--user set-property x CPUWeight=1',
    '--user -H other status',
    '--user status x --root=/',
    '--user daemon-reload',
  ]) {
    const r = ask(args);
    assert.ok(r.status === 1 && !r.stdout, `${args}: ${r.stdout}`);
  }
  // What reached the real one: the piped status too, none of the refused.
  assert.deepEqual(real.calls(), [...sent.map(([, call]) => call), '--user status x']);
});
