// What went live from your own minions (#3104, src/gone-live.ts): one line over your Taskmaster's message box until Got it,
// and the line each Got it leaves in the chat, which opens the same list. Everything here is yours alone.
import { api, h, openView, pacificClockBare, pacificDate, pacificIso, view } from './base.js';
import { heldByPick } from './chat-place.js';
import { followChat, scrollToBottom } from './core.js';
import { settingsHelp } from './settings.js';
import { settingsRow, toneChip } from './look.js';
import { optimistic } from './ui/optimistic.js';
import { toast } from './ui/status.js';

/** @import { LiveCard, LiveFailure, LiveItem } from './types/live-card.d.ts' */
/** @typedef {LiveCard['clears'][number] & { pending?: boolean }} Clear */
/** What a person has open in one list. `off`: the item whose Something's off is being written; `k`: what its buttons' names start with, as two lists can hold the same minion. @typedef {{ k: string, item: number | null, off: number | null, words: string, all: boolean, quiet: boolean, quietAll: boolean }} Open */
/** @typedef {{ card: LiveCard | null, open: boolean, ui: Open, past: Map<number, { card: LiveCard | null, ui: Open }>, busy: number, asked: number, bump: boolean, rise: boolean }} State */

const SHOWN = 5;
const QUIET_SHOWN = 6;

/** @param {string} [k] @returns {Open} */
const shut = (k = '') => ({ k, item: null, off: null, words: '', all: false, quiet: false, quietAll: false });
/** @type {Map<number, State>} */
const states = new Map();
/** @param {number} project @returns {State} */
function stateOf(project) {
  const s = states.get(project) ?? { card: null, open: false, ui: shut(), past: new Map(), busy: 0, asked: 0, bump: false, rise: false };
  states.set(project, s);
  return s;
}
const url = (/** @type {number} */ project, query = '') => `api/projects/${project}/gone-live${query}`;
const put = (/** @type {number} */ project, /** @type {object} */ body) => api(url(project), { method: 'PUT', body });
const count = (/** @type {number} */ n, /** @type {string} */ what) => `${n} ${what}${n === 1 ? '' : 's'}`;
/** The scheme whose Taskmaster's chat is on screen, when that chat carries your card. */
const shown = () => {
  const { ticket } = openView();
  const s = ticket && states.get(ticket.project_id);
  return s?.card && ticket && s.card.chat === ticket.id ? { project: ticket.project_id, s, card: s.card } : null;
};

// ---------- reading it ----------

/** Read it again. An open card keeps what it shows, and says how many came since; an answer from before a press of yours is dropped. */
export async function refreshLive(/** @type {number} */ project) {
  const s = stateOf(project);
  const ask = ++s.asked;
  const before = s.card;
  const upto = s.open && before ? `?upto=${before.top}` : '';
  const [card, ...past] = await Promise.all([api(url(project, upto)), ...[...s.past].map(async ([id]) => /** @type {const} */ ([id, await api(url(project, `?clear=${id}`)).catch(() => null)]))]).catch(() => [null]);
  if (!card || ask !== s.asked || s.busy) return;
  // Cleared or switched off in another tab: nothing is left of what this one had open, and what came since would wait unseen.
  if (upto && !(card.n + card.failures.length)) {
    s.open = false;
    s.ui = shut();
    return void refreshLive(project);
  }
  s.card = card;
  s.bump = !!before && card.n > before.n;
  for (const [id, was] of past) if (was && s.past.has(id)) /** @type {{ card: LiveCard | null }} */ (s.past.get(id)).card = was;
  drawLive();
}

/** The server says a scheme's card may read differently (core.js), or the page missed what it said (resync.js: no message). @param {{ projectId: number }} [msg] */
export function onGoneLive(msg) {
  const open = view?.kind === 'project' && openView().ticket?.kind === 'coordinator' ? openView().ticket?.project_id : undefined;
  if (msg) states.get(msg.projectId)?.card && msg.projectId !== open && states.delete(msg.projectId); // read afresh when its chat opens
  if (open !== undefined && (!msg || msg.projectId === open)) void refreshLive(open);
}

