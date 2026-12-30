// Citadel a year from now, for "does this page still open?" (#3110): `citadel-dev-copy seed year`. Counted on live on
// 2026-12-29, 63 days in, and multiplied by GROWTH = (63 + 365) / 63. Written as raw rows in one transaction, so it takes
// seconds; the words are filler, the shapes and sizes are live's. The chats: a Taskmaster's, a long minion's, one with an
// old card waiting, one whose newest turn is a single long one, and one holding huge messages.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from '../src/db.ts';
import { projectSharedDir } from '../src/workspace.ts';
import { projectSlug } from '../src/sessions.ts';
import { chat, minion, route, taskmaster, type SeedCtx } from './dev-seeds.ts';

const SCALE = Number(process.env.SEED_SCALE ?? 1); // a smaller year, for the test that runs every seed
const FLOOR = Number(process.env.SEED_FLOOR ?? 0); // at least this many of everything, for test/list-bounds.test.ts
const GROWTH = 6.8 * SCALE;
const DAY = 86_400_000;
const live = (n: number) => Math.max(FLOOR, Math.round(n * GROWTH));
const scaled = (n: number) => Math.max(FLOOR, Math.ceil(n * SCALE)); // a size picked for the test chats, not counted on live
const WORDS = 'the ship page reads every minion once and keeps what it drew so a later look costs nothing while a card waits for an answer from people'.split(' ');
const words = (n: number, at = 0) => Array.from({ length: n }, (_, i) => WORDS[(at + i * 7) % WORDS.length]).join(' ');
const pick = <T>(xs: T[], i: number) => xs[i % xs.length];

/** `n` rows into `table`, `row(i)` giving each one's columns. */
function fill(store: Store, table: string, n: number, row: (i: number) => Record<string, string | number | null>) {
  const cols = Object.keys(row(0));
  const add = store.db.prepare(`INSERT OR IGNORE INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
  for (let i = 0; i < n; i++) add.run(...Object.values(row(i)));
}

/** A chat's turns, `events` long in all, `perTurn` in each: a message, tool calls with results, a reply, and the turn's end. */
function turns(c: SeedCtx, ticket: number, events: number, perTurn: number) {
  const add = c.store.db.prepare('INSERT INTO events (ticket_id, kind, data, created_at) VALUES (?, ?, ?, ?)');
  const start = Date.now() - events * 9000;
  const claude = (data: object) => JSON.stringify(data);
  for (let i = 0; i < events; i++) {
    const at = start + i * 9000;
    const k = i % perTurn;
    if (k === 0) add.run(ticket, 'user_message', JSON.stringify({ author: 'Cara', text: words(40, i) }), at);
    else if (k === perTurn - 1) add.run(ticket, 'claude', claude({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', session_id: `y-${ticket}`, total_cost_usd: 0.4, duration_ms: 90_000 }), at);
    else if (k % 8 === 7) add.run(ticket, 'claude', claude({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `**Step ${i}.** ${words(60, i)}\n\n- \`${words(3, i)}\`\n- ${words(12, i)}` }] } }), at);
    else if (k % 2) add.run(ticket, 'claude', claude({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: `y${ticket}_${i}`, name: 'Bash', input: { command: `rg -n ${words(6, i)}`, description: words(5, i) } }] } }), at);
    else add.run(ticket, 'claude', claude({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `y${ticket}_${i - 1}`, content: words(150, i) }] } }), at);
  }
}

