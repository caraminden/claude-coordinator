// Rename a minion from its right-click menu (#3242): a small box with the title it has now.
import { api, h, threadLabel, view } from './base.js';
import { renderSidebar } from './sidebar.js';
import { renderTicketHead } from './thread-head.js';
import { openDialog } from './ui/dialog.js';
import { optimistic } from './ui/optimistic.js';

/** @import { Ticket } from './types.js' */

/** @param {Ticket} t @param {() => void} [redraw] the page's own list, when it isn't the sidebar's */
export function openRename(t, redraw) {
  const box = h('input', { type: 'text', value: t.title ?? '', maxlength: '120', required: true, 'aria-label': 'Title', autocomplete: 'off' });
  const form = h(
    'form',
    {
      class: 'rename-minion',
      onsubmit: (/** @type {Event} */ e) => {
        e.preventDefault();
        const title = box.value.trim();
        if (!title) return;
        dialog.close();
        if (title !== t.title) rename(t, title, redraw);
      },
    },
    box,
    h('button', { type: 'submit' }, 'Rename'),
  );
  const dialog = openDialog({ title: `Rename ${threadLabel(t)}`, className: 'rename-dialog', body: form });
  box.select();
}

/** @param {Ticket} t @param {string} title @param {() => void} [redraw] */
function rename(t, title, redraw) {
  const was = t.title;
  /** @param {string} v */
  const show = (v) => {
    for (const x of new Set([t, view?.tickets?.get(t.id), view?.ticket])) if (x?.id === t.id) x.title = v;
    renderSidebar();
    if (view?.id === t.id) renderTicketHead();
    redraw?.();
  };
  optimistic({
    sets: `title:${t.id}`,
    apply: () => show(title),
    send: () => api(`api/tickets/${t.id}`, { method: 'PATCH', body: { title } }),
    undo: () => t.title === title && show(was), // unless something else changed it since
    label: `rename ${threadLabel(t)}`,
  });
}