/** The card's place in a Taskmaster's composer: what this page knew at once, then what the server says. @param {{ project_id: number }} ticket */
export function liveSlot(ticket) {
  void refreshLive(ticket.project_id);
  return h('div', { id: 'chat-live', hidden: true });
}

// ---------- drawing it ----------

/** Redraw the card and the chat's cleared lines, keeping your place: what has the focus, the text cursor, the list's scroll. */
export function drawLive() {
  const slot = document.getElementById('chat-live');
  const now = shown();
  if (slot) {
    const { s, project, card } = now ?? {};
    const box = s && project !== undefined && card?.on && card.n + card.failures.length ? pin(project, s, card) : null;
    slot.hidden = !box;
    const tall = slot.offsetHeight;
    keep(slot, () => slot.replaceChildren(box ?? ''));
    if (followChat && slot.offsetHeight !== tall && !heldByPick()) scrollToBottom(); // the chat above gets shorter or taller with it
    if (s) s.bump = s.rise = false;
  }
  drawCleared();
}

/** @param {HTMLElement} root @param {() => void} redraw */
function keep(root, redraw) {
  const on = /** @type {HTMLElement | null} */ (root.contains(document.activeElement) ? document.activeElement : null);
  const key = on?.dataset.k;
  const at = on instanceof HTMLTextAreaElement ? /** @type {const} */ ([on.selectionStart, on.selectionEnd]) : null;
  const top = root.querySelector('.live-body')?.scrollTop ?? 0;
  redraw();
  const body = root.querySelector('.live-body');
  if (body) body.scrollTop = top;
  const again = key ? /** @type {HTMLElement | null} */ (root.querySelector(`[data-k="${key}"]`)) : null;
  again?.focus({ preventScroll: true });
  if (at && again instanceof HTMLTextAreaElement) again.setSelectionRange(...at);
}

/** A button of the card; `k` finds it again after a redraw. @param {string} k @param {string} cls @param {() => void} onclick @param {Parameters<typeof h>[2][]} body @param {Record<string, unknown>} [more] */
const press = (k, cls, onclick, body, more = {}) => h('button', { type: 'button', class: cls, 'data-k': k, onclick, ...more }, ...body);

/** What still wants a try, what was tried, and what failed. @param {LiveCard} card */
function chips(card) {
  const failed = card.failures.filter((f) => !f.fixed).length;
  const tries = card.items.filter((i) => stepsOf(i).length);
  const left = tries.filter((i) => !i.mark).length;
  return [failed ? h('span', { class: 'live-chip bad' }, `${failed} failed`) : null, left ? h('span', { class: 'live-chip' }, `${left} to try`) : tries.length ? h('span', { class: 'live-chip done' }, 'all tried') : null];
}

/** @param {number} project @param {State} s @param {LiveCard} card */
function pin(project, s, card) {
  const failed = card.failures.some((f) => !f.fixed);
  const title = card.n ? count(card.n, 'deployment') : failed ? 'A deployment failed' : 'A deployment is fixed';
  const toggle = () => {
    s.open = !s.open;
    s.rise = s.open;
    s.ui = shut();
    drawLive();
    if (!s.open) void refreshLive(project); // what waited behind Show counts on the closed line
  };
  return h(
    'section',
    { class: `live-pin${s.open ? ' open' : ''}${s.bump ? ' bump' : ''}${s.rise ? ' rise' : ''}`, 'aria-label': 'What went live' },
    h(
      'div',
      { class: 'live-head' },
      press(
        'open',
        'live-line',
        toggle,
        [
          h('span', { class: `live-dot${failed ? ' bad' : ''}`, 'aria-hidden': 'true' }),
          h('span', { class: 'live-title' }, h('b', {}, title), card.since ? h('span', { class: 'live-since' }, ` since ${since(card.since)}`) : null),
          ...chips(card),
          h('span', { class: 'live-caret', 'aria-hidden': 'true' }, s.open ? '▾' : '▴'),
        ],
        { 'aria-expanded': String(s.open) },
      ),
      press('got', 'live-got', () => gotIt(project, s, card), ['Got it']),
    ),
    s.open ? h('div', { class: 'live-body' }, ...list(project, card, s.ui, () => showNew(project, s))) : null,
  );
}

