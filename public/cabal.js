// A cabal's board for people (#2090): the ledger panel over the composer in the lead's chat, and the board's own page at
// #/p/N/cabal/M. Both draw the same ledger (Josh, 2026-11-25, picked "A · A ledger"): one row per member, open ones
// first and a blocking ask pinned on top, a red-run line when the lead set one (both collapsed lines since #2289), and "Roster of N, nobody started yet"
// before anyone starts. It only reads: src/cabal-board.ts builds the board, and people answer by writing in the lead's chat.
import { ago, api, h, icon, threadHref, view } from './base.js';
import { shortDuration } from './chattext.js';
import { emptyCard, schemeTag, toneChip } from './look.js';
import { span } from './threadstate.js';
import { loadingLine } from './ui/state.js';
import { pollWhileVisible } from './ui/visible.js';

/**
 * @typedef {'roster' | 'sealed' | 'running' | 'idle' | 'shipping' | 'blocked' | 'merged' | 'shipped' | 'done' | 'closed'} MemberState
 * @typedef {{ row: number, label: string, title: string, number: number | null, project_id: number | null, scheme: string | null, open: boolean, lane: string, role: string, state: MemberState, word: string, after: string | null, note: string, note_at: number | null, status_note?: string, status_at?: number | null, spend: number, risk: string | null, claims: string[], files: string[], doubled: string[] }} BoardMember
 * @typedef {{ id: number, from: string, number: number | null, scheme: string | null, text: string, blocking: boolean, opened_at: number, answer: string | null, answered_at: number | null }} BoardAsk
 * @typedef {{ lead: { id: number, number: number | null, title: string, spend: number, project_id: number, open: boolean }, name: string, kind: 'build' | 'goal', build: number | null, members: BoardMember[], asks: BoardAsk[], log: { at: number, by: string, text: string }[], red: { text: string, at: number } | null, counts: { members: number, started: number, merged: number, open: number, running: number, spend: number } }} Board
 * @typedef {{ grunt: string | null, more: number, doing: string | null, call: number | null, quiet_at: number | null, started: number, waits: boolean }} Life a running member's sign of life (src/cabal-pulse.ts)
 * @typedef {{ mark: string, now: number, live: Record<number, Life> }} Pulse
 * @typedef {'open' | 'all' | 'done'} Filter
 * @typedef {{ filter: Filter, open: number | null, shown: boolean, lines: Set<string>, pulse?: Pulse | null }} LedgerState
 */

