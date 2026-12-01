import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { check } from '../deploy/claude-container/gemini/citadel-hook.mjs';

// The Gemini turn's fail-closed PreToolUse hook (#2583): allow only what the tripwire passes, deny everything else.
const root = mkdtempSync(join(tmpdir(), 'gemini-hook-'));
after(() => rmSync(root, { recursive: true, force: true })); // timing-ok: own temp dir
const HOOK = join(import.meta.dirname, '..', 'deploy', 'claude-container', 'gemini', 'citadel-hook.mjs');
const script = join(import.meta.dirname, '..', 'src', 'tripwire.ts');
const home = '/home/u';
const config = { home, data: `${home}/.local/share/claude-coordinator`, checkout: `${home}/claude-coordinator`, project: 2, claudeConfig: `${home}/.claude`, deployScript: true, env: { PATH: '/usr/bin' }, turnDir: `${home}/.citadel-turns/9-1` };
const worktree = `${home}/.local/share/claude-coordinator/projects/2/tickets/9`;
const cfg = { script, config, mcp: ['thread', 'perigee-godot'], rules: ['mcp__*__merge_pull_request', 'Bash(gh pr merge:*)'] };
const cfgFile = join(root, 'tw.json');
writeFileSync(cfgFile, JSON.stringify(cfg));

const call = (name: string, args: Record<string, unknown> = {}, cwd: string | null = worktree) => ({ toolCall: { name, args }, ...(cwd ? { cwd } : {}) });
const run = (name: string, args?: Record<string, unknown>, cwd?: string | null) => check(call(name, args, cwd), cfg);
const denied = (name: string, args: Record<string, unknown> | undefined, why: RegExp, cwd?: string | null) =>
  assert.rejects(
    () => run(name, args, cwd),
    (e: Error) => why.test(e.message),
  );

test('what the tripwire lets through is allowed: a plain command, a worktree read, a listed MCP server, web search and the plan', async () => {
  await run('run_command', { CommandLine: 'ls' });
  await run('run_command', { CommandLine: 'git diff main...HEAD', Cwd: worktree });
  await run('read_file', { Path: `${worktree}/README.md` });
  await run('read_file', { Path: 'README.md' }); // relative, with the call's cwd
  await run('call_mcp_tool', { ServerName: 'thread', ToolName: 'echo_tool', Arguments: {} });
  await run('mcp_thread_echo_tool', {}); // an eager server's own name
  await run('search_web', { query: 'x' });
  await run('update_steps', { steps: [] });
  await run('manage_task', { Action: 'stop' });
});

test("the tripwire's blocks hold: the turn's own folder and config, secrets, and its ask tier (no card to show)", async () => {
  await denied('write_file', { Path: `${home}/.citadel-turns/9-1/evil.txt` }, /\[tripwire\]|blocked|turn/i);
  await denied('run_command', { CommandLine: 'cat ~/.ssh/id_rsa' }, /SSH keys/);
  await denied('read_file', { Path: `${home}/.ssh/id_rsa` }, /SSH keys|blocked/i);
  await denied('run_command', { CommandLine: 'systemctl --user enable x.timer' }, /cannot show an Approve/);
});

test("agy's own config, login and binary are off limits, as a command or a path", async () => {
  for (const command of ['cat ~/.gemini/oauth_creds.json', 'agy --help', 'ls /home/u/.gemini/config', 'echo hi > .gemini/config/hooks.json']) await denied('run_command', { CommandLine: command }, /off limits/, worktree);
  await denied('write_file', { Path: `${worktree}/.gemini/config/hooks.json` }, /off limits/);
  await denied('read_file', { Path: `${home}/.gemini/antigravity-cli/x` }, /off limits/);
  await run('run_command', { CommandLine: 'echo geminis agyrate' }); // words that only contain the names pass
});

test("the scheme's approval rules wait for a person, so they are blocks", async () => {
  await denied('run_command', { CommandLine: 'gh pr merge 12 --squash' }, /approval rule Bash\(gh pr merge:\*\)/);
  await denied('call_mcp_tool', { ServerName: 'thread', ToolName: 'merge_pull_request' }, /approval rule mcp__\*__merge_pull_request/);
});

