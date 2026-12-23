// A minion's chat as text (public/chattext.js): the → links a Taskmaster's tool calls get, recaps, durations,
// the short wording of the server's notes and which authors collapse to one line. The notes and authors
// below are the server's own wording (src/routes/*.ts, src/runner.ts), so a drift between the two shows here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setView } from '../public/base.js';
import { noteParts, pushNote, pushRun, pushRunParts, firstSentence, machineAuthor, senderTone, sentFoldLabel, sentNote, sentText, shortDuration, shortNote, ticketActionRef, turnRequestLine } from '../public/chattext.js';
import { elapsedText } from '../public/wait.js';

test('ticketActionRef links the minion a Taskmaster tool created, messaged or updated, from its result', () => {
  const act = (name, result) => ticketActionRef({ block: { name }, result });
  const text = (t) => ({ content: [{ type: 'text', text: t }] });
  const rows = [
    // tool, result                                                                    want
    // create_ticket: "Created " + ticketLine, then notes on later lines (src/mcp.ts).
    ['mcp__coordinator__create_ticket', text('Created #15 Fix the bar\nmodel: opus'), { verb: 'Created', number: 15 }],
    ['mcp__coordinator__message_ticket', text('Sent. #12 Usage bar'), { verb: 'Messaged', number: 12 }],
    ['mcp__coordinator__update_ticket', text('Updated. #7 Peek\nbuild: 3'), { verb: 'Updated', number: 7 }],
    // The content may come as a plain string, or split over several parts.
    ['mcp__coordinator__message_ticket', { content: 'Sent. #12 Usage bar' }, { verb: 'Messaged', number: 12 }],
    ['mcp__coordinator__create_ticket', { content: [{ text: 'Created #1234 Big one' }, { text: 'Tagged: ui' }] }, { verb: 'Created', number: 1234 }],
    // A failed call links nothing, even if its text looks right.
    ['mcp__coordinator__create_ticket', { is_error: true, ...text('Created #15 Fix the bar') }, null],
    // Still running: no result yet.
    ['mcp__coordinator__create_ticket', undefined, null],
    // A minion's own thread server, or any other tool, is not a Taskmaster's action on a minion.
    ['mcp__thread__message_coordinator', text('Sent. #12 Usage bar'), null],
    ['Bash', text('Created #15 Fix the bar'), null],
    // update_schedule also says "Updated." but names a schedule, not a minion.
    ['mcp__coordinator__update_schedule', text('Updated. [3] Nightly: every day (`0 3 * * *`), type chore'), null],
    // The number has to be the minion's, at the start: not one quoted later, not "#15b".
    ['mcp__coordinator__create_ticket', text('Saved. See Created #15 Fix'), null],
    ['mcp__coordinator__create_ticket', text('Created #15b'), null],
    ['mcp__coordinator__list_tickets', text('#15 Fix the bar'), null],
    // message_ticket with start_now puts the start first (src/mcp.ts); it was still sent.
    ['mcp__coordinator__message_ticket', text('Started early, its brief first. Sent. #12 Usage bar'), { verb: 'Messaged', number: 12 }],
    ['mcp__coordinator__message_ticket', text('Not started early: it is running. Sent. #12 Usage bar'), { verb: 'Messaged', number: 12 }],
    // Held by the loop guard or left as held mail: not delivered yet, but it is that minion's (Josh, 2026-11-12).
    ['mcp__coordinator__message_ticket', text('Held, not delivered: the loop guard.\n#12 Usage bar'), { verb: 'Held for', number: 12 }],
    ['mcp__coordinator__message_ticket', text('Left as held mail: #12 has been idle over 55 minutes. Do not resend it.\n#12 Usage bar\ntype: bug'), { verb: 'Held for', number: 12 }],
    ['mcp__coordinator__message_ticket', text('Not started early: it is running. Held, not delivered: the loop guard.\n#12 Usage bar'), { verb: 'Held for', number: 12 }],
  ];
  for (const [name, result, want] of rows) assert.deepEqual(act(name, result), want, `${name}: ${JSON.stringify(result)}`);
});

