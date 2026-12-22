// Folders added from the Machines page (#2373): the agent's own write of machine-agent.json, which keeps its owner's
// hand edits, the clone of a scheme's repo, and the owner-only routes end to end with the real agent.
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { loadConfig } from '../public/machine-agent.mjs';
import { cloneFolder, cloneProblem, editFolders, folderName, githubSlug, shownConfig, spliceAt, spliceFolder, suggestFolders } from '../public/machine-folders-agent.mjs';
import { FolderEdits, tasksHere } from '../src/machine-folders.ts';
import { Store } from '../src/db.ts';
import { agentToken, bootServer, ok, stopProcs, tempRoot, until, type Booted } from './helpers.ts';
import { machineFakes } from './machine-fakes.ts';

const tmp = tempRoot('machine-folders-');
const root = tmp.dir;
const procs: ChildProcess[] = [];
let srv: Booted | undefined;
after(async () => {
  try {
    await srv?.settled();
  } finally {
    await stopProcs(procs);
    await tmp.teardown();
  }
});

let n = 0;
const dir = (...names: string[]) => {
  const d = join(root, `case-${++n}`);
  for (const name of names) mkdirSync(join(d, name), { recursive: true });
  mkdirSync(d, { recursive: true });
  return d;
};

// An owner's file as written by hand: compact tasks, an odd indent, another block after.
const HAND = `{
    "screenshots": true,
    "workspaces": {
        "delve": { "path": "C:\\\\work\\\\delve", "tasks": { "build": { "run": ["dotnet", "build"] } } },
        "vault": {
            "path": "%USERPROFILE%\\\\Vault",
            "git_sync": false
        }
    },
    "programs": { "godot": { "path": "C:\\\\Godot\\\\godot.exe" } }
}
`;

test('an added folder is one new line: the rest of a hand-written file stays as it was, byte for byte', () => {
  const out = spliceFolder(HAND, 'peek', { path: 'C:\\work\\peek-auras' });
  assert.equal(out, HAND.replace('"git_sync": false\n        }\n', '"git_sync": false\n        },\n        "peek": { "path": "C:\\\\work\\\\peek-auras" }\n'));
  assert.deepEqual(JSON.parse(out).workspaces.peek, { path: 'C:\\work\\peek-auras' });
  // Taken out again, it is the file it was.
  assert.equal(spliceFolder(out, 'peek', null), HAND);
});

test('a folder taken out leaves the others and their commas right, first, middle or only', () => {
  const three = '{\n  "workspaces": {\n    "a": { "path": "/a" },\n    "b": { "path": "/b" },\n    "c": { "path": "/c" }\n  }\n}\n';
  assert.equal(spliceFolder(three, 'a', null), '{\n  "workspaces": {\n    "b": { "path": "/b" },\n    "c": { "path": "/c" }\n  }\n}\n');
  assert.equal(spliceFolder(three, 'b', null), '{\n  "workspaces": {\n    "a": { "path": "/a" },\n    "c": { "path": "/c" }\n  }\n}\n');
  assert.equal(spliceFolder(three, 'c', null), '{\n  "workspaces": {\n    "a": { "path": "/a" },\n    "b": { "path": "/b" }\n  }\n}\n');
  assert.equal(spliceFolder('{ "workspaces": { "a": { "path": "/a" } }, "x": 1 }', 'a', null), '{ "workspaces": {}, "x": 1 }');
});

test('a file with no workspaces, none at all, an empty one, CRLF or one line still gets a readable entry', () => {
  assert.equal(spliceFolder('{\n  "screenshots": true\n}\n', 'w', { path: '/w' }), '{\n  "screenshots": true,\n  "workspaces": {\n    "w": { "path": "/w" }\n  }\n}\n');
  assert.equal(spliceFolder('', 'w', { path: '/w' }), '{\n  "workspaces": {\n    "w": { "path": "/w" }\n  }\n}\n');
  assert.equal(spliceFolder('{\n  "workspaces": {}\n}\n', 'w', { path: '/w' }), '{\n  "workspaces": {\n    "w": { "path": "/w" }\n  }\n}\n');
  const crlf = spliceFolder('{\r\n  "workspaces": {\r\n    "a": { "path": "/a" }\r\n  }\r\n}\r\n', 'w', { path: '/w' });
  assert.equal(crlf, '{\r\n  "workspaces": {\r\n    "a": { "path": "/a" },\r\n    "w": { "path": "/w" }\r\n  }\r\n}\r\n');
  const one = spliceFolder('{"workspaces":{"a":{"path":"/a"}}}', 'w', { path: '/w' });
  assert.deepEqual(JSON.parse(String(one)), { workspaces: { a: { path: '/a' }, w: { path: '/w' } } });
});

test("a splice that can't be proved right is refused, and the file stays as it was written", () => {
  // Two entries of one name: JSON keeps the last, so cutting one text span wouldn't remove it.
  const twice = '{ "workspaces": { "a": { "path": "/1" }, "a": { "path": "/2" } }, "jobs": { "big": 9007199254740993 } }';
  assert.equal(spliceFolder(twice, 'a', null), null);
  const config = join(dir(), 'machine-agent.json');
  writeFileSync(config, twice);
  assert.throws(() => editFolders(config, { op: 'remove', name: 'a' }), /can't change without touching what was written by hand.*take out folder a there by hand/);
  assert.equal(readFileSync(config, 'utf8'), twice);
});

test("a folder with settings the page doesn't edit isn't taken out, one with tasks is, and a linked config stays a link", () => {
  const d = dir('repo');
  const real = join(d, 'dotfiles', 'machine-agent.json');
  mkdirSync(join(d, 'dotfiles'));
  const kept = `{\n  "workspaces": {\n    "game": { "path": ${JSON.stringify(join(d, 'repo'))}, "tasks": { "build": { "run": ["make"] } }, "note": "mine" }\n  }\n}\n`;
  writeFileSync(real, kept);
  const config = join(d, 'machine-agent.json');
  symlinkSync(real, config);
  assert.throws(() => editFolders(config, { op: 'remove', name: 'game' }), /has settings written by hand.*\(note\): take it out there/);
  assert.equal(readFileSync(real, 'utf8'), kept);
  mkdirSync(join(d, 'notes'));
  editFolders(config, { op: 'add', path: join(d, 'notes') });
  assert.ok(lstatSync(config).isSymbolicLink(), 'still a link');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(real, 'utf8')).workspaces), ['game', 'notes'], 'written to the file it points at');
  editFolders(config, { op: 'task', name: 'notes', task: 'pull', run: ['git', 'pull'] });
  editFolders(config, { op: 'read', name: 'notes', path: join(d, 'repo') });
  assert.equal(editFolders(config, { op: 'remove', name: 'notes' }).name, 'notes', 'tasks and read folders the page wrote go with it');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(real, 'utf8')).workspaces), ['game']);
  // A task with a key the page doesn't edit: the page can't put it back, so the folder stays.
  writeFileSync(real, `{ "workspaces": { "w": { "path": "/w", "tasks": { "build": { "run": ["make"], "env": "mine" } } } } }`);
  assert.throws(() => editFolders(config, { op: 'remove', name: 'w' }), /task build with settings written by hand .*\(keys the page doesn't edit\): take it out there/);
  // Hints and screen the page shows and edits (#2472), so a folder with them goes.
  writeFileSync(real, `{ "workspaces": { "w": { "path": "/w", "tasks": { "build": { "run": ["make"], "hints": [{ "exit": 2, "say": "x" }], "screen": false } } } } }`);
  editFolders(config, { op: 'remove', name: 'w' });
  assert.equal(readFileSync(real, 'utf8'), '{ "workspaces": {} }');
});

