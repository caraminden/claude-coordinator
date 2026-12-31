// How a computer stands, in one word, for its row on the Machines page (#2939): what is wrong comes first, with the one
// thing that fixes it. It only reads; machine-card.js draws the row and does the fix.
import { account, ago } from './base.js';
import { removing } from './machine-remove.js';
import { blocking, ciGone, failedRun, freeOf, lendsNothing, managesRoles, refusedSchemes, roleOf } from './machine-role-cards.js';
import { heldCaps, workerState } from './machine-worker-row.js';
import { capMax, lastRun, onlySetup, raiseTo } from './role-setup.js';

/** @import { MachineRole, MachineRoleKey, MachineRow } from './types.js' */
/** @import { Live } from './machine-card.js' */
/** @import { Trouble } from './role-setup.js' */
/** @typedef {{ kind: 'raise' | 'signin' | 'test' | 'lend' | 'setup' | 'connect' | 'role' | 'fix' | 'resume' | 'resume-ci', label: string, role?: MachineRoleKey, to?: number, verb?: string }} Act what the row's one button does */
/**
 * `say` is its short line, `why` the sentence beside the fix; `need`: its owner has something to do, so it sorts first;
 * `up`: it can take work now; `refused`: the schemes whose CI GitHub refused, on a computer that works.
 * @typedef {{ tone: 'ok' | 'warn' | 'danger' | 'info' | 'neutral', word: string, say: string, why?: string, act?: Act | null, need?: boolean, up?: boolean, refused?: Trouble[] }} Health
 */

/** The roles a PC lends to its owner's schemes, in the page's order (spec section 3). @type {MachineRoleKey[]} */
export const SHARED_ROLES = ['ci', 'builds', 'screen', 'gpu', 'tools'];

/** It stopped calling in: the agent is gone and no worker is here. @param {MachineRow} m */
export const away = (m) => !m.online && !m.worker?.here;

/** Citadel's CI pool's word on it, where it lends CI. @param {MachineRow} m @param {Live | null} live */
export const ciOf = (m, live) => live?.ci?.find((c) => c.id === m.id) ?? null;

/** GB free on its drive, as the runner pool measured it or its agent said. @param {MachineRow} m @param {Live | null} live */
export const freeGb = (m, live) => {
  const free = ciOf(m, live)?.disk?.free;
  return freeOf(m, free == null ? null : free / 1e9);
};

/** What holds new work in a word or three: "Lending again at 22:00 PST", "On battery", "Metered connection". @param {string} held src/owner-busy.ts heldWords */
export const heldLabel = (held) => {
  const at = /\(lending again at (.+)\)$/.exec(held);
  return at ? `Lending again at ${at[1]}` : held === 'on battery' ? 'On battery' : held === 'on a metered connection' ? 'Metered connection' : held.replace(/^paused/, 'Paused');
};

/** @param {number} n @param {string} what */
const count = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;

/**
 * How a computer stands, the most pressing thing first; a VM on it that needs its owner speaks through its row.
 * @param {MachineRow} m @param {Live | null} [live] @returns {Health & { on: MachineRow }} on: the machine the fix is for
 */
export function health(m, live = null) {
  const own = { ...ofOne(m, live), on: m };
  if (away(m)) return own;
  const vms = (m.vms ?? []).map((vm) => ({ vm, v: ofOne(vm, live) })).filter(({ v }) => v.need);
  const worst = vms.find(({ v }) => v.tone === 'danger');
  // Its own warning gives way to a VM in worse trouble when it still works itself; anything stronger of its own speaks first.
  if (own.need && !(worst && own.tone === 'warn' && own.up)) return own;
  const { vm, v } = worst ?? vms[0] ?? {};
  return vm && v ? { ...v, say: `${vm.name}, a VM on it`, why: `${vm.name}, a VM on it: ${v.why}`, on: vm } : own;
}

/** @param {MachineRow} m @param {Live | null} live @returns {Health} */
function ofOne(m, live) {
  const h = found(m, live);
  // Its limits and sign-ins are its owner's alone; anyone else reads the word, with no button that ends in a refusal.
  const can = h.act && ['raise', 'signin', 'test'].includes(h.act.kind) ? m.owner_id === account?.id : managesRoles(m);
  return can ? h : { ...h, act: null, need: false };
}

