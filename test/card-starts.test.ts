import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { leftForPeople } from '../src/card-starts.ts';
import type { Project, Ticket } from '../src/db.ts';
import type { CabalRow } from '../src/db/cabals.ts';
import { agentToken, bootServer, mintedAgentToken, until } from './helpers.ts';
import { json } from './typed.ts';

// A pick on a card starts the minion (#2050; Josh, 2026-11-25, picked "Start" on #2031's page; docs/adr/0038): an option's
// `start` makes the minion when a person picks it plainly, with no Taskmaster turn, as that person's, child of the card's owner.

type Ev = { id: number; kind: string; data: string };
type Row = { id: number; number: number; title: string; parent: number | null; person_id: number | null; model: string; effort: string; project_id: number };
type Held = { items: { text: string }[] } | null;

/** The answer message to card `id`, among a chat's events (other messages may come after it). */
const answerTo = (events: Ev[], id: string) => events.find((e) => e.kind === 'user_message' && JSON.parse(e.data).answer?.questionId === id)?.data ?? '';

test("a plain pick of a start option starts that minion as the picker's; a typed note, a used or a gone handoff starts nothing", async () => {
  const s = await bootServer();
  try {
    const { data: p } = await s.call('/api/projects', { name: 'Delve' }); // any scheme but Citadel's
    // A second member picks, so the new minion's login is shown to be the picker's, not the card owner's person's.
    const made = (await s.call('/api/people', { name: 'Josh' })).data;
    const res = await fetch(`${s.base}/api/invite/${made.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'a-long-password' }) });
    const josh = { id: made.person.id as number, cookie: res.headers.get('set-cookie')!.split(';')[0] };
    assert.equal((await s.call(`/api/projects/${p.id}/members`, { person: josh.id })).status, 200);
    const asJosh = (path: string, body: object) => fetch(`${s.base}${path}`, { method: 'POST', headers: { Cookie: josh.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);

    const { data: owner } = await s.call(`/api/projects/${p.id}/tickets`, { title: 'Ideas', message: 'Find ideas.', model: 'claude-sonnet-5-5', effort: 'medium' });
    await mintedAgentToken(s.data, owner.id); // its first turn (it ends at once: there is no Claude here)
    // A wake starts a turn, which mints a new token: post once that turn is over, with the token it left.
    const asOwner = async (path: string, body: object) => {
      await until(`#${owner.number} idle`, async () => (await s.call(`/api/tickets/${owner.id}`)).data.ticket.status !== 'running');
      const r = await fetch(`${s.base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${agentToken(s.data, owner.id)}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, data: await json<{ id: string; error?: string }>(r) };
    };
    const handoffs = join(s.data, 'projects', String(p.id), 'shared', 'project', 'handoffs');
    mkdirSync(handoffs, { recursive: true });
    for (const n of ['a', 'b', 'c', 'd', 'my e']) writeFileSync(join(handoffs, `${n}.md`), `# Handoff ${n}\n\n## Goal\nDo ${n}.\n`);
    const card = (opts: object[], extra: object = {}) => asOwner(`/api/tickets/${owner.id}/questions`, { questions: [{ question: 'Which to start?', multiSelect: true, options: opts }], not_duplicate: true, ...extra });
    const opt = (n: string, start: object, recommended = false) => ({ label: `Start ${n}`, ...(recommended ? { recommended: true } : { why_not: 'Slower' }), start: { handoff: join(handoffs, `${n}.md`), title: `Do ${n}`, type: 'feature', ...start } });
    const none = { label: 'None of these', why_not: 'Slower' };
    const posted = async (opts: object[]) => {
      const r = await card(opts);
      assert.equal(r.status, 201, JSON.stringify(r.data));
      return r.data.id;
    };

    // Refused when posted: a missing handoff, a model or a tier off the table, a start on a ship card, a file outside the
    // shared folder, and a path with a space (the brief's readers end a path there).
    assert.equal((await card([{ ...opt('a', {}, true), start: { handoff: join(handoffs, 'gone.md'), title: 'x', type: 'feature' } }, none])).status, 400);
    assert.equal((await card([opt('a', { model: 'gpt-9' }, true), none])).status, 400);
    const tier = await card([opt('a', { model: 'claude-fable-5-2', effort: 'max' }, true), none]);
    assert.equal(tier.status, 400);
    assert.match(String(tier.data.error), /isn't a tier of the model table/);
    // No tier is on Fable, and a card never shows its option's model, so a click can't start one unseen (ADR 0055).
    assert.equal((await card([opt('a', { model: 'claude-fable-5-2', effort: 'medium' }, true), none])).status, 400);
    assert.equal((await card([opt('a', {}, true), none], { kind: 'ship' })).status, 400);
    assert.equal((await card([opt('a', { handoff: '/etc/passwd' }, true), none])).status, 400, 'only a file in the shared folder');
    assert.equal((await card([opt('my e', {}, true), none])).status, 400, 'no spaces in the path');

    // A set whose Done when names a route no rg -n line backs warns the poster, and still posts (#2401).
    writeFileSync(join(handoffs, 'r1.md'), '# R1\n\n## Done when\n- `/api/attention` lists it.\n');
    writeFileSync(join(handoffs, 'r2.md'), '# R2\n\n## Done when\n- The Resume button shows.\n\nrg -n "Resume" public/\n');
    const warned = await card([opt('r1', {}, true), opt('r2', {}), none]);
    assert.equal(warned.status, 201);
    assert.match(String((warned.data as { warning?: string }).warning), /handoffs\/r1\.md names a button/);
    assert.doesNotMatch(String((warned.data as { warning?: string }).warning), /r2\.md/);
    assert.equal((await asOwner(`/api/tickets/${owner.id}/settle`, { questionId: warned.data.id })).status, 200);

    // Handoffs naming one file of the scheme's own repo warn the poster (#3256); one used twice or a chain of `after` doesn't,
    // and a check that can't run never stops the card.
    const repo = join(s.data, 'delve-repo');
    const setRepo = (dir: string | null) => {
      const w = new DatabaseSync(join(s.data, 'coordinator.db'), { timeout: 30_000 });
      w.prepare('UPDATE projects SET repo_dir = ? WHERE id = ?').run(dir, p.id);
      w.close();
    };
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    mkdirSync(join(repo, 'src'));
    setRepo(repo);
    writeFileSync(join(repo, 'src', 'menu.js'), 'x\n');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo });
    git('add', 'src/menu.js');
    git('commit', '-qm', 'menu');
    for (const n of ['s1', 's2', 's3']) writeFileSync(join(handoffs, `${n}.md`), `# ${n}\n\nEdit src/menu.js.\n`);
    const warns = async (opts: object[], extra: object = {}) => {
      const r = await card(opts, extra);
      assert.equal(r.status, 201, JSON.stringify(r.data));
      assert.equal((await asOwner(`/api/tickets/${owner.id}/settle`, { questionId: r.data.id })).status, 200);
      return (r.data as { warning?: string }).warning ?? '';
    };
    assert.match(await warns([opt('s1', {}, true), opt('s2', {}), none]), /^ {2}src\/menu\.js: s1\.md, s2\.md$/m);
    assert.equal(await warns([opt('s1', {}, true), { ...opt('s1', { model: 'claude-sonnet-5-6', effort: 'medium' }), label: 'Start s1 on Sonnet' }, none]), '', 'one handoff, twice');
    assert.equal(await warns([], { questions: [{ question: 'Which one?', options: [opt('s1', {}, true), opt('s2', {}), none] }] }), '', 'either/or: only one starts');
    assert.equal(await warns([opt('s1', {}, true), opt('s2', { after: 'Start s1' }), opt('s3', { after: 'Start s2' }), none]), '', 'a chain is an order');
    assert.match(await warns([opt('s1', {}, true), opt('s2', { after: 'Start s1' }), { ...opt('s2', {}), label: 'Start s2 now' }, none]), /s1\.md, s2\.md$/m, 'also offered unchained');
    setRepo(join(s.data, 'no-such-repo'));
    assert.equal(await warns([opt('s1', {}, true), opt('s2', {}), none]), '', 'the check fails, the card posts');
    setRepo(null);

    // A plain pick, by Josh: both picked options start; the owner and the Taskmaster hear it as held mail. Its state try
    // (a person trying something) keeps it open (#2175).
    assert.equal((await s.call(`/api/tickets/${owner.id}`, { state: 'try' }, 'PATCH')).status, 200);
    const ok = await posted([opt('a', { model: 'claude-sonnet-5-6', effort: 'medium' }, true), opt('b', { handoff: 'handoffs/b.md' }), none]);
    assert.equal(await asJosh(`/api/tickets/${owner.id}/answer`, { questionId: ok, answers: [{ selected: ['Start a', 'Start b'] }] }), 202);
    const db = new DatabaseSync(join(s.data, 'coordinator.db'), { readOnly: true, timeout: 30_000 });
    try {
      const minion = (title: string) => db.prepare('SELECT * FROM tickets WHERE title = ? AND project_id = ?').get(title, p.id) as unknown as Row | undefined;
      const a = minion('Do a')!;
      const b = minion('Do b')!;
      assert.ok(a && b, 'both started');
      assert.equal(a.parent, owner.number, "the card's owner is its parent");
      assert.notEqual(minion('Ideas')!.person_id, josh.id, "the card's owner is someone else's");
      assert.equal(a.person_id, josh.id, 'it runs on the login of the person who picked');
      assert.deepEqual([a.model, a.effort], ['claude-sonnet-5-6', 'medium'], "the card's model");
      assert.deepEqual([b.model, b.effort], ['claude-opus-5-6', 'medium'], "left out: the table's pick for a feature");
      const brief = JSON.parse(((await s.call(`/api/tickets/${a.id}/events?after=0`)).data as Ev[]).find((e) => e.kind === 'user_message')!.data);
      assert.equal(brief.text, `Start from the handoff ${join(handoffs, 'a.md')}`);
      assert.equal(brief.author, 'Josh', 'its first turn is asked by the picker');
      const held = async (id: number) => ((await s.call(`/api/tickets/${id}`)).data.ticket.held_mail as Held)?.items ?? [];
      assert.ok(
        (await held(owner.id)).some((m) => m.text.includes(`Citadel started #${a.number} Do a`)),
        'the owner hears it as held mail',
      );
      assert.notEqual((await s.call(`/api/tickets/${owner.id}`)).data.ticket.status, 'closed', 'state try keeps it open');
      const events = (await s.call(`/api/tickets/${owner.id}/events?after=0`)).data as Ev[];
      assert.ok(
        events.some((e) => e.kind === 'note' && JSON.parse(e.data).text.includes(`#${a.number} Do a`)),
        'a note in its chat says what started',
      );
      const tm = (await s.call(`/api/projects/${p.id}`)).data.coordinator;
      assert.ok(
        (await held(tm.id)).some((m) => m.text.includes(`#${a.number} Do a`)),
        "the Taskmaster's held mail names what started",
      );
      // Each new minion's brief warnings ride in that line (#2994): handoff a has no "Leave alone". Read whole from the
      // chat: the held list clips it.
      const fyi = ((await s.call(`/api/tickets/${tm.id}/events?after=0`)).data as Ev[]).find((e) => e.kind === 'user_message' && e.data.includes('picked on #'))!;
      assert.match(JSON.parse(fyi.data).text, new RegExp(`\\n#${a.number} brief warnings: .*Leave alone.*\\n#${b.number} brief warnings: `));

      // The same handoff again, on a new card: refused, and the owner is woken with why.
      const again = await posted([opt('a', {}, true), none]);
      assert.equal(await asJosh(`/api/tickets/${owner.id}/answer`, { questionId: again, answers: [{ selected: ['Start a'] }] }), 202);
      assert.equal((db.prepare("SELECT count(*) AS n FROM tickets WHERE title = 'Do a'").get() as { n: number }).n, 1, 'no second minion from one handoff');
      assert.match(answerTo((await s.call(`/api/tickets/${owner.id}/events?after=0`)).data, again), /Not started: Do a: .*already started from .*ask your Taskmaster to start it/);

      // A handoff deleted after its card was posted: refused at the pick.
      const gone = await posted([opt('d', {}, true), none]);
      rmSync(join(handoffs, 'd.md'));
      assert.equal(await asJosh(`/api/tickets/${owner.id}/answer`, { questionId: gone, answers: [{ selected: ['Start d'] }] }), 202);
      assert.equal(minion('Do d'), undefined);
      assert.match(answerTo((await s.call(`/api/tickets/${owner.id}/events?after=0`)).data, gone), /Not started: Do d: .*does not exist/);

      // A typed note with the pick: nothing starts, the owner is woken as before.
      const noted = await posted([opt('c', {}, true), none]);
      assert.equal(await asJosh(`/api/tickets/${owner.id}/answer`, { questionId: noted, answers: [{ selected: ['Start c'], other: 'but only the first half' }] }), 202);
      assert.equal(minion('Do c'), undefined, 'a note may change the brief: nothing started');
      assert.match(answerTo((await s.call(`/api/tickets/${owner.id}/events?after=0`)).data, noted), /started nothing by itself/);
    } finally {
      db.close();
    }
  } finally {
    await s.stop();
  }
});

test("a card's options chain on each other: A first, B after A merged, C after A live; a start with no build joins none; a leader not picked starts the follower alone", async () => {
  const s = await bootServer();
  try {
    const { data: p } = await s.call('/api/projects', { name: 'Delve' });
    // The card's owner is in build 7: its picks must not inherit that.
    const { data: owner } = await s.call(`/api/projects/${p.id}/tickets`, { title: 'Ideas', message: 'Find ideas.', model: 'claude-sonnet-5-5', effort: 'medium', build: 7 });
    await mintedAgentToken(s.data, owner.id);
    await until(`#${owner.number} idle`, async () => (await s.call(`/api/tickets/${owner.id}`)).data.ticket.status !== 'running');
    const handoffs = join(s.data, 'projects', String(p.id), 'shared', 'project', 'handoffs');
    mkdirSync(handoffs, { recursive: true });
    for (const n of ['a', 'b', 'c']) writeFileSync(join(handoffs, `${n}.md`), `# Handoff ${n}\n\n## Goal\nDo ${n}.\n`);
    const start = (n: string, extra: object = {}) => ({ handoff: join(handoffs, `${n}.md`), title: `Do ${n}`, type: 'feature', ...extra });
    const post = async (options: object[]) => {
      const r = await fetch(`${s.base}/api/tickets/${owner.id}/questions`, { method: 'POST', headers: { Authorization: `Bearer ${agentToken(s.data, owner.id)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ questions: [{ question: 'Which?', multiSelect: true, options }], not_duplicate: true }) });
      return { status: r.status, data: await json<{ id: string; error?: string }>(r) };
    };
    // Refused when posted: an unknown sibling, a loop, when with no after.
    assert.equal(
      (
        await post([
          { label: 'A', recommended: true, start: start('a', { after: 'Nope' }) },
          { label: 'None', why_not: 'Slower' },
        ])
      ).status,
      400,
    );
    assert.equal(
      (
        await post([
          { label: 'A', recommended: true, start: start('a', { after: 'B' }) },
          { label: 'B', why_not: 'Slower', start: start('b', { after: 'A' }) },
        ])
      ).status,
      400,
    );
    assert.equal(
      (
        await post([
          { label: 'A', recommended: true, start: start('a', { when: 'merged' }) },
          { label: 'None', why_not: 'Slower' },
        ])
      ).status,
      400,
    );

    const card = await post([
      { label: 'A', recommended: true, start: start('a') },
      { label: 'B', why_not: 'Slower', start: start('b', { after: 'A', when: 'merged' }) },
      { label: 'C', why_not: 'Slower', start: start('c', { after: 'A' }) }, // listed after, picked in any order
    ]);
    assert.equal(card.status, 201, JSON.stringify(card.data));
    assert.equal((await s.call(`/api/tickets/${owner.id}/answer`, { questionId: card.data.id, answers: [{ selected: ['C', 'B', 'A'] }] })).status, 202);
    const db = new DatabaseSync(join(s.data, 'coordinator.db'), { readOnly: true, timeout: 30_000 });
    try {
      const row = (title: string) => db.prepare('SELECT id, number, state, build FROM tickets WHERE title = ? AND project_id = ?').get(title, p.id) as { id: number; number: number; state: string | null; build: number | null };
      const [a, b, c] = ['Do a', 'Do b', 'Do c'].map(row);
      assert.ok(a && b && c, 'all three started');
      assert.notEqual(a.state, 'parked', 'the leader starts at once');
      assert.deepEqual([a.build, b.build, c.build], [null, null, null], "no build: not the card owner's build 7");
      const chain = (id: number) => db.prepare("SELECT when_kind, when_arg FROM deliveries WHERE kind = 'chain' AND to_id = ?").get(id) as { when_kind: string; when_arg: string } | undefined;
      for (const [m, when] of [
        [b, 'merged'],
        [c, 'live'],
      ] as const) {
        assert.equal(m.state, 'parked', 'a follower is sealed on its leader');
        const d = chain(m.id)!;
        assert.equal(d.when_kind, when);
        assert.equal(JSON.parse(d.when_arg).after, a.id, 'chained on the leader, not the card owner');
      }
      assert.equal(chain(a.id), undefined, 'the leader waits for nothing');
    } finally {
      db.close();
    }

    // A leader that wasn't picked: the follower starts alone, and its brief says so.
    writeFileSync(join(handoffs, 'd.md'), '# Handoff d\n\n## Goal\nDo d.\n');
    const solo = await post([
      { label: 'A2', recommended: true, start: start('a', { title: 'Do a2', handoff: join(handoffs, 'a.md') }) },
      { label: 'D', why_not: 'Slower', start: start('d', { after: 'A2' }) },
    ]);
    assert.equal(solo.status, 201, JSON.stringify(solo.data));
    assert.equal((await s.call(`/api/tickets/${owner.id}/answer`, { questionId: solo.data.id, answers: [{ selected: ['D'] }] })).status, 202);
    const d = new DatabaseSync(join(s.data, 'coordinator.db'), { readOnly: true, timeout: 30_000 });
    try {
      const t = d.prepare('SELECT id, state FROM tickets WHERE title = ? AND project_id = ?').get('Do d', p.id) as { id: number; state: string | null };
      assert.ok(t, 'started alone');
      assert.notEqual(t.state, 'parked');
      const brief = JSON.parse(((await s.call(`/api/tickets/${t.id}/events?after=0`)).data as Ev[]).find((e) => e.kind === 'user_message')!.data);
      assert.match(brief.text, /which was not picked with it/);
    } finally {
      d.close();
    }
  } finally {
    await s.stop();
  }
});

test('a picked piece waits for the nearest picked one before it when the pieces between are not picked (#2992)', async () => {
  const s = await bootServer();
  try {
    const { data: p } = await s.call('/api/projects', { name: 'Delve' });
    const { data: owner } = await s.call(`/api/projects/${p.id}/tickets`, { title: 'Ideas', message: 'Find ideas.', model: 'claude-sonnet-5-5', effort: 'medium' });
    await mintedAgentToken(s.data, owner.id);
    await until(`#${owner.number} idle`, async () => (await s.call(`/api/tickets/${owner.id}`)).data.ticket.status !== 'running');
    const handoffs = join(s.data, 'projects', String(p.id), 'shared', 'project', 'handoffs');
    mkdirSync(handoffs, { recursive: true });
    // A card of four pieces, each after the one before; the last waits only for a merge.
    const pick = async (card: string, selected: number[]) => {
      const options = [1, 2, 3, 4].map((n) => {
        const handoff = join(handoffs, `${card}${n}.md`);
        writeFileSync(handoff, `# Handoff ${card}${n}\n\n## Goal\nDo ${card}${n}.\n`);
        const after = n > 1 ? { after: `${card}${n - 1}` } : {};
        return { label: `${card}${n}`, ...(n === 1 ? { recommended: true } : { why_not: 'Later' }), start: { handoff, title: `Do ${card}${n}`, type: 'feature', ...after, ...(n === 4 ? { when: 'merged' } : {}) } };
      });
      const r = await fetch(`${s.base}/api/tickets/${owner.id}/questions`, { method: 'POST', headers: { Authorization: `Bearer ${agentToken(s.data, owner.id)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ questions: [{ question: 'Which?', multiSelect: true, options }], not_duplicate: true }) });
      const { id } = await json<{ id: string }>(r);
      assert.equal((await s.call(`/api/tickets/${owner.id}/answer`, { questionId: id, answers: [{ selected: selected.map((n) => `${card}${n}`) }] })).status, 202);
    };
    await pick('x', [4, 1]); // the follower picked first: the leader still starts first
    await pick('y', [4]);
    const db = new DatabaseSync(join(s.data, 'coordinator.db'), { readOnly: true, timeout: 30_000 });
    try {
      const row = (title: string) => db.prepare('SELECT id, number, state FROM tickets WHERE title = ? AND project_id = ?').get(title, p.id) as { id: number; number: number; state: string | null };
      const chain = (id: number) => db.prepare("SELECT when_kind, when_arg FROM deliveries WHERE kind = 'chain' AND to_id = ?").get(id) as { when_kind: string; when_arg: string } | undefined;
      const [first, last, alone] = ['Do x1', 'Do x4', 'Do y4'].map(row);
      assert.notEqual(first.state, 'parked', 'the first piece starts at once');
      assert.equal(last.state, 'parked', 'the last piece is sealed behind the first');
      assert.equal(chain(last.id)?.when_kind, 'merged', "its own `when`, not a skipped piece's");
      assert.equal(JSON.parse(chain(last.id)!.when_arg).after, first.id);
      assert.notEqual(alone.state, 'parked', 'with no piece before it picked, it starts at once');
      // A sealed piece's brief waits in its chain row, a started one's is its first message.
      const texts = [JSON.stringify(db.prepare('SELECT * FROM deliveries WHERE to_id = ?').all(last.id)), JSON.stringify((await s.call(`/api/tickets/${alone.id}/events?after=0`)).data)];
      assert.match(texts[0], /x3\.md\W+ and \W+\S*x2\.md\W+, which were not picked with it/);
      assert.doesNotMatch(texts[0], /x1\.md/);
      assert.match(texts[1], /which were not picked with it/);
    } finally {
      db.close();
    }
  } finally {
    await s.stop();
  }
});

test('an all-started pick dismisses its owner when nothing is left for people, and not while another card waits (#2175)', async () => {
  const s = await bootServer();
  try {
    const { data: p } = await s.call('/api/projects', { name: 'Delve' });
    const { data: owner } = await s.call(`/api/projects/${p.id}/tickets`, { title: 'Ideas', message: 'Find ideas.', model: 'claude-sonnet-5-5', effort: 'medium' });
    await mintedAgentToken(s.data, owner.id);
    const asOwner = async (path: string, body: object) => {
      await until(`#${owner.number} idle`, async () => (await s.call(`/api/tickets/${owner.id}`)).data.ticket.status !== 'running');
      const r = await fetch(`${s.base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${agentToken(s.data, owner.id)}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return json<{ id: string }>(r);
    };
    const handoffs = join(s.data, 'projects', String(p.id), 'shared', 'project', 'handoffs');
    mkdirSync(handoffs, { recursive: true });
    for (const n of ['a', 'b']) writeFileSync(join(handoffs, `${n}.md`), `# Handoff ${n}\n\n## Goal\nDo ${n}.\n`);
    const card = async (n: string) =>
      (
        await asOwner(`/api/tickets/${owner.id}/questions`, {
          questions: [
            {
              question: `Start ${n}?`,
              options: [
                { label: `Start ${n}`, recommended: true, start: { handoff: join(handoffs, `${n}.md`), title: `Do ${n}`, type: 'feature' } },
                { label: 'No', why_not: 'Slower' },
              ],
            },
          ],
          not_duplicate: true,
        })
      ).id;
    const pick = (q: string, label: string) => s.call(`/api/tickets/${owner.id}/answer`, { questionId: q, answers: [{ selected: [label] }] });
    const view = async () => (await s.call(`/api/tickets/${owner.id}`)).data.ticket as { status: string; held_mail: Held };
    const notes = async () => ((await s.call(`/api/tickets/${owner.id}/events?after=0`)).data as Ev[]).filter((e) => e.kind === 'note').map((e) => String(JSON.parse(e.data).text));

    const first = await card('a');
    const second = await card('b');
    // Its own turn ran on /bin/false and failed, so it waits for its one retry (#2258), and an owed turn rightly keeps
    // a minion open: stop that, as a person would, so only the cards decide here.
    const errors = async () => ((await s.call(`/api/tickets/${owner.id}/events?after=0`)).data as Ev[]).filter((e) => e.kind === 'error').map((e) => String(JSON.parse(e.data).text));
    await until('the failed turn waits for its retry', async () => (await errors()).some((t) => t.includes('retries it by itself once')));
    assert.equal((await s.call(`/api/tickets/${owner.id}/stop`, {})).status, 200);
    assert.equal((await s.call(`/api/tickets/${owner.id}`, { state: 'ready', note: 'pick one' }, 'PATCH')).status, 200);
    // Another card still waits: kept open, with today's held mail.
    assert.equal((await pick(first, 'Start a')).status, 202);
    assert.notEqual((await view()).status, 'closed', 'another card still waits on people');
    assert.ok(
      (await view()).held_mail?.items.some((m) => m.text.includes('Citadel started #')),
      'held mail as before',
    );
    // The last card's pick starts everything, and nothing else is left: dismissed, with a note naming what started.
    assert.equal((await pick(second, 'Start b')).status, 202);
    await until('the owner dismissed', async () => (await view()).status === 'closed');
    const db = new DatabaseSync(join(s.data, 'coordinator.db'), { readOnly: true, timeout: 30_000 });
    const b = db.prepare('SELECT number FROM tickets WHERE title = ? AND project_id = ?').get('Do b', p.id) as { number: number };
    db.close();
    const closing = (await notes()).find((t) => t.includes('so the server dismissed this minion'));
    assert.match(closing ?? '', /^Every pick on its card started, so the server dismissed this minion: #\d+ Do b \(/);
    assert.ok(closing?.includes(`#${b.number} Do b`), 'it names what started');
  } finally {
    await s.stop();
  }
});

test('a card that says why its minion stays open shows it, and a pick that starts everything leaves the minion open and tells it what started (#3167)', async () => {
  const s = await bootServer();
  try {
    const { data: p } = await s.call('/api/projects', { name: 'Delve' });
    const { data: owner } = await s.call(`/api/projects/${p.id}/tickets`, { title: 'Film', message: 'Run the film.', model: 'claude-sonnet-5-5', effort: 'medium' });
    await mintedAgentToken(s.data, owner.id);
    await until(`#${owner.number} idle`, async () => (await s.call(`/api/tickets/${owner.id}`)).data.ticket.status !== 'running');
    const handoffs = join(s.data, 'projects', String(p.id), 'shared', 'project', 'handoffs');
    mkdirSync(handoffs, { recursive: true });
    writeFileSync(join(handoffs, 'a.md'), '# Handoff a\n\n## Goal\nDo a.\n');
    const post = async (options: object[], extra: object) => {
      const r = await fetch(`${s.base}/api/tickets/${owner.id}/questions`, { method: 'POST', headers: { Authorization: `Bearer ${agentToken(s.data, owner.id)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ questions: [{ question: 'Start it?', options }], ...extra }) });
      return { status: r.status, data: await json<{ id: string; error?: string }>(r) };
    };
    const no = { label: 'No', why_not: 'Slower' };
    const start = { label: 'Start a', recommended: true, start: { handoff: join(handoffs, 'a.md'), title: 'Do a', type: 'feature' } };
    const why = 'it runs the chapter 1.00 film';
    assert.equal((await post([{ label: 'Yes', recommended: true }, no], { stay_open: why })).status, 400, 'no start on it: no pick would close the minion');
    const card = await post([start, no], { stay_open: why });
    assert.equal(card.status, 201, JSON.stringify(card.data));
    const events = async () => (await s.call(`/api/tickets/${owner.id}/events?after=0`)).data as Ev[];
    assert.equal(JSON.parse((await events()).find((e) => e.kind === 'question')!.data).stayOpen, why, 'the card carries the reason people read');

    assert.equal((await s.call(`/api/tickets/${owner.id}/answer`, { questionId: card.data.id, answers: [{ selected: ['Start a'] }] })).status, 202);
    const { status, held_mail } = (await s.call(`/api/tickets/${owner.id}`)).data.ticket as { status: string; held_mail: Held };
    assert.notEqual(status, 'closed');
    assert.ok(!held_mail?.items.length, 'it is told now, not on some later turn');
    assert.match(answerTo(await events(), card.data.id), /Citadel started #\d+ Do a .*You stay open, as your card said \(it runs the chapter 1\.00 film\): carry on\./);
  } finally {
    await s.stop();
  }
});

test('leftForPeople keeps an owner open for its state, a turn, a card, a lead, and work on its branch not on main (#2175)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'left-'));
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base');
    git('worktree', 'add', '-q', '-b', 'ticket/1', join(repo, 'wt'));
    const wt = join(repo, 'wt');
    const base = { id: 1, kind: 'ticket', status: 'idle', state: 'ready', project_id: 1, build: null, branch: 'ticket/1', cwd: wt, created_at: Date.now() - 60_000 } as Ticket;
    let t: Ticket = { ...base };
    const seen = { running: false, kept: null as string | null, works: null as string | null, cabal: false, owner: null as number | null };
    const app: Parameters<typeof leftForPeople>[0] = {
      store: { getTicket: () => t, getProject: () => ({ repo_dir: repo }) as Project, getCabal: () => (seen.cabal ? ({} as CabalRow) : undefined), getSetting: <T>() => seen.owner as T | null },
      runner: { busy: () => seen.running, keptOpen: () => seen.kept, stillWorks: () => seen.works },
    };
    assert.equal(await leftForPeople(app, 1), null, 'ready, idle, no card, a branch with nothing of its own: nothing left');
    for (const state of ['try', 'pending-deploy', 'parked', 'outside']) {
      t = { ...base, state: state as Ticket['state'] };
      assert.match((await leftForPeople(app, 1)) ?? '', new RegExp(`state is ${state}`), state);
    }
    t = { ...base, state: null };
    assert.equal(await leftForPeople(app, 1), null, 'no state is fine too');
    seen.running = true;
    assert.ok(await leftForPeople(app, 1), 'a turn running or owed');
    seen.running = false;
    seen.kept = 'a question card is still waiting on people';
    assert.equal(await leftForPeople(app, 1), seen.kept, 'another card');
    seen.kept = null;
    seen.works = 'its job is still running (`render`)';
    assert.equal(await leftForPeople(app, 1), seen.works, 'work the server still does for it (test/working-close.test.ts has each kind)');
    seen.works = null;
    seen.cabal = true;
    assert.match((await leftForPeople(app, 1)) ?? '', /leads/, 'a cabal lead');
    seen.cabal = false;
    t = { ...base, build: 7 };
    seen.owner = 1;
    assert.match((await leftForPeople(app, 1)) ?? '', /leads/, "a build's own minion");
    seen.owner = null;
    // A Plot member that isn't its lead is mid-job (#2314): a feeder closes itself on merge, so one still here has work owed.
    assert.match((await leftForPeople(app, 1)) ?? '', /Plot member/, 'a Plot member');
    t = { ...base };
    writeFileSync(join(wt, 'x.txt'), 'x');
    execFileSync('git', ['add', 'x.txt'], { cwd: wt });
    assert.match((await leftForPeople(app, 1)) ?? '', /not committed/, 'uncommitted work');
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'work'], { cwd: wt });
    assert.match((await leftForPeople(app, 1)) ?? '', /commits main lacks/, 'commits not on main');
    git('merge', '-q', '--ff-only', 'ticket/1');
    assert.equal(await leftForPeople(app, 1), null, 'once main has them, nothing is left');
    // A git that can't answer keeps it open (fail closed): a branch whose ref git can't read, a worktree gone.
    t = { ...base, cwd: join(repo, 'gone') };
    assert.match((await leftForPeople(app, 1)) ?? '', /couldn't read its worktree/);
    const store = app.store;
    app.store = { ...store, getProject: () => ({ repo_dir: join(repo, 'not-a-repo') }) as Project };
    assert.match((await leftForPeople(app, 1)) ?? '', /couldn't read its branch/);
    app.store = store;
    t = { ...base, branch: 'ticket/never-made' };
    assert.equal(await leftForPeople(app, 1), null, 'a branch never made has nothing of its own');
  } finally {
    rmSync(repo, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});

test("a start's machines are its minion's from the start; one not lent to the scheme is refused when posted, with the names it may use (#2998)", async () => {
  const s = await bootServer();
  try {
    const { data: p } = await s.call('/api/projects', { name: 'Delve' });
    const { data: other } = await s.call('/api/projects', { name: 'Elsewhere' });
    for (const [name, scheme] of [
      ['desk', p],
      ['far-box', other],
    ]) {
      const { machine } = (await s.call('/api/machines', { name })).data;
      for (const role of ['tools', 'screen']) assert.equal((await s.call(`/api/machines/${machine.id}/roles`, { role, on: true, projects: [scheme.id], everyone: true }, 'PATCH')).status, 200);
    }
    const { data: owner } = await s.call(`/api/projects/${p.id}/tickets`, { title: 'Ideas', message: 'Find ideas.', model: 'claude-sonnet-5-5', effort: 'medium' });
    await mintedAgentToken(s.data, owner.id);
    await until(`#${owner.number} idle`, async () => (await s.call(`/api/tickets/${owner.id}`)).data.ticket.status !== 'running');
    const handoffs = join(s.data, 'projects', String(p.id), 'shared', 'project', 'handoffs');
    mkdirSync(handoffs, { recursive: true });
    for (const n of ['a', 'b']) writeFileSync(join(handoffs, `${n}.md`), `# Handoff ${n}\n\n## Goal\nDo ${n}.\n`);
    const post = async (machines: unknown) => {
      const start = (n: string) => ({ handoff: join(handoffs, `${n}.md`), title: `Do ${n}`, type: 'feature' });
      const options = [
        { label: 'a', recommended: true, start: { ...start('a'), machines } },
        { label: 'b', why_not: 'Later', start: start('b') },
      ];
      const r = await fetch(`${s.base}/api/tickets/${owner.id}/questions`, { method: 'POST', headers: { Authorization: `Bearer ${agentToken(s.data, owner.id)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ questions: [{ question: 'Which?', multiSelect: true, options }] }) });
      return { status: r.status, data: await json<{ id: string; error?: string }>(r) };
    };
    // A machine lent only to another scheme, a made-up name, and a bare string.
    for (const bad of [['far-box'], ['windows', 'nope']]) {
      const r = await post(bad);
      assert.equal(r.status, 400);
      const said = String(r.data.error);
      for (const word of ['start.machines', bad.at(-1)!, 'desk', 'windows']) assert.ok(said.includes(word), `${word} in: ${said}`);
      assert.ok(said.split('far-box').length <= 2, `far-box is not among the names it may use: ${said}`);
    }
    assert.equal((await post('windows')).status, 400);

    const card = await post(['windows', 'desk']);
    assert.equal(card.status, 201, JSON.stringify(card.data));
    assert.equal((await s.call(`/api/tickets/${owner.id}/answer`, { questionId: card.data.id, answers: [{ selected: ['a', 'b'] }] })).status, 202);
    const db = new DatabaseSync(join(s.data, 'coordinator.db'), { readOnly: true, timeout: 30_000 });
    try {
      const machines = (title: string) => (db.prepare('SELECT machines FROM tickets WHERE title = ? AND project_id = ?').get(title, p.id) as { machines: string }).machines;
      assert.equal(machines('Do a'), 'windows\ndesk');
      assert.equal(machines('Do b'), '', 'a start that names none gets none, as before');
    } finally {
      db.close();
    }
  } finally {
    await s.stop();
  }
});

test('a pick still starting its minion: the same person sending it again gets its outcome, anyone else is told who is answering (#3187)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'slow-pick-'));
  // The server's read of a handoff waits while `<handoff>.hold` exists, as a loaded box made it wait.
  const slow = join(root, 'slow.mjs');
  writeFileSync(
    slow,
    `import fs from 'node:fs';
     import { syncBuiltinESMExports } from 'node:module';
     const real = fs.promises.readFile;
     fs.promises.readFile = async (path, ...rest) => {
       if (String(path).endsWith('slow.md') && fs.existsSync(path + '.hold')) {
         fs.writeFileSync(path + '.waiting', '');
         await new Promise((r) => fs.watchFile(path + '.hold', { interval: 20 }, (now) => now.nlink === 0 && (fs.unwatchFile(path + '.hold'), r())));
       }
       return real(path, ...rest);
     };
     syncBuiltinESMExports();`,
  );
  const s = await bootServer({ root, env: { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${slow}` } });
  try {
    const { data: p } = await s.call('/api/projects', { name: 'Delve' });
    const made = (await s.call('/api/people', { name: 'Josh' })).data;
    const res = await fetch(`${s.base}/api/invite/${made.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'a-long-password' }) });
    const josh = res.headers.get('set-cookie')!.split(';')[0];
    assert.equal((await s.call(`/api/projects/${p.id}/members`, { person: made.person.id })).status, 200);
    const { data: owner } = await s.call(`/api/projects/${p.id}/tickets`, { title: 'Ideas', message: 'Find ideas.', model: 'claude-sonnet-5-5', effort: 'medium' });
    await mintedAgentToken(s.data, owner.id);
    await until('the owner idle', async () => (await s.call(`/api/tickets/${owner.id}`)).data.ticket.status !== 'running');
    const handoffs = join(s.data, 'projects', String(p.id), 'shared', 'project', 'handoffs');
    mkdirSync(handoffs, { recursive: true });
    const handoff = join(handoffs, 'slow.md');
    writeFileSync(handoff, '# Handoff\n\n## Goal\nDo it.\n');
    const options = [
      { label: 'Start it', recommended: true, start: { handoff, title: 'Do slow', type: 'feature' } },
      { label: 'Not now', why_not: 'Later' },
    ];
    const posted = await fetch(`${s.base}/api/tickets/${owner.id}/questions`, { method: 'POST', headers: { Authorization: `Bearer ${agentToken(s.data, owner.id)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ questions: [{ question: 'Start?', options }] }) });
    assert.equal(posted.status, 201);
    const { id } = await json<{ id: string }>(posted);

    writeFileSync(`${handoff}.hold`, '');
    const send = (sendId: string, pick = 'Start it') => s.call(`/api/tickets/${owner.id}/answer`, { questionId: id, answers: [{ selected: [pick], other: '' }], sendId });
    const first = send('one');
    await until('the pick to be starting', () => existsSync(`${handoff}.waiting`));
    const again = send('one');
    const reloaded = send('two'); // the page loaded again: the same pick under a new id
    const other = await fetch(`${s.base}/api/tickets/${owner.id}/answer`, { method: 'POST', headers: { Cookie: josh, 'Content-Type': 'application/json' }, body: JSON.stringify({ questionId: id, answers: [{ selected: ['Not now'] }], sendId: 'three' }) });
    assert.equal(other.status, 409);
    const me = (await s.call('/api/me')).data.name;
    assert.equal((await json<{ error: string }>(other)).error, `${me} is answering this card right now`);
    const changed = await send('four', 'Not now');
    assert.equal(changed.status, 409);
    assert.equal(changed.data.error, 'Your first answer to this card is still going through');
    rmSync(`${handoff}.hold`);
    assert.deepEqual(
      (await Promise.all([first, again, reloaded])).map((r) => r.status),
      [202, 202, 202],
    );
    assert.equal((await send('one')).status, 202, 'a repeat that comes after it went through');
    const db = new DatabaseSync(join(s.data, 'coordinator.db'), { readOnly: true, timeout: 30_000 });
    try {
      assert.equal((db.prepare("SELECT count(*) AS n FROM tickets WHERE title = 'Do slow'").get() as { n: number }).n, 1);
    } finally {
      db.close();
    }
    const events = (await s.call(`/api/tickets/${owner.id}/events?after=0`)).data as Ev[];
    assert.equal(events.filter((e) => e.kind === 'user_message' && JSON.parse(e.data).answer?.questionId === id).length, 1, 'answered once');
  } finally {
    rmSync(join(s.data, 'projects'), { recursive: true, force: true }); // timing-ok: lets a pick still held end
    await s.stop();
    rmSync(root, { recursive: true, force: true }); // timing-ok: own temp dir
  }
});
