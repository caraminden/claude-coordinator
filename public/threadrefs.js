// "#12" in any text the UI shows becomes a link to thread 12 of the current project.
// Pure string work, so it can be tested without a browser.

/** @typedef {{ hash?: string, url?: string, title: string }} PrTarget Where a PR mention goes (prNumberRoute). */
/** @typedef {{ projectId: number, scheme: string, repo: string, prs: Record<number, { number: number, title: string }>, pulls?: number[], issues?: number[] }} PrRepo One entry of GET api/prs. */

/** Between the numbers of a list: "#1, #2 and #3", "#1/#2", "#1 &amp; #2". */
const LIST_SEP = String.raw`(?:\s*(?:,|\/|&amp;)\s*|,?\s+(?:and|or)\s+)`;
/**
 * A pull request mention: "PR #12", "PRs #1, #2 and #3", "PRs (#1 and #2)", "PRs: #1, #2", "pull request #9",
 * or "PR 173" without the "#" (one number only, so "PR 12 and 3 more" doesn't take the 3). Each number is a PR, not a minion.
 */
const PR_LIST = String.raw`\b(?:(?:PRs?|[Pp]ull [Rr]equests?|[Pp]ulls?):?\s\(?#\d{1,6}(?:${LIST_SEP}#\d{1,6})*|(?:PR|[Pp]ull [Rr]equest)\s\d{1,6})(?![\w#/-])`;
/** "issue #4" / "issues #4, #5 and #6": GitHub issues, which nothing here owns, so they stay plain. */
const ISSUE_LIST = String.raw`\b[Ii]ssues?\s#\d{1,6}(?:${LIST_SEP}#\d{1,6})*`;
/** A standalone #N: not part of a word, URL, path, HTML entity (&#39;) or another #. */
const REF = String.raw`(?<![\w&/#.:?=+-])#(?<n>\d{1,6})(?![\w#/-])`;

/** Scheme names as the HTML has them, compared without case or spacing: "delve two" -> id. */
/** @param {string} name */
const nameKey = (name) => name.trim().replace(/\s+/g, ' ').toLowerCase();
/** A regex matching `name` in any case, with any run of spaces where it has one. */
/** @param {string} name */
const namePattern = (name) =>
  [...name]
    .map((c) => {
      if (/\s/.test(c)) return String.raw`\s+`;
      const [lo, up] = [c.toLowerCase(), c.toUpperCase()];
      return lo !== up && lo.length === 1 && up.length === 1 ? `[${lo}${up}]` : c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    })
    .join('');

/** Where thread `number` of project `projectId` lives (see threadHref in app.js). */
/** @param {number | string | undefined} projectId @param {number | undefined} number */
export const threadNumberHref = (projectId, number) => `#/p/${projectId}/t/${number}`;

/** "minion #5" or "minions #5 and #6". */
const MINION_LIST = String.raw`(?:[Mm]inions\s+#\d{1,6}(?:${LIST_SEP}#\d{1,6})*|[Mm]inion\s+#\d{1,6})(?![\w#/-])`;
/** What may follow a scheme's name to name its minions: MINION_LIST or a bare "#5". */
const SCHEME_MINIONS = String.raw`(?:${MINION_LIST}|#\d{1,6}(?![\w#/-]))`;
/** A possessive "'s", straight (escaped or not) or curly. */
const POSSESSIVE = String.raw`(?:&#39;|'|\u2019)s`;

/**
 * Link #N references in a string of HTML. Only text between tags is touched, and nothing inside
 * an existing <a>, <code> or <pre>, so links, code and attributes are left alone. `titleOf(n)` may
 * give a hover title for a thread it knows; numbers it doesn't know still link (opening one that
 * doesn't exist shows "There is no thread #N"), except a bare "#N" of this scheme once `prRoute`
 * is given: that is its repo's PR or issue N if it has one, else plain text (a span, as below). With `schemes` (the
 * projects list, { id, name }), a scheme's name scopes the numbers it names to that scheme: "Delve #68",
 * "Delve's minion #68", "Delve minions #5 and #6", "minion #5 in Delve".
 *
 * With `prRoute(projectId, n)` (see prNumberRoute), "PR #186" and "Delve's PR #186" link to the minion
 * owning that PR, or to GitHub, saying no minion owns it, when none does. One it can't place becomes a `span.pr-ref` carrying the scheme and number, for
 * linkPrRefs to link once a fresher PR list has it; without `prRoute` PR mentions stay plain text.
 * @param {string} html
 * @param {number | null} projectId
 * @param {(n: number) => string | null} [titleOf]
 * @param {{ id: number, name: string }[]} [schemes]
 * @param {((projectId: number, n: number) => PrTarget | null) | null} [prRoute]
 */