/** @param {MachineRow} m @param {Live | null} live @returns {Health} */
function found(m, live) {
  const roles = m.roles ?? [];
  const on = roles.filter((r) => r.on);
  const turns = roleOf(m, 'turns');
  const w = m.worker;
  const c = ciOf(m, live);
  if (removing(m)) return { tone: 'neutral', word: 'Removing…', say: 'What runs there finishes first' };
  // A test box Citadel holds (src/test-box.ts TestBoxes.boxHold): off, or about to be, on purpose.
  const hold = m.vm_of && (m.last_seen_at || w?.seen) ? /^paused(?:: (.+)| .+)$/.exec(m.manners?.held ?? '') : null;
  if (hold) return { tone: 'neutral', word: 'Paused', say: hold[1] ? `Paused: ${hold[1]}` : hold[0].replace(/^p/, 'P'), why: away(m) ? 'Citadel shut this test box down to make room on its PC. It starts again by itself.' : 'What runs there finishes, then Citadel shuts this test box down to make room on its PC.' };
  if (away(m)) {
    const seen = Math.max(m.last_seen_at ?? 0, w?.seen ?? 0);
    if (!seen) return { tone: 'info', word: 'New', say: 'Not connected yet', why: 'Nothing has connected from it yet. Run its line on that computer.', act: { kind: 'connect', label: 'Show its line' }, need: true };
    return { tone: m.status === 'down' ? 'warn' : 'neutral', word: 'Away', say: `Last heard from ${ago(seen)}` };
  }
  if (m.copies && !m.copies.picked) return { tone: 'warn', word: 'Two copies', say: 'Two copies of its agent run there', why: 'Two copies of its agent use one token, and one is kept off. Pick the one that stays.', act: { kind: 'role', label: 'Pick one' }, need: true };
  if (m.paused?.length && on.length) return { tone: 'neutral', word: 'Partly paused', say: 'Only what is switched on takes work', act: { kind: 'resume', label: 'Resume' }, why: 'The rest stays off until you resume it.' };
  if (m.paused?.length) return { tone: 'neutral', word: 'Paused', say: m.paused_until?.until ? `Paused ${m.paused_until.words}` : 'Everything it does is paused', why: 'What was running finishes, and nothing new starts until you resume it.', act: { kind: 'resume', label: 'Resume' } };
  const setups = on.map((r) => ({ r, run: lastRun(r) })).filter((x) => x.run);
  if (!turns?.on && !w?.host && !roles.some((r) => r.projects.length) && !setups.length) return { tone: 'info', word: 'New', say: 'Connected, not doing anything yet', why: 'What should it do?', act: { kind: 'setup', label: 'Set it up' }, need: true };
  const busy = setups.find((x) => !x.run?.done && !x.run?.interrupted);
  if (busy?.run?.kind === 'test') return { tone: 'info', word: 'Testing', say: `Testing ${busy.r.name}` };
  if (busy) return { tone: 'info', word: 'Setting up', say: `Setting up ${busy.r.name}` };
  const stuck = SHARED_ROLES.flatMap((k) => roleOf(m, k) ?? []).filter((r) => blocking(m, r));
  if (stuck.length) return { tone: 'danger', word: 'Blocking work', say: `${stuck.map((r) => r.name).join(', ')}: work is waiting`, why: `Work is waiting for ${stuck.map((r) => r.name).join(' and ')}, and this computer can't run it yet.`, act: { kind: 'role', label: 'Set it up', role: stuck[0].role }, need: true };
  const mine = turns?.on && w?.on;
  const blocked = mine ? ofTurns(m, live) : null;
  if (blocked) return blocked;
  const rest = ofRest(m, live, setups, c);
  // One Claude account expired there while another works (#3071): a warning, since turns go on; a worse trouble speaks first.
  const expired = mine ? (w.accounts ?? []).filter((a) => a.there === 'expired') : [];
  if (expired.length && !rest.need) {
    const why = `Your Claude ${accountsOf(expired)} sign-in here expired. Your minions here use ${accountsOf((w?.accounts ?? []).filter((a) => a.there === 'in'))} until you sign in again.`;
    return { tone: 'warn', word: 'Needs sign-in', say: rest.say, why, act: { kind: 'signin', label: 'Sign in' }, need: true, up: rest.up };
  }
  // Signed out of GitHub, it still runs minions and jobs: it counts as ready, and a worse trouble speaks first.
  if (mine && w.github === false && !rest.need)
    return { tone: 'warn', word: 'Needs sign-in', say: rest.up ? rest.say : 'Your minions can’t push from here', why: 'Your minions there can’t push or open pull requests until you sign in to GitHub on that computer.', act: { kind: 'signin', label: 'Sign in', verb: 'signin-github' }, need: true, up: rest.up };
  // GitHub refused a scheme it lends CI to (#3077): shown, but the computer works and its owner may have no say in that repo.
  const refused = on.flatMap((r) => refusedSchemes(m, r));
  if (refused.length && rest.up) {
    return { ...rest, refused, act: { kind: 'role', label: refused.length > 1 ? `See all ${refused.length}` : 'See CI runners', role: 'ci' } };
  }
  return rest;
}

