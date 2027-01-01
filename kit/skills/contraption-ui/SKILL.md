---
name: contraption-ui
description: >
  Citadel UI: the components, tokens and design rules Citadel serves to every contraption (an app
  under /apps/<name>/). Use for any front-end work in one: a new page, a chat or an agent's
  markdown, a form, a tooltip, a busy or saved status, colours and spacing, the rail or phone layout.
  Also the contraption API reference for its server: identity header, turns, asks, relay, deploy.
---

# Citadel UI in a contraption

Cara, 2026-11-02: "I shouldnt need to tell mandate to implement numbered lists in its chat boxes, or
ToC to render markdown in its chats, those should be reusable components that live in Citadel." So
Citadel serves one library, live, and every app uses it.

**Use the library before writing your own.** Markdown, a chat log, a composer, buttons, notices and
colours come from Citadel. When it lacks something you need, build the smallest local stand-in and
ask your Taskmaster to ask Citadel's Taskmaster for it (`message_coordinator`), naming what you
needed and why; don't grow a second library in your app.

## What there is

**Don't hand-build what's in this table:** a toast, tooltip, dialog, drawer, disclosure, optimistic
click or changing number each has a part below (or in the "Not a file" rows). Import it; a
hand-built one is checked after the fact ([references/component-checks.md](references/component-checks.md)).

Every file is under `/apps/_citadel/`, on your app's own host as on Citadel's. No login,
`Cache-Control: no-cache` with an ETag: a page load costs a 304 until Citadel deploys, and a fix
reaches you on Citadel's next deploy. A bundler marks `/apps/_citadel/*` external.

A dev copy's server passes `/apps/_citadel/…` on to `${COORDINATOR_API:-http://127.0.0.1:8573}/apps/_citadel/…`.
Every turn has `COORDINATOR_API`, on perigee and on a connected machine, where nothing listens on 8573 and the
port differs. Citadel UI's files (this table's, and the ones `rail.js` loads) need no token there; Citadel's API still does.

