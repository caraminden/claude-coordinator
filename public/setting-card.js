// propose_setting's card body (#3111): the setting's own control on the asked value, what it is now and what was asked for in
// colour (Cara, 2026-12-29: "Color the Medium and High in the Now/Asked for section"), a plain warning when the value picked loosens
// a safety check, and the link to its spot. cards.js's planCard holds the buttons; the data is src/setting-cards.ts SettingCard.
import { h } from './base.js';

/** @typedef {string | number | boolean | null | string[]} Value */
/**
 * @typedef {{ key: string, label: string, scope: string, affects: string, why: string, page: string, admin?: boolean, link?: string, asked?: string, now?: string,
 *   kind?: 'choice' | 'number' | 'list' | 'text', options?: [string | boolean, string][], min?: number, max?: number, unit?: string, none?: string,
 *   was?: Value, value?: Value, warn?: Record<string, string>, also?: Record<string, string>, off?: Record<string, string>, moved?: string }} SettingCard
 */

/** Picked but not answered yet, by card id: a chat drawn again keeps it. @type {Map<string, Value>} */
const picks = new Map();
const same = (/** @type {unknown} */ a, /** @type {unknown} */ b) => JSON.stringify(a) === JSON.stringify(b);

/** A value as its page shows it (src/settings-registry.ts valueText). @param {SettingCard} st @param {Value} v */
export function valueText(st, v) {
  if (v === null) return st.none ?? 'None';
  if (Array.isArray(v)) return v.join(', ') || 'None';
  const picked = st.options?.find(([k]) => k === v)?.[1];
  if (picked !== undefined) return picked;
  if (st.kind === 'number') return `${v} ${st.unit ?? ''}`.trim();
  return String(v) || 'Empty';
}

/** What to warn of if `v` is saved, or ''. @param {SettingCard} st @param {Value} v */
export function warnOf(st, v) {
  if (same(v, st.was)) return '';
  if (st.kind !== 'number') return st.warn?.[st.kind === 'choice' ? String(v) : '*'] ?? '';
  return (st.was !== null && st.warn?.[v === null || Number(v) > Number(st.was) ? '*' : '-']) || '';
}

/** Lines taken out and put in, the rest between them. @param {string[]} was @param {string[]} now */
const lines = (was, now) => h('pre', { class: 'instructions-diff' }, ...was.filter((l) => !now.includes(l)).map((l) => h('div', { class: 'del' }, `− ${l}`)), ...now.map((l) => h('div', { class: was.includes(l) ? null : 'add' }, `${was.includes(l) ? ' ' : '+'} ${l}`)));

/**
 * @param {string} id the card's
 * @param {SettingCard} first
 * @param {() => void} onChange the value picked, or whether it can be sent, moved
 */
