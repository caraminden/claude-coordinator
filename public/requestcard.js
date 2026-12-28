// A minion's request to a contraption, as a slim card in its chat (#2460; Cara picked "A · A slim card" on #2455's
// choices page, 2026-11-29). The server posts it as a `request` event once the app needs a person, rewrites it on each
// move and sends it again as a `request_result` (src/app-requests.ts requestCard). Header (the app's icon, "<app> ·
// <title>", a state pill), the app's `says`, "Asks Cara · <why> · asked 3 days ago", a bar while under way, the files
// once done, and Open in <app> (its request page), Upload instead, Can't do it, with Cancel in its menu. Each click
// shows at once and rolls back with a toast and Retry if the server refuses. An instant answer is one line.
/**
 * @typedef {{ login: string, name: string }} Person
 * @typedef {{ id: string, app: string, appTitle: string, icon: string | null, title: string, why: string, says: string | null, asked: Person | null, claimed: Person | null, status: 'open' | 'answered' | 'declined' | 'cancelled' | 'failed', progress: { line: string | null, done: number | null, of: number | null } | null, note: string | null, files: string[], open: string | null, at: number, endedAt: number | null, endedBy: string | null, how: string | null, instant?: boolean, taken?: boolean }} RequestCard
 */
import { ago, api, baseName, fileKind, h, me, openView, sharedHref, sharedUrl } from './base.js';
import { toneChip } from './look.js';
import { optimistic } from './ui/optimistic.js';

/** The person a card names, as this viewer reads it. @param {Person | null} p */
const who = (p) => (!p ? 'anyone' : p.name === me ? 'you' : p.name);
/** @param {number} n @param {string} one */
const count = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The state pill: its tone and word. @param {RequestCard} c @returns {[string, string]} */
export function requestPill(c) {
  if (c.status === 'answered') return ['ok', 'Done'];
  if (c.status === 'declined') return ['danger', 'Declined'];
  if (c.status === 'failed') return ['danger', 'Failed'];
  if (c.status === 'cancelled') return ['neutral', 'Cancelled'];
  if (c.progress) return ['info', 'Under way'];
  if (c.claimed) return ['info', `${who(c.claimed) === 'you' ? "You're" : `${c.claimed.name} is`} on it`];
  return ['warn', `Waiting on ${who(c.asked)}`];
}

