// A chat's markdown: file cards and previews, #N and PR links, and where a pull request's link goes (api/prs).
/** @import { PrRepo, PrTarget } from './threadrefs.js' */
import { openView, api, baseName, fileExt, fileHref, fileKind, fileUrl, h, isLocalPath, shortPath, threadLabel, view } from './base.js';
import { schedulePaintRefs } from './refstate.js';
import { inAppHash, linkThreadRefs, linkUrls, prLinkOpen, prNumberRoute, prOwnerRoute } from './threadrefs.js';
import { linkifyHtml, markdownElement } from './ui/markdown.js';
import { holdPicSize } from './core.js';

/** @param {string} s */ function unescapeHtml(s) {
  return s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => /** @type {Record<string, string>} */ ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]);
}

/** `[title](path)` in a thread's reply: a card that opens the file full screen beside the chat. @param {number} ticketId @param {string} path @param {string} title */
function fileCardHtml(ticketId, path, title) {
  const kind = isLocalPath(path) && fileKind(path);
  if (!kind) return null;
  // An archive has nothing to preview: the card saves it.
  const href = kind === 'download' ? `${fileUrl(ticketId, path)}&download` : fileHref(ticketId, path);
  return (
    `<a class="file-card checking" data-file="${escapeHtml(path)}" href="${escapeHtml(href)}"${kind === 'download' ? ' download' : ''} title="${escapeHtml(path)}">` +
    (kind === 'image' ? `<img src="${escapeHtml(fileUrl(ticketId, path))}" alt="" loading="lazy">` : `<span class="badge k-${kind}">${escapeHtml(fileExt(path))}</span>`) +
    `<span class="text"><span class="name">${title}</span><span class="meta">${escapeHtml(shortPath(path))}</span></span></a>`
  );
}

/** `![caption](path)` in a thread's reply: the image or video itself (a card for anything else). @param {number} ticketId @param {string} path @param {string} caption */
function filePreviewHtml(ticketId, path, caption) {
  const kind = isLocalPath(path) && fileKind(path);
  if (!kind) return null;
  const src = escapeHtml(fileUrl(ticketId, path));
  let media;
  if (kind === 'image') media = `<img src="${src}" alt="${caption}" loading="lazy">`;
  // Muted and looping like a GIF; the file view has the controls.
  else if (kind === 'video') media = `<video src="${src}" muted autoplay loop playsinline preload="metadata"></video>`;
  else return fileCardHtml(ticketId, path, caption || escapeHtml(baseName(path)));
  return `<a class="file-preview checking" data-file="${escapeHtml(path)}" href="${escapeHtml(fileHref(ticketId, path))}" title="${escapeHtml(path)}">${media}` + `${caption ? `<span class="caption">${caption}</span>` : ''}</a>`;
}

// What the server found for each file a thread links, by "<thread> <path>": its details, null when
// there's no such file, or undefined when it couldn't say (offline, a restart) (#281).
/** @type {Map<string, Promise<{ fixed?: boolean, abs: string } | null | undefined>>} */ const linkInfo = new Map();
/** @param {number} ticketId @param {string} path */ function fileLinkInfo(ticketId, path) {
  const key = `${ticketId} ${path}`;
  let info = linkInfo.get(key);
  if (!info) {
    info = fetch(`${fileUrl(ticketId, path)}&info&fix`)
      .then((res) => (res.ok ? res.json() : res.status === 404 ? null : undefined))
      .catch(() => undefined);
    linkInfo.set(key, info);
    // A file that isn't there may be written soon, so ask again after a while.
    info.then((found) => found || setTimeout(() => linkInfo.delete(key), 30_000));
  }
  return info;
}

/**
 * Settle a message's file cards and previews, which can't be clicked until the server has found
 * their file (#281): one with the wrong folders points at the one file of its name the server found
 * instead, and one with no file becomes plain text marked "file not found".
 * @param {Element} root @param {number} ticketId
 */