test('firstSentence keeps the first sentence as plain text, cut at a word under the limit', () => {
  const rows = [
    // text, max                                    want
    ['Fixed the bar. Then the tests.', undefined, 'Fixed the bar.'],
    ['Shipped it! Now docs.', undefined, 'Shipped it!'],
    ['Ready to land? Say so.', undefined, 'Ready to land?'],
    // A stop inside a word or number is not the end of the sentence.
    ['Bumped v1.2 to v1.3. Done.', undefined, 'Bumped v1.2 to v1.3.'],
    ['Really?! Yes.', undefined, 'Really?!'],
    // Markdown marks go and line breaks fold to spaces.
    ['**Done**: `npm test` passes.\nNext I land.', undefined, 'Done: npm test passes.'],
    ['## Plan\n\n> Ship   it', undefined, 'Plan Ship it'],
    // No stop at all: the whole (flattened) text.
    ['  no full stop here  ', undefined, 'no full stop here'],
    [null, undefined, ''],
    [undefined, undefined, ''],
    // At the limit it stays whole; one over and it is cut back to the last whole word, with an ellipsis.
    ['one two th', 10, 'one two th'],
    ['one two thr', 10, 'one two…'],
    // A single word longer than the limit is cut mid-word.
    ['abcdefghijkl', 5, 'abcd…'],
    // A minion's number keeps its #, and a > in the text stays; only heading and quote marks at a line's start go.
    ['Merged in #473. Next', 200, 'Merged in #473.'],
    ['#473 is done. Next', 200, '#473 is done.'],
    ['a > b holds. Next', 200, 'a > b holds.'],
    ['## Done\n> Shipped it. Then', 200, 'Done Shipped it.'],
    // The default limit is 200.
    [`${'word '.repeat(39)}words`, undefined, `${'word '.repeat(39)}words`],
    [`${'word '.repeat(39)}wordsx`, undefined, `${'word '.repeat(38)}word…`],
  ];
  for (const [text, max, want] of rows) assert.equal(firstSentence(text, max), want, JSON.stringify([text, max]));
});

test('shortDuration rounds to seconds, then minutes and seconds, then minutes, then hours and minutes', () => {
  const S = 1000;
  const rows = [
    // ms           want
    [0, '0s'],
    [45 * S, '45s'],
    // Rounded to the nearest second, so 59.6s is already a minute.
    [59.4 * S, '59s'],
    [59.6 * S, '1m'],
    [60 * S, '1m'],
    [107 * S, '1m 47s'],
    [599 * S, '9m 59s'],
    [599.6 * S, '10m'],
    // From 10 minutes the seconds go, rounded into the minutes.
    [600 * S, '10m'],
    [629 * S, '10m'],
    [630 * S, '11m'],
    [3540 * S, '59m'],
    // From an hour: hours and minutes.
    [3600 * S, '1h 0m'],
    [3900 * S, '1h 5m'],
    [2 * 3600 * S + 29 * 60 * S, '2h 29m'],
    // Just under an hour mark rounds up into it: never "60m" or "1h 60m".
    [3570 * S, '1h 0m'],
    [3599 * S, '1h 0m'],
    [7170 * S, '2h 0m'],
  ];
  for (const [ms, want] of rows) assert.equal(shortDuration(ms), want, `${ms}ms`);
});

