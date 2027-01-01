// The Files view (#676): a scheme's shared folder and the files its minions linked, in one place. Folders down the
// left, the newest of each folder as sections on All, a list with search and kind filters, a preview on the right,
// and an upload into the shared folder. The server searches and counts the shared folder and sends the rows drawn (#3129). Cara, 2026-11-14, picking from the takes: "Can we combine A and B? I like the
// upload option and folder sorting from B, but everything else from A looks nicer" and "One Files view".
import { lookBookLink } from './look-book.js';
import { ago, api, fileExt, fileKind, formatSize, h, noAutofill, sharedHref, sharedUrl, threadLabel, view } from './base.js';
import { fileRows, pinButton, previewBody } from './artifacts.js';
import { optimistic } from './ui/optimistic.js';
import { loadingLine } from './ui/state.js';
import { toast } from './ui/status.js';
import { startUpload } from './ui/upload.js';

/** @import { ArtifactFile, SharedFile } from './types/files.js' */
/** @import { View } from './types.js' */
/** @import { UploadResult } from './ui/upload.js' */
/** @typedef {{ file: File, path: string, at: number, progress: number, failed?: boolean }} PendingUpload */
/** @typedef {{ files: File[], folder: string }} Staged */
/** @typedef {{ projectId: number, sel: string, q: string, kind: string, open: string | null, openItem: FileItem | null, limit: number, pending: PendingUpload[], added: SharedFile[], staged: Staged | null,
 *   answers: Map<string, FilesAnswer>, latest: FilesAnswer | null, stale: boolean, asking: string, failed: { key: string, message: string } | null, sent: number, taken: number }} FilesState
 * `added`: uploads done that no answer has yet; `answers`: by question; `latest`: the newest, for the folders; `stale`: walk the folder again; `asking`: the question and rows on their way. */
/** The server's answer to one question, its `files` as far as they were asked for (src/files-page.ts). @typedef {{ files: SharedFile[], total: number, folders: Record<string, number>, kinds: Record<string, number>, sections: { folder: string, files: SharedFile[], total: number }[], sectioned: number, open: SharedFile | null, walked: number }} FilesAnswer */
/** One row of the view: a shared-folder file, a minion's artifact, or an upload on its way. @typedef {{ key: string, folder: string, where: string, href?: string, src?: string, file?: ArtifactFile | SharedFile, pending?: PendingUpload, name: string, kind: string, size: number, mtime: number, path: string, missing?: boolean, pinned?: boolean }} FileItem */
/** The element the staged panel is drawn into remembers which pick it drew. @typedef {HTMLElement & { __staged?: Staged | null }} StageEl */

/** Folders the README names, in its order; the rest follow by name, then the top level. */
const ORDER = ['inbox', 'handoffs', 'reports', 'specs', 'mockups'];
/** Folders tooling writes (the retro log, rule drafts): kept out of All and its sections, still a folder of their own. */
const TOOLING = new Set(['retro-log', 'rule-drafts']);
const TOP = '';
// What the server lists (sharedListable in src/artifacts.ts): any known kind in inbox/, else no code or data.
/** @param {string} path */
const listed = (path) => (path.startsWith('inbox/') ? !!fileKind(path) : !!fileKind(path) && fileKind(path) !== 'text');
const MINIONS = '@minions';
const SECTION = 5; // files each folder shows on All
const PAGE = 200; // rows a folder or search draws before "Show more", and the most the server sends at once
const ANSWERS = 20; // questions whose answers are kept, so going back to a folder shows it at once
const TYPING_MS = 150;
/** @type {[string, string, (k: string) => boolean][]} */
const KINDS = [
  ['all', 'All kinds', () => true],
  ['docs', 'Docs', (k) => k === 'markdown' || k === 'pdf' || k === 'canvas' || k === 'text'],
  ['pages', 'Pages', (k) => k === 'html'],
  ['images', 'Images', (k) => k === 'image'],
  ['media', 'Video and sound', (k) => k === 'video' || k === 'audio'],
  ['downloads', 'Downloads', (k) => k === 'download'],
];
/** Every kind a file can be, as fileKind names them. */
const KIND_NAMES = ['markdown', 'pdf', 'canvas', 'text', 'html', 'image', 'video', 'audio', 'download'];

