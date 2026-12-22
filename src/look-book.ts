// The look book (#2843): every round of art a scheme was shown, read live from its picks pages: the page's own HTML
// gives the pieces and their pictures, its saved picks (artifact_data) what was loved, sent back and said. No row is
// kept, so it can't go stale. "Make this a rule" adds a note to the scheme's style guide, style-guide.md in the shared
// folder, with a copy of the picture beside it. Keyed on the scheme everywhere.
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { resolveFile } from './artifacts.ts';
import type { Store } from './db.ts';
import { HttpError } from './http.ts';
import { pickSets, type PickSet } from './ideas.ts';
import { pacificDay } from './pacific.ts';

export const GUIDE = 'style-guide.md';
/** Where a rule's example pictures go, beside the guide, so they outlive the minion that made them. */
export const GUIDE_PICTURES = 'style-guide';
export const MAX_GUIDE = 200_000;
const MAX_PAGE = 4 * 1024 * 1024;

export type Tone = 'loved' | 'back' | 'other' | null;

export interface PageArt {
  /** The page's heading: what its round is called. */
  title: string;
  items: { id: string; title: string; subject: string | null; heading: string | null; blurb: string; img: string; pixel: boolean }[];
  /** Each art pick set's collection, with the words on its buttons. */
  sets: Map<string, Map<string, string>>;
}

export interface Piece {
  collection: string;
  id: string;
  title: string;
  subject: string;
  blurb: string;
  /** The picture's (or clip's) absolute path. */
  img: string;
  /** Pixel art, drawn with hard edges. */
  pixel: boolean;
  tone: Tone;
  /** The picked button's words. */
  label: string | null;
  note: string | null;
  by: string | null;
  at: number | null;
}

export interface Round {
  /** The page's absolute path. */
  page: string;
  title: string;
  at: number;
  pieces: Piece[];
}

const BACK = /^(maybe|close|rework|another|redo|again|skip|no|cut|change|reject|drop)/i;
const LOVE = /^(pick|love|keep|ship|approve)/i;

/** What a picked value says of a piece: loved, sent back, or a choice that is neither (animated, panels). */
export const toneOf = (v: string): Tone => (BACK.test(v) ? 'back' : LOVE.test(v) || /^(yes|go)/i.test(v) ? 'loved' : 'other');

/**
 * A set that judges art offers both a way to keep a piece and a way to send it back, or ways to make it and a Rework
 * (Delve's first vignettes: animated, panels, still, rework). Go or Build it beside a Rework judges a plan or a screen.
 * `art:` on the set settles it.
 */
const artSet = ({ art, options }: PickSet) => {
  const any = (re: RegExp) => options.some((o) => re.test(o.v));
  return art ?? ((any(LOVE) && any(BACK)) || (any(/^rework/i) && !any(/^(go|build|yes)/i)));
};

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘' };
const decode = (s: string) =>
  s.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(\w{1,10}));/gi, (all, d, x, name) => {
    const code = d ? Number(d) : x ? Number.parseInt(x, 16) : 0;
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : (ENTITIES[name] ?? all);
  });
const textOf = (html: string) =>
  decode(html.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
const attr = (tag: string, name: string) => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag);
  return m ? decode(m[1] ?? m[2]).trim() : null;
};

/** Where the element whose opening tag ends at `from` closes, or -1 when its tags don't balance. */
function closeOf(body: string, tag: string, from: number): number {
  const each = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
  each.lastIndex = from;
  let deep = 1;
  for (let m = each.exec(body); m; m = each.exec(body)) if ((deep += m[1] ? -1 : 1) === 0) return m.index;
  return -1;
}

