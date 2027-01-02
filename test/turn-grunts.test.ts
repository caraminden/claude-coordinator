import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { Store } from '../src/db.ts';
import { fillGruntTokens, GRUNTS_FILLED_KEY } from '../src/grunt-fill.ts';
import { readGrunts } from '../src/grunts.ts';
import { projectSlug } from '../src/sessions.ts';

// A turn's Grunts, read from the session's subagents/ folder (#948): one row each, costed from the usage on their
// messages, which repeat per content block (dedupe by message id).
const root = mkdtempSync(join(tmpdir(), 'turn-grunts-'));
after(() => rmSync(root, { recursive: true, force: true }));
const cwd = '/work/ticket-1';
const session = 'aaaaaaaa-1111-2222-3333-444444444444';
const sub = join(root, 'projects', projectSlug(cwd), session, 'subagents');
mkdirSync(sub, { recursive: true });
const msg = (id: string, model: string, usage: object, effort?: string) => JSON.stringify({ type: 'assistant', requestId: 'req_' + id, ...(effort ? { effort } : {}), message: { id, model, usage } });
const grunt = (id: string, meta: object, lines: string[]) => {
  writeFileSync(join(sub, `agent-${id}.meta.json`), JSON.stringify(meta));
  writeFileSync(join(sub, `agent-${id}.jsonl`), lines.join('\n') + '\n');
};
// Sonnet is $2 in, $10 out, $0.1 cache read per million; cache writes cost 1.25x input.
grunt('a1', { agentType: 'Explore', description: 'Find usages', spawnDepth: 1, requestShape: 'foreground', finished: true }, [
  msg('m1', 'claude-sonnet-5-5', { input_tokens: 1000000, output_tokens: 0 }, 'medium'),
  msg('m1', 'claude-sonnet-5-5', { input_tokens: 1000000, output_tokens: 100000 }, 'medium'), // same message again: counts once
  msg('m2', 'claude-sonnet-5-5', { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 10000000, cache_creation_input_tokens: 400000 }, 'medium'),
]);
grunt('b2', { agentType: 'citadel:reviewer', description: 'Review', spawnDepth: 2, requestShape: 'background', effort: 'high', finished: true }, [msg('m3', 'claude-opus-5-5', { input_tokens: 500000, output_tokens: 50000 }, 'low')]);

test('one row per Grunt, with type, model, effort, calls, cost and shape', async () => {
  const rows = (await readGrunts(root, cwd, session)).sort((a, b) => a.agent_id.localeCompare(b.agent_id));
  assert.equal(rows.length, 2);
  const [a, b] = rows;
  assert.deepEqual([a.agent_type, a.model, a.effort, a.calls, a.request_shape, a.spawn_depth, a.description], ['Explore', 'claude-sonnet-5-5', 'medium', 2, 'foreground', 1, 'Find usages']);
  // m1: 1M in ($2) + 0.1M out ($1); m2: 10M read ($1) + 0.4M write at 1.25x ($1)
  assert.ok(Math.abs(a.cost_usd - 5) < 1e-9, String(a.cost_usd));
  // meta's effort wins over the transcript's; 0.5M in ($2) + 0.05M out ($1)
  assert.deepEqual([b.agent_type, b.model, b.effort, b.calls, b.request_shape], ['citadel:reviewer', 'claude-opus-5-5', 'high', 1, 'background']);
  assert.ok(Math.abs(b.cost_usd - 3) < 1e-9, String(b.cost_usd));
});

test('a session with no subagents folder, or one found under another working folder, still reads', async () => {
  assert.deepEqual(await readGrunts(root, cwd, 'bbbbbbbb-1111-2222-3333-444444444444'), []);
  assert.equal((await readGrunts(root, '/elsewhere/in/a/container', session)).length, 2);
});

test('the store keeps them under the turn, and a later read updates a Grunt instead of adding it', async () => {
  const store = new Store(join(root, 'c.db'));
  const p = store.createProject('P', null);
  const t = store.createTicket({ project_id: p.id, kind: 'ticket', title: 'T', permission_mode: 'default', created_by: 'x' });
  const turn = await store.recordTurn(t.id, { session_id: session, ended_at: 1, session_cost_usd: 1 });
  const rows = await readGrunts(root, cwd, session);
  store.recordGrunts(turn.id, rows);
  store.recordGrunts(
    turn.id + 1,
    rows.map((r) => ({ ...r, cost_usd: r.cost_usd + 1 })),
  );
  const got = store.db.prepare('SELECT turn_id, agent_id, cost_usd FROM turn_grunts ORDER BY agent_id').all() as { turn_id: number; agent_id: string; cost_usd: number }[];
  assert.equal(got.length, 2);
  assert.deepEqual(
    got.map((g) => g.turn_id),
    [turn.id, turn.id],
  );
  assert.ok(Math.abs(got[0].cost_usd - 6) < 1e-9);
});

const TOKENS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'] as const;
const tokensOf = (store: Store) => Object.fromEntries((store.db.prepare(`SELECT agent_id, ${TOKENS.join(', ')} FROM turn_grunts`).all() as ({ agent_id: string } & Record<(typeof TOKENS)[number], number | null>)[]).map((g) => [g.agent_id, TOKENS.map((f) => g[f])]));