const today = () => pacificIso(Date.now());
/** "11:08 AM" today, else "Dec 28". @param {number} ms */
const since = (ms) => (pacificIso(ms) === today() ? pacificClockBare(ms) : pacificDate(ms));
/** "12:20 PM" today, else "Dec 28, 12:20 PM". @param {number} ms */
const when = (ms) => (pacificIso(ms) === today() ? pacificClockBare(ms) : `${pacificDate(ms)}, ${pacificClockBare(ms)}`);
/** @param {number} ms */
const dayOf = (ms) => (pacificIso(ms) === today() ? 'Today' : pacificIso(ms) === pacificIso(Date.now() - 86_400_000) ? 'Yesterday' : pacificDate(ms));
/** @param {LiveItem} i */
const stepsOf = (i) => i.said.flatMap((s) => s.steps);

/** A minion's number, as a link to its chat. @param {number} project @param {{ number: number | null }} m */
const minionLink = (project, m) => h('a', { class: 'live-num', href: `#/p/${project}/t/${m.number}` }, `#${m.number}`);

/** The list inside an open card, or under a cleared line. @param {number} project @param {LiveCard} card @param {Open} ui @param {() => void} [more] */
function list(project, card, ui, more) {
  const see = card.items.filter((i) => i.said.length);
  const rest = card.items.filter((i) => !i.said.length);
  const days = new Set(see.map((i) => dayOf(i.at))).size > 1;
  const names = new Set(card.items.flatMap((i) => i.on)).size > 1; // one place only needs no name
  let last = '';
  return [
    card.more && more ? press('more', 'live-new', more, [`${count(card.more, 'more deployment')} just went live. Show`]) : null,
    ...card.failures.map((f) => failure(project, f)),
    ...(ui.all ? see : see.slice(0, SHOWN)).flatMap((i) => {
      const day = dayOf(i.at);
      const head = days && day !== last ? h('div', { class: 'live-day' }, day, h('span', {}, `${count(see.filter((x) => dayOf(x.at) === day).length, 'thing')} you can see`)) : null;
      last = day;
      return [head, item(project, i, ui, names)];
    }),
    see.length > SHOWN && !ui.all ? press(`${ui.k}all`, 'live-more', () => ((ui.all = true), drawLive()), [`Show all ${see.length}`]) : null,
    rest.length ? press(`${ui.k}quiet`, 'live-more quiet', () => ((ui.quiet = !ui.quiet), drawLive()), [`${ui.quiet ? '▾' : '▸'} ${count(rest.length, 'change')} behind the scenes`], { 'aria-expanded': String(ui.quiet) }) : null,
    ui.quiet
      ? h(
          'ul',
          { class: 'live-quiet' },
          (ui.quietAll ? rest : rest.slice(0, QUIET_SHOWN)).map((i) => h('li', {}, h('span', {}, minionLink(project, i), ` ${i.title}`), h('span', { class: 'live-time' }, when(i.at)))),
        )
      : null,
    ui.quiet && rest.length > QUIET_SHOWN && !ui.quietAll ? press(`${ui.k}quiet-all`, 'live-more', () => ((ui.quietAll = true), drawLive()), [`Show all ${rest.length}`]) : null,
  ];
}

