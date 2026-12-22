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

/** Each state's chip and its row's hue, worst first: a failed install needs a person, a missing tool waits, an install fixes itself. */
const STATES = /** @type {const} */ ([
  ['failed', 'danger', 'danger', 'Install failed'],
  ['lacks', 'warn', 'waiting', 'Missing'],
  ['installing', 'info', 'running', 'Installing'],
  ['unsaid', 'neutral', 'waiting', 'Not reported'],
  ['has', 'ok', 'done', 'Has it'],
]);

/**
 * Where the machines stand on one tool (toolState): one line per state, worst first, a toned chip and the machine names,
 * a failed install's why after its machine's name. `worst` gives the row its hue and the closed line its chip.
 * @param {CiTools['machines']} machines
 * @param {string} id
 * @param {string} name the tool's name: in its own box, its part of a why that names several tools, without the name
 */
export function toolLines(machines, id, name) {
  const why = (/** @type {string} */ w) => {
    const own = w.split('; ').find((p) => p.startsWith(`${name}: `));
    return own ? own.slice(name.length + 2) : w;
  };
  const lines = STATES.map(([state, tone, hue, word]) => {
    const ms = machines.filter((m) => toolState(m, id) === state);
    if (!ms.length) return null;
    const names = ms.flatMap((m, i) => [i ? ', ' : '', h('span', { class: 'ci-tool-machine' }, m.name), state === 'failed' && m.install?.why ? h('span', { class: 'muted' }, ` (${why(m.install.why)})`) : '']);
    return { state, hue, el: h('div', { class: 'ci-tool-state' }, toneChip(tone, word), ' ', ...names) };
  }).filter((l) => l !== null);
  return { worst: lines[0] ?? null, els: lines.length ? lines.map((l) => l.el) : [h('div', { class: 'ci-tool-state' }, toneChip('neutral', 'No machine yet'))] };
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
    const wasRepo = t.repo;
    const next = t.catalog.map((c) => c.id).filter((x) => (x === id ? on : was.includes(x)));
    optimistic({
      key: `ci-tools:${s.id}`,
      sets: `ci-tools:${s.id}`,
      label: `change ${s.name}'s CI tools`,
      apply: () => {
        t.picked = next;
        if (t.repo) t.repo = { ...t.repo, more: t.repo.more.filter((m) => !next.includes(m.id)) };
        sent.set(s.id, { picked: next, tools: t, at: Date.now() });
        redraw();
      },
      send: () => api(`api/projects/${s.id}/ci-tools`, { method: 'PUT', body: { tools: next } }),
      undo: () => {
        t.picked = was;
        t.repo = wasRepo;
        sent.delete(s.id);
        redraw();
      },
    })
      .then((/** @type {CiTools & { tools: string[] }} */ r) => {
        t.picked = r.picked;
        t.repo = r.repo;
        t.machines = r.machines;
        redraw();
      })
      .catch(() => {});
  };
  // The closed line carries the worst state (#2576): a failed install, then a tool missing somewhere, then one installing.
  const count = (/** @type {string} */ state) => t.picked.filter((id) => t.machines.some((m) => toolState(m, id) === state)).length;
  const failed = count('failed');
  const missing = count('lacks');
  const installing = count('installing');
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
      hue: failed ? 'danger' : missing || nowhere || installing ? 'waiting' : 'accent',
      title: 'Tools its Windows jobs need',
      summary: [
        !t.picked.length ? toneChip('neutral', 'None picked') : failed ? toneChip('danger', `${failed} install failed`) : nowhere ? toneChip('warn', `${nowhere} on no machine`) : missing ? toneChip('warn', 'Some missing') : installing ? toneChip('info', 'Installing') : toneChip('ok', 'Picked'),
        t.picked.length ? `${t.picked.length} picked: ${t.picked.map(name).join(', ')}` : 'jobs go to any machine lending CI',
      ],
    },
    h('p', { class: 'look-prose' }, "Windows jobs start only on a machine that has every tool ticked here, and wait (saying what's missing) where none does. A machine missing one installs it by itself, a GPU aside, which counts for perf jobs only."),
    h(
      'div',
      { class: 'ci-tools-picks' },
      ...t.catalog.map((c) =>
        h('label', { class: 'ci-tool-pick' }, h('input', { type: 'checkbox', checked: t.picked.includes(c.id), disabled: !member, onchange: (/** @type {Event} */ e) => pick(c.id, /** @type {HTMLInputElement} */ (e.target).checked) }), h('span', {}, h('b', {}, c.name), ' ', h('span', { class: 'muted small' }, c.what))),
      ),
    ),
    t.repo?.filled ? h('p', { class: 'look-prose muted small', title: t.repo.found.map((f) => `${name(f.id)}: ${f.why}`).join('\n') }, `Ticked from the repo: ${t.repo.found.map((f) => name(f.id)).join(', ')}. Your own picks are never overwritten.`) : '',
    ...(t.repo?.more ?? []).map((m) =>
      h('div', { class: 'ci-tool-more' }, toneChip('neutral', 'Repo also uses'), h('span', { class: 'ci-tool-more-what' }, h('b', {}, name(m.id)), ' ', h('span', { class: 'muted small' }, m.why)), member ? h('button', { type: 'button', class: 'secondary small', onclick: () => pick(m.id, true) }, 'Add') : ''),
    ),
    rows.size ? h('h4', { class: 'ci-tools-where' }, 'Where each stands') : '',
    rows.size
      ? h(
          'div',
          { class: 'hue-rows' },
          ...[...rows.values()].map((ids) => {
            const l = toolLines(t.machines, ids[0], name(ids[0]));
            return hueRow({ hue: l.worst?.hue ?? 'waiting' }, h('strong', {}, ids.map(name).join(', ')), ...l.els);
          }),
        )
      : '',
  );
  return h('section', { class: 'ci-block ci-tools ci-bare' }, h('div', { class: 'settings-rows' }, row));
}