function checkFileLinks(root, ticketId) {
  for (const el of /** @type {NodeListOf<HTMLElement>} */ (root.querySelectorAll('[data-file]'))) {
    holdPicSize(el.querySelector('img'));
    const path = /** @type {string} */ (el.dataset.file);
    const card = el.classList.contains('file-card');
    const title = card ? /** @type {Element} */ (el.querySelector('.name')).innerHTML : (el.querySelector('.caption')?.innerHTML ?? '');
    fileLinkInfo(ticketId, path).then((info) => {
      const t = document.createElement('template');
      if (info?.fixed) t.innerHTML = (card ? fileCardHtml(ticketId, info.abs, title) : filePreviewHtml(ticketId, info.abs, title)) ?? '';
      else if (info === null) t.innerHTML = `<span class="file-missing" title="${escapeHtml(`Not found: ${path}`)}">${title || escapeHtml(baseName(path))} <span class="mark">(file not found)</span></span>`;
      const fresh = t.content.firstElementChild ?? el;
      fresh.classList.remove('checking');
      if (fresh !== el) holdPicSize(fresh.querySelector('img'));
      if (fresh !== el) el.replaceWith(fresh);
    });
  }
}

/** @param {string} s */ function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => /** @type {Record<string, string>} */ ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/**
 * Link "#12" in some HTML to thread 12 of the project on screen, titled with its name when known,
 * "Delve #12" to Delve's, and "PR #186" to the minion owning that PR (see linkPrRefs). @param {string} html
 */
function threadRefsHtml(html) {
  if (view?.kind !== 'project') return html;
  return linkThreadRefs(
    html,
    view.projectId,
    (n) => {
      for (const t of openView().tickets.values()) if (t.number === n) return threadLabel(t);
      return null;
    },
    view.projects,
    prRefRoute,
  );
}

/** Plain text as nodes, with its URLs, DOIs and "#12"s linked (see threadRefsHtml and linkUrls). @param {unknown} text */
export function threadRefs(text) {
  const span = document.createElement('span');
  span.innerHTML = threadRefsHtml(linkifyHtml(linkUrls(escapeHtml(String(text ?? '')), location, (url) => prUrlRoute(unescapeHtml(url)))));
  return [...span.childNodes];
}

/**
 * Markdown in chat messages: the document renderer below (tables, headings, lists, quotes…), with
 * single line breaks kept as typed. With `ticketId`, links to paths in that thread's folders become
 * file cards and `![…](path)` an inline preview; both open the file full screen beside the chat. @param {string} src @param {number | null} [ticketId]
 */
export function markdown(src, ticketId = null) {
  return markdownDoc(src, { ticketId, breaks: true });
}

/**
 * Fuller Markdown for documents threads write (see renderMarkdown): `imageUrl` maps an image's path to
 * a URL (or null to show the alt text instead), and `linkHref` a link to another file to the route
 * that opens it (or null to leave it inert). A link to "#a-heading" scrolls to that heading.
 * @param {string} src @param {((path: string) => string | null) | { imageUrl?: (path: string) => string | null, linkHref?: (path: string) => string | null, ticketId?: number | null, breaks?: boolean }} [opts]
 */