/** @param {number} project @param {LiveFailure} f */
function failure(project, f) {
  const what = `${when(f.at)} deployment${f.name ? ` of ${f.name}` : ''}`;
  if (f.fixed) return h('div', { class: 'live-fail fixed' }, h('b', {}, `Fixed at ${when(f.fixed)}. `), `The ${what} didn't go live; the one after it did.`);
  const its = f.numbers.slice(0, 6).flatMap((m, k) => [k ? ', ' : ' ', minionLink(project, m)]);
  return h(
    'div',
    { class: 'live-fail' },
    h('b', {}, `The ${what} didn't go live. `),
    f.back ? 'The version before it is back and works.' : "The version before it isn't back yet, so it may be down.",
    ...its,
    f.numbers.length > 6 ? ` and ${f.numbers.length - 6} more` : '',
    f.numbers.length === 1 ? ' was in it.' : ' were in it.',
  );
}

/** @param {number} project @param {LiveItem} i @param {Open} ui @param {boolean} names */
function item(project, i, ui, names) {
  const steps = stepsOf(i);
  const open = ui.item === i.ticket;
  const is = i.mark?.is;
  const [first, ...later] = i.said;
  const said = is === 'works' ? 'You said it works' : is === 'off' ? sentTo(i) : '';
  return h(
    'div',
    { class: `live-item${open ? ' open' : ''}${is ? ` ${is}` : ''}` },
    press(
      `${ui.k}item-${i.ticket}`,
      'live-item-head',
      () => {
        ui.item = open ? null : i.ticket;
        ui.off = null;
        drawLive();
        if (!open) showEnd(ui, i);
      },
      [
        h('span', { class: 'live-mark', 'aria-hidden': 'true' }, is === 'works' ? '✓' : is === 'off' ? '!' : steps.length ? '›' : '·'),
        h('span', { class: 'live-words' }, first.words, names ? i.on.map((n) => h('span', { class: 'live-tag' }, n)) : null, later.length ? h('span', { class: 'live-later' }, `Added later: ${later.map((x) => x.words).join(' ')}`) : null, said ? h('span', { class: 'live-later' }, said) : null),
        h('span', { class: 'live-time' }, pacificClockBare(i.at)),
      ],
      { 'aria-expanded': String(open) },
    ),
    open
      ? h(
          'div',
          { class: 'live-item-body' },
          steps.length
            ? h(
                'ol',
                {},
                steps.map((x) => h('li', {}, x)),
              )
            : null,
          ui.off === i.ticket ? offBox(project, i, ui) : actions(project, i, ui, steps.length > 0),
        )
      : null,
  );
}

/** @param {LiveItem} i */
function sentTo(i) {
  const to = i.mark?.to;
  if (!to) return "You said something's off";
  if (to.number == null) return `#${i.number} has closed, so a new bug minion gets your words`;
  return to.fresh ? `#${i.number} has closed, so a new bug minion has your words: #${to.number}` : `Sent to #${to.number}`;
}

/** @param {number} project @param {LiveItem} i @param {Open} ui @param {boolean} tries */
function actions(project, i, ui, tries) {
  /** @type {Map<string, string | null>} */ const pages = new Map();
  // Two ships' words can name the same app: the button goes to the page one of them named, not to the app's front page.
  for (const { page } of i.said) if (page && (page.href?.length ?? 0) >= (pages.get(page.label)?.length ?? 0)) pages.set(page.label, page.href);
  const k = (/** @type {string} */ what) => `${ui.k}${what}-${i.ticket}`;
  const works = i.mark?.is === 'works';
  return h(
    'div',
    { class: 'live-acts' },
    ...[...pages].map(([label, href]) => (href ? h('a', { class: 'button secondary', href, 'data-k': k(`page-${label.replace(/\W+/g, '-')}`), ...(/^https?:/.test(href) ? { target: '_blank', rel: 'noopener noreferrer' } : {}) }, `Open ${label}`) : h('span', { class: 'live-where' }, `Where: ${label}`))),
    tries ? press(k('works'), 'small secondary', () => mark(project, i, works ? null : { is: 'works', text: '', to: null }, ui), ['Works'], { 'aria-pressed': String(works) }) : null,
    press(
      k('off'),
      'small secondary',
      () => {
        ui.off = i.ticket;
        ui.words = '';
        drawLive();
        /** @type {HTMLElement | null} */ (document.querySelector(`[data-k="${ui.k}say-${i.ticket}"]`))?.focus();
        showEnd(ui, i);
      },
      ["Something's off"],
    ),
    h('span', { class: 'live-from' }, 'From ', minionLink(project, i)),
  );
}

