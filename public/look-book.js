// The look book (#2843): every piece of art a scheme's picks pages showed, by subject and newest round first, with what
// people loved, sent back and said; two pieces open side by side, and a note becomes a rule in the scheme's style guide
// (style-guide.md in its shared folder). It fills itself from the picks (src/look-book.ts), so there is nothing to add by hand.
/** @import { Child } from './base.js' */
import { api, h, icon, joinPath, pacificDate, sharedHref, sharedUrl, view, isLocalPath } from './base.js';
import { markdownDoc } from './core.js';
import { emptyCard, statTiles, toneChip } from './look.js';
import { settingsRow } from './settings.js';
import { openDialog } from './ui/dialog.js';
import { lightbox } from './ui/media.js';
import { toast } from './ui/status.js';

/** @import { View } from './types.js' */
/** @typedef {'loved' | 'back' | 'other' | null} Tone */
/** @typedef {{ collection: string, id: string, title: string, subject: string, blurb: string, src: string | null, kind?: string, pixel: boolean, tone: Tone, label: string | null, note: string | null, by: string | null, at: number | null, ruled: boolean }} Piece */
/** @typedef {{ page: string, href: string, title: string, at: number, number: number | null, pieces: Piece[] }} Round */
/** @typedef {{ text: string | null, version: string, path: string, saving?: Promise<string> | string }} Guide /** `saving`: a save still out, resolving to its version */
/** @typedef {{ round: Round, piece: Piece }} Shown */

/** Rounds of a subject shown before "Show older rounds". */
const FIRST = 2;
const HAS_FRESH_MS = 30_000;
/** @type {Map<string, { at: number, has: Promise<boolean> }>} */
const asked = new Map();

/**
 * A link to the scheme's look book, hidden until the server says there is one; with a page, until it is a round of art.
 * @param {number} projectId @param {{ path: string, ticket?: number } | null} page @param {{ class?: string, before?: string }} [opts]
 */
export function lookBookLink(projectId, page = null, { class: cls = '', before = '' } = {}) {
  const q = page ? `?path=${encodeURIComponent(page.path)}${page.ticket ? `&ticket=${page.ticket}` : ''}` : '';
  const key = `${projectId}${q}`;
  let was = asked.get(key);
  if (!was || Date.now() - was.at > HAS_FRESH_MS) {
    was = {
      at: Date.now(),
      has: api(`api/projects/${projectId}/look-book/has${q}`).then(
        (r) => !!r.has,
        () => false,
      ),
    };
    asked.set(key, was);
  }
  const link = h('span', { hidden: true }, before, h('a', { class: cls, href: `#/p/${projectId}/look-book`, title: 'Every round of art, and what people said about it' }, 'Look book'));
  was.has.then((has) => {
    link.hidden = !has;
  });
  return link;
}

/** @param {Piece} p @param {boolean} [large] */
function picture(p, large = false) {
  if (!p.src) return h('span', { class: 'look-gone' }, 'Picture gone');
  const cls = p.pixel ? 'pixel' : '';
  if (p.kind === 'video') return h('video', { class: cls, src: p.src, muted: true, loop: true, playsinline: true, controls: large, autoplay: large, preload: 'metadata', 'aria-label': p.title });
  return h('img', { class: cls, src: p.src, alt: p.title, loading: large ? 'eager' : 'lazy' });
}

const TONE = { loved: 'ok', back: 'warn', other: 'info' };
/** @param {Piece} p */
const verdict = (p) => (p.tone ? toneChip(TONE[p.tone], p.label) : p.note ? toneChip('neutral', 'Note only') : '');
/** @param {Piece} p */
const said = (p) => [p.note ? h('blockquote', { class: 'look-note' }, p.note) : '', p.by ? h('p', { class: 'look-who' }, `${p.by}, ${pacificDate(p.at)}`) : ''];
/** @param {number} n @param {string} one */
const count = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

