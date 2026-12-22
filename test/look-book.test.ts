// The look book (#2843): rounds of art read from a scheme's own picks pages, by subject and newest first, and a note
// made a rule in the scheme's style guide with its picture. A UI choices page, or a scheme with no art picks, has none.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { guideLine, pageArt, readGuide, root, subjects, toneOf, withRule } from '../src/look-book.ts';
import { Store } from '../src/db.ts';
import { projectSharedDir } from '../src/workspace.ts';
import { bootServer } from './helpers.ts';

const dir = mkdtempSync(join(tmpdir(), 'look-book-'));
after(() => rmSync(dir, { recursive: true, force: true })); // timing-ok: own temp dir

const LOVE = "options:[{v:'pick',label:'Love it'},{v:'maybe',label:'Close'},{v:'skip',label:'No'}]";
const item = (id: string, title: string, inner = `<img src="${id}.png" alt="${title}">`) => `<div class="mk-option" data-pick="${id}" data-title="${title}">${inner}<h3>${title}</h3><p>What it shows.</p></div>`;
const page = (h1: string, sections: [string, string[]][], picks = `mock.picks({collection:'art',${LOVE}});`) => `<!doctype html><title>copied title</title><main><h1>${h1}</h1>${sections.map(([h2, items]) => `<section><h2>${h2}</h2>${items.join('')}</section>`).join('')}</main><script>${picks}</script>`;

test('a page is art when its set can keep a piece and send it back, and most items hold a picture', () => {
  const art = pageArt(page('Airships round two', [['Airships, round two', [item('a1', 'Airship 1'), item('a2', 'Airship 2')]]]));
  assert.deepEqual(
    art?.items.map((i) => [i.id, i.title, i.heading, i.img]),
    [
      ['a1', 'Airship 1', 'Airships, round two', 'a1.png'],
      ['a2', 'Airship 2', 'Airships, round two', 'a2.png'],
    ],
  );
  assert.equal(art?.title, 'Airships round two');
  assert.equal(art?.sets.get('art')?.get('maybe'), 'Close');
  const shots: [string, string[]][] = [['Takes', [item('a', 'A'), item('b', 'B')]]];
  assert.equal(pageArt(page('A UI pick', shots, "mock.picks({collection:'t',options:[{v:'pick',label:'This one'}]})")), null, 'one take of a screen is no art verdict');
  assert.equal(pageArt(page('Ideas', shots, "mock.picks({collection:'t',options:['go','later','skip']})")), null);
  assert.ok(pageArt(page('Says so', shots, "mock.picks({collection:'t',options:['go','later','skip'],art:true})")));
  assert.equal(pageArt(page('Says not', shots, `mock.picks({collection:'t',${LOVE},art:false})`)), null);
  const words: [string, string[]][] = [['Names', [item('a', 'A', ''), item('b', 'B', ''), item('c', 'C')]]];
  assert.equal(pageArt(page('Names', words)), null, 'mostly words');
});

test('a before-and-after piece shows its after, a clip included, and never another site', () => {
  const two = [item('x', 'X', '<img src="x.before.gif" alt="before"><video src="x.after.mp4"></video>'), item('y', 'Y', '<img src="https://elsewhere.example/y.png">'), item('z', 'Z')];
  assert.deepEqual(
    pageArt(page('Round', [['Town', two]]))?.items.map((i) => i.img),
    ['x.after.mp4', 'z.png'],
  );
});

test('subjects: the section, else the title without its take, and one name for The Wilds and Wilds', () => {
  const pages = [
    page('Lands', [
      ['The Wilds', [item('w1', 'Wilds take 1')]],
      ['Exorcia (take A)', [item('e', 'Exorcia (take A) new')]],
    ]),
    page('Akama&#x27;s broken Pillar: ten takes', [['Takes', [item('b1', 'Broken Pillar 1')]]]),
    page('Last six', [['Paintings', [item('w2', 'Wilds'), item('m', 'Mala new')]]]),
  ].map((h) => pageArt(h)!);
  assert.deepEqual(subjects(pages), [['The Wilds', 'Exorcia'], ["Akama's broken Pillar"], ['The Wilds', 'Mala']]);
  assert.deepEqual(['Airship 7', 'Sorrowlands take 2', 'Bairros new', 'Wilds C', 'Merchant hauler'].map(root), ['Airship', 'Sorrowlands', 'Bairros', 'Wilds', 'Merchant hauler']);
});

