// A request page and the requests list on Citadel UI's request frame (references/request.md). Replace the stand-ins
// with calls to your own server, which reads GET /api/contraptions/requests?person=<sub> with its key and calls
// /answer or /decline when the person is done (references/api.md, "Requests from minions").
import { requestFrame, requestList } from '/apps/_citadel/ui/request.js';

const main = document.getElementById('requests');

// Stand-in for what your server hands the page: this person's open requests, as Citadel lists them.
const OPEN = [
  {
    id: 'rq_demo1',
    name: 'clips',
    title: 'Game clips',
    why: 'So #1046 can find where the heavy stun bar draws',
    from: { scheme: 'My scheme', minion: 1046, title: 'Heavy stun bar on the player', link: '/c/#/p/3/t/1046' },
    asked: 'you',
    status: 'open',
    open: 'requests.html#/requests/rq_demo1',
    says: 'Record 1 clip on your PC: heavy stun on you',
    steps: ['Equip a shield', 'Hold block in a pack of hitters', 'Get knocked out twice'],
    at: new Date().toISOString(),
  },
];

/** Stand-in for a POST to your server; yours throws on a failed answer so the frame offers Retry. */
const later = (ms) => new Promise((done) => setTimeout(done, ms));

function show() {
  const id = /^#\/requests\/(.+)$/.exec(location.hash)?.[1];
  const r = id && OPEN.find((x) => x.id === id);
  if (!r) {
    main.replaceChildren(requestList({ requests: OPEN.filter((x) => x.status === 'open'), app: 'My app' }));
    return;
  }
  const frame = requestFrame({
    request: r,
    sendLabel: 'Send clip',
    ready: false,
    onSend: async () => {
      await later(600); // your server's POST /api/contraptions/requests/<id>/answer (on a 409, see references/request.md)
      r.status = 'answered';
      r.sent = { what: 'heavy-stun.clip · 3.1 MB', at: new Date() }; // kept, so a reopened page says "Sent to"
      return r.sent;
    },
    // An "anyone" request is taken on by opening it: your server's POST /api/contraptions/requests/<id>/claim?person=<id>,
    // resolving null when it's this person's now, or the name from a 409 ("Josh is on it" → "Josh").
    onClaim: async () => {
      await later(200);
      return null;
    },
    onDecline: async () => {
      await later(300); // your server's POST /api/contraptions/requests/<id>/decline
      r.status = 'declined';
    },
  });
  // Your page's own middle: here a stand-in for a record button that makes Send ready.
  const rec = document.createElement('button');
  rec.type = 'button';
  rec.className = 'cui-btn';
  rec.textContent = 'Record';
  rec.addEventListener('click', () => {
    rec.textContent = 'Recorded 0:07';
    rec.disabled = true;
    frame.ready(true);
  });
  frame.slot.append(rec);
  main.replaceChildren(frame.element);
  if (r.sent) frame.sent(r.sent);
}

addEventListener('hashchange', show);
show();