export function markdownDoc(src, opts = {}) {
  const { imageUrl = () => null, linkHref = () => null, ticketId = null, breaks = false } = typeof opts === 'function' ? { imageUrl: opts } : opts;
  const link = (/** @type {string} */ href, /** @type {string} */ text) => {
    // In a thread's messages, files in its folders become cards (see fileCardHtml).
    const card = ticketId != null && fileCardHtml(ticketId, href, text);
    if (card) return card;
    // Links into this app (a thread, an artifact…) switch view in place; others open a new tab.
    const route = inAppHash(href, location) ?? (isLocalPath(href) && fileKind(href) ? linkHref(href.split('#')[0]) : null);
    if (route) return `<a href="${escapeHtml(route)}">${text}</a>`;
    const pr = prLinkOpen(escapeHtml(href), prUrlRoute(href));
    if (pr) return `${pr}${text}</a>`;
    if (/^https?:\/\//i.test(href)) return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener">${text}</a>`;
    if (/^#[^/]/.test(href)) return `<a href="${escapeHtml(href)}" class="anchor">${text}</a>`;
    return `<span class="link" title="${escapeHtml(href)}">${text}</span>`;
  };
  const image = (/** @type {string} */ href, /** @type {string} */ alt) => {
    const preview = ticketId != null && filePreviewHtml(ticketId, href, alt);
    if (preview) return preview;
    const url = imageUrl(href);
    return url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener"><img src="${escapeHtml(url)}" alt="${alt}" title="${alt}" loading="lazy"></a>` : `<span class="muted">[image: ${alt}]</span>`;
  };
  // Bare URLs and DOIs already came through `link` (ui/markdown.js), so only #N is left to link.
  const text = threadRefsHtml;
  // Citadel UI's element (ui/markdown.js), so Citadel and the apps draw markdown with one stylesheet;
  // .md carries Citadel's own extras (file cards, chat headings in style.css). Headings as written.
  const div = markdownElement(src, { link, image, text, breaks, headingBase: 1, drawMarks: ticketId != null });
  div.classList.add('md');
  if (ticketId != null) checkFileLinks(div, ticketId);
  // "#a-heading" would change the app's route, so scroll to the heading instead.
  div.addEventListener('click', (e) => {
    const a = /** @type {Element} */ (e.target).closest?.('a.anchor');
    if (!a) return;
    e.preventDefault();
    let id = /** @type {string} */ (a.getAttribute('href')).slice(1);
    try {
      id = decodeURIComponent(id);
    } catch {}
    div.querySelector(`[data-slug="${CSS.escape(id)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  return div;
}

// A pull request goes to the minion that owns it instead of GitHub: PR links and "PR #186"s are
// rendered that way once api/prs has loaded. Ones rendered before it are re-pointed when it
// arrives, and a GitHub link's href is also swapped as the pointer or focus reaches it.
/** @type {Map<string, PrRepo> | undefined} */ let prRepos;
/** @type {PrRepo[] | undefined} */ let prList; // the same, as a list: two schemes may share a repo
let prsAt = 0;
export function loadPrs() {
  if (Date.now() - prsAt < 5 * 60_000) return;
  prsAt = Date.now();
  api('api/prs')
    .then((r) => {
      prList = r;
      prRepos = new Map(r.map((/** @type {PrRepo} */ x) => /** @type {[string, PrRepo]} */ ([x.repo, x])));
      linkPrRefs();
      schedulePaintRefs();
    })
    .catch(() => {});
}
/** Asks for the pull requests again now, whenever it last did. */
export function refreshPrs() {
  prsAt = 0;
  loadPrs();
}
/** Where a GitHub PR link should go instead (see prOwnerRoute); null until api/prs has loaded. */
const prUrlRoute = (/** @type {string} */ href) => prOwnerRoute(prRepos, href);
/** Where "PR #n" said in scheme `projectId` goes (see prNumberRoute); one not known yet looks again, at most every 5 minutes. */
/** @param {number} projectId @param {number} n @returns {PrTarget | null} */ function prRefRoute(projectId, n) {
  const to = prNumberRoute(prList, projectId, n);
  if (!to) loadPrs();
  return to;
}
/** Point the PR links, "PR #186"s and "#N"s that are no minion at their owners or GitHub, now that api/prs is known. */
function linkPrRefs() {
  for (const a of /** @type {NodeListOf<HTMLAnchorElement>} */ (document.querySelectorAll('a[href^="https://github.com/"]'))) pointPrLink(a);
  for (const span of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('span.pr-ref'))) {
    const to = prRefRoute(Number(span.dataset.project), Number(span.dataset.pr));
    const minion = span.dataset.minion ?? null; // a bare "#N" stays open to becoming minion N's link (refstate.js)
    if (to?.hash) span.replaceWith(h('a', { class: 'thread-ref', href: to.hash, title: to.title, 'data-minion': minion }, ...span.childNodes));
    else if (to?.url) span.replaceWith(h('a', { href: to.url, target: '_blank', rel: 'noopener', title: to.title, 'data-minion': minion }, ...span.childNodes));
  }
}
/** @param {HTMLAnchorElement} a */ export function pointPrLink(a) {
  if (!a.href.startsWith('https://github.com/') || a.dataset.github != null) return;
  loadPrs();
  const to = prOwnerRoute(prRepos, /** @type {string} */ (a.getAttribute('href')));
  if (!to) return;
  a.dataset.prUrl = /** @type {string} */ (a.getAttribute('href'));
  a.setAttribute('href', to.hash);
  a.removeAttribute('target');
  a.title = to.title;
}

for (const type of ['pointerover', 'focusin']) {
  document.addEventListener(type, (e) => {
    const a = /** @type {HTMLAnchorElement | null | undefined} */ (/** @type {Element} */ (e.target).closest?.('a[href^="https://github.com/"]'));
    if (a) pointPrLink(a);
  });
}