test("the agent adds a folder that is there, named from it, and refuses one that isn't, a repeat, or a bad file", () => {
  const d = dir('Peek Auras', 'other');
  const config = join(d, 'machine-agent.json');
  writeFileSync(config, '{\n  "screenshots": true\n}\n');
  assert.deepEqual(editFolders(config, { op: 'add', path: join(d, 'Peek Auras') }), { name: 'Peek-Auras', path: join(d, 'Peek Auras'), config: { servers: [], tasks: {}, jobs: null, programs: [], screen_lock: null, hand: [] } }, 'with the file as the page shows it');
  assert.equal(readFileSync(`${config}.bak`, 'utf8'), '{\n  "screenshots": true\n}\n', 'the old text is kept beside it');
  assert.deepEqual([...loadConfig(config).workspaces.keys()], ['Peek-Auras'], 'the agent reads what it wrote');
  assert.throws(() => editFolders(config, { op: 'add', path: join(d, 'Peek Auras') }), /already there, as folder Peek-Auras/);
  assert.throws(() => editFolders(config, { op: 'add', path: join(d, 'missing') }), /does not exist on this computer/);
  assert.throws(() => editFolders(config, { op: 'add', path: 'relative/path' }), /must be a full path/);
  assert.throws(() => editFolders(config, { op: 'add', path: join(d, 'other'), name: 'Peek-Auras' }), /already a folder called Peek-Auras/);
  assert.throws(() => editFolders(config, { op: 'add', path: join(d, 'other'), name: 'no spaces' }), /can't be a folder's name/);
  // Same folder name elsewhere: the next free one.
  mkdirSync(join(d, 'x', 'Peek Auras'), { recursive: true });
  assert.equal(editFolders(config, { op: 'add', path: join(d, 'x', 'Peek Auras') }).name, 'Peek-Auras-2');
  assert.throws(() => editFolders(config, { op: 'remove', name: 'nope' }), /no folder "nope"/);
  assert.equal(editFolders(config, { op: 'remove', name: 'Peek-Auras' }).name, 'Peek-Auras');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(config, 'utf8')).workspaces), ['Peek-Auras-2']);
  // A file the owner broke is theirs to fix: nothing is written over it.
  writeFileSync(config, '{ "workspaces": { oops');
  assert.throws(() => editFolders(config, { op: 'add', path: join(d, 'other') }), /isn't valid JSON.*fix it by hand/);
  assert.equal(readFileSync(config, 'utf8'), '{ "workspaces": { oops');
  // No file yet: one is made.
  const fresh = join(d, 'new', 'machine-agent.json');
  editFolders(fresh, { op: 'add', path: join(d, 'other') });
  assert.deepEqual(JSON.parse(readFileSync(fresh, 'utf8')), { workspaces: { other: { path: join(d, 'other') } } });
  assert.equal(folderName('my repo (old)!'), 'my-repo-old');
});

test('a task is added, changed, renamed and taken out as one entry: the rest of a hand-written file stays byte for byte', () => {
  const d = dir();
  const config = join(d, 'machine-agent.json');
  writeFileSync(config, HAND);
  // A new task in a folder that has tasks: one line after the last.
  editFolders(config, { op: 'task', name: 'delve', task: 'test', run: ['dotnet', 'test', '--no-build'], about: 'Run the tests', args: true });
  const one = readFileSync(config, 'utf8');
  assert.equal(one, HAND.replace('"run": ["dotnet", "build"] } }', '"run": ["dotnet", "build"] }, "test": { "run": ["dotnet", "test", "--no-build"], "about": "Run the tests", "args": true } }'));
  assert.equal(readFileSync(`${config}.bak`, 'utf8'), HAND, 'the old text is kept beside it');
  // A folder with no tasks yet: its tasks block is made.
  editFolders(config, { op: 'task', name: 'vault', task: 'pull', run: ['git', 'pull', '--ff-only'] });
  assert.equal(readFileSync(config, 'utf8'), one.replace('"git_sync": false\n', '"git_sync": false,\n            "tasks": {\n              "pull": { "run": ["git", "pull", "--ff-only"] }\n            }\n'));
  editFolders(config, { op: 'untask', name: 'vault', task: 'pull' });
  editFolders(config, { op: 'untask', name: 'delve', task: 'test' });
  assert.equal(readFileSync(config, 'utf8'), HAND.replace('"git_sync": false\n', '"git_sync": false,\n            "tasks": {}\n'));
  writeFileSync(config, HAND);
  // Changed in place, keeping keys of its own the page doesn't edit; "takes arguments" off and no about leave theirs out.
  const hinted = HAND.replace('"build": { "run": ["dotnet", "build"] }', '"build": { "run": ["dotnet", "build"], "hints": [{ "exit": 1, "say": "x" }], "args": true }');
  writeFileSync(config, hinted);
  editFolders(config, { op: 'task', name: 'delve', task: 'build', run: ['dotnet', 'build', '-c', 'Release'], about: '' });
  assert.equal(readFileSync(config, 'utf8'), hinted.replace('{ "run": ["dotnet", "build"], "hints": [{ "exit": 1, "say": "x" }], "args": true }', '{ "run": ["dotnet", "build", "-c", "Release"], "hints": [{ "exit": 1, "say": "x" }] }'));
  // Renamed: the old name goes, the new one keeps its own keys.
  editFolders(config, { op: 'task', name: 'delve', task: 'release', was: 'build', run: ['dotnet', 'build', '-c', 'Release'], args: true });
  const tasks = JSON.parse(readFileSync(config, 'utf8')).workspaces.delve.tasks;
  assert.deepEqual(tasks, { release: { run: ['dotnet', 'build', '-c', 'Release'], hints: [{ exit: 1, say: 'x' }], args: true } });
  // In a folder that is there, the agent reads the task it wrote.
  writeFileSync(config, JSON.stringify({ workspaces: { here: { path: d } } }));
  editFolders(config, { op: 'task', name: 'here', task: 'build', run: ['make', 'all'], about: 'Build it', args: true });
  const t = loadConfig(config).workspaces.get('here')?.tasks.get('build');
  assert.deepEqual([t?.run, t?.about, t?.args], [['make', 'all'], 'Build it', true]);
});

