// A minion's turn as a cloud session (#2153, src/cloud-turn.mjs), against a fake `claude`: the pty start through its first-run
// screen, the follow-up, the branch poll, the result's card and files, the branch deleted after fetch, and the teleport
// read-back when nothing is pushed. Origin is a bare repo here; the card route a stand-in server.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { keyFor, printedResult, questionsIn, readResult, sessionIn } from '../src/cloud-turn.mjs';
import { jsonLines } from './helpers.ts';

const root = mkdtempSync(join(tmpdir(), 'cloud-turn-'));
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
const origin = join(root, 'origin.git');
const work = join(root, 'work');
execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
execFileSync('git', ['clone', '-q', origin, work], { stdio: 'ignore' });
git(work, 'commit', '-q', '--allow-empty', '-m', 'start');
git(work, 'push', '-q', 'origin', 'HEAD:main');

const posted: unknown[] = [];
const api = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.url !== '/api/tickets/7/questions' || req.headers.authorization !== 'Bearer tok') return res.writeHead(404).end();
    // As src/routes/tickets.ts: 2 or more options, one of them recommended.
    const card = JSON.parse(body) as { questions: { options: { recommended?: boolean }[] }[] };
    if (!card.questions.every((q) => q.options.length >= 2 && q.options.some((o) => o.recommended))) return res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":"each question needs a recommended option"}');
    posted.push(card);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"href":"#/p/2/t/7?e=1"}');
  });
});
await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
after(() => {
  api.close();
  rmSync(root, { recursive: true, force: true }); // timing-ok: own temp dir
});

