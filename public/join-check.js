// The join checklist (#2802, src/join-check.ts): what you still need before you can work in this scheme, over the box in
// your Taskmaster's chat there, and for its owner what members wait on them for. It reuses the welcome panel's look
// (public/thread.css). Lines tick from what the server knows, looked at on each mount and focus.
import { api, h, view } from './base.js';
import { toneChip } from './look.js';
import { toast } from './ui/status.js';

/** @import { Ticket } from './types.js' */
/** @typedef {{ key: string, title: string, sub: string, done: boolean, href?: string, button?: string, download?: string, waits?: string }} Line */
/** @typedef {{ lines: Line[], waiting: Line[], done: boolean }} Join */

/** The last answer for each scheme, so a remount draws with the chat and nothing pops in late. */
/** @type {Map<number, Join | null>} */
const seen = new Map();
/** A request on its way, by scheme: a second look waits for it rather than overtaking it. */
/** @type {Map<number, Promise<void>>} */
const asking = new Map();
/** Panels folded or opened by hand, by scheme. A phone starts folded, so the chat stays readable. */
/** @type {Map<number, boolean>} */
const folds = new Map();
/** Counts the dismissals sent: a read that began before one is older than it and is dropped. */
let dismissed = 0;
/** Schemes whose last read failed with nothing to show. */
const failed = new Set();
/** @type {{ el: HTMLElement, pid: number } | null} */
let live = null;

/** @param {number} pid @param {{ open?: true, dismiss?: true, got?: string } | null} [body] */
function ask(pid, body = null) {
  if (body?.dismiss) dismissed++;
  const look = () => {
    const at = dismissed;
    return api(`api/projects/${pid}/join`, body ? { method: 'POST', body } : {}).then(
      (/** @type {{ join: Join | null }} */ r) => {
        if (!body && at !== dismissed) return;
        failed.delete(pid);
        // Only a checklist is kept: anything else would throw on the next mount and stop the chat drawing.
        seen.set(pid, Array.isArray(r.join?.lines) ? r.join : null);
        draw(pid);
      },
      (/** @type {Error} */ err) => {
        if (!body && !seen.has(pid)) {
          failed.add(pid);
          draw(pid);
        }
        throw err;
      },
    );
  };
  const before = asking.get(pid);
  if (before && !body) return before;
  const p = (before ?? Promise.resolve()).catch(() => {}).then(look);
  const done = p
    .catch(() => {})
    .then(() => {
      if (asking.get(pid) === done) asking.delete(pid);
    });
  asking.set(pid, done);
  return p;
}

/** @param {number} pid @param {Line} l */
function row(pid, l) {
  const fix =
    !l.done &&
    l.href &&
    h(
      'a',
      {
        class: 'button secondary small',
        href: l.href,
        ...(l.download ? { download: '' } : l.href.startsWith('http') ? { target: '_blank', rel: 'noopener' } : {}),
        onclick: () => {
          if (!l.download) return;
          // Ticked at once; it's recorded only once the download answers, and comes back off if either fails.
          const app = l.download;
          el.classList.add('ticked');
          fetch(/** @type {string} */ (l.href), { method: 'HEAD' })
            .then((r) => {
              if (!r.ok) throw new Error(`The download answered ${r.status}`);
              return ask(pid, { got: app });
            })
            .catch(() => {
              el.classList.remove('ticked');
              toast("Couldn't get the download. Try it again.", { tone: 'danger' });
            });
        },
      },
      l.button ?? 'Fix',
    );
  const el = h(
    'div',
    { class: `welcome-step${l.done ? ' ticked' : ''}` },
    h('span', { class: 'welcome-box', 'aria-hidden': 'true' }, '✓'),
    h('span', { class: 'welcome-text' }, h('b', {}, l.title), h('span', { class: 'welcome-step-sub muted' }, l.sub)),
    (!l.done && l.waits ? toneChip('warn', `Waiting on ${l.waits}`) : fix) || '',
  );
  return el;
}

/** @param {number} pid */
function draw(pid) {
  if (live?.pid !== pid) return;
  const { el } = live;
  const j = seen.get(pid);
  if (!j && failed.has(pid)) {
    el.hidden = false;
    const again = h('button', { type: 'button', class: 'small secondary' }, 'Retry');
    again.onclick = () => ask(pid).catch(() => {});
    return el.replaceChildren(h('div', { class: 'welcome-head' }, h('span', { class: 'welcome-title muted' }, "Couldn't check what you need here."), again));
  }
  const count = (j?.lines.length ?? 0) + (j?.waiting.length ?? 0);
  el.hidden = !j || !count;
  if (!j || !count) return el.replaceChildren();
  const open = /** @type {NonNullable<typeof view>} */ (view);
  const name = (open.projects ?? []).find((p) => p.id === pid)?.name ?? 'this scheme';
  const left = j.lines.filter((l) => !l.done).length;
  el.classList.toggle('done', j.done);
  const close = h('button', { type: 'button', class: 'small secondary welcome-close', title: 'Dismiss; open it again from Members', 'aria-label': 'Dismiss the join checklist' }, '×');
  close.onclick = () => {
    // Gone at once; a failure brings it back.
    el.hidden = true;
    ask(pid, { dismiss: true }).catch(() => {
      el.hidden = false;
      toast("Couldn't dismiss the checklist. It's back for now.", { tone: 'danger' });
    });
  };
  const folded = folds.get(pid) ?? matchMedia('(max-width: 800px)').matches;
  const fold = h('button', { type: 'button', class: 'small secondary welcome-fold', 'aria-expanded': String(!folded) }, folded ? 'Show' : 'Hide');
  fold.onclick = () => {
    folds.set(pid, !folded);
    draw(pid);
  };
  const body = h(
    'div',
    { class: 'join-body', hidden: folded },
    j.lines.length ? h('div', { class: 'welcome-steps' }, ...j.lines.map((l) => row(pid, l))) : '',
    j.waiting.length ? h('div', { class: 'welcome-steps' }, j.lines.length ? h('p', { class: 'join-waiting muted' }, 'Waiting on you') : '', ...j.waiting.map((l) => row(pid, l))) : '',
  );
  el.replaceChildren(
    h(
      'div',
      { class: 'welcome-head' },
      h('div', { class: 'welcome-title' }, h('h3', {}, j.lines.length ? `Before you work in ${name}` : `Waiting on you in ${name}`), h('span', { class: 'welcome-sub muted' }, j.done ? "You're set. This panel goes away now." : toneChip('warn', j.lines.length ? `${left} left` : `${j.waiting.length} to fix`))),
      fold,
      close,
    ),
    body,
  );
}

/** The checklist for the chat open now: only over your Taskmaster's chat. */
/** @param {Ticket | null | undefined} ticket */
export function chatJoin(ticket) {
  if (ticket?.kind !== 'coordinator') return null;
  const pid = ticket.project_id;
  const el = h('section', { class: 'welcome join-check', 'aria-label': 'Join checklist', hidden: true });
  live = { el, pid };
  draw(pid);
  ask(pid).catch(() => {});
  return el;
}

/** Members' "Show the checklist": the Taskmaster's chat at once, the panel as soon as the server answers. */
/** @param {number} pid */
export function openJoin(pid) {
  const opened = ask(pid, { open: true });
  location.hash = `#/p/${pid}`;
  opened.then(
    () => {
      if (!seen.get(pid)?.lines.length) toast('Nothing to set up for this scheme.');
    },
    () => toast("Couldn't open the checklist. Try again from Members.", { tone: 'danger' }),
  );
}

addEventListener('focus', () => {
  if (live?.el.isConnected) ask(live.pid).catch(() => {});
});