test('tokens are summed once per message, a fork leaves out the parent message it opens with, and no message means unknown (#3254)', async () => {
  const s = '11111111-1111-2222-3333-444444444444';
  const dir = join(root, 'projects', projectSlug(cwd), s, 'subagents');
  mkdirSync(dir, { recursive: true });
  const put = (id: string, meta: object, lines: string[]) => (writeFileSync(join(dir, `agent-${id}.meta.json`), JSON.stringify(meta)), writeFileSync(join(dir, `agent-${id}.jsonl`), lines.join('\n')));
  const one = (id: string, usage: object, content: object[] = []) => JSON.stringify({ type: 'assistant', message: { id, model: 'claude-opus-5-6', usage, content } });
  const u = (i: number, o: number, r: number, w: number) => ({ input_tokens: i, output_tokens: o, cache_read_input_tokens: r, cache_creation_input_tokens: w });
  put('plain', {}, [one('m1', u(2, 1, 0, 50)), one('m1', u(2, 74, 0, 50)), one('m2', u(3, 6, 50, 5))]);
  // Real numbers from a fork run on 2027-01-01: result.modelUsage less result.usage was 6, 67, 47956, 565.
  put('fork', { agentType: 'fork', toolUseId: 'toolu_1' }, [one('p', u(2, 17, 21783, 1941), [{ type: 'tool_use', id: 'toolu_1' }]), one('f1', u(4, 49, 23724, 508), [{ type: 'tool_use', id: 'toolu_2' }]), one('f2', u(2, 18, 24232, 57))]);
  put('empty', {}, []);
  const rows = Object.fromEntries((await readGrunts(root, cwd, s)).map((r) => [r.agent_id, TOKENS.map((f) => r[f])]));
  assert.deepEqual(rows, { plain: [5, 80, 50, 55], fork: [6, 67, 47956, 565], empty: [null, null, null, null] });
});

test('a later read refreshes the tokens, and one that finds nothing keeps them (#3254)', async () => {
  const store = new Store(join(root, 'refresh.db'));
  const p = store.createProject('P', null);
  const t = store.createTicket({ project_id: p.id, kind: 'ticket', title: 'T', permission_mode: 'default', created_by: 'x' });
  const turn = await store.recordTurn(t.id, { session_id: session, ended_at: 1, session_cost_usd: 1 });
  const [a] = (await readGrunts(root, cwd, session)).filter((g) => g.agent_id === 'a1');
  store.recordGrunts(turn.id, [a]);
  assert.deepEqual(tokensOf(store), { a1: [1000000, 100000, 10000000, 400000] });
  store.recordGrunts(turn.id, [{ ...a, output_tokens: 300000 }]);
  assert.deepEqual(tokensOf(store), { a1: [1000000, 300000, 10000000, 400000] });
  store.recordGrunts(turn.id, [{ ...a, input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null }]);
  assert.deepEqual(tokensOf(store), { a1: [1000000, 300000, 10000000, 400000] });
});

test('past Grunts are filled from a transcript on disk or a stored session, the rest stay unknown, and it runs once (#3254)', async () => {
  const home = join(root, 'fill');
  mkdirSync(home);
  const store = new Store(join(home, 'coordinator.db'));
  const p = store.createProject('P', null);
  const t = store.createTicket({ project_id: p.id, kind: 'ticket', title: 'T', permission_mode: 'default', created_by: 'x' });
  const turn = await store.recordTurn(t.id, { session_id: session, ended_at: 1, session_cost_usd: 1 });
  const none = { input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null };
  const [a] = (await readGrunts(root, cwd, session)).filter((g) => g.agent_id === 'a1');
  const old = (id: string, calls: number) => ({ ...a, ...none, agent_id: id, calls });
  // a1 and b2 are on disk, but b2's file holds fewer calls than its row saw; s3 is only in state.db; gone is nowhere; known has its tokens.
  store.recordGrunts(turn.id, [old('a1', 2), old('b2', 9), old('s3', 1), old('gone', 4), { ...a, agent_id: 'known', input_tokens: 7 }]);
  const gz = (s: string) => gzipSync(Buffer.from(s));
  store.putClaudeState({ path: `projects/x/${session}/subagents/agent-s3.jsonl`, project_id: p.id, ticket_id: t.id, size: 1, mtime: 1, data: gz(msg('m9', 'claude-opus-5-6', { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 })) });
  const want = { a1: [1000000, 100000, 10000000, 400000], b2: [null, null, null, null], s3: [1, 2, 3, 4], gone: [null, null, null, null], known: [7, 100000, 10000000, 400000] };
  await fillGruntTokens(store, [root, root, join(root, 'no-such-folder')]);
  assert.deepEqual(tokensOf(store), want);
  const { at, ...done } = store.getSetting<Record<string, number>>(GRUNTS_FILLED_KEY)!;
  assert.ok(at > 0);
  assert.deepEqual(done, { empty: 4, seen: 3, filled: 2 });
  await fillGruntTokens(store, [root]);
  assert.equal(store.getSetting<Record<string, number>>(GRUNTS_FILLED_KEY)!.at, at, 'a second boot does not run it again');
});
