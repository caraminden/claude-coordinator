// Orders → Ideas (#1150): the scheme's ideas ledger. Every idea a choices page showed with a Later option, and every
// handoff in the shared folder, as one row: its pick in the picker's words, its handoff and the minion that built it.
// Rows fill themselves (src/ideas.ts); a person can fix a status or a minion link by hand, and that sticks.
/** @import { Child } from './base.js' */
import { api, h, icon, view, pacificDate } from './base.js';
import { emptyCard, toneChip } from './look.js';
import { growList } from './growlist.js';
import { settingsRow, settingsTabs, settingsTitle } from './settings.js';
import { toast } from './ui/status.js';

/** @import { View } from './types.js' */
/** @typedef {'proposed' | 'picked' | 'later' | 'skipped' | 'started' | 'built' | 'declined'} IdeaStatus */
/** An idea as the ideas route sends it (src/ideas.ts's Idea, plus the page and minion links it draws): the fields this page reads. */
/** @typedef {{ id: number, title: string, card: string, page?: string, page_label?: string, page_href?: string, source_number: number | null, pick: string | null, pick_label: string | null, decided_by: string | null, decided_at: number | null, words: string | null, handoff: string | null, handoff_href?: string, minion?: { number: number, title?: string } | null, link_manual: number, status: IdeaStatus, status_manual: IdeaStatus | null, manual_by: string | null, manual_at: number | null }} IdeaRow */

const STATUSES = ['proposed', 'picked', 'later', 'skipped', 'started', 'built', 'declined'];
/** @type {Record<string, string>} */
const HUE = { proposed: 'accent', picked: 'running', later: 'waiting', skipped: 'held', started: 'teal', built: 'done', declined: 'held' };
/** @type {Record<string, string>} */
const TONE = { proposed: 'neutral', picked: 'info', later: 'warn', skipped: 'neutral', started: 'violet', built: 'ok', declined: 'danger' };
/** @typedef {{ ideas: IdeaRow[], counts: Record<string, number>, total: number, offset: number, matched: number }} IdeasPage */
const day = pacificDate;
/** @param {string} s */
const cap = (s) => s[0].toUpperCase() + s.slice(1);
let status = '';
/** @type {Set<number>} */
const openRows = new Set();

