# The mock kit

`starter/mockkit.js` and `starter/mockkit.css` (version in each file's first line), no dependencies.
The page links them in its head, then its theme:

```html
<link rel="stylesheet" href="mockkit.css">
<link rel="stylesheet" href="theme.css">   <!-- only if the scheme has one -->
<script src="mockkit.js"></script>
<body class="mk"><main class="mk-page">…</main></body>   <!-- .mk-page.wide for boards -->
```

## Where picks go

In Citadel's viewer, or a tab its Open button opened, the kit saves through the artifact bridge:
`window.claude.use('db')`, key `db/<collection>/<id>`, value `{ v, note, by, at }` (`v` the choice,
`by` the person). Everyone's picks show live. Opened with no way back to Citadel (from disk, a pasted
link), the page still runs, picks stay in the tab, and the dock's Send becomes Copy, the only
clipboard path. `mock.ready` resolves `{ saving, person }`. Picks and notes save as they change and
survive a Citadel restart: a write made while Citadel is down is sent again until it lands, and the
dock says "not saved yet" meanwhile; one Citadel refuses shows "not saved" and why (`citadel.saveState()`, `citadel.watchSaves(fn)` for a hand-rolled page).

## `mock.boards(target, opts)`

One board per take, each with its own copy of the state.

```js
const ctl = mock.boards('#takes', {
  size: { w: 420, h: 330 },            // optional: the screen at its real size, scaled down to fit a phone
  state: { open: [], filter: 'all' },  // each board starts with its own copy (plus board.state)
  boards: [
    { id: 'now', label: 'Now', title: 'Today', note: 'What ships now.', pick: false },
    { id: 'A', title: 'One list by element', note: 'What it does; what it costs.', rec: true },
    { id: 'B', title: 'Lairs on the right', note: '…', why_not: 'Lairs fall below the fold on a phone.', state: { filter: 'lairs' } },
  ],
  render: (board, s) => `
    <button data-on="click:fold" data-arg="ember">${s.open.includes('ember') ? '−' : '+'}</button>
    <input data-on="input:find" value="${mock.esc(s.q ?? '')}">`,
  on: {
    fold: (s, { arg }) => ({ open: s.open.includes(arg) ? s.open.filter((x) => x !== arg) : [...s.open, arg] }),
    find: (s, { value }) => ({ q: value }),
  },
  pick: { collection: 'picks', one: true },  // the default; false for no pick bars
});
ctl.set('*', { filter: 'all' });             // a shared control above the boards: patch every board
```

- Once one board has `rec: true`, every other pickable board needs `why_not`: the real reason you don't recommend it, drawn above its pick bar. On an `mk-option` it is `data-why-not="…"`. A choices card for a page with none is refused.
- `render` returns HTML for one board; escape any text you did not write with `mock.esc`.
- `data-on="click:name input:other"` names handlers; events: click, input, change, keydown,
  pointerover, pointerout, focusin, focusout. `data-arg` passes a value.
- A handler gets `(state, { arg, value, checked, el, ev, board })` and returns a patch (or changes
  state in place). A board whose state changed re-renders, keeping focus and the caret; give an
  input `data-key` if two share a handler and arg.
- Hover looks are CSS (`:hover`); handlers are for state that changes the screen.
- `ctl.set(...)` from a timer (a ticking clock, a live bar) is fine: a redraw keeps focus without scrolling to it, so the reader's place on the page holds.
- The board ids are the pick ids: keep them stable once people have picked.

## `mock.picks(opts)`

Pick bars on every `[data-pick="<id>"]` element under `root` (default: the page).

```js
mock.picks({ collection: 'marks', options: ['keep', 'rework', 'cut'] });
mock.picks({ collection: 'questions', options: ['yes', 'no'], root: document.getElementById('open-questions').parentElement });
```

- `options`: strings, or `{ v, label, done }` (`done` is how a made choice reads, "Picked").
- `one: true` makes the choice exclusive across the items (choose one take).
- The item's name in Send comes from `data-title`, else its first heading, else its id.
- Each person's pick is saved under their own `by`, so to pick between takes per person, build one
  row (one `data-pick` item) per person in the same collection.
- One collection per question set; two sets on a page need two collections or separate roots.
- The item gets `data-mk-v` when chosen, and `.picked` unless the choice is `cut` or `no`, for styling.
- The buttons are one segmented control, and each choice wears its tone: `go`, `yes`, `keep` and
  `pick` are good with a drawn tick, `later`, `maybe` and `rework` warn with a ring, `skip`, `no`
  and `cut` bad with a cross. Use those values where they fit; any other value gets the accent, on
  its button and its picked box, and no mark.