/** @type {Record<MemberState, string>} the chip's tone (public/ui/base.css) */
const TONE = { roster: 'neutral', sealed: 'neutral', running: 'info', idle: 'warn', shipping: 'ok', blocked: 'danger', merged: 'ok', shipped: 'ok', done: 'ok', closed: 'neutral' };
const DONE = new Set(['merged', 'shipped', 'done', 'closed']);
/** What a Plot calls its finished members: without a branch, some ship nothing (#3193). @param {Board} b */
const doneWord = (b) => (b.kind === 'build' ? 'merged' : 'done');
export const money = (/** @type {number} */ n) => `$${n < 100 ? n.toFixed(2) : n.toFixed(0)}`;
const clock = (/** @type {number} */ ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** @param {number} projectId @param {number | null} number the lead's #N */
export const cabalHref = (projectId, number) => `#/p/${projectId}/cabal/${number}`;

/** "Build 7 cabal" and "Build 7's Overseer #1935": the names people read (code says lead). */
const overseer = (/** @type {Board} */ b) => `${b.name}${/s$/i.test(b.name) ? "'" : "'s"} Overseer${b.lead.number ? ` #${b.lead.number}` : ''}`;

/** Where a segment sits in a meter: -1 closed without finishing (dropped, replaced, or it never said), 0 finished, 0.5 shipping (nearly done, #2444), 1 at work, 2 not started. Both meters (the Plot card's and the chat strip's) sort by it. */
export const stage = (/** @type {string} */ state) => (['merged', 'shipped', 'done'].includes(state) ? 0 : state === 'shipping' ? 0.5 : ['running', 'blocked', 'idle'].includes(state) ? 1 : state === 'closed' ? -1 : 2);

/** Items in the meter's order, closed without finishing then finished then at work then not started, roster order within each (Cara, 2026-11-28: "both should have the green on the left"; 2026-12-31, on the striped ones: "maybe they should be at the beginning? that way the stuff left at the end is what is needed to finish the plot?"). @template T @param {T[]} items @param {(item: T) => string} state */
export const inMeterOrder = (items, state) => [...items].sort((a, b) => stage(state(a)) - stage(state(b)));

/** A segment's hover words: who it is, and its state, with why a striped one closed. @param {{ label: string, number: number | null, title: string }} m @param {{ state: string, word: string }} now */
export function segmentTitle(m, now) {
  const why = now.state !== 'closed' ? now.word : now.word === 'replaced' ? 'replaced by another minion' : now.word === 'dropped' ? 'dropped' : 'closed without saying why';
  return `${[m.label, m.number != null ? `#${m.number}` : '', m.title].filter(Boolean).join(' ')}: ${why}`;
}

/** The header line and the meter: one segment a member, in its state's colour. @param {Board} b @param {number} projectId */
function boardHead(b, projectId) {
  const k = b.counts;
  return [
    h(
      'div',
      { class: 'cabal-head' },
      h('b', {}, /^Plot \d/.test(b.name) ? b.name : `${b.name} Plot`),
      h(
        'span',
        { class: 'cabal-sub' },
        b.lead.open === false ? h('span', {}, overseer(b)) : h('a', { href: threadHref({ id: b.lead.id, project_id: b.lead.project_id ?? projectId, number: b.lead.number, kind: 'ticket' }) }, overseer(b)),
        ` · ${k.merged} ${doneWord(b)} · ${k.open} open · ${k.running} running · ${money(k.spend)} spent`,
      ),
    ),
    h('div', { class: 'cabal-meter' }, ...inMeterOrder(b.members, (m) => m.state).map((m) => h('i', { 'data-s': m.state, title: segmentTitle(m, m) }))),
  ];
}

/** The line's separator: the summary is a flex row, which drops plain spaces at its items' edges. */
const SEP = '\u00a0·\u00a0';

/** How long an ask has waited: "just now", "12 min", "1h 5m". @param {number} ms */
const waited = (ms) => (ms < 60_000 ? 'just now' : ms < 3_600_000 ? `${Math.floor(ms / 60_000)} min` : shortDuration(ms));

/** Text with its `code` spans. @param {string} text */
const inline = (text) => text.split(/`([^`]+)`/).map((part, i) => (i % 2 ? h('code', {}, part) : part));

/**
 * An ask's one line as its parts (#2289): its "1) … 2) …" forks, when it numbers two or more in order, and each part's
 * "Recommended: …" split out. Asks are stored as one line (the route folds line breaks), so this is all the shape they have.
 * @param {string} text
 */
export function askParts(text) {
  /** @type {{ at: number, len: number }[]} */
  const marks = [];
  const plain = text.replace(/`[^`]*`/g, (c) => '_'.repeat(c.length)); // a `1) …` inside code is not a fork
  for (const m of plain.matchAll(/(^|\s)(\d)\)\s+/g)) if (Number(m[2]) === marks.length + 1) marks.push({ at: /** @type {number} */ (m.index) + m[1].length, len: m[0].length - m[1].length });
  const forks = marks.length >= 2 ? marks.map((m, i) => text.slice(m.at + m.len, marks[i + 1]?.at ?? text.length).trim()) : [];
  const split = (/** @type {string} */ part) => {
    const i = part.replace(/`[^`]*`/g, (c) => '_'.repeat(c.length)).search(/\bRecommended:\s*/i);
    return i < 0
      ? { text: part, rec: '' }
      : {
          text: part.slice(0, i).trim(),
          rec: part
            .slice(i)
            .replace(/^Recommended:\s*/i, '')
            .trim(),
        };
  };
  return { intro: split((forks.length ? text.slice(0, marks[0].at) : text).trim()), forks: forks.map(split) };
}

/** A part of an ask: its words, a short "Title: " in bold, and its recommendation called out. @param {{ text: string, rec: string }} part @param {boolean} titled */
function askPart(part, titled) {
  const c = titled ? part.text.indexOf(': ') : -1;
  return [part.text ? h('div', {}, ...(c > 0 && c <= 60 ? [h('b', {}, part.text.slice(0, c)), ': ', inline(part.text.slice(c + 2))] : [inline(part.text)])) : null, part.rec ? h('div', { class: 'cabal-rec' }, h('b', {}, 'Recommended'), ' ', inline(part.rec)) : null];
}

/**
 * One collapsed line in the chat's toggle style (.msg.coord, as the "messages between" row): what it is and how long
 * it has waited, the full text behind the toggle. `key` keeps it open across redraws.
 * @param {LedgerState} s @param {string} key @param {(string | Node)[]} who @param {string} preview @param {(Node | null)[]} body @param {string | null} [tone]
 */
function line(s, key, who, preview, body, tone) {
  return h(
    'details',
    { class: 'msg coord cabal-line', 'data-tone': tone ?? null, open: s.lines.has(key), ontoggle: (/** @type {Event} */ e) => (/** @type {HTMLDetailsElement} */ (e.currentTarget).open ? s.lines.add(key) : s.lines.delete(key)) },
    h('summary', {}, h('span', { class: 'who' }, ...who), h('span', { class: 'preview' }, preview)),
    h('div', { class: 'cabal-line-body' }, ...body),
  );
}

/** An ask as a line: who asked and how long it waits, or "answered"; open, its forks and the Overseer's answer. @param {Board} b @param {BoardAsk} a @param {LedgerState} s @param {((a: BoardAsk) => void) | null} reply */
function askLine(b, a, s, reply) {
  const open = a.answered_at == null;
  const parts = askParts(a.text);
  const from = `${a.from}${a.number ? ` ${a.scheme ? `${a.scheme} ` : ''}#${a.number}` : ''}`;
  return line(
    s,
    `ask-${a.id}`,
    [h('span', { class: 'name' }, `${from} asked the Overseer`), ...(open ? [...(a.blocking ? [h('span', {}, SEP, h('b', { class: 'cabal-blocking' }, 'blocking'))] : []), h('span', {}, `${SEP}${waited(Date.now() - a.opened_at)}`)] : [h('span', {}, SEP, h('span', { class: 'cabal-answered' }, 'answered'))])],
    a.text,
    [
      ...askPart(parts.intro, false),
      parts.forks.length ? h('ol', { class: 'cabal-forks' }, ...parts.forks.map((f) => h('li', {}, ...askPart(f, true)))) : null,
      a.answer != null ? h('div', { class: 'cabal-answer' }, h('div', { class: 'cabal-when' }, `${overseer(b)} answered${a.answered_at ? ` · ${clock(a.answered_at)}` : ''}`), h('div', {}, inline(a.answer))) : null,
      open && reply ? h('div', {}, h('button', { type: 'button', class: 'small secondary', onclick: () => reply(a) }, 'Reply')) : null,
    ],
    open && a.blocking ? 'blocking' : open ? null : 'answered',
  );
}

/**
 * The red-run line, then the asks as lines: open ones, blocking first (in a chat, only the first blocking one), then on the page
 * the newest answered ones. Nothing here asks a person: a member's ask is for the Overseer, which posts a card itself.
 * @param {Board} b @param {LedgerState} s @param {boolean} all @param {((a: BoardAsk) => void) | null} reply
 */
function pinned(b, s, all, reply) {
  const out = [];
  if (b.red) out.push(line(s, 'red', [h('span', { class: 'name' }, h('b', { class: 'cabal-blocking' }, 'Red run')), h('span', {}, `${SEP}${clock(b.red.at)}`)], b.red.text, [h('div', {}, inline(b.red.text))], 'red'));
  const open = b.asks.filter((a) => a.answered_at == null);
  const asks = [...open.filter((a) => a.blocking), ...open.filter((a) => !a.blocking)];
  const shown = all ? asks : asks.filter((a) => a.blocking).slice(0, 1); // the chat pins the first blocking ask (the picked ledger)
  for (const a of shown) out.push(askLine(b, a, s, reply));
  if (all) for (const a of b.asks.filter((x) => x.answered_at != null).sort((x, y) => (y.answered_at ?? 0) - (x.answered_at ?? 0))) out.push(askLine(b, a, s, null));
  const rest = asks.length - shown.length;
  if (rest > 0) out.push(h('a', { class: 'cabal-more', href: cabalHref(/** @type {number} */ (b.lead.project_id), b.lead.number) }, `${rest} more open ask${rest === 1 ? '' : 's'} on the board →`));
  return out.length ? [h('div', { class: 'cabal-lines' }, ...out)] : [];
}

/**
 * What a row says under "Note or waits on", and when that was written (#3196): the newer of the member's board note and its
 * own status note, else what it waits on or its risk. A status note with no time is from before times were kept: any board note beats it.
 * @param {BoardMember} m @returns {{ text: string, at: number | null }}
 */
export function noteOf(m) {
  if (m.status_note && (m.note ? (m.status_at ?? 0) > (m.note_at ?? 0) : !m.after && !DONE.has(m.state))) return { text: m.status_note, at: m.status_at ?? null };
  if (m.note) return { text: m.note, at: m.note_at };
  return { text: m.after ? `after ${m.after}` : DONE.has(m.state) && m.risk ? `${m.word} · risk ${m.risk}` : '', at: null };
}

/** A running member's line in words (#3196): how long since its last call, then what runs now. The time leads, so a cut line never loses it. @param {Life} l @param {number} now the pulse's own clock @returns {{ text: string, tone: 'waits' | 'quiet' | null }} */
export function lifeText(l, now) {
  if (l.waits) return { text: "Waiting on a person's answer", tone: 'waits' };
  const what = l.grunt ? `${l.more ? `${l.more + 1} Grunts` : 'Grunt'}: ${l.grunt}` : (l.doing ?? '');
  const ms = Math.max(0, now - (l.call ?? l.started));
  const since = ms < 60_000 ? `${Math.floor(ms / 1000)}s` : span(ms);
  const quiet = l.quiet_at != null && now >= l.quiet_at;
  if (!quiet && l.call == null) return { text: `Turn started ${since} ago, no call yet`, tone: null };
  return { text: [quiet ? `No call for ${since}` : `Last call ${since} ago`, what].filter(Boolean).join(' · '), tone: quiet ? 'quiet' : null };
}

/** Fill a row's sign of life and note age from the newest pulse, in place: the row keeps its focus and its open details. @param {HTMLElement} root @param {LedgerState} s */
function paintLife(root, s) {
  for (const row of /** @type {NodeListOf<HTMLElement>} */ (root.querySelectorAll('.cabal-row'))) {
    const life = s.pulse?.live[Number(row.dataset.row)];
    const said = life && lifeText(life, s.pulse?.now ?? 0);
    if (said?.tone) row.dataset.life = said.tone;
    else delete row.dataset.life;
    for (const el of /** @type {NodeListOf<HTMLElement>} */ (row.querySelectorAll('.cabal-life'))) {
      el.hidden = !said;
      el.textContent = said?.text ?? '';
    }
    for (const el of /** @type {NodeListOf<HTMLElement>} */ (row.querySelectorAll('.cabal-age'))) el.textContent = `${ago(Number(el.dataset.at))} · `;
  }
}

/** A row's sign of life over its note: in the note's column, or on a phone under the piece's name. @param {BoardMember} m @param {string} cls */
function noteBlock(m, cls) {
  const note = noteOf(m);
  return h('div', { class: cls }, h('div', { class: 'cabal-life', hidden: true }), note.text ? h('div', { class: 'cabal-said' }, note.at ? h('span', { class: 'cabal-age', 'data-at': String(note.at) }) : null, note.text) : null);
}

/**
 * The ledger table, open members first (the board's own order), with a row opening to its claims and what it waits on.
 * @param {Board} b @param {LedgerState} s @param {number} projectId @param {() => void} redraw
 */
function ledger(b, s, projectId, redraw) {
  if (b.counts.started === 0 && b.members.length) return [emptyCard(`Roster of ${b.members.length}, nobody started yet.`, `${overseer(b)} starts the first ones once the go lands, then chains the rest.`, { mark: '▦', hue: 'running' }), table(b.members, b, s, projectId, redraw)];
  const rows = b.members.filter((m) => s.filter === 'all' || (s.filter === 'done' ? stage(m.state) === 0 : !DONE.has(m.state)));
  if (!rows.length) return emptyCard(s.filter === 'done' ? `Nothing ${doneWord(b)} yet.` : 'Nobody open.', '', { mark: '·' });
  return table(rows, b, s, projectId, redraw);
}

/** @param {BoardMember[]} rows @param {Board} b @param {LedgerState} s @param {number} projectId @param {() => void} redraw */
function table(rows, b, s, projectId, redraw) {
  const toggle = (/** @type {number} */ row) => {
    s.open = s.open === row ? null : row;
    redraw();
  };
  const el = h(
    'table',
    { class: 'cabal-ledger' },
    h('thead', {}, h('tr', {}, h('th', {}), h('th', {}, 'Piece'), h('th', {}, 'State'), h('th', { class: 'cabal-note-col' }, 'Note or waits on'), h('th', { class: 'num' }, 'Spent'))),
    h(
      'tbody',
      {},
      ...rows.flatMap((m) => {
        const open = s.open === m.row;
        const tr = h(
          'tr',
          { class: `cabal-row${open ? ' open' : ''}`, 'data-row': String(m.row), tabindex: '0', 'aria-expanded': String(open), onclick: () => toggle(m.row), onkeydown: (/** @type {KeyboardEvent} */ e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggle(m.row)) },
          h('td', {}, h('span', { class: 'cabal-dot', 'data-s': m.state })),
          h(
            'td',
            {},
            m.label ? h('b', {}, m.label, ' ') : null,
            m.title,
            ' ',
            m.scheme ? [schemeTag(m.scheme), ' '] : null,
            h('span', { class: 'num' }, m.number ? `#${m.number}` : 'roster'),
            m.doubled.length ? h('span', { class: 'cabal-doubled', title: `Another member lists ${m.doubled.join(', ')}` }, ' ⚠ shared file') : null,
            noteBlock(m, 'cabal-narrow cabal-note'),
          ),
          h('td', {}, toneChip(m.state === 'roster' && m.word.startsWith('asked ') ? 'warn' : TONE[m.state], m.word)), // asked of another scheme: waiting on its Taskmaster
          h('td', { class: 'cabal-note-col' }, noteBlock(m, 'cabal-note')),
          h('td', { class: 'num' }, m.spend ? money(m.spend) : '–'),
        );
        if (!open) return [tr];
        const files = m.claims.length ? m.claims : m.files;
        const ask = b.asks.find((a) => a.answered_at == null && a.number != null && a.number === m.number && a.scheme === m.scheme);
        const det = h(
          'td',
          { colspan: '4', class: 'cabal-det' },
          h('div', {}, m.claims.length ? 'Claims: ' : 'Expects to touch: ', ...(files.length ? files.map((f) => [h('code', {}, f), ' ']) : ['none yet'])),
          m.doubled.length ? h('div', { class: 'cabal-doubled' }, 'Also listed by another member: ', ...m.doubled.map((f) => [h('code', {}, f), ' '])) : null,
          m.after ? h('div', {}, `Starts when ${m.after} is ${b.kind === 'build' ? `merged into ${b.name}` : 'shipped'}.`) : null,
          m.state === 'merged' ? h('div', {}, `Merged: its head is in build/${b.build}.`) : null,
          m.risk ? h('div', {}, `Risk ${m.risk}.`) : null,
          noteOf(m).at ? h('div', {}, `Note set ${clock(/** @type {number} */ (noteOf(m).at))}.`) : null,
          ask ? h('div', { class: 'cabal-ask-line' }, h('b', {}, ask.blocking ? 'Ask, blocking: ' : 'Ask: '), ask.text) : null,
          m.scheme ? h('div', {}, `Runs and ships in ${m.scheme}${b.kind === 'build' ? `, never into ${b.name}` : ''}.`) : null,
          m.number && m.open !== false ? h('a', { href: `#/p/${m.project_id ?? projectId}/t/${m.number}` }, `Open ${m.scheme ? `${m.scheme} ` : ''}#${m.number}'s chat →`) : null,
        );
        return [tr, h('tr', { class: 'cabal-det-row' }, h('td', {}), det)];
      }),
    ),
  );
  paintLife(el, s);
  return el;
}