test('shortNote shortens the notes the server writes often and leaves the rest alone', () => {
  const rows = [
    // note as the server writes it                                                       short form
    // src/routes/tickets.ts: a person renames a minion, or the minion itself does ("Claude").
    ['Cara renamed this minion from "Usage bar" to "Usage bar: hours".', '✎ Cara renamed it “Usage bar: hours”'],
    ['Claude renamed this minion from "Usage bar" to "Usage bar: hours".', '✎ Renamed “Usage bar: hours”'],
    // Older threads said "ticket"; a title may span lines.
    ['Cara renamed this ticket from "Old" to "Two\nlines".', '✎ Cara renamed it “Two\nlines”'],
    // src/db.ts: the build migration's rename keeps its reason, shorter (Josh, 2026-11-12).
    ['Citadel renamed this minion from "Usage bar (Build 3)" to "Usage bar": its build shows in the minions list, so the title no longer carries it.', '✎ Citadel renamed it “Usage bar” (its build is in the list now)'],
    // src/runner.ts: a restart that couldn't resume the turn says why, and the reason stays.
    ['The server restarted during this turn, so it was interrupted. It was set to be dismissed, so it was not resumed.', '⚠ Interrupted by a server restart. It was set to be dismissed, so it was not resumed.'],
    // Model and effort: "from the next turn" while a turn runs, "from now on" otherwise.
    ['Cara set this minion to Opus 5.5 from the next turn.', '⚙ Cara: Opus 5.5 next turn'],
    ['Cara set this minion to high effort from now on.', '⚙ Cara: high effort'],
    ['Claude set this minion to the default model from now on.', '⚙ Claude: the default model'],
    ['Cara set this thread to low effort from the next turn.', '⚙ Cara: low effort next turn'],
    // src/routes/projects.ts: scheme instructions, approval rules and plugin folders.
    ["Cara updated the scheme instructions; they apply from each minion's next turn.", '📋 Cara updated the scheme instructions'],
    ["Cara cleared the scheme instructions; they apply from each minion's next turn.", '📋 Cara cleared the scheme instructions'],
    ["Cara updated the project instructions; they apply from each thread's next turn.", '📋 Cara updated the scheme instructions'],
    ["Josh updated the Citadel-wide instructions; they apply from each minion's next turn in every scheme.", '📋 Josh updated the Citadel-wide instructions'],
    ["Josh cleared the Citadel-wide instructions; they apply from each minion's next turn in every scheme.", '📋 Josh cleared the Citadel-wide instructions'],
    ["Cara set the approval rules to: Bash(gh pr merge:*), mcp__github__merge_pull_request. They apply from each minion's next turn.", '🔒 Cara set the approval rules: Bash(gh pr merge:*), mcp__github__merge_pull_request'],
    ["Cara set the approval rules to: none. They apply from each minion's next turn.", '🔒 Cara set the approval rules: none'],
    ["Josh set the plugin folders to: /srv/plugins/a, /srv/plugins/b. They apply from each minion's next turn.", '🔒 Josh set the plugin folders: /srv/plugins/a, /srv/plugins/b'],
    ['Cara reopened this minion.', '↻ Cara reopened it'],
    ['Cara reopened this ticket.', '↻ Cara reopened it'],
    // Older threads' wording of a restart, and their restore notes, which are hidden now.
    ['The server restarted during this turn, so it was interrupted.', '⚠ Interrupted by a server restart'],
    ["Restored this thread's Claude session from the app's database (it was missing on disk).", null],
    // Other notes, and near misses of the ones above, stay as they are.
    ['Stopped by user.', 'Stopped by user.'],
    ['Cara turned the Workflow tool on for this minion from now on.', 'Cara turned the Workflow tool on for this minion from now on.'],
    ["Cara set this minion's extra plugin folders to /srv/a from now on.", "Cara set this minion's extra plugin folders to /srv/a from now on."],
    ['Cara set this minion to Opus 5.5 later.', 'Cara set this minion to Opus 5.5 later.'],
    ['Cara reopened this minion', 'Cara reopened this minion'],
    ["Cara set the approval rules to: none. They apply from each minion's next turn. Ask Cody first.", "Cara set the approval rules to: none. They apply from each minion's next turn. Ask Cody first."],
    ['Cara renamed this minion from "A" to "B"', 'Cara renamed this minion from "A" to "B"'],
    ['Note: The server restarted during this turn, so it was interrupted.', 'Note: The server restarted during this turn, so it was interrupted.'],
    ["Note: Restored this thread's Claude session from the app's database", "Note: Restored this thread's Claude session from the app's database"],
  ];
  for (const [text, want] of rows) assert.equal(shortNote(text), want, text);
});

test('machineAuthor names the machines that write to a chat and returns null for a person', () => {
  const rows = [
    // author as the server stores it                                   shown as
    // Another scheme's Taskmaster (src/routes/projects.ts); to Citadel's it also says whose ask it is.
    ['Taskmaster of Delve', 'Delve Taskmaster'],
    ['Taskmaster of Delve, for Josh, a Citadel member', 'Delve Taskmaster, for Josh, a Citadel member'],
    ['Taskmaster of Delve, for no one, not a Citadel member', 'Delve Taskmaster, for no one, not a Citadel member'],
    // A scheme name with a comma comes quoted, and stays whole.
    ['Taskmaster of "Rock, Paper", for Cara, a Citadel member', '"Rock, Paper" Taskmaster, for Cara, a Citadel member'],
    // A minion messaging its Taskmaster (src/routes/tickets.ts): "#N Title".
    ['#12 Usage bar', '#12 Usage bar'],
    // The app itself, GitHub, and a contraption's ask from before #316 (src/contraption-asks.ts).
    ['Citadel', 'Citadel'],
    ['GitHub', 'GitHub'],
    ['Contraption Peek, for Josh, a Citadel member', 'Contraption Peek, for Josh, a Citadel member'],
    ['Contraption Peek, for Josh, not a Citadel member', 'Contraption Peek, for Josh, not a Citadel member'],
    // People, and names that only look close.
    ['Cara', null],
    ['Josh', null],
    ['#12', null],
    ['Taskmaster of', null],
    ['Contraption Peek', null],
    ['github', null],
    ['', null],
    [undefined, null],
    [null, null],
  ];
  for (const [author, want] of rows) assert.equal(machineAuthor(author), want, String(author));
});

