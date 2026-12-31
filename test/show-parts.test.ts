// "Show me where" links (#1122): every part in src/show-parts.ts is still named on an element in public/, the link and
// lookup the `citadel-where` command prints, and the ?show= address the router reads (public/threadrefs.js).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { findParts, findSpots, jobLink, partLink, PARTS, turnPlace } from '../src/show-parts.ts';
import { ROLE_NAMES, ROLES } from '../src/machine-roles.ts';
import { showParts } from '../public/threadrefs.js';

const PUBLIC = join(import.meta.dirname, '..', 'public');
const TMP = mkdtempSync(join(tmpdir(), 'show-parts-'));
mkdirSync(join(TMP, 'projects', '5', 'tickets', '1060'), { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));
const frontEnd = readdirSync(PUBLIC)
  .filter((f) => /\.(js|html)$/.test(f))
  .map((f) => readFileSync(join(PUBLIC, f), 'utf8'))
  .join('\n');

/** The part named on an element: `part` (data-part, part:, dataset.part) and the quoted name on the same line. */
const named = (name: string) => new RegExp(`(?:\\bpart|data-part)\\b[^\\n]{0,80}?['"\`]${name}['"\`]`).test(frontEnd);

test('every part in the list is still named in the front end', () => {
  const missing = PARTS.map((p) => p.name).filter((n) => !n.includes('{') && !named(n));
  assert.deepEqual(missing, [], `named in src/show-parts.ts but on no element in public/ (renamed or removed?): ${missing.join(', ')}`);
});

test('the check fails when a part is gone', () => {
  assert.equal(named('no-such-part-anywhere'), false);
});