test('toneOf: what a pick says of a piece', () => {
  assert.deepEqual(['pick', 'ship it', 'keep', 'maybe', 'another round', 'rework', 'no', 'panels'].map(toneOf), ['loved', 'loved', 'loved', 'back', 'back', 'back', 'back', 'other']);
});

test('a Rework beside ways to make a piece is art; beside a Build it, it judges a plan', () => {
  const rows: [string, string[]][] = [['Town', [item('a', 'A'), item('b', 'B')]]];
  assert.ok(pageArt(page('Vignettes', rows, "mock.picks({ collection: 'art', options: ['animated', 'panels', 'still', 'rework'] })")));
  assert.equal(pageArt(page('Screens', rows, "mock.picks({ collection: 'art', options: [{ v: 'go', label: 'Build it' }, { v: 'rework', label: 'Change it' }] })")), null);
});

test("a piece's own h2 is its title, not the next subject", () => {
  const own = (id: string, name: string) => `<div data-pick="${id}"><div><h2>${name}</h2></div><img src="${id}.png"></div>`;
  const art = pageArt(page('Round', [['Airships', [own('a', 'Red one'), own('b', 'Blue one')]]]));
  assert.deepEqual(
    art?.items.map((i) => [i.title, i.heading, i.img]),
    [
      ['Red one', 'Airships', 'a.png'],
      ['Blue one', 'Airships', 'b.png'],
    ],
  );
});

test('a guide that links out of the shared folder is no guide', async () => {
  const shared = join(dir, 'linked');
  mkdirSync(shared);
  writeFileSync(join(dir, 'outside.md'), 'secret');
  symlinkSync(join(dir, 'outside.md'), join(shared, 'style-guide.md'));
  assert.equal(await readGuide(shared), null);
});