// What the view shows, kept while the scheme stays open: the folder, search, kind, the file previewed, and
// uploads on their way. A different scheme starts afresh.
// One per scheme, so another scheme's uploads (and their progress rows and Retry) are kept while it is open.
/** @type {Map<number, FilesState>} */
const states = new Map();
/** @returns {FilesState} */
const state = () => {
  if (!states.has(/** @type {View} */ (view).projectId))
    states.set(/** @type {View} */ (view).projectId, { projectId: /** @type {View} */ (view).projectId, sel: 'all', q: '', kind: 'all', open: null, openItem: null, limit: PAGE, pending: [], added: [], staged: null, answers: new Map(), latest: null, stale: true, asking: '', failed: null, sent: 0, taken: 0 });
  return /** @type {FilesState} */ (states.get(/** @type {View} */ (view).projectId));
};

/** Whether a file is still uploading in any scheme; a reload now would lose it. */
export const filesUploading = () => [...states.values()].some((s) => s.pending.some((p) => !p.failed));

/** @param {string} folder */
const label = (folder) => (folder === MINIONS ? 'Linked by minions' : folder === TOP ? 'Top level' : folder === 'all' ? 'All' : folder === 'pinned' ? 'Pinned' : ORDER.includes(folder) ? folder[0].toUpperCase() + folder.slice(1) : folder);
/** @param {string} path */
const folderOf = (path) => (path.includes('/') ? path.slice(0, path.indexOf('/')) : TOP);
/** @param {string} path */
const dirOf = (path) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '');

/** The words searched for. @param {FilesState} s */
const termsOf = (s) => s.q.toLowerCase().split(/\s+/).filter(Boolean);
/** @param {FilesState} s */
const kindOf = (s) => KINDS.find(([k]) => k === s.kind) ?? KINDS[0];
/** Whether the list is of files this page already has: the pinned, or the ones minions linked. @param {FilesState} s */
const ownList = (s) => !termsOf(s).length && (s.sel === 'pinned' || s.sel === MINIONS);
/** @param {FilesState} s */
const sectioned = (s) => !termsOf(s).length && s.sel === 'all';

/** What the server is asked for the list as it stands, also the name its answer is kept by. @param {FilesState} s */
function question(s) {
  const q = new URLSearchParams();
  const terms = termsOf(s);
  if (terms.length) q.set('q', terms.join(' '));
  if (terms.length || s.sel === 'all' || ownList(s)) q.set('skip', [...TOOLING].filter((f) => !terms.length || f !== s.sel).join(','));
  else q.set('folder', s.sel);
  if (!terms.length && (s.sel === 'all' || ownList(s))) {
    q.set('each', String(SECTION));
    q.set('first', ORDER.join(','));
  }
  if (s.kind !== 'all' && !ownList(s)) q.set('kinds', KIND_NAMES.filter(kindOf(s)[2]).join(','));
  return q.toString();
}

/** How many rows the list needs from the server, or folders on All, SECTION rows each. @param {FilesState} s */
const wanted = (s) => (ownList(s) ? 0 : sectioned(s) ? s.limit / SECTION : s.limit);
/** Whether `got` lacks some of them. @param {FilesState} s @param {FilesAnswer} got */
const lacks = (s, got) => (sectioned(s) ? got.sections.length < Math.min(wanted(s), got.sectioned) : got.files.length < Math.min(wanted(s), got.total));

/** Ask for what the list lacks, unless it is on its way or was just refused. @param {FilesState} s */
function ask(s) {
  const q = question(s);
  const got = s.answers.get(q);
  const key = `${wanted(s)} ${q}`;
  if (s.asking === key || s.failed?.key === key) return;
  if (s.stale || !got || lacks(s, got)) void load(s, q, key);
}