test('a task the agent could run differently than asked is refused, and nothing is written', () => {
  const d = dir();
  const config = join(d, 'machine-agent.json');
  writeFileSync(config, HAND);
  const bad = (ask: Record<string, unknown>, why: RegExp) => assert.throws(() => editFolders(config, { op: 'task', name: 'delve', task: 'x', run: ['make'], ...ask }), why);
  bad({ run: [] }, /the program and then its arguments/);
  bad({ run: 'make all' }, /the program and then its arguments/);
  bad({ run: ['make', ''] }, /the program and then its arguments/);
  bad({ run: ['make', 1] }, /the program and then its arguments/);
  bad({ about: 'two\nlines' }, /one line/);
  bad({ args: 'yes' }, /yes or no/);
  bad({ task: 'no spaces' }, /can't be a task's name/);
  bad({ name: 'nope' }, /no folder "nope"/);
  bad({ was: 'nope' }, /no task "nope"/);
  editFolders(config, { op: 'task', name: 'delve', task: 'test', run: ['dotnet', 'test'] });
  bad({ task: 'test', was: 'build' }, /already has a task called test/);
  assert.throws(() => editFolders(config, { op: 'untask', name: 'delve', task: 'nope' }), /no task "nope"/);
  assert.throws(() => editFolders(config, { op: 'rename-everything' }), /isn't something this agent does/);
  // A hand-written tasks block the page can't read: theirs to fix.
  writeFileSync(config, '{ "workspaces": { "a": { "path": "/a", "tasks": [] } } }');
  bad({ name: 'a' }, /"tasks" of folder a .* isn't \{ <name>: \{ run \} \}: fix it by hand/);
  assert.equal(readFileSync(config, 'utf8'), '{ "workspaces": { "a": { "path": "/a", "tasks": [] } } }');
});

test("a file it can't splice safely is left alone, and the error gives the line to write by hand", () => {
  const d = dir();
  const config = join(d, 'machine-agent.json');
  // Task z twice: JSON keeps the last, so cutting one text span wouldn't take it out.
  const twice = '{ "workspaces": { "a": { "path": "/a", "tasks": { "z": { "run": ["x"] }, "z": { "run": ["y"] } } } } }';
  writeFileSync(config, twice);
  assert.throws(
    () => editFolders(config, { op: 'untask', name: 'a', task: 'z' }),
    (err: Error) => err.message.includes('take out task z of folder a there by hand, taking out "workspaces" → "a" → "tasks" → "z"'),
  );
  assert.equal(readFileSync(config, 'utf8'), twice);
  assert.equal(existsSync(`${config}.bak`), false, 'nothing written, so no .bak either');
});

test('read folders, git_sync and the screenshots switch each change only their own key', () => {
  const d = dir('assets', 'shared');
  const config = join(d, 'machine-agent.json');
  writeFileSync(config, HAND);
  editFolders(config, { op: 'read', name: 'delve', path: join(d, 'assets') });
  editFolders(config, { op: 'read', name: 'delve', path: join(d, 'shared') });
  assert.equal(readFileSync(config, 'utf8'), HAND.replace('"run": ["dotnet", "build"] } } }', `"run": ["dotnet", "build"] } }, "read": [${JSON.stringify(join(d, 'assets'))}, ${JSON.stringify(join(d, 'shared'))}] }`));
  assert.throws(() => editFolders(config, { op: 'read', name: 'delve', path: join(d, 'shared') }), /already readable in delve/);
  assert.throws(() => editFolders(config, { op: 'read', name: 'delve', path: join(d, 'missing') }), /does not exist on this computer/);
  // Taken out by the path the page shows (the real one), even when written another way.
  editFolders(config, { op: 'read', name: 'delve', path: join(d, 'assets', '..', 'assets'), remove: true });
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).workspaces.delve.read, [join(d, 'shared')]);
  editFolders(config, { op: 'read', name: 'delve', path: join(d, 'shared'), remove: true });
  assert.equal(readFileSync(config, 'utf8'), HAND, 'the last one out takes "read" with it');
  assert.throws(() => editFolders(config, { op: 'read', name: 'delve', path: join(d, 'shared'), remove: true }), /isn't a read folder of delve/);

  // git_sync: off is written as false; on is the default, so the key goes.
  editFolders(config, { op: 'git_sync', name: 'vault', on: true });
  assert.equal(readFileSync(config, 'utf8'), HAND.replace(',\n            "git_sync": false', ''));
  editFolders(config, { op: 'git_sync', name: 'vault', on: false });
  assert.equal(readFileSync(config, 'utf8'), HAND);
  assert.throws(() => editFolders(config, { op: 'git_sync', name: 'vault', on: 'off' }), /on or off/);

  editFolders(config, { op: 'screenshots', on: false });
  assert.equal(readFileSync(config, 'utf8'), HAND.replace('\n    "screenshots": true,', ''));
  assert.equal(loadConfig(config).screenshots, false);
  editFolders(config, { op: 'screenshots', on: true });
  assert.equal(loadConfig(config).screenshots, true);
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')), { ...JSON.parse(HAND), screenshots: true });
});

test('spliceAt keeps a one-line file one line and a CRLF file CRLF, and a value already there is replaced in place', () => {
  assert.equal(spliceAt('{"a":1,"b":{"c":2}}', ['b', 'c'], 3), '{"a":1,"b":{"c":3}}');
  assert.equal(spliceAt('{"a":1}', ['b', 'c', 'd'], [1]), '{"a":1, "b": { "c": { "d": [1] } }}');
  assert.equal(spliceAt('{\r\n  "a": 1\r\n}\r\n', ['s'], true), '{\r\n  "a": 1,\r\n  "s": true\r\n}\r\n');
  assert.equal(spliceAt('{ "a": 1 }', ['x', 'y'], null), '{ "a": 1 }', 'nothing to take out');
  assert.equal(spliceAt('[1]', ['a'], 1), null);
});

// #2628: a server names the environment variables it needs, never their values.
test("a server's env names are read, edited through the server op, shown to the page, and a bad one is refused", () => {
  const d = dir();
  const config = join(d, 'machine-agent.json');
  writeFileSync(config, SERVERS.replace('"attach"] }', '"attach"], "note": "mine" }'));
  editFolders(config, { op: 'server', server: 'godot', run: ['uvx', 'godot-ai'], env: ['GODOT_TOKEN', 'API_KEY', 'API_KEY'] });
  const written = JSON.parse(readFileSync(config, 'utf8')).servers.godot;
  assert.deepEqual(written, { run: ['uvx', 'godot-ai'], note: 'mine', env: ['GODOT_TOKEN', 'API_KEY'] }, 'names once each, every other key kept');
  assert.deepEqual(loadConfig(config).servers.get('godot'), { run: ['uvx', 'godot-ai'], env: ['GODOT_TOKEN', 'API_KEY'] });
  assert.deepEqual(shownConfig(JSON.parse(readFileSync(config, 'utf8'))).servers, [{ name: 'godot', run: ['uvx', 'godot-ai'], env: ['GODOT_TOKEN', 'API_KEY'] }]);
  // Left out, env stays; an empty list takes the key out.
  editFolders(config, { op: 'server', server: 'godot', run: ['uvx', 'godot-ai'] });
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).servers.godot.env, ['GODOT_TOKEN', 'API_KEY']);
  editFolders(config, { op: 'server', server: 'godot', run: ['uvx', 'godot-ai'], env: [] });
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).servers.godot, { run: ['uvx', 'godot-ai'], note: 'mine' });
  // Something that is not a name (a value, say) is refused by the agent and by loadConfig, and nothing is written.
  const before = readFileSync(config, 'utf8');
  for (const env of [['TOKEN=sk-secret'], ['1BAD'], ['a b'], 'TOKEN', [5]]) assert.throws(() => editFolders(config, { op: 'server', server: 'godot', run: ['x'], env }), /names of the variables/);
  assert.equal(readFileSync(config, 'utf8'), before);
  writeFileSync(config, '{ "servers": { "s": { "run": ["x"], "env": ["TOKEN=sk-secret"] } } }');
  const loaded = loadConfig(config);
  assert.equal(loaded.servers.size, 0, 'a server whose env holds a value is not started');
  assert.match(loaded.problems.join('\n'), /server s: "env" must be a list of variable names/);
  assert.doesNotMatch(loaded.problems.join('\n'), /sk-secret/, 'a value is never repeated in a problem');
});

// #2472: servers, a task's hints and screen, and the jobs block, each from the page.
const SERVERS = `{
    "servers": {
        "godot": { "run": ["uvx", "godot-ai", "attach"] }
    },
    "workspaces": {
        "delve": { "path": "/w/delve", "tasks": { "build": { "run": ["make"], "hints": [{ "match": "locked", "say": "Close the editor" }] } } }
    },
    "jobs": { "dir": "/j", "folders": { "art": "/w/art" }, "max_disk_gb": 50, "gpu": true },
    "screen_lock": "/tmp/screen.lock"
}
`;

test('a server is added, changed, renamed and taken out as one entry: the rest of a hand-written file stays byte for byte', () => {
  const d = dir();
  const config = join(d, 'machine-agent.json');
  writeFileSync(config, SERVERS);
  editFolders(config, { op: 'server', server: 'blender', run: ['blender-mcp', '--port', '9876'] });
  const one = readFileSync(config, 'utf8');
  assert.equal(one, SERVERS.replace('"attach"] }\n', '"attach"] },\n        "blender": { "run": ["blender-mcp", "--port", "9876"] }\n'));
  assert.equal(readFileSync(`${config}.bak`, 'utf8'), SERVERS, 'the old text is kept beside it');
  // Changed in place, keeping a key of its own the page doesn't edit.
  writeFileSync(config, SERVERS.replace('"attach"] }', '"attach"], "note": "mine" }'));
  editFolders(config, { op: 'server', server: 'godot', run: ['uvx', 'godot-ai'] });
  assert.equal(readFileSync(config, 'utf8'), SERVERS.replace('"godot-ai", "attach"] }', '"godot-ai"], "note": "mine" }'));
  // Renamed: the old name goes, the new one keeps its own keys.
  editFolders(config, { op: 'server', server: 'godot.ai', was: 'godot', run: ['uvx', 'godot-ai'] });
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).servers, { 'godot.ai': { run: ['uvx', 'godot-ai'], note: 'mine' } });
  editFolders(config, { op: 'unserver', server: 'godot.ai' });
  assert.equal(readFileSync(config, 'utf8'), SERVERS.replace('"servers": {\n        "godot": { "run": ["uvx", "godot-ai", "attach"] }\n    }', '"servers": {}'));
  // A file with no servers yet gets the block; the agent reads what it wrote.
  writeFileSync(config, '{}');
  editFolders(config, { op: 'server', server: 'tool', run: ['node', 'tool.mjs'] });
  assert.deepEqual([...loadConfig(config).servers], [['tool', { run: ['node', 'tool.mjs'], env: [] }]]);
  // What the agent couldn't run as asked is refused, and nothing is written.
  writeFileSync(config, SERVERS);
  const bad = (ask: Record<string, unknown>, why: RegExp) => assert.throws(() => editFolders(config, { op: 'server', server: 'x', run: ['x'], ...ask }), why);
  bad({ run: 'npx thing' }, /the program and then its arguments/);
  bad({ run: [] }, /the program and then its arguments/);
  bad({ server: '-bad' }, /can't be a server's name/);
  bad({ server: 'godot', was: 'nope' }, /no server "nope"/);
  editFolders(config, { op: 'server', server: 'other', run: ['x'] });
  bad({ server: 'other', was: 'godot' }, /already a server called other/);
  assert.throws(() => editFolders(config, { op: 'unserver', server: 'nope' }), /no server "nope"/);
  writeFileSync(config, '{ "servers": [] }');
  bad({}, /"servers" in .* isn't \{ <name>: \{ run \} \}: fix it by hand first/);
  assert.equal(readFileSync(config, 'utf8'), '{ "servers": [] }');
  // A key written twice can't be taken out safely (JSON keeps the last): refused with the line to write by hand.
  const twice = '{ "servers": { "godot": { "run": ["a"] }, "godot": { "run": ["b"] } }, "jobs": { "dir": "/j", "gpu": true, "gpu": true } }';
  writeFileSync(config, twice);
  assert.throws(() => editFolders(config, { op: 'unserver', server: 'godot' }), /a key twice\?\): .*there by hand, taking out "servers" → "godot"/);
  assert.throws(() => editFolders(config, { op: 'jobs', gpu: false }), /a key twice\?\): .*there by hand, taking out "jobs" → "gpu"/);
  assert.equal(readFileSync(config, 'utf8'), twice);
});

