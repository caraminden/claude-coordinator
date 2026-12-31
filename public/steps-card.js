// A steps card (#2847, ask_steps): a test a person does by hand. The step to do now is open, the rest folded. Worked ticks
// it and opens the next; Something's off takes words and pictures and closes the card (src/routes/steps.ts).
/**
 * @import { CardStep, StepResult } from './types.js'
 * @import { CardAttachments } from './attachments.js'
 * @import { QCard, Settled } from './cards.js'
 * @typedef {{ worked?: StepResult, off?: StepResult }} Mark
 * @typedef {{ atts: CardAttachments, note: string, open: boolean }} Draft
 */
import { api, fileHref, fileKind, fileUrl, h, me, openView } from './base.js';
import { DRAFT, dismissButton, keepToCopy, whoLine } from './cards.js';
import { cardAttachments, loadDraft, saveDraft } from './composer.js';
import { markdown, threadRefs } from './core.js';
import { answerNow } from './inbox.js';
import { pastedFiles } from './paste.js';
import { adoptTicket } from './thread-head.js';
import { optimistic } from './ui/optimistic.js';

// What is typed or pasted on a step and not sent, by card and step: switching chats rebuilds the card, and this stays. Only a
// step holding something is kept, since each one's strip holds its whole card (#1760).
/** @type {Map<string, Draft>} */
const drafts = new Map();
/** @param {Draft} d */
const holds = (d) => !!(d.note.trim() || d.atts.items.length || d.atts.working);
/** Whether a step holds words or pictures nobody has sent: a reload would lose them. */
export const unsentSteps = () => [...drafts.values()].some(holds);

/** How a finished card reads in one line. @param {{ of: number, off?: number }} s */
export const stepsSaid = (s) => (s.off ? `something's off at step ${s.off} of ${s.of}` : s.of === 1 ? 'the step worked' : `all ${s.of} steps worked`);