/** @param {FilesState} s @param {string} q @param {string} key */
async function load(s, q, key) {
  const mine = ++s.sent;
  const fresh = s.stale;
  const want = wanted(s);
  const folded = sectioned(s) || ownList(s);
  const open = s.open?.startsWith('s:') ? s.open : null;
  s.asking = key;
  s.failed = null;
  const kept = fresh ? undefined : s.answers.get(q);
  const files = [...(kept?.files ?? [])];
  const sections = [...(kept?.sections ?? [])];
  /** @type {FilesAnswer | undefined} */
  let got = kept;
  try {
    for (let more = true; more; ) {
      const url = new URLSearchParams(q);
      url.set('limit', String(folded ? 1 : Math.min(PAGE, Math.max(1, want - files.length))));
      if (folded && sections.length) url.set('past', sections[sections.length - 1].folder);
      else if (files.length) url.set('after', files[files.length - 1].path);
      if (open) url.set('open', open.slice(2));
      if (fresh && !got) url.set('fresh', '1');
      const page = /** @type {FilesAnswer} */ (await api(`api/projects/${s.projectId}/shared?${url}`));
      // They have moved on: what is left of a long folder can wait until they are back.
      if (question(s) !== q) {
        if (mine === s.sent) s.asking = '';
        return;
      }
      const had = files.length + sections.length;
      const here = new Set([...files.map((f) => f.path), ...sections.map((x) => `${x.folder}/`)]);
      if (!folded) files.push(...page.files.filter((f) => !here.has(f.path))); // All draws its sections alone
      sections.push(...page.sections.filter((x) => !here.has(`${x.folder}/`)));
      got = { ...page, files, sections, walked: Math.min(page.walked, got?.walked ?? Infinity) };
      more = folded ? sections.length < Math.min(want, got.sectioned) : files.length < Math.min(want, got.total);
      if (!more || files.length + sections.length > had) continue;
      // Nothing after the last one we have: the folder changed under us, so start over; read afresh, that is all there is.
      if (kept) s.stale = true;
      else Object.assign(got, folded ? { sectioned: sections.length } : { total: files.length });
      more = false;
    }
  } catch (err) {
    if (mine !== s.sent) return;
    s.asking = '';
    s.failed = { key, message: /** @type {Error} */ (err).message };
    return redrawFor(s);
  }
  // An older answer still counts until a newer one is in, so a folder that keeps changing is never left undrawn.
  if (!got || mine < s.taken) return;
  s.taken = mine;
  if (mine === s.sent) s.asking = '';
  if (fresh && mine === s.sent) s.stale = false;
  if (fresh || got.walked > (s.latest?.walked ?? 0)) s.answers.clear();
  s.answers.delete(q);
  s.answers.set(q, got);
  if (s.answers.size > ANSWERS) s.answers.delete(/** @type {string} */ (s.answers.keys().next().value));
  s.latest = got;
  s.added = notWalked(s);
  if (open && s.open === open) s.openItem = got.open && sharedItem(s, got.open);
  redrawFor(s);
}

/** @param {FilesState} s */
const redrawFor = (s) => {
  if (view?.kind === 'project' && /** @type {View} */ (view).projectId === s.projectId) renderFiles();
};

/** The shared folder may have changed: read it again, keeping what is drawn until the answer comes. */
export function refreshFiles() {
  if (!document.getElementById('files-view')) return;
  Object.assign(state(), { stale: true, asking: '', failed: null });
  renderFiles();
}

/** The pinned shared files, as the sidebar has them. */
const sharedPinned = () => /** @type {View} */ (view).shared ?? [];

/** @param {FilesState} s @param {SharedFile} f @returns {FileItem} */
const sharedItem = (s, f) => ({
  key: `s:${f.path}`,
  folder: folderOf(f.path),
  where: dirOf(f.path) || 'top level',
  href: sharedHref(s.projectId, f.path),
  src: `${sharedUrl(s.projectId, f.path)}&v=${f.mtime}`,
  file: f,
  ...pick(f),
});

/**
 * Shared files as rows. Whether one is pinned is what the page's list of pins says, so a pin set anywhere shows in every place.
 * @param {FilesState} s
 * @param {SharedFile[]} files
 */
function sharedItems(s, files) {
  if (!(/** @type {View} */ (view).shared)) return files.map((f) => sharedItem(s, f)); // the pins aren't in: the server's word on each
  const pins = new Map(sharedPinned().map((f) => [f.path, f]));
  return files.map((f) => sharedItem(s, pins.get(f.path) ?? Object.assign(f, { pinned_at: null, pinned_by: null })));
}

/** The uploads the server's last answer is too old to hold: its walk began before they were written. @param {FilesState} s */
const notWalked = (s) => s.added.filter((f) => f.mtime >= (s.latest?.walked ?? 0));

/** The files this page has without asking: uploads on their way, then ones just done and the minions' artifacts, newest first. @param {FilesState} s @returns {FileItem[]} */
function ownItems(s) {
  const linked = /** @type {ArtifactFile[]} */ (/** @type {View} */ (view).artifacts ?? []).map((a) => ({
    key: `a:${a.id}`,
    folder: MINIONS,
    where: threadLabel({ id: a.ticket_id, kind: /** @type {'ticket' | 'coordinator'} */ (a.ticket_kind), project_id: a.project_id, number: a.ticket_number, title: a.ticket_title }),
    href: `#/a/${a.id}`,
    src: `api/artifacts/${a.id}/raw?v=${a.mtime}`,
    file: a,
    ...pick(a),
  }));
  const pending = s.pending.map((p) => ({ key: `u:${p.path}`, folder: folderOf(p.path), where: dirOf(p.path) || 'top level', pending: p, name: p.file.name, kind: fileKind(p.file.name) ?? 'text', size: p.file.size, mtime: p.at, path: p.path }));
  return [...pending, ...newest([...sharedItems(s, notWalked(s)), ...linked])];
}
/** @param {FileItem[]} items */
const newest = (items) => items.sort((a, b) => b.mtime - a.mtime);
/** Previews (key@mtime) whose body 404ed: their Open and Download stay off (#882); a newer copy starts fresh. */
const goneKeys = new Set();
/** @param {ArtifactFile | SharedFile} f */
const pick = (f) => ({ name: f.name, kind: f.kind, size: f.size, mtime: f.mtime, path: f.path, missing: !!f.missing, pinned: !!f.pinned_at });

