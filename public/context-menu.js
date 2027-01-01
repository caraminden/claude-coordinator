// Citadel's own right-click menu on its pages (#1663; Cara picked take B on #1661, 2026-11-22: "B · Citadel's own menu").
// Right-click (or Shift+F10 / the Menu key) on a minion row, a scheme (#3242), a message, a card, a file, a code block, a release, a link
// or empty space: a menu headed by what it is, "Point at this", "Point and draw…" and "That was wrong" (#3143: with the page's last minute) first (they took the 🎯 button's
// place on a mouse), then that thing's own actions. Every action is one the server already took: nearly all have a button too (not Rename, Mark read or Mark unread). Text boxes and
// Shift+right-click keep the browser's menu. The menu itself is Citadel UI's (ui/menu.js), which apps get too.
import { account, dismissedWhen, isCoordinator, isSeen, jumpHref, markedUnread, me, pacificIso, taskmasterName, threadHref, view } from './base.js';
import { drawAll } from './bubbles.js';
import { stopChat } from './core.js';
import { renderSidebar } from './sidebar.js';
import { jobOf, rowState, rowUnread } from './threadstate.js';
import { freshSession, renderTicketHead, setAsleep, setStatus, togglePin, unpark } from './thread-head.js';
import { fileRows, setPinned } from './artifacts.js';
import { appReload } from './frames.js';
import { homeTicket } from './home.js';
import { drawTicket } from './ticket-copies.js';
import { allRows } from './machine-rows.js';
import { managesRoles, pausePc } from './machine-role-cards.js';
import { modelItems } from './model-pickers.js';
import { otherOwner, takeOver } from './payer.js';
import { openRename } from './rename-minion.js';
import { pause, runNow, scheduleById } from './schedules.js';
import { markRead, markUnread } from './seen.js';
import { renderMachineList } from './settings-machines.js';
import { PAUSES } from './this-computer.js';
import { PICKABLE, describe, pageName, pointAtElement, pointChoices, pointElsewhere } from './pick.js';
import { isHidden, setHidden } from './hidden.js';
import { pausedScheme, setPaused } from './scheme-pause.js';
import { schemeSwitchHash } from './scheme-switch.js';
import { openRunsOn } from './runs-on.js';
import { appHidden, hideApp } from './rail.js';
import { readSelection, selectionActions } from './selectact.js';
import { mountMenus } from './ui/menu.js';
import { heldSaid, toggleStartNow, toggleUrgent } from './worker-line.js';
import { copyText } from './ui/markdown.js';
import { usage } from './usage-meters.js';
import { toast } from './ui/status.js';

/** @import { Ticket } from './types.js' */
/** @import { MenuItem, MenuSpec } from './ui/menu.js' */
// Each kind's chip colour, from the spec's table ("What each thing offers").
/** @type {Record<string, Pick<MenuSpec, 'kind' | 'hue' | 'tone'>>} */
const KIND = {
  scheme: { kind: 'Scheme', hue: 'var(--accent)' },
  minion: { kind: 'Minion', hue: 'var(--running)' },
  message: { kind: 'Message', hue: 'var(--cat-1)' },
  selection: { kind: 'Selected text', hue: 'var(--cat-1)' },
  link: { kind: 'Link', hue: 'var(--cat-6)' },
  code: { kind: 'Code block', hue: 'var(--cat-5)' },
  file: { kind: 'File', hue: 'var(--cat-2)' },
  card: { kind: 'Card', hue: 'var(--waiting)' },
  release: { kind: 'Release', hue: 'var(--done)' },
  part: { kind: 'Part', tone: 'neutral' },
  app: { kind: 'App', hue: 'var(--cat-4)' },
  schedule: { kind: 'Schedule', hue: 'var(--held)' },
  machine: { kind: 'Computer', hue: 'var(--cat-5)' },
  ci: { kind: 'CI run', hue: 'var(--cat-6)' },
  page: { kind: 'Page', tone: 'neutral' },
};
// The desktop app (Electron) has no menu of its own to fall back to, and sends a Citadel link opened "in a new tab"
// back into its one window (desktop/main.cjs), so there it shows no foot and no new tab for Citadel's own links.
// A touch screen has no Shift+right-click either.
/** The desktop app's bridge (desktop/main.cjs); absent in a browser. */
const desktopBridge = /** @type {{ citadelDesktop?: { inspect?: (x: number, y: number) => void } }} */ (/** @type {unknown} */ (window)).citadelDesktop;
const desktop = !!desktopBridge;
const FOOT = desktop || matchMedia('(pointer: coarse)').matches ? undefined : "Shift+right-click: the browser's own menu";

