// Citadel UI: markdown. Served to apps as /apps/_citadel/ui/markdown.js (types: markdown.d.ts beside
// it) and imported by Citadel's own chat-markdown.js, so both draw markdown the same way. Docs:
// kit/skills/contraption-ui/SKILL.md.
//
// Every file in public/ui/ is standalone, because apps load it from outside Citadel's pages:
// - no imports from outside ui/;
// - styles come from a constructed sheet adopted on first use (Citadel's CSP is default-src 'self');
// - nothing it writes carries style="" or <style>;
// - classes are cui-*, and every rule sits in :where(), so an app's own selectors win;
// - its exports and their behaviour are an API apps depend on: test/ui-contract.test.ts holds them.
//   Add, never rename; a real break ships as a new file beside this one.
//
// Markdown to HTML, for chat messages and documents: GitHub-flavoured where the docs we show use it
// (audited against Delve's in #155). renderMarkdown is pure string work, so it tests without a
// browser; markdownDoc in Citadel's chat-markdown.js hangs Citadel's links, file cards and #N refs on its hooks.
// Raw HTML is escaped, all but <br>.

/** @param {string} s */
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => /** @type {Record<string, string>} */ ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
import { marksOverlay, parseMarks } from './marks.js';

/** @import { MarkdownOptions } from './markdown.js' */
/** @typedef {(match: string, ...groups: string[]) => string} Replacer A string.replace callback: the match, then its groups. */
/** @typedef {{ lines: string[], content: number }} ListItem A list item: its lines and the column its text starts at. */

/** @param {string} s */
const unescapeHtml = (s) => s.replace(/&(amp|lt|gt|quot|#39);/g, /** @type {Replacer} */ ((_, e) => /** @type {Record<string, string>} */ ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]));

/**
 * Info string → [tone, header label] for a fence that names where its commands run (#898); other tags draw plain.
 * @type {Record<string, [string, string[]]>}
 */
const SHELL_KINDS = {
  admin: ['PowerShell · Admin · Windows · Run as administrator', ['powershell-admin', 'pwsh-admin', 'ps1-admin', 'admin-powershell']],
  powershell: ['PowerShell · Windows', ['powershell', 'pwsh', 'ps1']],
  wsl: ['WSL · bash (Linux on your desktop)', ['wsl']],
  fish: ['perigee · fish', ['fish']],
  bash: ['bash', ['bash', 'sh', 'zsh', 'shell', 'console']],
  cmd: ['cmd · Windows', ['cmd', 'bat']],
};
const SHELLS = Object.fromEntries(Object.entries(SHELL_KINDS).flatMap(([tone, [label, tags]]) => tags.map((t) => [t, [tone, tone === 'bash' && t !== 'bash' ? t : label]])));
/** A fence's opening line; a backtick one with a backtick later on its line is inline code, not a fence (CommonMark). */
const FENCE = /^ {0,3}(`{3,}(?!.*`)|~{3,})\s*([^`\s]*)/;
const HEADING = /^(#{1,6})\s+(.*)$/;
/** A heading's words without its closing #s ("# Title ##"), walked back: a pattern costs the length of a run of spaces squared. @param {string} t */
const headingText = (t) => {
  t = t.trimEnd();
  let end = t.length;
  while (t[end - 1] === '#') end--;
  return end < t.length && (!end || /\s/.test(t[end - 1])) ? t.slice(0, end).trimEnd() : t;
};
const HR = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}>/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:[ \t]+(.*)|$)/;
/** `[label](target "title")`, on escaped text. */
const LINK = /\[((?:[^[\]]|\[[^[\]]*\])*)\]\(\s*(?:&lt;)?((?:[^\s()]|\([^\s()]*\))*?)(?:&gt;)?(?:\s+&quot;(.*?)&quot;)?\s*\)/g;
const DELIM = /^\s*(?:\|\s*)?(?::?-+:?\s*\|\s*)*:?-+:?\s*(?:\|\s*)?$/;
/** How deep lists and quotes nest before the rest shows as plain text: "> > >" a thousand deep overflowed the stack (#3110). */
const MAX_DEPTH = 40;
/** One run of text longer than this is formatted in pieces: the inline patterns cost its length squared (#3110). */
const INLINE_MAX = 4000;

/**
 * `t` in pieces of at most about INLINE_MAX, cut after a sentence or else a space (never inside a word, so an address stays whole).
 * shortcut: a link's words, or a mark over 4,000 characters long, that cross a cut show as typed; track them too if someone meets one.
 * @param {string} t
 */
function inlinePieces(t) {
  /** @type {string[]} */
  const out = [];
  let at = 0;
  while (t.length - at > INLINE_MAX) {
    // Between code spans and bold where it can: a lone mark would pair with the wrong one in the next piece.
    let [ticks, stars, sentence, space] = [0, 0, 0, 0];
    for (let i = 0; i < INLINE_MAX; i++) {
      const c = t[at + i];
      if (c === '`') ticks++;
      else if (c === '*' && t[at + i + 1] === '*') {
        stars++;
        i++;
      } else if ((c === ' ' || c === '\n') && ticks % 2 === 0 && stars % 2 === 0) {
        space = i + 1;
        if (c === '\n' || /[.?!]/.test(t[at + i - 1] ?? '')) sentence = space;
      }
    }
    let cut = sentence > INLINE_MAX / 2 ? sentence : space || t.lastIndexOf(' ', at + INLINE_MAX - 1) + 1 - at;
    if (cut <= 0) {
      const space = t.indexOf(' ', at + INLINE_MAX);
      if (space < 0) break;
      cut = space + 1 - at;
    }
    out.push(t.slice(at, at + cut));
    at += cut;
  }
  out.push(t.slice(at));
  return out;
}