test("a task's hints and screen switch are written with it, checked as the agent reads them, and left alone when not sent", () => {
  const d = dir();
  const config = join(d, 'machine-agent.json');
  writeFileSync(config, SERVERS);
  // Not sent: the hand-written hint stays.
  editFolders(config, { op: 'task', name: 'delve', task: 'build', run: ['make', 'all'] });
  assert.equal(readFileSync(config, 'utf8'), SERVERS.replace('"run": ["make"], "hints"', '"run": ["make", "all"], "hints"'));
  editFolders(config, {
    op: 'task',
    name: 'delve',
    task: 'build',
    run: ['make'],
    hints: [
      { exit: 3, say: 'Out of disk' },
      { match: 'locked|in use', say: 'Close the editor', exit: 1 },
    ],
    screen: false,
  });
  assert.equal(readFileSync(config, 'utf8'), SERVERS.replace('"hints": [{ "match": "locked", "say": "Close the editor" }] }', '"hints": [{ "exit": 3, "say": "Out of disk" }, { "exit": 1, "match": "locked|in use", "say": "Close the editor" }], "screen": false }'));
  // Screen back on is the default, so the key goes; no hints take them out.
  editFolders(config, { op: 'task', name: 'delve', task: 'build', run: ['make'], hints: [], screen: true });
  assert.equal(readFileSync(config, 'utf8'), SERVERS.replace(', "hints": [{ "match": "locked", "say": "Close the editor" }]', ''));
  const bad = (hints: unknown, why: RegExp) => assert.throws(() => editFolders(config, { op: 'task', name: 'delve', task: 'build', run: ['make'], hints }), why);
  bad([{ say: 'x' }], /an exit code or a pattern/);
  bad([{ exit: 1.5, say: 'x' }], /whole number/);
  bad([{ match: '(', say: 'x' }], /isn't a regular expression/);
  bad([{ exit: 1, say: 'two\nlines' }], /one line/);
  bad('x', /a list/);
  assert.throws(() => editFolders(config, { op: 'task', name: 'delve', task: 'build', run: ['make'], screen: 'no' }), /yes or no/);
  // What the page sees: the hints as written, and the screen switch.
  writeFileSync(config, SERVERS);
  rmSync(`${config}.bak`);
  const { config: shown } = editFolders(config, { op: 'config' });
  assert.deepEqual(shown, {
    servers: [{ name: 'godot', run: ['uvx', 'godot-ai', 'attach'] }],
    tasks: { delve: { build: { hints: [{ match: 'locked', say: 'Close the editor' }], screen: true } } },
    jobs: { dir: '/j', folders: { art: '/w/art' }, max_limit_h: null, max_disk_gb: 50, gpu: true },
    programs: [],
    screen_lock: '/tmp/screen.lock',
    hand: [],
  });
  assert.equal(readFileSync(config, 'utf8'), SERVERS, 'a look writes nothing');
  assert.equal(existsSync(`${config}.bak`), false);
  // A hint the page wrote is one the agent runs.
  writeFileSync(config, JSON.stringify({ workspaces: { here: { path: d } } }));
  editFolders(config, { op: 'task', name: 'here', task: 'build', run: ['make'], hints: [{ match: 'locked', say: 'Close it' }], screen: false });
  const t = loadConfig(config).workspaces.get('here')?.tasks.get('build');
  assert.deepEqual([t?.hints.map((x: { say: string }) => x.say), t?.hints[0].match.test('LOCKED'), t?.screen], [['Close it'], true, false]);
});

test("the jobs block's limits and folders each change only their own key; its dir and a missing block are Set up's", () => {
  const d = dir('renders', 'a,b');
  const config = join(d, 'machine-agent.json');
  writeFileSync(config, SERVERS);
  editFolders(config, { op: 'jobs', max_limit_h: 6, max_disk_gb: 50, gpu: true });
  assert.equal(readFileSync(config, 'utf8'), SERVERS.replace('"gpu": true }', '"gpu": true, "max_limit_h": 6 }'), 'only what changed: 50 GB and the GPU were already so');
  editFolders(config, { op: 'jobs', max_limit_h: null, max_disk_gb: 80, gpu: false });
  assert.equal(readFileSync(config, 'utf8'), SERVERS.replace('"max_disk_gb": 50, "gpu": true }', '"max_disk_gb": 80 }'), 'the default limit and GPU off take their keys out');
  editFolders(config, { op: 'jobs', folders: { art: '/w/art', renders: join(d, 'renders') } });
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).jobs.folders, { art: '/w/art', renders: join(d, 'renders') }, "a folder written before stays though it isn't there");
  editFolders(config, { op: 'jobs', folders: {} });
  assert.equal(readFileSync(config, 'utf8'), SERVERS.replace('{ "art": "/w/art" }', '{}').replace('"max_disk_gb": 50, "gpu": true }', '"max_disk_gb": 80 }'));
  const bad = (ask: Record<string, unknown>, why: RegExp) => assert.throws(() => editFolders(config, { op: 'jobs', ...ask }), why);
  bad({ max_limit_h: 49 }, /at most 48/);
  bad({ max_disk_gb: 0 }, /number of GB/);
  bad({ gpu: 'on' }, /on or off/);
  bad({ folders: { x: join(d, 'missing') } }, /Jobs folder x: .*does not exist on this computer/);
  bad({ folders: { x: join(d, 'a,b') } }, /has a comma/);
  bad({ folders: { 'no spaces': d } }, /can't be a jobs folder's name/);
  writeFileSync(config, '{ "jobs": { "dir": "\\\\\\\\wsl.localhost\\\\citadel-workers\\\\gpu", "distro": "citadel-workers", "max_disk_gb": 50 } }');
  bad({ folders: { r: join(d, 'renders') } }, /run in citadel-workers, which can't read Windows folders/);
  writeFileSync(config, '{}');
  bad({ max_disk_gb: 10 }, /Jobs aren't set up on this computer: the GPU role's Set up/);
  assert.equal(readFileSync(config, 'utf8'), '{}');
  // The agent reads the limits the page wrote.
  writeFileSync(config, JSON.stringify({ jobs: { dir: d, max_disk_gb: 20 } }, null, 2));
  editFolders(config, { op: 'jobs', max_limit_h: 3, gpu: true, folders: { renders: join(d, 'renders') } });
  const j = loadConfig(config).jobs;
  assert.deepEqual([j?.max_limit_h, j?.gpu, [...(j?.folders ?? [])]], [3, true, [['renders', join(d, 'renders')]]]);
});

