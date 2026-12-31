// The progress readout under a chat's head: the step line, its meter and the plan's steps. The pure half is progress.js.
import { api, dismissedWhen, h, isCoordinator, openView, statusLabel, view } from './base.js';

/** @import { ChatAction, ProgressTask } from './types/chat.js' */
/** @import { Ticket } from './types.js' */
/** A chat readout's own state, kept per chat. @typedef {{ open: boolean, openSteps: Set<string>, cmdsOpen: Set<string>, actsOpen: Set<string>, looseOpen?: boolean, tlSel?: string | null, tlSeg?: number | null, tlAll?: boolean, tlPlain?: boolean }} ProgressUi */
import { threadRefs, usage } from './core.js';
import { jobOf, rowState, workerWaitLabel, workingBy } from './threadstate.js';
import { progressTrack, waitClock, waitLate, waitNow, waitTrack } from './wait.js';
import { waitTail } from './wait-tail.js';
import { EMPTY_TRACK } from './threadstate.js';
import { stepMark } from './ui/chat.js';
import { firstSentence, ticketActionRef, turnRequestLine } from './chattext.js';
import { actionCut } from './eventcut.js';
import { failedLine, loadingLine } from './ui/state.js';
import { drawTimeLog, readLog, timeLogPanel } from './time-log-ui.js';
import { actionLabel, heldStep, nowDoing, planEstimate, planTrack, progressLine, runningFor, stepInfo, stepName, withoutCount, workPhases } from './progress.js';

// ---------- work progress (thread-bar readout) ----------

/** @type {Record<string, string>} */
const STEP_ICON = { completed: '✓', in_progress: '◐', pending: '○' };

/** @param {NonNullable<ChatAction['result']>} result */
function resultString(result) {
  return typeof result.content === 'string' ? result.content : JSON.stringify(result.content);
}

/**
 * One tool call as a plain sentence ("Edited runner.ts", "Run the tests — failed: …"). The raw
 * command and output sit one click deeper and are only built when opened.
 * @param {ChatAction} action @param {string | null | undefined} key
 */
function actionEl(action, key) {
  const { block, result } = action;
  const ref = ticketActionRef(action);
  const okey = key && block.id ? `${key}|${block.id}` : null;
  const state = !result ? 'pending' : result.is_error ? 'err' : 'ok';
  const why =
    state === 'err'
      ? resultString(/** @type {NonNullable<ChatAction['result']>} */ (result))
          .replace(/<\/?tool_use_error>/g, '')
          .trim()
          .split('\n')[0]
          .slice(0, 120)
      : '';
  const el = h(
    'details',
    { class: `act ${state}`, open: (okey && openView().ui.actsOpen.has(okey)) || null },
    h(
      'summary',
      {},
      stepMark(/** @type {Record<string, 'running' | 'failed' | 'done'>} */ ({ pending: 'running', err: 'failed', ok: 'done' })[state]),
      h('span', { class: 'what' }, threadRefs(actionLabel(block))),
      why ? h('span', { class: 'why' }, ` — failed: ${why}`) : '',
      ref ? [' → ', ...threadRefs(`#${ref.number}`)] : '',
    ),
  );
  const build = () => {
    if (!el.open || el.querySelector('.body')) return;
    const body = h('div', { class: 'body' });
    el.append(body);
    if (actionCut(action)) fullAction(body, action);
    else actionBody(body, action);
  };
  el.addEventListener('toggle', () => {
    // Kept per action, so a redraw on the next event leaves it open (T2).
    if (okey) el.open ? openView().ui.actsOpen.add(okey) : openView().ui.actsOpen.delete(okey);
    build();
  });
  build();
  return el;
}

/** An opened action's input and result, with a status line under them while some of it is still cut. @param {HTMLElement} body @param {ChatAction} action @param {HTMLElement | null} [status] */
function actionBody(body, action, status = null) {
  const { block, result } = action;
  const input = block.input || {};
  body.replaceChildren(h('pre', {}, block.name === 'Bash' && input.command ? `$ ${input.command}` : JSON.stringify(input, null, 2)));
  if (result) body.append(h('pre', { class: result.is_error ? 'err' : '' }, threadRefs(resultString(result) || '(no output)')));
  if (status) body.append(status);
}

/**
 * The page sent this action's input or result cut (eventcut.js): show the beginning at once and fetch the events
 * whole. A failed fetch leaves the beginning with a retry, never an empty row.
 * @param {HTMLElement} body @param {ChatAction} action
 */