export function linkThreadRefs(html, projectId, titleOf = () => null, schemes = [], prRoute = null) {
  if (projectId == null || !(html.includes('#') || (prRoute && /\b(?:PR|[Pp]ull [Rr]equest)\s\d/.test(html)))) return html;
  const ids = new Map(schemes.filter((p) => p.name?.trim()).map((p) => [nameKey(escapeAttr(p.name)), p.id]));
  // Longest first, so "Delve Two #3" isn't read as "Delve" + "Two #3".
  const names = [...ids.keys()]
    .sort((x, y) => y.length - x.length)
    .map(namePattern)
    .join('|');
  const scheme = names ? String.raw`(?<![\p{L}\p{N}_])(?<name>${names})(?:${POSSESSIVE})?\s+(?:(?<spr>${PR_LIST})|(?<sm>${SCHEME_MINIONS}))|` + String.raw`(?<tm>${MINION_LIST})\s+in\s+(?<tname>${names})(?![\p{L}\p{N}_])|` : '';
  const refs = new RegExp(`(?<issue>${ISSUE_LIST})|(?<pr>${PR_LIST})|${scheme}${REF}`, 'gu');
  /** @param {number} p */
  const threadLink = (p) => (/** @type {number} */ number, /** @type {string} */ text) => {
    const title = p === projectId ? titleOf(number) : null;
    return `<a class="thread-ref" href="${threadNumberHref(p, number)}"${title ? ` title="${escapeAttr(title)}"` : ''}>${text}</a>`;
  };
  /** @param {number} p */
  const prLink = (p) => (/** @type {number} */ number, /** @type {string} */ text) => prRefHtml(p, number, text, /** @type {NonNullable<typeof prRoute>} */ (prRoute)(p, number));
  return html.replace(/(<(a|code|pre)\b[\s\S]*?<\/\2>|<[^>]*>)|([^<]+)/gi, (all, tag, _name, text) => {
    if (tag) return all;
    return text.replace(refs, (/** @type {string} */ ref, /** @type {unknown[]} */ ...args) => {
      const { issue, pr, name, spr, sm, tm, tname, n } = /** @type {Record<string, string | undefined>} */ (args.at(-1));
      if (issue) return ref;
      // shortcut: a name the regex matched is always in `ids`, so this is a number
      const p = /** @type {number} */ (name || tname ? ids.get(nameKey(/** @type {string} */ (name ?? tname))) : projectId);
      if (pr || spr) return prRoute ? linkList(/** @type {string} */ (pr ?? spr), ref.slice(0, ref.length - /** @type {string} */ (pr ?? spr).length), prLink(p)) : ref;
      if (sm) return linkList(sm, ref.slice(0, ref.length - sm.length), threadLink(p));
      if (tm) return linkList(tm, '', threadLink(p)) + ref.slice(tm.length);
      if (!prRoute || p !== projectId || titleOf(Number(n))) return threadLink(p)(Number(n), ref);
      return prRefHtml(p, Number(n), ref, prRoute(p, Number(n)), true);
    });
  });
}