/** @param {string} l */
const indentOf = (l) => /** @type {RegExpExecArray} */ (/^ */.exec(l))[0].length;
/**
 * @param {string[]} lines
 * @param {number} i
 */
const isTableStart = (lines, i) => /^\s*\|/.test(lines[i]) || (lines[i].includes('|') && lines[i + 1]?.includes('|') && DELIM.test(lines[i + 1]));
/**
 * Whether lines[i] cuts into a paragraph above it. In a document only a bullet or a list counting
 * from 1 does, so a wrapped "450. About…" stays text; in chat (`breaks`) every line is as typed.
 * @param {string[]} lines
 * @param {number} i
 * @param {boolean} breaks
 */
const startsBlock = (lines, i, breaks) => {
  const l = lines[i];
  const item = ITEM.exec(l);
  return HEADING.test(l) || FENCE.test(l) || QUOTE.test(l) || HR.test(l) || isTableStart(lines, i) || (!!item && item[3] != null && (breaks || !/\d/.test(item[2]) || /^0*1\D/.test(item[2])));
};

/** A table cell's code spans show an escaped pipe as the pipe (GFM); outside one, inline() drops the backslash. */
/** @param {string} cell */
const unpipe = (cell) => cell.replace(/(?<!\\)(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g, (code) => code.replaceAll('\\|', '|'));

/** A code span (not across a blank line) or an HTML comment, for stripComments. */
const CODE_OR_COMMENT = /(?<!\\)(`+)(?!`)(?:(?!\n[ \t>]*\n)[\s\S])*?[^`]\1(?!`)|<!--[\s\S]*?-->/g;

/**
 * `src` without its HTML comments, except where they are code: inside a fenced block (tracked by
 * character and length, as blocks() does) or a code span. A comment reaches across a fence only when it
 * opens a line (GitHub's HTML block); one opened mid-paragraph never does.
 * @param {string} src
 */
function stripComments(src) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  let run = [];
  /** @type {RegExp | null} */
  let close = null;
  let comment = false; // in a comment that opened a line: it runs to its -->, past fences, as an HTML block does
  const flush = () => {
    const text = run.join('\n');
    // With no whole comment there is nothing to drop, and the pattern would read to the end from every opener.
    if (run.length) out.push(text.includes('<!--') && text.includes('-->') ? text.replace(CODE_OR_COMMENT, (m) => (m.startsWith('<') ? '' : m)) : text);
    run = [];
  };
  const lines = src.split('\n');
  const lastClose = lines.findLastIndex((l) => l.includes('-->'));
  for (let [i, line] of lines.entries()) {
    if (close) {
      out.push(line);
      if (close.test(line)) close = null;
      continue;
    }
    if (comment) {
      const end = line.indexOf('-->');
      if (end < 0) continue;
      comment = false;
      line = line.slice(end + 3);
    } else if (/^ {0,3}<!--/.test(line) && !line.slice(line.indexOf('<!--') + 4).includes('-->') && i < lastClose) {
      flush();
      comment = true;
      continue;
    }
    const m = FENCE.exec(line.replace(/^[\s>]*/, ''));
    if (!m) {
      run.push(line);
      continue;
    }
    flush();
    out.push(line);
    close = new RegExp(`^[\\s>]*${m[1][0]}{${m[1].length},}\\s*$`);
  }
  flush();
  return out.join('\n');
}

/**
 * GitHub's id for a heading: lower case, punctuation dropped, spaces to hyphens.
 * @type {typeof import('./markdown.js').slug}
 */
export function slug(html) {
  return unescapeHtml(html.replace(/<[^>]*>/g, ''))
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
}

/** The default link: http(s) and mailto open a new tab, never `_top` (that would take Citadel's whole window); anything else is inert. */
/**
 * @param {string} href
 * @param {string} html
 */