/** How often an open board asks for its pulse. */
const PULSE_MS = 10_000;
/** @type {(() => void) | null} stops it */
let pulsing = null;

/** The boards on show: the chat's panel and the page. */
const onShow = () => [
  ...(panel?.board && view?.ticket?.id === panel.ticket ? [{ b: panel.board, s: panel.s, root: document.getElementById('chat-cabal'), reread: () => renderCabalPanel(true) }] : []),
  ...(page?.board && page.el.isConnected
    ? [
        {
          b: page.board,
          s: page.s,
          root: page.el,
          reread: (
            (p) => () =>
              readPage(p)
          )(page),
        },
      ]
    : []),
];

/** Ask for the pulse while a board is on show, and stop once none is. A member whose state or note changed has the board read again; a read that fails leaves the row as it was, so a lost connection never reads as a quiet member. */
function keepPulse() {
  pulsing ??= pollWhileVisible(beat, PULSE_MS);
}

async function beat() {
  const boards = onShow();
  if (!boards.length) {
    pulsing?.();
    pulsing = null;
    return;
  }
  for (const { b, s, root, reread } of boards) {
    const got = /** @type {{ pulse: Pulse } | null} */ (await api(`api/projects/${b.lead.project_id}/cabal/${b.lead.number}/pulse`).catch(() => null));
    if (!got) continue;
    const mark = s.pulse?.mark ?? '';
    s.pulse = { ...got.pulse, mark }; // the board's own read brings its mark, so one that fails is asked for again
    if (root) paintLife(root, s);
    if (mark !== got.pulse.mark) reread();
  }
}

