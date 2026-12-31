// The top bar's usage meters: Claude's plan or API key, Codex and Gemini, and the switches in their menus.
// Moved out of core.js (#3210).
/** @import { ClaudeUsage, CodexState, CodexUsage, CodexWindow, MeterWindow, PlanUsage } from './types/usage.js' */
import { accountLine, combineWindows } from './claudeusage.js';
import { markCeiling } from './ai-use.js';
import { ago, api, h, view } from './base.js';
import { renderModelPicker } from './model-pickers.js';
import { codexLevel, codexTop, codexWindows, windowName } from './codexusage.js';
import { geminiLines, geminiTop } from './geminiusage.js';

/** @type {ClaudeUsage | null} */ export let usage = null;
/** The person's Codex (#337): { ready, why, on, usage }, or null when nobody is signed in. @type {CodexState | null} */
export let codex = null;
let codexHint = '';
/** What the stream says of it, drawn by the caller. @param {CodexState | null | undefined} next */ export function takeCodex(next) {
  codex = next ?? null;
}
/** The person's Gemini (#2583), as codex: { ready, why, on, usage }. @type {import('./types/usage.js').GeminiState | null} */
export let gemini = null;
/** @param {import('./types/usage.js').GeminiState | null | undefined} next */ export function setGemini(next) {
  gemini = next ?? null;
  renderUsage();
  renderModelPicker();
  dispatchEvent(new Event('citadel-gemini'));
}