test("withRule puts a rule at the end of its subject's section and keeps what people wrote", () => {
  const guide = '# Style guide\n\nOurs.\n\n## Airships\n\n- **No stamps**\n\n## Pillars\n\n- **One look**\n';
  assert.equal(withRule(guide, 'Airship', '- **New**'), '# Style guide\n\nOurs.\n\n## Airships\n\n- **No stamps**\n\n- **New**\n\n## Pillars\n\n- **One look**\n');
  assert.match(withRule(guide, 'Lands', '- **New**'), /One look\*\*\n\n## Lands\n\n- \*\*New\*\*\n$/);
  assert.match(withRule(null, 'Lands', '- **New**'), /^# Style guide\n[\s\S]*## Lands/);
});

test('over HTTP: a scheme sees its rounds, a rule lands in the guide once, and a scheme with none has nothing', async () => {
  const s = await bootServer();
  const store = new Store(join(s.data, 'coordinator.db'));
  try {
    const mine = store.createProject('Painters', null);
    const none = store.createProject('No art', null);
    const shared = projectSharedDir(s.data, mine.id);
    mkdirSync(join(shared, 'mockups'), { recursive: true });
    const put = (name: string, html: string, picks: [string, object, number][], collection = 'art') => {
      const file = join(shared, 'mockups', name);
      writeFileSync(file, html);
      for (const [id, value] of picks) store.writeArtifactData(mine.id, file, [{ key: `db/${collection}/${id}`, value: JSON.stringify(value) }], 'josh');
      for (const [id, , at] of picks) store.db.prepare('UPDATE artifact_data SET at = ? WHERE file = ? AND key = ?').run(at, file, `db/${collection}/${id}`);
      return file;
    };
    writeFileSync(join(shared, 'mockups', 'a1.png'), 'picture one');
    const asks = page(
      'Round one',
      [
        ['Airships', [item('a1', 'Airship 1'), item('a2', 'Airship 2')]],
        ['Questions', [item('q', 'Ship the lantern?')]],
      ],
      `mock.picks({collection:'art',${LOVE}}); mock.picks({collection:'ask',options:['yes','no']});`,
    );
    put('one.html', asks, [['q', { v: 'yes', by: 'Josh' }, 1_795_900_000_000]], 'ask');
    const one = put('one.html', asks, [['a1', { v: 'maybe', by: 'Josh', note: 'They look\nstamped' }, 1_796_000_000_000]]);
    put('two.html', page('Round two', [['Airships', [item('b1', 'Airship 1')]]]), [['b1', { v: 'pick', by: 'Josh' }, 1_796_100_000_000]]);
    put('ui.html', page('A screen', [['Takes', [item('a', 'A')]]], "mock.picks({collection:'art',options:['pick']})"), [['a', { v: 'pick', by: 'Josh' }, 1_796_200_000_000]]);

    const book = (await s.call(`/api/projects/${mine.id}/look-book`)).data;
    assert.deepEqual(
      book.rounds.map((r: { title: string }) => r.title),
      ['Round two', 'Round one'],
    );
    assert.equal(book.rounds[1].pieces.length, 2, 'an answered question is no piece');
    const [p, unpicked] = book.rounds[1].pieces;
    assert.deepEqual([p.tone, p.label, p.note, p.by, p.subject, p.ruled], ['back', 'Close', 'They look\nstamped', 'Josh', 'Airships', false]);
    assert.deepEqual([unpicked.tone, unpicked.src], [null, null], 'a piece nobody marked shows, its missing picture said');
    const pic = await fetch(`${s.base}/${p.src}`, { headers: { cookie: s.cookie } });
    assert.equal(await pic.text(), 'picture one');
    assert.equal(book.guide.text, null);

    assert.equal((await s.call(`/api/projects/${mine.id}/look-book/has`)).data.has, true);
    assert.equal((await s.call(`/api/projects/${mine.id}/look-book/has?path=mockups/one.html`)).data.has, true);
    assert.equal((await s.call(`/api/projects/${mine.id}/look-book/has?path=mockups/ui.html`)).data.has, false);
    assert.equal((await s.call(`/api/projects/${none.id}/look-book/has`)).data.has, false);
    assert.deepEqual((await s.call(`/api/projects/${none.id}/look-book`)).data.rounds, []);

    assert.deepEqual(await guideLine(shared), []);
    const rule = { page: one, id: 'a1', text: 'No two ships\nthe same' };
    const added = await s.call(`/api/projects/${mine.id}/look-book/rule`, rule);
    assert.equal(added.status, 200);
    const text = readFileSync(join(shared, 'style-guide.md'), 'utf8');
    assert.equal(added.data.guide.text, text);
    assert.match(text, /## Airships\n\n- \*\*No two ships the same\*\*\n {2}Josh, 2026-11-\d\d, on Airship 1 \(Round one\): “They look stamped”/);
    const copy = /!\[Airship 1\]\((style-guide\/[^)]+)\)/.exec(text)![1];
    assert.equal(readFileSync(join(shared, copy), 'utf8'), 'picture one');
    assert.equal((await s.call(`/api/projects/${mine.id}/look-book/rule`, rule)).status, 409, 'once per piece');
    assert.equal((await s.call(`/api/projects/${mine.id}/look-book`)).data.rounds[1].pieces[0].ruled, true);
    assert.equal((await s.call(`/api/projects/${mine.id}/look-book/rule`, { ...rule, id: 'a2' })).status, 404, 'a picture that is gone makes no rule');
    assert.match((await guideLine(shared))[0], /style-guide\.md/);

    const { version } = added.data.guide;
    assert.equal((await s.call(`/api/projects/${mine.id}/look-book/guide`, { text: '# Ours\n', version })).status, 200);
    assert.equal((await s.call(`/api/projects/${mine.id}/look-book/guide`, { text: '# Theirs\n', version })).status, 409, 'an edit from an old copy is refused');
    assert.equal(readFileSync(join(shared, 'style-guide.md'), 'utf8'), '# Ours\n');
    assert.ok(!existsSync(join(projectSharedDir(s.data, none.id), 'style-guide.md')));
  } finally {
    store.db.close();
    await s.stop();
  }
});
