// Rename a minion from its right-click menu (#3242): a small box with the title it has now.
import { api, h, threadLabel } from './base.js';
import { drawTicket, ticketCopies } from './ticket-copies.js';
import { openDialog } from './ui/dialog.js';
import { optimistic } from './ui/optimistic.js';

/** @import { Ticket } from './types.js' */

/** @param {Ticket} t */
export function openRename(t) {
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
        if (title !== t.title) rename(t, title);
      },
    },
    box,
    h('button', { type: 'submit' }, 'Rename'),
  );
  const dialog = openDialog({ title: `Rename #${t.number ?? t.id}`, className: 'rename-dialog', body: form });
  box.select();
}

/** @param {Ticket} t @param {string} title */
function rename(t, title) {
  const was = t.title;
  /** @param {string} v */
  const show = (v) => {
    for (const x of ticketCopies(t.id, t)) x.title = v;
    drawTicket(t.id);
  };
  optimistic({
    sets: `title:${t.id}`,
    apply: () => show(title),
    send: () => api(`api/tickets/${t.id}`, { method: 'PATCH', body: { title } }),
    undo: () => t.title === title && show(was), // unless something else changed it since
    label: `rename ${threadLabel(t)}`,
  });
}