/** An opened item's buttons are at its end, which a short list would cut off. @param {Open} ui @param {LiveItem} i */
const showEnd = (ui, i) => document.querySelector(`[data-k="${ui.k}item-${i.ticket}"]`)?.parentElement?.scrollIntoView({ block: 'nearest' });

/** @param {number} project @param {LiveItem} i @param {Open} ui */
function offBox(project, i, ui) {
  const close = () => {
    ui.off = null;
    drawLive();
    /** @type {HTMLElement | null} */ (document.querySelector(`[data-k="${ui.k}item-${i.ticket}"]`))?.focus();
  };
  const send = () => {
    if (!ui.words.trim()) return void (/** @type {HTMLElement | null} */ (document.querySelector(`[data-k="${ui.k}say-${i.ticket}"]`))?.focus());
    report(project, i, ui.words.trim(), ui);
  };
  const box = h('textarea', {
    rows: 2,
    maxlength: 10_000,
    placeholder: `What you saw. It goes to ${i.open ? `#${i.number}` : 'a new bug minion'}, naming this change.`,
    'data-draft': true, // a reload for a new version waits for it (unsentWork, core.js)
    'data-k': `${ui.k}say-${i.ticket}`,
    oninput: (/** @type {Event} */ e) => (ui.words = /** @type {HTMLTextAreaElement} */ (e.target).value),
    onkeydown: (/** @type {KeyboardEvent} */ e) => {
      if (e.key === 'Escape') close();
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send();
      else return;
      e.preventDefault();
      e.stopPropagation();
    },
  });
  box.value = ui.words;
  return h('div', {}, h('label', { class: 'live-off' }, "What's off?", box), h('div', { class: 'live-acts' }, press(`${ui.k}send-${i.ticket}`, 'small', send, ['Send']), press(`${ui.k}cancel-${i.ticket}`, 'small secondary', close, ['Cancel'])));
}

// ---------- its buttons ----------

/** Send a press behind what it already shows; what the server says is read once none is on its way. @param {number} project @param {{ sets?: string, label: string, apply: () => void, undo: () => void, send: () => Promise<unknown> }} a */
function act(project, { sets, label, apply, undo, send }) {
  const s = stateOf(project);
  return optimistic({
    key: `live-${project}`,
    sets,
    label,
    apply: () => {
      apply();
      drawLive();
    },
    undo: () => {
      undo();
      drawLive();
    },
    send: async () => {
      s.busy++;
      try {
        return await send();
      } finally {
        if (!--s.busy) void refreshLive(project);
      }
    },
  });
}

/** Got it: all it counts, opened or not. What waits behind Show stays. @param {number} project @param {State} s @param {LiveCard} card */
function gotIt(project, s, card) {
  const was = { card, open: s.open };
  const failed = card.failures.length;
  const line = /** @type {Clear} */ ({ id: -Date.now(), n: card.n, failed, at: Date.now(), pending: true });
  let back = false;
  /** @type {number | null} */ let id = null;
  void act(project, {
    label: 'clear what went live',
    apply: () => {
      s.open = false;
      s.card = { ...card, n: 0, more: 0, since: null, items: [], failures: [], clears: [line, ...card.clears] };
    },
    undo: () => Object.assign(s, was),
    send: async () => ({ clear: id } = await put(project, { got: card.top })),
  });
  toast(`Cleared ${cleared(line)}.`, {
    undo: {
      run: () => {
        back = true;
        void act(project, {
          label: 'put it back',
          apply: () => Object.assign(s, was, { open: false }),
          undo: () => (s.card = { ...card, n: 0, items: [], failures: [] }),
          // One queue per scheme, so the press has its answer by now; none, and nothing was cleared.
          send: async () => id && put(project, { undo: id }),
        });
      },
      live: () => !back,
    },
  });
}

