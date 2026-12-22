// Why an option isn't the recommended one (#2879; Cara, 2026-12-22): what a question card and a choices page must say.
// The server's check is the rule's one home: a card without its reasons is refused, and the refusal says what to add.

/** The longest reason a card takes. */
export const WHY_NOT_MAX = 200;

interface Option {
  label: string;
  recommended?: boolean;
  why_not?: string;
}

// The answers to a step a person does by hand: none is a rejected alternative. Exempt only when these are all of a
// question's options, word for word, so any real choice still owes its reasons.
const BY_HAND = new Set(['doing it now', 'later', "can't"]);
const byHand = (options: Option[]) => options.every((o) => BY_HAND.has(o.label.toLowerCase().replaceAll('\u2019', "'")));

// Words that only say again that it isn't recommended: a reason made of nothing else is none.
const EMPTY_WORDS = new Set(
  "a an as at all and because be best better but by can't choice do don't for good i i'd i'm idea is isn't it it's just less ideal me my n na never no none not of one option other others pick preferred prefer really reason recommend recommendation recommended recommending so than that the this to unrecommended was we what why worse would wouldn't".split(
    ' ',
  ),
);
/** Whether a reason says something besides "not recommended". */
export function saysWhy(reason: unknown): reason is string {
  if (typeof reason !== 'string') return false;
  const words =
    reason
      .toLowerCase()
      .replaceAll('\u2019', "'")
      .match(/[\p{L}\p{N}][\p{L}\p{N}']*/gu) ?? [];
  return words.some((w) => !EMPTY_WORDS.has(w));
}

/** What to say to an asker whose card leaves reasons out, every option at once so the next try passes; null when none is missing. */
export function whyNotProblem(questions: { options: Option[] }[]): string | null {
  const wrong = questions.flatMap((q, i) => (byHand(q.options) ? [] : q.options.filter((o) => !o.recommended && (!saysWhy(o.why_not) || o.why_not.length > WHY_NOT_MAX)).map((o) => `"${o.label}" (question ${i + 1})`)));
  if (!wrong.length) return null;
  return (
    `Say why you don't recommend ${wrong.join(', ')}: add "why_not" to each of those options, next to its label, ` +
    `e.g. {"label": "List", "why_not": "Hides the counts people check most"}. One real reason in plain words, at most ${WHY_NOT_MAX} characters; ` +
    `"not recommended" alone isn't one. The card shows it on the option, apart from the description.`
  );
}

/** An asker's reason as a card takes it: a long one cut, and a stand-in for one that says nothing, for an asker that can't be asked again. */
export function reasonOr(reason: unknown, standIn: string): string {
  if (!saysWhy(reason)) return standIn;
  const said = reason.trim();
  return said.length > WHY_NOT_MAX ? `${said.slice(0, WHY_NOT_MAX - 1).trimEnd()}…` : said;
}

/**
 * Whether a choices page marks a recommended take but leaves out why the others aren't. The page's own HTML is read, not
 * run: option cards (mk-option) are checked one by one, each against its own mk-options group as mockkit.js does.
 * shortcut: boards only for having any `why_not` at all, so one board alone without its reason passes; mockkit.js says so on the take itself.
 */
export function pageLacksWhyNot(html: string): boolean {
  const page = html.replace(/<!--[\s\S]*?-->/g, '');
  const attr = (tag: string, name: string) => new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag)?.slice(1).find(Boolean) ?? '';
  const groups: { rec: boolean; bare: boolean }[] = [{ rec: false, bare: false }];
  for (const [tag] of page.matchAll(/<[a-z]+\s(?:"[^"]*"|'[^']*'|[^>"'])*>/gi)) {
    const classes = attr(tag, 'class').split(/\s+/);
    if (classes.includes('mk-options')) groups.push({ rec: false, bare: false });
    if (!classes.includes('mk-option')) continue;
    const group = groups[groups.length - 1];
    if (classes.includes('rec')) group.rec = true;
    else if (/\sdata-pick\s*=/.test(tag) && !saysWhy(attr(tag, 'data-why-not'))) group.bare = true;
  }
  if (groups.some((g) => g.rec && g.bare)) return true;
  if (!/\bmock\.boards\s*\(/.test(page) || /\bwhy_not\b/.test(page)) return false;
  const count = (re: RegExp) => page.match(re)?.length ?? 0;
  const recs = count(/\brec['"]?\s*:\s*true\b/g);
  // A board nobody can pick ("Today") is no rejected take.
  const unpickable = count(/\bpick['"]?\s*:\s*false\b/g);
  return recs > 0 && !(unpickable > 0 && count(/\bid['"]?\s*:/g) <= recs + unpickable);
}