/** The pieces on a picks page, or null when it isn't one of art: an art pick set, and a picture of its own in most items. */
export function pageArt(html: string): PageArt | null {
  const all = pickSets(html);
  const art = all.filter(artSet);
  if (!art.length) return null;
  const body = html.replace(/<!--[\s\S]*?-->|<(script|style|template)\b[\s\S]*?<\/\1\s*>/gi, '');
  const items: PageArt['items'] = [];
  let heading: string | null = null;
  let subject: string | null = null; // a section's data-subject
  let marked = 0;
  let end = 0; // where the last piece closes: a heading before that is the piece's own
  const cuts = [...body.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>|<section\b[^>]*>|<\/(?:section|main)>|<[a-z][^>]*\sdata-pick\s*=[^>]*>/gi)];
  for (const [i, m] of cuts.entries()) {
    if (m.index < end && !attr(m[0], 'data-pick')) continue;
    if (m[1] !== undefined) heading = textOf(m[1]);
    else if (/^<section/i.test(m[0])) [heading, subject] = [null, attr(m[0], 'data-subject')];
    const id = attr(m[0], 'data-pick');
    if (!id) continue;
    marked++;
    const from = m.index + m[0].length;
    const close = closeOf(body, /^<([a-z][\w-]*)/i.exec(m[0])![1], from);
    end = close < 0 ? (cuts[i + 1]?.index ?? body.length) : Math.min(close, cuts.slice(i + 1).find((c) => attr(c[0], 'data-pick'))?.index ?? close);
    const inner = body.slice(from, end);
    const imgs = [...inner.matchAll(/<(?:img|video|source)\b[^>]*>/gi)].map((x) => ({ src: attr(x[0], 'src') ?? '', alt: attr(x[0], 'alt') ?? '', pixel: /\bpixel\b/.test(attr(x[0], 'class') ?? '') })).filter((x) => x.src && !/^(?:[a-z][a-z\d+.-]*:|\/|#)/i.test(x.src));
    // A before-and-after piece is its after.
    const img = imgs.find((x) => !/\b(?:before|now)\b/i.test(`${x.src} ${x.alt}`.replace(/[_-]/g, ' '))) ?? imgs[0];
    if (!img) continue;
    const h = /<h[2-6]\b[^>]*>([\s\S]*?)<\/h[2-6]>/i.exec(inner)?.[1];
    items.push({ id, title: attr(m[0], 'data-title') || (h && textOf(h)) || id, subject: attr(m[0], 'data-subject') ?? subject, heading, blurb: textOf(/<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(inner)?.[1] ?? '').slice(0, 600), img: img.src, pixel: img.pixel });
  }
  if (!items.length || (!all.some((s) => s.art) && items.length * 2 <= marked)) return null;
  const title = textOf(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(body)?.[1] ?? /<title>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '');
  return { title, items, sets: new Map(art.map((s) => [s.collection, new Map(s.options.map((o) => [o.v, o.label]))])) };
}

/** "Sorrowlands take 2", "Airship 7", "Bairros new" and "Exorcia (take A) new" without which take it is. */
export const root = (s: string) =>
  s
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/(?:\s+(?:take|version|v|option|new|old|redo|round)?\s*(?:\d+|[A-Z]\d?)?)$/, '')
    .trim() || s.trim();