/** Behind Show: take in what arrived while the card was open. @param {number} project @param {State} s */
async function showNew(project, s) {
  const card = await api(url(project)).catch(() => null);
  if (!card) return void toast("Couldn't read what just went live: try again in a moment", { tone: 'danger' });
  s.asked++;
  s.card = card;
  drawLive();
}

/** @param {number} project @param {LiveItem} i @param {LiveItem['mark']} next @param {Open} ui */
function mark(project, i, next, ui) {
  const was = i.mark;
  void act(project, {
    sets: `live-mark-${i.words}`,
    label: next ? 'keep that it works' : 'take that back',
    apply: () => {
      i.mark = next;
      if (next) ui.item = null;
    },
    undo: () => (i.mark = was),
    send: () => put(project, { words: i.words, mark: next?.is ?? null }),
  });
}

/** Your words to the minion that shipped it, or to a new bug minion once it has closed: your message either way, by the same routes as the message box. @param {number} project @param {LiveItem} i @param {string} words @param {Open} ui */
function report(project, i, words, ui) {
  const was = i.mark;
  const shipped = i.said.at(-1)?.words ?? i.title;
  const text = `Something's off with a change from #${i.number} that went live ("${shipped}"):\n\n${words}`;
  const sendId = crypto.randomUUID();
  /** @type {{ id: number, number: number | null, fresh: boolean } | null} */ let to = null; // kept over a Retry, so one report starts one minion
  void act(project, {
    label: 'send what you wrote',
    apply: () => {
      i.mark = { is: 'off', text: words, to: { ticket: i.ticket, number: i.open ? i.number : null, fresh: !i.open } };
      ui.item = ui.off = null;
    },
    undo: () => {
      i.mark = was;
      Object.assign(ui, { item: i.ticket, off: i.ticket, words });
    },
    send: async () => {
      if (!to) {
        // It may have closed since the card was read.
        const now = await api(`api/tickets/${i.ticket}`).catch(() => null);
        if (now ? now.ticket.status !== 'closed' : i.open) {
          await api(`api/tickets/${i.ticket}/messages`, { method: 'POST', body: { text, sendId } });
          to = { id: i.ticket, number: i.number, fresh: false };
        } else {
          const made = await api(`api/projects/${project}/tickets`, { method: 'POST', body: { title: `Something's off: ${shipped}`.slice(0, 110), message: text, properties: { type: 'bug' } } });
          to = { id: made.id, number: made.number, fresh: true };
        }
      }
      await put(project, { words: i.words, mark: 'off', text: words, to: to.id, fresh: to.fresh });
    },
  });
}

// ---------- the lines it leaves in the chat ----------

/** "6 deployments", or what a Got it with only failures cleared. @param {Clear} c */
const cleared = (c) => (c.n ? count(c.n, 'deployment') : count(c.failed, 'failed deployment'));