// The usage bars link to Settings → Usage (Cara, 2026-11-17). Settings pages take any scheme's id, so the link uses the one last open.
/** @type {number | null} */ let usageProject = null;
const usageHref = () => `#/p/${usageProject ?? view?.projectId ?? ''}/usage`.replace('/p//', '/');
function syncUsageLinks() {
  const id = location.hash.match(/^#\/p\/(\d+)/)?.[1];
  if (id) usageProject = Number(id);
  for (const a of document.querySelectorAll('a.usage')) a.setAttribute('href', usageHref());
}
addEventListener('hashchange', syncUsageLinks);

/** A weekly-limit bar; one lives in the top bar and one in a project's side panel. */
export const usageMeter = () => h('a', { class: 'usage', href: usageHref(), hidden: true }, h('span', { class: 'label' }), h('span', { class: 'track' }, h('span', { class: 'fill' })));

export { combineWindows };

/** The API-key overflow account's number (src/account-pick.ts, API_ACCOUNT). */
const API_ACCOUNT = 9;
/** Its tooltip line (#2487): dollars of its cap. @param {NonNullable<ClaudeUsage['api']>} a */
export const apiLine = (a) => `API key …${a.last4} (overflow once every plan is full): $${a.spent_usd.toFixed(2)} of $${a.cap_usd.toFixed(2)}${a.spent_usd >= a.cap_usd ? ', at its cap' : ''}`;

/** Where a person's new minions start and why (#793), from usageOf's account, why and pinned. @param {ClaudeUsage} u @param {NonNullable<ClaudeUsage['accounts']>} accounts */
export function pickLine(u, accounts) {
  if (u.api && u.account === API_ACCOUNT) return `New minions start on your API key …${u.api.last4}: every Claude plan is close to its limit. They go back to a plan once one has room.`;
  const a = accounts.find((x) => x.n === u.account);
  if (!a || u.why === 'ceiling') return a ? 'Every Claude account is past the ceiling you set, so new minions wait until one is back under it.' : 'No Claude account is ready for new minions.';
  const reset = (a.usage?.weekly?.resetsAt ?? 0) > Date.now() ? ` (${new Date(/** @type {number} */ (a.usage?.weekly?.resetsAt)).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })})` : '';
  const why =
    u.why === 'pinned' ? 'you pinned it' : u.pinned ? `account ${u.pinned}, which you pinned, isn't ready` : u.why === 'full' ? 'every account is close to its limit' : u.why === 'session' ? "it has a 5-hour session and room, so that allowance isn't lost" : `of the accounts with room, its week resets first${reset}`;
  return `New minions start on ${a.label}: ${why}. Running minions stay on their account while warm, until it's nearly out.`;
}

/** Fill in every usage bar from the latest usage report from Claude turns. */
export function renderUsage(next = usage) {
  usage = next;
  syncUsageLinks();
  const accounts = usage?.accounts && usage.accounts.length > 1 ? usage.accounts : null;
  /** @type {(MeterWindow & { status?: string | null }) | null | undefined} */
  const week = accounts ? combineWindows(accounts, 'weekly') : usage?.weekly;
  const session = accounts ? combineWindows(accounts, 'session') : usage?.session;
  for (const el of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.usage:not(.codex)'))) {
    el.hidden = !week;
    if (!week) continue;
    const pct = Math.round(Math.min(1, Math.max(0, week.utilization)) * 100);
    /** @type {Element} */ (el.querySelector('.label')).textContent = `Week ${pct}%`;
    el.setAttribute('aria-label', `Usage details: week ${pct}%`);
    markCeiling(el, 'claude', 'week').style.setProperty('--pct', `${pct}%`);
    // Several accounts: out only once every one is (turns move to the next by themselves).
    const out = accounts ? accounts.every((a) => high(a.usage)) : week.status && week.status !== 'allowed';
    el.dataset.level = out || pct >= 90 ? 'error' : pct >= 75 ? 'warn' : '';
    const when = (/** @type {number} */ ms) => new Date(ms).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
    const sess = (/** @type {MeterWindow} */ w) => `${Math.round(w.utilization * 100)}%${w.resetsAt ? `, resets ${when(w.resetsAt)}` : ''}`;
    el.title = [
      accounts ? `Weekly usage combined across ${accounts.length} Claude accounts${accounts.some((a) => a.size) ? ', weighted by plan size' : ''}: ${pct}%${week.resetsAt ? `, next reset ${when(week.resetsAt)}` : ''}` : `Weekly usage of your Claude plan: ${pct}%${week.resetsAt ? `, resets ${when(week.resetsAt)}` : ''}`,
      session ? `5-hour window${accounts ? ' (combined)' : ''}: ${sess(session)}` : null,
      `As of the last turn, ${ago(/** @type {ClaudeUsage} */ (usage).updatedAt)}`,
      // Several Claude accounts (#779): the bar combines them; the tooltip says where new minions start (#793) and lists each, ▸ on that one.
      ...(accounts ? ['', pickLine(/** @type {ClaudeUsage} */ (usage), accounts), '', ...accounts.map((a) => accountLine(a, a.n === usage?.account))] : []),
      // The API-key overflow account (#2487): dollars of its cap, never in the plans' %.
      ...(usage?.api ? [accounts ? null : '', `${usage.account === API_ACCOUNT ? '▸ ' : ''}${apiLine(usage.api)}`] : []),
    ]
      .filter((line) => line != null)
      .join('\n');
  }
  for (const el of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.usage:not(.codex)'))) renderCodexSwitch(el), renderGeminiChip(el);
  for (const el of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.codex-toggle:not(.gemini-toggle)'))) syncToggle(el);
  for (const el of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.codex-windows'))) fillCodexWindows(el);
}

/** A bar in the Claude bar's look (#342), for Settings' Codex windows; `.codex` keeps it out of the Claude bars' loops. */
const codexBar = () => h('a', { class: 'usage codex', href: usageHref(), 'aria-label': 'Usage details', hidden: true }, h('span', { class: 'label' }), h('span', { class: 'track' }, h('span', { class: 'fill' })));
const setBar = (/** @type {HTMLElement} */ bar, /** @type {number} */ pct, /** @type {string} */ label) => {
  /** @type {Element} */ (bar.querySelector('.label')).textContent = label;
  bar.style.setProperty('--pct', `${pct}%`);
  bar.dataset.level = codexLevel(pct);
};
const windowText = (/** @type {CodexWindow & { pct: number }} */ w) => `${windowName(w.windowDurationMins)}: ${w.pct}%${w.resetsAt && w.pct ? `, resets ${when(w.resetsAt * 1000)}` : ''}`;

/** Settings' Codex card: a bar for each window and when it resets, or "No usage yet". */
export function codexWindowsBlock() {
  const el = h('div', { class: 'codex-windows' });
  fillCodexWindows(el);
  return el;
}

/** @param {HTMLElement} el */ function fillCodexWindows(el) {
  const ws = codexWindows(codex?.usage);
  if (!ws.length) return el.replaceChildren(h('p', { class: 'muted small' }, 'Codex usage: no usage yet. It fills in after your first Codex turn.'));
  el.replaceChildren(
    h(
      'dl',
      { class: 'kv' },
      ...ws.flatMap((w) => {
        const bar = codexBar();
        bar.hidden = false;
        setBar(markCeiling(bar, 'codex', (w.windowDurationMins ?? 0) >= 1440 ? 'week' : 'session'), w.pct, `${w.pct}%`);
        return [h('dt', {}, windowName(w.windowDurationMins)), h('dd', {}, bar, w.resetsAt && w.pct ? h('span', { class: 'muted' }, `resets ${when(w.resetsAt * 1000)}`) : '')];
      }),
    ),
    h('p', { class: 'muted small' }, `Codex usage as of ${ago(/** @type {CodexUsage} */ (codex?.usage).updatedAt)}.`),
  );
}

const when = (/** @type {number} */ ms) => new Date(ms).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
const live = (/** @type {MeterWindow | null | undefined} */ w) => w && (!w.resetsAt || w.resetsAt > Date.now());
/** A Claude window is past 90% (or out): the left panel offers the override then (Josh, 2026-11-05). */
const high = (/** @type {PlanUsage | null | undefined} */ u) => [u?.session, u?.weekly].some((w) => live(w) && w && (w.status === 'rejected' || w.utilization >= 0.9));
// With several Claude accounts (#779), only once every one of them is high: turns move to the next by themselves.
const claudeHigh = () => (usage?.accounts && usage.accounts.length > 1 ? usage.accounts.every((a) => high(a.usage)) : high(usage));

/** "Enable Codex override" (#337): runs the person's turns on Codex. Settings has one; the left panel shows one past 90%. */
export function codexToggle() {
  const box = h('input', { type: 'checkbox', onchange: () => flipCodex(box) });
  const el = h(
    'span',
    { class: 'codex-toggle' },
    h('label', { class: 'toggle', title: 'Run your turns on Codex (OpenAI) instead of Claude: minions, Taskmasters and apps. A Claude model picked for a minion runs as the Codex model of the same tier.' }, box, 'Enable Codex override'),
    h('span', { class: 'hint', hidden: true }),
  );
  syncToggle(el);
  return el;
}

/** @param {HTMLElement} el */ function syncToggle(el) {
  const box = /** @type {HTMLInputElement} */ (el.querySelector('input'));
  box.checked = !!codex?.on;
  box.disabled = !codex || (!codex.on && !codex.ready);
  const hint = codexHint || (codex && !codex.on && !codex.ready ? `Codex isn't ready: ${codex.why}.` : '');
  /** @type {HTMLElement} */ (el.querySelector('.hint')).textContent = hint;
  /** @type {HTMLElement} */ (el.querySelector('.hint')).hidden = !hint;
}

/** The Settings card's fresh view of the override (it changes when Codex signs in or out). */
/** @param {CodexState | null | undefined} next */ export function setCodex(next) {
  codex = next ?? null;
  renderUsage();
  renderModelPicker();
}

/** Under each usage bar, past 90% or while on: the override, Codex's own usage, and after Claude's reset a word that Claude is back. */
/** @param {HTMLElement} meter */ function renderCodexSwitch(meter) {
  /** @type {HTMLElement | null} */ let sw = meter.nextElementSibling?.classList.contains('codex-switch') ? /** @type {HTMLElement} */ (meter.nextElementSibling) : null;
  if (!sw) {
    sw = h('div', { class: 'codex-switch', hidden: true }, codexToggle(), h('span', { class: 'codex-usage' }), h('span', { class: 'claude-back' }, "Claude's back"));
    meter.after(sw);
  }
  sw.hidden = !codex || !(codex.on || claudeHigh());
  if (sw.hidden) return;
  const cx = /** @type {CodexState} */ (codex);
  /** @type {HTMLElement} */ (sw.querySelector('.claude-back')).hidden = !cx.on || claudeHigh();
  const top = codexTop(cx.usage);
  const cu = /** @type {HTMLElement} */ (sw.querySelector('.codex-usage'));
  cu.hidden = !cx.on || top == null;
  if (cu.hidden) return;
  cu.textContent = `Codex ${top}%`;
  cu.dataset.level = codexLevel(top);
  cu.title = [...codexWindows(cx.usage).map(windowText), `As of the last Codex turn, ${ago(/** @type {CodexUsage} */ (cx.usage).updatedAt)}`].join('\n');
}

/** Under each usage bar while Gemini is switched on (#2583): its fullest quota, as Codex's. @param {HTMLElement} meter */
function renderGeminiChip(meter) {
  const at = /** @type {HTMLElement} */ (meter.nextElementSibling?.classList.contains('codex-switch') ? meter.nextElementSibling : meter);
  let sw = at.nextElementSibling?.classList.contains('gemini-switch') ? /** @type {HTMLElement} */ (at.nextElementSibling) : null;
  if (!sw) at.after((sw = h('div', { class: 'codex-switch gemini-switch', hidden: true }, h('span', { class: 'codex-usage' }))));
  sw.hidden = !gemini?.on;
  const top = geminiTop(gemini?.usage);
  const cu = /** @type {HTMLElement} */ (sw.firstElementChild);
  cu.textContent = top == null ? 'On Gemini' : `Gemini ${top}%`;
  cu.dataset.level = top == null ? '' : codexLevel(top);
  cu.title = [...geminiLines(gemini?.usage), 'Your turns run on Gemini until you switch it off in Settings → Your account.'].join('\n');
}

/** @param {HTMLInputElement} box */ async function flipCodex(box) {
  box.disabled = true;
  codexHint = '';
  try {
    codex = await api('api/me/codex/switch', { method: 'PUT', body: { on: box.checked } });
  } catch (err) {
    codexHint = /** @type {Error} */ (err).message;
  }
  renderUsage();
  renderModelPicker();
}