const headingSubject = (s: string) => root(s.replace(/\s*[,:;(—–].*$/, ''));
const GENERIC = /^(?:the\s+)?(?:new\s+|all\s+)?(?:takes?|paintings?|pictures?|pieces?|setups?|options?|images?|art|designs?|sketches|results?|fixed|fixes|already.*|redone|variations?|variants?|round.*|what.*|before.*)$/i;
/** One key for "The Wilds", "Wilds" and "Airship", "Airships". */
const key = (s: string) =>
  s
    .toLowerCase()
    .replace(/^the\s+/, '')
    .replace(/s$/, '');

/** Each page's pieces under their subject: what the page says, else its section's heading, else what the titles share. */
export function subjects(pages: PageArt[]): string[][] {
  const known = new Map<string, string>();
  for (const p of pages)
    for (const it of p.items) {
      const s = it.subject ?? (it.heading && !GENERIC.test(headingSubject(it.heading)) ? headingSubject(it.heading) : null);
      if (s && !known.has(key(s))) known.set(key(s), s);
    }
  return pages.map((p) =>
    p.items.map((it) => {
      const own = it.subject ?? (it.heading && !GENERIC.test(headingSubject(it.heading)) ? headingSubject(it.heading) : null);
      if (own) return known.get(key(own)) ?? own;
      const t = root(it.title);
      const seen = known.get(key(t));
      if (seen) return seen;
      const colon = p.title.indexOf(':');
      const s = colon > 0 ? p.title.slice(0, colon).trim() : t;
      if (!known.has(key(s))) known.set(key(s), s);
      return known.get(key(s))!;
    }),
  );
}

/** Pages parsed once per change of the file. */
const parsed = new Map<string, { stamp: string; art: PageArt | null }>();
export async function readPageArt(file: string): Promise<PageArt | null> {
  const st = await stat(file).catch(() => null);
  if (!st?.isFile() || st.size > MAX_PAGE) {
    parsed.delete(file);
    return null;
  }
  const stamp = `${st.mtimeMs}:${st.size}`;
  const was = parsed.get(file);
  if (was?.stamp === stamp) return was.art;
  const html = await readFile(file, 'utf8').catch(() => null);
  if (html === null) return null;
  const art = pageArt(html);
  parsed.set(file, { stamp, art });
  return art;
}

/** A scheme's rounds of art, newest first: every page with an art pick saved, each with every piece it showed. */
export async function rounds(store: Store, projectId: number): Promise<Round[]> {
  const found: { page: string; art: PageArt }[] = [];
  for (const page of store.artifactPickPages(projectId)) {
    const art = /\.html?$/i.test(page) ? await readPageArt(page) : null;
    if (art) found.push({ page, art });
  }
  // Oldest first, so a subject keeps the name it first had.
  const out: { page: string; art: PageArt; at: number; saved: Map<string, { collection: string; v: string | null; note: string | null; by: string; at: number }> }[] = [];
  for (const { page, art } of found) {
    const saved: (typeof out)[number]['saved'] = new Map();
    let at = 0;
    const asked = new Set<string>(); // answered in a set that isn't art: a question with a picture, not a piece
    for (const row of store.artifactData(projectId, page)) {
      const [, collection, id] = /^db\/([^/]+)\/(.+)$/s.exec(row.key) ?? [];
      if (!collection) continue;
      if (!art.sets.has(collection)) {
        asked.add(id);
        continue;
      }
      const v: unknown = JSON.parse(row.value);
      if (!v || typeof v !== 'object') continue;
      const { v: pick, note, by } = v as Record<string, unknown>;
      const mark = { collection, v: typeof pick === 'string' && pick ? pick : null, note: typeof note === 'string' && note.trim() ? note.trim() : null, by: typeof by === 'string' && by ? by : row.by, at: row.at };
      if (!mark.v && !mark.note) continue; // a pick taken back
      saved.set(id, mark); // shortcut: two sets on one page that reuse an item id share its mark; key by the set's root if a page ever does
      at = Math.max(at, row.at);
    }
    const items = art.items.filter((it) => saved.has(it.id) || !asked.has(it.id));
    if (items.some((it) => saved.has(it.id))) out.push({ page, art: { ...art, items }, at, saved });
  }
  out.sort((a, b) => a.at - b.at);
  const names = subjects(out.map((o) => o.art));
  return out
    .map(({ page, art, at, saved }, i) => ({
      page,
      title: art.title,
      at,
      pieces: art.items.map((it, j): Piece => {
        const s = saved.get(it.id);
        let src = it.img.replace(/[?#].*$/, '');
        try {
          src = decodeURIComponent(src);
        } catch {}
        return {
          collection: s?.collection ?? '',
          id: it.id,
          title: it.title,
          subject: names[i][j],
          blurb: it.blurb,
          img: join(dirname(page), src),
          pixel: it.pixel,
          tone: s?.v ? toneOf(s.v) : null,
          label: s?.v ? (art.sets.get(s.collection)?.get(s.v) ?? s.v) : null,
          note: s?.note ?? null,
          by: s?.by ?? null,
          at: s?.at ?? null,
        };
      }),
    }))
    .reverse();
}

/** The name a piece's picture has beside the guide, which is also how the page knows its note is a rule already. */
export const pictureName = (page: string, piece: Pick<Piece, 'id' | 'title' | 'img'>) => {
  const slug =
    piece.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) || 'piece';
  return `${slug}-${createHash('sha256').update(`${page}\0${piece.id}`).digest('hex').slice(0, 8)}${extname(piece.img).toLowerCase()}`;
};

/** The guide's text, or null with none (a link out of the shared folder is none). */
export const readGuide = async (sharedDir: string) => {
  const at = await resolveFile(GUIDE, sharedDir, [sharedDir]);
  return at && readFile(at.file, 'utf8');
};
/** What a save names as the text it started from. */
export const guideVersion = (text: string | null) => (text === null ? '' : createHash('sha256').update(text).digest('hex').slice(0, 16));

const INTRO = `# Style guide

The art rules people set here, each with the picture it came from. Read it before making art. People and minions both
edit it; the look book adds a rule under its subject when someone presses "Make this a rule" on a note.
`;

/** The guide with one more rule, at the end of its subject's section (made at the end when there is none). */
export function withRule(guide: string | null, subject: string, rule: string): string {
  const lines = (guide?.trim() ? guide : INTRO).trimEnd().split('\n');
  const oneLine = subject.replace(/\s+/g, ' ').trim();
  const at = lines.findIndex((l) => /^##\s/.test(l) && key(l.slice(2).trim()) === key(oneLine));
  if (at < 0) return `${lines.join('\n')}\n\n## ${oneLine}\n\n${rule}\n`;
  let end = lines.findIndex((l, i) => i > at && /^#{1,2}\s/.test(l));
  if (end < 0) end = lines.length;
  while (end > at + 1 && !lines[end - 1].trim()) end--;
  lines.splice(end, 0, '', ...rule.split('\n'));
  return `${lines.join('\n')}\n`;
}

// One write of a scheme's guide at a time, so two people's rules never drop each other's.
const writing = new Map<string, Promise<unknown>>();
function alone<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const mine = (writing.get(dir) ?? Promise.resolve()).then(run, run);
  writing.set(dir, mine);
  return mine;
}
async function save(sharedDir: string, text: string) {
  if (Buffer.byteLength(text) > MAX_GUIDE) throw new HttpError(413, `The style guide holds at most ${MAX_GUIDE / 1000} KB`);
  await mkdir(sharedDir, { recursive: true });
  const tmp = join(sharedDir, `.${GUIDE}.${randomUUID()}`);
  await writeFile(tmp, text);
  await rename(tmp, join(sharedDir, GUIDE));
}

const VIDEO = /\.(mp4|webm|mov)$/;
/** Add a piece's note, as `text` words it, to the guide with a copy of its picture. Once per piece. */
export function addRule(sharedDir: string, round: Round, piece: Piece, text: string): Promise<string> {
  return alone(sharedDir, async () => {
    const guide = await readGuide(sharedDir);
    const name = pictureName(round.page, piece);
    if (guide?.includes(name)) throw new HttpError(409, 'This piece is already an example in the style guide');
    await mkdir(join(sharedDir, GUIDE_PICTURES), { recursive: true });
    if ((await realpath(join(sharedDir, GUIDE_PICTURES))) !== join(await realpath(sharedDir), GUIDE_PICTURES)) throw new HttpError(409, `${GUIDE_PICTURES}/ links somewhere else, so no picture can go in it`);
    await copyFile(piece.img, join(sharedDir, GUIDE_PICTURES, name)).catch((e) => {
      throw e?.code === 'ENOENT' ? new HttpError(404, 'The picture is no longer there') : e;
    });
    const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
    const alt = flat(piece.title).replace(/[[\]\\]/g, '');
    const said = piece.note && flat(piece.note) !== flat(text) ? `: “${flat(piece.note)}”` : '';
    const next = withRule(guide, piece.subject, `- **${flat(text).replace(/\*\*/g, '')}**\n  ${piece.by ?? 'Someone'}, ${pacificDay(piece.at ?? round.at)}, on ${alt} (${flat(round.title)})${said}\n\n  ${VIDEO.test(name) ? '' : '!'}[${alt}](${GUIDE_PICTURES}/${name})`);
    await save(sharedDir, next);
    return next;
  });
}

/** Save the guide as a person edited it, refused when it changed since `base` was read. */
export function saveGuide(sharedDir: string, text: string, base: string): Promise<string> {
  return alone(sharedDir, async () => {
    if (guideVersion(await readGuide(sharedDir)) !== base) throw new HttpError(409, 'The style guide changed while you were editing: copy your text, reopen it and save again');
    await save(sharedDir, text);
    return text;
  });
}

/** The line a turn gets once its scheme has a guide. */
export const guideLine = async (sharedDir: string) =>
  (await stat(join(sharedDir, GUIDE)).catch(() => null))?.isFile()
    ? [`Style guide: this scheme's art rules, with example pictures, are in \`${join(sharedDir, GUIDE)}\`. Read it before you make, edit or judge art here, and write a rule into it when a person states one. If the repo has an art guide too, follow both and keep them from disagreeing.`]
    : [];