/** Open / All / Merged: the filter row. @param {Board} b @param {LedgerState} s @param {() => void} redraw */
function filters(b, s, redraw) {
  /** @type {[Filter, string][]} */
  const tabs = [
    ['open', 'Open'],
    ['all', 'All'],
    ['done', b.kind === 'build' ? 'Merged' : 'Done'],
  ];
  return h(
    'span',
    { class: 'cabal-seg', role: 'group', 'aria-label': 'Show' },
    ...tabs.map(([f, word]) =>
      h(
        'button',
        {
          type: 'button',
          'aria-pressed': String(s.filter === f),
          onclick: () => {
            s.filter = f;
            redraw();
          },
        },
        word,
      ),
    ),
  );
}

/** The lead's log, newest last. @param {Board} b */
const logList = (b) => (b.log.length ? h('ul', { class: 'cabal-log' }, ...b.log.map((l) => h('li', {}, h('span', { class: 'cabal-when' }, clock(l.at)), ' ', l.text))) : null);

// ——— The panel in the lead's chat ———

/** @typedef {{ ticket: number, board: Board | null, read: boolean, s: LedgerState }} Panel */
/** @type {Panel | null} */
let panel = null;

/** Fill #chat-cabal for the chat on show: the board this minion leads, else nothing. Reads it again when `fresh`. */
export async function renderCabalPanel(fresh = false) {
  const slot = document.getElementById('chat-cabal');
  const t = view?.ticket;
  if (!slot || !t) return;
  if (!panel || panel.ticket !== t.id) panel = { ticket: t.id, board: null, read: false, s: { filter: 'open', open: null, shown: false, lines: new Set() } };
  const mine = panel;
  // An empty slot is a chat just come back to: what ran when it was left may be long over.
  if (fresh || !mine.read || (mine.board && !slot.childElementCount)) {
    if (mine.board) drawPanel(slot, mine);
    mine.read = true; // once a chat open, then on the stream's news: every head redraw calls this
    const r = await api(`api/tickets/${t.id}/cabal`).catch(() => null);
    if (panel !== mine) return; // another chat opened meanwhile
    if (r) {
      mine.board = r.lead === t.id ? /** @type {Board} */ (r.board) : null;
      mine.s.pulse = r.pulse;
    }
    if (mine.board) keepPulse();
  }
  drawPanel(slot, mine);
}