const defaultLink = (href, html) => (/^(https?:\/\/|mailto:)/i.test(href) ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${html}</a>` : `<span class="cui-link" title="${escapeHtml(href)}">${html}</span>`);

/**
 * A bare http(s) URL, DOI ("10.1234/x", "doi:10.1234/x") or web address with no scheme
 * ("console.firebase.google.com/x", #440) in escaped text. Each ends at a space, a tag, a quote or a
 * held-out marker; a DOI needs no "doi:" but can't sit inside a path or a number. A web address
 * counts only when its whole host ends in one of WEB_TLDS ("x.com.au" stays text rather than
 * linking x.com), in lower case, and doesn't sit in an email address, a path or a word, so file names ("land.sh", "README.md", "Node.js"), "ASP.NET" and package names
 * ("com.example.app") stay text.
 */
const WEB_TLDS = 'com|org|net|io|dev|app|ai|gov|edu|uk';
/** How a package name starts ("com.example.app"); no web address does, unlike "app." or "dev.". */
const PACKAGE_ROOT = /^(?:com|org|net|edu)$/i;
const URL_TAIL = `(?:(?!&quot;|&#39;|&lt;|&gt;)[^\\s<>"'\\u0000\\u0001])`;
const BARE = new RegExp(`(?<![A-Za-z0-9/])(https?:\\/\\/${URL_TAIL}+)` + `|(?<![A-Za-z0-9/.:-])(doi:\\s?)?(10\\.\\d{4,9}\\/${URL_TAIL}+)` + `|(?<![A-Za-z0-9/.:@\\\\-])(?<![A-Za-z0-9]_)((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+(${WEB_TLDS})(?![A-Za-z0-9-]|[._][A-Za-z0-9])(?::\\d{2,5})?(?:[/?#]${URL_TAIL}*)?)`, 'gi');

/**
 * A bare link's end without the marks that end the sentence around it, and in markdown (`md`) the
 * emphasis around it too ("x/**." keeps "x/", as GitHub does); a ")" or "]" stays when it closes one
 * inside it, and "&amp;" stays whole.
 * @param {string} s
 * @param {boolean} md
 */
function trimBare(s, md) {
  let end = s.length;
  // How many more of each closer than opener are left in s.slice(0, end): counted once, then kept as the end moves.
  const extra = { ')': s.split(')').length - s.split('(').length, ']': s.split(']').length - s.split('[').length };
  for (;;) {
    const c = s[end - 1];
    if (s.endsWith('&amp;', end)) return s.slice(0, end);
    if (/[.,:;!?]/.test(c) || (md && /[*_~]/.test(c))) end--;
    else if ((c === ')' || c === ']') && extra[c] > 0) {
      extra[c]--;
      end--;
    } else return s.slice(0, end);
  }
}

/**
 * Escaped text with its bare URLs, DOIs and web addresses as `link(href, html)`; in markdown, `held` holds each link's HTML out (see inline()).
 * @param {string} s
 * @param {(href: string, html: string) => string} link
 * @param {((html: string) => string) | null} [held]
 */
function linkBare(s, link, held = null) {
  return s.replace(
    BARE,
    /** @type {(m: string, url: string | undefined, doiPrefix: string | undefined, doi: string | undefined, web: string | undefined, tld: string) => string} */ (
      (m, url, doiPrefix, doi, web, tld) => {
        // "ASP.NET", "Foo.IO": a web address's ending is written in lower case.
        // "org.apache.commons.io" is a package name, read backwards from its domain.
        if (web && (tld !== tld.toLowerCase() || PACKAGE_ROOT.test(web.split('.')[0]))) return m;
        const kept = trimBare(m, !!held);
        // What's left must still point somewhere: not "https://" or "10.1234/" alone.
        if (url ? /^https?:\/\/$/i.test(kept) : doi && !/\/[^/]/.test(kept)) return m;
        const href = url
          ? unescapeHtml(kept)
          : web
            ? `https://${unescapeHtml(kept)}`
            : `https://doi.org/${unescapeHtml(kept.slice(doiPrefix?.length ?? 0))
                .split('/')
                .map(encodeURIComponent)
                .join('/')}`;
        return (held ?? String)(link(href, kept)) + m.slice(kept.length);
      }
    ),
  );
}

/**
 * Plain text (a record's field, a note) as HTML: everything escaped, its bare http(s) URLs, DOIs and
 * web addresses linked, opening a new tab. DOIs go to https://doi.org/, a web address to https://.
 * @type {typeof import('./markdown.js').linkify}
 */
export function linkify(text) {
  return linkBare(escapeHtml(String(text ?? '')), defaultLink);
}

/**
 * HTML you made (already escaped) with the bare URLs and DOIs in its text linked as linkify's. Tags,
 * links (<a>…</a>) and code (<code>, <pre>) are left as they are.
 * @type {typeof import('./markdown.js').linkifyHtml}
 */
export function linkifyHtml(html) {
  return String(html ?? '').replace(/(<(a|code|pre)\b[\s\S]*?<\/\2>|<[^>]*>)|([^<]+)/gi, /** @type {(all: string, tag: string | undefined, _name: string | undefined, text: string) => string} */ ((all, tag, _name, text) => (tag ? all : linkBare(text, defaultLink))));
}

/**
 * While a reply is still arriving, its end may hold half of something: a table row or a header whose
 * separator hasn't come, a "**" or "`" not yet closed, a "[link](" without its ")", a list marker
 * without its words. Hold those back or close them, so the text never flashes pipes or asterisks that
 * a moment later become a table or bold. Nothing changes inside an open code fence.
 * Table rule from Theory of Crafting's app/web/markdown.ts; the rest is Mandate's mend (src/markdown.ts).
 * @param {string} src
 */
function mendStreaming(src) {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  // Whether the text ends inside a fence, tracked by its character and length as blocks() closes it.
  /** @type {RegExp | null} */
  let close = null;
  for (const l of lines) {
    /** @type {RegExpExecArray | null} */
    const m = close ? null : FENCE.exec(l);
    if (close?.test(l)) close = null;
    else if (m) close = new RegExp(`^ {0,3}${m[1][0]}{${m[1].length},}\\s*$`);
  }
  if (close) return lines.join('\n');
  let line = /** @type {string} */ (lines.pop());
  // A partial link shows just its label until its address closes.
  line = line.replace(/!\[[^\]]*(\]\([^)\s]*)?$/, ''); // a half image waits whole: its alt text alone would flash
  line = line.replace(/\[([^\]]*)\]\([^)\s]*$/, '$1').replace(/\[([^\]]*)$/, '$1');
  // A trailing run of delimiters with nothing after it yet ("- **", "see `").
  line = line.replace(/(^|\s)[*_`]+$/, '$1');
  if ((line.split('`').length - 1) % 2) line += '`';
  // Half of a closing "**" ("**9:59 pm:*") completes it rather than showing a stray "*".
  if (
    /[^*\s]\*$/.test(line) &&
    line
      .slice(0, -1)
      .replace(/`[^`]*`/g, '')
      .split('**').length %
      2 ===
      0
  )
    line += '*';
  else {
    const bare = line.replace(/`[^`]*`/g, '');
    // The closer goes before any trailing space ("**9:59 " mid-word), since a closer can't follow one.
    if ((bare.split('**').length - 1) % 2 && /\*\*\S/.test(bare.slice(bare.lastIndexOf('**')))) line = line.replace(/\s*$/, '**$&');
  }
  // A table row still arriving, and a list marker still waiting for its words.
  if (!line.trimStart().startsWith('|') && !/^\s*([-*+]|\d{1,9}[.)])\s*$/.test(line)) lines.push(line);
  // A table's header row whose separator hasn't come yet.
  const last = lines.findLastIndex((l) => l.trim() !== '');
  if (last >= 0 && lines[last].trimStart().startsWith('|') && !lines[last - 1]?.includes('|')) lines.length = last;
  return lines.join('\n');
}

/**
 * An image whose title holds marks (#960): the hook's picture with the marks drawn over its first <img>, and a
 * "Marks" toggle (and with `draw`, a "Draw on it" button) under it. Any other title, or a hook that draws no
 * <img>, is the hook's own HTML.
 * @param {NonNullable<MarkdownOptions['image']>} image
 * @param {string} href
 * @param {string} alt
 * @param {string | null} title
 * @param {boolean} draw
 */
function markedImage(image, href, alt, title, draw) {
  const parsed = parseMarks(title);
  const html = image(href, alt, parsed ? null : title);
  if (!parsed || !/<img\b/i.test(html)) return html;
  const pic = html.replace(/<img\b[^>]*>/i, (img) => `<span class="cui-marked-pic">${img}${marksOverlay(parsed)}</span>`);
  return `<span class="cui-marked" data-marks="${escapeHtml(/** @type {string} */ (title))}">${pic}<span class="cui-marks-bar">` + `<label class="cui-marks-toggle"><input type="checkbox" checked> Marks</label>` + `${draw ? '<button type="button" class="cui-marks-draw">✎ Draw on it</button>' : ''}</span></span>`;
}

/**
 * `src` as HTML. Options:
 * - `breaks`: keep single line breaks as typed, as chat does;
 * - `streaming`: the text is still arriving (see mendStreaming);
 * - `headingBase`: the level a `#` is drawn as (default 3, so a reply's headings sit under the
 *   page's own; a document passes 1);
 * - `drawMarks`: a marked image (see ui/marks.js) also gets a "Draw on it" button, `.cui-marks-draw`, for a page
 *   that can open drawing tools on it (Citadel's chat); the page handles its click;
 * and hooks, each given the target unescaped and the text as HTML:
 * - `link(href, html)`: a link's HTML, for `[text](href)`, `<https://…>` and bare URLs and DOIs (a DOI's href is
 *   its https://doi.org/ address). Default: http(s) and mailto open a new tab, anything else is inert;
 * - `image(href, alt, title)`: an image's HTML (default: its alt text). A title of marks (ui/marks.js: "marks 1280x900: box …")
 *   is drawn over the image's <img>, with a toggle under it, and the hook gets no title;
 * - `text(html)`: runs over the inline HTML outside code and links, e.g. to link #N.
 * @type {typeof import('./markdown.js').renderMarkdown}
 */
export function renderMarkdown(src, { link = defaultLink, image, text = /** @type {(html: string) => string} */ ((s) => s), breaks = false, streaming = false, headingBase = 3, drawMarks = false } = {}) {
  image ??= (_href, alt) => `<span class="cui-alt">[image: ${alt}]</span>`;
  if (streaming) src = mendStreaming(src);
  const base = Math.min(Math.max(Math.trunc(headingBase) || 1, 1), 6) - 1;
  /** @type {Map<string, number>} */
  const slugs = new Map();

  let depth = 0; // of blocks() inside blocks()

  /** @param {string} s */
  const emphasis = (s) =>
    s
      .replace(/\*\*\*(?=\S)(.+?)(?<=\S)\*\*\*/g, '<strong><em>$1</em></strong>')
      .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^\w])__(?=\S)(.+?)(?<=\S)__(?!\w)/g, '$1<strong>$2</strong>')
      .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '<del>$1</del>')
      .replace(/(^|[^*\w])\*([^*\s](?:[^*]*?[^*\s])?)\*(?![\w*])/g, '$1<em>$2</em>')
      // Only between spaces or brackets, so snake_case_names and <date>_<branch> stay as they are.
      .replace(/(^|[\s([{]|&quot;|&#39;)_(?=[^_\s])(.+?)(?<=[^_\s])_(?=$|[\s.,;:!?)\]}]|&quot;|&#39;)/g, '$1<em>$2</em>');

  /** @param {string} t @returns {string} */
  const inline = (t) => {
    if (t.length > INLINE_MAX) {
      const pieces = inlinePieces(t);
      if (pieces.length > 1) return pieces.map(inlineRun).join('');
    }
    return inlineRun(t);
  };

  /** @param {string} t */
  const inlineRun = (t) => {
    // Code, escapes, links and URLs are held out as \0n\0 so emphasis can't reach into them; n is
    // written in private-use digits, not ASCII ones, so a `text` hook that rewrites numbers leaves it be.
    /** @type {string[]} */
    const held = [];
    /** @param {string} html */
    const hold = (html) => `\u0000${String(held.push(html) - 1).replace(/\d/g, (d) => String.fromCharCode(0xe000 + Number(d)))}\u0000`;
    const MARK = /\u0000([\uE000-\uE009]+)\u0000/g;
    /** @param {string} n */
    const at = (n) => held[Number([...n].map((c) => c.charCodeAt(0) - 0xe000).join(''))] ?? '';
    // An image's alt is an attribute, so what was held in it comes back as text.
    /** @param {string} html */
    const plain = (html) => html.replace(MARK, /** @type {Replacer} */ ((_, n) => at(n).replace(/<[^>]*>/g, '')));
    let s = escapeHtml(t)
      // An escaped backtick can't open a code span (the escape pass below keeps it); inside one a backslash is as typed.
      .replace(/(?<!\\)(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, /** @type {Replacer} */ ((_, _ticks, c) => hold(`<code>${/^ .*[^ ].* $/.test(c) ? c.slice(1, -1) : c}</code>`)))
      // shortcut: only the escapes Markdown needs, not all punctuation, so Windows paths like
      // "C:\Users\x\..." and "\\server" read as typed; widen it if someone needs "\." or "\\".
      .replace(/\\(&lt;|&gt;|[*_`|[\]~#])/g, /** @type {Replacer} */ ((_, c) => hold(c)))
      .replace(/&lt;br\s*\/?&gt;/gi, () => hold('<br>'))
      // Images first, so a linked image ("[![alt](a.png)](https://x)") keeps its picture.
      .replace(new RegExp(`!${LINK.source}`, 'g'), /** @type {Replacer} */ ((_, alt, href, title) => hold(markedImage(/** @type {NonNullable<MarkdownOptions['image']>} */ (image), unescapeHtml(href), plain(alt), title == null ? null : unescapeHtml(title), drawMarks))))
      .replace(LINK, /** @type {Replacer} */ ((_, label, href) => hold(link(unescapeHtml(href), emphasis(label)))))
      // "<https://x>", then bare URLs and DOIs, go through `link` too. Their trailing marks stay
      // outside: "**https://x/**." is bold, then a full stop.
      .replace(/&lt;(https?:\/\/(?:(?!&lt;|&gt;)[^\s<>\u0000])+)&gt;/gi, /** @type {Replacer} */ ((_, url) => hold(link(unescapeHtml(url), url))));
    s = text(emphasis(linkBare(s, link, hold)));
    // A held piece can hold others, so at most one pass per piece; what a hook broke is dropped.
    for (let pass = 0; pass <= held.length && s.includes('\u0000'); pass++) s = s.replace(MARK, /** @type {Replacer} */ ((_, n) => at(n)));
    return s.replace(/\u0000[\uE000-\uE009]*/g, '');
  };

  /**
   * A paragraph's lines: a line ending in "\" or two spaces breaks. With `breaks` every line does,
   * and each is its own run of emphasis, so a stray "*" can't italicise the next line.
   * @param {string[]} para
   */
  const paragraph = (para) =>
    breaks
      ? para.map((l) => inline(l.trim())).join('<br>')
      : inline(
          para
            .map((l, n) => {
              if (n === para.length - 1) return l.trim();
              if (/\\$/.test(l.trimEnd())) return `${l.trim().slice(0, -1)}\n`;
              return `${l.trim()}${/ {2,}$/.test(l) ? '\n' : ' '}`;
            })
            .join(''),
        ).replace(/\n/g, '<br>');

  /** @param {string[]} rows */
  const table = (rows) => {
    /** @param {string} r */
    const cells = (r) =>
      r
        .trim()
        .replace(/^\||(?<!\\)\|$/g, '')
        .split(/(?<!\\)\|/)
        .map((c) => unpipe(c.trim()));
    const hasHead = rows.length > 1 && DELIM.test(rows[1]) && rows[1].includes('-');
    const align = hasHead ? cells(rows[1]).map((c) => (/^:-+:$/.test(c) ? ' class="cui-al-c"' : /-:$/.test(c) ? ' class="cui-al-r"' : '')) : [];
    /**
     * @param {string} r
     * @param {string} tag
     */
    const row = (r, tag) => {
      let cs = cells(r);
      if (hasHead) cs = align.map((_, n) => cs[n] ?? '');
      return `<tr>${cs.map((c, n) => `<${tag}${align[n] ?? ''}>${inline(c)}</${tag}>`).join('')}</tr>`;
    };
    const head = hasHead ? `<thead>${row(rows[0], 'th')}</thead>` : '';
    const body = (hasHead ? rows.slice(2) : rows).map((r) => row(r, 'td')).join('');
    return `<div class="cui-table"><table>${head}<tbody>${body}</tbody></table></div>`;
  };

  /**
   * The list starting at lines[i]: its HTML and the line after it.
   * @param {string[]} lines
   * @param {number} i
   * @returns {{ html: string, next: number }}
   */
  const list = (lines, i) => {
    const first = /** @type {RegExpExecArray} */ (ITEM.exec(lines[i]));
    const indent = first[1].length;
    const ordered = /\d/.test(first[2]);
    /** @param {string} l */
    const sibling = (l) => {
      const m = ITEM.exec(l);
      return !!m && m[1].length <= indent && /\d/.test(m[2]) === ordered;
    };
    /** @type {ListItem[]} */
    const items = [];
    let loose = false;
    /** @type {ListItem | null} */
    let item = null; // set by the first line, a sibling, before any other branch reads it
    for (; i < lines.length; i++) {
      const l = lines[i];
      if (sibling(l)) {
        const m = /** @type {RegExpExecArray} */ (ITEM.exec(l));
        item = { lines: [m[3] ?? ''], content: m[1].length + m[2].length + 1 };
        items.push(item);
      } else if (!l.trim()) {
        let k = i + 1;
        while (k < lines.length && !lines[k].trim()) k++;
        if (k === lines.length) break;
        if (sibling(lines[k])) loose = true;
        else if (indentOf(lines[k]) > indent) {
          // A second paragraph in the item makes the list loose; a nested list after a gap doesn't.
          if (!ITEM.test(lines[k].slice(Math.min(/** @type {ListItem} */ (item).content, indentOf(lines[k]))))) loose = true;
          /** @type {ListItem} */ (item).lines.push(...lines.slice(i, k).map(() => ''));
        } else break;
        i = k - 1;
      } else if (indentOf(l) > indent) {
        /** @type {ListItem} */ (item).lines.push(l.slice(Math.min(/** @type {ListItem} */ (item).content, indentOf(l))));
      } else if (lines[i - 1].trim() && !startsBlock(lines, i, breaks) && !ITEM.test(l)) {
        /** @type {ListItem} */ (item).lines.push(l.trim()); // a lazy wrap carries on the item's last line
      } else break;
    }
    const tag = ordered ? 'ol' : 'ul';
    const start = ordered && parseInt(first[2], 10) !== 1 ? ` start="${parseInt(first[2], 10)}"` : '';
    const lis = items.map((it) => {
      const task = /^\[([ xX])\]\s+/.exec(it.lines[0]);
      if (task) it.lines[0] = it.lines[0].slice(task[0].length);
      const box = task ? `<input type="checkbox" disabled${task[1] === ' ' ? '' : ' checked'}> ` : '';
      return `<li${task ? ' class="cui-task"' : ''}>${box}${blocks(it.lines, !loose)}</li>`;
    });
    return { html: `<${tag}${start}>${lis.join('')}</${tag}>`, next: i };
  };

  /**
   * HTML for `lines`; `tight` drops the <p> around paragraphs, as in a list without gaps.
   * @param {string[]} lines
   * @param {boolean} [tight]
   * @returns {string}
   */
  const blocks = (lines, tight = false) => {
    depth++;
    /** @type {string[]} */
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      /** @type {RegExpExecArray | null} */
      let m;
      if (!line.trim()) {
        i++;
      } else if ((m = FENCE.exec(line))) {
        /** @type {string[]} */
        const code = [];
        const close = new RegExp(`^ {0,3}${m[1][0] === '`' ? '`' : '~'}{${m[1].length},}\\s*$`);
        for (i++; i < lines.length && !close.test(lines[i]); i++) code.push(lines[i]);
        i++;
        // shortcut: mermaid and other languages show as plain code; render them if people start writing diagrams.
        const shell = SHELLS[m[2].toLowerCase()];
        out.push(`<pre${shell ? ` class="cui-shell" data-tone="${shell[0]}" data-label="${escapeHtml(shell[1])}"` : ''}><code${m[2] ? ` class="language-${escapeHtml(m[2])}"` : ''}>${escapeHtml(code.join('\n'))}</code></pre>`);
      } else if ((m = HEADING.exec(line))) {
        const html = inline(headingText(m[2]));
        let id = slug(html);
        const n = slugs.get(id) ?? 0;
        slugs.set(id, n + 1);
        if (n) id += `-${n}`;
        const level = Math.min(m[1].length + base, 6);
        out.push(`<h${level} data-slug="${escapeHtml(id)}">${html}</h${level}>`);
        i++;
      } else if (HR.test(line)) {
        out.push('<hr>');
        i++;
      } else if (isTableStart(lines, i)) {
        const rows = [lines[i]];
        for (i++; i < lines.length && lines[i].includes('|') && (/^\s*\|/.test(lines[i]) || rows.length === 1 || !startsBlock(lines, i, breaks)); i++) rows.push(lines[i]);
        out.push(table(rows));
      } else if (depth <= MAX_DEPTH && QUOTE.test(line)) {
        /** @type {string[]} */
        const quoted = [];
        for (; i < lines.length && (QUOTE.test(lines[i]) || (lines[i].trim() && quoted.at(-1)?.trim() && !startsBlock(lines, i, breaks))); i++) {
          quoted.push(lines[i].replace(/^ {0,3}> ?/, ''));
        }
        out.push(`<blockquote>${blocks(quoted)}</blockquote>`);
      } else if (depth <= MAX_DEPTH && ITEM.test(line)) {
        const l = list(lines, i);
        out.push(l.html);
        i = l.next;
      } else {
        /** @type {string[]} */
        const para = [];
        for (; i < lines.length && lines[i].trim() && (!para.length || !startsBlock(lines, i, breaks)); i++) para.push(lines[i]);
        out.push(tight ? paragraph(para) : `<p>${paragraph(para)}</p>`);
      }
    }
    depth--;
    return out.join('');
  };

  // \0 marks held-out pieces inside inline(), so the text itself can't carry it (nor \1, which once did too).
  let lines = stripComments(src.replace(/[\u0000\u0001]/g, '\uFFFD').replace(/\r\n?/g, '\n')).split('\n');
  let front = '';
  // YAML front matter stays apart from the doc, as GitHub keeps it.
  const fm = !breaks && lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  // At least one "key:" line, so a rule then a list (or two rules) stays the doc's own.
  if (fm > 0 && lines.slice(1, fm).every((l) => !l.trim() || /^[\w-]+:|^\s|^-/.test(l)) && lines.slice(1, fm).some((l) => /^[\w-]+:/.test(l))) {
    front = `<pre class="cui-front-matter"><code>${escapeHtml(lines.slice(1, fm).join('\n'))}</code></pre>`;
    lines = lines.slice(fm + 1);
  }
  return front + blocks(lines);
}

/**
 * A reply squeezed into a line or two, for a preview or a button (Mandate's ReplyLine): no links
 * (their labels stay), a list item is a "• " line, every other block is its text on a line of its
 * own, joined with <br>. Bold, italics and code stay. HTML, escaped like renderMarkdown's.
 * @type {typeof import('./markdown.js').markdownLine}
 */
export function markdownLine(src, { streaming = false } = {}) {
  if (streaming) src = mendStreaming(src);
  /** @type {MarkdownOptions} */
  const plain = { link: (_href, html) => html, image: (_href, alt) => alt, breaks: true };
  /** @type {string[]} */
  const out = [];
  for (const raw of stripComments(src.replace(/\r\n?/g, '\n')).split('\n')) {
    if (!raw.trim() || FENCE.test(raw) || HR.test(raw) || (raw.includes('|') && DELIM.test(raw) && raw.includes('-'))) continue;
    let l = raw.replace(/^(?: {0,3}>)+ ?/, '').trim();
    const item = ITEM.exec(l);
    const bullet = item ? '• ' : '';
    if (item) l = (item[3] ?? '').replace(/^\[[ xX]\]\s+/, '');
    else {
      l = l.replace(/^#{1,6}\s+/, '');
      l = headingText(l) || l;
    }
    if (/^\|.*\|$/.test(l))
      l = l
        .slice(1, -1)
        .split(/(?<!\\)\|/)
        .map((c) => unpipe(c.trim()))
        .join(' · ');
    // One paragraph of one line: its HTML is the line's, inside a single <p>.
    const html = renderMarkdown(l, plain).replace(/^<p>([\s\S]*)<\/p>$/, '$1');
    if (html || bullet) out.push(bullet + html);
  }
  return out.join('<br>');
}

// ---- In the page: an element that draws markdown, with the styles it needs. ----

/** Citadel's markdown look, on theme.css's variables. Moved from Citadel's style.css (.md) in #283. The first three
    rules are fully :where(), so Citadel's own .msg margins and link colour still win in Citadel. */
const CSS = `
:where(.cui-md > :first-child) { margin-top: 0; }
:where(.cui-md > :last-child) { margin-bottom: 0; }
:where(.cui-md a) { color: inherit; }
:where(.cui-md) { overflow-wrap: anywhere; }
:where(.cui-md :is(code, pre)) { font-family: var(--citadel-mono); font-size: 0.88em; }
:where(.cui-md pre) { background: var(--citadel-code-bg); padding: 0.6rem; border-radius: var(--citadel-radius-sm); overflow-x: auto; white-space: pre-wrap; margin: 0.4rem 0; }
:where(.cui-md :not(pre) > code) { background: var(--citadel-code-bg); padding: 0.05rem 0.3rem; border-radius: 4px; }
:where(.cui-md blockquote) { margin: 0.6rem 0; padding: 0.1rem 0.9rem; border-left: 3px solid var(--citadel-border); color: var(--citadel-muted); }
:where(.cui-md hr) { border: 0; border-top: 1px solid var(--citadel-border); margin: 1.2rem 0; }
:where(.cui-md .cui-table) { overflow-x: auto; margin: 0.75rem 0; }
:where(.cui-md table) { border-collapse: collapse; font-size: 0.9em; }
:where(.cui-md :is(th, td)) { border: 1px solid var(--citadel-border); padding: 0.3rem 0.55rem; text-align: left; vertical-align: top; overflow-wrap: normal; }
/* Words stay whole in a cell, but one long code token or URL may break, or it would widen the table and squeeze the other columns to a word per line (#462). */
:where(.cui-md :is(th, td) :is(code, a)) { overflow-wrap: anywhere; }
:where(.cui-md th) { background: var(--citadel-code-bg); }
:where(.cui-md :is(th, td).cui-al-r) { text-align: right; }
:where(.cui-md :is(th, td).cui-al-c) { text-align: center; }
:where(.cui-md li.cui-task) { list-style: none; }
:where(.cui-md li.cui-task > input) { margin: 0 0.35rem 0 -1.2rem; vertical-align: middle; }
:where(.cui-md li > p) { margin: 0.35rem 0; }
:where(.cui-md .cui-front-matter) { color: var(--citadel-muted); font-size: 0.85em; }
:where(.cui-md .cui-link) { text-decoration: underline dotted; }
:where(.cui-md .cui-alt) { color: var(--citadel-muted); }
:where(.cui-md .cui-marked) { display: inline-block; max-width: 100%; vertical-align: top; }
:where(.cui-md .cui-marked img) { max-height: 40rem; }
:where(.cui-md .cui-marked-pic) { position: relative; display: inline-block; max-width: 100%; line-height: 0; vertical-align: top; }
:where(.cui-md .cui-marked-pic > img) { max-width: 100%; }
:where(.cui-md .cui-marks) { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
:where(.cui-md .cui-marked:has(.cui-marks-toggle > input:not(:checked)) .cui-marks) { display: none; }
:where(.cui-md .cui-marks-bar) { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-top: 0.35rem; line-height: 1.2; }
:where(.cui-md :is(.cui-marks-toggle, .cui-marks-draw)) {
  display: inline-flex; align-items: center; gap: 0.35rem; padding: 0.35rem 0.7rem; border-radius: 999px; cursor: pointer;
  font: 600 var(--citadel-size-small) var(--citadel-font); line-height: 1.2; color: var(--citadel-text);
  background: var(--citadel-surface); border: 1px solid var(--citadel-border);
}
:where(.cui-md .cui-marks-toggle > input) { margin: 0; accent-color: #e5383b; }
:where(.cui-md :is(.cui-marks-toggle, .cui-marks-draw):hover) { border-color: var(--citadel-accent); }
:where(.cui-md pre.cui-shell) { position: relative; isolation: isolate; padding-top: 0; border-left: 4px solid var(--cui-shell); }
:where(.cui-md pre.cui-shell)::before {
  content: attr(data-label); display: block; margin: 0 -0.6rem 0.5rem -0.6rem; padding: 0.45rem 4.4rem 0.45rem 0.6rem;
  font: 600 var(--citadel-size-small) var(--citadel-font); line-height: 1.3; color: var(--cui-shell);
  background: color-mix(in srgb, var(--cui-shell) 14%, var(--citadel-code-bg)); border-radius: 0 var(--citadel-radius-sm) 0 0;
}
:where(.cui-md pre.cui-shell[data-tone="admin"]) { --cui-shell: var(--citadel-warn-tint); }
:where(.cui-md pre.cui-shell[data-tone="admin"])::before { background: var(--citadel-warn-tint); color: #1d1c1a; }
:where(.cui-md pre.cui-shell[data-tone="powershell"]) { --cui-shell: var(--citadel-cat-2); }
:where(.cui-md pre.cui-shell[data-tone="wsl"]) { --cui-shell: var(--citadel-cat-5); }
:where(.cui-md pre.cui-shell[data-tone="fish"]) { --cui-shell: var(--citadel-cat-6); }
:where(.cui-md pre.cui-shell[data-tone="bash"]) { --cui-shell: var(--citadel-cat-4); }
:where(.cui-md pre.cui-shell[data-tone="cmd"]) { --cui-shell: var(--citadel-cat-3); }
:where(.cui-md .cui-copy) {
  float: right; margin: -0.25rem -0.25rem 0.2rem 0.6rem; padding: 0.15rem 0.5rem; line-height: 1.3;
  border: 1px solid var(--citadel-control-border); border-radius: var(--citadel-radius-sm); background: transparent; color: var(--citadel-text);
  font: 500 var(--citadel-size-small) var(--citadel-font); cursor: pointer; user-select: none;
}
/* A larger tap area comes from ::after: a host's phone min-height on buttons mustn't stretch Copy out of the header bar (Citadel's style.css resets it). */
:where(.cui-md pre.cui-shell > .cui-copy) { min-height: 0; position: absolute; top: calc(0.25rem - 1px); right: 0.6rem; padding: 0.2rem 0.6rem; float: none; margin: 0; z-index: 1; }
:where(.cui-md .cui-copy)::before { content: 'Copy'; }
:where(.cui-md pre.cui-shell > .cui-copy)::after { content: ''; position: absolute; inset: -0.35rem -0.2rem; }
:where(.cui-md .cui-copy[data-copied="yes"])::before { content: 'Copied'; }
:where(.cui-md .cui-copy[data-copied="no"])::before { content: "Couldn't copy"; }
/* A command block (a shell tag, #898) keeps Copy in view: it is what the block is for, and a screenshot or a first look shouldn't have to hover to find it. */
@media (hover: hover) { :where(.cui-md pre:not(.cui-shell, :hover, :focus-within) > .cui-copy:not([data-copied])) { opacity: 0; } }
:where(.cui-copy-text) { position: fixed; top: 0; left: -9999px; opacity: 0; font-size: 16px; }
`;
let sheet = false;
function adoptStyles() {
  if (sheet) return;
  sheet = true;
  // Safari before 16.4 can't construct sheets: there the markdown draws unstyled rather than not at all.
  try {
    const s = new CSSStyleSheet();
    s.replaceSync(CSS);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, s];
  } catch {}
}

/**
 * Put `text` on the clipboard; whether it worked. navigator.clipboard needs a secure context (not
 * Citadel's plain-http tailnet address), so without it a hidden textarea is copied the old way. The
 * textarea goes beside `near` (default the body), so it can be selected inside a modal dialog too.
 * @type {typeof import('./markdown.js').copyText}
 */
export async function copyText(text, near = document.body) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {}
  const ta = document.createElement('textarea');
  ta.className = 'cui-copy-text';
  ta.value = text;
  ta.readOnly = true;
  const back = /** @type {HTMLElement | null} */ (document.activeElement);
  near.append(ta);
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {}
  ta.remove();
  back?.focus?.({ preventScroll: true });
  return ok;
}

/** A fenced block's Copy button: its label is CSS, so the block's text and a selection over it stay the code's. */
const copyButton = () => label(Object.assign(document.createElement('button'), { type: 'button', className: 'cui-copy' }), 'Copy code');
/**
 * @param {HTMLElement} b
 * @param {string} text
 */
const label = (b, text) => (b.setAttribute('aria-label', text), b);
/** @type {WeakMap<HTMLElement, ReturnType<typeof setTimeout>>} */
const copied = new WeakMap();
/**
 * What Copy puts on the clipboard: a shell block (#898's tags) loses its trailing newlines, like a hand Ctrl+C: a pasted trailing newline leaves PowerShell's cursor on a blank line, so Enter wouldn't run it. Other blocks copy as written.
 * @type {typeof import('./markdown.js').copyPayload}
 */
export const copyPayload = (text, shell) => (shell ? text.replace(/\n+$/, '') : text);
/** @param {Event} e */
async function onCopy(e) {
  const b = /** @type {HTMLElement} */ (/** @type {Element} */ (e.target).closest?.('.cui-copy'));
  const code = b?.parentElement?.querySelector(':scope > code');
  if (!code) return;
  const box = /** @type {HTMLElement} */ (b.parentElement);
  const ok = await copyText(copyPayload(/** @type {string} */ (code.textContent), box.classList.contains('cui-shell')), box);
  b.dataset.copied = ok ? 'yes' : 'no';
  label(b, ok ? 'Copied' : "Couldn't copy");
  clearTimeout(copied.get(b));
  copied.set(
    b,
    setTimeout(() => {
      delete b.dataset.copied;
      label(b, 'Copy code');
    }, 2000),
  );
}
const hooked = new WeakSet();

/**
 * A div.cui-md drawing `src` (options as renderMarkdown's), with its styles adopted.
 * @type {typeof import('./markdown.js').markdownElement}
 */
export function markdownElement(src, opts) {
  const el = document.createElement('div');
  updateMarkdown(el, src, opts);
  return el;
}

/**
 * Draw `src` into `el` (made a .cui-md), as a reply streams in. Only what changed is replaced: the
 * blocks that render the same are kept, so a selection or a text search in them survives.
 * @type {typeof import('./markdown.js').updateMarkdown}
 */
export function updateMarkdown(el, src, opts) {
  adoptStyles();
  el.classList.add('cui-md');
  const t = document.createElement('template');
  t.innerHTML = renderMarkdown(src, opts);
  // Before comparing, so an unchanged block with its button still matches the one drawn.
  for (const pre of t.content.querySelectorAll('pre:not(.cui-front-matter)')) pre.prepend(copyButton());
  if (!hooked.has(el)) {
    hooked.add(el);
    el.addEventListener('click', onCopy);
  }
  const next = [...t.content.childNodes];
  const old = [...el.childNodes];
  let same = 0;
  while (same < next.length && same < old.length && old[same].isEqualNode(next[same])) same++;
  for (const n of old.slice(same)) n.remove();
  el.append(...next.slice(same));
}
