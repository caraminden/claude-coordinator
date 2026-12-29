// #3083: the scheme whose code the server runs is looked up with async git.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { ownSchemeFinder } from '../src/wake.ts';

test('the own scheme is null until looked up, then held while a moved live commit is looked up again', async () => {
  const repo = import.meta.dirname + '/..';
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const project = { id: 3, repo_dir: repo };
  let head = commit;
  const own = ownSchemeFinder({ listProjects: () => [project], getProject: () => project } as never, () => head);
  assert.equal(own.get(), null);
  await own.find();
  assert.equal(own.get()?.id, 3);
  head = '0'.repeat(40);
  assert.equal(own.get()?.id, 3, 'the last answer while the new commit is looked up');
  await own.find();
  assert.equal(own.get(), null);
});