test('a program is added, changed, renamed and taken out as one entry: the rest of a hand-written file stays byte for byte', () => {
  const d = dir('bin', 'Godot');
  const config = join(d, 'machine-agent.json');
  const exe = join(d, 'bin', 'blender.exe');
  writeFileSync(exe, '');
  writeFileSync(join(d, 'Godot', 'godot.exe'), '');
  writeFileSync(config, HAND);
  editFolders(config, { op: 'program', program: 'blender', path: exe, about: 'Blender', args: true });
  assert.equal(readFileSync(config, 'utf8'), HAND.replace('godot.exe" } }', `godot.exe" }, "blender": { "path": ${JSON.stringify(exe)}, "about": "Blender", "args": true } }`), 'a one-line block stays one line');
  assert.equal(readFileSync(`${config}.bak`, 'utf8'), HAND, 'the old text is kept beside it');
  // Changed in place, keeping a key of its own the page doesn't edit; a %VAR% is written as typed.
  const own = HAND.replace('godot.exe" }', 'godot.exe", "note": "mine" }');
  writeFileSync(config, own);
  editFolders(config, { op: 'program', program: 'godot', was: 'godot', path: '%GAMES%/Godot/godot.exe', args: false }, { GAMES: d });
  assert.equal(readFileSync(config, 'utf8'), own.replace('"C:\\\\Godot\\\\godot.exe", "note"', '"%GAMES%/Godot/godot.exe", "note"'));
  // Renamed: the old name goes, the new one keeps its own keys; taken out, the block stays as an empty one.
  editFolders(config, { op: 'program', program: 'godot.4', was: 'godot', path: exe, about: '' });
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).programs, { 'godot.4': { path: exe, note: 'mine' } });
  editFolders(config, { op: 'unprogram', program: 'godot.4' });
  assert.equal(readFileSync(config, 'utf8'), HAND.replace('{ "godot": { "path": "C:\\\\Godot\\\\godot.exe" } }', '{}'));
  // A file with no programs yet gets the block, and the agent's own list reads what it wrote.
  writeFileSync(config, '{}');
  const done = editFolders(config, { op: 'program', program: 'blender', path: exe, args: true });
  assert.deepEqual([...loadConfig(config).programs], [['blender', { name: 'blender', path: exe, about: '', args: true }]]);
  assert.deepEqual(done.config.programs, [{ name: 'blender', path: exe, about: '', args: true }], 'the page reads it back as written');
  // What loadPrograms would leave out, or startProgram couldn't start, is refused, and nothing is written.
  writeFileSync(config, HAND);
  const bad = (ask: Record<string, unknown>, why: RegExp, msg?: string) => assert.throws(() => editFolders(config, { op: 'program', program: 'x', path: exe, ...ask }, {}), why, msg);
  bad({ program: '-bad' }, /can't be a program's name/);
  bad({ program: 'a b' }, /can't be a program's name/);
  bad({ path: '' }, /full path/);
  bad({ path: 'blender.exe' }, /must be a full path/);
  bad({ path: '%NOPE%\\x.exe' }, /NOPE is not set on this computer/);
  bad({ about: 'two\nlines' }, /one line of at most 300/);
  bad({ args: 'yes' }, /yes or no/);
  bad({ program: 'godot', was: 'nope' }, /no program "nope"/);
  bad({ program: 'godot', was: 'x' }, /no program "x"/);
  editFolders(config, { op: 'program', program: 'other', path: exe });
  bad({ program: 'other', was: 'godot' }, /already a program called other/);
  bad({ program: 'other' }, /already a program called other/, 'a new one never replaces one there (two people adding at once)');
  assert.throws(() => editFolders(config, { op: 'unprogram', program: 'nope' }), /no program "nope"/);
  writeFileSync(config, '{ "programs": [] }');
  bad({}, /"programs" in .* isn't \{ <name>: \{ path \} \}: fix it by hand first/);
  assert.equal(readFileSync(config, 'utf8'), '{ "programs": [] }');
  // One not installed yet can be listed (startProgram refuses it at start), and a name loadPrograms skips can still be
  // renamed or taken out from the card.
  writeFileSync(config, '{ "programs": { "old tool": { "path": "/a" }, "older": { "path": "/b" } } }');
  editFolders(config, { op: 'program', program: 'later', path: join(d, 'not-yet', 'tool.exe') });
  editFolders(config, { op: 'program', program: 'old-tool', was: 'old tool', path: '/a' });
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).programs, { older: { path: '/b' }, later: { path: join(d, 'not-yet', 'tool.exe') }, 'old-tool': { path: '/a' } });
  writeFileSync(config, '{ "programs": { "old tool": { "path": "/a" }, "nopath": {} } }');
  assert.deepEqual(
    editFolders(config, { op: 'unprogram', program: 'nopath' }).config.programs.map((p) => p.name),
    ['old tool'],
    'the card lists one the agent skips too, so it can go',
  );
  assert.deepEqual(shownConfig({ programs: { nopath: {}, arr: [1] } }).programs, [
    { name: 'nopath', path: '', about: '', args: false },
    { name: 'arr', path: '', about: '', args: false },
  ]);
  editFolders(config, { op: 'unprogram', program: 'old tool' });
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).programs, {});
  // A key written twice can't be taken out safely: refused with the line to write by hand.
  const twice = '{ "programs": { "godot": { "path": "/a" }, "godot": { "path": "/b" } } }';
  writeFileSync(config, twice);
  assert.throws(() => editFolders(config, { op: 'unprogram', program: 'godot' }), /a key twice\?\): .*there by hand, taking out "programs" → "godot"/);
  assert.equal(readFileSync(config, 'utf8'), twice);
});

test("a test box's screen lock is set and cleared as its own key, and refused where the agent couldn't take it", () => {
  const d = dir('locks');
  const config = join(d, 'machine-agent.json');
  const old = join(d, 'old.lock');
  const base = SERVERS.replace('"/tmp/screen.lock"', JSON.stringify(old));
  writeFileSync(config, base);
  const lock = join(d, 'locks', 'screen.lock');
  // Held, or waited for: moving it would leave the holder letting go of the new path.
  writeFileSync(old, '{}');
  assert.throws(() => editFolders(config, { op: 'screen_lock', path: lock }), /The screen is in use/);
  rmSync(old);
  mkdirSync(join(d, 'screen-line'));
  writeFileSync(join(d, 'screen-line', 't-1.json'), '{}');
  assert.throws(() => editFolders(config, { op: 'screen_lock', path: '' }), /The screen is in use .*1 waiting/);
  rmSync(join(d, 'screen-line', 't-1.json'));
  assert.equal(readFileSync(config, 'utf8'), base, 'nothing written');
  assert.throws(() => editFolders(config, { op: 'screen_lock', path: join(d, 'locks') }), /is a folder: the screen lock is a file in one/);
  editFolders(config, { op: 'screen_lock', path: lock });
  assert.equal(readFileSync(config, 'utf8'), base.replace(JSON.stringify(old), JSON.stringify(lock)), "the file needn't be there yet, only its folder");
  assert.equal(loadConfig(config).screenLock, lock, 'the agent takes the lock the page wrote');
  const cleared = editFolders(config, { op: 'screen_lock', path: '' });
  assert.equal(readFileSync(config, 'utf8'), SERVERS.replace(',\n    "screen_lock": "/tmp/screen.lock"', ''));
  assert.equal(cleared.config.screen_lock, null);
  // A file with none gets it at the end.
  writeFileSync(config, HAND);
  assert.equal(editFolders(config, { op: 'screen_lock', path: lock }).config.screen_lock, lock);
  assert.equal(readFileSync(config, 'utf8'), HAND.replace('godot.exe" } }\n', `godot.exe" } },\n    "screen_lock": ${JSON.stringify(lock)}\n`));
  assert.throws(() => editFolders(config, { op: 'screen_lock', path: join(d, 'nowhere', 'screen.lock') }), /The screen lock's folder: .*does not exist on this computer/);
  assert.throws(() => editFolders(config, { op: 'screen_lock', path: 'screen.lock' }), /must be a full path/);
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).screen_lock, lock, 'nothing written');
  // Clearing one that isn't there changes nothing.
  writeFileSync(config, '{}');
  editFolders(config, { op: 'screen_lock', path: '' });
  assert.equal(readFileSync(config, 'utf8'), '{}');
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });

test('suggestions are git repos in the usual places, leaving out the ones already there', () => {
  const home = dir('work/a', 'work/b', 'work/notgit', 'Projects/c', '.hidden/d');
  for (const r of ['work/a', 'work/b', 'Projects/c']) git(join(home, r), 'init', '-q');
  const paths = suggestFolders({ home, platform: 'linux', taken: [join(home, 'work', 'b')] });
  assert.deepEqual(paths.sort(), [join(home, 'Projects', 'c'), join(home, 'work', 'a')]);
});

/**
 * A stand-in git: its clone makes the folder, as the real one would, and fails as git does with no login when
 * FAKE_GIT_FAIL is set. FAKE_GIT_GO: the clone notes itself in <that>.log, then waits for that file.
 */
function fakeGit(home: string) {
  const fake = join(home, 'git');
  writeFileSync(
    fake,
    `#!/bin/sh\nif [ -n "$FAKE_GIT_FAIL" ]; then echo "fatal: could not read Username for 'https://github.com': terminal prompts disabled" >&2; exit 128; fi\nif [ "$3" = remote ]; then echo https://github.com/caraminden/peek-auras.git; exit 0; fi\n[ "$GIT_TERMINAL_PROMPT" = 0 ] || exit 3\nmkdir -p "$4"\nif [ -n "$FAKE_GIT_GO" ]; then echo "$1" >> "$FAKE_GIT_GO.log"; while [ ! -e "$FAKE_GIT_GO" ]; do sleep 0.05; done; fi\n`,
  );
  chmodSync(fake, 0o755);
  return fake;
}