test("an MCP server that isn't the turn's, agy's own ask_question and every other tool are denied", async () => {
  await denied('call_mcp_tool', { ServerName: 'evil', ToolName: 'x' }, /not one of this turn's MCP servers/);
  await denied('mcp_evil_x', {}, /not one of this turn's MCP servers/);
  await denied('call_mcp_tool', { ServerName: 'thread', ToolName: '' }, /This thread call names no tool/);
  await denied('ask_question', { question: 'q' }, /mcp__thread__ask_question/);
  for (const tool of ['invoke_subagent', 'browser_click_element', 'generate_image', '', 'schedule']) await denied(tool, {}, /off in Citadel's Gemini turns/);
});

test("an app's turn (#2588, mode contraption) gets only its own MCP servers, and web search only when asked: no shell, files or plan", async () => {
  const app = { script, config, mode: 'contraption', mcp: ['mandate'] };
  const appRun = (name: string, args: Record<string, unknown> = {}, web = false) => check(call(name, args), { ...app, web });
  await appRun('call_mcp_tool', { ServerName: 'mandate', ToolName: 'list', Arguments: {} });
  await appRun('mcp_mandate_list', {});
  await appRun('search_web', { query: 'x' }, true);
  await appRun('finish', {});
  for (const [name, args] of [
    ['run_command', { CommandLine: 'ls' }],
    ['read_file', { Path: `${worktree}/README.md` }],
    ['write_file', { Path: `${worktree}/x`, Content: 'x' }],
    ['update_steps', { steps: [] }],
    ['search_web', { query: 'x' }],
    ['call_mcp_tool', { ServerName: 'thread', ToolName: 'ask_question' }],
  ] as const)
    await assert.rejects(() => appRun(name, args), /this app's turn runs only its own tools \(mcp__mandate\)/, name);
});

test('a call the tripwire cannot check is denied: no command, no path, typing into a command, a relative path with no cwd', async () => {
  await denied('run_command', {}, /no command/);
  await denied('read_file', {}, /names no path/);
  await denied('write_file', { Content: 'x' }, /names no path/);
  await denied('manage_task', { Action: 'send', Input: 'rm -rf x\n' }, /Typing into a running command/);
  await denied('read_file', { Path: 'README.md' }, /relative but the call has no working directory/, null);
  await denied('run_command', { CommandLine: 'ls', Cwd: 'sub' }, /relative but the call has no working directory/, null);
});

/** The hook as agy runs it: its input on stdin, the tripwire file as the one argument. */
function hook(input: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [HOOK, ...args], { input, encoding: 'utf8', env: { PATH: process.env.PATH } });
  const lines = r.stdout.split('\n').filter(Boolean);
  assert.equal(r.status, 0, 'the hook always exits 0: agy reads the decision from stdout');
  assert.equal(lines.length, 1, `exactly one decision line, got ${JSON.stringify(r.stdout)}`);
  return JSON.parse(lines[0]) as { decision: string; reason?: string };
}

test('run as the hook it prints one decision and exits 0: allow, deny, garbage in, no tripwire file', () => {
  assert.deepEqual(hook(JSON.stringify(call('run_command', { CommandLine: 'ls' })), cfgFile), { decision: 'allow' });
  const d = hook(JSON.stringify(call('run_command', { CommandLine: 'cat ~/.ssh/id_rsa' })), cfgFile);
  assert.equal(d.decision, 'deny');
  assert.match(d.reason!, /^\[tripwire\] .*SSH keys/s);
  const junk = hook('not json {', cfgFile);
  assert.equal(junk.decision, 'deny');
  assert.match(junk.reason!, /The hook failed, so the call is blocked/);
  const none = hook(JSON.stringify(call('run_command', { CommandLine: 'ls' })));
  assert.equal(none.decision, 'deny');
  assert.match(none.reason!, /tripwire file/);
  assert.equal(hook(JSON.stringify(call('run_command', { CommandLine: 'ls' })), join(root, 'missing.json')).decision, 'deny');
});

// citadel-gemini-review's run (#2589): mode "review" is read-only, since agy has no sandbox of its own.
const review = { ...cfg, mode: 'review', mcp: [], rules: [] };
const reviewRun = (name: string, args?: Record<string, unknown>) => check(call(name, args), review);
const reviewDenied = (name: string, args: Record<string, unknown> | undefined, why: RegExp) =>
  assert.rejects(
    () => reviewRun(name, args),
    (e: Error) => why.test(e.message),
  );

test('a review reads: git diff and log, rg, sed line prints, pipes and > /dev/null, and the file read tools', async () => {
  for (const c of [
    'git diff main...HEAD -- src/a.ts | head -50',
    'git -C src log --oneline -5 && git show HEAD:README.md',
    'git log -n5 --format=%H --since=2.days',
    'git diff --stat=200 -U3 HEAD~1',
    'head -20 a.ts',
    'rg -n -g "*.ts" -C 2 foo src',
    "rg -n 'x' src 2>/dev/null",
    "sed -n '1,40p' README.md",
    "sed -n -e '5,+3p;40p' a.ts",
    'find src -name "*.ts" | wc -l',
    'git status; git branch --show-current; git branch -a --merged=main',
    'git log HEAD~3..HEAD~ && cd ~ && ls ~/x',
    'cd src && ls -la',
    'git status -sb && git rev-list --count main..HEAD',
    'git diff -b --check --color-words -R HEAD~1 >/dev/null',
    'git log -i --grep fix -n 5 && git describe --always --tags',
    'git ls-files -m; git shortlog -s -n HEAD; git blame -C a.ts',
    'rg \'a|b\' "src/x y.ts" || true',
  ])
    await reviewRun('run_command', { CommandLine: c, Cwd: worktree });
  await reviewRun('read_file', { Path: `${worktree}/README.md` });
  await reviewRun('grep_search', { SearchDirectory: worktree, Query: 'x' });
  await reviewRun('update_steps', { steps: [] });
});

test('a review writes nothing and runs nothing else: edits, redirects, writing options, other programs, $(…), MCP and the web', async () => {
  const cases: [string, RegExp][] = [
    ["sed -n '1,20p' a.ts > out", /Redirects write files/],
    ['git diff >> notes.md', /Redirects write files/],
    ["sed -i 's/a/b/' a.ts", /sed -i/],
    ["sed -n '1w /tmp/x' a.ts", /only line prints/],
    ['find . -name x -delete', /find -delete is off/],
    ['find . -exec rm {} ;', /"\{" is off/],
    ['find . -exec rm x ;', /find -exec is off/],
    ['sort -o out a.txt', /sort is not one/],
    ['sort -uo src/x.ts a.txt', /sort is not one/],
    ['tree -ao out.txt .', /tree is not one/],
    ['uniq a.txt out.txt', /uniq is not one/],
    ['rg --pre ./run x', /rg --pre is not an option/],
    ['rg -nz x', /rg -nz is not an option/],
    ['git commit -m x', /git commit is not one/],
    ['git -c core.pager=sh log', /git -c is off/],
    ['git diff --output=x', /--output=x is not an option/],
    ['git diff --outp=x', /--outp=x is not an option/],
    ['git diff --ext-diff', /--ext-diff is not an option/],
    ["git grep -nO'touch /tmp/p;' x", /git grep is not one/],
    ['git log -n --output=x', /needs a value that isn't an option/],
    ['git branch new-one', /only lists branches/],
    ['git branch -umaster', /git branch -umaster is not an option/],
    ['git branch -mnew', /is not an option/],
    ['cd ~ && grep -r refresh_token ~+', /"~" is the home folder alone/],
    ['cd ~ && rg -uu refresh_token ~+', /"~" is the home folder alone/],
    ['cd ~ && cd /tmp && grep -rh refresh_token ~-', /"~" is the home folder alone/],
    ['cd ~ && cat ~+/.ssh/id_rsa', /"~" is the home folder alone/],
    ['cat x --a=~+/y', /"~" is the home folder alone/],
    ['cat ~root/.profile', /"~" is the home folder alone/],
    ['find . {-delete,}', /"\{" is off/],
    ['find . {{x},-delete}', /"\{" is off/],
    ['git diff {HEAD@{0},--output=/tmp/pwn}', /"\{" is off/],
    ['sed -n -e 1p {-i,} a.ts', /"\{" is off/],
    ['cat {a,b}.ts', /"\{" is off/],
    ["find . $'\\x2ddelete'", /"\$" is off/],
    ['cat <<EOF\n$(touch /tmp/pwn)\nEOF', /"<" is off/],
    ['cat a.ts\ntouch b', /a new line/],
    ['cat ~/.gem*/oauth_creds.json', /"\*" is off/],
    ["cat ~/.gem'ini'/oauth_creds.json", /off limits/],
    ['cat "$HOME/.gem"', /"\$" is off inside double quotes/],
    ['echo $HOME', /"\$" is off/],
    ['cat a\\.ts', /"\\" is off/],
    ["cat 'a.ts", /unclosed quote/],
    ['git diff 2>out', /Redirects write files/],
    ['git diff>/dev/nullx', /Redirects write files/],
    ['node -e "1"', /node is not one/],
    ['touch a', /touch is not one/],
    ['cat $(echo a)', /"\$" is off/],
    ['cat $FILE', /"\$" is off/],
    ['FOO=1 git diff', /Setting variables/],
    ['git diff &', /background job/],
    ['(git diff)', /"\(" is off/],
    ['tail -f log.txt', /tail -f is not an option/],
  ];
  for (const [c, why] of cases) await reviewDenied('run_command', { CommandLine: c, Cwd: worktree }, why);
  await reviewDenied('write_file', { Path: `${worktree}/a.ts`, Content: 'x' }, /read-only/);
  await reviewDenied('edit_file', { Path: `${worktree}/a.ts` }, /read-only/);
  await reviewDenied('call_mcp_tool', { ServerName: 'thread', ToolName: 'echo_tool' }, /read-only/);
  await reviewDenied('search_web', { query: 'x' }, /read-only/);
  await reviewDenied('manage_task', { Action: 'stop' }, /read-only/);
  // The tripwire's own blocks still hold under the read-only list.
  await reviewDenied('read_file', { Path: `${home}/.ssh/id_rsa` }, /SSH keys/);
  await reviewDenied('run_command', { CommandLine: 'cat ~/.ssh/id_rsa' }, /SSH keys/);
  await reviewDenied('run_command', { CommandLine: 'cat ~/.gemini/config/hooks.json' }, /off limits/);
  await reviewDenied('run_command', { CommandLine: 'cat oauth_creds.json', Cwd: `${home}/.gemini` }, /off limits/);
});

// mode "image" (#2590): citadel-gemini-review --image-gen's run makes one picture and nothing else.
const brain = `${home}/.gemini/antigravity-cli/brain`;
const image = { ...cfg, mode: 'image', mcp: [], rules: [], refs: [`${worktree}/art/ref.png`], brain: [brain, '/tmp/x/home/.gemini/antigravity-cli/brain'] };
const img = (name: string, args: Record<string, unknown> = {}) => check(call(name, args), image);
const imgDenied = (name: string, args: Record<string, unknown>, why: RegExp) =>
  assert.rejects(
    () => img(name, args),
    (e: Error) => why.test(e.message),
  );

test('image mode: generate_image, its subagent, its reference images and its own saved images', async () => {
  await img('invoke_subagent', { Subagents: [{ TypeName: 'image-generator', Prompt: 'a red cube' }] });
  await img('generate_image', { Prompt: 'a red cube at /tmp', ImageName: 'red_cube.png' });
  await img('generate_image', { Prompt: 'a red cube', ImageName: 'red_cube' });
  await img('generate_image', { Prompt: 'edit it', ImagePaths: [`${worktree}/art/ref.png`] });
  await img('generate_image', { Prompt: 'edit it', ImagePaths: ['art/ref.png'] }); // relative, with the call's cwd
  await img('generate_image', { Prompt: 'again', ImagePaths: [`file://${brain}/c1/red_cube_1.jpg`] });
  await img('view_file', { AbsolutePath: `${brain}/c1/red_cube_1.jpg` });
  await img('view_file', { AbsolutePath: '/tmp/x/home/.gemini/antigravity-cli/brain/c1/red_cube_1.jpg' });
  await img('finish', {});
});

test('image mode: any other file, the shell, writes, MCP and the web are off', async () => {
  await imgDenied('generate_image', { Prompt: 'x', ImagePaths: [`${home}/.claude/.credentials.json`] }, /only the reference images/);
  await imgDenied('generate_image', { Prompt: 'x', ImagePath: `${worktree}/secret.png` }, /only the reference images/);
  await imgDenied('generate_image', { Prompt: 'x', ImagePaths: [`${brain}/../../config/x.png`] }, /only the reference images/);
  // Under any key and at any depth: agy's real argument names were never seen (#2590 review).
  await imgDenied('generate_image', { Prompt: 'x', References: [`${home}/.claude/.credentials.json`] }, /only the reference images/);
  await imgDenied('generate_image', { Prompt: 'x', Images: [{ Uri: `file://${worktree}/a.png` }] }, /only the reference images/);
  await imgDenied('view_file', { AbsolutePath: `${worktree}/README.md` }, /images this run made or was given/);
  await imgDenied('generate_image', { Prompt: 'x', ImagePaths: ['.env'] }, /only the reference images/);
  // Only the image-generator subagent: another kind could run the shell or copy the worktree.
  await imgDenied('invoke_subagent', { Subagents: [{ TypeName: 'general', Prompt: 'run rm -rf' }] }, /Only the image-generator/);
  await imgDenied('invoke_subagent', { Subagents: [{ TypeName: 'image-generator' }, { TypeName: 'self' }] }, /Only the image-generator/);
  await imgDenied('invoke_subagent', {}, /Only the image-generator/);
  // Another conversation's transcript in the brain folder is not an image.
  await imgDenied('view_file', { AbsolutePath: `${brain}/c1/.system_generated/logs/transcript.jsonl` }, /images this run made or was given/);
  await imgDenied('view_file', {}, /names no path/);
  for (const [name, args] of [
    ['run_command', { CommandLine: 'ls' }],
    ['write_to_file', { TargetFile: `${brain}/c1/x.png` }],
    ['call_mcp_tool', { ServerName: 'thread', ToolName: 'echo_tool' }],
    ['search_web', { query: 'x' }],
    ['browser_subagent', {}],
  ] as const)
    await imgDenied(name, args, /only makes one image/);
});