| File | What | How, and the details |
|---|---|---|
| `theme.css` | Every token below as `--citadel-*`, light and dark | `<link rel="stylesheet">`, first; [Tokens](#tokens-themecss) below |
| `ui/base.css` | Buttons, inputs, chips, notices, switches, spinner, busy regions, skeletons, focus ring, the top bar (`cui-topbar`, the app's header: the title bar in Citadel's installed app), as `cui-*` classes | `<link rel="stylesheet">` after theme.css; [references/base-parts.md](references/base-parts.md) |
| `ui/markdown.js` (+ `.d.ts`) | An agent's markdown as safe HTML, streaming-aware, Copy on code blocks; `linkify` for plain text with URLs and DOIs | ES module import; [references/markdown.md](references/markdown.md) |
| `rail.js`, `drawers.js` (+ `.d.ts`) | The app rail; phone drawers (`NARROW`, the 800 px breakpoint) | [rail-and-drawers.md](rail-and-drawers.md) |
| `ui/composer.js` (+ `.d.ts`) | The message box under a chat | ES module import, needs base.css; [references/composer.md](references/composer.md) |
| `ui/chat.js` (+ `.d.ts`) | The chat log: your messages, replies, tool runs, Grunt rows, reply chips, the working line, messages sent mid-turn | ES module import, needs base.css; [references/chat.md](references/chat.md) |
| `ui/tip.js` (+ `.d.ts`) | Tooltips: `data-tip` on anything, opened on hover, focus, a tap or a long press | ES module import, needs base.css; [references/tooltip.md](references/tooltip.md) |
| `ui/menu.js` (+ `.d.ts`) | The right-click menu: a header naming what was clicked, then its actions; `mountMenus({ menuFor })` wires right-click and Shift+F10, text boxes and Shift+right-click keep the browser's own. rail.js already mounts it on every app: add your items with `citadel.menu.add(selector, items)` | ES module import, needs base.css; [references/menu.md](references/menu.md) |
| `ui/dialog.js` (+ `.d.ts`) | The dialog: every modal. Its head and ✕ stay at the top while the body scrolls; a backdrop click and Escape close it | `cui-dialog` in base.css, `mountDialogs()` once; [references/base-parts.md](references/base-parts.md#dialog) |
| `ui/status.js` (+ `.d.ts`) | A status line that's always there, a button label that keeps its width, a toast (with a Retry, or an Undo that Ctrl-Z presses too), and the headless check that nothing moved | ES module import, needs base.css; [references/status.md](references/status.md) |
| `ui/state.js` (+ `.d.ts`) | The four states a page draws: `loadingLine`, `failedLine` (with Retry), `emptyState`, and `tabs` (a tablist with arrow keys) | ES module import, needs base.css |
| `ui/media.js` (+ `.d.ts`) | Pictures and clips: `lightbox()` (one at a time, ‹ › and ←/→, a filmstrip; a dialog or inside your own box), `scrubber()` (a clip's frame strip, seek bar and Start/End pins) and `panner()` (a panorama that pans, with a mini-map). The lightbox shows every picture whole unless you opt in to panning: `lightbox(items, { pan: true })`, or `pan`/`onPan` on an item; only real panoramas should. They store nothing: pins and pan directions come in as options and go out through callbacks, and `update()` rolls a failed save back. `scrubber` options: `order: 'refuse'` + `onRefuse` (a crossing pin is turned down, not dropping the other), `stopAtEnd: false`, `pinKeys` (move or drop S/E, the tooltip follows), `onUser(play\|pause\|seek)` (a person's, not the app's own calls). `panner` options: `once` + `onLeg`/`onProgress`, `onPause(paused)` (a person's), `onFit(fits)` and `.fits`, and `.overlay` (`.cui-pan-over`, over the picture above the bar, presses pass through). Use these, never a second viewer | ES module import, needs base.css; types and options in `media.d.ts`; live demo in the design-system home |
| `ui/optimistic.js` (+ `.d.ts`) | `optimistic()`: a click shows its result at once and sends behind it; a failure rolls back that item with a Retry toast (rule 23) | ES module import, needs base.css; [references/status.md](references/status.md#optimistic-actions-uioptimisticjs) |
| `ui/upload.js` (+ `.d.ts`) | `mountUpload()`: big files and folders into your `DATA_DIR`, any size, in resumable chunks, with progress, pause and resume; `startUpload()` for one file | ES module import, needs base.css; [references/upload.md](references/upload.md) |
| `ui/request.js` (+ `.d.ts`) | The request frame: `requestFrame()` is the one frame every page a minion's request links to wears (who asks and why, your line and steps, your middle in its `slot`, Can't do it and Send, then the sent, answered-in-Citadel and cancelled states); `requestList()` your requests list and its empty state. Use it, never a request page of your own | ES module import, needs base.css; [references/request.md](references/request.md) |
| `ui/marks.js` (+ `.d.ts`) | Marks on a picture: boxes, arrows, pens, pins and labels (`drawMark`, `markSvg`, `parseMarks`); `renderMarkdown` draws them by itself | ES module import, only to draw or read marks yourself |
| `ui/visible.js` (+ `.d.ts`) | `pollWhileVisible(fn, ms)`: `setInterval` that rests while the tab is hidden and refreshes once at once when it is shown (rule 26) | ES module import |
| `ui/update.js` (+ `.d.ts`) | `mountUpdate()`: a Capacitor app's "Update the app" banner when Citadel has published a newer APK | ES module import, needs base.css; the `citadel:android-app` skill, Delivery |
| Not a file: a section that opens and shuts, a number that changes | `<details>`/`<summary>`; `font-variant-numeric: tabular-nums` and a `min-width` in `ch` | [references/component-checks.md](references/component-checks.md#disclosure-a-section-that-opens-and-shuts); [references/status.md](references/status.md) |
| Your `manifest.webmanifest` | Installing your app on its own, beside Citadel's | [references/installing.md](references/installing.md) |

[starter/](starter/index.html) (`index.html`, `app.css`, `app.js`) wires theme.css, base.css, the
rail, drawers, a status line, a chat and a composer; start a new contraption's page from it. Its
`requests.html` and `requests.js` are a request page and requests list on the request frame.

**A new contraption ships an icon and a web manifest from its first deploy** (Cara, 2026-11-09:
"both of these should be the default behavior for new contraptions"). Copy the whole starter folder,
so you have `manifest.webmanifest` and the icons, then:

1. Replace `my-app` and `My app` in `manifest.webmanifest` (`id`, `start_url` and `scope` stay
   `/apps/<name>/`, `display` stays `standalone`).
2. Redraw `icon.svg` and render the three PNGs from it ([references/installing.md](references/installing.md)).
   Set the accent in `app.css` to match it ([First look](#first-look), 1).
3. Serve the folder under your base path, so `/apps/<name>/manifest.webmanifest` and the icons load.
4. Register `icon` as `/icon.svg`. Left empty, a deploy fills it from the manifest.
5. Deploy and clear any **To do** lines it hands back.

The API is stable: names and options are only ever added, and Citadel's tests hold them. A real
break would ship as a new file (`ui/chat2.js`) beside the old one. Types: point TypeScript at the
served `.d.ts` (copy it into your repo's types folder, or `declare module` it) rather than writing
your own.

### Ports for dev servers and browsers

Many minions run at once: for every dev copy, scratch server and browser `--remote-debugging-port`, let the system pick the port (listen on port 0 and read it back), or check `ss -ltn` when you must choose the number; never 8573, and not 8000-8999 unless a person needs Tailscale. A command you hand to a person picks its port the same way. Connect only to the port your process reported, and stop it when done.

## Tokens (`theme.css`)

Follow the device's light or dark mode, as Citadel does. Names are stable; values change when
Citadel's do, so use the variables and never copy a hex value.

- **Colours:** `bg`, `surface`, `text`, `muted`, `border` (dividers and card outlines, subtle), `control-border` (a home-made input, select or bordered button: 3:1 on every surface, WCAG 1.4.11), `accent`, `on-accent` (text and icons on
  the accent: white in light, near-black in dark), `focus`, `danger`, `ok`, `warn`, `warn-tint`,
  `info`, `neutral`, `violet`, `code-bg`; the colour roles `accent-2` and `cat-1` to `cat-6` (First look, 1
  and 5), each 4.5:1 or better on `bg` and `surface`, so they can be text.
- **Type:** `font`, `mono`; `size-body` 15, `size-small` 13 (tool rows, small buttons), `size-meta`
  12 (chips, timestamps, hints), `size-h1`/`h2`/`h3` 22/18/16.
- **Space:** `space-1` to `space-6`: 4, 8, 12, 16, 24, 32.
- **Radii:** `radius-sm` 6 (buttons, inputs, inline code), `radius` 8 (cards, rows, code blocks),
  `radius-lg` 10 (chat messages, dialogs), `radius-pill` (chips).
- **Controls:** `control-h`, 32 px, and 40 px at 800 px wide and under.
- **Focus:** `focus-ring` (`2px solid` the accent) with `focus-offset` 2px.
- **Motion:** `motion` 150 ms for state changes, `motion-slow` 250 ms for drawers and sheets; both
  0s under reduced motion.
- **Notice:** `notice-bg` and `notice-bar`, the warning notice's fill and bar.

An app may set its own **radii** (`--citadel-radius-sm`, `-radius`, `-radius-lg`: a tighter or rounder
set, still in that order) and its own **heading face** (the face on `size-h1` to `h3`), on `:root`
like its accent and named with its reason in the first reply ([First look](#first-look), 10). Body
type, the size scale and the spacing stay Citadel's.

All are `--citadel-<name>` (`var(--citadel-space-3)`). One computes from another at `:root`, so to
tint a part, set the base colour (`--citadel-accent`) on its container rather than a derived one.

A chart, dashboard or stat tile follows the built-in `dataviz` skill's method (form, marks,
interaction) but takes its colours from these tokens, never dataviz's placeholder palette.

## First look

Cara, 2026-11-09: "a big wall of white/black text is never going to be what we want out of our
UIs"; 2026-11-14, picking the "Moderate" take of #683 for every minion's UI: "a lot of the UI that is
made by our minions by default is pretty bland and colorless". A new page or view meets all twelve
before its first screenshot; a view that is only a chat needs 1, 8 and 9, as the chat's parts carry
their own look. A scheme with its own style guide (a design-system home, a theme) follows that
instead. The code for each, and the picked take:
[references/first-look.md](references/first-look.md).

1. **Two accents of its own.** `--citadel-accent` on `:root` in your CSS: your own light and dark
   pair, its hue taken from the app's subject or icon (a bakery's raspberry pink, a game studio's
   ink indigo) and named with its reason in your first reply, in a hue no tone uses. Never a
   status tone (`ok`, `warn`, `danger`, `info`), a grey, or Citadel's orange: the app should look
   like itself. Primary buttons, the current tab, links and
   what's selected wear it. `--citadel-accent-2` is the second colour, for highlights: ratings, a
   "new" mark, one stat tile, a secondary button's text and border, the empty state's mark. Keep
   theme.css's fuchsia, or set your own pair at least 60° round the colour wheel from your accent
   (always when your accent is pink, purple or red).
2. **Tinted page, cards with coloured heads.** The page is `bg` mixed with 5% of the accent; each
   list, form or panel sits on a `surface` card with the border and `radius`, and the top bar
   (`cui-topbar`) is `surface`. A card's head row is its hue mixed 7% into `surface`, and leads with
   a 24 px icon tile in that hue (accent, accent-2 or the card's category). No text sits loose on the page.
3. **Three levels of type, and stats as tiles:** the view's title at 26 px, weight 750; a heading
   per card; body; muted `size-meta` for times, counts and ids. A key number is a stat tile: the
   number at 22 px weight 750 in its hue, a label under it, on that hue mixed 11% into `surface`,
   each tile of a row in a different hue.
4. **Every state is a toned chip** (`cui-chip data-tone`, with its word, rule 17), the same tone for
   the same meaning on every view.
5. **Every kind of thing has a hue.** Categories, types, areas and people map to `cat-1` to
   `cat-6` in a fixed order, the same on every view, drawn as square tags (4 px radius), covers,
   avatars and section icons: never a round chip, so a kind never reads as a status. A seventh kind
   reuses the hues in order; the word always shows.
6. **Rows have something to scan by:** a leading cover or glyph in the row's category hue, or a tone
   bar, and long lists grouped under headings with counts.
7. **Empty means a card, not a sentence:** a 40 px round mark in accent-2's tint, a heading, why,
   and the next step as a button (rule 19). The same for a view not built yet.
8. **Dark is its own look:** tokens and `color-mix()` only, so no fixed tints, `rgba` black, `opacity`
   greys or pure white or black. Screenshot it separately.
9. **Contrast holds:** body `text`, secondary `muted` and never fainter, `on-accent` on the accent;
   your own accent passes 4.5:1 with `on-accent` and 3:1 with `surface`, and your own accent-2 4.5:1
   with `surface`.
10. **One standout per view.** Pick one thing to be memorable (a stat tile, the empty-state mark, a
    gradient, one animated or glowing moment) and keep everything around it quiet. Rules 1 to 9, 11 and 12
    are the floor, not decoration to stack. Optional, and always one: your own radius set or heading face,
    named with its reason in your first reply, like the accent.
11. **Summary first.** A view with more than a screen of detail opens on what each part is for: a
    card or row whose head answers its question with a toned chip and the one or two numbers that
    matter, its list, table or settings closed inside it (`<details>`). With every part closed, the
    view still tells its state. Josh, 2026-11-19 (#1068): "make them collapse into summary views".
12. **Long lists start short.** More than about six items shows the first five, worst or newest
    first, with a "Show all N" button under them that keeps focus and survives the view's redraws.
    Each group of rule 6 starts short the same way.

The check: squint at the phone and desktop shots in both modes. Name the view's one standout; if you name two, take one off. Before you can read a word you
should see the accent, the cards and where each status sits, and count at least three hues besides
the status tones (the accent, accent-2, a category hue) on any view with a list or two cards. Fewer
is the bland default this section exists to stop: add the tints, icon tiles, tags and stat tiles
above until it passes. The critic's `ui-screenshots` rubric fails the squint and the hue count (`citadel:critique`).

## The rules

1. **Equal room above and below:** text or an icon in a box, bar, button, row or chip has equal,
   non-zero top and bottom padding. Size controls with `--citadel-control-h` and centre the content.
2. **Text on the accent uses `--citadel-on-accent`.**
3. **Inputs are 16 px at 800 px and under**, so iOS Safari doesn't zoom on focus.
4. **Focus is visible on keyboard focus only:** `:focus-visible` with the focus ring.
5. **Motion respects reduced motion:** durations from `--citadel-motion`, spinners stop. Animate colours,
   `opacity` and `transform`, never layout (`width`, `height`, `top`, `left`, margins), and loop
   nothing but a spinner or skeleton. Set the end state yourself, never in `transitionend` or
   `animationend`: at 0s a transition fires no event.
6. **Every link is clickable.** Cara, 2026-11-09: "no reason to have a link you cant click". A URL,
   DOI or reference to another page or item is an `<a href>`, in sight, never plain text or only a
   `title`/`data-tip`. Text from data (a record, a note, an agent's words) goes through `linkify(text)`
   from `ui/markdown.js` (`linkifyHtml` for HTML you built); its markdown renderer links them already.
   External links open a new tab (`_blank`, `rel="noopener noreferrer"`). A custom URL scheme
   (`myapp://…`) needs `target="_top"`: inside the frame Citadel's CSP (`default-src 'self'`, so
   `frame-src 'self'`) blocks it, and the top window hands it to the OS. Never `_top` for a plain
   web link.
   What counts as internal is decided by address only (Cara, 2026-11-18):
   your own origin stays in your page (no `target`, no `preventDefault`); another app's address, by its
   host or `/apps/<name>/…`, opens in Citadel's app view; any other host on the apps domain (`citadel.zip` and
   `*.citadel.zip`) or on Citadel's own host opens in Citadel's window when it was meant for a new tab (`target="_blank"`); every other domain is outside and goes to
   the browser. There is no per-link override.
7. **No inline styles in what a component writes** (`style=""`, `<style>`): Citadel's CSP and maybe
   yours refuse them. Use classes, or a constructed stylesheet adopted once.
8. **Use the variables, never copied hex.** Your own accent pairs (First look, 1) are the only hex an
   app owns.
9. **Phone breakpoint is 800 px** (`NARROW` from `drawers.js` in script).
10. **No full-screen loading covers.** Cara, 2026-11-03: "keep the screen visible and just have a spinner
    or grey out the changed thing". Mark the region that's changing busy (`cui-busy` with `aria-busy`),
    or show skeletons on a first load; the rest of the page stays visible and usable.
11. **A chat's box has the caret on desktop.** Cara, 2026-11-04: "If I have a screen with a chat open in
    citadel, it should default focus so I dont have to click on the chat box to type into it". The
    composer does it (`autofocus`, on by default): don't turn it off for a page's main chat, and don't
    focus anything yourself on a redraw. Never on a phone, never out of another field.
12. **Tooltips give extra detail on hover.** Cara, 2026-11-04: "add useful additional details ... when
    things are moused over throughout the app, tooltips are great!" A number, a stat, a short label or an
    icon button gets the line or breakdown behind it through `data-tip` and `ui/tip.js`, not `title=""`
    (no touch, no keyboard, no styling) and not a tooltip of your own. Nothing a person needs to act
    on lives only in a tip or behind `:hover`: a phone shows a tip only on a tap or long press, and
    has no hover.
13. **A status change moves nothing.** Cara, 2026-11-04: "set up rules that make sure status changes like
    that dont move any UI elements". Busy, saved, an error, a counter, a label swap: nothing else on the
    screen shifts. Reserve the room (`statusSlot` and `steadyLabel` from `ui/status.js`, a `min-width` for a
    number) or overlay it; never insert a line into the flow or let a label widen its button. Prove it with
    the headless check in [references/status.md](references/status.md).
14. **Keyboard and screen reader reach everything.** Anything that acts is a native control
    (`<button>`, `<a href>`, an input, `<summary>`), never a clickable `div`, so Tab and Enter reach
    it; a chip that toggles is a `button` with `aria-pressed`. An
    icon-only button has an `aria-label` (`data-tip` adds detail, not a name); an `<img>` has `alt`
    (`""` for decoration). A drag has a button or menu way too ("Move up", "Move to…"). A sticky bar
    of your own gets a matching `scroll-padding` on its scroller, so it never hides what has focus.
15. **Tap targets are big enough:** 24 px each way at the least on desktop, `--citadel-control-h`
    tall at 800 px and under, `--citadel-space-2` between neighbours. A small icon gets padding as
    its hit area.
16. **Every field has a label.** A visible `<label>` (or `aria-label`); a placeholder is a hint,
    except in the composer, where it names the box unless you pass `label`.
    The right `type`, `inputmode` and `autocomplete` bring a phone's right keyboard and autofill.
    Check a field when it loses focus and put its error under it (`aria-describedby`), keeping what
    was typed. Submit is disabled while its request is on its way.
17. **A colour never carries meaning alone.** A tone on a chip, status or notice also says it in a
    word or an icon: "failed", not just a red dot.
18. **Text is never clipped and never widens the page.** A box of text grows with it (no fixed
    `height` or `overflow: hidden`); names, errors and actions wrap. The one cut is a single line
    with its whole self in `data-tip-overflow`, as the status line does. Long URLs and ids break (`overflow-wrap:
    anywhere`, `min-width: 0` on a flex or grid child), a wide table scrolls in its own box, and an
    image has `max-width: 100%` and a `width`/`height` or `aspect-ratio`. Prose runs about 75ch
    wide at most. A full-height layout uses `dvh`: `vh` puts its bottom under a phone's address bar.
19. **Empty and failed say what next.** An empty list or search says why and offers the next step
    ("No todos yet. Add one below."); an error says what failed and the way out (Retry, what was
    kept), as the `cui-notice` example in [references/base-parts.md](references/base-parts.md) does.
20. **Undo over "are you sure?", and Ctrl-Z with it.** A delete or bulk change acts at once and offers
    Undo with `toast(text, { undo: { run } })`, never a hand-made `action: { label: 'Undo' }`: `undo`
    makes Ctrl-Z (Cmd-Z) press it too, outside text fields, each Undo once. Ask first only when nothing
    could bring it back.
21. **A view worth coming back to has its own URL.** A tab, item or filter someone would share,
    reload or go Back to updates the URL (`history.pushState`; `replaceState` for small steps), and
    that URL opens the same view.
22. **Every modal is the kit dialog.** Cara, 2026-11-08: "the X to close should stay at the top and
    clicking off the modal should close it". A `<dialog class="cui-dialog">` with a `cui-dialog-head`,
    opened with `showModal()`, and `mountDialogs()` from `ui/dialog.js` called once: the ✕ stays in
    view however long the body, a click on the backdrop closes it, Escape too. It opens below an installed
    app's title bar strip: no `top` of your own, and a full-height one is `100dvh - var(--cui-dialog-top)`.
23. **Clicks never freeze the UI.** Cara, 2026-11-08: "assume things will work instantly, but recover
    later if there was an issue". A click shows its result at once and the request runs behind it;
    every other control stays usable and rapid clicks in a row all count. A failure rolls back that
    one item, with a toast saying what failed and a Retry. Do it with `optimistic()` from
    `ui/optimistic.js`, never a hand-rolled version. Only an action whose result can't be guessed
    (a calculation, an agent turn) shows busy (rule 10), and only on its own region.
24. **The page's header is the kit top bar.** Josh, 2026-11-13: "Citadel part, then each app adopts".
    One `<header class="cui-topbar">`, first in the page and one row, with no top padding, border or
    `env()` insets of your own: in Citadel's installed app it becomes the title bar, beside Citadel's
    ‹ › ×. [references/base-parts.md](references/base-parts.md#top-bar).
25. **A download loads in the frame.** #986, 2026-11-18 (Peek Auras' desktop.zip). Link a file of
    your own server's with a plain `<a href>`, no `download` and no `target`, or set `location.href`
    from script, and answer it with `Content-Disposition: attachment; filename="…"`. When Citadel is
    opened at its other hostname, Chrome sends a `download`-attribute request without your login
    cookie, so it gets a 401 ("File wasn't available on site"); a load in the frame keeps it and
    streams any size. `<a download>` is
    only for a `blob:` URL your page made. [references/api.md](references/api.md#downloads).
26. **A hidden tab doesn't poll.** Cara, 2026-11-20 (Peek Auras' rollout notes: "Hidden tabs keep polling").
    A page that refreshes on a timer (a status, a list, a counter fed by your server) uses `pollWhileVisible(fn, ms)`
    from `ui/visible.js`, never a bare `setInterval` or a `setTimeout` chain that fetches: it stops while the tab is
    hidden and runs `fn` once at once when it is shown again. Keep your interval; call `fn` yourself for the first
    load. Streams (SSE, websockets) are your server's to idle; a purely local clock or animation needs no server and is
    not a poll. Citadel also gzips your plain static files and gives them an ETag with `no-cache` (answered by your
    server with no `Cache-Control` or `ETag` of its own: set yours and Citadel leaves them alone).

27. **Live updates: a plain `EventSource`.** #1376, 2026-11-20. Citadel's proxy keeps it alive
    across your app's restarts and Citadel's (it never answers a stream with a 502), so write no
    reconnect code; catch up on what was missed in `onopen`.
    [references/api.md](references/api.md#requests-from-browsers-the-appsname-proxy).

A self-review counts a break of these rules, and anything hand-rolled that the library serves, as a
finding (`citadel:self-review`, "UI findings"). Its "UI checks for every front end" hold here too.

## Read on demand

- Anything between your app and Citadel (the proxy, `X-Citadel-Identity`, the turn API and its
  events, asks, the relay, `/app-api/read`, `citadel-app.json` and deploys, env vars, a heavy step
  through `$CITADEL_HEAVY`, your `DATA_DIR`'s disk use, limits):
  [references/api.md](references/api.md), the current spec. Prefer it over any pasted copy.
- Starting a new app: ask your scheme's Taskmaster for `make_app` rather than writing one by hand (an app already in the repo: `adopt_app`); its
  starter is `new-app/template/` in this skill's folder ([references/api.md](references/api.md), "The registry entry").
- Testing your app's server with no Citadel running (a signed identity header, a scripted agent turn, asks,
  spend, relay, media): `fake-citadel/fake-citadel.ts` in this skill's folder, `startFakeCitadel({ app })`. Copy
  it into your repo's test folder; don't write your own. Citadel's `test/fake-citadel-contract.test.ts` checks it
  against the real API.
- Tests that load the real Citadel UI: fetch it from `$CITADEL_URL/apps/_citadel/ui/` in a test or test-runner config
  that names both. When a deploy changes the library, Citadel then runs your repo's CI on main once, and your
  Taskmaster hears if it broke.
- Your server's plumbing (`readJson` with a size limit and `unknown` typing, `HttpError`, `json`, `env`, `citadelUrl`):
  copy `new-app/template/src/http.ts` rather than writing your own. Read `CITADEL_URL`; never type Citadel's address
  (a dev-only fallback is in `citadelUrl()`); `BASE_PATH` likewise comes from the environment.
- Using a part from the table above: its file in the table's last column, before writing the code.
- Adding or reviewing an animation or transition: [references/motion.md](references/motion.md).
- A view that draws names, counts or lists, before its screenshots: [references/worst-case-data.md](references/worst-case-data.md).
- A new page or view, before writing its CSS: [references/first-look.md](references/first-look.md).
- A page or part of your own nearly done: [references/craft-floor.md](references/craft-floor.md).
- A dialog (its focus and naming are yours), or a tooltip, live region, drawer or disclosure built by hand: [references/component-checks.md](references/component-checks.md).
- A new page, view or flow, or a request to QA an app: [references/dogfood.md](references/dogfood.md).

Rules 1 to 13 shown right and wrong (not 9 or 12), 14 to 23 described with no demo yet, and every part drawn live in both
modes: Citadel's living design-system home, `docs/design-system/index.html` in Citadel's repo. Rules 24 to 27 above aren't
on it (its own rule 24, on `:has()`, is a different one). Citadel's minions keep it
true; ask your Taskmaster for a copy if you need the page itself).