- Put everything a take shows (heading, blurb, screenshots, captions) inside its `data-pick` element, never loose between elements. The kit boxes that element as one unit with its pick bar at the bottom and turns the whole box the picked choice's tone (green for go, amber for later, red for skip); anything outside it reads as belonging to no take.

## Rounds of art

A page of pieces that each hold their own picture, with a keep and a send-back pick (`keep`, `rework`,
`cut`, or Love it / Close / No), joins the scheme's look book (Files, "Look book") once someone picks:
every round by subject, with its picks and notes. For that:

- Write the pieces as plain HTML in the page, not drawn by script, each picture a file beside the page.
- Subject is the section's `<h2>` ("Airships"); set `data-subject="Airships"` on the section or the item
  where the heading says something else, and keep a subject's name the same from round to round.
- `art: true` or `art: false` on the `mock.picks` set overrides the guess.

A person turns a note into a rule there, kept with its picture in `style-guide.md` in the shared folder.
Write rules a person states in chat into that file yourself, quoting them with the date.

## The dock

Comes with the first picks set: counts picks and notes, and **Send picks** posts one
line per pick straight into your chat as the person who pressed it, which wakes you (`citadel.send`,
only from a click). A shared-folder page's Send goes to the minion that last linked it, else the
Taskmaster. Send also settles that minion's choices card for the page (`ask_question` with `doc`:
the card that opens it). The dock shows Sent at once; a failure takes it back with a toast and Retry, which sends the picks as they are by then. A Send takes at most 10,000 characters. It sticks to the bottom once anything is picked. In Citadel's viewer a successful Send closes the viewer on the chat (`citadel.send(text, { keepOpen: true })` keeps it open).

On every kit page, a click on any `<img>` (also one linked to its own file; not one in a button, or a
link to another page) opens it in a modal over the page (dimmed behind, X, click outside or Esc to close).
In Citadel's viewer, on a page with a dock, the modal also has a "Draw on it" button (#946): a pen, arrow and box in red or yellow, and Done puts the marked copy in its place. Send then carries the marked copies as pictures in
your chat (at most 6), with a "Marked pictures (attached)" line naming each by its `alt`, else its file
name. So give screenshots a short `alt`, and keep them in the page's own files (another site's picture
can't be drawn on).

**The dock is the only answer button.** Never hand-roll one: no `navigator.clipboard`, no
`execCommand('copy')`, no `citadel.send` of your own. Citadel's link check sends your reply back when
a page you link has any of them. A question the pick bars can't ask is still a `mock.picks` set
(options as strings, a note on each).

## `mock.toc()`

Fills `<nav class="mk-toc">` with a link per `h2` in `.mk-page`, giving each an id.

## Section hues

Once the page loads, the kit gives every `<section>` with its own `h2` the class `mk-sec`, a hue
(`--mk-hue`: `--mk-cat-1` to `-6` in turn) and a drawn shape beside the heading. The section's
takes, option cards, table heads and contents link wear that hue. Set `style="--mk-hue: …"` on a
section to choose its hue yourself; a page with no `<section>`s gets none.

## CSS parts

| Class | What |
|---|---|
| `mk-head`, `mk-kicker`, `mk-meta`, `mk-lede` | The header, on the `--mk-band` colour with a ribbon of the six hues |
| `mk-status` + `data-status` | draft, review, decided, living, superseded |
| `mk-chip`, `mk-tag` (`.rec`) | Plain chip; small uppercase tag |
| `mk-banner` (`.info`) | A line across the top: superseded, or a warning |
| `mk-toc` | Contents |
| `mk-callout` + `.rec` `.decision` `.question` `.risk`, `data-label` | Callouts, tinted in their tone with a drawn icon |
| `mk-stats` > `mk-stat` > `b` (the number) + `span` (what it is); `data-tone="good"` | The numbers strip, a tile per figure in turn's hue |
| `mk-options` > `mk-option` (`.rec`) | Option cards side by side |
| `mk-figure` > `mk-frame` or `img`, `figcaption` | A picture or a live mini screen |
| `mk-table-wrap` > `mk-table`; `mk-yes` `mk-no` `mk-meh`; `.num` | Tables that scroll on a phone |
| `mk-log` > `li` with `time`, `q` | Decisions log |
| `mk-item` (on a `data-pick` element) | A pickable option or question: places its pick bar |
| `mk-swatches` > `mk-swatch` > `mk-chipcolor`; `mk-specimen` > `mk-show` + `mk-about`; `mk-lives` | Design-system home |
| `mk-btn` (`.primary`), `mk-muted`, `pixel` | Buttons, quiet text, pixel art |
