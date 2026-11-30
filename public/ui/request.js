// Citadel UI: the request frame, the one frame every contraption's request page wears (#2461; Cara, 2026-11-29,
// picked "A shared frame every app uses" on #2455's choices page). A minion asks an app for data with
// contraption_request; when it needs a person, the app's 202 names a page of its own, and that page draws this:
// who asks and why, the app's line and steps, the app's own middle (a slot it fills), Can't do it and Send, then
// "Sent to #1046 · 4:12 PM PST" with Back to Citadel, or "Answered in Citadel" / "Cancelled" once it ended
// elsewhere. requestList() is the app's requests list, with the empty state people see when nothing waits.
// Served to apps as /apps/_citadel/ui/request.js (types: request.d.ts beside it); its look is base.css's
// cui-request. Docs: kit/skills/contraption-ui/references/request.md.
//
// Standalone like every file in public/ui/: imports only from ui/, no inline styles, cui-* classes; its exports
// are an API apps depend on (test/ui-contract.test.ts). Add, never rename.

import { emptyState } from './state.js';
import { steadyLabel, toast } from './status.js';

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {string | null} [cls]
 * @param {string | null} [text]
 * @returns {HTMLElementTagNameMap[K]}
 */
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

/** @param {string} label @param {string} [cls] */
const button = (label, cls = '') => {
  const b = el('button', `cui-btn ${cls}`.trim(), label);
  b.type = 'button';
  return b;
};

