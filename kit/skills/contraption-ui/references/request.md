# The request frame: `ui/request.js`

Every page a minion's request links to (the `open` of your `/app-api/requests` 202, [api.md](api.md),
"Requests from minions") wears this one frame, so people learn it once (Cara, 2026-11-29, picked "A shared
frame every app uses"). You fill only the middle. Its look is `.cui-request` in base.css; types in
`request.d.ts`; the live specimen is in the design-system home; the starter's `requests.html` is a page to copy.

```js
import { requestFrame, requestList } from '/apps/_citadel/ui/request.js';

// Your server reads GET /api/contraptions/requests?person=<sub> with its key and hands the page what it needs.
const r = await (await fetch('api/requests/' + id)).json();
const frame = requestFrame({
  request: r,
  sendLabel: 'Send clip',
  ready: false, // until there's something to send
  onSend: async () => {
    const res = await fetch(`api/requests/${r.id}/send`, { method: 'POST' }); // your server calls /answer
    if (!res.ok) throw new Error(await res.text());
    return { what: 'heavy-stun.peekclip · 3.1 MB' };
  },
  onDecline: async (reason) => {
    const res = await fetch(`api/requests/${r.id}/decline`, { method: 'POST', body: JSON.stringify({ reason }) });
    if (!res.ok) throw new Error(await res.text());
  },
});
main.replaceChildren(frame.element);
frame.slot.append(recordBar); // your middle
recordBar.addEventListener('recorded', () => frame.ready(true));
// Citadel's cancel callback reached your server: pass its `why` straight in.
events.on('cancel', (why) => frame.ended(why)); // "answered in Citadel" | "cancelled"
```

What it draws, top to bottom:

- **Header:** "Asked by #1046 Heavy stun bar · for you" ("for anyone" on an `anyone` request nobody has claimed).
  The minion's name links to its chat in Citadel's window (`target="_top"`); `linkMinion: false` keeps it plain.
  The person asked is always a member of the minion's scheme, so the default is right for the person's own list.
- **Body:** the minion's why, your `says` as the heading, your `steps` numbered, then `slot`.
- **Footer:** **Can't do it** (asks for a reason of up to 200 characters, what `/decline` takes) and **Send**.

How each click behaves (rule 23, show the result at once):

- **Send** shows "Sending…" and disables while `onSend` runs, then "Sent to #1046 · 4:12 PM PST" (Pacific, with the
  day when it isn't today) and what you returned as `what`, and **Back to Citadel**. A throw puts the ask back and
  shows a danger toast with Retry.
- **Can't do it** → reason → **Tell #1046** shows "Told #1046 you can't: <reason>" at once; a throw from `onDecline`
  rolls it back with a Retry toast. Escape or **Back** returns to the ask.
- A request that ended elsewhere (`ended()`, or a `status` other than `open` when you mount it) shows "Answered in
  Citadel" or "Cancelled", no middle, and **Back to Citadel**. A send that finishes after that changes nothing.
- `frame.sent({ what, at })` shows the sent state for a send your page made without the button.

**The list:** `requestList({ requests, app: 'Peek Auras', onOpen })` draws a row per open request (your `says`, the
minion, for whom, when, and its progress line) linking to its `open`; `onOpen(r, event)` takes the click for a route
of your own. With none it is the empty state: "Nothing asked of you right now. When a minion needs something from
Peek Auras, it shows up here." `last` adds a line under it.

Don't draw your own request page, header or done state: an app that needs something the frame lacks asks for it to be
added here, so every app gets it.