/** @param {HTMLElement} slot @param {Panel} p */
function drawPanel(slot, p) {
  const b = p.board;
  slot.hidden = !b;
  if (!b) return slot.replaceChildren();
  const projectId = view?.ticket?.project_id ?? 0;
  const redraw = () => drawPanel(slot, p);
  // Reply puts "About ask N" in the composer: people answer the Overseer in its own chat.
  const reply = (/** @type {BoardAsk} */ a) => {
    const box = /** @type {HTMLTextAreaElement | null | undefined} */ (slot.closest('form')?.querySelector('[data-part="message-box"]'));
    if (!box) return;
    box.value = `About ask ${a.id} (${a.from}): ${box.value}`;
    box.focus();
    box.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const toggle = h(
    'button',
    {
      type: 'button',
      class: 'small secondary',
      'aria-expanded': String(p.s.shown),
      onclick: () => {
        p.s.shown = !p.s.shown;
        redraw();
      },
    },
    p.s.shown ? 'Hide ledger' : 'Ledger',
  );
  const top = slot.querySelector('.cabal-scroll')?.scrollTop ?? 0; // a pulse can redraw while someone reads down the ledger
  slot.replaceChildren(
    h(
      'div',
      { class: 'cabal-panel' },
      h('div', { class: 'cabal-bar' }, ...boardHead(b, projectId), h('span', { class: 'cabal-acts' }, toggle, h('a', { class: 'small', href: cabalHref(projectId, b.lead.number) }, 'Board →'))),
      ...pinned(b, p.s, false, reply),
      p.s.shown ? h('div', { class: 'cabal-scroll' }, h('div', { class: 'cabal-tools' }, filters(b, p.s, redraw)), ledger(b, p.s, projectId, redraw)) : null,
    ),
  );
  const scroll = slot.querySelector('.cabal-scroll');
  if (scroll) scroll.scrollTop = top;
}

// ——— The board's own page ———

/** @type {{ el: HTMLElement, projectId: number, number: number, board: Board | null, error: string | null, s: LedgerState } | null} */
let page = null;

/** The page at #/p/N/cabal/M, M the lead's #N. @param {number} projectId @param {number} number */
export function cabalPage(projectId, number) {
  const el = h('section', { class: 'artifacts-main cabal-main' }, loadingLine('Reading the board…'));
  page = { el, projectId, number, board: null, error: null, s: { filter: 'open', open: null, shown: true, lines: new Set() } };
  readPage(page);
  return el;
}

/** @param {NonNullable<typeof page>} p */
async function readPage(p) {
  try {
    const r = /** @type {{ board: Board, pulse?: Pulse }} */ (await api(`api/projects/${p.projectId}/cabal/${p.number}`));
    p.board = r.board;
    p.s.pulse = r.pulse;
    keepPulse();
    p.error = null;
  } catch (ex) {
    p.error = ex instanceof Error ? ex.message : String(ex);
  }
  drawPage(p);
}

/** @param {NonNullable<typeof page>} p */
function drawPage(p) {
  const b = p.board;
  const head = h(
    'div',
    { class: 'ticket-head' },
    h('div', { class: 'row' }, h('h2', {}, b ? (/^Plot \d/.test(b.name) ? b.name : `${b.name} Plot`) : 'Plot board'), h('span', { class: 'spacer' }), h('a', { class: 'close-view', href: `#/p/${p.projectId}/t/${p.number}`, title: "Back to the Overseer's chat", 'aria-label': 'Close' }, icon('close'))),
  );
  if (!b) return p.el.replaceChildren(head, emptyCard('No board here.', p.error ?? '', { mark: '?' }));
  const redraw = () => drawPage(p);
  p.el.replaceChildren(
    head,
    h(
      'div',
      { class: 'cabal-panel cabal-page' },
      h('div', { class: 'cabal-bar' }, ...boardHead(b, p.projectId), h('span', { class: 'cabal-acts' }, filters(b, p.s, redraw))),
      ...pinned(b, p.s, true, null),
      ledger(b, p.s, p.projectId, redraw),
      b.log.length ? h('h3', { class: 'cabal-log-head' }, `${overseer(b)}'s log`) : null,
      logList(b),
    ),
  );
}

/** The stream's { type: 'cabal', projectId, lead } (a board changed): read again what is on show. @param {{ projectId: number, lead: number }} msg */
export function onCabalNews(msg) {
  if (panel?.ticket === msg.lead && view?.ticket?.id === msg.lead) renderCabalPanel(true);
  if (page?.el.isConnected && page.projectId === msg.projectId && page.board?.lead.id === msg.lead) readPage(page);
}