/** @param {number} ticketId @param {QCard} card @param {{ at?: number }} opts */
export function stepsCard(ticketId, card, opts) {
  const steps = /** @type {NonNullable<QCard['steps']>} */ (card.steps);
  const list = steps.list.map((s) => ({ ...s }));
  const head = whoLine('asks', card, opts);
  /** @type {Settled | null} */
  let settled = card.settled ?? null;
  let shut = !!settled;
  // Steps the server has marked: a failed send of ours leaves those as they are.
  const confirmed = new Set(list.flatMap((s, i) => (s.worked || s.off ? [i] : [])));
  const now = () => list.findIndex((s) => !s.worked);
  /** @param {number} i */
  const key = (i) => `${card.id}:${i}`;

  /** @type {Map<number, Draft>} */
  const mine = new Map();
  /** @param {number} i @returns {Draft} */
  const draftOf = (i) => {
    let d = mine.get(i) ?? drafts.get(key(i));
    if (!d) {
      const atts = cardAttachments(ticketId, () => atts.onChange?.());
      const note = /** @type {string} */ (loadDraft(DRAFT + key(i)) ?? ''); // from before a reload
      d = { atts, note, open: !!note };
    }
    mine.set(i, d);
    return d;
  };
  /** @param {number} i */
  const keep = (i) => {
    const d = draftOf(i);
    if (!confirmed.has(i) && holds(d)) drafts.set(key(i), d);
    else drafts.delete(key(i));
  };

  const pill = h('span', { class: 'steps-pill', 'aria-live': 'polite' });
  const fill = h('i', {});
  const bar = h('div', { class: 'steps-bar', role: 'progressbar', 'aria-label': 'Steps done', 'aria-valuemin': '0', 'aria-valuemax': String(list.length) }, fill);
  const rows = h('ol', { class: 'steps-list' });
  const status = h('span', { class: 'muted', role: 'status' });
  const names = (steps.unblocks ?? []).map((n) => `#${n}`);
  const waits = names.length ? `${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]} ${names.length > 1 ? 'start' : 'starts'} after this.` : '';

  /** What a step says: its words, its picture, what should happen. @param {CardStep} s */
  const says = (s) => {
    const src = s.image && fileUrl(ticketId, s.image);
    return [
      markdown(s.do, ticketId),
      src
        ? h('a', { class: 'cstep-shot', href: fileHref(ticketId, /** @type {string} */ (s.image)) }, fileKind(/** @type {string} */ (s.image)) === 'video' ? h('video', { src, controls: true, muted: true, playsinline: true, preload: 'metadata' }) : h('img', { src, alt: `Picture for “${s.title}”`, loading: 'lazy' }))
        : '',
      h('div', { class: 'cstep-see' }, h('span', { class: 'cstep-see-head' }, 'You should see: '), markdown(s.see, ticketId)),
    ];
  };
  /** What came back on a step. @param {StepResult} r */
  const cameBack = (r) => [
    r.note ? h('p', { class: 'cstep-note' }, r.note) : '',
    r.images?.length
      ? h(
          'div',
          { class: 'cstep-pics' },
          r.images.map((name) => {
            const src = `api/tickets/${ticketId}/images/${encodeURIComponent(name)}`;
            return h('a', { href: src, target: '_blank', rel: 'noopener' }, h('img', { src, alt: `Picture from ${r.by}`, loading: 'lazy' }));
          }),
        )
      : '',
    r.files?.length ? h('div', { class: 'muted' }, `Attached: ${r.files.map((f) => f.name).join(', ')}`) : '',
  ];

  /** The open step. @param {CardStep} s @param {number} i */
  const openStep = (s, i) => {
    const d = draftOf(i);
    const picker = h('input', { type: 'file', multiple: true, hidden: true });
    picker.addEventListener('change', () => {
      d.atts.add([.../** @type {FileList} */ (picker.files)]);
      picker.value = '';
    });
    const add = h('button', { type: 'button', class: 'cstep-add', onclick: () => picker.click() }, 'Paste, drop or choose a screenshot (optional)');
    const worked = h('button', { type: 'button', class: 'small cstep-worked', onclick: () => send(i, true) }, 'Worked');
    const off = h('button', { type: 'button', class: 'small secondary cstep-off', 'aria-expanded': String(d.open) }, "Something's off");
    const note = h('textarea', { class: 'cstep-words', rows: 3, placeholder: 'What happened instead?', 'aria-label': 'What happened instead?', maxlength: 10000 });
    note.value = d.note;
    const tell = h('button', { type: 'button', class: 'small', onclick: () => send(i, false) }, 'Send');
    const box = h('div', { class: 'cstep-box' }, note, h('div', { class: 'row' }, h('span', { class: 'muted' }, 'Goes to your Minion right away'), h('span', { class: 'spacer' }), tell));
    const refresh = () => {
      keep(i);
      box.hidden = !d.open;
      off.setAttribute('aria-expanded', String(d.open));
      worked.classList.toggle('secondary', d.open); // Send is the one to press then
      worked.disabled = d.atts.working;
      tell.disabled = d.atts.working || !(d.note.trim() || d.atts.items.length);
    };
    // The strip's last word comes while it still counts as busy, so the buttons wait for it to say it's done.
    d.atts.onChange = () => {
      refresh();
      if (d.atts.working) d.atts.whenIdle(refresh);
    };
    off.addEventListener('click', () => {
      d.open = !d.open;
      refresh();
      if (d.open) note.focus();
    });
    note.addEventListener('input', () => {
      d.note = note.value;
      saveDraft(DRAFT + key(i), d.note.trim() ? d.note : null);
      refresh();
    });
    d.atts.onChange();
    const el = h(
      'li',
      { class: 'cstep now', 'aria-current': 'step', tabindex: '-1' },
      h('span', { class: 'cstep-n', 'aria-hidden': 'true' }, String(i + 1)),
      h(
        'div',
        { class: 'cstep-body' },
        h('div', { class: 'cstep-title' }, s.title),
        steps.changed && i === firstOpen ? h('div', { class: 'cui-notice', 'data-tone': 'info' }, h('b', {}, 'Changed since last time: '), steps.changed) : '',
        says(s),
        add,
        picker,
        d.atts.el,
        h('div', { class: 'row cstep-acts' }, worked, off),
        box,
      ),
    );
    el.addEventListener('paste', (e) => {
      const files = pastedFiles(/** @type {DataTransfer} */ (e.clipboardData));
      if (!files.length) return;
      e.preventDefault();
      d.atts.add(files);
    });
    el.addEventListener('dragover', (e) => {
      if (/** @type {DataTransfer} */ (e.dataTransfer).types.includes('Files')) e.preventDefault();
    });
    el.addEventListener('drop', (e) => {
      const dropped = /** @type {DataTransfer} */ (e.dataTransfer).files;
      if (!dropped.length) return;
      e.preventDefault();
      d.atts.add(dropped);
    });
    return el;
  };

  /** @param {number} i */
  const row = (i) => {
    const s = list[i];
    if (!shut && i === now() && !s.off) return openStep(s, i);
    const r = s.off ?? s.worked;
    const state = s.off ? 'off' : s.worked ? 'ok' : 'next';
    const said = s.off ? "Something's off" : s.worked ? 'Worked' : 'Not done yet';
    return h('li', { class: `cstep ${state}` }, h('span', { class: 'cstep-n', role: 'img', 'aria-label': said }, s.off ? '!' : s.worked ? '✓' : String(i + 1)), h('details', { class: 'cstep-body', open: !!s.off }, h('summary', {}, h('span', { class: 'cstep-title' }, s.title)), says(s), r ? cameBack(r) : ''));
  };
  const progress = () => {
    const done = list.filter((s) => s.worked).length;
    const off = list.findIndex((s) => s.off);
    pill.textContent = off >= 0 ? `Stopped at step ${off + 1}` : `${done} of ${list.length} done`;
    fill.style.width = `${(100 * done) / list.length}%`;
    bar.setAttribute('aria-valuenow', String(done));
    el.classList.toggle('answered', shut);
    dismiss.hidden = shut;
    const by = settled?.by ?? list.find((s) => s.off)?.off?.by ?? list.at(-1)?.worked?.by;
    const said = !shut ? '' : off >= 0 ? `${by === me ? 'Sent' : `${by} sent it`}. Your Minion is looking at step ${off + 1}, and asks again once it's fixed.` : done === list.length ? 'Everything worked. Your Minion has the results.' : settled?.dismissed ? `Dismissed by ${settled.by}` : 'Settled in the chat';
    status.textContent = said;
    if (shut) head.done(off >= 0 ? `trouble at step ${off + 1}` : done === list.length ? `done by ${by}` : settled?.dismissed ? `dismissed by ${settled.by}` : 'settled in the chat');
  };
  /** Redraw the steps `from` on; the ones before keep what a person has open in them. */
  const draw = (from = 0) => {
    for (let i = from; i < list.length; i++) {
      const was = rows.children[i];
      if (was) was.replaceWith(row(i));
      else rows.append(row(i));
    }
    progress();
  };

  /** @param {number} i @param {boolean} worked */
  const send = (i, worked) => {
    const d = draftOf(i);
    if (shut || i !== now() || d.atts.working) return;
    const images = d.atts.items.filter((x) => x.data).map(({ mediaType, data }) => ({ mediaType, data }));
    const files = d.atts.items.filter((x) => x.upload?.name).map(({ upload }) => upload);
    const note = worked ? '' : d.note.trim();
    const ends = !worked || i === list.length - 1;
    let unanswer = () => {}; // #1409: the lists drop it at the click
    optimistic({
      key: `card:${card.id}`,
      apply: () => {
        list[i][worked ? 'worked' : 'off'] = { by: me ?? '', at: Date.now(), ...(note ? { note } : {}) };
        if (ends) {
          shut = true;
          unanswer = answerNow(ticketId, card.id);
        }
        draw(i);
        /** @type {HTMLElement | null} */ (rows.querySelector('.cstep.now'))?.focus({ preventScroll: true });
      },
      send: () => api(`api/tickets/${ticketId}/step`, { method: 'POST', body: { cardId: card.id, step: i, ...(worked ? { worked: true } : { note }), ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) } }),
      undo: () => {
        if (!confirmed.has(i)) delete list[i][worked ? 'worked' : 'off'];
        if (ends && !settled) {
          shut = false;
          unanswer();
        }
        draw(i);
      },
      label: worked ? `tick “${list[i].title}”` : 'send what went wrong',
    }).then(
      (ticket) => {
        drafts.delete(key(i));
        saveDraft(DRAFT + key(i), null);
        adoptTicket(ticketId, ticket);
      },
      () => {},
    ); // a failure already said so in its toast, and the step keeps its words and pictures
  };

  const dismiss = dismissButton(
    ticketId,
    card,
    () => {
      shut = true;
      settled = { by: me ?? '', dismissed: true };
      draw();
    },
    () => {
      shut = false;
      settled = null;
      draw();
    },
  );
  // Words typed on a step someone has marked since, or on a card that closed, have nowhere left to go: dropped, and
  // shown to copy unless it was my own doing.
  /** @param {number} i */
  const drop = (i) => {
    const note = String(drafts.get(key(i))?.note ?? loadDraft(DRAFT + key(i)) ?? '').trim();
    drafts.delete(key(i));
    saveDraft(DRAFT + key(i), null);
    const mark = list[i].off ?? list[i].worked;
    if (note && (mark?.by ?? settled?.by) !== me && note !== list[i].off?.note) keepToCopy(el, card.id, [note]);
  };
  const forget = () => list.forEach((_, i) => (shut || confirmed.has(i)) && drop(i));
  const firstOpen = now();
  const el = h(
    'div',
    { class: 'qcard steps' },
    head.el,
    h('div', { class: 'steps-head' }, h('div', {}, h('div', { class: 'qtitle' }, steps.title), h('div', { class: 'desc' }, steps.why), waits ? h('div', { class: 'desc' }, threadRefs(waits)) : ''), pill),
    bar,
    rows,
    h('div', { class: 'row' }, status, h('span', { class: 'spacer' }), dismiss),
  );
  const handle = {
    el,
    /** The server's word on step `i`, ours or someone else's. @param {number} i @param {CardStep} mark */
    markStep(i, mark) {
      if (!list[i] || confirmed.has(i)) return;
      confirmed.add(i);
      const known = !!(mark.off ? list[i].off : list[i].worked); // ours, already drawn: only its own row changes, so what they type on the next stays
      delete list[i].off;
      delete list[i].worked;
      Object.assign(list[i], mark.off ? { off: mark.off } : { worked: mark.worked });
      drop(i);
      if (known) rows.children[i].replaceWith(row(i));
      else draw(i);
      progress();
    },
    markSettled(/** @type {Settled | null | undefined} */ s) {
      settled = s ?? {};
      shut = true;
      forget();
      draw();
    },
  };
  openView().cards.set(card.id, handle);
  keepToCopy(el, card.id, []);
  forget();
  draw();
  return el;
}