export function settingBody(id, first, onChange) {
  let st = first;
  /** @type {Value} */
  let value = picks.has(id) ? /** @type {Value} */ (picks.get(id)) : (st.value ?? null);
  let bad = false;
  /** Once answered: what was saved, or undefined when nothing was. @type {{ saved?: Value } | null} */
  let done = null;
  const el = h('div', { class: 'setting-body' });
  const pick = (/** @type {Value} */ v, wrong = false) => {
    value = v;
    bad = wrong;
    if (!wrong) picks.set(id, v);
    says();
    onChange();
  };
  const said = h('div', { class: 'setting-said', role: 'status' });
  /** The line and the notices under the control, which follow the value picked. */
  const says = () => {
    const was = /** @type {Value} */ (st.was ?? null);
    const asked = /** @type {Value} */ (st.value ?? null);
    const saved = done && 'saved' in done ? /** @type {Value} */ (done.saved) : undefined;
    const short = st.kind === 'choice' || st.kind === 'number';
    const word = (/** @type {string} */ cls, /** @type {Value} */ v) => h('b', { class: cls }, valueText(st, v));
    const loose = !done && !bad && warnOf(st, value);
    const also = !done && !same(value, was) && st.also?.[String(value)];
    const off = done ? [] : [...new Set(Object.values(st.off ?? {}))];
    said.replaceChildren(
      st.moved && !done ? h('div', { class: 'cui-notice', 'data-tone': 'info' }, h('p', {}, `${st.moved} Nothing was saved: check it, then answer again.`)) : '',
      short ? (saved !== undefined && !same(saved, was) ? h('p', { class: 'setting-now' }, 'Was: ', word('was', was), '. Saved: ', word('asked', saved)) : h('p', { class: 'setting-now' }, 'Now: ', word('was', was), '. Asked for: ', word('asked', asked))) : '',
      !done && !bad && same(value, was) && short ? h('p', { class: 'muted small' }, 'That is what it is now.') : '',
      bad ? h('p', { class: 'small warn' }, `A number from ${st.min} to ${st.max}.`) : '',
      loose ? h('div', { class: 'cui-notice', 'data-tone': 'warn' }, h('p', {}, h('b', {}, 'This loosens a safety check. '), loose)) : '',
      also ? h('p', { class: 'small' }, also) : '',
      ...off.map((o) => h('p', { class: 'muted small' }, `Greyed out: ${o}`)),
    );
  };
  const control = () => {
    if (st.kind === 'choice')
      return h(
        'div',
        { class: 'rules-seg', role: 'group', 'aria-label': st.label },
        ...(st.options ?? []).map(([v, l]) =>
          h(
            'button',
            {
              type: 'button',
              'aria-pressed': String(v === value),
              disabled: !!st.off?.[String(v)],
              title: st.off?.[String(v)] ?? null,
              onclick: (/** @type {Event} */ e) => {
                pick(v);
                const b = /** @type {HTMLElement} */ (e.currentTarget);
                for (const x of /** @type {HTMLElement} */ (b.parentElement).children) x.setAttribute('aria-pressed', String(x === b));
              },
            },
            l,
          ),
        ),
      );
    if (st.kind === 'number') {
      const n = h('input', { type: 'number', class: 'rules-number', min: st.min, max: st.max, 'aria-label': st.label, value: value === null ? '' : String(value), disabled: value === null });
      const read = () => pick(Number(n.value), !n.value.trim() || !(Number(n.value) >= Number(st.min) && Number(n.value) <= Number(st.max)));
      n.addEventListener('input', read);
      const none = st.none ? h('input', { type: 'checkbox', checked: value === null }) : null;
      none?.addEventListener('change', () => {
        n.disabled = none.checked;
        if (none.checked) pick(null);
        else read();
      });
      return h('div', { class: 'rules-pick' }, n, h('span', { class: 'muted small' }, st.unit ?? ''), none ? h('label', { class: 'toggle small' }, none, st.none) : '');
    }
    const split = (/** @type {Value | undefined} */ v) => (Array.isArray(v) ? v : String(v ?? '').split('\n')).filter(Boolean);
    return lines(split(st.was), split(st.value));
  };
  const draw = () => {
    says();
    const small = (/** @type {string} */ k, /** @type {string} */ v) => h('div', { class: 'small' }, h('span', { class: 'muted' }, k), v);
    el.replaceChildren(
      ...(st.link
        ? [
            h('p', {}, h('a', { class: 'cui-btn cui-primary', href: st.page }, `Open ${st.label}`)),
            st.now || st.asked ? h('p', { class: 'setting-now' }, ...(st.now ? ['Now: ', h('b', { class: 'was' }, st.now), '. '] : []), ...(st.asked ? ['Asked for: ', h('b', { class: 'asked' }, st.asked)] : [])) : '',
            h('div', { class: 'small muted' }, `No button here: ${st.link.charAt(0).toLowerCase()}${st.link.slice(1)}.`),
          ]
        : done && st.kind !== 'list' && st.kind !== 'text'
          ? [said]
          : [control(), said]),
      h('div', { class: 'setting-why' }, st.why),
      small('Affects: ', st.affects),
      st.link ? '' : h('div', { class: 'small' }, h('a', { href: st.page }, `${st.label} on its page`), h('span', { class: 'muted' }, ` · ${st.scope}`)),
    );
  };
  draw();
  return {
    el,
    /** What Approve sends; undefined for one with no button here. */
    value: () => (st.link ? undefined : value),
    /** What it was when this was pressed: a Retry after someone changed it is refused, not saved over them. */
    was: () => st.was,
    ready: () => !bad,
    keeps: () => !st.link && same(value, st.was),
    /** The value picked in place of the one asked for, in words, or ''. */
    other: () => (st.link || bad || same(value, st.value) ? '' : valueText(st, value)),
    /** Someone changed it meanwhile: the same ask against what it is now. @param {SettingCard} newer */
    renew(newer) {
      st = newer;
      draw();
      onChange();
    },
    /** Answered: the line says how it ended. @param {{ saved?: Value }} r */
    end(r) {
      picks.delete(id);
      done = r;
      if (r.saved !== undefined) value = r.saved;
      else value = st.value ?? null;
      draw();
    },
  };
}