const PACIFIC = 'America/Los_Angeles'; // pacific-ok: ui/ is standalone (apps load it alone), so it can't import public/base.js
const dayOf = new Intl.DateTimeFormat('en-US', { timeZone: PACIFIC, year: 'numeric', month: 'numeric', day: 'numeric' });
const clockOf = new Intl.DateTimeFormat('en-US', { timeZone: PACIFIC, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
const dateOf = new Intl.DateTimeFormat('en-US', { timeZone: PACIFIC, month: 'short', day: 'numeric' });

/**
 * A time as people read it in Citadel: Pacific, labelled ("4:12 PM PST"), with the day ("Nov 28, 4:12 PM PST")
 * when it isn't today.
 * @param {Date | string | number | undefined} at
 */
function pacific(at) {
  const d = at == null ? new Date() : new Date(at);
  if (Number.isNaN(d.getTime())) return '';
  const clock = clockOf.format(d);
  return dayOf.format(d) === dayOf.format(new Date()) ? clock : `${dateOf.format(d)}, ${clock}`;
}

/**
 * `text` into `box` with each http(s) URL a link (a new tab), built from text nodes so the text stays text.
 * @param {HTMLElement} box @param {string} text
 */
function linked(box, text) {
  for (const [i, part] of text.split(/(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]'])/).entries()) {
    if (i % 2 === 0) {
      if (part) box.append(part);
      continue;
    }
    const a = el('a', null, part);
    a.href = part;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    box.append(a);
  }
  return box;
}

/** @param {import('./request.js').Request} r */
const minionName = (r) => (r.from?.minion != null ? `#${r.from.minion}` : 'the minion');

/**
 * The minion that asks, as a link to its chat in Citadel's own window (target _top: the page sits in Citadel's
 * frame), or plain text when `link` is false or the request names no minion.
 * @param {import('./request.js').Request} r
 * @param {boolean} link
 */
function minionPart(r, link) {
  const f = r.from ?? {};
  const name = f.minion != null ? `#${f.minion}${f.title ? ` ${f.title}` : ''}` : `a minion${f.scheme ? ` in ${f.scheme}` : ''}`;
  if (!link || !f.link || f.minion == null) return el('b', 'cui-request-minion', name);
  const a = el('a', 'cui-request-minion', name);
  a.href = f.link;
  a.target = '_top';
  return a;
}

/**
 * Who the request is for, as the header reads it: an "anyone" request nobody has claimed is for anyone.
 * @param {import('./request.js').Request} r */
const forWhom = (r) => (r.asked === 'anyone' && !r.claimed_by ? 'for anyone' : 'for you');

/**
 * The request page's frame: section.cui-request with a header (who asks, for whom), a body (the why, the app's
 * line and steps, `slot` for the app's own middle, the end line) and a footer (Can't do it and Send, or Back to
 * Citadel). Its data-state says where it stands: ask, sending, declining, sent, declined, answered, cancelled or taken.
 * @type {typeof import('./request.js').requestFrame}
 */
export function requestFrame(opts) {
  const { onSend, onDecline, onClaim, sendLabel = 'Send', icon, linkMinion = true } = opts;
  let r = opts.request;
  const box = el('section', 'cui-request');
  const head = el('header', 'cui-request-head');
  const body = el('div', 'cui-request-body');
  const why = el('p', 'cui-request-why');
  const says = el('h2', 'cui-request-says');
  const steps = el('ol', 'cui-request-steps');
  const slot = el('div', 'cui-request-slot');
  const end = el('div', 'cui-request-end');
  end.setAttribute('role', 'status');
  const foot = el('footer', 'cui-request-foot');
  body.append(why, says, steps, slot, end);
  box.append(head, body, foot);

  // The footer's three faces: the ask's two buttons, the reason form for Can't do it, and Back to Citadel.
  const no = button("Can't do it", 'cui-ghost');
  const send = button('', 'cui-primary');
  const sendText = steadyLabel(send, { idle: sendLabel, busy: 'Sending…' });
  const reason = el('form', 'cui-request-reason');
  const reasonIn = el('input', 'cui-input');
  reasonIn.maxLength = 200;
  reasonIn.required = true;
  const reasonBack = button('Back', 'cui-ghost');
  const reasonGo = el('button', 'cui-btn cui-primary');
  reasonGo.type = 'submit';
  reason.append(reasonIn, reasonBack, reasonGo);
  const back = el('a', 'cui-btn');
  back.textContent = 'Back to Citadel';
  back.target = '_top';

  let state = 'ask';
  let ready = opts.ready ?? true;
  /** @type {string | undefined} */
  let endText;
  /** @type {string | undefined} */
  let endWhat;

  function drawHead() {
    head.replaceChildren();
    if (icon) {
      const img = el('img', 'cui-request-icon');
      img.src = icon;
      img.alt = '';
      head.append(img);
    }
    const line = el('span', 'cui-request-from');
    line.append('Asked by ', minionPart(r, linkMinion), ' · ', el('span', 'cui-request-for', forWhom(r)));
    head.append(line);
    why.textContent = r.why ?? '';
    why.hidden = !r.why;
    says.textContent = r.says ?? r.title ?? '';
    steps.replaceChildren(...(r.steps ?? []).map((s) => el('li', null, s)));
    const m = minionName(r);
    reasonIn.placeholder = `Why not? ${m} reads this`;
    reasonIn.setAttribute('aria-label', `Why you can't do it (${m} reads this)`);
    reasonGo.textContent = `Tell ${m}`;
    if (r.from?.link) back.href = r.from.link;
    else back.removeAttribute('href');
  }

  function draw() {
    box.dataset.state = state;
    const open = state === 'ask' || state === 'sending' || state === 'declining';
    says.hidden = !open || !says.textContent;
    steps.hidden = !open || !steps.childElementCount;
    slot.hidden = !open;
    end.hidden = open;
    end.replaceChildren();
    if (!open) {
      const chip = el('span', 'cui-chip', endText ?? '');
      chip.dataset.tone = state === 'sent' ? 'ok' : state === 'declined' ? 'warn' : 'neutral';
      end.append(chip);
      if (endWhat) end.append(linked(el('span', 'cui-request-what'), endWhat));
    }
    sendText.set(state === 'sending' ? 'busy' : 'idle');
    send.disabled = !ready || state === 'sending';
    no.disabled = state === 'sending';
    if (state === 'declining') foot.replaceChildren(reason);
    else if (open) foot.replaceChildren(no, send);
    else foot.replaceChildren(back);
    foot.hidden = !open && !back.hasAttribute('href');
  }

  /**
   * The end line: `kind` is the data-state, `text` overrides its words (an answer whose source the page doesn't know,
   * a failed request, someone else on it).
   * @param {string} kind @param {{ at?: Date | string | number; what?: string; reason?: string }} [info] @param {string} [text]
   */
  function finish(kind, info = {}, text) {
    state = kind;
    endWhat = kind === 'declined' ? info.reason : info.what; // the reason sits beside the chip, its links live
    const m = minionName(r);
    endText = text ?? (kind === 'sent' ? `Sent to ${m} · ${pacific(info.at)}` : kind === 'declined' ? `Told ${m} you can't` : kind === 'answered' ? 'Answered in Citadel' : 'Cancelled');
    draw();
  }

  async function doSend() {
    if (state !== 'ask' || !ready || !onSend) return;
    state = 'sending';
    draw();
    try {
      const got = await onSend();
      if (state !== 'sending') return; // ended elsewhere meanwhile
      finish('sent', got ?? {});
    } catch (err) {
      if (state !== 'sending') return;
      state = 'ask';
      draw();
      toast(`Couldn't send to ${minionName(r)}: ${err instanceof Error ? err.message : String(err)}`, { tone: 'danger', action: { label: 'Retry', run: () => void doSend() } });
    }
  }

  /** @param {string} text */
  async function doDecline(text) {
    // A Retry pressed after the page moved on (a send under way, an end from Citadel) does nothing.
    if (!onDecline || (state !== 'ask' && state !== 'declining')) return;
    // Shown at once; a failure puts the ask back with a Retry.
    finish('declined', { reason: text });
    try {
      await onDecline(text);
    } catch (err) {
      if (/** @type {string} */ (state) !== 'declined') return; // finish() and the page's clicks change it meanwhile
      state = 'ask';
      draw();
      toast(`Couldn't tell ${minionName(r)}: ${err instanceof Error ? err.message : String(err)}`, { tone: 'danger', action: { label: 'Retry', run: () => void doDecline(text) } });
    }
  }

  send.addEventListener('click', () => void doSend());
  no.addEventListener('click', () => {
    state = 'declining';
    draw();
    reasonIn.focus();
  });
  reasonBack.addEventListener('click', () => {
    state = 'ask';
    draw();
    no.focus();
  });
  reason.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    reasonBack.click();
  });
  reason.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = reasonIn.value.trim();
    if (text) void doDecline(text);
  });
  no.hidden = !onDecline;
  send.hidden = !onSend;

  drawHead();
  // A request that ended before the page drew it opens on its end line.
  const s = r.status;
  // Answered with no word on where: the app calls sent() when the answer was its own.
  if (s === 'answered') finish('answered', {}, 'Answered');
  else if (s === 'declined') finish('declined');
  else if (s === 'cancelled') finish('cancelled');
  else if (s === 'failed') finish('cancelled', {}, 'No longer asked');
  else draw();

  // An "anyone" request nobody has claimed is claimed by opening its page (F2: "the first to open it claims it").
  async function doClaim() {
    if (!onClaim || state !== 'ask') return;
    try {
      const by = await onClaim();
      if (state !== 'ask' && state !== 'declining') return;
      if (by) finish('taken', {}, `${by} is on it`);
      else {
        r = { ...r, claimed_by: r.claimed_by ?? 'you' };
        drawHead();
      }
    } catch (err) {
      toast(`Couldn't take this on: ${err instanceof Error ? err.message : String(err)}`, { tone: 'danger', action: { label: 'Retry', run: () => void doClaim() } });
    }
  }
  if (r.asked === 'anyone' && !r.claimed_by) void doClaim();

  return {
    element: box,
    slot,
    get state() {
      return state;
    },
    update(next) {
      r = { ...r, ...next };
      drawHead();
      draw();
    },
    ready(on) {
      ready = on;
      draw();
    },
    sent(info) {
      finish('sent', info);
    },
    ended(kind, info) {
      finish(kind === 'answered in Citadel' ? 'answered' : kind, info);
    },
  };
}