/**
 * @param {unknown} t
 * @param {number} [n]
 */
const shorten = (t, n = 60) => {
  const s = String(t ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
/** @param {string} href */
const abs = (href) => new URL(href, location.href).href;
/**
 * @param {string} text
 * @param {string} what
 */
const copy = (text, what) => copyText(text).then((ok) => toast(ok ? `${what} copied` : `Could not copy the ${what.toLowerCase()}`));
// While the live stream is down (connection.js's Reconnecting… chip), what needs the server is greyed with the reason.
const offline = () => !!document.querySelector('body > .cui-chip.reconnecting');
/** @param {MenuItem} item */
const needsServer = (item) => (offline() ? { ...item, disabled: true, reason: 'reconnecting…' } : item);
/** @param {string} href */
const newTab = (href) => (desktop && new URL(href, location.href).origin === location.origin ? null : { label: desktop ? 'Open in browser' : 'Open in a new tab', icon: '↗', run: () => window.open(href, '_blank', 'noopener') });

/**
 * @param {Element} el
 * @param {string} [label]
 * @returns {(MenuItem | '-')[]}
 */
const pointItems = (el, label = 'Point at this') => {
  const [here, ...others] = pointChoices();
  // A scheme's name needs the shortcut's room, or the row can't say where it goes.
  return [
    { label: here ? `${label} · ${here.label}` : label, icon: '📍', keys: here?.named ? undefined : 'Alt+Shift+P', point: true, run: () => pointAtElement(el) },
    ...others.flatMap((c) => (c.to ? [{ label: `…for ${c.label}`, icon: '↪', point: true, run: () => pointElsewhere(el, /** @type {NonNullable<typeof c.to>} */ (c.to)) }] : [])),
    { label: 'Point and draw…', icon: '✎', point: true, run: () => pointAtElement(el, { draw: true }) },
    { label: 'That was wrong', icon: '⏱️', point: true, run: () => pointAtElement(el, { wrong: true }) },
    '-',
  ];
};

/**
 * The scheme a click is on, wherever one is drawn as a scheme: a row of the shelf or Home, the name or icon in a page's head, its tag.
 * @param {Element} target
 */
function schemeOf(target) {
  const el = target.closest('.scheme-row, .home-scheme') ?? target.closest('.scheme-crumb, .scheme-tag[data-scheme], [data-project-name], [data-scheme-icon]');
  if (!el) return null;
  /** @param {string} at */
  const read = (at) => el.getAttribute(at) ?? el.querySelector(`[${at}]`)?.getAttribute(at);
  const id = Number(read('data-project-name') ?? read('data-scheme-icon'));
  const name = read('data-scheme');
  const p = view?.projects?.find((x) => (id ? x.id === id : x.name === name));
  return p ? { el, p } : null;
}

/**
 * @param {Element} el
 * @param {import('./types.js').SchemeListed} p
 * @returns {MenuSpec}
 */
function schemeMenu(el, p) {
  const taskmaster = `#/p/${p.id}`;
  const link = /** @type {HTMLAnchorElement | null} */ (el.matches('a') ? el : el.querySelector('a[href]'));
  const hide = () => {
    const on = !p.hidden;
    setHidden(p, on);
    toast(on ? `${p.name} hidden from your lists` : `${p.name} is back in your lists`, { undo: { run: () => setHidden(p, !on), live: () => isHidden(p.id) === on } });
  };
  const pause = () => {
    const was = pausedScheme(p.id);
    const end = was?.until && was.until > Date.now() ? pacificIso(was.until) : undefined;
    setPaused(p, !was);
    toast(was ? `${p.name} resumed for everyone` : `${p.name} paused for everyone`, { undo: { run: () => setPaused(p, !!was, end, { stay: true }), live: () => !!pausedScheme(p.id) === !was } });
  };
  const paused = !!pausedScheme(p.id);
  return {
    ...KIND.scheme,
    name: p.name,
    foot: FOOT,
    items: [
      ...pointItems(el),
      // A shelf row keeps the page you're on (Settings stays Settings), so it can differ from the Taskmaster's chat.
      link && el.matches('.scheme-row') && schemeSwitchHash(location.hash, p.id, !!account?.admin) !== taskmaster && { label: `Open ${p.name}`, icon: '→', keys: 'Enter', run: () => link.click() },
      { label: 'Open its Taskmaster', icon: '💬', run: () => (location.hash = taskmaster) },
      { label: 'Its settings', icon: '⚙', run: () => (location.hash = `${taskmaster}/settings`) },
      newTab(taskmaster),
      { label: 'Copy link', icon: '🔗', run: () => copy(abs(taskmaster), 'Link') },
      '-',
      needsServer({ label: p.hidden ? 'Unhide for me' : 'Hide for me', icon: p.hidden ? '◉' : '◌', run: hide }),
      needsServer({ label: paused ? 'Resume for everyone' : 'Pause for everyone', icon: paused ? '▶' : '⏸', run: pause }),
    ],
  };
}

/**
 * The menu for what was right-clicked, as ui/menu.js's spec; null leaves the browser's own.
 * @param {Element} target
 * @returns {MenuSpec | null}
 */
export function menuFor(target) {
  if (target.closest('.cui-lb, .pick-dim, .pick-hint')) return null;
  const chat = target.closest('.chat');
  const form = /** @type {HTMLFormElement | null | undefined} */ (chat?.querySelector('form.composer'));
  const msg = target.closest('.msg');

  // Selected text in a message: the select bar's own actions (#1133), then Copy. Nothing to point at.
  const sel = getSelection();
  if (sel && !sel.isCollapsed && sel.containsNode(target, true) && chat) {
    const s = readSelection(chat.querySelector('.log') ?? chat);
    if (s) {
      return { ...KIND.selection, name: `“${shorten(s.text, 40)}”`, foot: FOOT, items: [...(form ? selectionActions(s, form).map(({ label, icon, run }) => ({ label, icon, run })) : []), { label: 'Copy', icon: '⧉', keys: 'Ctrl+C', run: () => copy(s.text, 'Text') }] };
    }
  }

  const file = /** @type {HTMLAnchorElement | null} */ (target.closest('a.file-card, a.file-preview, a.file-chip[href], a.artifact-item'));
  if (file) return fileMenu(file);
  const scheme = schemeOf(target);
  if (scheme) return schemeMenu(scheme.el, scheme.p);
  const minion = minionOf(target);
  if (minion) return minionMenu(minion.el, minion.t);
  const app = /** @type {HTMLAnchorElement | null} */ (target.closest('.citadel-rail a[data-app]:not([data-app=""])'));
  if (app) return appMenu(app);
  const planned = /** @type {HTMLAnchorElement | null} */ (target.closest('a.schedule-item'));
  const schedule = planned && scheduleById(Number(planned.hash.split('/').pop()));
  if (schedule) return scheduleMenu(planned, schedule);
  const pc = /** @type {HTMLElement | null} */ (target.closest('.mrow-head[id^="machine-row-"]'));
  const machine = pc && allRows(/** @type {import('./types.js').MachineRow[]} */ (view?.machines ?? [])).find((m) => `machine-row-${m.id}` === pc.id);
  if (machine) return machineMenu(pc, machine);
  const run = target.closest('.ci-run');
  const onGithub = /** @type {HTMLAnchorElement | null | undefined} */ (run?.querySelector('a[href^="http"]'));
  if (run && onGithub) return ciMenu(run, onGithub);
  const release = releaseOf(target);
  if (release) return releaseMenu(release.ver, release.row);
  const link = /** @type {HTMLAnchorElement | null} */ (target.closest('a[href]'));
  if (link) return linkMenu(link);
  const pre = target.closest('pre');
  if (pre && msg) return codeMenu(pre, msg, form);
  const card = /** @type {HTMLElement | null} */ (target.closest('.qcard'));
  if (card) return cardMenu(card);
  if (msg?.matches('.msg.reply[data-reply-event], .msg.user[data-event]')) return messageMenu(msg, form);

  const page = { label: 'Copy page link', icon: '🔗', run: () => copy(location.href, 'Page link') };
  const reload = { label: 'Reload', icon: '↻', keys: 'Ctrl+R', run: () => location.reload() };
  const part = target.closest(PICKABLE);
  if (part && part !== document.body) {
    return { ...KIND.part, name: describe(part).label.split(' · ')[0], foot: FOOT, items: [...pointItems(part), page, reload] };
  }
  return { ...KIND.page, name: pageName(), foot: FOOT, items: [...pointItems(document.getElementById('app') ?? document.body, 'Point at this page'), page, reload] };
}

/**
 * The minion a click is on: its row in a list, on Home or under Needs you, its name over its own chat or a Plot, or a link to its chat.
 * @param {Element} target
 */
function minionOf(target) {
  const el = target.closest('a.thread-row[data-id], a.inbox-row[data-keep], #ticket-head h2, a.cabal-name, a[href^="#/p/"]');
  if (!el) return null;
  const all = [...(view?.tickets?.values() ?? []), ...[view?.coordinator, view?.ticket].filter((x) => !!x)];
  /** @type {Ticket | undefined} */
  let t;
  if (el.matches('h2')) t = view?.ticket ?? undefined;
  else if (el.matches('.thread-row, .inbox-row')) {
    const id = Number(/** @type {HTMLElement} */ (el).dataset.id ?? /** @type {HTMLElement} */ (el).dataset.keep);
    t = all.find((x) => x.id === id) ?? homeTicket(id);
  } else {
    // Only a link to the chat itself: one to a place in it keeps the link's own menu, which copies that place.
    const [, project, number] = /^#\/p\/(\d+)\/t\/(\d+)$/.exec(el.getAttribute('href') ?? '') ?? [];
    t = number ? all.find((x) => x.project_id === Number(project) && x.number === Number(number)) : undefined;
  }
  return t ? { el: /** @type {HTMLElement} */ (el), t } : null;
}

/**
 * @param {HTMLElement} row
 * @param {Ticket} t
 * @returns {MenuSpec}
 */
function minionMenu(row, t) {
  const coord = isCoordinator(t);
  const ref = coord ? taskmasterName(t.project_id) : `#${t.number ?? t.id}`;
  const link = abs(threadHref(t));
  const live = t.status !== 'closed';
  const redraw = () => drawTicket(t.id);
  /** @type {MenuItem | undefined} */
  let state;
  if (t.status === 'running' || t.limit_resume_at || t.approvals || jobOf(t)) state = needsServer({ label: t.status === 'running' || t.limit_resume_at || t.approvals ? 'Stop turn' : 'Stop its job', icon: '■', run: () => stopChat(t, redraw) });
  else if (!live) state = needsServer({ label: 'Reopen', icon: '⏵', keys: `Dismissed ${dismissedWhen(t.closed_at)?.short ?? ''}`.trim(), run: () => setStatus(t, 'idle') });
  else if (t.state === 'parked' || t.parked_for) state = needsServer({ label: 'Unseal', icon: '⏵', run: () => unpark(t) });
  // The head's Fresh session, which asks first.
  else if (coord) state = t.session_id && !t.fresh_pending ? needsServer({ label: 'Fresh session…', icon: '✦', run: () => freshSession(t) }) : undefined;
  // The head's Dismiss, behind a question here: a right-click is easier to slip on (the spec: "Asks first").
  else
    state = needsServer({
      label: 'Dismiss minion',
      icon: '✕',
      danger: true,
      run: () => {
        if (!confirm(`Dismiss ${ref}${t.title ? ` (${t.title})` : ''}?`)) return;
        setStatus(t, 'closed');
        if (view?.id === t.id) location.hash = `#/p/${t.project_id}`;
      },
    });
  const unread = rowUnread(t, rowState(t, usage), isSeen(t), markedUnread(t.id)); // as its list row shows it; the chat title has no dot
  const owner = otherOwner(t);
  const mine = !!me && String(t.properties?.assigned ?? '').toLowerCase() === me.toLowerCase();
  const pins = view?.projectId === t.project_id ? view?.pins : null; // your pins of the open scheme are the only ones the page has
  return {
    ...KIND.minion,
    ...(coord && { kind: 'Taskmaster' }),
    name: coord ? ref : `${ref} ${t.title ?? ''}`.trim(),
    foot: FOOT,
    items: [
      ...pointItems(row),
      view?.id !== t.id && { label: `Open ${ref}`, icon: '→', keys: 'Enter', run: () => (row instanceof HTMLAnchorElement ? row.click() : (location.hash = threadHref(t))) },
      !coord && needsServer(unread ? { label: 'Mark read', icon: '✓', run: () => markRead(t) } : { label: 'Mark unread', icon: '●', run: () => markUnread(t) }),
      !coord && pins && needsServer({ label: pins.includes(t.id) ? 'Unpin' : 'Pin to the top of my list', icon: '📌', run: () => togglePin(t) }),
      !coord && live && !!me && !mine && needsServer({ label: owner ? `Take over from ${owner}` : 'Assign to me', icon: '☺', run: () => takeOver(t, redraw) }),
      !coord && live && needsServer({ label: t.urgent ? `Take off Urgent (set by ${t.urgent.by})` : 'Mark Urgent', icon: '!', run: () => toggleUrgent(t) }),
      !coord && live && (t.start_now || (t.worker_wait && !t.worker_wait.machine)) && needsServer({ ...(t.start_now ? { label: 'Release', icon: '⏏', keys: heldSaid(t.start_now).replace('since ', '') } : { label: 'Start now', icon: '▶' }), run: () => toggleStartNow(t) }),
      !coord && live && needsServer({ label: t.asleep ? 'Wake' : 'Put to sleep', icon: '☾', run: () => setAsleep(t, !t.asleep) }),
      { label: 'Copy link', icon: '🔗', run: () => copy(link, 'Link') },
      ...(coord ? [newTab(link), ...modelItems(t).map(needsServer)] : []),
      !coord && {
        label: 'More…',
        icon: '⋯',
        items: [
          newTab(link),
          { label: `Copy “${ref}”`, icon: '#', run: () => copy(ref, ref) },
          needsServer({ label: 'Rename…', icon: '✎', run: () => openRename(t) }),
          ...(live ? modelItems(t).map(needsServer) : []),
          live && needsServer({ label: `Runs on: ${t.runs_on?.on ?? 'anywhere'}…`, icon: '⌂', run: () => openRunsOn(t) }),
        ],
      },
      state && '-',
      state,
    ],
  };
}

/**
 * A schedule's row in the list.
 * @param {HTMLAnchorElement} row
 * @param {NonNullable<ReturnType<typeof scheduleById>>} s
 * @returns {MenuSpec}
 */
function scheduleMenu(row, s) {
  return {
    ...KIND.schedule,
    name: s.name,
    foot: FOOT,
    items: [
      ...pointItems(row),
      { label: 'Open', icon: '→', keys: 'Enter', run: () => row.click() },
      s.last_number != null && { label: `Open its last run, #${s.last_number}`, icon: '↩', run: () => (location.hash = `#/p/${s.project_id}/t/${s.last_number}`) },
      needsServer({ label: 'Run now', icon: '⚡', run: () => runNow(s) }),
      needsServer({ label: s.paused ? 'Resume' : 'Pause', icon: s.paused ? '▶' : '⏸', run: () => pause(s) }),
      { label: 'Copy link', icon: '🔗', run: () => copy(row.href, 'Link') },
    ],
  };
}

/**
 * A computer's row on the Machines page.
 * @param {HTMLElement} row
 * @param {import('./types.js').MachineRow} m
 * @returns {MenuSpec}
 */
function machineMenu(row, m) {
  const open = row.getAttribute('aria-expanded') === 'true';
  const paused = !!m.paused?.length;
  return {
    ...KIND.machine,
    name: m.name,
    foot: FOOT,
    items: [
      ...pointItems(row),
      { label: open ? 'Close its settings' : 'Open its settings', icon: '⚙', keys: 'Enter', run: () => row.click() },
      managesRoles(m) && (paused ? needsServer({ label: 'Resume', icon: '▶', run: () => pausePc(m, null, renderMachineList) }) : m.roles?.some((r) => r.on) && needsServer({ label: 'Pause…', icon: '⏸', items: PAUSES.map(([kind, label]) => ({ label, run: () => pausePc(m, kind, renderMachineList) })) })),
      { label: 'Copy link', icon: '🔗', run: () => copy(abs(`#/p/${view?.projectId}/machines/${encodeURIComponent(m.name)}`), 'Link') },
    ],
  };
}

/**
 * A CI run's row: its page on GitHub, and the minion it tests.
 * @param {Element} row
 * @param {HTMLAnchorElement} run
 * @returns {MenuSpec}
 */
function ciMenu(row, run) {
  const who = /** @type {HTMLAnchorElement | null} */ (row.querySelector('a.ci-run-who'));
  return {
    ...KIND.ci,
    name: shorten(run.textContent),
    foot: FOOT,
    items: [...pointItems(row), { label: 'Open on GitHub', icon: '↗', run: () => run.click() }, who && { label: `Open ${shorten(who.textContent, 40)}`, icon: '→', run: () => who.click() }, { label: 'Copy link', icon: '🔗', run: () => copy(run.href, 'Link') }],
  };
}

/**
 * An app's icon on the rail.
 * @param {HTMLAnchorElement} a
 * @returns {MenuSpec}
 */
function appMenu(a) {
  const name = a.querySelector('.label')?.textContent ?? '';
  const app = /** @type {string} */ (a.dataset.app);
  const reload = appReload(app);
  const scheme = a.dataset.scheme; // only when you're in it
  const hide = () => {
    hideApp(app, true);
    toast(`${name} hidden from your rail`, { undo: { run: () => hideApp(app, false), live: () => appHidden(app) } });
  };
  return {
    ...KIND.app,
    name,
    foot: FOOT,
    items: [
      ...pointItems(a),
      { label: `Open ${name}`, icon: '→', keys: 'Enter', run: () => a.click() },
      scheme ? { label: 'Go to its scheme', icon: '💬', run: () => (location.hash = `#/p/${scheme}`) } : null,
      newTab(a.href),
      reload && { label: `Reload ${name}`, icon: '↻', run: reload },
      { label: 'Copy link', icon: '🔗', run: () => copy(a.href, 'Link') },
      '-',
      needsServer({ label: 'Hide from my rail', icon: '◌', run: hide }),
    ],
  };
}

/**
 * @param {Element} msg
 * @param {HTMLFormElement | null | undefined} form
 * @returns {MenuSpec}
 */
function messageMenu(msg, form) {
  drawAll(msg); // the whole message, not its first part (#3110)
  const text = [...msg.children]
    .filter((c) => !c.classList.contains('who'))
    .map((c) => /** @type {HTMLElement} */ (c).innerText)
    .join('\n')
    .trim();
  // The select bar's list (#1133) for the whole message, so Reply, Ask on the side and Copy link have one home.
  const acts = form ? Object.fromEntries(selectionActions({ text, first: msg, single: true }, form).map((a) => [a.id, a])) : {};
  return {
    ...KIND.message,
    name: shorten(text, 50),
    foot: FOOT,
    items: [
      ...pointItems(msg),
      acts.reply && { label: 'Reply with a quote', icon: '❝', run: acts.reply.run },
      acts.aside && { label: 'Ask on the side', icon: '💬', run: acts.aside.run },
      { label: 'Copy text', icon: '⧉', run: () => copy(text, 'Text') },
      acts.link && { label: 'Copy link to message', icon: '🔗', run: acts.link.run },
    ],
  };
}

/**
 * @param {Element} pre
 * @param {Element} msg
 * @param {HTMLFormElement | null | undefined} form
 * @returns {MenuSpec}
 */
function codeMenu(pre, msg, form) {
  const nth = [...msg.querySelectorAll('pre')].indexOf(/** @type {HTMLPreElement} */ (pre));
  drawAll(msg);
  pre = msg.querySelectorAll('pre')[nth] ?? pre; // drawing the rest may have made it anew (#3130)
  const code = (pre.querySelector('code') ?? pre).textContent.replace(/\n$/, '');
  const reply = form && selectionActions({ text: `\`\`\`\n${code}\n\`\`\``, first: msg, single: true }, form).find((a) => a.id === 'reply');
  const button = pre.querySelector('.cui-copy');
  return {
    ...KIND.code,
    name: shorten(code.split('\n')[0], 50),
    foot: FOOT,
    items: [
      ...pointItems(pre),
      // The block's own Copy button, so a shell block copies as it does there (copyPayload).
      { label: 'Copy code', icon: '⧉', run: () => (button ? /** @type {HTMLElement} */ (button).click() : copy(code, 'Code')) },
      reply && { label: 'Reply about this code', icon: '❝', run: reply.run },
    ],
  };
}

/**
 * @param {HTMLAnchorElement} a
 * @returns {MenuSpec}
 */
function fileMenu(a) {
  const path = a.dataset.file;
  const m = /^#\/f\/(\d+)\//.exec(a.getAttribute('href') ?? '');
  // A row of the Files page or the artifacts panel knows its file: where it's served, its pin, whose chat linked it.
  const { file, src } = fileRows.get(a) ?? {};
  const from = file && 'ticket_number' in file && file.ticket_kind === 'ticket' && file.ticket_number != null ? { ref: `#${file.ticket_number}`, hash: `#/p/${file.project_id}/t/${file.ticket_number}` } : null;
  const download = src ? abs(`${src}&download`) : a.hasAttribute('download') ? a.href : m && path ? abs(`api/tickets/${m[1]}/file?path=${encodeURIComponent(path)}&download`) : null;
  return {
    ...KIND.file,
    name: a.querySelector('.name, .caption')?.textContent || path || a.textContent,
    foot: FOOT,
    items: [
      ...pointItems(a),
      { label: 'Open', icon: '→', keys: 'Enter', run: () => a.click() },
      newTab(a.href),
      // `download` can be '' (falsy, skipped like false by the menu)
      /** @type {MenuItem | false} */ (download && { label: 'Download', icon: '⤓', run: () => Object.assign(document.createElement('a'), { href: download, download: '' }).click() }),
      file && needsServer({ label: file.pinned_at ? 'Unpin' : 'Pin to the artifacts panel', icon: file.pinned_at ? '★' : '☆', run: () => setPinned(file, !file.pinned_at) }),
      from && { label: `Open ${from.ref}, which linked it`, icon: '💬', run: () => (location.hash = from.hash) },
      { label: 'Copy link', icon: '🔗', run: () => copy(a.href, 'Link') },
    ],
  };
}

/**
 * @param {HTMLElement} card
 * @returns {MenuSpec}
 */
function cardMenu(card) {
  const ticket = view?.ticket ?? view?.coordinator;
  const id = card.dataset.cardEvent;
  const linkItem = (id && ticket && { label: 'Copy link to card', icon: '🔗', run: () => copy(abs(jumpHref(ticket, id)), 'Link') }) || null; // the menu drops any falsy item, so '' and null are the same
  const title = /** @type {HTMLElement | null} */ (card.querySelector('.qtitle, .q'))?.innerText.split('\n')[0];
  /** @type {MenuItem[]} */
  let answers = [];
  if (card.classList.contains('answered')) {
    const picked = [.../** @type {NodeListOf<HTMLElement>} */ (card.querySelectorAll('.opt.picked'))].map((b) => b.dataset.label).filter(Boolean);
    const said = [...card.querySelectorAll('.muted')].map((e) => e.textContent).find((x) => /^(Answered|Dismissed|Saved) by |^Settled/.test(x));
    const who = said?.match(/^Answered by (.+)/)?.[1];
    answers = [{ label: picked.length ? `Answered: ${picked.join(', ')}${who ? ` · ${who}` : ''}` : (said ?? 'Answered'), icon: '✓', disabled: true }];
  } else if (card.matches('[data-single]:not(.held)')) {
    // One pick-one question: pick the option, then the card's own Send.
    answers = [.../** @type {NodeListOf<HTMLElement>} */ (card.querySelectorAll('[data-q="0"] .opt[data-label]:not(.pic)'))].map((opt, i) =>
      needsServer({
        label: `Answer: ${opt.dataset.label}`,
        icon: i ? '○' : '✓',
        run: () => {
          if (!opt.classList.contains('picked')) opt.click();
          /** @type {HTMLElement | null} */ (card.querySelector('.qsend'))?.click();
        },
      }),
    );
  }
  return { ...KIND.card, name: shorten(title, 50), foot: FOOT, items: [...pointItems(card), ...answers, linkItem] };
}

/**
 * A release's number (releases.js's versionLink) and the row it sits in, when the click is on either.
 * @param {Element} target
 */
function releaseOf(target) {
  const own = target.closest('[data-version]');
  const row = own?.closest('.rel-row, .rel-current, .rel-card-sm, .rel-grid-row') ?? target.closest('.rel-row, .rel-current, .rel-card-sm.live, .rel-grid-row');
  const ver = own ?? row?.querySelector('[data-version]');
  return ver ? { ver: /** @type {HTMLAnchorElement} */ (ver), row: row ?? ver } : null;
}

/**
 * @param {HTMLAnchorElement} ver
 * @param {Element} row
 * @returns {MenuSpec}
 */
function releaseMenu(ver, row) {
  const name = /** @type {string} */ (ver.dataset.version);
  const dl = /** @type {HTMLAnchorElement | null} */ (row.querySelector('a[download]'));
  return {
    ...KIND.release,
    name: [row.querySelector('.rel-name')?.textContent, name].filter(Boolean).join(' '),
    foot: FOOT,
    items: [
      ...pointItems(row),
      { label: `Copy version ${name}`, icon: '⧉', run: () => copy(name, name) },
      /** @type {MenuItem | false} */ (ver.href && { label: 'Open release', icon: '→', run: () => window.open(ver.href, '_blank', 'noopener') }),
      dl && { label: 'Copy download link', icon: '⤓', run: () => copy(dl.href, 'Download link') },
    ],
  };
}

/**
 * @param {HTMLAnchorElement} a
 * @returns {MenuSpec}
 */
function linkMenu(a) {
  return { ...KIND.link, name: shorten(a.textContent) || a.href, foot: FOOT, items: [...pointItems(a), { label: 'Open', icon: '→', run: () => a.click() }, newTab(a.href), { label: 'Copy link address', icon: '🔗', run: () => copy(a.href, 'Link') }] };
}

/**
 * In the desktop app every menu ends with Inspect (#1665): DevTools on what was right-clicked, or the focused thing's middle from the keyboard.
 * @param {MenuSpec | null} spec
 * @param {Element} target
 * @param {MouseEvent | null} e
 * @returns {MenuSpec | null}
 */
function withInspect(spec, target, e) {
  if (!spec) return null;
  const r = target.getBoundingClientRect();
  const [x, y] = e?.clientX || e?.clientY ? [e.clientX, e.clientY] : [r.left + r.width / 2, r.top + r.height / 2];
  return { ...spec, items: [...spec.items, '-', { label: 'Inspect', icon: '⌕', keys: 'Ctrl+Shift+I', run: () => /** @type {NonNullable<typeof desktopBridge>} */ (desktopBridge).inspect?.(x, y) }] };
}

// A phone's long press (#1664) opens the sheet on the things Cara listed (rows, cards, files, code blocks, releases,
// links), not on message text, which keeps the phone's own selection, or on bare page and part menus.
const LONG_PRESS = new Set(['Scheme', 'Minion', 'Taskmaster', 'Card', 'File', 'Code block', 'Release', 'Link', 'Schedule', 'Computer', 'CI run']);
mountMenus({
  menuFor: desktop ? (target, e) => withInspect(menuFor(target), target, /** @type {MouseEvent | null} */ (e)) : menuFor,
  longPress: (t, spec) => LONG_PRESS.has(/** @type {string} */ (spec.kind)) && !t.closest('[data-reorder]'),
});