/** How an ended request ended, in a line; null while open or for a plain answer. @param {RequestCard} c */
export function endLine(c) {
  const by = c.endedBy ? ` by ${c.endedBy === me ? 'you' : c.endedBy}` : '';
  if (c.status === 'declined') return `Declined${by}${c.how === 'citadel' ? ' in Citadel' : ''}${c.note ? `: “${c.note}”` : ''}`;
  if (c.status === 'cancelled') return c.how === 'dismissed' ? 'Cancelled: the minion was dismissed' : c.how === 'minion' ? 'Cancelled by the minion' : `Cancelled${by}`;
  if (c.status === 'failed') return `Failed${c.note ? `: ${c.note}` : ''}`;
  if (c.status === 'answered') return `Answered${by}${c.how === 'citadel' ? ' with Upload instead' : ''}${c.endedAt ? ` · ${new Date(c.endedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''}`;
  return null;
}

/** The app's icon, or its first letter on a tile. @param {RequestCard} c */
function icon(c) {
  const tile = h('span', { class: 'rq-icon', 'aria-hidden': 'true' }, c.appTitle.slice(0, 1).toUpperCase());
  if (!c.icon) return tile;
  const img = h('img', { class: 'rq-icon', src: c.icon, alt: '' });
  img.addEventListener('error', () => img.replaceWith(tile), { once: true });
  return img;
}

/** The answer's files: pictures as thumbnails, the rest as named links, each opening in the shared folder's viewer. @param {RequestCard} c @param {number} projectId */
function files(c, projectId) {
  const shown = c.files.filter((p) => !p.endsWith('/request.json'));
  if (!shown.length) return null;
  return h(
    'div',
    { class: 'rq-files' },
    shown.map((p) =>
      h(
        'a',
        { class: 'rq-file', href: projectId ? sharedHref(projectId, p) : null, title: baseName(p) },
        fileKind(p) === 'image' && projectId ? h('img', { src: sharedUrl(projectId, p), alt: '', loading: 'lazy' }) : h('span', { class: 'rq-ext' }, baseName(p).split('.').pop()?.slice(0, 8).toUpperCase() ?? 'FILE'),
        h('span', { class: 'rq-name' }, baseName(p)),
      ),
    ),
  );
}

/** Read picked files as the route takes them: { name, data } with the data in base64. @param {File[]} list */
async function encoded(list) {
  return Promise.all(
    list.map(async (f) => {
      const bytes = new Uint8Array(await f.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return { name: f.name, data: btoa(bin) };
    }),
  );
}

/**
 * The card for request `card` in minion `ticketId`'s chat (of scheme `projectId`), registered in the chat's cards so a
 * request_result redraws it. An instant answer draws as one line.
 * @param {number} ticketId @param {RequestCard} card @param {number} projectId
 */
export function requestCard(ticketId, card, projectId) {
  let c = card;
  const el = h('div', { class: 'rqcard', 'data-request': card.id });
  /** @type {HTMLInputElement} */
  const picker = /** @type {HTMLInputElement} */ (h('input', { type: 'file', multiple: true, hidden: true }));
  let declining = false;

  /** One click's move: drawn at once, sent behind, put back with a toast and Retry on a refusal. @param {string} action @param {() => Partial<RequestCard>} shows @param {() => Promise<object>} body @param {string} label */
  const act = (action, shows, body, label) => {
    let was = c;
    let wasDeclining = false;
    /** @type {RequestCard} */
    let mine;
    optimistic({
      key: `request:${c.id}`,
      apply: () => {
        wasDeclining = declining;
        declining = false;
        was = c;
        draw((mine = { ...c, ...shows(), endedBy: me, how: 'citadel', endedAt: Date.now() }));
      },
      send: async () => api(`api/tickets/${ticketId}/requests/${c.id}/${action}`, { method: 'POST', body: await body() }),
      undo: () => {
        declining ||= wasDeclining && !!reason.value; // Back meanwhile emptied it: stay closed
        draw(c === mine ? was : c); // else it moved on meanwhile, and that stands
      },
      label,
    }).then(
      (/** @type {RequestCard} */ now) => now?.id === c.id && draw(now),
      () => {},
    );
  };
  /** @param {File[]} list */
  const upload = (list) => {
    if (!list.length || c.status !== 'open') return;
    const names = list.map((f) => `inbox/${c.app}/…/${f.name}`);
    act(
      'upload',
      () => ({ status: 'answered', files: names, progress: null }),
      async () => ({ files: await encoded(list) }),
      `answer ${c.appTitle}'s request with ${count(list.length, 'file')}`,
    );
  };
  picker.addEventListener('change', () => {
    upload([...(picker.files ?? [])]);
    picker.value = '';
  });
  el.addEventListener('dragover', (e) => {
    if (c.status !== 'open') return;
    e.preventDefault();
    el.classList.add('drop');
  });
  el.addEventListener('dragleave', () => el.classList.remove('drop'));
  el.addEventListener('drop', (e) => {
    el.classList.remove('drop');
    if (c.status !== 'open') return;
    e.preventDefault();
    upload([...(e.dataTransfer?.files ?? [])]);
  });

  // The reason box is made once per card, so a redraw keeps the words in it.
  const reason = /** @type {HTMLTextAreaElement} */ (h('textarea', { rows: 1, enterkeyhint: 'send', maxlength: 200, placeholder: 'Why not? The minion reads this', 'aria-label': "Why you can't do it" }));
  const sendNo = () => {
    let why = reason.value.trim();
    if (!why) return reason.focus();
    // The toast's Retry sends the words as they are by then: a refusal opens the box again to edit.
    act(
      'decline',
      () => ({ status: 'declined', note: (why = reason.value.trim() || why), progress: null }),
      async () => ({ reason: why }),
      `decline ${c.appTitle}'s request`,
    );
  };
  const decline = () => {
    declining = true;
    draw(c);
    reason.focus();
  };
  const back = () => {
    declining = false;
    reason.value = '';
    draw(c);
  };
  reason.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      sendNo();
    }
    if (e.key === 'Escape') back();
  });
  const declineRow = h('div', { class: 'rq-decline' }, reason, h('button', { type: 'button', class: 'small', onclick: sendNo }, 'Send'), h('button', { type: 'button', class: 'small secondary', onclick: back }, 'Back'));

  /** @param {RequestCard} next */
  function draw(next) {
    c = next;
    el.classList.toggle('ended', c.status !== 'open');
    if (c.instant) {
      el.classList.add('instant');
      const n = c.files.filter((p) => !p.endsWith('/request.json')).length;
      return el.replaceChildren(h('div', { class: 'rq-head' }, icon(c), h('span', { class: 'rq-line' }, `${c.appTitle} answered at once: ${n ? count(n, 'file') : 'a note'}`, h('span', { class: 'muted' }, ` ·\u00a0${c.title}`))), c.note ? h('div', { class: 'rq-note' }, c.note) : '', files(c, projectId) ?? '');
    }
    const [tone, word] = requestPill(c);
    const open = c.status === 'open';
    const p = c.progress;
    const bar = open && p ? h('div', { class: 'rq-bar', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': p.of ?? 1, 'aria-valuenow': p.done ?? 0 }, h('i')) : null;
    // A bar with no counts runs the whole way, as a busy line; the CSP refuses style="", so the width goes through the CSSOM.
    bar?.querySelector('i')?.style.setProperty('width', `${p?.of ? Math.min(100, Math.round(((p.done ?? 0) / p.of) * 100)) : 100}%`);
    const menu = h(
      'details',
      { class: 'rq-menu' },
      h('summary', { 'aria-label': 'More', title: 'More' }, '⋯'),
      h(
        'button',
        {
          type: 'button',
          class: 'small secondary',
          onclick: () =>
            act(
              'cancel',
              () => ({ status: 'cancelled', progress: null }),
              async () => ({}),
              `cancel ${c.appTitle}'s request`,
            ),
        },
        'Cancel request',
      ),
    );
    const ended = endLine(c);
    const rows = [
      h('div', { class: 'rq-head' }, icon(c), h('b', {}, `${c.appTitle} · ${c.title}`), toneChip(tone, word), open ? menu : ''),
      c.says ? h('div', { class: 'rq-says' }, c.says) : '',
      h('div', { class: 'rq-why muted' }, `Asks ${who(c.asked)}${c.asked ? '' : ' on the scheme'} · ${c.why} · asked\u00a0${ago(c.at)}`),
      bar ? h('div', { class: 'rq-progress' }, bar, p?.line ? h('span', { class: 'muted' }, p.line) : '') : '',
      ended && c.status !== 'answered' ? h('div', { class: 'rq-end' }, ended) : '',
      c.status === 'answered' ? h('div', { class: 'rq-end muted' }, ended, c.note ? h('span', { class: 'rq-note' }, ` · Note: “${c.note}”`) : '') : '',
      c.status === 'answered' ? (files(c, projectId) ?? '') : '',
      c.status === 'answered' && c.open ? h('div', { class: 'rq-actions' }, h('a', { class: 'button small secondary', href: c.open }, `See it in ${c.appTitle}`)) : '',
      open && !declining
        ? h(
            'div',
            { class: 'rq-actions' },
            c.open ? h('a', { class: 'button small', href: c.open }, `Open in ${c.appTitle}`) : '',
            h('button', { type: 'button', class: 'small secondary', onclick: () => picker.click() }, 'Upload instead'),
            h('button', { type: 'button', class: 'small secondary', onclick: decline }, "Can't do it"),
            picker,
          )
        : '',
    ];
    // An open reason box stays where it is while the rest is redrawn around it: moving it would drop its focus and cursor.
    if (open && declining && declineRow.parentNode === el) {
      while (el.firstChild !== declineRow) el.firstChild?.remove();
      declineRow.before(...rows);
    } else el.replaceChildren(...rows, open && declining ? declineRow : '');
  }

  draw(card);
  openView().cards.set(card.id, { el, settle: draw });
  return el;
}