/**
 * The app's requests list: ul.cui-request-list of the person's open requests, each a link to its page (`open`),
 * or, with none, the empty state "Nothing asked of you right now. When a minion needs something from <app>, it
 * shows up here." `onOpen(r, event)` takes the click instead of the link (call event.preventDefault() for a
 * hash route of your own).
 * @type {typeof import('./request.js').requestList}
 */
export function requestList({ requests, app, onOpen, last }) {
  const box = el('div', 'cui-request-list');
  if (!requests.length) {
    const empty = emptyState('Nothing asked of you right now', `When a minion needs something from ${app}, it shows up here.`, { mark: '✓', tone: 'ok' });
    if (last) empty.querySelector('.cui-empty-text')?.append(el('span', 'cui-request-last', last));
    box.append(empty);
    return box;
  }
  const ul = el('ul', 'cui-request-rows');
  for (const r of requests) {
    const li = el('li', 'cui-request-row');
    const a = el('a', 'cui-request-open');
    if (r.open) a.href = r.open;
    else if (onOpen) a.href = '#'; // onOpen takes the click; a link with no href can't be reached by Tab
    a.append(el('b', 'cui-request-says', r.says ?? r.title ?? r.name ?? 'A request'));
    const meta = el('span', 'cui-request-meta');
    const f = r.from ?? {};
    const who = f.minion != null ? `#${f.minion}${f.title ? ` ${f.title}` : ''}` : f.scheme;
    meta.append(...(who ? [who, ' · '] : []), el('span', 'cui-request-for', forWhom(r)));
    if (r.at) meta.append(' ', el('span', 'cui-request-when', `· ${pacific(r.at)}`)); // the dot wraps with the time
    a.append(meta);
    if (r.progress?.line) a.append(el('span', 'cui-request-progress', r.progress.line));
    if (onOpen) a.addEventListener('click', (e) => onOpen(r, e));
    li.append(a);
    ul.append(li);
  }
  box.append(ul);
  return box;
}