test("machineAuthor shows this scheme's own Taskmaster by the scheme's name, from the view", (t) => {
  t.after(() => setView(null));
  // The scheme isn't loaded yet: just "Taskmaster".
  setView({ kind: 'thread', projectId: 5, projects: [] });
  assert.equal(machineAuthor('Taskmaster'), 'Taskmaster');
  assert.equal(machineAuthor('Coordinator'), 'Taskmaster');
  // Old threads stored "Coordinator"; both read as the scheme's Taskmaster.
  setView({ kind: 'project', projectId: 2, projects: [{ id: 2, name: 'Citadel' }] });
  assert.equal(machineAuthor('Taskmaster'), 'Citadel Taskmaster');
  assert.equal(machineAuthor('Coordinator'), 'Citadel Taskmaster');
});

test('elapsedText (wait.js) counts a running turn in whole seconds, then minutes with two-digit seconds, then hours', () => {
  const S = 1000;
  const rows = [
    // ms           want
    // A start stamped a moment in the future (clock skew) reads as 0s, not a negative time.
    [-5 * S, '0s'],
    [0, '0s'],
    // Whole seconds, rounded down.
    [999, '0s'],
    [59.999 * S, '59s'],
    [60 * S, '1m 00s'],
    [65 * S, '1m 05s'],
    [3599.999 * S, '59m 59s'],
    [3600 * S, '1h 0m'],
    [3659 * S, '1h 0m'],
    [3660 * S, '1h 1m'],
    [7199 * S, '1h 59m'],
    [25 * 3600 * S, '25h 0m'],
  ];
  for (const [ms, want] of rows) assert.equal(elapsedText(ms), want, `${ms}ms`);
});

test('senderTone: a Taskmaster is violet, a minion orange, a person plain', () => {
  assert.equal(senderTone('Taskmaster'), 'from-tm');
  assert.equal(senderTone('Coordinator'), 'from-tm');
  assert.equal(senderTone('Taskmaster of Delve, for Josh, a Citadel member'), 'from-tm');
  assert.equal(senderTone('#12 Fix the thing'), 'from-minion');
  assert.equal(senderTone('Citadel'), 'from-app');
  assert.equal(senderTone('GitHub'), '');
  assert.equal(senderTone('Cara'), '');
  assert.equal(senderTone(undefined), '');
});

test('push notes: back-to-back identical ones count up, anything else ends the run (#996)', () => {
  const a = "Pushed as @caraminden (Cara's GitHub)";
  const b = "Pushed as @joshd (Josh's GitHub)";
  assert.deepEqual(pushNote(a), { login: 'caraminden', who: 'Cara' });
  // Not push notes: they never collapse.
  for (const t of ["Opened a pull request as @caraminden (Cara's GitHub)", "Couldn't push: this turn runs for Cara, who hasn't linked GitHub. Link it in Settings → Your account.", 'hello', undefined]) assert.equal(pushNote(t), null);
  let r = pushRun(null, a);
  assert.deepEqual(r, { run: { text: a, count: 1 }, joined: false });
  for (let i = 2; i <= 13; i++) {
    r = pushRun(r.run, a);
    assert.equal(r.run.count, i);
    assert.equal(r.joined, true);
  }
  assert.deepEqual(pushRunParts(r.run), ['Pushed ', { count: 13 }, " times as @caraminden (Cara's GitHub)"]);
  assert.deepEqual(pushRunParts({ text: a, count: 1 }), [a]);
  // A different login starts its own line; a PR note, the warning or a break (null text) ends the run.
  assert.deepEqual(pushRun(r.run, b), { run: { text: b, count: 1 }, joined: false });
  assert.deepEqual(pushRun(r.run, "Opened a pull request as @caraminden (Cara's GitHub)"), { run: null, joined: false });
  assert.deepEqual(pushRun(r.run, null), { run: null, joined: false });
  assert.deepEqual(pushRun(pushRun(null, a).run, a).run.count, 2);
});