/** "account 1", "accounts 1 and 2". @param {{ n: number }[]} list */
const accountsOf = (list) => `account${list.length === 1 ? '' : 's'} ${new Intl.ListFormat('en').format(list.map((a) => String(a.n)))}`;

/** What stops its owner's minions there, or null when nothing does. @param {MachineRow} m @param {Live | null} live @returns {Health | null} */
function ofTurns(m, live) {
  const w = /** @type {NonNullable<MachineRow['worker']>} */ (m.worker);
  const st = workerState(m);
  const expired = (w.accounts ?? []).filter((a) => a.there === 'expired');
  switch (st.word) {
    case 'Ready':
    case 'Ready · no mise':
      return null;
    case 'Not set up yet':
      return {
        tone: 'warn',
        word: 'Needs set-up',
        say: 'Your minions can’t run here yet',
        why: onlySetup(m) ? 'Your minions run here once you set it up.' : 'Your minions run here once you run one line on that computer.',
        act: { kind: 'role', label: onlySetup(m) ? 'Set it up' : 'Show the line', role: 'turns' },
        need: true,
      };
    case 'Needs a Claude sign-in':
      return {
        tone: 'warn',
        word: 'Needs sign-in',
        say: 'No minion of yours starts here',
        why: expired.length ? `Your Claude ${(w.accounts?.length ?? 0) > 1 ? `${accountsOf(expired)} ` : ''}sign-in on that computer expired: sign in again there.` : 'Your minions need you signed in to Claude on that computer.',
        act: { kind: 'signin', label: 'Sign in' },
        need: true,
      };
    case 'Disk cap reached': {
      const cap = heldCaps(m)?.disk_gb ?? w.disk_gb ?? 0;
      const page = roleOf(m, 'turns')?.caps.disk_gb;
      if (page != null && page > cap) return { tone: 'info', word: 'Raising', say: `Raising your minions’ disk to ${page} GB` };
      const to = raiseTo(cap, w.disk_gb, capMax(m, 'turns', 'disk_gb', cap, { free: freeGb(m, live), used: w.disk_gb }));
      const why = `Your minions’ files fill their ${cap} GB, so no new one starts here.${to ? '' : ' The drive has no room for more.'}`;
      return { tone: 'danger', word: 'Disk full', say: 'No new minion starts here', why, act: to ? { kind: 'raise', label: `Raise to ${to} GB`, role: 'turns', to } : { kind: 'role', label: 'See what fills it', role: 'turns' }, need: true };
    }
    case 'Self-test failed':
      return { tone: 'danger', word: 'Test failed', say: 'No minion of yours starts here', why: st.why, act: { kind: 'test', label: 'Test again' }, need: true };
    case 'Not tested yet':
      if (w.test && !w.test.done) return { tone: 'info', word: 'Testing', say: 'Its self-test is running' };
      return { tone: 'warn', word: 'Needs a test', say: 'Your minions can’t run here yet', why: 'Your minions run here once its self-test passes. It takes about a minute.', act: { kind: 'test', label: 'Run the self-test' }, need: true };
    case 'Lent to no scheme':
      return { tone: 'warn', word: 'No schemes', say: 'No minion of yours starts here', why: 'Your minions may run here, but for none of your schemes.', act: { kind: 'lend', label: 'Allow all my schemes' }, need: true };
    // These clear by themselves, or need something done at that PC that the line spells out.
    default:
      return st.tone === 'info' ? { tone: 'info', word: 'Starting', say: st.why } : { tone: st.tone, word: st.word === 'Away' ? 'Minions off' : st.word, say: 'No new minion starts here', why: st.why, need: st.word !== 'Wrong Claude version' };
  }
}