// The fake: `--cloud <text>` shows a first-run screen, waits for Enter, pushes its result to the branch named in the text and
// shows the session's link; `-p <text> --cloud <id>` pushes the next result; `--teleport <id>` prints a result between the markers.
const log = join(root, 'claude.log');
const fake = join(root, 'claude');
writeFileSync(
  fake,
  `#!${process.execPath}
const { appendFileSync, mkdtempSync, mkdirSync, writeFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');
const args = process.argv.slice(2);
// As git (flakyFetch): fails as many downloads as the file beside it says, and is the real one for everything else.
if (process.argv[1].endsWith('/git')) {
  const { readFileSync } = require('node:fs');
  const { spawnSync } = require('node:child_process');
  const left = join(process.argv[1], '..', 'left');
  const n = Number(readFileSync(left, 'utf8'));
  if (args.includes('fetch') && n > 0) { writeFileSync(left, String(n - 1)); console.error('early EOF'); process.exit(128); }
  process.exit(spawnSync(process.env.REAL_GIT, args, { stdio: 'inherit' }).status ?? 1);
}
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const mode = process.env.FAKE_MODE || 'push';
function push(text, reply) {
  if (['silent', 'ask', 'stuck'].includes(mode)) return;
  const branch = text.match(/cloud\\/[\\w-]+/)[0];
  const d = mkdtempSync(join(${JSON.stringify(root)}, 'vm-'));
  const g = (...a) => execFileSync('git', ['-C', d, ...a], { env: { ...process.env, GIT_AUTHOR_NAME: 'vm', GIT_AUTHOR_EMAIL: 'v@m', GIT_COMMITTER_NAME: 'vm', GIT_COMMITTER_EMAIL: 'v@m' } });
  execFileSync('git', ['clone', '-q', ${JSON.stringify(origin)}, d]);
  mkdirSync(join(d, '.citadel/out'), { recursive: true });
  writeFileSync(join(d, '.citadel/out/report.md'), '# Report ' + reply);
  // beat: a helper's runner, which pushes a progress commit to <branch>-beat before its result, and the command's exit code in it.
  if (mode === 'beat') { g('commit', '-q', '--allow-empty', '-m', '[skip ci] 3 min into the step: tests 40/120'); g('push', '-q', 'origin', 'HEAD:refs/heads/' + branch + '-beat'); }
  writeFileSync(join(d, '.citadel/result.json'), JSON.stringify({ job: branch, reply, ...(mode === 'beat' ? { code: 3 } : {}), card: reply === 'first' ? { questions: [{ question: 'Which?', options: [{ label: 'A', recommended: true }, { label: 'B' }] }] } : null, files: ['.citadel/out/report.md', '../../etc/passwd'] }));
  // stray: as session_01CCievTuZm4rpBfvJoJd4WY did on 2026-11-26, the result goes only to the session's own working branch.
  g('add', '-A'); g('commit', '-q', '-m', reply); g('push', '-q', 'origin', 'HEAD:refs/heads/' + (mode === 'stray' ? 'claude/work-' + branch.split('/')[1] : branch));
}
if (args[0] === '-p') {
  if (mode === 'fail') { console.error('session not found'); process.exit(1); }
  // hang: the message arrives and is answered, but \`claude -p\` itself never comes back.
  if (mode === 'mute') { setInterval(() => {}, 1000); return; }
  if (mode === 'hang') { push(args[1], 'answered anyway'); setInterval(() => {}, 1000); return; }
  if (mode === 'refuse') { console.log(JSON.stringify({ ok: false, error: 'archived' })); process.exit(0); }
  push(args[1], 'second');
  console.log(JSON.stringify({ ok: true }));
} else if (args[0] === '--teleport') {
  writeFileSync(${JSON.stringify(join(root, 'teleport-env'))}, String(process.env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG));
  if (mode === 'ask') process.stdout.write('\\x1b[2Jtranscript...\\n\\u25cfInterrupted\\u00b7noanswersavedforClaude\\'squestions:\\n  \\u23bf  \\u00b7 Which database? (Postgres / SQLite)\\n\\u25cfSession resumed\\n');
  else if (mode === 'stuck') process.stdout.write('\\x1b[2Jtranscript...\\nworking on it\\n');
  else process.stdout.write('\\x1b[2Jtranscript...\\nCITADEL-RESULT-BEGIN\\n{"reply":"from teleport","files":[]}\\nCITADEL-RESULT-END\\n');
  setInterval(() => {}, 1000);
} else {
  const begin = () => {
    push(args[1], 'first');
    if (mode !== 'noid') process.stdout.write('Created https://claude.ai/code/session_01FAKEabc123\\n');
    setInterval(() => {}, 1000);
  };
  process.stdin.setRawMode?.(true);
  // upload: what 2.1.358 asks when the checkout's history isn't one GitHub has; a key there could agree to it.
  if (mode === 'upload') {
    process.stdout.write('Upload\\x1b[8Gthis\\x1b[13Grepository\\x1b[24Gto\\x1b[27GAnthropic?\\n\\u276f No, don\\'t start the session\\n  Yes, upload it\\nenter to confirm\\n');
    process.stdin.on('data', () => appendFileSync(${JSON.stringify(log)}, '"a key on the upload screen"\\n'));
    return;
  }
  if (mode === 'mute') process.exit(1);
  // gone: a question that closes by itself, its text still in the output, and the id only after the time a standing one is given.
  if (mode === 'gone') {
    process.stdout.write('\\u276f No, not now\\n  Yes, update\\nenter\\x1b[8Gto\\x1b[11Gconfirm \\u00b7 esc to cancel\\n');
    setTimeout(() => process.stdout.write('\\x1b[2JCreating cloud session...\\n'), 500);
    setTimeout(begin, 5000);
    return;
  }
  // The task's own words can be on the start screen: these are about an upload, and ask nothing.
  if (mode === 'words') process.stdout.write('Why can we not upload this repository?\\n');
  if (mode === 'hold') { process.stdout.write('Welcome, someone@example.com\\n' + 'x'.repeat(500) + '\\nsomeone@example.com:\\x1b[22Gplan\\x1b[27Glimit\\x1b[33Greached\\n'); setInterval(() => {}, 1000); return; }
  if (mode === 'swallow') {
    // A key that lands while it is busy is lost, and nothing is drawn again.
    process.stdout.write('Press Enter to continue\\n');
    process.stdin.once('data', () => process.stdin.once('data', begin));
    return;
  }
  if (!mode.startsWith('trust-')) {
    process.stdout.write('Welcome\\n\\x1b[1mPress Enter to continue\\x1b[0m\\n');
    process.stdin.once('data', begin);
    return;
  }
  // The trust screen as 2.1.358 draws it (words set apart by cursor moves). Shortly after it shows it is drawn again with the
  // cursor back where it started, so a key sent before that is one too early. The older layout, Yes first, has no redraw here.
  // A git worktree (every minion's folder) is asked about its repository instead (#3257); home is a wider Yes nobody here gives.
  const what = mode === 'trust-repository' ? 'repository' : mode === 'trust-home' ? 'repository\\x1b[33Gand\\x1b[37Gmy\\x1b[40Ghome\\x1b[45Gfolder' : 'folder';
  const names = ['No,\\x1b[8Gexit', 'Yes,\\x1b[9GI\\x1b[11Gtrust\\x1b[17Gthis\\x1b[22G' + what];
  if (mode === 'trust-yes-first') names.reverse();
  let at = 0;
  let settled = mode === 'trust-yes-first';
  const draw = () => process.stdout.write('\\x1b[2GTrust\\x1b[8Gthis\\x1b[13G' + what + '?\\n' + names.map((n, i) => (i === at ? '\\x1b[2G\\u276f\\x1b[4G' : '\\x1b[4G') + n + '\\n').join('') + 'enter\\x1b[8Gto\\x1b[11Gconfirm\\n');
  const enter = () => {
    if (names[at].startsWith('No')) { process.stdout.write("Claude Code didn't start because this folder isn't trusted.\\n"); process.exit(1); }
    process.stdin.removeAllListeners('data');
    process.stdout.write('\\x1b[2J');
    begin();
  };
  process.stdin.on('data', (b) => {
    if (!settled) { process.stdout.write('A key before the redraw.\\n'); process.exit(1); }
    for (const k of String(b).match(/\\x1b\\[[AB]|\\r/g) ?? []) {
      if (k === '\\r') enter();
      else { at = Math.max(0, Math.min(1, at + (k.endsWith('B') ? 1 : -1))); draw(); }
    }
  });
  draw();
  if (!settled) setTimeout(() => { settled = true; at = 0; draw(); }, 600);
}
`,
);
chmodSync(fake, 0o755);

