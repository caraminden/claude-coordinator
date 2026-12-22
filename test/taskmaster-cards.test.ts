// What "Allow always" on a Taskmaster's approval card covers (src/taskmaster-cards.ts, #2762). The cards' hold and wake
// are in test/turn-line.test.ts, their routes and tool in test/approvals.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { kindOf } from '../src/taskmaster-cards.ts';

test('a plain command has a kind: its program and subcommand, or the script it runs', () => {
  for (const [command, kind] of [
    ['gh run rerun 123 --repo a/b --failed', 'gh run rerun'],
    ["gh issue comment 4 --body 'done; see $(x) | y'", 'gh issue comment'],
    ['git fetch origin', 'git fetch'],
    ['touch /tmp/x', 'touch'],
    ['tools/promote.sh --dry-run', 'tools/promote.sh'],
    ['python3 tools/peek.py --all', 'python3 tools/peek.py'],
    ['systemctl --user restart x', null],
    ['npm run build', 'npm run build'],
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
    '',
    7,
  ])
    assert.equal(kindOf(command, ''), null, String(command));
});

test("a merge or a push, and what the scheme's approval rules name, is a person's OK each time", () => {
  assert.equal(kindOf('gh pr merge 3 --squash', ''), null);
  assert.equal(kindOf('git push origin main', ''), null);
  assert.equal(kindOf('gh release create v1', 'Bash(gh release:*)'), null);
  assert.equal(kindOf('gh release create v1', 'WebFetch\nBash(gh release create v2)'), null, 'a rule for one of its commands');
  assert.equal(kindOf('gh release create v1', 'Bash'), null, 'a rule for every command');
  assert.equal(kindOf('gh release create v1', 'Bash(gh pr merge:*)\nWebFetch'), 'gh release create');
});