async function fullAction(body, action) {
  const { block, result } = action;
  actionBody(body, action, loadingLine('Loading the rest…'));
  try {
    const from = /** @type {{ id: number, ticket: number }[]} */ ([block.cut && action.event, result?.cut && result.event].filter(Boolean));
    const rows = await Promise.all(from.map((e) => api(`api/tickets/${e.ticket}/events/${e.id}`)));
    for (const row of rows) {
      for (const b of JSON.parse(row.data).message?.content ?? []) {
        if (b?.type === 'tool_use' && b.id === block.id) Object.assign(block, { input: b.input, cut: undefined });
        if (b?.type === 'tool_result' && b.tool_use_id === block.id && result) Object.assign(result, { content: b.content, cut: undefined });
      }
    }
    if (actionCut(action)) throw new Error('it was not in its event');
    actionBody(body, action);
  } catch (err) {
    actionBody(body, action, failedLine(`Showing the beginning: couldn't load the rest (${/** @type {Error} */ (err).message}).`, { retry: () => fullAction(body, action) }));
  }
}

/** "Created #15 · Messaged #12": links to the threads some work created or messaged, or null. */
/** @param {ChatAction[]} acts */
function ticketActionLinks(acts) {
  const refs = acts.flatMap((a) => ticketActionRef(a) ?? []);
  if (!refs.length) return null;
  return h(
    'li',
    { class: 'thread-refs' },
    h('span', { class: 'st' }, '→'),
    refs.flatMap((r, i) => [i ? ' · ' : '', `${r.verb} `, ...threadRefs(`#${r.number}`)]),
  );
}