export function ideasPage() {
  const p = /** @type {View} */ (view).project;
  /** @type {IdeasPage | null} the last page read (src/list-page.ts) */
  let data = null;
  const meta = h('p', { class: 'meta' }, 'Reading the pages and handoffs…');
  const search = h('input', { type: 'search', placeholder: 'Search ideas', 'aria-label': 'Search ideas', oninput: () => searched() });
  const pick = h('div', { class: 'range-pick idea-status', role: 'group', 'aria-label': 'Which ideas' });
  const pinHead = h('h3', { class: 'settings-section', 'data-hue': 'waiting', hidden: true }, 'Later, waiting over two weeks');
  const allHead = h('h3', { class: 'settings-section', hidden: true }, 'All ideas');
  const empty = h('p', { class: 'muted', hidden: true }, 'No idea matches.');
  const none = h('div', { hidden: true }, emptyCard('No ideas yet', 'A choices page with Build it / Later / Cut bars, or a handoff in the shared folder, starts the ledger.', { mark: '·', hue: 'accent' }));
  /** The server searches and pages (12,800 ideas a year froze the tab for minutes, #3110). @param {boolean} pins */
  const from = (pins) => async (/** @type {import('./growlist.js').Asked} */ asked) => {
    const q = new URLSearchParams({ ...asked, q: search.value.trim(), ...(pins ? { waiting: '1' } : status ? { status } : {}) });
    const r = /** @type {IdeasPage} */ (await api(`api/projects/${p.id}/ideas?${q}`));
    return { items: r.ideas, total: r.matched, offset: r.offset, answer: r };
  };
  // The pinned rows grow on their button alone: the whole list is under them.
  const pinned = growList({ id: (/** @type {IdeaRow} */ r) => r.id, box: h('div', { class: 'settings-rows idea-pinned' }), row: (/** @type {IdeaRow} */ r) => row(r), read: from(true), auto: false });
  const list = growList({
    id: (/** @type {IdeaRow} */ r) => r.id,
    box: h('div', { class: 'settings-rows idea-list' }),
    row: (/** @type {IdeaRow} */ r) => row(r),
    read: from(false),
    onpage: (page) => {
      data = page.answer ?? null;
      if (gone()) return void read();
      drawPick();
    },
  });
  const words = () => search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  /** Both lists again for the search and status picked: rows here that can't match go at once, the server's answer follows. */
  const read = () => {
    clearTimeout(wait);
    const w = words();
    for (const l of [pinned, list])
      for (const { item: r, el } of l.rows) {
        const hay = `${r.title} ${r.card} ${r.words ?? ''} ${r.handoff ?? ''} ${r.decided_by ?? ''} ${r.pick_label ?? ''} ${r.minion ? `#${r.minion.number}` : ''} ${r.source_number ? `#${r.source_number}` : ''}`.toLowerCase();
        el.hidden = (l === list && !!status && r.status !== status) || !w.every((x) => hay.includes(x));
      }
    // Both show at once the first time, so the pinned rows don't push the list down as they come.
    list.el.hidden = !data;
    return Promise.all([pinned.load(), list.load()]).then(said, (err) => {
      list.el.hidden = !data;
      if (!data) meta.textContent = `Couldn't read the ideas: ${/** @type {Error} */ (err).message}`;
      else toast(`Couldn't read the ideas: ${/** @type {Error} */ (err).message}`, { action: { label: 'Retry', run: read } });
    });
  };
  /** The status picked has no ideas left (its last one moved away, or since the last visit): the filter goes back to all. */
  const gone = () => {
    if (!status || !data || data.counts[status]) return false;
    status = '';
    return true;
  };
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let wait;
  const searched = () => {
    clearTimeout(wait);
    wait = setTimeout(read, 200);
  };

  /** @param {IdeaRow} r @param {Record<string, unknown>} body @param {() => void} undo @returns {Promise<void>} */
  const save = (r, body, undo) =>
    api(`api/projects/${p.id}/ideas/${r.id}`, { method: 'POST', body }).then(
      (res) => {
        replace(res.idea);
      },
      (err) => {
        undo();
        toast(`Couldn't save ${r.card}: ${/** @type {Error} */ (err).message}`, { action: { label: 'Retry', run: () => save(r, body, undo) } });
      },
    );

  /** Swap one idea in place after a save, keeping its row open; only its own row is built again: a number being typed in another keeps its field (WP6, #1858). */
  /** @param {IdeaRow} idea */
  const replace = (idea) => {
    const d = /** @type {NonNullable<typeof data>} */ (data);
    const was = [...list.rows, ...pinned.rows].find((x) => x.item.id === idea.id)?.item.status;
    if (was && was !== idea.status) {
      d.counts[was]--;
      d.counts[idea.status] = (d.counts[idea.status] ?? 0) + 1;
    }
    /** @param {IdeaRow} x */
    const is = (x) => x.id === idea.id;
    if (gone()) {
      drawPick();
      return void read();
    }
    const moved = !!was && was !== idea.status;
    if (idea.status !== 'later') {
      if (pinned.rows.some((x) => is(x.item))) pinned.remove(is);
    } else if (pinned.rows.some((x) => is(x.item))) pinned.replace(is, idea);
    else if (moved) again(pinned); // back among the ones waiting, if it is old enough: the server says
    if (!status || (status === idea.status && !moved)) list.replace(is, idea);
    else if (was === status && moved) list.remove(is);
    else if (idea.status === status && moved) again(list); // changed in the pinned rows, it joins the list under them
    drawPick();
    said();
  };

  /** @param {IdeaRow} r */
  const row = (r) => {
    const statusPick = h(
      'select',
      {
        'aria-label': `Status of ${r.card}`,
        onchange: () => {
          const was = r.status_manual;
          const next = /** @type {IdeaStatus | null} */ (statusPick.value || null);
          chip.textContent = cap(next ?? r.status);
          chip.dataset.tone = TONE[next ?? r.status];
          save(r, { status: next }, () => {
            statusPick.value = was ?? '';
            chip.textContent = cap(r.status);
            chip.dataset.tone = TONE[r.status];
          });
        },
      },
      h('option', { value: '' }, `Automatic (${r.status_manual ? 'from the pick and minion' : r.status})`),
      STATUSES.map((s) => h('option', { value: s, selected: r.status_manual === s }, cap(s))),
    );
    const minionIn = h('input', { type: 'text', inputmode: 'numeric', placeholder: '#N', 'aria-label': `Minion for ${r.card}`, value: r.minion ? `#${r.minion.number}` : '', size: 6 });
    /** @param {'set' | 'auto' | null} ticket */
    const link = (ticket) => (/** @type {Event} */ ev) => {
      ev.preventDefault();
      const n = ticket === 'set' ? Number(minionIn.value.replace(/^#/, '')) : ticket;
      if (ticket === 'set' && !(Number(n) > 0)) {
        toast('Type a minion number, like #1150');
        return;
      }
      const was = minionIn.value;
      if (ticket === null) minionIn.value = '';
      save(r, { ticket: n }, () => {
        minionIn.value = was;
      });
    };
    const chip = toneChip(TONE[r.status], cap(r.status));
    const who = r.decided_by ? `${r.pick_label ?? r.pick ?? 'Picked'} · ${r.decided_by}, ${day(r.decided_at)}` : r.handoff ? 'Handoff written, no pick on a page' : 'Not picked yet';
    const summary = `${who}${r.minion ? ` · #${r.minion.number}` : ''}${r.status_manual ? ' · set by hand' : ''}`;
    /** @type {Child[]} */
    const body = [
      r.words ? h('blockquote', { class: 'decision-quote' }, `“${r.words}”`) : '',
      h(
        'p',
        { class: 'small idea-links' },
        r.page_label ? ['Page: ', r.page_href ? h('a', { href: r.page_href }, r.page_label) : r.page_label, r.page ? ` (card ${r.card})` : ''] : '',
        r.source_number ? [r.page_label ? ' · ' : '', 'From ', h('a', { href: `#/p/${p.id}/t/${r.source_number}` }, `#${r.source_number}`)] : '',
        r.handoff ? [' · Handoff: ', r.handoff_href ? h('a', { href: r.handoff_href }, r.handoff) : `${r.handoff} (gone)`] : '',
        r.minion ? [' · Built by ', h('a', { href: `#/p/${p.id}/t/${r.minion.number}` }, `#${r.minion.number}${r.minion.title ? ` ${r.minion.title}` : ''}`)] : '',
      ),
      h(
        'div',
        { class: 'row idea-edit' },
        h('label', { class: 'small' }, 'Status ', statusPick),
        h('label', { class: 'small' }, 'Minion ', minionIn),
        h('button', { type: 'button', class: 'secondary', onclick: link('set') }, 'Link'),
        r.minion ? h('button', { type: 'button', class: 'secondary', onclick: link(null) }, 'Unlink') : '',
        r.link_manual ? h('button', { type: 'button', class: 'secondary', onclick: link('auto'), title: 'Go back to the minion started from its handoff' }, 'Automatic') : '',
      ),
      r.status_manual ? h('p', { class: 'small muted' }, `Status set by ${r.manual_by}, ${day(r.manual_at)}.`) : '',
    ];
    const [el] = settingsRow({ icon: r.handoff ? 'doc' : 'check', hue: HUE[r.status], title: h('span', {}, chip, ' ', r.title), summary, open: openRows.has(r.id) }, ...body);
    el.addEventListener('toggle', () => openRows[el.open ? 'add' : 'delete'](r.id));
    return el;
  };

  /** @param {typeof list} l */
  const again = (l) => void l.load().then(said, (err) => toast(`Couldn't read the ideas: ${/** @type {Error} */ (err).message}`, { action: { label: 'Retry', run: () => again(l) } }));

  /** What the lists hold, over them. */
  const said = () => {
    if (!data) return;
    list.el.hidden = false;
    const shown = list.total();
    pinHead.hidden = !pinned.rows.length;
    allHead.hidden = pinHead.hidden;
    empty.hidden = shown > 0 || !data.total;
    none.hidden = data.total > 0;
    meta.textContent = data.total ? `${words().length || status ? `${shown} of ` : ''}${data.total} idea${data.total === 1 ? '' : 's'} · from choices pages with a Later option and the handoffs folder · noted picks also show in Decisions` : '';
  };

  const drawPick = () => {
    const d = /** @type {NonNullable<typeof data>} */ (data);
    const { counts } = d;
    const keys = ['', ...STATUSES.filter((s) => counts[s])];
    const label = (/** @type {string} */ key) => (key ? `${cap(key)} ${counts[key]}` : `All ${d.total}`);
    // The same buttons stay, so the one just pressed keeps the keyboard's focus.
    if ([...pick.children].map((b) => /** @type {HTMLElement} */ (b).dataset.status).join() !== keys.join()) {
      const at = /** @type {HTMLElement | null} */ (document.activeElement?.closest?.('.ideas-main [data-status]') ?? null)?.dataset.status;
      pick.replaceChildren(
        ...keys.map((key) =>
          h('button', {
            type: 'button',
            'data-status': key,
            onclick: () => {
              status = key;
              pressed();
              read();
            },
          }),
        ),
      );
      if (at != null)
        [...pick.children]
          .map((b) => /** @type {HTMLElement} */ (b))
          .find((b) => b.dataset.status === at)
          ?.focus();
    }
    [...pick.children].forEach((b, i) => {
      b.textContent = label(keys[i]);
    });
    pressed();
  };
  const pressed = () => {
    for (const b of pick.children) b.setAttribute('aria-pressed', String(/** @type {HTMLElement} */ (b).dataset.status === status));
  };

  read();

  return h(
    'section',
    { class: 'artifacts-main people-main decisions-main ideas-main' },
    h('div', { class: 'ticket-head' }, h('div', { class: 'row' }, ...settingsTitle(), h('span', { class: 'spacer' }), h('a', { class: 'close-view', href: `#/p/${/** @type {View} */ (view).projectId}`, title: 'Back to the Taskmaster', 'aria-label': 'Close' }, icon('close'))), settingsTabs(), meta),
    h('div', { class: 'row decision-tools' }, search, h('a', { href: `#/p/${p.id}/decisions`, class: 'small' }, 'Decisions')),
    pick,
    pinHead,
    pinned.el,
    allHead,
    list.el,
    empty,
    none,
  );
}