/** Each number of a list linked by `link(number, text)`: the first with its words ("Delve PR #186"), the rest alone ("#187"). */
/** @param {string} list @param {string} lead @param {(n: number, text: string) => string} link */
const linkList = (list, lead, link) => list.replace(/^\D*\d{1,6}|#\d{1,6}/g, (m, at) => link(Number(/** @type {RegExpExecArray} */ (/\d+$/.exec(m))[0]), at ? m : lead + m));

/**
 * A PR mention as a link to `to` (from prNumberRoute), or a plain-looking span linkPrRefs can link later. A `bare` "#N" also
 * carries data-bare-ref, so paintRefs (refstate.js) makes it the minion's link if minion N turns up; a "PR #N" never does.
 */
/** @param {number} projectId @param {number} number @param {string} text @param {PrTarget | null} to @param {boolean} [bare] */
const prRefHtml = (projectId, number, text, to, bare = false) => {
  const minion = bare ? ` data-bare-ref="${projectId}/${number}"` : '';
  if (to?.hash) return `<a class="thread-ref" href="${escapeAttr(to.hash)}" title="${escapeAttr(to.title)}"${minion}>${text}</a>`;
  if (to?.url) return `<a href="${escapeAttr(to.url)}" target="_blank" rel="noopener" title="${escapeAttr(to.title)}"${minion}>${text}</a>`;
  return `<span class="pr-ref" data-project="${projectId}" data-pr="${number}"${minion}>${text}</span>`;
};

/** @param {unknown} s */
const escapeAttr = (s) => String(s).replace(/[&<>"']/g, (c) => /** @type {Record<string, string>} */ ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * A chat address that asks to open scrolled to one thing in it (#236): the chat's own address plus
 * `?e=<event id>`, or `?e=latest` for the minion's latest reply. Gives { hash, target }, or null.
 */
/** @param {string | null | undefined} hash */
export function jumpParts(hash) {
  const m = /^(#\/(?:home\/)?p\/\d+(?:\/t\/\d+)?|#\/t\/\d+)\?e=(\d+|latest)$/.exec(hash ?? '');
  return m ? { hash: m[1], target: m[2] } : null;
}

/**
 * A "show me where" address (#1122): any page's address plus `?show=<part>`, a name from src/show-parts.ts that sits on
 * an element as data-part. Gives { hash, name } (the page's plain address and the part), or null.
 */
/** @param {string | null | undefined} hash */
export function showParts(hash) {
  const m = /^(#\/[^?]*)\?show=([a-z0-9-]{1,40})$/.exec(hash ?? '');
  return m ? { hash: m[1] === '#/' ? '#/' : m[1].replace(/\/$/, ''), name: m[2] } : null;
}

/**
 * Card text with its Citadel app paths as links (#2488): a bare "/c/#/apps/<name>?to=…" or "#/apps/<name>…"
 * becomes "[<name>](#/apps/<name>…)", and a markdown link to the "/c/#/" form gets the "#/" route,
 * which a card can follow (inAppHash). Code spans, fenced blocks and a link's own label stay as typed; a sentence's closing mark (and a quote or bold
 * mark) stays outside the link, and a "(" or ")" in the path is escaped so the markdown link holds.
 */
/** @param {string} text */
export function appPathLinks(text) {
  return text
    .split(/(^ {0,3}(?:```|~~~)[^]*?^ {0,3}(?:```|~~~)[^\n]*$|`[^`\n]*`)/m)
    .map((part, i) =>
      i % 2
        ? part
        : part.replace(/\]\(\/c\/#\/apps\//g, '](#/apps/').replace(/(?<![([\w/#\]])(?:\/c\/)?#\/apps\/[A-Za-z0-9._-]+(?:\?(?:[^\s()[\]<>`]|\([^\s()[\]<>`]*\))*)?/g, (m) => {
            // A path inside a link's label ("[/c/#/apps/x](…)") is that link's words, not a second link.
            const end = /[.,;:!?"'*_]+$/.exec(m)?.[0] ?? '';
            const route = m.slice(0, m.length - end.length).replace(/^\/c\//, '');
            return `[${route.slice('#/apps/'.length).split('?')[0]}](${route.replace(/\(/g, '%28').replace(/\)/g, '%29')})${end}`;
          }),
    )
    .join('');
}

/**
 * The in-app route ("#/p/2/t/11") a link points at, if it stays in this app: a bare "#/…" route,
 * or an absolute URL on this page (same origin and path) whose hash is a route. Null otherwise,
 * so links elsewhere keep opening in a new tab.
 */
/** @param {string} href @param {{ href: string, origin: string, pathname: string, search: string }} here */
export function inAppHash(href, here) {
  if (/^#\//.test(href)) return href;
  let url;
  try {
    url = new URL(href, here.href);
  } catch {
    return null;
  }
  if (url.origin !== here.origin || url.pathname !== here.pathname || url.search !== here.search) return null;
  return /^#\/./.test(url.hash) || url.hash === '#/' ? url.hash : null;
}

/** A GitHub pull request's own page ("https://github.com/o/r/pull/12"), as { repo: "o/r", number }. */
/** @param {string | null | undefined} href */
export function prUrlParts(href) {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\/?$/i.exec(href ?? '');
  return m ? { repo: `${m[1]}/${m[2]}`.toLowerCase(), number: Number(m[3]) } : null;
}

/** A bare http(s) URL in escaped HTML text: it ends at a space, a tag, a quote or a code-span marker. */
const BARE_URL = /(?<![\w/])https?:\/\/(?:(?!&quot;|&#39;|&lt;|&gt;)[^\s<>"'\u0000])+/gi;

/** A URL without the punctuation that ends the sentence around it; a ")" or "]" stays when it closes one in the URL. */
/** @param {string} url */
function trimUrl(url) {
  /** @type {Record<string, number>} */
  const opens = { ')': url.split('(').length, ']': url.split('[').length };
  /** @type {Record<string, number>} */
  const closes = { ')': url.split(')').length, ']': url.split(']').length };
  let end = url.length;
  for (;;) {
    const c = url[end - 1];
    if (/[.,:;!?]/.test(c)) end--;
    else if (closes[c] > opens[c]) {
      closes[c]--;
      end--;
    } else return url.slice(0, end);
  }
}

/**
 * Make bare http(s) URLs in some HTML links, leaving tags, links and code alone (as linkThreadRefs
 * does). A URL into this app (see inAppHash, against `here`) switches view in place; a PR's goes to
 * the minion owning it when `prRoute(url)` (see prOwnerRoute) knows one; others open a new tab.
 */
/** @param {string} html @param {Parameters<typeof inAppHash>[1] | null} [here] @param {((url: string) => PrTarget | null) | null} [prRoute] */
export function linkUrls(html, here = null, prRoute = null) {
  if (!/https?:\/\//i.test(html)) return html;
  return html.replace(/(<(a|code|pre)\b[\s\S]*?<\/\2>|<[^>]*>)|([^<]+)/gi, (all, tag, _name, text) =>
    tag
      ? all
      : text.replace(BARE_URL, (/** @type {string} */ match) => {
          const url = trimUrl(match);
          if (/^https?:\/\/$/i.test(url)) return match;
          const route = here && inAppHash(url.replace(/&amp;/g, '&'), here);
          const open = route ? `<a href="${escapeAttr(route)}">` : (prLinkOpen(url, prRoute?.(url)) ?? `<a href="${url}" target="_blank" rel="noopener">`);
          return `${open}${url}</a>${match.slice(url.length)}`;
        }),
  );
}

/**
 * The opening tag of a link to GitHub PR `url` (escaped HTML) that goes to its owner `to` (from
 * prOwnerRoute) instead, keeping the GitHub address for copying; null when there's no owner.
 */
/** @param {string} url @param {PrTarget | null | undefined} to */
export function prLinkOpen(url, to) {
  return to ? `<a href="${escapeAttr(to.hash)}" title="${escapeAttr(to.title)}" data-pr-url="${url}">` : null;
}

/** Where PR `number` of `repo` (one entry of GET api/prs) should go: its owner, even the minion on screen (#272). */
/** @param {PrRepo | undefined} repo @param {number} number */
function ownerRoute(repo, number) {
  const owner = repo?.prs[number];
  if (!owner) return null;
  return { hash: threadNumberHref(repo.projectId, owner.number), title: `${repo.scheme} #${owner.number} ${owner.title} (owns PR #${number})` };
}

/**
 * Where a link to a PR should go instead: the minion that owns it, from `repos` (GET api/prs as a
 * Map by repo). Null for other links and PRs no minion owns.
 */
/** @param {Map<string, PrRepo> | undefined} repos @param {string} href */
export function prOwnerRoute(repos, href) {
  const pr = prUrlParts(href);
  return pr ? ownerRoute(repos?.get(pr.repo), pr.number) : null;
}

/**
 * Where "PR #`number`" (or a "#`number`" that is no minion) said in scheme `projectId` goes: the minion
 * owning that PR of its repo, even the one on screen (#272); else the PR, saying no minion owns it, or the
 * issue on GitHub as { url, title }. Null when the repo has no such number (yet), the scheme no GitHub
 * repo, or `repos` (any list of api/prs entries) hasn't loaded.
 */
/** @param {Map<string, PrRepo> | PrRepo[] | undefined} repos @param {number} projectId @param {number} number */
export function prNumberRoute(repos, projectId, number) {
  for (const repo of repos?.values() ?? []) {
    if (repo.projectId !== projectId) continue;
    if (repo.prs[number]) return ownerRoute(repo, number);
    if (repo.pulls?.includes(number)) return { url: `https://github.com/${repo.repo}/pull/${number}`, title: `No minion owns this PR: opens ${repo.repo} PR #${number} on GitHub` };
    return repo.issues?.includes(number) ? { url: `https://github.com/${repo.repo}/issues/${number}`, title: `${repo.repo} issue #${number} on GitHub` } : null;
  }
  return null;
}