/**
 * The folders, in the README's order, with their counts.
 * @param {FilesState} s
 */
function folders(s) {
  const n = new Map(Object.entries(s.latest?.folders ?? {}));
  for (const it of ownItems(s)) n.set(it.folder, (n.get(it.folder) ?? 0) + 1);
  const named = [...n.keys()].filter((f) => f !== TOP && f !== MINIONS && !TOOLING.has(f));
  const shared = [...ORDER.filter((f) => n.has(f)), ...named.filter((f) => !ORDER.includes(f)).sort(), ...(n.has(TOP) ? [TOP] : [])];
  return { n, shared, minions: n.has(MINIONS), tooling: [...TOOLING].filter((f) => n.has(f)) };
}

/** Where an upload goes by default: the shared folder you're in, else inbox/. */
const uploadFolder = () => {
  const { sel } = state();
  return sel === 'all' || sel === 'pinned' || sel === MINIONS ? 'inbox' : sel;
};

/** @param {string} [folder] */
export function filesView(folder) {
  const s = state();
  if (folder) Object.assign(s, { sel: folder, q: '', open: null, limit: PAGE });
  Object.assign(s, { stale: true, asking: '', failed: null }); // opened again: what it had shows while the folder is read
  const picker = h('input', { type: 'file', multiple: true, hidden: true, id: 'files-picker' });
  picker.addEventListener('change', () => {
    stage([.../** @type {FileList} */ (picker.files)]);
    picker.value = '';
  });
  // The section is the size container; the grid inside it picks rail, chips and preview by the room it gets.
  const section = h(
    'section',
    { class: 'files-view', id: 'files-view' },
    picker,
    h(
      'div',
      { class: 'files-grid' },
      h('nav', { class: 'files-rail', id: 'files-rail', 'aria-label': 'Folders' }),
      h(
        'div',
        { class: 'files-main' },
        h('div', { class: 'files-head', id: 'files-head' }),
        h('div', { class: 'files-chips', id: 'files-chips' }),
        h('div', { class: 'files-tools' }, searchBox(), h('div', { class: 'chips', id: 'files-kinds' })),
        h('div', { id: 'files-stage' }),
        h('div', { class: 'files-list', id: 'files-list' }),
      ),
      h('aside', { class: 'files-preview', id: 'files-preview' }),
    ),
  );
  // Files dropped anywhere on the view go into the upload panel.
  let depth = 0;
  /** @param {DragEvent} e */
  const dragging = (e) => e.dataTransfer?.types?.includes('Files');
  section.addEventListener('dragenter', (e) => {
    if (!dragging(e)) return;
    depth++;
    section.classList.add('dropping');
  });
  section.addEventListener('dragleave', () => {
    if (--depth <= 0) (depth = 0), section.classList.remove('dropping');
  });
  section.addEventListener('dragover', (e) => dragging(e) && e.preventDefault());
  section.addEventListener('drop', (e) => {
    if (!dragging(e)) return;
    e.preventDefault();
    depth = 0;
    section.classList.remove('dropping');
    stage([.../** @type {DataTransfer} */ (e.dataTransfer).files]);
  });
  return section;
}

/** @type {ReturnType<typeof setTimeout> | undefined} */
let typing;
function searchBox() {
  const input = h('input', { type: 'search', id: 'files-search', placeholder: 'Search names, folders and minions…', 'aria-label': 'Search files', ...noAutofill('files-search'), value: state().q });
  input.addEventListener('input', () => {
    Object.assign(state(), { q: input.value, limit: PAGE });
    renderFiles(false);
    clearTimeout(typing);
    typing = setTimeout(renderFiles, TYPING_MS);
  });
  return input;
}

/**
 * Draw the view from what the server answered and the page's own files, and ask for what it lacks (`asks`; not at each key
 * typed). Until an answer comes, the rows already here that fit show at once. Called again whenever any of it changes.
 */