export function lookBookPage() {
  const v = /** @type {View} */ (view);
  const projectId = /** @type {number} */ (v.projectId);
  /** @type {Round[]} */
  let rounds = [];
  /** @type {Guide} */
  let guide = { text: null, version: '', path: 'style-guide.md' };
  /** @type {'all' | 'loved' | 'back'} */
  let tone = 'all';
  let subject = '';
  /** @type {Shown | null} */
  let first = null;
  /** @type {Set<string>} */
  const older = new Set();

  const meta = h('p', { class: 'meta' }, 'Reading the rounds…');
  const tones = h('div', { class: 'range-pick look-tones', role: 'group', 'aria-label': 'Which pieces' });
  const subjects = h('select', { 'aria-label': 'Subject', onchange: () => ((subject = subjects.value), draw()) });
  const tools = h('div', { class: 'row look-tools', hidden: true }, tones, subjects);
  const guideBox = h('div', { class: 'settings-rows', hidden: true });
  const list = h('div', { class: 'look-list' });
  const comparing = h('div', { class: 'look-comparing', role: 'status', hidden: true });

  /** @param {Shown} s */
  const same = (s) => !!first && first.round.page === s.round.page && first.piece.id === s.piece.id;
  const drawComparing = () => {
    comparing.hidden = !first;
    if (!first) return;
    comparing.replaceChildren(h('span', {}, h('b', {}, first.piece.title), ': press Compare on another piece'), h('button', { type: 'button', class: 'secondary', onclick: () => ((first = null), draw()) }, 'Cancel'));
  };

  /** @param {Shown} s @param {boolean} [named] */
  const caption = ({ round, piece: p }, named = false) => [h('p', { class: 'look-name' }, named ? h('b', {}, p.title) : '', verdict(p)), h('p', { class: 'look-who' }, `${round.title} · ${pacificDate(round.at)}`), p.blurb ? h('p', {}, p.blurb) : '', said(p)];

  /** One piece large, the rest of its round a step away. @param {Shown} s */
  const open = (s) => {
    const round = s.round.pieces.filter((p) => p.src);
    const stage = h('div', { class: 'look-stage' });
    const words = h('div', { class: 'look-words' });
    const dialog = openDialog({ title: s.piece.title, className: 'look-dialog', body: [stage, words], onClose: () => lb.destroy() });
    /** @param {number} i */
    const name = (i) => {
      /** @type {HTMLElement} */ (dialog.querySelector('.cui-dialog-head > h2')).textContent = round[i].title;
      words.replaceChildren(...caption({ round: s.round, piece: round[i] }).flat());
    };
    const at = round.indexOf(s.piece);
    const lb = lightbox(
      round.map((p) => ({ src: /** @type {string} */ (p.src), kind: p.kind === 'video' ? 'video' : 'image', alt: p.title })),
      { into: stage, at, label: s.round.title, onChange: name },
    );
    name(at);
  };

  /** @param {Shown[]} shown */
  const openPair = (shown) =>
    openDialog({
      title: 'Side by side',
      className: 'look-dialog look-pair',
      body: [
        h(
          'div',
          { class: 'look-sides' },
          shown.map((s) => h('figure', {}, picture(s.piece, true), h('figcaption', {}, caption(s, true)))),
        ),
      ],
    });

  /** @param {Shown} s */
  const compare = (s) => {
    if (same(s)) first = null;
    else if (first) {
      const pair = [first, s];
      first = null;
      openPair(pair);
    } else first = s;
    draw();
  };

  /** @param {Shown} s @param {string} text */
  const saveRule = ({ round, piece }, text) => {
    piece.ruled = true;
    draw();
    api(`api/projects/${projectId}/look-book/rule`, { method: 'POST', body: { page: round.page, id: piece.id, text } }).then(
      (r) => {
        guide = r.guide;
        drawGuide();
        toast('Added to the style guide');
      },
      (err) => {
        piece.ruled = false;
        draw();
        toast(`Couldn't add the rule: ${/** @type {Error} */ (err).message}`, { action: { label: 'Retry', run: () => saveRule({ round, piece }, text) } });
      },
    );
  };
  /** @param {Shown} s */
  const askRule = (s) => {
    const box = h('textarea', { class: 'cui-input look-rule-text', rows: 5, maxlength: 1000, 'aria-label': 'The rule' });
    box.value = s.piece.note ?? '';
    const dialog = openDialog({
      title: 'Make this a rule',
      body: [
        h('p', { class: 'muted' }, `It goes under “${s.piece.subject}” in the style guide with this picture as its example. Minions are told to read the guide before they make art.`),
        h('div', { class: 'look-rule' }, picture(s.piece), box),
        h(
          'div',
          { class: 'look-rule-foot' },
          h(
            'button',
            {
              type: 'button',
              onclick: () => {
                const text = box.value.trim();
                if (!text) return box.focus();
                dialog.close();
                saveRule(s, text);
              },
            },
            'Add to the style guide',
          ),
        ),
      ],
    });
    box.focus();
  };

  /** @param {Shown} s */
  const card = (s) => {
    const p = s.piece;
    return h(
      'article',
      { class: 'look-card', 'data-tone': p.tone },
      h('button', { type: 'button', class: 'look-pic', title: `Open ${p.title}`, 'aria-label': `Open ${p.title}`, disabled: !p.src, onclick: () => open(s) }, picture(p)),
      h('p', { class: 'look-name' }, h('b', {}, p.title), verdict(p)),
      said(p),
      h(
        'div',
        { class: 'look-acts' },
        h('button', { type: 'button', class: 'secondary', 'aria-pressed': String(same(s)), title: 'Open it beside another piece', onclick: () => compare(s) }, 'Compare'),
        p.ruled ? toneChip('violet', 'In the style guide') : p.note && p.src ? h('button', { type: 'button', class: 'secondary', onclick: () => askRule(s) }, 'Make this a rule') : '',
      ),
    );
  };

  const draw = () => {
    const all = rounds.flatMap((round) => round.pieces.map((piece) => ({ round, piece })));
    /** @type {[typeof tone, string, number][]} */
    const kinds = [
      ['all', 'All', all.length],
      ['loved', 'Loved', all.filter((s) => s.piece.tone === 'loved').length],
      ['back', 'Sent back', all.filter((s) => s.piece.tone === 'back').length],
    ];
    const had = tones.contains(document.activeElement);
    tones.replaceChildren(...kinds.map(([k, name, n]) => h('button', { type: 'button', 'aria-pressed': String(tone === k), onclick: () => ((tone = k), draw()) }, `${name} ${n}`)));
    if (had) /** @type {HTMLElement | null} */ (tones.querySelector('[aria-pressed=true]'))?.focus();
    const shown = all.filter((s) => (tone === 'all' || s.piece.tone === tone) && (!subject || s.piece.subject === subject));
    // Subjects in the order of their newest round, which the rounds already come in.
    /** @type {Map<string, Map<Round, Shown[]>>} */
    const by = new Map();
    for (const s of shown) {
      const of = by.get(s.piece.subject) ?? new Map();
      by.set(s.piece.subject, of.set(s.round, [...(of.get(s.round) ?? []), s]));
    }
    list.replaceChildren(
      ...[...by].map(([name, of]) => {
        const every = [...of];
        const rest = older.has(name) || subject ? 0 : Math.max(0, every.length - FIRST);
        return h(
          'section',
          { class: 'look-subject' },
          h(
            'h3',
            { class: 'settings-section' },
            name,
            h(
              'span',
              { class: 'count' },
              ` ${count(
                every.reduce((n, [, x]) => n + x.length, 0),
                'piece',
              )} in ${count(every.length, 'round')}`,
            ),
          ),
          h(
            'div',
            { class: 'look-rounds' },
            every
              .slice(0, every.length - rest)
              .map(([round, pieces]) =>
                h('div', { class: 'look-group' }, h('p', { class: 'look-round' }, h('a', { href: round.href }, round.title), ` · ${pacificDate(round.at)}`, round.number ? [' · ', h('a', { href: `#/p/${projectId}/t/${round.number}` }, `#${round.number}`)] : ''), h('div', { class: 'look-grid' }, pieces.map(card))),
              ),
          ),
          rest ? h('button', { type: 'button', class: 'secondary look-older', onclick: () => (older.add(name), draw()) }, `Show ${count(rest, 'older round')}`) : '',
        );
      }),
    );
    if (!shown.length) list.append(rounds.length ? h('p', { class: 'muted' }, 'No piece matches.') : emptyCard('No art rounds yet', 'This fills once someone picks Love it, Close or No on a choices page of pictures.', { mark: '♥', hue: 'accent' }));
    drawComparing();
  };

  let guideOpen = false;
  let savesOut = 0; // style guide saves not answered yet: `guide` then holds the newest one's words and version chain
  let editing = false; // a rule saved meanwhile must not redraw the box someone is typing in
  const drawGuide = () => {
    if (editing) return;
    guideBox.hidden = !rounds.length && guide.text === null;
    const rules = (guide.text ?? '').match(/^[-*] /gm)?.length ?? 0;
    /** @param {string} path */
    const local = (path) => (isLocalPath(path) ? joinPath('', path.split('#')[0]) : null);
    const body = h('div', { class: 'look-guide' });
    const read = () => {
      editing = false;
      body.replaceChildren(
        guide.text === null
          ? h('p', { class: 'muted' }, 'Press “Make this a rule” on a note below, or write the first rule here.')
          : h(
              'div',
              { class: 'msg doc' },
              markdownDoc(guide.text, {
                imageUrl: (p) => (local(p) === null ? null : sharedUrl(projectId, /** @type {string} */ (local(p)))),
                linkHref: (p) => (local(p) === null ? null : sharedHref(projectId, /** @type {string} */ (local(p)))),
              }),
            ),
        h('button', { type: 'button', class: 'secondary', onclick: () => edit(guide.text ?? '# Style guide\n\n') }, guide.text === null ? 'Write it' : 'Edit'),
      );
    };
    /** @param {string} text */
    const edit = (text) => {
      const base = guide;
      editing = true;
      const box = h('textarea', { class: 'cui-input look-guide-text', rows: 18, 'aria-label': 'Style guide, in Markdown' });
      box.value = text;
      const save = () => {
        const next = box.value;
        // A save still out answers with the version this one builds on; if it's refused, its own base stands.
        const sent = Promise.resolve(base.saving ?? base.version).then((version) => api(`api/projects/${projectId}/look-book/guide`, { method: 'POST', body: { text: next, version } }));
        const saving = sent.then(
          (r) => r.guide.version,
          () => base.saving ?? base.version,
        );
        const mine = (guide = { ...base, text: next, saving });
        savesOut++;
        read();
        sent.then(
          (r) => {
            savesOut--;
            if (guide === mine) guide = r.guide;
            toast('Style guide saved');
            load(); // a rule taken out frees its piece's button
          },
          (err) => {
            savesOut--;
            guide = base;
            edit(next); // their words stay in the box; Cancel then shows the guide as it is now
            load();
            toast(`Couldn't save the style guide: ${/** @type {Error} */ (err).message}`);
          },
        );
      };
      body.replaceChildren(box, h('div', { class: 'look-acts' }, h('button', { type: 'button', onclick: save }, 'Save'), h('button', { type: 'button', class: 'secondary', onclick: () => (read(), drawGuide()) }, 'Cancel')));
      box.focus();
    };
    read();
    const [row] = settingsRow({ icon: 'doc', hue: 'accent', title: 'Style guide', summary: guide.text === null ? 'No rules yet' : `${count(rules, 'rule')} · minions are told to read it first`, open: guideOpen }, body);
    row.addEventListener('toggle', () => {
      guideOpen = row.open;
    });
    guideBox.replaceChildren(row);
  };

  const load = () =>
    api(`api/projects/${projectId}/look-book`).then(
      (/** @type {{ rounds: Round[], guide: Guide }} */ d) => {
        rounds = d.rounds;
        if (!savesOut) guide = d.guide;
        const pieces = rounds.flatMap((r) => r.pieces);
        meta.textContent = 'Every piece your choices pages showed, and what people said about it.';
        tools.hidden = !pieces.length;
        const names = [...new Set(pieces.map((p) => p.subject))].sort((a, b) => a.localeCompare(b));
        subjects.replaceChildren(h('option', { value: '' }, `All ${count(names.length, 'subject')}`), ...names.map((n) => h('option', { value: n }, n)));
        if (!names.includes(subject)) subject = '';
        subjects.value = subject;
        tiles.replaceChildren(pieces.length ? statTiles([rounds.length, 'rounds'], [pieces.length, 'pieces', 'accent'], [pieces.filter((p) => p.tone === 'loved').length, 'loved', 'done'], [pieces.filter((p) => p.tone === 'back').length, 'sent back', 'waiting']) : '');
        drawGuide();
        draw();
      },
      (err) => {
        meta.replaceChildren(`Couldn't read the look book: ${/** @type {Error} */ (err).message} `, h('button', { type: 'button', class: 'secondary', onclick: load }, 'Retry'));
      },
    );
  const tiles = h('div', {});
  load();
  return h(
    'section',
    { class: 'artifacts-main look-main' },
    h(
      'div',
      { class: 'ticket-head' },
      h(
        'div',
        { class: 'row' },
        h('a', { class: 'settings-back', href: `#/p/${projectId}/shared`, title: 'All files' }, icon('back'), 'Files'),
        h('h2', {}, 'Look book'),
        h('span', { class: 'spacer' }),
        h('a', { class: 'close-view', href: `#/p/${projectId}`, title: 'Back to the Taskmaster', 'aria-label': 'Close' }, icon('close')),
      ),
      meta,
    ),
    tiles,
    guideBox,
    tools,
    list,
    comparing,
  );
}