// Most names are given at a call site (settingsRow({ part: 'fast-mode' })): these helpers put them on the element.
test('the helpers that take a part name put it on their element', () => {
  const src = (f: string) => readFileSync(join(PUBLIC, f), 'utf8');
  assert.match(src('look.js'), /export function settingsRow\(\{[^}]*\bpart \}(?:[^\n]*\n){1,6}[^\n]*h\(\s*'details',\s*\{[^}]*'data-part': part \?\? null/, 'settingsRow');
  assert.match(src('people.js'), /function accountRow\([^)]*\{ part \}[^\n]*\n\s*const \[row, sum\] = settingsRow\(\{ part,/, 'accountRow');
  assert.match(src('minion-rules.js'), /const live = \(meta,[^\n]*\n[^\n]*\n\s*const \[row, sum\] = settingsRow\(meta,/, "Minion rules' live rows");
});

test('part names are unique and fit the ?show= address', () => {
  const names = PARTS.map((p) => p.name);
  assert.equal(new Set(names).size, names.length);
  for (const n of names) assert.deepEqual(showParts(`#/p/2?show=${n.replace('{machine}', 'm'.repeat(30))}`)?.name, n.replace('{machine}', 'm'.repeat(30)), n);
  for (const p of PARTS) assert.match(p.page, /^(|\/t\/\{minion\}|\/machines\/\{machine\}|\/[a-z-]+)$/, p.name);
});

test('a link opens the page in the scheme, a minion part in the minion given', () => {
  const part = (n: string) => PARTS.find((p) => p.name === n)!;
  assert.equal(partLink(part('fast-mode'), 3), '#/p/3/approvals?show=fast-mode');
  assert.equal(partLink(part('message-box'), 3), '#/p/3?show=message-box');
  assert.equal(partLink(part('model-picker'), 3, 12), '#/p/3/t/12?show=model-picker');
  assert.equal(partLink(part('model-picker'), 3), null, "no minion: the Taskmaster's chat may not have it");
});

test('a question finds its part', () => {
  assert.deepEqual(
    findParts('where is the fast mode?').map((p) => p.name),
    ['fast-mode'],
  );
  assert.equal(findParts('where can I change the model')[0].name, 'model-picker');
  for (const q of ['runs on', 'where it runs', 'which computer']) assert.equal(findParts(q)[0]?.name, 'runs-on', q);
  assert.deepEqual(findParts('flux capacitor'), []);
  assert.deepEqual(findParts('fast mode dark mode'), [], 'a word no part has: no link rather than the wrong one');
  assert.equal(findParts('where can I move them')[0].name, 'list-groups');
});

test("the turn's scheme and minion come from its folder", () => {
  assert.deepEqual(turnPlace('/home/x/.local/share/claude-coordinator/projects/4/tickets/1060'), { scheme: '4', ticketId: '1060' });
  assert.deepEqual(turnPlace('/home/x/.local/share/claude-coordinator/projects/12/coordinator'), { scheme: '12', ticketId: null });
  assert.deepEqual(turnPlace('/tmp'), { scheme: null, ticketId: null });
});

test('citadel-where prints the link', () => {
  const out = execFileSync(join(import.meta.dirname, '..', 'tools', 'citadel-where'), ['--scheme', '5', 'fast', 'mode'], { encoding: 'utf8' });
  assert.equal(out, '[Fast mode](#/p/5/approvals?show=fast-mode)  Orders → Minion rules → Shipping\n');
  const aside = (cwd: string) => execFileSync(join(import.meta.dirname, '..', 'tools', 'citadel-where'), ['--scheme', '5', 'ask', 'on', 'the', 'side'], { encoding: 'utf8', cwd });
  assert.equal(aside('/'), "Ask on the side: beside Send in a minion's chat. It's in a minion's chat: pass --minion N for a link.\n");
  assert.equal(aside(join(TMP, 'projects', '5', 'tickets', '1060')), "[Ask on the side](#/t/1060?show=ask-on-the-side)  beside Send in a minion's chat\n");
});

test('the router reads ?show= off any page address, and only a part name', () => {
  assert.deepEqual(showParts('#/p/2/approvals?show=fast-mode'), { hash: '#/p/2/approvals', name: 'fast-mode' });
  assert.deepEqual(showParts('#/t/2552?show=model-picker'), { hash: '#/t/2552', name: 'model-picker' });
  assert.equal(showParts('#/p/2/approvals'), null);
  assert.equal(showParts('#/p/2?e=12'), null);
  assert.equal(showParts('#/p/2?show="><img>'), null);
});

test('the CI page is findable by what people ask (#2330)', () => {
  assert.equal(findParts('what is the CI running').at(0)?.name, 'ci-runners');
  assert.equal(findParts('pending ci runs queue')[0]?.name, 'ci-queue');
  assert.equal(partLink(PARTS.find((p) => p.name === 'ci-runners')!, 4), '#/p/4/ci?show=ci-runners');
});

// #3107: "a link to the spot to make the change": every job on a computer's row, by the name its page and tools use.
test('each job a computer does has a link that opens it there', () => {
  const jobs = PARTS.filter((p) => p.page === '/machines/{machine}');
  assert.deepEqual(
    jobs.map((p) => [p.name, p.label]),
    ROLES.map((r) => [`${r}-{machine}`, ROLE_NAMES[r]]),
  );
  assert.equal(jobLink(10, 'cara-desktop', 'gpu'), '#/p/10/machines/cara-desktop?show=gpu-cara-desktop');
  const card = readFileSync(join(PUBLIC, 'machine-card.js'), 'utf8');
  assert.match(card, /class: 'mrole-line', 'data-part': `\$\{r\.role\}-\$\{m\.name\}`/);
  assert.match(card, /dataset\.part = `turns-\$\{m\.name\}`/);
});

test('a job is found with its computer in the words, or asks for one', () => {
  const found = (...w: string[]) => {
    const s = findSpots(w.join(' '));
    return [s.parts.map((p) => p.label), s.machine];
  };
  assert.deepEqual(found('GPU', 'jobs', 'on', 'cara-desktop'), [['GPU jobs'], 'cara-desktop']);
  assert.deepEqual(found('GPU', 'jobs'), [['GPU jobs'], null]);
  assert.deepEqual(found('CI runners on ci-desktop'), [['CI runners'], 'ci-desktop'], 'the computer named wins over the CI page');
  assert.deepEqual(found('pause ci'), [[], null], 'a word no part has is not a computer');
  assert.deepEqual(found('turn on fast mode'), [['Fast mode'], null]);
  assert.deepEqual(found('flux', 'capacitor'), [[], null]);
  assert.deepEqual(found('fast', 'mode', 'dark-mode'), [[], null], 'a stray word still finds nothing outside a computer');
  const where = (...a: string[]) => execFileSync(join(import.meta.dirname, '..', 'tools', 'citadel-where'), ['--scheme', '10', ...a], { encoding: 'utf8' });
  assert.equal(where('GPU jobs on cara-desktop'), '[GPU jobs](#/p/10/machines/cara-desktop?show=gpu-cara-desktop)  Settings → Machines → the computer\n');
  assert.equal(where('--machine', 'box', 'gpu'), '[GPU jobs](#/p/10/machines/box?show=gpu-box)  Settings → Machines → the computer\n');
  assert.match(where('GPU', 'jobs'), /Pass --machine NAME/);
});