export function renderFiles(asks = true) {
  const el = document.getElementById('files-view');
  if (!el) return;
  const s = state();
  const f = folders(s);
  if (s.latest && !s.stale && s.sel !== 'all' && s.sel !== 'pinned' && !f.n.has(s.sel)) s.sel = 'all'; // its last file went, or its upload failed
  const terms = termsOf(s);
  /** @param {FileItem} it */
  const inScope = (it) => (terms.length ? (!TOOLING.has(it.folder) || s.sel === it.folder) && terms.every((/** @type {string} */ t) => `${it.path} ${it.where}`.toLowerCase().includes(t)) : s.sel === 'all' ? !TOOLING.has(it.folder) : s.sel === 'pinned' ? it.pinned : it.folder === s.sel);
  const kind = kindOf(s);
  const own = ownList(s);
  if (asks) ask(s);
  const got = s.answers.get(question(s));
  const pins = sharedItems(
    s,
    sharedPinned().filter((x) => x.pinned_at),
  );
  const mine = ownItems(s);
  // The server's rows: its answer, or the fitting ones of what it answered before.
  const from = got ? [got] : [...s.answers.values()];
  const sent = new Map(from.flatMap((a) => [...a.files, ...a.sections.flatMap((x) => x.files)]).map((x) => [x.path, x]));
  const theirs = own ? (s.sel === 'pinned' ? pins : []) : sharedItems(s, [...sent.values()]).filter(inScope);
  const mineScoped = mine.filter((it) => inScope(it) && !(it.file && !('id' in it.file) && (s.sel === 'pinned' && !terms.length ? it.pinned : sent.has(it.path))));
  const uploads = mineScoped.filter((it) => it.pending);
  const all = [...uploads, ...newest([...theirs, ...mineScoped.filter((it) => !it.pending)])];
  const shown = all.filter((it) => kind[2](it.kind));
  const pinned = pins.length + mine.filter((it) => it.pinned && 'id' in /** @type {object} */ (it.file)).length;
  /** How many match in all, drawn or not; null until the server has said. */
  const count = own ? shown.length : got ? got.total + mineScoped.filter((it) => kind[2](it.kind)).length : !terms.length && s.latest && s.kind === 'all' ? (s.sel === 'all' ? null : (f.n.get(s.sel) ?? 0)) : null;

  // The rail on a wide screen, the same folders as chips on a narrow one.
  /**
   * @param {string} key
   * @param {number} n
   */
  const railButton = (key, n) => h('button', { type: 'button', 'aria-pressed': String(s.sel === key && !terms.length), onclick: () => choose(key) }, h('span', { class: 'name' }, label(key)), h('span', { class: 'count' }, n));
  const total = [...f.n].reduce((sum, [k, n]) => sum + (TOOLING.has(k) ? 0 : n), 0);
  /** @type {HTMLElement} */ (document.getElementById('files-rail')).replaceChildren(
    railButton('all', total),
    pinned ? railButton('pinned', pinned) : '',
    f.shared.length ? h('h5', {}, 'Shared folder') : '',
    ...f.shared.map((k) => railButton(k, f.n.get(k) ?? 0)),
    f.minions ? h('h5', {}, 'Minions') : '',
    f.minions ? railButton(MINIONS, f.n.get(MINIONS) ?? 0) : '',
    f.tooling.length ? h('h5', {}, 'Tooling') : '',
    ...f.tooling.map((k) => railButton(k, f.n.get(k) ?? 0)),
  );
  /** @type {HTMLElement} */ (document.getElementById('files-chips')).replaceChildren(
    ...['all', ...(pinned ? ['pinned'] : []), ...f.shared, ...(f.minions ? [MINIONS] : []), ...f.tooling].map((k) =>
      h('button', { type: 'button', class: `chip${s.sel === k && !terms.length ? ' on' : ''}`, onclick: () => choose(k) }, label(k), h('span', { class: 'count' }, k === 'all' ? total : k === 'pinned' ? pinned : f.n.get(k))),
    ),
  );

  const title = terms.length ? 'Search' : label(s.sel);
  /** @type {HTMLElement} */ (document.getElementById('files-head')).replaceChildren(
    h('h2', {}, title),
    h('span', { class: 'muted' }, count === null ? '…' : String(count)),
    h('span', { class: 'spacer' }),
    lookBookLink(/** @type {View} */ (view).projectId, null, { class: 'button secondary look-files' }),
    h('button', { type: 'button', class: 'upload', onclick: () => /** @type {HTMLElement} */ (document.getElementById('files-picker')).click() }, 'Upload'),
  );
  /** @type {HTMLElement} */ (document.getElementById('files-kinds')).replaceChildren(
    ...KINDS.map(([k, name, match]) => {
      const n = (own ? all : mineScoped).filter((it) => match(it.kind)).length + (own ? 0 : Object.entries((got ?? s.latest)?.kinds ?? {}).reduce((sum, [is, c]) => sum + (match(is) ? c : 0), 0));
      if (!n && k !== 'all' && k !== s.kind) return '';
      return h(
        'button',
        {
          type: 'button',
          class: `chip${k === s.kind ? ' on' : ''}`,
          onclick: () => {
            Object.assign(state(), { kind: k, limit: PAGE });
            renderFiles();
          },
        },
        name,
        h('span', { class: 'count' }, n),
      );
    }),
  );
  renderStage();

  const list = /** @type {HTMLElement} */ (document.getElementById('files-list'));
  const drop = () => h('button', { type: 'button', class: 'files-drop', onclick: () => /** @type {HTMLElement} */ (document.getElementById('files-picker')).click() }, 'Drop files here or ', h('u', {}, 'choose files'), ' · they go to ', h('b', {}, `${uploadFolder()}/`), ', or a folder you pick');
  const failed = s.failed ? h('p', { class: 'muted files-failed' }, `Couldn't read the files: ${s.failed.message} `, h('button', { type: 'button', class: 'secondary', onclick: refreshFiles }, 'Retry')) : '';
  const loading = !got && !own && !failed;
  if (sectioned(s)) {
    // All: the newest few of each folder, as sections, each opening its folder.
    /**
     * @param {string} key
     * @param {FileItem[]} rows
     * @param {number} [unseen] files of it the server counted, past the ones it sent
     */
    const section = (key, rows, unseen = 0) => {
      const of = rows.filter((it) => kind[2](it.kind));
      const n = of.length + unseen;
      if (!of.length && key !== 'inbox') return '';
      return h(
        'section',
        { class: 'files-section' },
        h('header', {}, h('b', { title: label(key) }, label(key)), h('span', { class: 'count' }, loading ? '…' : n), h('span', { class: 'spacer' }), n > SECTION ? h('button', { type: 'button', class: 'link', onclick: () => choose(key) }, `All ${n} →`) : ''),
        key === 'inbox' ? drop() : '',
        ...of.slice(0, SECTION).map((it) => row(it, key !== TOP && it.where.split('/').length > 2)),
      );
    };
    /** @param {string} k */
    const byFolder = (k) => all.filter((it) => it.folder === k);
    /** @param {string} k */
    const unseen = (k) => {
      const part = got?.sections.find((x) => x.folder === k);
      return part ? part.total - part.files.length : 0;
    };
    const sections = [pinned ? section('pinned', newest([...pins, ...mine.filter((it) => it.pinned && 'id' in /** @type {object} */ (it.file))])) : '', ...['inbox', ...f.shared.filter((k) => k !== 'inbox')].map((k) => section(k, byFolder(k), unseen(k))), f.minions ? section(MINIONS, byFolder(MINIONS)) : ''];
    const left = got ? got.sectioned - got.sections.length : 0;
    list.replaceChildren(failed, ...sections, loading ? loadingLine('Loading…') : left > 0 && !failed ? moreButton(left, PAGE / SECTION, ' folders', !!got && lacks(s, got)) : '');
  } else {
    // The server's rows end part way: one of ours older than the last of them waits for its place.
    const end = !own && got && got.files.length < got.total ? (got.files[got.files.length - 1]?.mtime ?? Infinity) : -Infinity;
    const rows = shown
      .filter((it) => it.pending || it.mtime >= end)
      .slice(0, s.limit)
      .map((it) => row(it, true));
    const left = (count ?? rows.length) - rows.length;
    const short = !own && got && lacks(s, got);
    list.replaceChildren(s.sel !== MINIONS && !terms.length ? drop() : '', ...(rows.length || loading || failed ? rows : [h('p', { class: 'muted' }, terms.length ? 'Nothing matches.' : 'Nothing here yet.')]), failed || (loading ? loadingLine('Loading…') : left > 0 ? moreButton(left, PAGE, '', !!short) : ''));
  }
  renderPreview([...all, ...mine, ...pins]);
}