/** Claude's own words from while a step was underway, shortened to a couple of lines. */
/** @param {string} text */
function stepNote(text) {
  const short = text.length > 280 ? `${text.slice(0, 279).replace(/\s+\S*$/, '')}…` : text;
  return h('p', { class: 'step-note' }, short.replace(/[*`#]/g, ''));
}

/** @param {ChatAction[]} actions @param {string | null | undefined} key */
function actionList(actions, key) {
  return h(
    'div',
    { class: 'actions' },
    actions.map((a) => actionEl(a, key)),
  );
}

/** Which parts of a ticket's readout are expanded; kept per ticket so re-renders and reconnects don't collapse it. */
/** @type {Map<number | null, ProgressUi>} */
const progressUiState = new Map();
/** @param {number | null} ticketId @returns {ProgressUi} */
export function progressUi(ticketId) {
  if (!progressUiState.has(ticketId)) progressUiState.set(ticketId, { open: false, openSteps: new Set(), cmdsOpen: new Set(), actsOpen: new Set() });
  return /** @type {ProgressUi} */ (progressUiState.get(ticketId));
}

/** The phases of some work as rows ("✓ Looked through the code · 4 actions"), plus its commands behind a toggle. */
/** @param {ChatAction[]} acts @param {boolean} running @param {string | null} [key] @returns {[HTMLUListElement, HTMLDetailsElement]} */
export function phaseRows(acts, running, key = null) {
  const phases = workPhases(acts, running);
  const cmds = h('details', { class: 'cmds', open: (key && openView().ui.cmdsOpen.has(key)) || null }, h('summary', {}, `Show the ${acts.length} individual action${acts.length === 1 ? '' : 's'}`));
  const fill = () => {
    if (cmds.open && !cmds.querySelector('.actions')) cmds.append(actionList(acts, key));
  };
  // Only the readout's own rows pass a key; the turn-end rows share this and are rebuilt closed.
  cmds.addEventListener('toggle', () => {
    if (key) cmds.open ? openView().ui.cmdsOpen.add(key) : openView().ui.cmdsOpen.delete(key);
    fill();
  });
  fill();
  return [
    h(
      'ul',
      { class: 'phases' },
      phases.map((ph) => h('li', { class: ph.ongoing ? 'ongoing' : '' }, stepMark(ph.ongoing ? 'running' : 'done'), ph.text, h('span', { class: 'muted' }, ` · ${ph.count} action${ph.count === 1 ? '' : 's'}${ph.failed ? `, ${ph.failed} failed along the way` : ''}`))),
      ticketActionLinks(acts),
    ),
    cmds,
  ];
}

/** "Now: trying it out", from the kind of work underway; '' when none is. */
/** @param {ReturnType<typeof workPhases>} phases */
function nowLine(phases) {
  const ph = phases.find((p) => p.ongoing);
  return ph ? `Now: ${ph.text.toLowerCase()}` : '';
}

/**
 * One step of Claude's plan: its title, one plain line about it, and on opening, how the work went. `held`: worked on,
 * kept open while the work goes on past it (#1923, #2201); `beside`: underway beside the step the minion is on, as a
 * Grunt started for it is still out (#2201).
 * @param {ProgressTask} t @param {ChatAction[]} acts @param {boolean} running @param {boolean} held @param {boolean} beside
 */
function planStep(t, acts, running, held, beside) {
  const now = t.status === 'in_progress';
  const live = now && running;
  const phases = workPhases(acts, live);
  // The one line: what it achieved once done, where it's at while underway, what it's for before then.
  /** @type {string} */
  let line;
  if (t.status === 'completed') line = t.outcome || (t.note && firstSentence(t.note)) || t.description || phases.map((ph) => ph.text).join(', ');
  else if (held) line = 'Done so far, kept open until the work after it is checked';
  else if (beside) line = 'A grunt is still working on it';
  else if (now) line = live ? nowLine(phases) || 'Just started' : 'Paused here when the turn ended';
  else line = t.description || 'Not started yet';
  const el = h(
    'details',
    { class: `step ${t.status}${now && !running ? ' paused' : ''}${held ? ' held' : ''}`, open: openView().ui.openSteps.has(t.id) || null },
    h('summary', {}, h('span', { class: 'icon' }, STEP_ICON[t.status] ?? '○'), h('span', { class: 'subject' }, t.subject), h('span', { class: 'recap' }, firstSentence(line, 220))),
    t.description && line !== t.description ? h('p', { class: 'step-desc' }, h('span', { class: 'muted' }, 'Plan: '), t.description) : '',
    t.note && !t.outcome ? stepNote(t.note) : '',
    acts.length ? phaseRows(acts, live, `step${t.id}`) : '',
  );
  el.addEventListener('toggle', () => (el.open ? openView().ui.openSteps.add(t.id) : openView().ui.openSteps.delete(t.id)));
  return el;
}

/** Work done outside any plan step, told as phases. */
/** @param {ChatAction[]} acts @param {boolean} running @param {boolean} onlyWork */
function looseWork(acts, running, onlyWork) {
  const body = [openView().turnNote ? stepNote(/** @type {string} */ (openView().turnNote)) : '', phaseRows(acts, running, onlyWork ? 'loose-work' : 'loose-other')];
  // With no plan it is all there is to show: one list, with nothing to open first (#2859).
  if (onlyWork) return h('div', { class: 'step loose only' }, body);
  const phases = workPhases(acts, running);
  const el = h('details', { class: 'step loose', open: openView().ui.looseOpen || null }, h('summary', {}, h('span', { class: 'icon' }, '⋯'), h('span', { class: 'subject' }, 'Other work this turn'), h('span', { class: 'recap' }, nowLine(phases) || phases.map((ph) => ph.text).join(', '))), body);
  el.addEventListener('toggle', () => (openView().ui.looseOpen = el.open));
  return el;
}

let progressFrame = 0;
export function scheduleProgress() {
  if (!progressFrame)
    progressFrame = requestAnimationFrame(() => {
      progressFrame = 0;
      renderProgress();
    });
}

export function renderProgress() {
  if (view?.kind !== 'project' || !view.ticket) return;
  const p = view.progress;
  const progressEl = view.progressEl;
  // A new minion not parked on start_after reads as working while its first turn sets up, as its list row does (#696);
  // a Taskmaster that hasn't run yet is only waiting for a message.
  const running = (view.ticket.status === 'running' && !view.ticket.worker_wait) || (view.ticket.status === 'new' && !view.ticket.worker_wait?.machine && !view.ticket.parked_for && !view.ticket.start_hold && view.ticket.state !== 'parked' && !isCoordinator(view.ticket));
  // Always shown (Josh, 2026-11-25: "Always show the line"), a chat that never ran included, so nothing moves when its first turn starts.
  const line = progressLine(p, running, view.sawInit && !isCoordinator(view.ticket));
  // One line (#551, Josh's pick): the step › what's happening now · steps done · time. While it waits on
  // something (#544: the land line, a heavy slot, the restart), the wait takes the "now" part and its time,
  // and its bar replaces the meter. A wait shows after the turn has ended too (outside, pending-deploy).
  const w = view.ticket.status !== 'closed' && view.ticket.wait;
  const live = running && initSeen();
  const { total, done, current } = stepInfo(p, running);
  const planned = total && (current || done < total);
  const stripped = withoutCount(line);
  // The one place the chat says its state (#2859; Cara, 2026-12-22: "slightly the same information in 3 places"), so an idle chat's
  // line leads with it (and words that repeat it add nothing), and a working one gives way to an approval owed or a turn gone quiet.
  // The server working for it (#727) leads the line in place of the finished plan's step: "Server" and its land stage.
  const server = !running && workingBy(view.ticket) === 'server' && !jobOf(view.ticket);
  const state = rowState(view.ticket, usage ?? undefined);
  const alert = running && (view.ticket.approvals || state.quiet);
  const idle = !running && !server;
  // While its turn runs, a wait takes the step's place.
  const step = server ? '' : view.ticket.worker_wait ? workerWaitLabel(view.ticket.worker_wait, view.ticket.start_now) : idle || alert ? headState(view.ticket) : w ? '' : view.ticket.machine_away ? view.ticket.machine_away : view.ticket.starting ? 'Starting…' : live ? stepName(p, running) : stripped;
  // What the last turn came to, after an idle chat's state.
  const rest = !idle || view.ticket.worker_wait || !stripped || stripped === 'Finished' || stripped === 'Waiting on you' || (p.turnFailed && view.ticket.status === 'error') ? '' : ` · ${stripped}`;
  const doing = !w && !view.ticket.machine_away && live ? nowDoing(view.turnActions, Date.now()) : '';
  // On a phone an alert stands alone.
  const now = alert && narrow.matches ? '' : w ? waitNow(w) : doing;
  // A phone gives the line to the running call, or to the wait a state only says there is (the words after it say which).
  // An answer owed or a failure takes its list row's colour.
  const tone = (idle || alert) && (state.fam === 'you' || state.fam === 'broken') ? ` f-${state.fam}` : '';
  const nowFirst = !!now && (!!doing || (idle && (view.ticket.state === 'outside' || view.ticket.state === 'pending-deploy')));
  // The step count sits in its own chip, so a phone's cut-off text never hides it; the turn's action
  // count shows only when no plan is underway.
  const count = stripped !== line ? `${done}/${total}` : !planned && live && p.turnActions ? `${p.turnActions} action${p.turnActions === 1 ? '' : 's'}` : '';
  // The minion's own guesses for its steps (#551, Josh's pick). Only while no wait has a real estimate of its own.
  const est = !w && !view.ticket.machine_away && live ? planEstimate(p, running, Date.now(), view.ticket.step_ratio) : null;
  const left = est && h('span', { class: 'left', title: view.ticket.step_ratio && view.ticket.step_ratio !== 1 ? `The minion's guesses for the steps left, times ${view.ticket.step_ratio.toFixed(2)}: what steps have really taken against their guesses` : "The minion's own guess for the steps left" }, leftText(est));
  // The step's time against its guess, then what's left of the whole plan (#630): in the line, or on a phone in the opened part (#2859).
  const stepClock = est && waitClock({ since: est.since, usual: est.usual, ended: est.ended }, `wait-time${waitLate(est) ? ' late' : ''}`);
  // The turn's clock is neither, so it gives way to them.
  const time = w ? waitClock(w, 'time wait-time of-wait') : est ? (narrow.matches ? '' : h('span', { class: 'time step-clocks', title: 'This step, then the whole plan' }, stepClock, ' · plan ', left)) : running && view.ticket.turnStartedAt ? waitClock({ since: view.ticket.turnStartedAt }, 'time wait-time') : '';
  const inPlan = est && waitClock({ since: est.planSince, ended: est.ended }, 'wait-time in-plan');
  const clocks = est ? h('p', { class: 'step-clocks' }, ...(narrow.matches ? ['This step ', stepClock, ' · plan ', inPlan, ' in, ', left] : ['Whole plan so far: ', inPlan])) : '';
  const queued = queuedCount(view.ticket);

  const fresh = h(
    'button',
    {
      class: 'progress-line',
      'aria-expanded': String(view.ui.open),
      onclick: () => {
        openView().ui.open = !openView().ui.open;
        renderProgress();
      },
      // Read ahead, so the click shows the log at once. A Taskmaster's chat never ends, so it has none.
      onpointerenter: () => isCoordinator(openView().ticket) || readLog(),
      onfocus: () => isCoordinator(openView().ticket) || readLog(),
      onpointerdown: () => isCoordinator(openView().ticket) || readLog(),
    },
    // No dot of its own: the title's dot just above says the same (Josh, 2026-11-13: "we've duplicated the dots").
    h(
      'span',
      { class: `text${nowFirst ? ' now-first' : ''}` },
      server
        ? h('span', { class: 'stepname' }, h('b', { class: 'f-work' }, 'Server'), w ? '' : ' · shipping…')
        : step
          ? h('span', { class: `stepname${tone}`, title: view.ticket.status === 'closed' && view.ticket.closed_at ? `Dismissed ${/** @type {{ full: string }} */ (dismissedWhen(view.ticket.closed_at)).full}` : `${step}${rest}` }, step, rest && h('span', { class: 'rest' }, rest))
          : '',
      (step || server) && now ? h('span', { class: 'arrow', 'aria-hidden': 'true' }, ' › ') : '',
      now ? h('span', { class: 'doing', 'data-doing': doing }, now) : '',
    ),
    // Beside the words, not in them, so a phone's cut-off line still shows it.
    h('span', { class: 'ran' }, doing && now ? runningFor(view.turnActions, Date.now()) : ''),
    queued ? h('span', { class: 'queued', title: queuedTitle(queued) }, `✉ ${queued}`) : '',
    time,
    count ? h('span', { class: `count${running && isCoordinator(view.ticket) && !count.includes('/') ? ' acts' : ''}`, title: count.includes('/') ? `${done} of ${total} steps done` : '' }, count) : '',
    h('span', { class: 'chev' }, view.ui.open ? '▴' : '▾'),
  );
  // The button stays where it is and only its words change, so a redraw takes no focus or half-made click from it.
  const bar = /** @type {HTMLElement} */ (progressEl.querySelector(':scope > .progress-line') ?? fresh);
  if (bar !== fresh && !bar.isEqualNode(fresh)) {
    bar.setAttribute('aria-expanded', String(view.ui.open));
    bar.replaceChildren(...fresh.childNodes);
  }
  // With no plan the meter keeps its room, hidden, so a plan arriving doesn't push the chat (rule 13); while it works, an
  // empty track shows the line before the plan exists (#696).
  // The plan as a track of its steps (#630), the one underway filling against its guess or by the wait; with no step
  // underway, a landing's stages or the wait's bar; after the turn, a wait drops the plan (as the list row's rowBar does).
  const meter = progressTrack({ track: total && (running || !w) ? planTrack(p, { running: live, ratio: view.ticket.step_ratio }) : running && !w ? EMPTY_TRACK : null, since: est?.since, usual: est?.usual, wait: w || null }, 'big') || h('progress', { class: 'meter blank', max: 1, value: 0 });
  const prevDetail = progressEl.querySelector('.progress-detail');
  const scrollTop = prevDetail?.scrollTop ?? 0;
  // The wait in full, its words uncut, with a landing's whole track above it.
  const waitLine = w ? h('div', { class: 'wait-line' }, waitTrack(w), h('p', { class: 'wait-full' }, waitNow(w, true), ' · ', waitClock(w))) : '';
  // A heavy run's last lines come and go by themselves, so they show in the opened part, where they push no chat (#2859).
  const tail = w && view.ui.open ? waitTail(view.ticket.id, w) : '';
  const req = view.turnRequest?.length ? turnRequestLine(view.turnRequest) : null;
  /** @type {HTMLElement | ''} */
  const request = req ? h('p', { class: 'request' }, h('span', { class: 'muted' }, running ? 'Working on ' : 'Last worked on '), `${req.lead}: `, h('q', {}, req.quote)) : '';
  if (view.ui.open && !isCoordinator(view.ticket)) {
    // The log's element stays where it is, so a redraw takes no focus, scroll or half-made click from it.
    const log = timeLogPanel();
    const detail = log.parentElement === prevDetail && prevDetail ? prevDetail : h('div', { class: 'progress-detail timed' }, log);
    // The turn's own actions, which its line in the chat lists only once it ends; kept while none is new or done, as the log is.
    const old = /** @type {HTMLElement | null} */ (detail.querySelector(':scope > .cmds'));
    const acts = live ? view.turnActions : [];
    const sig = acts.map((a) => `${a.block.id}${!!a.result}`).join();
    const cmds = acts.length && (old?.dataset.sig === sig ? old : phaseRows(acts, true, 'turn')[1]);
    if (cmds) cmds.dataset.sig = sig;
    const refocus = cmds !== old && old?.querySelector(':scope > summary') === document.activeElement;
    for (const c of [...detail.children]) if (c !== log && c !== cmds) c.remove();
    detail.prepend(...[request, clocks, waitLine, tail].filter(Boolean));
    if (cmds && cmds !== old) detail.append(cmds);
    if (refocus) /** @type {HTMLElement} */ (/** @type {HTMLElement} */ (cmds)?.firstChild).focus({ preventScroll: true });
    for (const c of [...progressEl.childNodes]) if (c !== detail && c !== bar) c.remove();
    if (bar === fresh) progressEl.prepend(bar);
    bar.after(meter);
    if (detail.parentElement !== progressEl) progressEl.append(detail);
    progressEl.hidden = false;
    drawTimeLog();
    detail.scrollTop = scrollTop;
    return;
  }
  /** @type {HTMLElement | ''} */
  let detail = '';
  if (view.ui.open) {
    const all = [...view.actions.values()];
    /** @type {Record<string, ProgressTask[]>} */
    const groups = { completed: [], in_progress: [], pending: [] };
    for (const t of p.tasks) (groups[t.status] ?? groups.pending).push(t);
    // The step the plan is on, even at a turn's start before it moves: the others underway have a Grunt out on them.
    const on = stepInfo(p).current;
    // A step an earlier turn left underway reads as paused until this turn moves the plan.
    /** @param {ProgressTask} t */
    const stepEl = (t) =>
      planStep(
        t,
        // Calls are kept under the step underway when they ran.
        all.filter((a) => a.taskId === t.id),
        running && !!current,
        heldStep(p, t),
        t !== on && t.status === 'in_progress' && !!t.kind && !heldStep(p, t),
      );
    /** @param {string} title @param {ProgressTask[]} tasks */
    const section = (title, tasks) => (tasks.length ? h('section', { class: 'plan-group' }, h('h4', {}, title), tasks.map(stepEl)) : '');
    const loose = view.turnActions.filter((a) => a.taskId == null || !p.tasks.some((t) => t.id === a.taskId));
    detail = h(
      'div',
      { class: 'progress-detail' },
      request,
      clocks,
      waitLine,
      tail,
      section('Done', groups.completed),
      section(running && current ? 'Now' : 'Stopped at', groups.in_progress),
      section('Up next', groups.pending),
      loose.length ? looseWork(loose, running, !p.tasks.length) : '',
      !p.tasks.length && !loose.length ? h('p', { class: 'muted empty' }, 'Nothing has run yet.') : '',
    );
  }
  for (const c of [...progressEl.childNodes]) if (c !== bar) c.remove();
  if (bar === fresh) progressEl.prepend(bar);
  bar.after(meter, detail);
  if (detail) detail.scrollTop = scrollTop;
  progressEl.hidden = false;
}

/** "~26 min left" of the plan's guesses, "~1h 5m left", or past them. */
/** @param {NonNullable<ReturnType<typeof planEstimate>>} est */
export function leftText(est) {
  return est.left ? `~${est.left >= 60 ? `${Math.floor(est.left / 60)}h ${est.left % 60}m` : `${est.left} min`} left` : 'past its guess';
}

/** Messages waiting for its next turn. Held mail counts while it works (#1067): it has no card then, and its bubble may be above the loaded history. */
/** @param {Ticket} t */
export const queuedCount = (t) => (t.queued ?? 0) + (t.status === 'running' ? (t.held_mail?.items?.length ?? 0) : 0);
/** @param {number} n */
export const queuedTitle = (n) => `${n} message${n === 1 ? '' : 's'} queued for the next turn`;

/** A chat's state in words. What's queued has a chip of its own (renderProgress). */
/** @param {Ticket} t */
export function headState(t) {
  const label = isCoordinator(t) && !workingBy(t) ? statusLabel(t) : rowState(t, usage ?? undefined).label;
  // A dismissed minion says when (#1072).
  const when = label === 'Dismissed' ? dismissedWhen(t.closed_at) : null;
  return (when ? `Dismissed ${when.short}` : label) + (t.asleep && t.status !== 'closed' ? ' · asleep' : '');
}

/** Whether the running turn's init event has arrived: until then the per-turn state is still the last turn's. */
export function initSeen() {
  const v = openView();
  const t = /** @type {Ticket} */ (v.ticket);
  return !t.starting && !t.worker_wait && Number(v.turnInitAt) >= Number(t.turnStartedAt);
}

export const narrow = matchMedia('(max-width: 800px)');