test("a scheme's repo is cloned into ~/work, one already cloned is adopted, and a missing login says so", async () => {
  const home = dir();
  const config = join(home, 'agent', 'machine-agent.json');
  const fake = fakeGit(home);
  const url = 'https://github.com/caraminden/peek-auras.git';
  const got = await cloneFolder(config, { url }, { home, platform: 'linux', git: fake });
  assert.deepEqual(got, { name: 'peek-auras', path: join(home, 'work', 'peek-auras') });
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).workspaces, { 'peek-auras': { path: join(home, 'work', 'peek-auras') } });
  // Asked again: it's already a folder here, so nothing changes.
  assert.deepEqual(await cloneFolder(config, { url }, { home, platform: 'linux', git: fake }), { name: 'peek-auras', path: join(home, 'work', 'peek-auras'), had: true });
  // A real clone of the repo already in ~/work, not listed: added as it is.
  const there = join(home, 'work', 'mandate');
  mkdirSync(there, { recursive: true });
  git(there, 'init', '-q');
  git(there, 'remote', 'add', 'origin', 'git@github.com:caraminden/Mandate.git');
  // Nothing fetched yet, as a clone that was cut off leaves it: refused, and not listed.
  await assert.rejects(cloneFolder(config, { url: 'https://github.com/caraminden/mandate.git' }, { home, platform: 'linux' }), /mandate is a clone of caraminden\/mandate that isn't finished/);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(config, 'utf8')).workspaces), ['peek-auras']);
  git(there, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'one');
  // Fetched but still being checked out.
  writeFileSync(join(there, '.git', 'index.lock'), '');
  await assert.rejects(cloneFolder(config, { url: 'https://github.com/caraminden/mandate.git' }, { home, platform: 'linux' }), /isn't finished/);
  rmSync(join(there, '.git', 'index.lock'));
  assert.deepEqual(await cloneFolder(config, { url: 'https://github.com/caraminden/mandate.git' }, { home, platform: 'linux' }), { name: 'mandate', path: there, adopted: true });
  // Something else by that name: refused, and left alone.
  mkdirSync(join(home, 'work', 'cantrips'), { recursive: true });
  await assert.rejects(cloneFolder(config, { url: 'https://github.com/caraminden/cantrips' }, { home, platform: 'linux' }), /already there and isn't a clone of caraminden\/cantrips/);
  // Listed already, but a clone of someone else's repo of that name: refused too, not passed off as this one.
  await assert.rejects(cloneFolder(config, { url: 'https://github.com/someone/mandate.git' }, { home, platform: 'linux' }), /isn't a clone of someone\/mandate/);
  await assert.rejects(cloneFolder(config, { url: 'https://github.com/caraminden/twireader' }, { home, platform: 'linux', git: fake, env: { ...process.env, FAKE_GIT_FAIL: '1' } }), /no GitHub login that can read caraminden\/twireader/);
  await assert.rejects(cloneFolder(config, { url: 'file:///etc' }, { home, platform: 'linux', git: fake }), /isn't a GitHub repo's https address/);
  assert.equal(existsSync(join(home, 'work', 'twireader')), false);
  assert.match(cloneProblem('spawn git ENOENT', 'a/b'), /git isn't installed/);
  assert.equal(githubSlug('https://github.com/A/B.git'), 'a/b');
  assert.equal(githubSlug('https://github.com/a/..'), null, "a name of dots isn't a repo");
});

test('a clone asked again while the first one runs waits for it and gets its answer, even from a freshly downloaded module', async () => {
  const home = dir();
  const config = join(home, 'agent', 'machine-agent.json');
  const go = join(home, 'go');
  const opts = { home, platform: 'linux' as const, git: fakeGit(home), env: { ...process.env, FAKE_GIT_GO: go } };
  const url = 'https://github.com/caraminden/peek-auras.git';
  const first = cloneFolder(config, { url }, opts);
  await until('the first clone to run', () => existsSync(`${go}.log`));
  // The agent imports the module anew for each ask (takeModule).
  const again: { cloneFolder: typeof cloneFolder } = await import(`../public/machine-folders-agent.mjs?at=${Date.now()}`);
  const second = again.cloneFolder(config, { url }, opts);
  writeFileSync(go, '');
  const want = { name: 'peek-auras', path: join(home, 'work', 'peek-auras') };
  assert.deepEqual(await Promise.all([first, second]), [want, want]);
  assert.equal(readFileSync(`${go}.log`, 'utf8'), 'clone\n', 'git ran once');
});

test("an agent from before #2468 adds folders but isn't sent task edits", () => {
  const agent = (n: number) => ({ managed: true, configFile: '/c', report: { agent: n } });
  assert.deepEqual([tasksHere(agent(9)), tasksHere(agent(10)), tasksHere({ ...agent(10), configFile: null })], [false, true, false]);
});

test("an ask waits for its own machine's answer, and fails when the agent isn't there, goes, or says nothing", async () => {
  const sent: unknown[] = [];
  let online = true;
  const edits = new FolderEdits((machineId, msg) => (sent.push({ machineId, ...msg }), online));
  const asked = edits.ask(1, { op: 'add', path: '/p' });
  const { id } = sent[0] as { id: string };
  assert.equal(edits.answer(2, { id, ok: true }), false, "another machine can't answer it");
  assert.equal(edits.answer(1, { id, ok: true, name: 'p', path: '/p', paths: 'nope' }), true);
  assert.deepEqual(await asked, { ok: true, name: 'p', path: '/p' });
  const refused = edits.ask(1, { op: 'remove', name: 'x' });
  edits.answer(1, { id: (sent[1] as { id: string }).id, ok: false, error: 'There is no folder "x"' });
  assert.deepEqual(await refused, { ok: false, error: 'There is no folder "x"' });
  const gone = edits.ask(1, { op: 'suggest' });
  edits.dropped(1);
  assert.deepEqual(await gone, { ok: false, error: "the machine's agent disconnected", lost: true });
  assert.deepEqual(await edits.ask(1, { op: 'add', path: '/p' }, 20), { ok: false, error: "the machine's agent didn't answer within 0 seconds", lost: true });
  online = false;
  assert.deepEqual(await edits.ask(1, { op: 'add', path: '/p' }), { ok: false, error: "the machine's agent isn't connected", lost: true });
});

type Row = { id: number; name: string; workspaces: { name: string; path: string }[]; lend: { workspaces: string[] } | null; folders_here: boolean; tasks_here?: boolean; screenshots?: boolean; folder_clone: { state: string; repo: string; error: string | null } | null; managed: boolean | null };

let base = '';
before(async () => {
  srv = await bootServer({ root: join(root, 'srv'), env: {} });
  base = srv.base;
  procs.push(srv.proc);
});

test('its owner adds, clones and takes out folders from the page; the agent writes its file, and minions get no say', async () => {
  const s = srv!;
  const call = async (path: string, body?: unknown, method = 'GET') => ok(await s.call(path, body, method));
  mkdirSync(join(root, 'fakes'), { recursive: true });
  const { startMachineAgent } = machineFakes(join(root, 'fakes'), procs);
  const home = dir('repo-a', 'repo-b/.git');
  const config = join(home, 'agent', 'machine-agent.json');
  mkdirSync(join(home, 'agent'), { recursive: true });
  const kept = '{\n    "screenshots": true,\n    "programs": { "godot": { "path": "/opt/godot/godot" } }\n}\n';
  writeFileSync(config, kept);
  const { machine, token } = await call('/api/machines', { name: 'folders-pc' }, 'POST');
  // git on its PATH is the real one, but a clone waits for the test's word, so an add can be asked while one runs.
  const bin = join(home, 'bin');
  const go = join(home, 'clone-go');
  mkdirSync(bin);
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nif [ "$1" = clone ]; then while [ ! -e ${JSON.stringify(go)} ]; do sleep 0.1; done; mkdir -p "$4"; exit 0; fi\nexec ${JSON.stringify(realGit)} "$@"\n`);
  chmodSync(join(bin, 'git'), 0o755);
  startMachineAgent({ base, token, run: ['--config', config], env: { HOME: home, USERPROFILE: home, PATH: `${bin}:${process.env.PATH}` } });
  const row = async () => ((await call('/api/machines')) as Row[]).find((m) => m.id === machine.id)!;
  await until('the agent to report', async () => (await row()).folders_here);

  const hints = await call(`/api/machines/${machine.id}/folders/suggest`);
  assert.deepEqual(hints.paths, [join(home, 'repo-b')], 'the git repos it found');

  // A minion's folder card failed half way on this PC: what its owner now adds on the page isn't Citadel's to finish (#2793).
  const store = new Store(join(s.data, 'coordinator.db'));
  const adds = () => store.getSetting<Record<string, string[]>>('folder_adds');
  const scheme = store.createProject('Peek', null, machine.owner_id);
  const add = `${machine.id}:${scheme.id}`;
  store.setSetting('folder_adds', { [add]: [] });
  const added = await call(`/api/machines/${machine.id}/folders`, { path: join(home, 'repo-a') }, 'POST');
  assert.deepEqual([added.name, added.machine.workspaces.map((w: { name: string }) => w.name)], ['repo-a', ['repo-a']], 'the answer carries the row with the folder in it');
  assert.equal(readFileSync(config, 'utf8'), `${kept.slice(0, -3)},\n    "workspaces": {\n      "repo-a": { "path": ${JSON.stringify(join(home, 'repo-a'))} }\n    }\n}\n`, 'only the new entry is written');
  const refused = await s.call(`/api/machines/${machine.id}/folders`, { path: join(home, 'nowhere') }, 'POST');
  assert.equal(refused.status, 422);
  assert.match(String((refused.data as { error: string }).error), /does not exist on this computer/);
  assert.deepEqual(adds()?.[add], ['repo-a']);
  const ticket = store.createTicket({ project_id: scheme.id, kind: 'ticket', title: 'A minion', permission_mode: 'default', created_by: 'Cara' });
  const minion = await s.as({ token: agentToken(s.data, ticket.id) })(`/api/machines/${machine.id}/folders`, { path: join(home, 'repo-b') }, 'POST');
  assert.equal(minion.status, 403, "a minion can't add one");

  // Its tasks, read folders, git_sync and screenshots (#2468): each reaches the file through the agent, and the row shows it.
  const at = `/api/machines/${machine.id}/folders/repo-a`;
  assert.equal((await row()).tasks_here, true);
  const tasked = await call(`${at}/tasks/build`, { run: ['make', 'all'], about: 'Build it', args: true }, 'PUT');
  assert.deepEqual(tasked.machine.workspaces.find((w: { name: string }) => w.name === 'repo-a').tasks, [{ name: 'build', run: ['make', 'all'], about: 'Build it', args: true }]);
  assert.equal((await s.as({ token: agentToken(s.data, ticket.id) })(`${at}/tasks/evil`, { run: ['sh', '-c', 'x'] }, 'PUT')).status, 403, "a minion can't add a task");
  assert.equal((await s.call(`${at}/tasks/build`, { run: 'make all' }, 'PUT')).status, 400, 'a command is a list, not a line for a shell');
  const nowhere = await s.call(`/api/machines/${machine.id}/folders/nope/tasks/build`, { run: ['make'] }, 'PUT');
  assert.deepEqual([nowhere.status, (nowhere.data as { error: string }).error], [422, `There is no folder "nope" in ${config}`]);
  const read = await call(`${at}/read`, { path: join(home, 'repo-b') }, 'POST');
  assert.deepEqual(read.machine.workspaces.find((w: { name: string }) => w.name === 'repo-a').read, [join(home, 'repo-b')]);
  const synced = await call(at, { git_sync: false }, 'PATCH');
  assert.equal(synced.machine.workspaces.find((w: { name: string }) => w.name === 'repo-a').git_sync, false);
  assert.equal((await row()).screenshots, true);
  assert.equal((await call(`/api/machines/${machine.id}/screenshots`, { on: false }, 'PUT')).machine.screenshots, false);
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).workspaces['repo-a'], { path: join(home, 'repo-a'), tasks: { build: { run: ['make', 'all'], about: 'Build it', args: true } }, read: [join(home, 'repo-b')], git_sync: false });
  assert.ok(readFileSync(config, 'utf8').startsWith('{\n    "programs"'), 'the rest of the file as it was');
  // A person who neither owns it nor is an admin can't see it, let alone change what it runs.
  const made = await call('/api/people', { name: 'Dana' }, 'POST');
  const invited = await fetch(`${base}/api/invite/${made.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'Dana-password-1' }) });
  const dana = s.as({ cookie: invited.headers.get('set-cookie')!.split(';')[0] });
  for (const [path, body, method] of [
    [`${at}/tasks/evil`, { run: ['calc'] }, 'PUT'],
    [`${at}/tasks/build`, undefined, 'DELETE'],
    [`${at}/read`, { path: home }, 'POST'],
    [at, { git_sync: true }, 'PATCH'],
    [`/api/machines/${machine.id}/screenshots`, { on: true }, 'PUT'],
    [`/api/machines/${machine.id}/config`, undefined, 'GET'],
    [`/api/machines/${machine.id}/servers/evil`, { run: ['calc'] }, 'PUT'],
    [`/api/machines/${machine.id}/servers/evil`, undefined, 'DELETE'],
    [`/api/machines/${machine.id}/jobs-block`, { max_disk_gb: 1 }, 'PATCH'],
    [`/api/machines/${machine.id}/programs/evil`, { path: '/bin/sh' }, 'PUT'],
    [`/api/machines/${machine.id}/programs/godot`, undefined, 'DELETE'],
    [`/api/machines/${machine.id}/screen-lock`, { path: '/tmp/x.lock' }, 'PUT'],
  ] as const) {
    assert.equal((await dana(path, body, method)).status, 404, `${method} ${path} from someone else's account`);
  }
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(config, 'utf8')).workspaces['repo-a'].tasks), ['build'], 'nothing they asked was written');
  const untasked = await call(`${at}/tasks/build`, undefined, 'DELETE');
  assert.deepEqual(untasked.machine.workspaces.find((w: { name: string }) => w.name === 'repo-a').tasks, []);

  // Servers, a task's hints and screen, and the jobs block (#2472): each through the agent, and the page reads them back.
  const mt = `/api/machines/${machine.id}`;
  const shown = await call(`${mt}/config`);
  assert.deepEqual([shown.config.servers, shown.config.jobs, shown.config.programs, shown.config.screen_lock, shown.config.hand], [[], null, [{ name: 'godot', path: '/opt/godot/godot', about: '', args: false }], null, []], 'nothing is left a hand edit');
  const served = await call(`${mt}/servers/tool`, { run: ['node', 'tool.mjs', '--port', '0'] }, 'PUT');
  assert.deepEqual(served.config.servers, [{ name: 'tool', run: ['node', 'tool.mjs', '--port', '0'] }]);
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).servers, { tool: { run: ['node', 'tool.mjs', '--port', '0'] } });
  await until('the agent to say it has the server', async () => ((await row()) as Row & { found?: { name: string }[] }).found?.some((f) => f.name === 'tool'));
  await call(mt, { lend: { server: 'tool', workspaces: [] } }, 'PATCH');
  const renamed = await call(`${mt}/servers/tool-2`, { run: ['node', 'tool.mjs'], was: 'tool' }, 'PUT');
  assert.equal(renamed.machine.lend.server, 'tool-2', 'the tick follows its rename');
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).servers, { 'tool-2': { run: ['node', 'tool.mjs'] } });
  assert.equal((await s.call(`${mt}/servers/x`, { run: 'npx thing' }, 'PUT')).status, 400, 'a command is a list, not a line for a shell');
  assert.equal((await s.as({ token: agentToken(s.data, ticket.id) })(`${mt}/servers/evil`, { run: ['calc'] }, 'PUT')).status, 403, "a minion can't add a server");
  const unserved = await call(`${mt}/servers/tool-2`, undefined, 'DELETE');
  assert.deepEqual([unserved.machine.lend.server, unserved.config.servers], [null, []], 'taken out, and unticked');
  const hinted = await call(`${at}/tasks/build`, { run: ['make'], hints: [{ exit: 2, say: 'Run setup first' }], screen: false }, 'PUT');
  assert.deepEqual(hinted.config.tasks['repo-a'].build, { hints: [{ exit: 2, say: 'Run setup first' }], screen: false });
  assert.equal((await s.call(`${at}/tasks/build`, { run: ['make'], hints: [{ say: 'no condition' }] }, 'PUT')).status, 400);
  const noJobs = await s.call(`${mt}/jobs-block`, { max_disk_gb: 10 }, 'PATCH');
  assert.equal(noJobs.status, 422);
  assert.match(String((noJobs.data as { error: string }).error), /Jobs aren't set up on this computer/);
  const jobsDir = join(home, 'jobs');
  mkdirSync(jobsDir);
  writeFileSync(config, spliceAt(readFileSync(config, 'utf8'), ['jobs'], { dir: jobsDir, max_disk_gb: 20 })!);
  const limited = await call(`${mt}/jobs-block`, { max_limit_h: 4, folders: { renders: join(home, 'repo-b') } }, 'PATCH');
  assert.deepEqual(limited.config.jobs, { dir: jobsDir, folders: { renders: join(home, 'repo-b') }, max_limit_h: 4, max_disk_gb: 20, gpu: false });
  await until('the agent to offer jobs with the new limit', async () => ((await row()) as Row & { jobs?: { max_limit_h?: number } | null }).jobs?.max_limit_h === 4);
  const missing = await s.call(`${mt}/jobs-block`, { folders: { renders: join(home, 'repo-b'), gone: join(home, 'nowhere') } }, 'PATCH');
  assert.equal(missing.status, 422, "a folder that isn't there");
  writeFileSync(config, spliceAt(readFileSync(config, 'utf8'), ['jobs'], null)!);
  // Programs and a test box's screen lock (#2475): each through the agent, and its own list reads them back.
  const prog = join(home, 'repo-b', 'tool.sh');
  writeFileSync(prog, '');
  const programmed = await call(`${mt}/programs/tool`, { path: prog, about: 'A tool', args: true }, 'PUT');
  assert.deepEqual(
    programmed.config.programs.map((p: { name: string }) => p.name),
    ['godot', 'tool'],
  );
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).programs.tool, { path: prog, about: 'A tool', args: true });
  await until('the agent to list the program', async () => ((await row()) as Row & { programs?: { name: string }[] | null }).programs?.some((p) => p.name === 'tool'));
  const twice = await s.call(`${mt}/programs/tool`, { path: prog }, 'PUT');
  assert.equal(twice.status, 422, 'an add over one already there');
  assert.match(String((twice.data as { error: string }).error), /already a program called tool/);
  assert.equal((await call(`${mt}/programs/tool`, { path: join(home, 'not-yet', 'tool.sh'), was: 'tool' }, 'PUT')).config.programs[1].path, join(home, 'not-yet', 'tool.sh'), 'one not installed yet');
  const noSuch = await s.call(`${mt}/programs/a%20b`, undefined, 'DELETE');
  assert.equal(noSuch.status, 422, 'taking out any name reaches the agent, which says it is not there');
  assert.match(String((noSuch.data as { error: string }).error), /no program "a b"/);
  assert.equal((await s.call(`${mt}/programs/a%20b`, { path: prog }, 'PUT')).status, 400, 'a name the agent would leave out');
  assert.equal((await s.as({ token: agentToken(s.data, ticket.id) })(`${mt}/programs/evil`, { path: prog }, 'PUT')).status, 403, "a minion can't add a program");
  assert.deepEqual(
    (await call(`${mt}/programs/tool`, undefined, 'DELETE')).config.programs.map((p: { name: string }) => p.name),
    ['godot'],
  );
  const locked = await call(`${mt}/screen-lock`, { path: join(home, 'screen.lock') }, 'PUT');
  assert.equal(locked.config.screen_lock, join(home, 'screen.lock'));
  assert.equal((await call(`${mt}/screen-lock`, { path: '' }, 'PUT')).config.screen_lock, null);
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).screen_lock, undefined);

  // Ticked, then taken out: it is unticked too, and the folder itself stays.
  await call(`/api/machines/${machine.id}`, { lend: { server: null, workspaces: ['repo-a'] } }, 'PATCH');
  const removed = await call(`/api/machines/${machine.id}/folders/repo-a`, undefined, 'DELETE');
  assert.deepEqual([removed.machine.workspaces, removed.machine.lend.workspaces], [[], []]);
  assert.ok(existsSync(join(home, 'repo-a')));
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).workspaces, {});

  // A scheme's repo: one already cloned in ~/work is adopted with no network.
  // A scheme with no repo isn't dropped silently: the picker is told which and why.
  const before = await call(`/api/machines/${machine.id}/folders/suggest`);
  assert.deepEqual(before.schemes, []);
  assert.deepEqual(before.skipped, [{ id: scheme.id, name: 'Peek', why: 'it has no GitHub repo set' }]);
  store.setProjectUpstream(scheme.id, 'https://github.com/caraminden/peek-auras', null);
  const there = join(home, 'work', 'peek-auras');
  mkdirSync(there, { recursive: true });
  git(there, 'init', '-q');
  git(there, 'remote', 'add', 'origin', 'https://github.com/caraminden/peek-auras.git');
  git(there, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'one');
  const offered = await call(`/api/machines/${machine.id}/folders/suggest`);
  assert.deepEqual(
    offered.schemes.map((x: { repo: string }) => x.repo),
    ['caraminden/peek-auras'],
  );
  const started = await call(`/api/machines/${machine.id}/folders/clone`, { scheme: scheme.id }, 'POST');
  assert.ok(started.machine.folder_clone === null || started.machine.folder_clone.state === 'cloning');
  const cloned = await until('the clone to show as a folder', async () => {
    const r = await row();
    return r.workspaces.some((w) => w.name === 'peek-auras') && !r.folder_clone && r;
  });
  assert.equal(cloned.workspaces.find((w) => w.name === 'peek-auras')!.path, there);
  await until("the page's clone to count as its owner's", () => adds()?.[add]?.includes('peek-auras'));
  // A clone still running holds up nothing: an add is answered meanwhile, then the clone lands.
  const mandate = store.createProject('Mandate', null, machine.owner_id);
  store.setProjectUpstream(mandate.id, 'https://github.com/caraminden/mandate', null);
  await call(`/api/machines/${machine.id}/folders/clone`, { scheme: mandate.id }, 'POST');
  const during = await call(`/api/machines/${machine.id}/folders`, { path: join(home, 'repo-b') }, 'POST');
  assert.equal(during.name, 'repo-b');
  assert.equal((await row()).folder_clone?.state, 'cloning', 'the clone is still running');
  writeFileSync(go, '');
  await until('the slow clone to show as a folder', async () => (await row()).workspaces.some((w) => w.name === 'mandate'));
  const bad = await s.call(`/api/machines/${machine.id}/folders/clone`, { scheme: 999 }, 'POST');
  assert.equal(bad.status, 400);
  await call(`/api/machines/${machine.id}`, undefined, 'DELETE');
});