/** Every page and chat to open, by name, printed by the seed as JSON for a measuring script. */
function seedYear(c: SeedCtx): Record<string, string> {
  const { store } = c;
  const now = Date.now();
  const p = c.project.id;
  const past = (i: number, n: number) => now - Math.round(((n - i) / n) * 365 * DAY); // oldest first, evenly over a year
  const me = store.listUsers()[0];
  const tm = taskmaster(c);
  const others = Array.from({ length: 11 }, (_, i) => store.listProjects().find((x) => x.name === `Scheme ${i + 1}`) ?? store.createProject(`Scheme ${i + 1}`, null, me.id));
  for (const o of others) {
    store.setProjectSettings(o.id, { onboarding: 'skipped' });
    store.addMember(o.id, me.id);
  }
  const chats: Record<string, string> = {};
  store.db.exec('BEGIN');
  const base = Number((store.db.prepare('SELECT MAX(id) AS n FROM tickets').get() as { n: number }).n) + 1;
  const mine = live(3103);
  const rest = live(3153);
  const total = mine + rest;
  const OPEN = 90;
  const project = (i: number) => (i < mine ? p : others[i % others.length].id);
  const number = (i: number) => base + 1000 + i; // past every number there, so a second seed adds its own
  const order = (i: number) => (i < mine ? past(i, mine) : past(i - mine, rest));
  fill(store, 'tickets', total, (i) => {
    const open = (i < mine && i >= mine - OPEN) || i >= total - 200;
    return {
      id: base + i,
      project_id: project(i),
      kind: 'ticket',
      title: `${words(5, i)} ${i}`,
      status: open ? 'idle' : 'closed',
      cwd: join(c.dataDir, 'none'),
      branch: `ticket/${number(i)}-year`,
      permission_mode: 'bypassPermissions',
      created_by: pick([c.who, 'Taskmaster', 'Josh'], i),
      created_at: order(i),
      updated_at: order(i) + 3_600_000,
      closed_at: open ? null : order(i) + 3_600_000,
      number: number(i),
      state: open ? pick(['ready', 'parked', null, null], i) : null,
      note: words(8, i),
      model: 'claude-opus-5-6',
      effort: 'medium',
      last_model: 'claude-opus-5-6',
      person_id: me.id,
    }; // prettier-ignore
  });
  const keys = new Map((store.db.prepare('SELECT id, key FROM property_keys').all() as { id: number; key: string }[]).map((k) => [k.key, k.id]));
  for (const [key, values] of Object.entries({ type: ['bug', 'feature', 'research', 'chore'], stage: ['done', 'done', 'in-progress'], requestedBy: [c.who, 'Josh'], assigned: [c.who], effortName: Array.from({ length: 60 }, (_, i) => `Effort ${i}`) }))
    fill(store, 'properties', total, (i) => ({ target_type: 'minion', target_id: base + i, key_id: keys.get(key)!, value: pick(values, i), set_by: c.who, set_at: order(i) }));
  // Each minion's chat, short: what the lists, the search and Home read of it.
  const event = store.db.prepare('INSERT INTO events (ticket_id, kind, data, created_at) VALUES (?, ?, ?, ?)');
  for (let i = 0; i < total; i++) {
    event.run(base + i, 'user_message', JSON.stringify({ author: 'Taskmaster', text: words(30, i) }), order(i));
    event.run(base + i, 'note', JSON.stringify({ text: `Shipped ${(i + 4096).toString(16)} "${words(5, i)}". Risk low. Live now.` }), order(i) + 1000);
  }
  const anyTicket = (i: number, n: number) => base + Math.floor((i / n) * mine);
  const n = { turns: live(27657), releases: live(1882), ideas: live(1882), lessons: live(3295), health: live(4239), runs: live(959), fates: live(5967), numbers: live(1980), flakes: live(787), sched: live(18357), files: live(625), artifacts: live(88), deploys: live(2025) };
  fill(store, 'turns', n.turns, (i) => ({ ticket_id: base + Math.floor((i / n.turns) * total), session_id: `y${i}`, ended_at: past(i, n.turns), cost_usd: 0.6, session_cost_usd: 0.6, duration_ms: 240_000, input_tokens: 40, output_tokens: 4000, cache_read_tokens: 900_000, cache_write_tokens: 40_000, payer: me.id }));
  store.db.exec(`INSERT OR IGNORE INTO turn_models (turn_id, model, cost_usd, session_cost_usd) SELECT id, 'claude-opus-5-6', cost_usd, session_cost_usd FROM turns WHERE session_id LIKE 'y%'`);
  fill(store, 'releases', n.releases, (i) => ({
    project_id: p,
    target: pick(['citadel-server', 'citadel-server', 'main', 'ci:windows:release'], i),
    version: (i + 1048576).toString(16).padEnd(40, '0'),
    changes: JSON.stringify(
      [0, 1].map((k) => ({ ticketId: anyTicket(i, n.releases) + k, number: number(Math.floor((i / n.releases) * mine) + k), title: words(6, i + k), stages: { line: past(i, n.releases) - 900_000, rebase: past(i, n.releases) - 800_000, test: past(i, n.releases) - 700_000, deploy: past(i, n.releases) - 90_000 } })),
    ),
    started_at: past(i, n.releases) - 900_000,
    live_at: past(i, n.releases),
    outcome: i % 23 ? 'live' : 'failed',
    stages: '{"line":100,"rebase":18,"test":600,"deploy":88}',
  })); // prettier-ignore
  fill(store, 'ideas', n.ideas, (i) => ({
    project_id: p,
    page: `/home/x/mockups/page-${i % 900}.html`,
    card: `${'ABCDEFGH'[i % 8]}${i}`,
    collection: 'picks',
    title: words(6, i),
    source_number: number(i % mine),
    pick: pick(['go', 'later', 'skip'], i),
    pick_label: pick(['Build it', 'Later', 'Cut'], i),
    decided_by: 'Cara',
    words: words(12, i),
    decided_at: past(i, n.ideas),
    handoff: null,
    ticket_id: i % 3 ? null : base + (i % mine),
    number: i % 3 ? null : number(i % mine),
    status: pick(['built', 'built', 'built', 'picked', 'proposed', 'started', 'later', 'skipped'], i),
    created_at: past(i, n.ideas),
    updated_at: past(i, n.ideas),
  })); // prettier-ignore
  fill(store, 'ship_lessons', n.lessons, (i) => ({ project_id: p, ticket_id: base + (i % mine), number: number(i % mine), lines: words(40, i), files: '["src/db.ts"]', at: past(i, n.lessons) }));
  fill(store, 'health_events', n.health, (i) => ({ kind: pick(['loop-lag', 'db-read-stale', 'loop-lag-boot', 'boot', 'stop', 'live', 'reaped'], i), at: past(i, n.health), commit_sha: null, detail: `${900 + (i % 4000)}\n${words(6, i)}` }));
  fill(store, 'flake_events', n.flakes, (i) => ({ project_id: p, file: `test/${pick(WORDS, i)}-${i % 90}.test.ts`, at: past(i, n.flakes), ticket_id: base + (i % mine), source: 'land', detail: words(10, i), test_name: words(6, i), message: words(20, i), class: 'timing' }));
  fill(store, 'ci_numbers', n.numbers, (i) => ({ project_id: p, name: pick(['push-to-verdict', 'front-end-size', 'suite-time', 'boot-time'], i), value: 200 + (i % 90), unit: 's', workflow: 'tests.yml', run_id: i + 1, run_attempt: 1, sha: 'a'.repeat(40), ref: 'main', created_at: past(i, n.numbers) }));
  fill(store, 'ci_files', n.files, (i) => ({ project_id: p, workflow: 'windows.yml', run_id: i + 1, run_attempt: 1, sha: 'a'.repeat(40), ref: 'main', name: `build-${i}.zip`, kind: 'build', size: 4_000_000, sha256: 'b'.repeat(64), created_at: past(i, n.files) }));
  fill(store, 'card_fates', n.fates, (i) => ({ card_id: 900_000_000 + i, ticket_id: base + (i % mine), result: 'answered', up_to: 1 }));
  fill(store, 'sched_jobs', n.sched, (i) => ({ kind: pick(['turn', 'heavy', 'ci'], i), key: `y${i}`, project_id: p, ticket_id: base + (i % mine), label: words(4, i), place: 'perigee', asked_at: past(i, n.sched), started_at: past(i, n.sched) + 9000, ended_at: past(i, n.sched) + 90_000, outcome: 'ok' }));
  fill(store, 'artifacts', n.artifacts, (i) => ({ project_id: p, ticket_id: base + (i % mine), path: `/home/x/report-${i}.md`, size: 40_000, mtime: past(i, n.artifacts), created_at: past(i, n.artifacts) }));
  const schedule = Number((store.db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS n FROM schedules').get() as { n: number }).n);
  const SCHEDULES = live(32);
  fill(store, 'schedules', SCHEDULES, (i) => ({ id: schedule + i, project_id: p, name: words(4, i), cron: '0 9 * * 1', brief: words(200, i), next_run_at: now + DAY * (1 + (i % 7)), last_run_at: now - DAY, created_by: c.who, created_at: past(i, SCHEDULES) }));
  fill(store, 'schedule_runs', n.runs, (i) => ({ schedule_id: schedule + (i % SCHEDULES), at: past(i, n.runs), ticket_id: base + (i % mine) }));

  // The chats.
  turns(c, tm.id, live(59_297), 40);
  chats.taskmaster = `#/p/${p}`;
  store.db.exec('COMMIT');
  const long = minion(c, 'A minion with a year of turns');
  const card = minion(c, 'A card waiting under 900 newer events');
  const oneTurn = minion(c, 'One turn of 12,000 events');
  const huge = minion(c, 'Huge messages');
  const said = minion(c, 'One turn of 3,000 replies');
  store.db.exec('BEGIN');
  turns(c, long.id, scaled(60_000), 60);
  turns(c, card.id, 400, 40);
  store.addEvent(card.id, 'question', { id: 'year-card', questions: [{ question: 'Which one?', header: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }] });
  turns(c, card.id, 900, 30);
  turns(c, oneTurn.id, scaled(12_000), scaled(12_000));
  const s = chat(c, said, scaled(3000));
  s.asked('Say each step.');
  for (let i = 0; i < scaled(3000); i++) s.said(`**${i}.** ${words(30, i)}`);
  s.done('Done.');
  const h = chat(c, huge, 20);
  h.asked(`Here is the log:\n\`\`\`\n${Array.from({ length: scaled(20_000) }, (_, i) => `${i} ${words(8, i)}`).join('\n')}\n\`\`\``);
  h.said(`| a | b | c |\n|---|---|---|\n${Array.from({ length: scaled(5000) }, (_, i) => `| ${i} | ${words(4, i)} | \`${words(2, i)}\` |`).join('\n')}`);
  h.said(Array.from({ length: scaled(4000) }, (_, i) => `- **${i}** ${words(12, i)}`).join('\n'));
  h.call('Bash', { command: 'cat big.log' }, Array.from({ length: scaled(30_000) }, (_, i) => `${i} ${words(8, i)}`).join('\n'));
  h.done('Done.');
  store.db.exec('COMMIT');
  Object.assign(chats, { long: route(c, long), card: route(c, card), oneTurn: route(c, oneTurn), said: route(c, said), huge: route(c, huge) });

  // The minions' memory folder: live's 58 notes, grown.
  const repo = join(c.dataDir, 'seeded-repo');
  const notes = join(c.dataDir, 'claude', 'projects', projectSlug(repo), 'memory');
  for (const d of [repo, notes]) mkdirSync(d, { recursive: true });
  store.setProjectRepoDir(p, repo);
  for (let i = 0; i < live(58); i++) writeFileSync(join(notes, `note-${i}.md`), `---\nname: note-${i}\ndescription: ${words(8, i)}\nmetadata:\n  type: ${pick(['feedback', 'project', 'reference', 'user'], i)}\n---\n\n${words(120, i)}\n`);
  writeFileSync(join(notes, 'MEMORY.md'), Array.from({ length: live(58) }, (_, i) => `- [Note ${i}](note-${i}.md) — ${words(6, i)}`).join('\n'));

  const shared = projectSharedDir(c.dataDir, p);
  for (const [folder, count] of [
    ['handoffs', 1136],
    ['mockups', 673],
    ['reports', 2152],
    ['retro-log', 1598],
  ] as const) {
    mkdirSync(join(shared, folder), { recursive: true });
    for (let i = 0; i < live(count); i++) writeFileSync(join(shared, folder, `${folder}-${i}.md`), `# ${words(5, i)}\n\n${words(40, i)}\n`);
  }
  return chats;
}

export const yearSeed: { about: string; seed: (c: SeedCtx) => string } = {
  about: 'Citadel a year from now (#3110): 42,000 minions, 400,000 events in the Taskmaster chat, a year of ships, ideas, turns and shared files, and chats with one huge turn or message, for measuring what a page costs then. About ten seconds',
  seed: (c) => `#/p/${c.project.id} (chats: ${JSON.stringify(seedYear(c))})`,
};
