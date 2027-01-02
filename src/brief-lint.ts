// The check on a new minion's brief (#1108, citadel:briefing): it warns, never refuses, when the brief
// an agent wrote has no quoted words from a person, no "Done when", no "Already shipped on this" or no "Leave alone",
// states its writer's own ruling as settled,
// or, for a feature or design, shows no search of past decisions, or, for those, art and research, no look at existing software.
import { readFile, realpath, stat } from 'node:fs/promises';

/** A person's words in quotes: three or more words between "…" or “…”, or a `>` quote line. */
const QUOTE = /"[^"\n]*\S\s+\S+\s+\S[^"\n]*"|“[^”\n]*\S\s+\S+\s+\S[^”\n]*”|^\s*>\s*\S/m;
const QUOTED = /"[^"\n]*"|“[^”\n]*”|^\s*>.*$/gm;
const DONE_WHEN = /\bdone[\s-]*when\b/i;
const SHIPPED = /\balready[\s-]*shipped\b/i;
const LEAVE_ALONE = /\bleave[\s-]*alone\b/i;

/** The handoffs and specs a brief names by full path inside `shared` (the scheme's shared folder), read so a pointer brief is judged by its file. */
export async function namedFiles(text: string, shared: string): Promise<string> {
  const escaped = shared.replace(/\/+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const paths = new Set([...text.matchAll(new RegExp(`${escaped}/[^\\s\`'"()<>\\[\\]]+\\.md`, 'g'))].map(([p]) => p));
  const read = [...paths].slice(0, 5).map(async (p) => {
    // Only a plain file of at most 200 kB that really sits in the shared folder (no link out, no FIFO to hang on); a missing or unreadable one adds nothing.
    try {
      const real = await realpath(p);
      if (!real.startsWith(`${await realpath(shared)}/`)) return '';
      const st = await stat(real);
      return st.isFile() && st.size <= 200_000 ? await readFile(real, 'utf8') : '';
    } catch {
      return '';
    }
  });
  return (await Promise.all(read)).join('\n');
}

const DATE = /\b20\d\d-\d\d-\d\d\b|\b(?:Jan|Feb|Mar|Apr|May|June?|July?|Aug|Sept?|Oct|Nov|Dec)[a-z]*\.? \d{1,2}\b/;
const ABOUT_DECISIONS = /\bruled[\s-]*out\b|\bdecisions?\b|\bdecided\b|\bsearch_decisions\b/i;

/** A sign past decisions were looked up (#2990): a line saying the search found none, or a quoted, dated one where the brief speaks of decisions. */
function searchedDecisions(text: string): boolean {
  // "searched, none" under "Already shipped on this" is about git, not decisions.
  const shipped = section(text, 'already shipped');
  const lines = (shipped ? text.replace(shipped, '\n') : text).split('\n');
  return lines.some((line, i) => {
    if (SHIPPED.test(line)) return false;
    const found = /\b(?:searched|search_decisions|decisions search)\b/i.test(line) && /decision/i.test(line) && /\b(?:none|nothing|no (?:hits|matches))\b/i.test(line);
    if (found || /\bsearched,? none\b/i.test(line)) return true;
    // A person's ask that is about some decisions page isn't the brief speaking of decisions.
    if (!ABOUT_DECISIONS.test(line.replace(QUOTED, ''))) return false;
    // A heading's whole section, else the lines up to a blank one (a label's list may start after one).
    let from = i + 1;
    if (/^#|:\**\s*$/.test(line)) while (lines[from]?.trim() === '') from++;
    const ends = /^#/.test(line) ? /^#+\s/ : /^\s*$|^#+\s/;
    const end = lines.findIndex((l, j) => j >= from && ends.test(l));
    const part = lines.slice(i, end < 0 ? undefined : end).join('\n');
    return QUOTE.test(part) && DATE.test(part);
  });
}

/** "ruled out by the Taskmaster", "I ruled that out", "ruled out (Taskmaster…", "my ruling": the writer's own ruling, stated as settled. */
const OWN_RULING =
  /\brul(?:ed|es|ing)(?:\s+(?:it|this|that|them))?(?:\s+(?:out|off))?\b[^.;]{0,30}?\bby (?:the |a )?(?:taskmaster|coordinator|writer|me)\b|\b(?:taskmaster|coordinator|I)(?:'ve| have| has)?\s+(?:already )?rul(?:ed|es|e)\b[^.;]{0,40}?\bout\b|\bmy ruling\b|\bruled out\s*\((?:by )?(?:the )?(?:taskmaster|me)\b/i;

/** Whether a line says the writer ruled something out (#3258). Quoting the phrase doesn't, nor does a line that carries a person's dated quote. */
function ownRuling(text: string): boolean {
  return text.split('\n').some((line) => OWN_RULING.test(line.replace(QUOTED, '')) && !(QUOTE.test(line) && DATE.test(line)));
}

/** The labelled line (or heading) that says existing software was looked at (#3200, citadel:briefing part 6). */
const SOFTWARE = /^\s*(?:(?:[-*]|\d+\.)\s+)?(#+\s*)?\**existing software\**\s*(?::\**(.*))?$/i;

/** A line that starts another part of the brief, so it answers nothing under an empty heading. */
export const NEXT_PART = /^\W*(?:goal|done[\s-]*when|already shipped|leave alone|ruled out|read first|model|expected cost)\b/i;

/** Whether the brief's own words say what existing software was looked at, or why none applies. A bare label or a bare "none" doesn't. */
function lookedForSoftware(text: string): boolean {
  const lines = text.replace(QUOTED, '').split('\n');
  return lines.some((line, i) => {
    const [found, heading, rest] = SOFTWARE.exec(line) ?? [];
    if (!found || (!heading && rest === undefined)) return false;
    let answer = rest?.trim() ?? '';
    if (!answer) {
      let from = i + 1;
      while (heading && lines[from]?.trim() === '') from++;
      // Under a bare label only a list is its answer: the next line may be the brief's next part.
      const belongs = heading ? /^(?!#)\s*\S/ : /^\s*(?:[-*]|\d+\.)\s/;
      for (let j = from; belongs.test(lines[j] ?? '') && !NEXT_PART.test(lines[j]); j++) answer += ` ${lines[j]}`;
    }
    const why = answer.replace(/<[^>]*>/g, '').replace(/^\W*(?:none|n\/a|nothing)\b(?:\s+appl(?:y|ies))?/i, '');
    return (why.match(/[a-z][\w.'-]*/gi)?.length ?? 0) >= 2;
  });
}

/** What the brief (with the files it names) is missing, as one warning line, or null when it has every part. `type` is the minion's. */
export function briefWarning(text: string, type?: string): string | null {
  const missing = [
    !QUOTE.test(text) && 'no quoted words from a person (their ask in quotes, with who and the date)',
    !DONE_WHEN.test(text) && 'no "Done when" (the end state a person can see or check)',
    !SHIPPED.test(text) && 'no "Already shipped on this" (what git and the minions list show today, with the main sha it was checked on, and the date, or "nothing found")',
    !LEAVE_ALONE.test(text) && 'no "Leave alone" (what the minion must not touch)',
    ownRuling(text) && "no person behind a ruling it states as settled (the writer's own: about something a person will see or keep, write it as your recommendation to put to them, with what it gives up)",
    // Features and designs only: a bug or chore rarely reopens a decision, and most of their briefs would warn.
    (type === 'feature' || type === 'design') && !searchedDecisions(text) && 'no sign past decisions were searched (run search_decisions; quote the hits with who and the date, or write "searched, none")',
    // The kinds that can grow a tool of their own (#3200; Cara, 2026-12-31: "Build it").
    ['feature', 'design', 'art', 'research'].includes(type ?? '') && !lookedForSoftware(text) && 'no look at existing software (add a line "Existing software: looked at X, Y; using X" or why each doesn\'t fit, or "Existing software: none applies, <why>")',
  ].filter(Boolean);
  if (!missing.length) return null;
  return `Brief check (citadel:briefing): it has ${missing.join(' and ')}. The minion was still created: send the missing part or the fix with message_ticket now, or ignore this if there is none to give.`;
}

/** A brief's own line that stops a ship for a person's go. */
const STOPS = /\bstops?\b[^.\n]{0,60}(?:\bbefore\b[^.\n]{0,20}\bship|\bship card\b|(?:'s|\bfor a) go\b)|\bask\w*\b[^.\n]{0,80}(?:\bship card\b|\bbefore\b[^.\n]{0,20}\bship)|\b(?:needs?|waits?|only)\b[^.\n]{0,40}(?:\bship card\b|\b(?:member|person|Cara)'s go\b)/i;
/** "don't stop before shipping", "no ship card": the rest of that sentence, dropped before STOPS looks. */
const NOT_STOPS = /\b(?:don't|do not|doesn't|never|no|without)\s+(?:\w+\s+){0,2}(?:stop|ask|wait|need|ship card)[^.\n]*/gi;
/** A kind of change that always asks (src/risk-kinds.ts), or a file of one, as briefs write it. */
const ASKING_KIND =
  /\bsaved data\b|\bdelet|\bmigrat|\boverwrit|\bpipeline\b|\bland\.sh\b|\btools\/land|\bdeploy|\brestart|\bship (?:script|code|path)|\bsign-?in\b|\blog-?ins?\b|\bauth\b|\bwho (?:sees|can see)\b|\b(?:access|boot-check)\.ts\b|\bturnPerson\b|\bscheme-setup\b|\btripwire|\bguards?\b|\bsafety check|\brisk_kind\W+(?:data|ship|signin|access|guards)\b/i;
/** A person asking to see it before it ships, in their quoted words. */
const WISH = /\b(?:see|look|try|show|ask|check|preview|review)\b.*\b(?:first|before)\b|\bbefore\b.*\b(?:ships?|shipping|live)\b/i;

/**
 * For a scheme whose high-risk changes ship by themselves (go_from `auto`, #2848): a brief that tells the minion to stop
 * for a go because it is high risk, naming no kind that always asks, as one warning line, or null (#2906). A person's
 * quoted wish to see it first is theirs to make.
 */
export function shipGoWarning(text: string): string | null {
  const own = text.replace(QUOTED, '');
  if (!/\bhigh[\s-]risk\b|\brisk:?\s+high\b/i.test(own) || (text.match(QUOTED) ?? []).some((q) => WISH.test(q))) return null;
  // A paragraph or a list item at a time: the kind is named beside the stop, not somewhere else in the brief.
  const parts = own.split(/\n\s*\n|\n(?=\s*(?:[-*]|\d+\.)\s)/);
  if (!parts.some((p) => STOPS.test(p.replace(NOT_STOPS, '')) && !ASKING_KIND.test(p))) return null;
  return 'Ship check (citadel:briefing): it tells the minion to stop and ask before a high-risk ship, but here high risk ships by itself unless it is one of the kinds that always ask, and this names none. The minion was still created: tell it with message_ticket to follow the shipping line in its prompt, or name the kind, or quote the person who asked to see it first.';
}

/** A handoff's "Done when" section: from its heading to the next heading, or else the paragraph that first mentions it. */
function doneWhen(text: string): string {
  const head = /^#+\s*done[\s-]*when\b.*$/im.exec(text);
  if (!head) {
    const at = DONE_WHEN.exec(text);
    return at ? text.slice(at.index).split(/\n\s*\n/)[0] : '';
  }
  const rest = text.slice(head.index + head[0].length);
  const next = /^#+\s/m.exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

/**
 * A thing a Done when names that must exist or be built: a route (`/api/x`), a flag (`--dry`), a tool (a snake_case code
 * span such as `hand_off_land`), or a button or endpoint. A file path or a plain command in a code span is not one.
 */
const NAMES_THING = /(?:^|[\s(`])\/[a-z][\w-]*\/[\w:.-]*|(?:^|[\s`])--[a-z][\w-]+|`[a-z]+(?:_[a-z]+)+`|\b(?:buttons?|endpoints?)\b/im;
/** What backs a named thing: the `rg -n` line that finds it, or a mark that this handoff builds it. */
const BACKED = /\brg\s+-n\b|\bnew:\s*built\s+here\b/i;

/**
 * A set of two or more handoffs on one card (#2401; docs/retros/effort-chain-from-2352-2026-11-28.md, fix 1): each whose
 * Done when names a button, route, tool or flag with no `rg -n` line anywhere in it and no "new: built here" mark, as one
 * warning line, or null. It warns, never refuses, like briefWarning. `files` are the handoffs' paths and texts.
 */
export function handoffSetWarning(files: { path: string; text: string }[]): string | null {
  if (files.length < 2) return null;
  const bare = files.filter((f) => NAMES_THING.test(doneWhen(f.text)) && !BACKED.test(f.text)).map((f) => f.path.split('/').slice(-2).join('/'));
  if (!bare.length) return null;
  return `Handoff check (citadel:briefing): ${bare.join(', ')} ${bare.length === 1 ? 'names' : 'name'} a button, route, tool or flag in Done when with no \`rg -n\` line that finds it and no "new: built here" mark. The card was still posted: add the line (or the mark) to each before you end the turn; a start reads its handoff when it is picked.`;
}

/** A machine a proof brief can name: its row's notes and agent report (src/machine-join.ts MachineReport), or the pooled `windows` tools (no row). */
export interface ProofMachine {
  name: string;
  notes: string;
  report: string | null;
}

/** What create_ticket knows when it checks a proof brief (#2626): who it starts after, the machines it names, the scheme's other open minions. */
export interface ProofContext {
  title: string;
  /** Its start_after leader, if any. */
  leader: { number: number; build: number | null } | null;
  /** The scheme's open minions but itself and its Taskmaster: their machine needs and runs_on place. */
  open: { number: number; build: number | null; needs: string[]; runsOn: string | null }[];
  /** The machines its needs, runs_on or handed machines name (`windows` as a pooled one). */
  machines: ProofMachine[];
  /** Its own machine needs. */
  needs: string[];
}

/** A section under a `## <name>` heading, or '' with none. */
function section(text: string, name: string): string {
  const head = new RegExp(`^#+\\s*${name}\\b.*$`, 'im').exec(text);
  if (!head) return '';
  const rest = text.slice(head.index + head[0].length);
  const next = /^#+\s/m.exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

const PROVES = /\bprov(?:e|es|ing|en)\b|\bproof\b/i;
/** The capabilities a real-hardware step names, and how a machine's report shows each (notes saying the word count too). */
const CAPS: { cap: string; said: RegExp; has: (r: Record<string, unknown>) => boolean }[] = [
  { cap: 'hyper-v', said: /\bhyper[\s-]?v\b/i, has: (r) => (r.hyperv as { present?: unknown } | undefined)?.present === true },
  { cap: 'admin', said: /\badmin(?:istrator)?\b/i, has: (r) => r.admin === true },
  { cap: 'console', said: /\bconsole\b/i, has: (r) => r.screen === true },
  { cap: 'clean', said: /\bclean\s+(?:pc|vm|windows|machine|box|install)\b/i, has: () => false },
];

/**
 * A proof brief's warnings (#2626, citadel:briefing part 3), one line each: an open minion it names but doesn't start after,
 * a machine it names that lacks a capability its Done when needs, and another open minion naming the same machine.
 * A brief is a proof when its title or Goal says prove or proof, or its machine needs name a machine or `windows`.
 */
export function proofWarnings(text: string, ctx: ProofContext): string[] {
  const goal = section(text, 'goal') || text.split(/\n\s*\n/)[0];
  const names = new Set(ctx.machines.map((m) => m.name.toLowerCase()));
  if (!PROVES.test(`${ctx.title}\n${goal}`) && !ctx.needs.some((n) => names.has(n.toLowerCase()))) return [];
  const out: string[] = [];
  // 1. The change it proves: an open minion its Goal or Done when names, with no start_after on it or its Plot.
  const said = `${ctx.title}\n${goal}\n${doneWhen(text)}`;
  const named = new Set([...said.matchAll(/#(\d+)\b/g)].map(([, n]) => Number(n)));
  const gated = (o: { number: number; build: number | null }) => ctx.leader != null && (ctx.leader.number === o.number || (o.build != null && ctx.leader.build === o.build));
  const ungated = ctx.open.filter((o) => named.has(o.number) && !gated(o)).map((o) => `#${o.number}`);
  if (ungated.length) out.push(`Proof check (citadel:briefing): it names open ${ungated.join(', ')} but doesn't start after ${ungated.length === 1 ? 'it' : 'them'} (or its Plot), so it may prove the change before it is live. Recreate it with start_after if it proves that change.`);
  // 2. Each capability its Done when or Machine needs line names, on each machine it names.
  // "no admin" or "without Hyper-V" asks for nothing.
  const asks = `${doneWhen(text)}\n${/^.*machine needs.*$/im.exec(text)?.[0] ?? ''}`.replace(/\b(?:no|not|without)\s+(?:an?\s+|the\s+)?[\w-]+(?:\s+(?:pc|vm|windows|machine|box|install))?/gi, '');
  for (const m of ctx.machines) {
    let report: Record<string, unknown> = {};
    try {
      const r = m.report ? (JSON.parse(m.report) as unknown) : null;
      if (r && typeof r === 'object') report = r as Record<string, unknown>;
    } catch {}
    const lacks = CAPS.filter((c) => c.said.test(asks) && !c.has(report) && !c.said.test(m.notes)).map((c) => c.cap);
    if (lacks.length)
      out.push(`Proof check (citadel:briefing): ${m.name} doesn't show ${lacks.join(', ')}, which its Done when names. Its notes: ${m.notes.trim().replace(/\s+/g, ' ').slice(0, 200) || '(none)'}${m.report ? '' : '; it has no agent report'}. Name a machine that can, or fix its notes with propose_machine_notes.`);
  }
  // 3. Another open minion already names one of the same machines; the pooled `windows` is many boxes, shared by design.
  for (const m of ctx.machines.filter((x) => x.name !== 'windows')) {
    const key = m.name.toLowerCase();
    const others = ctx.open.filter((o) => o.runsOn?.toLowerCase() === key || o.needs.some((n) => n.toLowerCase() === key)).map((o) => `#${o.number}`);
    if (others.length) out.push(`Proof check (citadel:briefing): ${others.join(', ')} already ${others.length === 1 ? 'names' : 'name'} ${m.name} in its machine needs or runs_on. Tell ${others.length === 1 ? 'it' : 'them'} and this minion of each other (message_minion), so they don't step on one box.`);
  }
  return out;
}