/** Run the driver on `job`; its stream-json lines. */
function drive(job: object, env: Record<string, string> = {}): Promise<Record<string, unknown>[]> {
  const file = join(root, `job-${Math.random()}.json`);
  writeFileSync(file, JSON.stringify({ claude: fake, cwd: work, files: join(root, 'files'), limitMs: 60_000, pollMs: 100, startMs: 30_000, sha: null, session: null, ...job }));
  const p = spawn(process.execPath, [join(import.meta.dirname, '../src/cloud-turn.mjs'), file], {
    env: { ...process.env, COORDINATOR_API: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, COORDINATOR_TOKEN: 'tok', COORDINATOR_TICKET: '7', ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  p.stdin.end('{"type":"user"}\n');
  let out = '';
  p.stdout.on('data', (b) => (out += b));
  return new Promise((r) =>
    p.on('exit', () =>
      r(
        out
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l)),
      ),
    ),
  );
}
const texts = (evs: Record<string, unknown>[]) => evs.filter((e) => e.type === 'assistant').map((e) => (e.message as { content: { text: string }[] }).content[0].text);

test('a start presses through the first-run screen, reads the result off its branch, posts its card and deletes the branch', async () => {
  const branch = 'cloud/t7-a';
  const evs = await drive({ branch, text: `Push your result to ${branch}.` });
  const session = evs.find((e) => e.type === 'system' && e.subtype === 'cloud' && !e.sha);
  assert.deepEqual({ ...session }, { type: 'system', subtype: 'cloud', session: 'session_01FAKEabc123', url: 'https://claude.ai/code/session_01FAKEabc123', branch, owed: [branch] });
  const read = evs.find((e) => e.subtype === 'cloud' && e.sha);
  assert.equal(typeof read?.sha, 'string');
  assert.match(texts(evs).at(-1)!, /^first\n\nFiles: \[report\.md\]/);
  assert.equal((evs.at(-1) as { type: string; is_error: boolean }).is_error, false);
  assert.deepEqual(
    posted.at(-1),
    {
      questions: [
        {
          question: 'Which?',
          options: [
            { label: 'A', recommended: true },
            { label: 'B', why_not: "The cloud session didn't say why." },
          ],
        },
      ],
    },
    'a reason the session left out is stood in for, so the card is not lost',
  );
  assert.equal(readFileSync(join(root, 'files', 'report.md'), 'utf8'), '# Report first');
  assert.equal(existsSync(join(root, 'files', 'passwd')), false, 'a path out of .citadel/out is refused');
  assert.equal(git(origin, 'branch', '--list', branch), '', 'deleted after the fetch');
  assert.equal(git(work, 'for-each-ref', 'refs/citadel-cloud'), '');
});

for (const [mode, how] of [
  ['trust-no-first', 'the cursor starting on No'],
  ['trust-yes-first', 'the cursor starting on Yes'],
  ['trust-repository', "a worktree's, which asks about its repository"],
])
  test(`a start answers the trust screen Yes, ${how}`, async () => {
    const branch = `cloud/t7-${mode}`;
    const evs = await drive({ branch, text: `Push your result to ${branch}.`, startMs: 15_000 }, { FAKE_MODE: mode });
    assert.match(texts(evs).at(-1)!, /^first/);
  });

test('a question with No picked that it does not know is never answered, and the start ends at once with its words', async () => {
  const branch = 'cloud/t7-home';
  const evs = await drive({ branch, text: `Push your result to ${branch}.`, startMs: 30_000 }, { FAKE_MODE: 'trust-home' });
  const end = evs.at(-1) as { is_error: boolean; result: string };
  assert.equal(end.is_error, true);
  assert.match(end.result, /didn't start: Claude Code asked something nobody here answers: .*Trust this repository and my home folder\?/s);
  assert.doesNotMatch(JSON.stringify(evs), /isn't trusted|may have started/, 'no key pressed, no watching for a session that never was');
});

test('a question that closed by itself is not taken for one still standing: the start carries on', async () => {
  const branch = 'cloud/t7-gone';
  const evs = await drive({ branch, text: `Push your result to ${branch}.`, startMs: 15_000 }, { FAKE_MODE: 'gone' });
  assert.match(texts(evs).at(-1) ?? '', /^first/);
});

test('a follow-up goes to the same session with -p and reads its next push', async () => {
  const branch = 'cloud/t7-b';
  const before = posted.length;
  const evs = await drive({ branch, session: 'session_01FAKEabc123', sha: 'old', text: `The answer: A. Push to ${branch}.` });
  const calls = jsonLines(log);
  assert.deepEqual(calls.at(-1), ['-p', `The answer: A. Push to ${branch}.`, '--cloud', 'session_01FAKEabc123', '--disallowedTools', 'AskUserQuestion', '--output-format', 'json']);
  assert.equal(
    evs.some((e) => e.subtype === 'cloud' && e.session !== 'session_01FAKEabc123'),
    false,
    'no new session',
  );
  assert.match(texts(evs).at(-1)!, /^second/);
  assert.equal(posted.length, before, 'no card in this result');
  assert.equal(git(origin, 'branch', '--list', branch), '');
});

/** Push `result` to `branch` on origin, as a session would; its sha. */
function pushed(branch: string, result: string) {
  const d = mkdtempSync(join(root, 'push-'));
  execFileSync('git', ['clone', '-q', origin, d], { stdio: 'ignore' });
  mkdirSync(join(d, '.citadel'), { recursive: true });
  writeFileSync(join(d, '.citadel/result.json'), result);
  git(d, 'add', '-A');
  git(d, 'commit', '-q', '-m', branch);
  git(d, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
  return git(d, 'rev-parse', 'HEAD');
}

test("an answer pushed after its turn ended is shown as late before the next message goes, never as that message's reply", async () => {
  pushed('cloud/t7-late', '{"reply":"the late one","card":null,"files":[]}');
  const evs = await drive({ branch: 'cloud/t7-next', owed: ['cloud/t7-late'], session: 'session_01FAKEabc123', sha: 'old', text: 'Next. Push to cloud/t7-next.' });
  const said = texts(evs);
  assert.match(said[0], /came in after that turn ended:\n\nthe late one/);
  assert.match(said.at(-1)!, /^second/, 'its own reply is its own push');
  assert.equal(git(origin, 'branch', '--list', 'cloud/t7-late'), '', 'the late branch is read and deleted');
  assert.equal(
    evs.some((e) => e.subtype === 'cloud' && e.branch === 'cloud/t7-next' && !e.sha),
    true,
    "this turn's branch is said, for the next one's late look",
  );
});

test('a result that cannot be read stays on its branch, and its sha is said so it is not read again', async () => {
  const sha = pushed('cloud/t7-bad', '{"card":null}');
  const evs = await drive({ branch: 'cloud/t7-bad', session: 'session_01FAKEabc123', text: 'x' }, { FAKE_MODE: 'silent' });
  const last = evs.at(-1) as { is_error: boolean; result: string };
  assert.equal(last.is_error, true);
  assert.match(last.result, /couldn't be read: .*no reply/);
  assert.equal(git(origin, 'rev-parse', 'refs/heads/cloud/t7-bad'), sha, 'kept on origin for a look');
  assert.equal(
    evs.some((e) => e.subtype === 'cloud' && e.sha === sha),
    true,
  );
});

test('a listed file that never came home is named, not linked, and its branch is kept to fetch it from', async () => {
  const sha = pushed('cloud/t7-gap', JSON.stringify({ reply: 'see the report', card: null, files: ['.citadel/out/gone.md'] }));
  const evs = await drive({ branch: 'cloud/t7-gap', session: 'session_01FAKEabc123', text: 'x' }, { FAKE_MODE: 'silent' });
  const reply = texts(evs).at(-1)!;
  assert.doesNotMatch(reply, /\[gone\.md\]/, 'no link to a file that was never written');
  assert.match(reply, /Not brought home .*`\.citadel\/out\/gone\.md`.*`cloud\/t7-gap`/);
  assert.equal(git(origin, 'rev-parse', 'refs/heads/cloud/t7-gap'), sha, 'kept on origin');
});

test('a session that never pushes is read back through teleport in a throwaway clone', async () => {
  const head = git(work, 'rev-parse', 'HEAD');
  const evs = await drive({ branch: 'cloud/t7-c', session: 'session_01FAKEabc123', text: 'cloud/t7-c', limitMs: 300 }, { FAKE_MODE: 'silent', CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' });
  assert.equal(texts(evs).at(-1), 'from teleport');
  const calls = jsonLines(log);
  assert.deepEqual(calls.at(-1), ['--teleport', 'session_01FAKEabc123']);
  assert.equal(readFileSync(join(root, 'teleport-env'), 'utf8'), '1', "the turn's switch reaches the read-back (#2789)");
  assert.equal(git(work, 'rev-parse', 'HEAD'), head, "the minion's checkout is untouched");
});

test('the result from outside is checked before anything is done with it', () => {
  assert.deepEqual(readResult('{"reply":"hi","card":{"questions":[1]},"files":[".citadel/out/a.md","x/y","../.citadel/out/b",".citadel/out/../../c",7]}'), { reply: 'hi', card: { questions: [1] }, files: ['.citadel/out/a.md'] });
  assert.throws(() => readResult('{"card":null}'), /no reply/);
  assert.throws(() => readResult('[1]'), /no reply/);
  assert.deepEqual(readResult('{"reply":"x","card":{"questions":"no"}}').card, null);
  assert.equal(printedResult('a CITADEL-RESULT-BEGIN {"reply":1} CITADEL-RESULT-END'), '{"reply":1}');
  assert.equal(printedResult('CITADEL-RESULT-BEGIN half'), null);
  const told = 'If it printed a CITADEL-RESULT-BEGIN line, repeat everything from that line to CITADEL-RESULT-END as your last message.';
  assert.equal(printedResult(told), null, "the prompt's own mention of the markers is no result: the read goes on until the real one is drawn");
  assert.equal(printedResult(`${told}\nCITADEL-RESULT-BEGIN\n{"reply":"x"}\nCITADEL-RESULT-END`), '{"reply":"x"}');
  assert.equal(printedResult(`CITADEL-RESULT-BEGIN\n{"reply":"x"}\nCITADEL-RESULT-END\n${told}`), '{"reply":"x"}', 'nor does a later mention hide it');
  // A screen as Claude Code 2.1 drew it on 2026-12-03: words set apart by cursor moves, a long line wrapped by a carriage return.
  const drawn =
    'pushed.\r\x1b[2C\x1b[2BCITADEL-RESULT-BEGIN\r\x1b[2C\x1b[1B{"reply":"Cloud\x1b[19Gflake\x1b[25Grun\x1b[29Gat\x1b[32G39b637bd:\\n-\x1b[77Gtest/a.test.ts:\x1b[107Gclean,\x1b[114G0\x1b[116Gof\x1b[119G10\x1b[122Gfailed,\x1b[191G28\r\x1b[2C\x1b[1Bs","card":null,"files":[".citadel/out/flake.jsonl"]}\r\x1b[2C\x1b[1BCITADEL-RESULT-END';
  assert.equal(readResult(printedResult(drawn) ?? '').reply, 'Cloud flake run at 39b637bd:\n- test/a.test.ts: clean, 0 of 10 failed, 28 s', 'its words keep their spaces, and the wrap reads as one');
  assert.deepEqual(sessionIn('\x1b[32mhttps://claude.ai/code/session_01Ab-c_d\x1b[0m'), { session: 'session_01Ab-c_d', url: 'https://claude.ai/code/session_01Ab-c_d' });
  assert.equal(sessionIn('nothing yet'), null);
  assert.equal(keyFor('\u276f\x1b[4GNo,\x1b[8Gexit\n\x1b[4GYes,\x1b[9GI\x1b[11Gtrust\x1b[17Gthis\x1b[22Gfolder\nenter to confirm'), '\x1b[B', 'on No, Yes below: move only');
  assert.equal(keyFor('\x1b[4GNo, exit\n\u276f\x1b[4GYes, I trust this folder'), '\r', 'on Yes: confirm');
  assert.equal(keyFor('\u276f 1. Yes, I trust this folder\n  2. No, exit'), '\r', 'Yes first, cursor on it');
  assert.equal(keyFor('  1. Yes, I trust this folder\n\u276f 2. No, exit'), '\x1b[A', 'on No, Yes above');
  assert.equal(keyFor('\u276f No, exit  Yes, I trust this folder  \x1b[2J No, exit \u276f Yes, I trust this folder'), '\r', 'the latest drawing counts');
  assert.equal(keyFor('Yes, I trust this folder  enter to confirm'), null, 'no cursor read: never a blind Enter');
  assert.equal(keyFor('Trust this repository?\n\u276f No, exit\n  Yes, I trust this repository\nenter to confirm'), '\x1b[B', "a worktree's screen");
  assert.equal(keyFor('  No, exit\n\u276f Yes, I trust this repository\nenter to confirm'), '\r');
  assert.equal(keyFor('\u276f Yes, I trust this folder and its repository\n  No, exit'), '\r');
  assert.equal(keyFor('\u276f No, exit\n  Yes, I trust this repository and my home folder\nenter to confirm'), null, "a wider Yes is a person's");
  assert.equal(keyFor('  No, exit\n\u276f Yes, I trust this repository and my home folder\nenter to confirm'), null);
  assert.equal(keyFor('\u276f No, not now\n  Yes, trust every listed worktree\nenter to confirm'), null, 'never Enter on a No');
  assert.equal(keyFor('Press  Enter to continue'), '\r');
  assert.equal(keyFor('working'), null);
});

test("a start passes the minion's model and effort, and its result carries the estimated cost", async () => {
  const branch = 'cloud/t7-m';
  const evs = await drive({ branch, text: `Push to ${branch}.`, model: 'opus', effort: 'high', cost: 0.4 });
  const start = jsonLines(log).find((a) => a[0] === '--cloud' && a[1] === `Push to ${branch}.`);
  assert.deepEqual(start, ['--cloud', `Push to ${branch}.`, '--model', 'opus', '--effort', 'high', '--disallowedTools', 'AskUserQuestion']);
  assert.deepEqual([(evs.at(-1) as { total_cost_usd: number }).total_cost_usd, (evs.at(-1) as { cloud_cost_usd: number }).cloud_cost_usd], [0, 0.4], "its own estimate, never a session's running total");
  const fevs = await drive({ branch: 'cloud/t7-m2', session: 'session_01FAKEabc123', sha: 'old', text: 'Push to cloud/t7-m2.', model: 'opus', effort: 'high', cost: 0.1 });
  assert.deepEqual(jsonLines(log).at(-1), ['-p', 'Push to cloud/t7-m2.', '--cloud', 'session_01FAKEabc123', '--model', 'opus', '--effort', 'high', '--disallowedTools', 'AskUserQuestion', '--output-format', 'json']);
  assert.equal((fevs.at(-1) as { cloud_cost_usd: number }).cloud_cost_usd, 0.1);
});

test('a follow-up the session refuses lets the session go, so the next turn runs at perigee', async () => {
  const evs = await drive({ branch: 'cloud/t7-f', session: 'session_01FAKEabc123', sha: 'old', text: 'Push to cloud/t7-f.' }, { FAKE_MODE: 'fail' });
  assert.deepEqual({ ...evs.filter((e) => e.subtype === 'cloud').at(-1) }, { type: 'system', subtype: 'cloud', session: 'session_01FAKEabc123', gone: true });
  const last = evs.at(-1) as { is_error: boolean; result: string };
  assert.equal(last.is_error, true);
  assert.match(last.result, /session not found[\s\S]*next turn runs at perigee/);
  const refusedEvs = await drive({ branch: 'cloud/t7-r', session: 'session_01FAKEabc123', sha: 'old', text: 'Push to cloud/t7-r.', cost: 0.1 }, { FAKE_MODE: 'refuse' });
  assert.equal(refusedEvs.filter((e) => e.subtype === 'cloud').at(-1)?.gone, true, 'an {"ok":false} answer is a refusal too');
  assert.equal((refusedEvs.at(-1) as { cloud_cost_usd: number }).cloud_cost_usd, 0, 'nothing went, so nothing is counted');
});

test('a start whose key Claude Code swallowed presses it again, and the job comes home', async () => {
  const branch = 'cloud/t7-swallow';
  const evs = await drive({ branch, text: `Push to ${branch}.`, startMs: 20_000, againMs: 1000 }, { FAKE_MODE: 'swallow' });
  assert.match(texts(evs).at(-1)!, /^first/);
  assert.ok(
    evs.some((e) => e.subtype === 'cloud' && e.session === 'session_01FAKEabc123'),
    'its id showed',
  );
});

test('a start never agrees to upload the checkout: it ends at once, saying why, with no key pressed', async () => {
  const evs = await drive({ branch: 'cloud/t7-up', text: 'Push to cloud/t7-up.', startMs: 20_000 }, { FAKE_MODE: 'upload' });
  const end = evs.at(-1) as { is_error: boolean; result: string };
  assert.equal(end.is_error, true);
  assert.match(end.result, /didn't start: .*upload this checkout/);
  assert.ok(!readFileSync(log, 'utf8').includes('a key on the upload screen'));
});

test('a task that only talks of uploading the repository starts as any other, and a start that dies with nothing drawn says so', async () => {
  const branch = 'cloud/t7-words';
  const evs = await drive({ branch, text: `Push to ${branch}.`, startMs: 20_000 }, { FAKE_MODE: 'words' });
  assert.match(texts(evs).at(-1)!, /^first/);
  const mute = await drive({ branch: 'cloud/t7-mute', text: 'x', startMs: 20_000 }, { FAKE_MODE: 'mute' });
  assert.match((mute.at(-1) as { result: string }).result, /didn't start\. Claude Code's last words: none, it drew nothing/);
});

test('a start whose id never showed says what was on its screen when it gives up', async () => {
  const evs = await drive({ branch: 'cloud/t7-held', text: 'x', startMs: 1500, beat: 'cloud/t7-held-beat', quietMs: 1500 }, { FAKE_MODE: 'hold' });
  const { result } = evs.at(-1) as { result: string };
  assert.match(result, /its id never showed[\s\S]*\(an address\): plan limit reached$/);
  assert.ok(result.length < 400, `the job log keeps 400 characters, and the end says most: ${result.length}`);
});

test('a start whose id never shows still reads its result off the branch, so perigee does not redo the job', async () => {
  const branch = 'cloud/t7-n';
  const evs = await drive({ branch, text: `Push to ${branch}.`, startMs: 5000 }, { FAKE_MODE: 'noid' });
  assert.match(texts(evs).at(-1)!, /^first/);
  assert.equal((evs.at(-1) as { is_error: boolean }).is_error, false);
  assert.equal(git(origin, 'branch', '--list', branch), '');
});

test('a checkout that cannot reach origin fails at once, before a session starts, saying why', async () => {
  const lost = join(root, 'lost');
  execFileSync('git', ['clone', '-q', origin, lost], { stdio: 'ignore' });
  git(lost, 'remote', 'set-url', 'origin', join(root, 'nowhere.git'));
  const calls = jsonLines(log).length;
  const evs = await drive({ cwd: lost, branch: 'cloud/t7-x', text: 'Push to cloud/t7-x.', limitMs: 600_000, cost: 0.4 });
  const last = evs.at(-1) as { is_error: boolean; result: string; cloud_cost_usd: number };
  assert.equal(last.is_error, true);
  assert.equal(last.cloud_cost_usd, 0, 'nothing was sent, so nothing is counted');
  assert.match(last.result, /can't reach the repo on GitHub/);
  assert.equal(jsonLines(log).length, calls, 'no session started');
});

mkdirSync(join(root, 'files'), { recursive: true });

const askScreen = "\u25cfInterrupted\u00b7noanswersavedforClaude'squestions:\r  \u23bf  \u00b7 Which database? (Postgres / SQLite)\r  \u00b7 Keep it? (Yes / No / Later)\r\u25cfSession resumed\r";

test('a question left open in the session is read off its screen: each question with its options, the first one recommended', () => {
  assert.deepEqual(questionsIn(askScreen), {
    questions: [
      { question: 'Which database?', header: 'Which database?', options: [{ label: 'Postgres', recommended: true }, { label: 'SQLite' }], multiSelect: false },
      { question: 'Keep it?', header: 'Keep it?', options: [{ label: 'Yes', recommended: true }, { label: 'No' }, { label: 'Later' }], multiSelect: false },
    ],
  });
  assert.equal(questionsIn(`\u25cfInterrupted\u00b7noanswersavedforClaude'squestions:\r  \u23bf  \u00b7 Old one? (X / Y)\rlater work\r${askScreen}`)?.questions.length, 2, 'the last block, not an earlier one');
  assert.equal(questionsIn('working on it\r'), null);
  assert.equal(questionsIn("\u25cfInterrupted\u00b7noanswersavedforClaude'squestions:\r  \u23bf  \u00b7 No options here\r"), null, 'a card needs 2 options');
});

test('a session that goes quiet with a question open: it is read back after idleMs, its question posted as a card, and the turn ends there', async () => {
  const before = posted.length;
  const evs = await drive({ branch: 'cloud/t7-ask', session: 'session_01FAKEabc123', text: 'cloud/t7-ask', limitMs: 20_000, idleMs: 300, teleportMs: 8000 }, { FAKE_MODE: 'ask' });
  assert.equal(posted.length, before + 1);
  assert.equal((posted.at(-1) as { questions: { question: string }[] }).questions[0].question, 'Which database?');
  const last = evs.at(-1) as { is_error: boolean; result: string };
  assert.equal(last.is_error, false, 'a question is an answer, not a failure');
  assert.match(last.result, /was waiting on a question/);
  assert.match(last.result, /Which database\?/);
  assert.equal(
    evs.some((e) => e.subtype === 'cloud' && e.branch === 'cloud/t7-ask'),
    true,
    'its branch is kept for the next turn',
  );
});

test("the person's answer goes back into the same session as a follow-up", async () => {
  const evs = await drive({ branch: 'cloud/t7-ans', session: 'session_01FAKEabc123', sha: 'old', owed: ['cloud/t7-ask'], text: 'Postgres. Push to cloud/t7-ans.' });
  assert.deepEqual(
    jsonLines(log)
      .find((a) => a[0] === '-p' && a[1] === 'Postgres. Push to cloud/t7-ans.')
      ?.slice(2, 4),
    ['--cloud', 'session_01FAKEabc123'],
  );
  assert.match(texts(evs).at(-1)!, /^second/);
});

test('a session that is quiet but asks nothing is said to be quiet once, and waited for to the limit', async () => {
  const evs = await drive({ branch: 'cloud/t7-quiet', session: 'session_01FAKEabc123', text: 'cloud/t7-quiet', limitMs: 4000, idleMs: 300, teleportMs: 1000 }, { FAKE_MODE: 'stuck' });
  assert.equal(texts(evs).filter((t) => /no push yet and no question/.test(t)).length, 1);
  assert.equal((evs.at(-1) as { is_error: boolean }).is_error, true);
});

test("a result pushed only to the session's own claude/ branch is read from there, and that branch is left alone; another job's result there is not", async () => {
  // A working branch that already holds an earlier job's result, as tonight's did: never read as this job's.
  const d = join(root, 'stale');
  execFileSync('git', ['clone', '-q', origin, d], { stdio: 'ignore' });
  mkdirSync(join(d, '.citadel'), { recursive: true });
  writeFileSync(join(d, '.citadel/result.json'), JSON.stringify({ job: 'cloud/t7-earlier', reply: 'stale', files: [] }));
  git(d, 'add', '-A');
  git(d, 'commit', '-q', '-m', 'earlier');
  git(d, 'push', '-q', 'origin', 'HEAD:refs/heads/claude/work-stale');
  const branch = 'cloud/t7-stray';
  const evs = await drive({ branch, session: 'session_01FAKEabc123', sha: 'old', text: `Push to ${branch}.`, limitMs: 20_000, idleMs: 15_000 }, { FAKE_MODE: 'stray' });
  assert.match(texts(evs).at(-1)!, /^second/);
  assert.equal((evs.at(-1) as { is_error: boolean }).is_error, false);
  assert.equal(jsonLines(log).at(-1)?.[0], '-p', 'read off the branch, not through teleport');
  assert.notEqual(git(origin, 'branch', '--list', 'claude/work-t7-stray'), '', "the session's own branch is kept");
  assert.notEqual(git(origin, 'branch', '--list', 'claude/work-stale'), '');
});

test('a result naming another job is not read off its own result branch either', async () => {
  const d = join(root, 'other');
  execFileSync('git', ['clone', '-q', origin, d], { stdio: 'ignore' });
  mkdirSync(join(d, '.citadel'), { recursive: true });
  writeFileSync(join(d, '.citadel/result.json'), JSON.stringify({ job: 'cloud/t7-someone-else', reply: 'wrong', files: [] }));
  git(d, 'add', '-A');
  git(d, 'commit', '-q', '-m', 'other');
  git(d, 'push', '-q', 'origin', 'HEAD:refs/heads/cloud/t7-own');
  const evs = await drive({ branch: 'cloud/t7-own', session: 'session_01FAKEabc123', text: 'cloud/t7-own', limitMs: 300 }, { FAKE_MODE: 'silent' });
  assert.equal(texts(evs).at(-1), 'from teleport');
});

test("a helper's beat seen beside its result shows no progress line (a finished step isn't handed over), the exit code comes back, a card comes back as text, and the beat branch goes", async () => {
  const branch = 'cloud/t7-beat';
  const before = posted.length;
  const evs = await drive({ branch, beat: `${branch}-beat`, quietMs: 60_000, cards: false, text: `Push to ${branch}.` }, { FAKE_MODE: 'beat' });
  // The fake pushes its beat and its result together: the result wins the look, so no progress line hands a finished step over.
  assert.deepEqual(
    evs.filter((e) => e.subtype === 'cloud_progress'),
    [],
  );
  assert.deepEqual(
    evs.filter((e) => e.subtype === 'cloud_result'),
    [{ type: 'system', subtype: 'cloud_result', code: 3 }],
  );
  assert.equal(posted.length, before, 'no card is posted for a helper');
  assert.match(texts(evs).at(-1)!, /It asked .*\n- \{"question":"Which\?"/s);
  assert.equal(git(origin, 'branch', '--list', `${branch}-beat`), '', 'beat branch deleted');
});

test("a helper's session with no progress for quietMs is read back once and then ends as not delivered, long before its limit", async () => {
  const evs = await drive({ branch: 'cloud/t7-hush', session: 'session_01FAKEabc123', beat: 'cloud/t7-hush-beat', quietMs: 1500, text: 'cloud/t7-hush', limitMs: 600_000, teleportMs: 1000 }, { FAKE_MODE: 'stuck' });
  assert.ok(evs.some((e) => e.subtype === 'cloud' && e.quiet === true));
  assert.match((evs.at(-1) as { result: string }).result, /No progress from the cloud session session_01FAKEabc123 for \d+ min,/);
  assert.equal((evs.at(-1) as { is_error: boolean }).is_error, true);
});

/** The fake again, as a `git` ahead of the real one that fails the next `failures` downloads; the env a driver takes it with. */
function flakyFetch(failures: number) {
  const dir = mkdtempSync(join(root, 'flaky-'));
  writeFileSync(join(dir, 'left'), String(failures));
  symlinkSync(fake, join(dir, 'git'));
  return { PATH: `${dir}:${process.env.PATH}`, FAKE_MODE: 'silent', REAL_GIT: execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim() };
}
const ONE = 'session_01FAKEabc123';
/** The branches the session is still owed, as the last event about it says. */
const owedAfter = (evs: Record<string, unknown>[]) => evs.filter((e) => e.subtype === 'cloud').at(-1)!.owed as string[];

test('a result whose download fails once is read by the same turn', async () => {
  pushed('cloud/t7-once', '{"reply":"got it","card":null,"files":[]}');
  const evs = await drive({ branch: 'cloud/t7-once', session: ONE, text: 'x' }, flakyFetch(1));
  assert.equal(texts(evs).at(-1), 'got it');
});

test('a result that will not download ends the turn without saying its sha, so the next turn reads it', async () => {
  const sha = pushed('cloud/t7-down', '{"reply":"kept","card":null,"files":[]}');
  const evs = await drive({ branch: 'cloud/t7-down', session: ONE, text: 'x' }, flakyFetch(99));
  assert.match((evs.at(-1) as { result: string }).result, /couldn't be downloaded/);
  assert.equal(
    evs.some((e) => e.sha === sha),
    false,
    'a sha said is one never read again',
  );
  const next = await drive({ branch: 'cloud/t7-after', owed: ['cloud/t7-down'], session: ONE, text: 'Push to cloud/t7-after.' });
  assert.match(texts(next)[0], /kept/);
});

test('a late answer whose download fails stays owed, and the next turn shows it', async () => {
  pushed('cloud/t7-slow', '{"reply":"the slow one","card":null,"files":[]}');
  const evs = await drive({ branch: 'cloud/t7-slow-next', owed: ['cloud/t7-slow'], session: ONE, sha: 'old', text: 'x', limitMs: 300 }, flakyFetch(1));
  assert.deepEqual(owedAfter(evs), ['cloud/t7-slow'], "its own turn's branch was answered, through teleport");
  const next = await drive({ branch: 'cloud/t7-slow-last', owed: owedAfter(evs), session: ONE, sha: 'old', text: 'Push to cloud/t7-slow-last.' });
  assert.match(texts(next)[0], /the slow one/);
});

test('an answer still not there when the next message goes stays owed through that turn, and shows with a later one', async () => {
  // Nothing on the first branch yet, and the send to the second never comes back.
  const evs = await drive({ branch: 'cloud/t7-two', owed: ['cloud/t7-one'], session: ONE, sha: 'old', text: 'no push', sendMs: 3000 }, { FAKE_MODE: 'mute' });
  assert.deepEqual(owedAfter(evs), ['cloud/t7-one', 'cloud/t7-two']);
});

test('a follow-up that times out still has its branch kept, so the next turn shows its answer', async () => {
  const evs = await drive({ branch: 'cloud/t7-hang', session: ONE, sha: 'old', text: 'Push to cloud/t7-hang.', sendMs: 5000 }, { FAKE_MODE: 'hang' });
  assert.equal((evs.at(-1) as { is_error: boolean }).is_error, true);
  assert.equal(
    evs.some((e) => e.subtype === 'cloud' && e.branch === 'cloud/t7-hang'),
    true,
    'the branch its answer comes on is kept',
  );
  const next = await drive({ branch: 'cloud/t7-hang-next', owed: ['cloud/t7-hang'], session: ONE, sha: 'old', text: 'Push to cloud/t7-hang-next.' });
  assert.match(texts(next)[0], /answered anyway/);
});