/** Its shared roles' troubles, then what it is doing. @param {MachineRow} m @param {Live | null} live @param {{ r: MachineRole, run: ReturnType<typeof lastRun> }[]} setups @param {ReturnType<typeof ciOf>} c @returns {Health} */
function ofRest(m, live, setups, c) {
  const on = (m.roles ?? []).filter((r) => r.on);
  const has = (/** @type {MachineRoleKey} */ k) => on.some((r) => r.role === k);
  const disk = has('ci') ? c?.disk : null;
  if (disk?.used_gb != null && disk.cap_gb != null && disk.used_gb > disk.cap_gb) {
    const to = raiseTo(disk.cap_gb, disk.used_gb, capMax(m, 'ci', 'disk_gb', disk.cap_gb, { free: freeGb(m, live), used: disk.used_gb }));
    return { tone: 'warn', word: 'Disk full', say: 'Build caches are being cleared', why: `Citadel keeps ${Math.round(disk.used_gb)} GB here, over its ${disk.cap_gb}. The oldest build caches go, and those builds start cold.`, act: to ? { kind: 'raise', label: `Raise to ${to} GB`, role: 'ci', to } : null, need: true };
  }
  if (has('ci') && c?.off?.startsWith('has only ')) return { tone: 'warn', word: 'Low on disk', say: 'No new CI job starts here', why: `It ${c.off}. Free some space on that computer.`, need: true };
  const broke = setups.filter((x) => failedRun(x.r) && !lendsNothing(m, x.r));
  // Minion turns' first: its owner's minions wait on it, and its worker being there makes the self-test its fix.
  const failed = broke.find((x) => x.r.role === 'turns' && m.worker?.here) ?? broke[0];
  // Its worker is there, so only the self-test is left, and a pass gives it turns again (#3087).
  if (failed?.r.role === 'turns' && m.worker?.here)
    return {
      tone: 'danger',
      word: 'Set-up failed',
      say: 'No minion of yours starts here',
      why: `Its last Set up failed: ${(failed.run?.failed_before ?? failed.run?.why ?? 'a step failed').replace(/\.$/, '')}. Your minions run here again once its self-test passes. It takes about a minute.`,
      act: { kind: 'test', label: 'Run the self-test' },
      need: true,
    };
  if (on.some((r) => ciGone(m, r))) return { tone: 'warn', word: 'CI offline', say: 'No CI job starts here', why: 'Its CI runner agent isn’t connected, though the computer is.', act: { kind: 'role', label: 'See CI runners', role: 'ci' }, need: true };
  // Its Builds worked until Citadel's build images changed (src/role-setup.ts imagesChanged, imagesMissing).
  if (failed?.r.role === 'builds' && /build images changed since|isn't pulled on this PC/.test(failed.run?.why ?? ''))
    return { tone: 'warn', word: 'Needs set-up', say: 'Builds need new build images', why: 'This computer lacks Citadel’s newest build images. No build starts here until you press Set up under Builds.', act: { kind: 'role', label: 'See Builds', role: 'builds' }, need: true };
  if (failed) return { tone: 'warn', word: 'Set-up failed', say: `${failed.r.name} isn't set up`, why: `Setting up ${failed.r.name} failed. Nothing is waiting for it.`, act: { kind: 'role', label: 'See why', role: failed.r.role }, need: true };
  if (m.signed_out && on.length) return { tone: 'warn', word: 'Signed out', say: 'Nobody is signed in to Windows there', why: 'Desktop jobs wait until someone signs in to Windows on that computer.', need: true };
  // The server's own findings about tools and folders count only while they are lent to someone.
  const { fix } = /** @type {{ fix?: string | null }} */ (m);
  const tools = ['lend', 'tick', 'workspace_tools'].includes(fix ?? '');
  if (m.status === 'fix' && fix && (!tools || (has('tools') && roleOf(m, 'tools')?.projects.length))) return { tone: 'warn', word: 'Needs a look', say: m.reason, why: m.reason.endsWith('.') ? m.reason : `${m.reason}.`, act: { kind: 'fix', label: '' }, need: true };
  if (has('ci') && c?.use?.pause) return { tone: 'neutral', word: 'Paused', say: `CI paused ${c.use.pause.words}`, why: 'Running CI jobs finish; no new one starts here.', act: { kind: 'resume-ci', label: 'Resume' } };
  if (!on.length) return { tone: 'neutral', word: 'Off', say: 'Everything is switched off' };
  const pool = has('turns') ? live?.pool.find((p) => p.id === m.id) : null;
  const jobs = has('ci') ? (c?.running.length ?? 0) : 0;
  const holds = has('ci') && c?.use ? (c.use.held ? `not lending: ${heldLabel(c.use.held).toLowerCase()}` : c.use.busy && !c.use.busy.anyway ? 'leaving you room' : '') : m.manners?.held ? `not lending: ${heldLabel(m.manners.held).toLowerCase()}` : '';
  const doing = [pool?.used ? count(pool.used, 'minion') : '', jobs ? count(jobs, 'CI job') : ''].filter(Boolean);
  /** @param {string} s */
  const line = (s) => (holds ? `${s}, ${holds}` : s);
  if (doing.length) return { tone: 'ok', word: 'Working', say: line(`Running ${doing.join(' and ')}`), up: true };
  const room = pool ? pool.size - pool.used : 0;
  return { tone: 'ok', word: 'Ready', say: line(room > 0 ? `Room for ${count(room, 'minion')}` : "Waiting for your schemes' work"), up: true };
}