/** Put each cleared line among the chat's messages by its time, once the page reaches back that far. */
function drawCleared() {
  const log = document.getElementById('log');
  if (!log) return;
  const now = shown();
  const rows = /** @type {HTMLElement[]} */ ([...log.children].filter((el) => /** @type {HTMLElement} */ (el).dataset.at));
  const old = new Map([...log.querySelectorAll(':scope > .live-cleared')].map((el) => [/** @type {HTMLElement} */ (el).dataset.clear, /** @type {HTMLElement} */ (el)]));
  const from = openView().page?.more ? Number(rows[0]?.dataset.at ?? 0) : 0;
  for (const c of now?.card.clears ?? []) {
    if (c.at < from) continue;
    const el = old.get(String(c.id)) ?? h('div', { class: 'live-cleared', 'data-clear': c.id, 'data-cleared': c.at });
    old.delete(String(c.id));
    keep(el, () => el.replaceChildren(...clearedLine(/** @type {number} */ (now?.project), /** @type {State} */ (now?.s), c)));
    if (el.isConnected) continue;
    /** @type {Element | null | undefined} */ let after = rows.findLast((r) => Number(r.dataset.at) <= c.at);
    for (let next = after ? after.nextElementSibling : log.firstElementChild; next instanceof HTMLElement && Number(next.dataset.cleared) <= c.at; next = next.nextElementSibling) after = next;
    if (after) after.after(el);
    else log.prepend(el);
  }
  for (const el of old.values()) el.remove();
}

/** @param {number} project @param {State} s @param {Clear} c */
function clearedLine(project, s, c) {
  const past = s.past.get(c.id);
  const toggle = async () => {
    if (past) s.past.delete(c.id);
    else {
      s.past.set(c.id, { card: null, ui: shut(`c${c.id}-`) });
      void api(url(project, `?clear=${c.id}`)).then(
        (card) => {
          const p = s.past.get(c.id);
          if (p) p.card = card;
          drawLive();
          document.querySelector(`[data-clear="${c.id}"]`)?.scrollIntoView({ block: 'nearest' }); // it opens downwards, often under the box
        },
        () => {
          s.past.delete(c.id);
          drawLive();
          toast("Couldn't open what you cleared: try again in a moment", { tone: 'danger' });
        },
      );
    }
    drawLive();
  };
  return [
    press('cleared', 'live-more quiet', toggle, [`${past ? '▾' : '▸'} You cleared ${cleared(c)} · ${when(c.at)}`], { 'aria-expanded': String(!!past), disabled: c.pending }),
    past ? h('div', { class: 'live-past', 'aria-busy': past.card ? null : 'true' }, ...(past.card ? list(project, past.card, past.ui) : [h('span', { class: 'live-where' }, 'Opening…')])) : null,
  ].filter((x) => x !== null);
}

// ---------- its switch ----------

/** Members → Just for you: your own switch for this scheme's card. @param {{ id: number, name: string }} p */
export function liveCardRow(p) {
  const flip = h('button', { type: 'button', class: 'rules-switch live-switch', role: 'switch', 'aria-checked': 'false', 'aria-label': `What went live, in ${p.name}`, disabled: true });
  const chip = h('span', {});
  const is = (/** @type {boolean} */ on) => {
    flip.setAttribute('aria-checked', String(on));
    chip.replaceChildren(toneChip(on ? 'ok' : 'neutral', on ? 'On' : 'Off'));
  };
  const s = stateOf(p.id);
  const read = () =>
    api(url(p.id)).then(
      (card) => {
        s.card = card;
        is(card.on);
        flip.disabled = false;
      },
      () => setTimeout(() => flip.isConnected && read(), 5000),
    );
  void read();
  flip.onclick = () => {
    const on = flip.getAttribute('aria-checked') !== 'true';
    void act(p.id, { sets: `live-on-${p.id}`, label: `turn the card ${on ? 'on' : 'off'}`, apply: () => is(on), undo: () => is(!on), send: () => put(p.id, { on }) });
  };
  return settingsRow(
    { part: 'live-card', icon: 'bell', hue: 'done', title: 'What went live', summary: h('span', {}, chip, ' One line over your Taskmaster chat') },
    settingsHelp('Counts the deployments with a change from a minion you own, and lists what you can see and try.', 'Turned off and on again, it starts from that moment.'),
    flip,
  )[0];
}
