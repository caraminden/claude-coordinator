// What "Allow always" on a Taskmaster's approval card covers (src/taskmaster-cards.ts, #2762). The cards' hold and wake
// are in test/turn-line.test.ts, their routes and tool in test/approvals.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { kindOf as kindIn } from '../src/taskmaster-cards.ts';

const REPO = '/srv/aura';
const kindOf = (command: unknown, rules: string) => kindIn(command, rules, REPO);

test('a plain command has a kind: its program and subcommand, or the script it runs', () => {
  for (const [command, kind] of [
    ['gh run rerun 123 --repo a/b --failed', 'gh run rerun'],
    ["gh issue comment 4 --body 'done; see $(x) | y'", 'gh issue comment'],
    ['git fetch origin', 'git fetch'],
    ['touch /tmp/x', 'touch'],
    ['/usr/bin/gh run rerun 1', 'gh run rerun'],
    ['/srv/aura/tools/promote.sh --dry-run', '/srv/aura/tools/promote.sh'],
    ['python3 /srv/aura/tools/peek.py --all', 'python3 /srv/aura/tools/peek.py'],
    ['systemctl --user restart x', null],
    ['who-touches', 'who-touches'],
  ] as const)
    assert.equal(kindOf(command, ''), kind, command);
});

test('nothing that could carry another command has a kind', () => {
  for (const command of [
    'gh run rerun 1 && rm -rf x',
    'gh run rerun 1; id',
    'gh run rerun 1 | sh',
    'gh run rerun $(id)',
    'gh run rerun `id`',
    'gh run rerun "$(id)"',
    'gh run rerun 1 > /etc/x',
    'gh run rerun 1\nid',
    "gh run rerun 'x",
    'X=1 gh run rerun 1',
    'sudo ls',
    'env ls',
    '/usr/bin/env ls',
    'xargs ls',
    'bash -c ls',
    'python3 -c 1',
    'node -e 1 x.js',
    'python3 -m http.server',
    'git -C /x push',
    'gh --repo a/b run',
    'gh run',
    'rm x',
    'find . -delete',
    'citadel-heavy make',
    'npm run build',
    'podman run x',
    'gh api graphql',
    'git config x',
    'git branch -D old',
    'git worktree add x',
    'git merge x',
    "git 'push'",
    'git pus? origin',
    'git',
    "systemctl 'stop' x",
    '',
    7,
  ])
    assert.equal(kindOf(command, ''), null, String(command));
});

test('a flag that could run another program leaves no kind, however it is written', () => {
  for (const command of [
    "git fetch --upload-pack='touch /tmp/x' origin",
    'git fetch --upload-p=x origin',
    "git fetch '--upload-pack=x' origin",
    "git fetch '--upload'-pack=x origin",
    'git fetch "--upload-pack" x origin',
    "git fetch ''--upload-pack=x origin",
    'git fetch origin *',
    'git pull --upload-pack=foo y',
    'git pull -s x',
    'git pull --rebase=interactive',
    'git clone -c core.sshCommand=x a b',
    'git clone -u x a b',
    'git clone -qu x a b',
    'git clone --template=/tmp/x a b',
    'git commit -S -m x',
    'git commit -aem x',
    'git add -p',
    'gh repo clone a/b -- -u x',
    "gh repo clone a/b '--' -u x",
    'gh repo clone a/b -[-] -u x',
    'sort data *',
    'tar xf a.tar --to-command=sh',
    'tar xIf sh a.tar',
    'rsync src dest -e sh',
    "rsync src dest '-e' sh",
    'sort data --compress-program=sh',
    'sed 1eid data',
    "sqlite3 x.db '.shell id'",
  ])
    assert.equal(kindOf(command, ''), null, command);
});

test('an ordinary flag or none keeps the kind', () => {
  for (const [command, kind] of [
    ['git fetch origin', 'git fetch'],
    ['git fetch --all --prune -q', 'git fetch'],
    ['git fetch origin --depth 1', 'git fetch'],
    ['git pull', 'git pull'],
    ['git pull --ff-only origin main', 'git pull'],
    ['git pull --rebase', 'git pull'],
    ['git clone https://github.com/a/b.git /tmp/b', 'git clone'],
    ['git clone --depth=1 -b main https://github.com/a/b.git', 'git clone'],
    ['git add -A', 'git add'],
    ["git add -- 'docs/*.md'", 'git add'],
    ["git add '*.md'", 'git add'],
    ["git commit -m '...'", 'git commit'],
    ["git commit -am 'Fix it\n\n- one --upload-pack=x'", 'git commit'],
    ["git commit -m '- fix a typo'", 'git commit'],
    ['git commit --message="Fix it" --quiet', 'git commit'],
    ['gh run rerun 123', 'gh run rerun'],
    ['tar xf a.tar', 'tar xf'],
    ['rsync src dest', 'rsync src'],
    ['sort data', 'sort data'],
    ['/srv/aura/tools/promote.sh --any thing', '/srv/aura/tools/promote.sh'],
  ] as const)
    assert.equal(kindOf(command, ''), kind, command);
});

test("a script has a kind only in the scheme's repo, where the Taskmaster can't edit it", () => {
  for (const command of ['tools/promote.sh', './x.sh', '/tmp/x.sh', 'python3 peek.py', 'bash /tmp/x.sh', '/srv/aura/../x.sh', 'node /srv/aura/../x.js', '/srv/aura-2/x.sh', '/usr/local/bin/gh run rerun 1', '/srv/aura/.venv/bin/python3 -c 1']) assert.equal(kindOf(command, ''), null, command);
  assert.equal(kindIn('/srv/aura/tools/promote.sh', '', null), null, 'a scheme with no repo');
});

test("a merge or a push, and what the scheme's approval rules name, is a person's OK each time", () => {
  assert.equal(kindOf('gh pr merge 3 --squash', ''), null);
  assert.equal(kindOf('git push origin main', ''), null);
  assert.equal(kindOf('/usr/bin/git push origin main', ''), null);
  assert.equal(kindOf('/usr/bin/gh release create v1', 'Bash(gh release:*)'), null);
  assert.equal(kindOf('gh repo delete a/b --yes', ''), null, 'a delete');
  assert.equal(kindOf('gh release delete-asset v1 f', ''), null);
  assert.equal(kindOf('gh project item-delete 1', ''), null);
  assert.equal(kindOf('/srv/aura/tools/promote.sh x', 'Bash(tools/promote.sh:*)'), null, 'a rule by its path in the repo');
  assert.equal(kindOf('python3 /srv/aura/tools/peek.py', 'Bash(python3 tools/peek.py)'), null);
  assert.equal(kindOf('gh release create v1', 'Bash(gh release:*)'), null);
  assert.equal(kindOf('gh release create v1', 'WebFetch\nBash(gh release create v2)'), null, 'a rule for one of its commands');
  assert.equal(kindOf('gh release create v1', 'Bash'), null, 'a rule for every command');
  assert.equal(kindOf('gh release create v1', 'Bash(gh pr merge:*)\nWebFetch'), 'gh release create');
});