test('sent notes: who got each, what never folds, and the line over a run of them (#2846)', () => {
  assert.deepEqual(sentNote('Sent the Taskmaster of Delve: hi'), { who: 'taskmaster', name: 'Delve', held: false });
  assert.deepEqual(sentNote("Left held mail for the Taskmaster of Delve (Josh's): hi"), { who: 'taskmaster', name: 'Delve', held: false });
  assert.deepEqual(sentNote('Sent the Taskmaster: hi'), { who: 'taskmaster', name: '', held: false });
  assert.deepEqual(sentNote('Unsealed and sent to #12 A: title: hi'), { who: 'minion', name: '#12', held: false });
  assert.deepEqual(sentNote('Sent the message to the Taskmaster of Delve: hi'), { who: 'taskmaster', name: 'Delve', held: false });
  for (const text of ['Held by the loop guard: the message to the Taskmaster of Delve: hi', 'Left for #12 Title: hi']) assert.equal(sentNote(text)?.held, true, text);
  for (const text of ['Sent to the cloud session x; waiting', 'The loop guard held the message that unsealed it, so it stays sealed.', 'Relay to #3 sent: abc']) assert.equal(sentNote(text), null, text);

  const tm = (name) => ({ who: 'taskmaster', name });
  assert.equal(sentFoldLabel([tm('Delve'), tm('Mandate'), tm('')]), 'Sent 3 Taskmasters a message: Delve, Mandate, this scheme');
  assert.equal(sentFoldLabel([tm('Delve'), tm('Delve')]), 'Sent the Taskmaster of Delve 2 messages');
  assert.equal(sentFoldLabel([tm('Delve'), tm('Delve'), tm('Mandate')]), 'Sent 2 Taskmasters 3 messages: Delve, Mandate');
  assert.equal(
    sentFoldLabel([
      { who: 'minion', name: '#1' },
      { who: 'minion', name: '#2' },
    ]),
    'Sent 2 minions a message: #1, #2',
  );
  assert.equal(sentFoldLabel([tm(''), { who: 'minion', name: '#2' }]), 'Sent 2 messages: the Taskmaster, #2');
});

test('sent notes: a stored cut ends on a word, and server paths show by name (#2846)', () => {
  assert.equal(sentText('Sent #2 T: not sure yet, wait…').body, 'Sent #2 T: not sure yet, wait…');
  const whole = `Sent #2 T: ${'word '.repeat(40)}wait…`;
  assert.equal(sentText(whole).body, whole);
  // Stored before #2895: exactly 200 characters of the message, then the dots.
  const long = `Sent the Taskmaster: ${'word '.repeat(39)}or ha…`;
  assert.match(sentText(long).body, /word or …$/);
  // Whole since #2895: a message that really ends in "…" keeps its last word.
  for (const lead of ['Sent the Taskmaster: ', 'Held by the loop guard: the message to the Taskmaster of Delve: ']) {
    const full = `${lead}${'word '.repeat(80)}wait…`;
    assert.equal(sentText(full).body, full);
  }
  assert.deepEqual(noteParts('at /home/c/a.ts:42 in **/home/c/b.md** (https://h.test/o?path=/home/c/y.md)'), ['at ', { name: 'a.ts', path: '/home/c/a.ts' }, ':42 in **', { name: 'b.md', path: '/home/c/b.md' }, '** (https://h.test/o?path=/home/c/y.md)']);
  const cutPath = `Sent the Taskmaster: Read /home/c/projects/2/shared/project/a.md and ${'x '.repeat(69)}y/home/c/proje…`;
  assert.deepEqual(sentText(`${cutPath}\nWith a file, copied to /home/c/projects/3/shared/project/inbox/x/b.md`), {
    body: `Sent the Taskmaster: Read /home/c/projects/2/shared/project/a.md and ${'x '.repeat(69)}…`,
    file: '/home/c/projects/3/shared/project/inbox/x/b.md',
  });
  assert.deepEqual(noteParts('See /home/c/a.md, then [the card](#/p/1/t/2?e=3) or [PR](https://x.test/home/c) (/tmp/b.txt).'), ['See ', { name: 'a.md', path: '/home/c/a.md' }, ', then ', { name: 'the card', href: '#/p/1/t/2?e=3' }, ' or [PR](https://x.test/home/c) (', { name: 'b.txt', path: '/tmp/b.txt' }, ').']);
});