/** The button under a list: the next `n` of the `left` not drawn yet. @param {number} left @param {number} n @param {string} what @param {boolean} busy */
const moreButton = (left, n, what, busy) =>
  h(
    'button',
    {
      type: 'button',
      class: 'secondary more',
      disabled: busy,
      onclick: () => {
        state().limit += PAGE;
        renderFiles();
      },
    },
    busy ? 'Loading…' : `Show ${Math.min(n, left)} more${what}${left > n ? ` of ${left}` : ''}`,
  );

/** @param {string} key */
function choose(key) {
  Object.assign(state(), { sel: key, q: '', limit: PAGE });
  const search = /** @type {HTMLInputElement | null} */ (document.getElementById('files-search'));
  if (search) search.value = '';
  renderFiles();
  document.getElementById('files-list')?.scrollTo(0, 0);
}

/**
 * One file: its badge (or the picture itself), name, where it is, when, size and pin.
 * @param {FileItem} it
 * @param {boolean} where
 */
function row(it, where) {
  const s = state();
  const thumb = it.kind === 'image' && !it.pending && !it.missing ? h('span', { class: 'badge thumb' }, h('img', { src: it.src, alt: '', loading: 'lazy' })) : h('span', { class: `badge k-${it.kind}` }, fileExt(it.name));
  const when = it.pending ? (it.pending.failed ? 'failed' : `${Math.round(it.pending.progress * 100)}%`) : it.missing ? 'missing' : ago(it.mtime);
  const a = h(
    it.href ? 'a' : 'div',
    {
      class: `artifact-item files-row${s.open === it.key ? ' active' : ''}${it.missing ? ' missing' : ''}${it.pending ? ' pending' : ''}`,
      href: it.href,
      title: it.path,
      'data-key': it.key,
    },
    thumb,
    h('span', { class: 'text' }, h('span', { class: 'name' }, it.name), where ? h('span', { class: 'meta' }, it.where) : ''),
    h('span', { class: 'when' }, when, h('br'), formatSize(it.size)),
    it.file ? pinButton(it.file) : h('span', { class: 'pin-space' }),
  );
  fileRows.set(a, it.missing ? { file: it.file } : it);
  if (it.href)
    /** @type {HTMLElement} */ (a).addEventListener('click', (e) => {
      // With room for the preview, a plain click shows it there; otherwise the link opens the full viewer.
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if (getComputedStyle(/** @type {HTMLElement} */ (document.getElementById('files-preview'))).display === 'none') return;
      e.preventDefault();
      s.open = it.key;
      renderFiles();
    });
  return a;
}

