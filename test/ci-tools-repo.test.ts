import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyRead, detectTools, lastRead, markPicked, RepoToolsReader, repoView } from '../src/ci-tools-repo.ts';
import { schemeTools, setSchemeTools } from '../src/ci-tools.ts';

// A scheme's CI tools read from its repo (Cara, 2026-12-01: "Can we autofill these based on what we know schemes need?").
const repo = (files: Record<string, string>) => detectTools(Object.keys(files), async (p) => files[p] ?? null);
const ids = async (files: Record<string, string>) => (await repo(files)).map((t) => t.id);
const memory = () => {
  const kept = new Map<string, unknown>();
  return { getSetting: <T>(k: string) => (kept.get(k) ?? null) as T | null, setSetting: (k: string, v: unknown) => void kept.set(k, v), deleteSetting: (k: string) => void kept.delete(k) };
};
const DELVE = {
  'project.godot': 'config/features=PackedStringArray("4.7", "C#")',
  'Game/Game.csproj': '<Project Sdk="Godot.NET.Sdk/4.7.2"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>',
  '.github/workflows/ci.yml': 'jobs:\n  perf:\n    runs-on: [self-hosted, delve-perf]\n    steps:\n      - run: ./gpu.ps1\n',
};

test('a Godot C# game with a perf job that asks for a GPU needs .NET 8, Godot and the GPU', async () => {
  const found = await repo(DELVE);
  assert.deepEqual(
    found.map((t) => t.id),
    ['dotnet-8', 'godot-4.7.2-mono', 'gpu'],
  );
  assert.match(found[0]!.why, /Game\.csproj targets net8/);
});

test('each marker finds its tool alone, and a repo with none finds none', async () => {
  assert.deepEqual(await ids({ 'global.json': '{"sdk":{"version":"8.0.100"}}' }), ['dotnet-8']);
  assert.deepEqual(await ids({ '.github/workflows/a.yml': 'with:\n  dotnet-version: 8.x' }), ['dotnet-8']);
  assert.deepEqual(await ids({ 'project.godot': 'config/features=PackedStringArray("4.7", "C#")' }), ['godot-4.7.2-mono']);
  assert.deepEqual(await ids({ 'project.godot': 'config/features=PackedStringArray("4.7")' }), [], 'GDScript-only Godot needs no .NET build');
  assert.deepEqual(await ids({ 'a.csproj': '<TargetFramework>net6.0</TargetFramework>' }), []);
  assert.deepEqual(await ids({ '.github/workflows/a.yml': '# ./gpu.ps1\njobs: {}' }), [], 'a comment is not a job');
  assert.deepEqual(await ids({ 'Cargo.toml': '[package]', 'src/main.rs': '' }), [], 'Rust needs MSVC without a pick');
});

test("an empty scheme is ticked from the repo, once; a person's pick, even an empty one, is never overwritten", () => {
  const found = [
    { id: 'dotnet-8' as const, why: 'x' },
    { id: 'gpu' as const, why: 'y' },
  ];
  const s = memory();
  assert.deepEqual(applyRead(s, 1, found), ['dotnet-8', 'gpu']);
  assert.deepEqual(schemeTools(s, 1), ['dotnet-8', 'gpu']);
  assert.equal(repoView(s, 1).filled, true);
  // a person unticks the GPU: the next read adds nothing back, it only offers it
  setSchemeTools(s, 1, ['dotnet-8']);
  markPicked(s, 1);
  assert.deepEqual(applyRead(s, 1, found), []);
  assert.deepEqual(schemeTools(s, 1), ['dotnet-8']);
  assert.deepEqual(
    repoView(s, 1).more.map((m) => m.id),
    ['gpu'],
  );
  // a person who cleared everything stays cleared
  const t = memory();
  setSchemeTools(t, 2, []);
  markPicked(t, 2);
  assert.deepEqual(applyRead(t, 2, found), []);
  assert.deepEqual(schemeTools(t, 2), []);
  assert.equal(repoView(t, 2).more.length, 2);
  // a scheme ticked by hand before this existed (a pick, no marker) is left alone too
  const u = memory();
  setSchemeTools(u, 3, ['dotnet-8']);
  assert.deepEqual(applyRead(u, 3, found), []);
  assert.deepEqual(schemeTools(u, 3), ['dotnet-8']);
});

test('the reader looks at most once per window and reads the scheme by its own id', async () => {
  const s = memory();
  let reads = 0;
  const r = new RepoToolsReader(s, async () => (reads++, [{ id: 'gpu', why: 'z' }]), 1000);
  await r.look({ id: 7, repo_dir: '/x' }, 5000);
  await r.look({ id: 7, repo_dir: '/x' }, 5500);
  await r.look({ id: 8, repo_dir: null }, 5500);
  assert.equal(reads, 1);
  assert.deepEqual(schemeTools(s, 7), ['gpu']);
  assert.equal(lastRead(s, 8), null);
  await r.look({ id: 7, repo_dir: '/x' }, 6500);
  assert.equal(reads, 2);
});