const note = (n, text = `#${n} is built.`) => ({ author: `#${n} Some minion`, text, mail: true, need: 'fyi' });

test("the turn's line quotes the person's message and only counts the held notes", () => {
  const notes = [1, 2, 3, 4, 5, 6].map((n) => note(n));
  assert.deepEqual(turnRequestLine([...notes, { author: 'Cara', text: 'Yes, fix it' }]), { lead: "Cara's request, with 6 notes", quote: 'Yes, fix it' });
  // An agent's ask ahead of a person's is counted, not quoted.
  assert.deepEqual(turnRequestLine([{ author: 'Taskmaster of Delve', text: 'Go' }, note(1), { author: 'Cara', text: 'Stop' }]), { lead: "Cara's request, with 1 more message and 1 note", quote: 'Stop' });
});

test("with no person's message the turn's line names the first real ask, and never calls a note a request", () => {
  const ask = { author: '#7 Slow page', text: 'Which one?', need: 'ask' };
  assert.deepEqual(turnRequestLine([note(1), ask, { ...ask, author: '#8 Other' }]), { lead: 'a request from #7 Slow page, with 1 more message and 1 note', quote: 'Which one?' });
  // An ask that was held is still an ask, but one that woke the turn comes first.
  assert.equal(turnRequestLine([note(1), { ...ask, mail: true }]).lead, 'a request from #7 Slow page, with 1 note');
  assert.equal(
    turnRequestLine([
      { ...ask, mail: true },
      { author: 'Citadel', text: 'Carry on.' },
    ]).lead,
    'a request from Citadel, with 1 more message',
  );
  assert.deepEqual(turnRequestLine([note(1), note(2)]), { lead: 'a note from #1 Some minion, with 1 more note', quote: '#1 is built.' });
  // The app's held mail about a person's click carries their name; it is no message of theirs.
  assert.equal(turnRequestLine([{ author: 'Cara', text: 'Closed #4.', mail: true }]).lead, 'a note from Cara');
});

test("the turn's line quotes what was left while sealed, not the click that let it go", () => {
  const left = { mail: true, parked: true };
  const brief = { author: '#3 Leader', text: 'Build the header.', ...left };
  const go = { author: 'Cara', text: 'Unsealed you. The message left for you follows.' };
  assert.deepEqual(turnRequestLine([brief, note(1), go]), { lead: 'a request from #3 Leader, with 1 more message and 1 note', quote: 'Build the header.' });
  assert.deepEqual(turnRequestLine([note(1), brief, { author: 'Cara', text: 'Fix the header', ...left }, go]), { lead: "Cara's request, with 2 more messages and 1 note", quote: 'Fix the header' });
  assert.equal(turnRequestLine([brief, { author: 'Cara', text: 'Do the footer too', typed: true }]).quote, 'Do the footer too');
  assert.equal(turnRequestLine([{ ...brief, need: 'fyi' }, go]).lead, "Cara's request, with 1 note");
});

test("the turn's line shows a quoted message's markdown as plain words and cuts a long sender", () => {
  const quote = (text) => turnRequestLine([{ author: 'Cara', text }]).quote;
  assert.equal(quote('Waits on Cara: [15 picks](#/p/11/t/116?e=1832768).'), 'Waits on Cara: 15 picks.');
  assert.equal(quote('## Goal\n- **Fix** ![the shot](/a_(1).png) and [`it`](<x y>)'), 'Goal Fix the shot and it');
  assert.equal(quote('1. Keep snake_case_names and a[0] (this)'), 'Keep snake_case_names and a[0] (this)');
  const { lead } = turnRequestLine([{ author: `#9 ${'long title '.repeat(12)}`, text: 'Go' }, note(1)]);
  assert.ok(lead.length < 100 && lead.endsWith('…, with 1 note'), lead);
});