/** @param {FileItem[]} all */
function renderPreview(all) {
  const el = /** @type {HTMLElement} */ (document.getElementById('files-preview'));
  const s = state();
  // A shared file picked in a list you have left since stays, as the server last had it (null: gone).
  const it = s.open ? (all.find((x) => x.key === s.open) ?? (s.open.startsWith('s:') && s.openItem?.key === s.open ? s.openItem : null)) : null;
  s.openItem = it;
  if (!it?.file) {
    if (el.dataset.key !== '') el.replaceChildren(h('p', { class: 'muted empty' }, 'Pick a file to preview it here.'));
    el.dataset.key = '';
    return;
  }
  // Redrawn only when another file (or a newer copy of it) is picked, so a page in its frame keeps its place.
  const id = `${it.key}@${it.mtime}`;
  const head = h(
    'div',
    { class: 'files-preview-head' },
    h('h3', {}, it.name),
    h('div', { class: 'meta' }, `${it.where} · ${formatSize(it.size)} · ${ago(it.mtime)}`),
    h('div', { class: 'row' }, goneKeys.has(id) ? '' : h('a', { class: 'button secondary', href: it.href }, 'Open'), goneKeys.has(id) ? '' : h('a', { class: 'button secondary', href: `${it.src}&download` }, 'Download'), h('span', { class: 'spacer' }), pinButton(it.file)),
  );
  if (el.dataset.key === id) return /** @type {ChildNode} */ (el.firstChild).replaceWith(head);
  el.dataset.key = id;
  el.replaceChildren(
    head,
    previewBody(it.file, /** @type {string} */ (it.src), () => {
      goneKeys.add(id);
      if (el.dataset.key !== id) return; // another file is showing by now
      const now = el.querySelector('.files-preview-head .row');
      now?.querySelectorAll('a.button').forEach((a) => a.remove());
    }),
  );
}

// ---------- upload ----------

/** Files picked or dropped wait in a panel naming where they'll go, until Upload. */
/** @param {File[]} files */
function stage(files) {
  if (!files.length) return;
  const s = state();
  s.staged = { files: [...(s.staged?.files ?? []), ...files], folder: s.staged?.folder ?? uploadFolder() };
  renderStage();
}

