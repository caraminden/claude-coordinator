// AG-05 (#2691): a turn whose init looks like a bare-mode start says so, and new turns skip that Claude Code version.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { Store } from '../src/db.ts';
import { bareSigns, judgeInit, turnClaude, CLAUDE_VERSIONS_KEY, type ClaudeVersions } from '../src/claude-bare.ts';
import type { ClaudeEvent } from '../src/claude-events.ts';
import { tempRoot } from './helpers.ts';

const tmp = tempRoot('claude-bare-');
const store = new Store(tmp.path('test.db'));
after(() => tmp.teardown());

// Trimmed from real inits: `claude -p --output-format stream-json --verbose --plugin-dir kit` on 2.1.339, with and without --bare
// (2026-12-08). Bare kept the kit plugin listed and its skills, but dropped its agents, cut the tools and had no memory_paths.
const kitPlugin = { name: 'citadel', path: '/kit', source: 'citadel@inline', version: '0.1.0' };
const today = (version = '2.1.339'): ClaudeEvent =>
  ({
    type: 'system',
    subtype: 'init',
    claude_code_version: version,
    apiKeySource: 'none',
    tools: ['Task', 'Bash', 'Edit', 'Read', 'Skill', 'ToolSearch', 'Write'],
    agents: ['general-purpose', 'Explore', 'citadel:reviewer', 'citadel:scout'],
    plugins: [kitPlugin],
    memory_paths: { auto: '/home/x/.claude/projects/p/memory/' },
  }) as ClaudeEvent;
const bare = (version: string): ClaudeEvent =>
  ({
    type: 'system',
    subtype: 'init',
    claude_code_version: version,
    apiKeySource: 'none',
    tools: ['Bash', 'Edit', 'Read'],
    agents: ['general-purpose', 'Explore', 'Plan'],
    plugins: [kitPlugin],
  }) as ClaudeEvent;

test("a bare-mode init names what it lacks; today's init and a shim's or test's init without the lists don't", () => {
  assert.deepEqual(bareSigns(bare('2.1.340')), ["the citadel kit's agents", 'the Skill tool', 'auto memory']);
  assert.deepEqual(bareSigns(today()), []);
  const { memory_paths: _, ...noMemory } = today();
  assert.deepEqual(bareSigns(noMemory as ClaudeEvent), [], "one sign alone (a person's own settings turning auto memory off) isn't bare");
  assert.deepEqual(bareSigns({ type: 'system', subtype: 'init', claude_code_version: '9.9.9' } as ClaudeEvent), []);
  const { agents: _a, ...noAgents } = bare('2.1.340');
  assert.deepEqual(bareSigns(noAgents as ClaudeEvent), ["the citadel kit's agents", 'the Skill tool', 'auto memory'], 'no agents list at all counts as none');
  assert.deepEqual(bareSigns({ type: 'system', subtype: 'init', codex_thread: 't', tools: [] } as ClaudeEvent), []);
});

test('judging inits records the last good version and marks a bad one, whose error names the version turns go back to', () => {
  assert.equal(judgeInit(store, today('2.1.339'), true), null);
  assert.equal(store.getSetting<ClaudeVersions>(CLAUDE_VERSIONS_KEY)?.good, '2.1.339');
  const text = judgeInit(store, bare('2.1.340'), true);
  assert.match(text ?? '', /2\.1\.340\b[^]*\bbare\b/);
  assert.match(text ?? '', /back to [^.]*2\.1\.339/);
  const seen = store.getSetting<ClaudeVersions>(CLAUDE_VERSIONS_KEY)!;
  assert.equal(seen.good, '2.1.339');
  store.setSetting(CLAUDE_VERSIONS_KEY, {});
  assert.match(judgeInit(store, bare('2.1.360'), true) ?? '', /newest older one/, 'with no good version yet it says turns go back to an older one, as turnClaude does');
  store.setSetting(CLAUDE_VERSIONS_KEY, seen);
  const machine = judgeInit(store, bare('2.1.350'), false);
  assert.match(machine ?? '', /2\.1\.350/);
  assert.match(machine ?? '', /on a machine/);
  assert.equal(store.getSetting<ClaudeVersions>(CLAUDE_VERSIONS_KEY)?.bad?.['2.1.350'], undefined, "a machine's claude isn't perigee's: not marked");
  assert.deepEqual(seen.bad?.['2.1.340']?.missing, ["the citadel kit's agents", 'the Skill tool', 'auto memory']);
});

test('a turn whose claude points at a bad version runs the last good one beside it, else the newest older one not bad', async () => {
  const versions = tmp.path('versions');
  mkdirSync(versions);
  for (const v of ['2.1.9', '2.1.339', '2.1.340', '2.1.341']) writeFileSync(tmp.path('versions', v), '');
  const link = tmp.path('claude');
  symlinkSync(tmp.path('versions', '2.1.340'), link);
  store.setSetting(CLAUDE_VERSIONS_KEY, { good: '2.1.339' });
  assert.equal(await turnClaude(store, link), link, 'nothing marked bad: the link as it is');
  store.setSetting(CLAUDE_VERSIONS_KEY, { good: '2.1.339', bad: { '2.1.340': { at: 1, missing: [] } } });
  assert.equal(await turnClaude(store, link), tmp.path('versions', '2.1.339'));
  store.setSetting(CLAUDE_VERSIONS_KEY, { good: '2.1.338', bad: { '2.1.340': { at: 1, missing: [] } } });
  assert.equal(await turnClaude(store, link), tmp.path('versions', '2.1.339'), 'the good one is gone: the newest older one, by number not by text, never the untried 2.1.341');
  store.setSetting(CLAUDE_VERSIONS_KEY, { bad: { '2.1.9': { at: 1, missing: [] }, '2.1.339': { at: 1, missing: [] }, '2.1.340': { at: 1, missing: [] } } });
  assert.equal(await turnClaude(store, link), link, 'nothing older left: the link itself, whose turns keep saying so');
  store.setSetting(CLAUDE_VERSIONS_KEY, { good: '2.1.339', bad: { '2.1.339': { at: 1, missing: [] } } });
  assert.equal(await turnClaude(store, link), link, "a link to a version that isn't bad stays");
});
