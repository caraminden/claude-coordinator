// A scheme's CI tools on its CI page (#2576; Cara, 2026-12-01, "Pick list on its CI page"): the tools its Windows jobs
// need, ticked from Citadel's list (src/ci-tools.ts), and which machines lending it CI have each. The pool starts the
// scheme's Windows jobs only where every ticked tool is; a job with nowhere to go says what's missing in the pool's line.
/** @import { CiScheme, CiTools } from './types/ci.js' */
import { api, h } from './base.js';
import { hueRow, toneChip } from './look.js';
import { settingsRow } from './settings.js';
import { optimistic } from './ui/optimistic.js';

/**
 * How one machine stands on one tool: has it, its agent installing it (#2576, Citadel asks by itself), the install failed,
 * lacks it, or hasn't said (an agent from before the look; a box counts as lacking).
 * @param {CiTools['machines'][number]} m
 * @param {string} id
 */
export function toolState(m, id) {
  if (m.found?.[id] === true) return 'has';
  const i = m.install?.tools.includes(id) ? m.install : null;
  if (i?.state === 'asked' || i?.state === 'running') return 'installing';
  if (i?.state === 'failed' && m.found?.[id] === false) return 'failed';
  return m.found?.[id] === false ? 'lacks' : 'unsaid';
}

/**
 * Where each machine stands on one tool (toolState). Each name stays whole on one line, so a hyphenated one doesn't read as
 * two; a failed install says why after its machine's name.
 * @param {CiTools['machines']} machines
 * @param {string} id
 */
export function toolLine(machines, id) {
  /** @type {Record<ReturnType<typeof toolState>, CiTools['machines']>} */
  const by = { has: [], installing: [], failed: [], lacks: [], unsaid: [] };
  for (const m of machines) by[toolState(m, id)].push(m);
  const names = (/** @type {CiTools['machines']} */ ms) => ms.flatMap((m, i) => [i ? ', ' : '', h('span', { class: 'ci-tool-machine' }, m.name), m.install?.why && toolState(m, id) === 'failed' ? ` (${m.install.why})` : '']);
  /** @type {[string, CiTools['machines']][]} */
  const parts = [
    ['on ', by.has],
    ['installing on ', by.installing],
    ['install failed on ', by.failed],
    ['missing on ', by.lacks],
    ['not reported by ', by.unsaid],
  ];
  const said = parts.filter(([, ns]) => ns.length).map(([w, ns]) => [w, ...names(ns)]);
  return (by.has.length ? said : [['on no machine yet'], ...said]).flatMap((p, i) => [i ? ' · ' : '', ...p]);
}

/**
 * A pick sent from this page, shown until a newer read of /api/ci (another `tools` object) agrees: a read begun before the
 * save would undo it on screen. A minute on, the reads win, so another person's pick isn't hidden.
 * @type {Map<number, { picked: string[], tools: CiTools, at: number }>}
 */
const sent = new Map();

/**
 * @param {CiScheme} s
 * @param {boolean} member only a scheme's members change its pick
 * @param {() => void} redraw
 */
export function toolsBlock(s, member, redraw) {
  const t = s.tools;
  if (!t) return '';
  const mine = sent.get(s.id);
  if (mine && mine.tools !== t && (mine.picked.join() === t.picked.join() || Date.now() - mine.at > 60_000)) sent.delete(s.id);
  else if (mine) t.picked = mine.picked;
  const name = (/** @type {string} */ id) => t.catalog.find((c) => c.id === id)?.name ?? id;
  /** @param {string} id @param {boolean} on */
  const pick = (id, on) => {
    const was = t.picked;
    const next = t.catalog.map((c) => c.id).filter((x) => (x === id ? on : was.includes(x)));
    optimistic({
      key: `ci-tools:${s.id}`,
      label: `change ${s.name}'s CI tools`,
      apply: () => {
        t.picked = next;
        sent.set(s.id, { picked: next, tools: t, at: Date.now() });
        redraw();
      },
      send: () => api(`api/projects/${s.id}/ci-tools`, { method: 'PUT', body: { tools: next } }),
      undo: () => {
        t.picked = was;
        sent.delete(s.id);
        redraw();
      },
    })
      .then((/** @type {CiTools & { tools: string[] }} */ r) => {
        t.picked = r.picked;
        t.machines = r.machines;
        redraw();
      })
      .catch(() => {});
  };
  const missing = t.picked.some((id) => t.machines.some((m) => m.found?.[id] === false));
  // A machine's agent installing one (#2576): the closed row says so rather than "missing".
  const installing = t.picked.some((id) => t.machines.some((m) => toolState(m, id) === 'installing'));
  // A picked tool no machine has said it has: a box won't take its jobs, so the closed row says so.
  const nowhere = t.picked.filter((id) => !t.machines.some((m) => m.found?.[id] === true)).length;
  // Tools on the same machines share one row, so a list of machine names isn't said twice.
  /** @type {Map<string, string[]>} */
  const rows = new Map();
  for (const id of t.picked) {
    const k = t.machines.map((m) => `${m.name}:${toolState(m, id)}`).join();
    rows.set(k, [...(rows.get(k) ?? []), id]);
  }
  const [row] = settingsRow(
    {
      key: `ci-tools-${s.id}`,
      part: 'ci-tools',
      icon: 'box',
      hue: missing || nowhere ? 'waiting' : 'accent',
      title: 'Tools its Windows jobs need',
      summary: [!t.picked.length ? toneChip('neutral', 'None picked') : installing ? toneChip('info', 'Installing') : toneChip(missing || nowhere ? 'warn' : 'ok', nowhere ? `${nowhere} on no machine` : missing ? 'Some missing' : 'Picked'), t.picked.map(name).join(', ') || 'jobs go to any machine lending CI'],
    },
    h('p', { class: 'look-prose' }, "Windows jobs start only on a machine that has every tool ticked here, and wait (saying what's missing) where none does. A machine missing one installs it by itself, a GPU aside, which counts for perf jobs only."),
    h(
      'div',
      { class: 'ci-tools-picks' },
      ...t.catalog.map((c) =>
        h('label', { class: 'ci-tool-pick' }, h('input', { type: 'checkbox', checked: t.picked.includes(c.id), disabled: !member, onchange: (/** @type {Event} */ e) => pick(c.id, /** @type {HTMLInputElement} */ (e.target).checked) }), h('span', {}, h('b', {}, c.name), ' ', h('span', { class: 'muted small' }, c.what))),
      ),
    ),
    rows.size ? h('div', { class: 'hue-rows' }, ...[...rows.values()].map((ids) => hueRow({ hue: t.machines.some((m) => m.found?.[ids[0]] === true) ? 'done' : 'waiting' }, h('strong', {}, ids.map(name).join(', ')), ' ', h('span', { class: 'muted' }, ...toolLine(t.machines, ids[0]))))) : '',
  );
  return h('section', { class: 'ci-block ci-tools ci-bare' }, h('div', { class: 'settings-rows' }, row));
}
