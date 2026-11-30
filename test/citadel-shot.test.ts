import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMarks } from '../public/ui/marks.js';
import { markdownLine, marksFor, offScreen, parseArgs, pngSize } from '../tools/citadel-shot.ts';

// tools/citadel-shot.ts (#2449): a marked screenshot of a Citadel page for a step a person is asked to do. These pin
// the arguments, the element-to-marks math (CSS px of the page to the picture's pixels) and the printed markdown,
// which the chat must read back (parseMarks) to draw the box, arrow and pins. The browser half is proved by a shot.

const VIEW = { w: 1440, h: 900, scale: 1 };

test('one target: a box padded around it and an arrow ending just outside it, pointing at it', () => {
  const marks = marksFor([{ x: 1000, y: 40, w: 120, h: 36 }], VIEW);
  assert.deepEqual(
    marks.map((m) => m.tool),
    ['box', 'arrow'],
  );
  const [box, arrow] = marks;
  assert.deepEqual(box.pts, [
    { x: 994, y: 34 },
    { x: 1126, y: 82 },
  ]);
  const [tail, head] = arrow.pts;
  const inBox = (p: { x: number; y: number }) => p.x >= 994 && p.x <= 1126 && p.y >= 34 && p.y <= 82;
  assert.ok(!inBox(head) && !inBox(tail), `the arrow stays off the box: ${JSON.stringify(arrow.pts)}`);
  const centre = { x: 1060, y: 58 };
  const d = (p: { x: number; y: number }) => Math.hypot(p.x - centre.x, p.y - centre.y);
  assert.ok(d(head) < d(tail), 'the head is the end nearer the target');
  assert.ok(d(tail) - d(head) >= 80, 'long enough to see');
  // From the side with room: the target is top right, so the arrow comes from below and to the left.
  assert.ok(tail.x < head.x && tail.y > head.y);
  for (const p of arrow.pts) assert.ok(p.x >= 0 && p.x <= 1440 && p.y >= 0 && p.y <= 900);
});

test('several targets: a box and a numbered pin for each, in the order given, and no arrow', () => {
  const marks = marksFor(
    [
      { x: 100, y: 100, w: 50, h: 20 },
      { x: 600, y: 500, w: 80, h: 30 },
      { x: 1300, y: 860, w: 100, h: 30 },
    ],
    VIEW,
  );
  assert.deepEqual(
    marks.map((m) => `${m.tool}${m.n ?? ''}`),
    ['box', 'pin1', 'box', 'pin2', 'box', 'pin3'],
  );
  // Each pin sits off its box's top left corner, inside the picture.
  const [box1, pin1] = marks;
  assert.ok(pin1.pts[0].x < box1.pts[0].x && pin1.pts[0].y < box1.pts[0].y);
  for (const m of marks) for (const p of m.pts) assert.ok(p.x >= 0 && p.x <= 1440 && p.y >= 0 && p.y <= 900);
});

test("a phone's picture is twice its CSS size, so the marks are too", () => {
  const css = marksFor([{ x: 300, y: 10, w: 60, h: 30 }], { w: 390, h: 844, scale: 1 });
  const phone = marksFor([{ x: 300, y: 10, w: 60, h: 30 }], { w: 390, h: 844, scale: 2 });
  assert.deepEqual(
    phone.map((m) => m.pts),
    css.map((m) => m.pts.map((p) => ({ x: p.x * 2, y: p.y * 2 }))),
  );
});

test('a target running off the picture is boxed only as far as its edge', () => {
  const [box] = marksFor([{ x: 1400, y: -10, w: 100, h: 40 }], VIEW);
  assert.deepEqual(box.pts, [
    { x: 1394, y: 0 },
    { x: 1440, y: 36 },
  ]);
});

test('the printed line: the picture, its marks in percent, and the page link the chat opens', () => {
  const marks = marksFor([{ x: 1000, y: 40, w: 120, h: 36 }], VIEW);
  const out = markdownLine({ file: '/shared/2449/shots/machines.png', alt: 'Machines: click Lend', w: 1440, h: 900, marks, route: '#/settings/machines' });
  const [img, link] = out.split('\n');
  assert.match(img, /^!\[Machines: click Lend\]\(\/shared\/2449\/shots\/machines\.png "marks 1440x900: box 69 3\.8 78\.2 9\.1; arrow [\d. ]+"\)$/);
  assert.equal(link, '[Open the page](#/settings/machines)');
  // The chat reads it back to the same marks (#960's parser), or it would show the picture plain.
  const title = /"(.*)"\)$/.exec(img)![1];
  const parsed = parseMarks(title);
  assert.ok(parsed, 'the chat parses the title');
  assert.deepEqual(
    parsed.marks.map((m) => m.tool),
    ['box', 'arrow'],
  );
  // Brackets and quotes in the alt text can't break the markdown.
  assert.match(markdownLine({ file: '/a.png', alt: 'Click "Lend" [now]', w: 10, h: 10, marks, route: '#/' }), /^!\[Click 'Lend' \(now\)\]\(/);
});

test('arguments: a route, its targets in order, the person, phone width; refusals say why', () => {
  const o = parseArgs(['#/settings/machines', 'text=Lend', '.machine-row button', '--as', 'josh', '--phone']);
  assert.deepEqual([o.route, o.targets, o.as, o.width], ['#/settings/machines', ['text=Lend', '.machine-row button'], 'josh', 390]);
  assert.equal(parseArgs(['#/p/2', 'Ship it']).width, 1440);
  assert.deepEqual(parseArgs(['#/p/2', 'x', '--step', 'click .menu', '--step', 'wait .menu-open']).steps, ['click .menu', 'wait .menu-open']);
  assert.throws(() => parseArgs(['#/p/2']), /what to click/);
  assert.throws(() => parseArgs(['p/2', 'x']), /route/);
  // An app's page needs its contraption's key, which a copy of the data can't open: refused, saying what to do instead.
  assert.throws(() => parseArgs(['/apps/mandate/', 'x']), /contraption/);
  assert.throws(() => parseArgs(['#/p/2', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k']), /at most 10/);
});

test("a PNG's own size, read from its header", () => {
  const head = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head);
  head.write('IHDR', 12);
  head.writeUInt32BE(780, 16);
  head.writeUInt32BE(1688, 20);
  assert.deepEqual(pngSize(head), { w: 780, h: 1688 });
  assert.throws(() => pngSize(Buffer.from('not a png')), /PNG/);
});

test('a target whose middle is off the picture is named, so no pin points at nothing; a clipped wide one is fine', () => {
  const rects = [
    { x: 10, y: 10, w: 50, h: 20 },
    { x: 10, y: 1200, w: 50, h: 20 },
    { x: 1430, y: 10, w: 50, h: 20 },
    { x: 1390, y: 870, w: 50, h: 30 },
    { x: -20, y: 300, w: 1500, h: 40 },
  ];
  assert.deepEqual(offScreen(rects, { w: 1440, h: 900 }), [1, 2]);
});