function renderStage() {
  const el = /** @type {StageEl | null} */ (document.getElementById('files-stage'));
  if (!el) return;
  const s = state();
  if (!s.staged) return (el.replaceChildren(), void (el.__staged = null));
  // Already drawn for this very pick: a rebuild would take the folder box's focus and caret.
  if (el.firstChild && el.__staged === s.staged) return;
  el.__staged = s.staged;
  const { files } = s.staged;
  const known = folders(s).shared.filter((k) => k !== TOP);
  const input = h('input', { type: 'text', list: 'files-folders', value: s.staged.folder, 'aria-label': 'Folder', spellcheck: 'false', autocomplete: 'off' });
  input.addEventListener('input', () => {
    /** @type {Staged} */ (s.staged).folder = input.value;
  });
  const go = () => {
    const folder = input.value.trim().replace(/^\/+|\/+$/g, '');
    s.staged = null;
    // Show the folder they're going to, so the new rows are in sight.
    Object.assign(s, { sel: folder.split('/')[0] || TOP, q: '', kind: 'all', limit: PAGE });
    const search = /** @type {HTMLInputElement | null} */ (document.getElementById('files-search'));
    if (search) search.value = '';
    renderStage();
    for (const file of files) upload(file, folder);
  };
  input.addEventListener('keydown', (e) => e.key === 'Enter' && go());
  el.replaceChildren(
    h(
      'div',
      { class: 'files-stage' },
      h('b', {}, `Upload ${files.length} file${files.length === 1 ? '' : 's'}`),
      h('ul', {}, ...files.map((f) => h('li', {}, h('span', { class: 'name' }, f.name), h('span', { class: 'muted' }, formatSize(f.size))))),
      h('label', {}, "To the shared folder's", input, '/'),
      h('datalist', { id: 'files-folders' }, ...known.map((k) => h('option', { value: k }))),
      h('p', { class: 'muted small' }, 'Kept byte for byte, never recompressed, any size: a big file goes in pieces and picks up where it left off if the connection drops. A name already there gets a number, so nothing is overwritten.'),
      h(
        'div',
        { class: 'row' },
        h('button', { type: 'button', onclick: go }, 'Upload'),
        h(
          'button',
          {
            type: 'button',
            class: 'secondary',
            onclick: () => {
              s.staged = null;
              renderStage();
            },
          },
          'Cancel',
        ),
      ),
    ),
  );
}

/**
 * One file, shown in its folder at once with its progress; a failure takes it back out, with a toast and Retry.
 * @param {File} file
 * @param {string} folder
 */
function upload(file, folder) {
  const s = state();
  const projectId = /** @type {View} */ (view).projectId;
  /** @type {PendingUpload} */
  const p = { file, path: `${folder ? `${folder}/` : ''}${file.name}`, at: Date.now(), progress: 0 };
  optimistic({
    label: `upload ${file.name}`,
    apply: () => {
      p.progress = 0;
      s.pending.unshift(p);
      redraw();
    },
    send: () =>
      put(projectId, folder, file, (progress) => {
        p.progress = progress;
        const when = document.querySelector(`.files-row[data-key="u:${CSS.escape(p.path)}"] .when`);
        if (when) /** @type {ChildNode} */ (when.firstChild).textContent = `${Math.round(progress * 100)}%`;
      }),
    undo: () => {
      s.pending = s.pending.filter((x) => x !== p);
      redraw();
    },
  }).then(
    (saved) => {
      s.pending = s.pending.filter((x) => x !== p);
      if (!listed(saved.path)) toast(`Uploaded ${saved.path}. Minions can read it, but this view lists only docs, pages, pictures, clips, sound and archives outside inbox/.`, { ms: 10000 });
      // Listed now, as the server will list it; the shared folder's next scan brings the same row.
      else s.added = [{ path: saved.path, name: saved.name, kind: fileKind(saved.name) ?? 'text', display_path: `scheme shared/${saved.path}`, size: saved.size, mtime: /** @type {number} */ (saved.mtime), pinned_at: null, pinned_by: null, missing: 0 }, ...s.added];
      redraw();
    },
    () => {},
  );
  function redraw() {
    if (/** @type {View} */ (view).projectId === projectId) renderFiles();
  }
}

/**
 * Send it in chunks (ui/upload.js); a stop after its own retries fails the action, and Retry carries on from the server's offset.
 * @param {number} projectId
 * @param {string} folder
 * @param {File} file
 * @param {(fraction: number) => void} onProgress
 * @returns {Promise<UploadResult>}
 */
function put(projectId, folder, file, onProgress) {
  return new Promise((resolve, reject) => {
    const up = startUpload(`api/projects/${projectId}/shared/uploads`, file, {
      folder,
      onChange: (u) => {
        if (u.size) onProgress(u.sent / u.size);
        if (u.state === 'paused') reject(new Error(u.error || 'the upload stopped'));
      },
    });
    up.done.then(/** @type {(r: UploadResult | null) => void} */ (resolve)); // done never rejects; null only on a cancel, which nothing here does
  });
}
